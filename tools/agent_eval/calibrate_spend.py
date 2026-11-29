#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""评测花费校准：把真实 APIMart 账单行套 server/agent_engine/eval_spend.quote 重算，和账单单数对比。

不花钱：只读账单 JSON + eval_pricing.json，不发请求、不跑模型、不碰画布。
每次评测前想确认「新算法的守卫数靠不靠谱」就跑一遍，别手算。

用法：
    python3 tools/agent_eval/calibrate_spend.py
    python3 tools/agent_eval/calibrate_spend.py --evidence-dir <第六轮 11-raw> \\
        --out 06-校准.json --markdown 06-校准表.md

账单 JSON 的形状（第六轮真实导出）：
    1) apimart-billing.json：{"requests": [...], "segments": {名字: {requests, credits}}}，
       有 segments 就按段切片逐段对照（段里声明的 credits 和切片对不上就整体当一组，不输出错的分段）；
    2) billing-mtask.json / billing-multi.json：{"rows": [...], "step": "mt-ask"}，整份一组。
字段名自动识别：model/model_name、prompt_tokens/input_tokens、completion_tokens/output_tokens、
cache_tokens/cached_input_tokens、cost_credits/credits。
"""
from __future__ import annotations

import argparse
import datetime
import json
import os
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
DEFAULT_EVIDENCE = (ROOT.parent / "_dev-super-assistant" / "evidence"
                    / "交付四-2-第六轮-1129" / "11-raw")
ENV_EVIDENCE = "NOVAI_CALIBRATION_EVIDENCE"
TARGET_REL = 0.15
BILLING_FILES = ("apimart-billing.json", "billing-mtask.json", "billing-multi.json")

MODEL_FIELDS = ("model", "model_name", "model_id", "name")
PROMPT_FIELDS = ("prompt_tokens", "input_tokens")
COMPLETION_FIELDS = ("completion_tokens", "output_tokens")
CACHE_FIELDS = ("cache_tokens", "cached_input_tokens", "cached_tokens")
CREDITS_FIELDS = ("cost_credits", "credits", "cost", "amount")


def _eval_spend():
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    from server.agent_engine import eval_spend
    return eval_spend


def _pick(row: Dict[str, Any], fields) -> Any:
    for key in fields:
        if key in row and row[key] is not None:
            return row[key]
    return None


def _num(value: Any) -> float:
    try:
        return float(value or 0)
    except (TypeError, ValueError):
        return 0.0


def usage_of(row: Dict[str, Any]) -> Dict[str, Any]:
    """账单行 -> eval_spend.quote 认的 usage（prompt 含缓存，缓存是它的子集）。"""
    prompt = int(_num(_pick(row, PROMPT_FIELDS)))
    cached = int(_num(_pick(row, CACHE_FIELDS)))
    return {"prompt_tokens": prompt,
            "completion_tokens": int(_num(_pick(row, COMPLETION_FIELDS))),
            "prompt_tokens_details": {"cached_tokens": max(0, min(cached, prompt))}}


def price_rows(rows: List[Dict[str, Any]]) -> Dict[str, Any]:
    spend = _eval_spend()
    quoted, detail = 0.0, []
    for row in rows or []:
        model = str(_pick(row, MODEL_FIELDS) or "")
        priced = spend.quote(model, usage_of(row))
        billed = _num(_pick(row, CREDITS_FIELDS))
        quoted += float(priced["credits"])
        detail.append({"model": model,
                       "tokens": priced["tokens"],
                       "billed": round(billed, 6),
                       "quoted": priced["credits"],
                       "delta": round(priced["credits"] - billed, 6),
                       "pricing_source": priced["pricing_source"],
                       "fallback": bool(priced["fallback"])})
    return {"quoted": round(quoted, 6), "rows": detail,
            "models": sorted({item["model"] for item in detail if item["model"]}),
            "fallbacks": sorted({item["model"] for item in detail if item["fallback"]})}


def _error(quoted: float, billed: float) -> Dict[str, Any]:
    delta = round(quoted - billed, 6)
    return {"billed": round(billed, 6), "quoted": round(quoted, 6),
            "abs_error": delta,
            "rel_error": (round(delta / billed, 4) if billed else None),
            "within_target": bool(billed and abs(delta / billed) <= TARGET_REL)}


def _rows_of(payload: Any) -> List[Dict[str, Any]]:
    if isinstance(payload, list):
        return [row for row in payload if isinstance(row, dict)]
    if not isinstance(payload, dict):
        return []
    for key in ("requests", "rows", "records"):
        rows = payload.get(key)
        if isinstance(rows, list):
            return [row for row in rows if isinstance(row, dict)]
    return []


def _segment_groups(payload: Dict[str, Any]) -> Optional[List[Dict[str, Any]]]:
    """按 segments 的请求条数顺序切片；切片和该段声明的 credits 对不上就返回 None（不输出错的分段）。"""
    rows = payload.get("requests")
    segments = payload.get("segments")
    if not isinstance(rows, list) or not isinstance(segments, dict) or not segments:
        return None
    counts = []
    for info in segments.values():
        try:
            counts.append(int((info or {}).get("requests") or 0))
        except (TypeError, ValueError):
            return None
    if sum(counts) != len(rows):
        return None
    groups, start = [], 0
    for (name, info), count in zip(segments.items(), counts):
        chunk = [row for row in rows[start:start + count] if isinstance(row, dict)]
        start += count
        declared = _num((info or {}).get("credits"))
        got = sum(_num(_pick(row, CREDITS_FIELDS)) for row in chunk)
        if abs(got - declared) > 0.01:
            return None
        groups.append({"label": str(name or "段"), "rows": chunk, "billed": declared})
    return groups


def groups_of_file(path: Path) -> List[Dict[str, Any]]:
    """一份账单 JSON -> 组清单（组 = 一段用例）。"""
    payload = json.loads(path.read_text(encoding="utf-8"))
    if isinstance(payload, dict):
        segmented = _segment_groups(payload)
        if segmented:
            for group in segmented:
                group["file"] = path.name
            return segmented
    rows = _rows_of(payload)
    label = ""
    if isinstance(payload, dict):
        label = str(payload.get("step") or payload.get("label") or "").strip()
    billed = None
    if isinstance(payload, dict):
        for key in ("credits_increment", "total_credits"):
            if payload.get(key) is not None:
                billed = _num(payload.get(key))
                break
    if not label:
        label = path.stem
    if billed is None:
        billed = sum(_num(_pick(row, CREDITS_FIELDS)) for row in rows)
    return [{"label": label, "rows": rows, "billed": billed, "file": path.name}]


def calibrate(evidence_dir: Path, files=None) -> Dict[str, Any]:
    spend = _eval_spend()
    groups: List[Dict[str, Any]] = []
    used_files, missing = [], []
    for name in (files or BILLING_FILES):
        path = Path(evidence_dir) / name
        if not path.is_file():
            missing.append(name)
            continue
        used_files.append(name)
        for group in groups_of_file(path):
            priced = price_rows(group["rows"])
            row = {"label": group["label"], "file": group.get("file") or name,
                   "requests": len(group["rows"]),
                   "billed_credits": round(float(group["billed"]), 6),
                   "quoted_credits": priced["quoted"],
                   "models": priced["models"], "fallbacks": priced["fallbacks"],
                   "detail": priced["rows"]}
            row.update(_error(priced["quoted"], float(group["billed"])))
            groups.append(row)
    file_totals = []
    for name in used_files:
        rows = [g for g in groups if g["file"] == name]
        if not rows:
            continue
        row = _error(sum(g["quoted_credits"] for g in rows), sum(g["billed_credits"] for g in rows))
        row.update({"file": name, "requests": sum(g["requests"] for g in rows),
                    "groups": len(rows)})
        file_totals.append(row)
    total = _error(sum(g["quoted_credits"] for g in groups), sum(g["billed_credits"] for g in groups))
    total["requests"] = sum(g["requests"] for g in groups)
    total["groups"] = len(groups)
    return {"generated_at": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
            "evidence_dir": str(evidence_dir), "files": used_files, "missing_files": missing,
            "pricing": {"file": str(getattr(spend, "PRICING_FILE", "")),
                        "source": (spend._pricing().get("source") or {})
                        if hasattr(spend, "_pricing") else {}},
            "groups": groups, "file_totals": file_totals, "total": total,
            "target_rel_error": TARGET_REL}


def _short_source(price: Dict[str, Any]) -> str:
    """价目来源压成一句人话：diamond 档的哪个字段 + 缓存按输入 10%。"""
    src = str(price.get("pricing_source") or "")
    head = src.split(" | ")[0]
    prefix = "server/credits/"
    if head.startswith(prefix):
        head = head[len(prefix):]
    if price.get("fallback"):
        head = "兜底（表内最贵）· " + head
    return head + "；缓存 = 输入 × 10%"


def _pct(value: Optional[float]) -> str:
    return "—" if value is None else "%+.2f%%" % (float(value) * 100)


def render_markdown(result: Dict[str, Any]) -> str:
    lines = ["| 组（来源文件） | 请求 | 账单积分 | 新算法积分 | 绝对误差 | 相对误差 | 目标 ±15% |",
             "|---|---|---|---|---|---|---|"]
    for group in result["groups"]:
        lines.append("| %s（%s） | %d | %.5f | %.5f | %+.6f | %s | %s |" % (
            group["label"], group["file"], group["requests"], group["billed_credits"],
            group["quoted_credits"], group["abs_error"], _pct(group["rel_error"]),
            "✅" if group["within_target"] else "❌"))
    total = result["total"]
    lines.append("| **合计** | %d | %.5f | %.5f | %+.6f | %s | %s |" % (
        total["requests"], total["billed"], total["quoted"], total["abs_error"],
        _pct(total["rel_error"]), "✅" if total["within_target"] else "❌"))
    if len(result.get("file_totals") or []) > 1:
        lines += ["", "按文件合计（一份文件 = 一轮评测）：", "",
                  "| 文件 | 分段 | 请求 | 账单积分 | 新算法积分 | 绝对误差 | 相对误差 | 目标 ±15% |",
                  "|---|---|---|---|---|---|---|---|"]
        for row in result["file_totals"]:
            lines.append("| %s | %d | %d | %.5f | %.5f | %+.6f | %s | %s |" % (
                row["file"], row["groups"], row["requests"], row["billed"], row["quoted"],
                row["abs_error"], _pct(row["rel_error"]),
                "✅" if row["within_target"] else "❌"))
    models: Dict[str, Dict[str, Any]] = {}
    for group in result["groups"]:
        for row in group["detail"]:
            models.setdefault(row["model"] or "(空)", row)
    if models:
        lines += ["", "| 模型 | input | cached_input | output | 价目来源 |", "|---|---|---|---|---|"]
        spend = _eval_spend()
        for model in sorted(models):
            price = spend.price_for(model)
            lines.append("| %s | %s | %s | %s | %s |" % (
                model, price["input"], price["cached_input"], price["output"],
                _short_source(price)))
    return "\n".join(lines) + "\n"


def build_parser():
    ap = argparse.ArgumentParser(description="评测花费校准（真实账单 vs eval_spend.quote，不花钱）")
    ap.add_argument("--evidence-dir", default="",
                    help="账单 JSON 所在目录（默认读 NOVAI_CALIBRATION_EVIDENCE，再退回第六轮 11-raw）")
    ap.add_argument("--out", default="", help="把完整结果写成 JSON")
    ap.add_argument("--markdown", default="", help="把对照表写成 Markdown")
    ap.add_argument("--files", default="",
                    help="只读这些账单文件（逗号分隔，默认 apimart-billing.json,billing-mtask.json,billing-multi.json）")
    return ap


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    evidence = Path(args.evidence_dir or os.environ.get(ENV_EVIDENCE) or DEFAULT_EVIDENCE)
    if not evidence.is_dir():
        print("找不到账单目录：" + str(evidence), file=sys.stderr)
        return 2
    files = [name.strip() for name in str(args.files or "").split(",") if name.strip()] or None
    result = calibrate(evidence, files)
    if not result["groups"]:
        print("在 %s 下没找到可读的账单行（缺：%s）" % (evidence, "、".join(result["missing_files"])),
              file=sys.stderr)
        return 2
    table = render_markdown(result)
    print(table)
    print("合计：账单 %.5f / 新算法 %.5f（%s，目标 ±15%%）" % (
        result["total"]["billed"], result["total"]["quoted"],
        _pct(result["total"]["rel_error"])))
    for name in result["missing_files"]:
        print("! 跳过缺失的账单文件：" + name, file=sys.stderr)
    if args.out:
        out = Path(args.out)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
        print("已写 " + str(out))
    if args.markdown:
        path = Path(args.markdown)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(table, encoding="utf-8")
        print("已写 " + str(path))
    return 0


if __name__ == "__main__":
    sys.exit(main())
