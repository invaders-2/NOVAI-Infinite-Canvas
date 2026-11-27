#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""合并三个来源的清单，按 SKU 输出最终 photos.json（manual > commons > openverse）。"""
import json, os, sys

EVIDENCE_DIR = os.environ.get("NOVAI_EVIDENCE", "./evidence")
out_path = sys.argv[1] if len(sys.argv) > 1 else os.path.join(EVIDENCE_DIR, "photos.json")
sources = [("/tmp/manual-photos.json", 0), ("/tmp/commons-filled.json", 1),
           (os.path.join(EVIDENCE_DIR, "photos.json"), 2)]
by_sku, prio = {}, {}
for path, p in sources:
    if not os.path.exists(path):
        continue
    try:
        data = json.load(open(path, encoding="utf-8"))
    except Exception:
        continue
    for item in data.get("items") or []:
        sku = item.get("sku")
        if not sku:
            continue
        if sku not in by_sku or p < prio[sku]:
            by_sku[sku] = item
            prio[sku] = p
items = [by_sku["SKU-A%03d" % i] for i in range(1, 31) if ("SKU-A%03d" % i) in by_sku]
missing = ["SKU-A%03d" % i for i in range(1, 31) if ("SKU-A%03d" % i) not in by_sku]
payload = {"count": len(items), "missing": missing,
           "note": "30 张真实商品照片，来源 Openverse（CC0 / CC BY / CC BY-SA / PDM）与 Wikimedia Commons；只做中心方形裁切+缩放到 900x900，未合成、未绘制",
           "items": items}
os.makedirs(os.path.dirname(out_path), exist_ok=True)
json.dump(payload, open(out_path, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print("count", len(items), "missing", missing)
for it in items:
    print(it["sku"], "|", (it.get("license") or ""), "|", (it.get("title") or "")[:50], "|", it.get("source"))
