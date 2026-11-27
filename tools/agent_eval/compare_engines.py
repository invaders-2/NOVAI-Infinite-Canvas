#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把 Codex / legacy 两份 report.json 合成一份中文对比报告。

用法：
    python tools/agent_eval/compare_engines.py \
        --codex tools/agent_eval/reports/<时间>-codex/report.json \
        --legacy tools/agent_eval/reports/<时间>-legacy/report.json \
        --out docs/交付三-2-B-评测-1128.md \
        --title "交付三-2-B：Codex 与 legacy 引擎评测对比"

只读报告，不跑模型、不碰画布。
"""
import argparse
import json
from pathlib import Path


def load_report(path):
    with open(path, "r", encoding="utf-8") as fh:
        return json.load(fh)


def fmt(value, digits=1):
    if value is None:
        return "—"
    if isinstance(value, float):
        return f"{value:.{digits}f}"
    return str(value)


def _case_rows(codex, legacy):
    c_cases = {c["id"]: c for c in codex.get("cases") or []}
    l_cases = {c["id"]: c for c in legacy.get("cases") or []}
    ids = list(c_cases) + [cid for cid in l_cases if cid not in c_cases]
    rows = []
    for cid in ids:
        c = c_cases.get(cid) or {}
        l = l_cases.get(cid) or {}
        title = c.get("title") or l.get("title") or cid
        category = c.get("category") or l.get("category") or ""
        c_bad = "；".join(c.get("failed_checks") or []) or "—"
        l_bad = "；".join(l.get("failed_checks") or []) or "—"
        rows.append({"id": cid, "title": title, "category": category,
                     "codex": c, "legacy": l, "codex_bad": c_bad, "legacy_bad": l_bad})
    return rows


def _engine_cell(case, key):
    return fmt(case.get(key))


def build_markdown(codex, legacy, title="Codex 与 legacy 引擎评测对比", notes=""):
    cs, ls = codex.get("summary") or {}, legacy.get("summary") or {}
    cm, lm = codex.get("meta") or {}, legacy.get("meta") or {}
    lines = [f"# {title}", "",
             f"- Codex 报告：`{cm.get('started', '')}`，引擎 `{cs.get('engine') or cm.get('engine')}`，"
             f"模型 `{cm.get('provider')}/{cm.get('model')}`，超时 {cm.get('timeout')} 秒",
             f"- legacy 报告：`{lm.get('started', '')}`，引擎 `{ls.get('engine') or lm.get('engine')}`，"
             f"模型 `{lm.get('provider')}/{lm.get('model')}`，超时 {lm.get('timeout')} 秒",
             "", "## 总表", "",
             "| 引擎 | 用例数 | 通过率 | 平均得分 | 平均工具调用 | 平均耗时(秒) | 平均积分（账本口径） | 平均轮数 |",
             "|---|---|---|---|---|---|---|---|"]
    for label, s in (("Codex", cs), ("legacy", ls)):
        lines.append(f"| {label} | {s.get('cases')} | {s.get('pass_rate', 0) * 100:.0f}% | "
                     f"{s.get('score', 0) * 100:.0f} | {fmt(s.get('avg_tool_calls'))} | "
                     f"{fmt(s.get('avg_seconds'))} | {fmt(s.get('avg_credits'))} | {fmt(s.get('avg_rounds'))} |")
    lines += ["", "## 每条用例明细", "",
              "| 用例 | 类别 | Codex 通过 | Codex 工具 | Codex 耗时 | Codex 积分（运行时） | legacy 通过 | legacy 工具 | legacy 耗时 | legacy 积分（估算） |",
              "|---|---|---|---|---|---|---|---|---|---|"]
    for row in _case_rows(codex, legacy):
        c, l = row["codex"], row["legacy"]
        c_ok = "✅" if c.get("pass_rate") == 1 else ("❌" if c else "—")
        l_ok = "✅" if l.get("pass_rate") == 1 else ("❌" if l else "—")
        lines.append(f"| {row['title']}（{row['id']}） | {row['category']} | {c_ok} | "
                     f"{_engine_cell(c, 'avg_tool_calls')} | {_engine_cell(c, 'avg_seconds')} | "
                     f"{_engine_cell(c, 'avg_credits')} | {l_ok} | {_engine_cell(l, 'avg_tool_calls')} | "
                     f"{_engine_cell(l, 'avg_seconds')} | {_engine_cell(l, 'avg_credits')} |")
    lines += ["", "## 失败检查", "",
              "| 用例 | Codex 没过的检查 | legacy 没过的检查 |", "|---|---|---|"]
    for row in _case_rows(codex, legacy):
        lines.append(f"| {row['id']} | {row['codex_bad']} | {row['legacy_bad']} |")
    lines += ["", "## 口径说明", "",
              "- 两个引擎用同一模型 `apimart/gpt-5.2`、同一批 15 条用例、同一个单条超时（600 秒）、同一套评分规则。",
              "- **工具调用数** = SSE `step_start` 条数。Codex 的 MCP 工具名是 `mcp:novai/novai_*`，报告前已归一成 "
              "`canvas_action` / `generate_image` 等与 legacy 同名的工具；Codex 只读工具（get_canvas / list_canvases）也算一次调用。",
              "- **积分（账本口径，不是对话 token 成本）**：Codex = 运行时 `done.budget_usage.used`；"
              "legacy 不发 budget_usage，积分 = 从 `events/<用例>-<次数>.json` 的 `step_start` 取 `tool+args`，"
              "按 `server/agent_engine/budget.py:estimate_credits` 离线估算（与 Codex 同属引擎额度账本口径）。",
              "- **估算积分的边界**：`estimate_credits` 的 `PAID_CANVAS_ACTIONS` 目前只认 "
              "`model` / `video` / `parse_storyboard`；legacy 的 `canvas_action` 实际动作名是 "
              "`angle` / `whitemodel` / `outpaint` 等，按同一函数估为 0。这是引擎函数现有的映射现状，"
              "不是评测漏算；如果评审要求 model 类动作按 1 计，需要先改 `budget.py`。",
              "- Codex 的 `i2v-push-in` 10、`video-replace` 11 等是视频工具的账本额度，不代表真的生成了视频；"
              "本轮没有点「执行生成」。",
              "- **待生成卡片（plan）**：legacy 看 `plan` 事件（kind=generation 或 requires_confirmation）；"
              "Codex 没有 generation plan 事件，改看新节点的 `data.agentPending=true` / `step_result` 里的 "
              "`ready_to_generate`。两边都表示「节点已建好、还没真生成」。",
              "- **轮数**：Codex 的 done.rounds 固定 1（一次 turn 口径），legacy 是 producer 的决策轮数；"
              "轮数只做记录，不直接横向比较。",
              "- **引擎标注**：Codex 的 `run_start.engine=codex`；legacy 的 `run_start` 没有 engine 字段，"
              "报告用 `GET /api/agent/engine/status` 的 `forced=legacy` 兜底标注。",
              "- 评测只停在待生成卡片，不点「执行生成」，不花生成积分；两个后端都用独立端口 + 独立 `NOVAI_DATA_DIR`，"
              "没有连 3000 端口的正式安装版。"]
    if notes:
        lines += ["", "## 异常与没跑通的原因", "", notes.strip()]
    return "\n".join(lines).rstrip() + "\n"


def main():
    ap = argparse.ArgumentParser(description="Codex / legacy 评测报告对比")
    ap.add_argument("--codex", required=True, help="Codex 的 report.json")
    ap.add_argument("--legacy", required=True, help="legacy 的 report.json")
    ap.add_argument("--out", required=True, help="输出 markdown 路径")
    ap.add_argument("--title", default="Codex 与 legacy 引擎评测对比")
    ap.add_argument("--notes", default="", help="异常说明文件（markdown），会追加到报告末尾")
    args = ap.parse_args()
    notes = Path(args.notes).read_text(encoding="utf-8") if args.notes else ""
    text = build_markdown(load_report(args.codex), load_report(args.legacy), args.title, notes)
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(text, encoding="utf-8")
    print("已写入 " + str(out))


if __name__ == "__main__":
    main()
