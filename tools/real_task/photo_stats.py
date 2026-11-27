#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""统计 30 张真实照片：尺寸、边缘像素是否纯白（证明不是白底棚拍）。"""
import json, os, sys
from PIL import Image

d = sys.argv[1]
rows = []
for i in range(1, 31):
    p = os.path.join(d, "SKU-A%03d.jpg" % i)
    with Image.open(p) as im:
        im = im.convert("RGB")
        w, h = im.size
        pts = [(2, 2), (w - 3, 2), (2, h - 3), (w - 3, h - 3)]
        vals = [im.getpixel(x) for x in pts]
    white = sum(1 for v in vals if min(v) >= 250)
    rows.append({"sku": "SKU-A%03d" % i, "size": [w, h], "corners": vals, "white_corners": white})
nonwhite = sum(1 for r in rows if r["white_corners"] < 4)
print(json.dumps({"count": len(rows), "not_all_white_bg": nonwhite, "sample": rows[:3]}, ensure_ascii=False))
json.dump(rows, open("/tmp/photo-stats.json", "w"), ensure_ascii=False, indent=1)
