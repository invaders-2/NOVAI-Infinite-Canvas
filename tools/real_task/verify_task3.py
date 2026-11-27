#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""任务③ 证据校验：导出目录文件数 / 命名 / 纯白底像素 / 与原图对比（含对比图拼版）。

用法：python3 tools/real_task/verify_task3.py <导出目录> [--shots 输出目录]
"""
from __future__ import annotations

DATA_ROOT = os.environ.get("NOVAI_DATA_ROOT", "/tmp/novai-rerun")
REAL_ROOT = os.environ.get("NOVAI_REAL_ROOT", "/tmp/novai-real")

import json
import os
import sys

from PIL import Image

SRC = "REAL_ROOT/folder-30"
DOCS = "REAL_ROOT/verify"


def corner_stats(path):
    with Image.open(path) as raw:
        im = raw.convert("RGB")
        w, h = im.size
        pts = [(2, 2), (w - 3, 2), (2, h - 3), (w - 3, h - 3), (w // 2, 2), (2, h // 2)]
        vals = [im.getpixel(p) for p in pts]
        center = im.getpixel((w // 2, h // 2))
    white = all(min(v) >= 250 for v in vals)
    return {"size": [w, h], "corners": vals, "corner_min": min(min(v) for v in vals),
            "white_bg": white, "center": center}


def main():
    export = sys.argv[1]
    os.makedirs(DOCS, exist_ok=True)
    files = sorted(f for f in os.listdir(export) if f.lower().endswith((".png", ".jpg", ".jpeg", ".webp")))
    skus = ["SKU-A%03d" % i for i in range(1, 31)]
    names = [os.path.splitext(f)[0] for f in files]
    named_ok = names == skus
    report = {"export_dir": export, "file_count": len(files), "names": files,
              "naming_ok": named_ok, "all_white_bg": False, "rows": []}
    rows = []
    for f in files:
        path = os.path.join(export, f)
        try:
            stat = corner_stats(path)
        except Exception as exc:  # noqa: BLE001
            rows.append({"file": f, "error": str(exc)})
            continue
        rows.append({"file": f, **stat})
    report["rows"] = rows
    report["all_white_bg"] = bool(rows) and all(r.get("white_bg") for r in rows)
    report["white_bg_count"] = sum(1 for r in rows if r.get("white_bg"))
    # 2 张对比拼版（原图 | 结果）
    made = []
    for sku in ("SKU-A001", "SKU-A017"):
        src = os.path.join(SRC, sku + ".jpg")
        dst = None
        for ext in (".png", ".jpg", ".jpeg", ".webp"):
            cand = os.path.join(export, sku + ext)
            if os.path.exists(cand):
                dst = cand
                break
        if not (dst and os.path.exists(src)):
            continue
        a = Image.open(src).convert("RGB").resize((520, 520))
        b = Image.open(dst).convert("RGB").resize((520, 520))
        out = Image.new("RGB", (1064, 540), (255, 255, 255))
        out.paste(a, (0, 10))
        out.paste(b, (544, 10))
        path = os.path.join(DOCS, "compare_%s.png" % sku)
        out.save(path)
        made.append(path)
    report["compare_images"] = made
    with open(os.path.join(DOCS, "task3_verify.json"), "w", encoding="utf-8") as fh:
        json.dump(report, fh, ensure_ascii=False, indent=1)
    print(json.dumps({k: report[k] for k in ("export_dir", "file_count", "naming_ok",
                                            "all_white_bg", "white_bg_count", "compare_images")},
                     ensure_ascii=False, indent=1))
    bad = [r for r in rows if not r.get("white_bg")]
    if bad:
        print("非纯白底的行：", json.dumps(bad[:5], ensure_ascii=False)[:800])


if __name__ == "__main__":
    main()
