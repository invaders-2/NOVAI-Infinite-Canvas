#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""手工指定一张 Openverse 图片下载并裁 900x900（用于替换自动挑错的槽位）。"""
import json, os, sys, urllib.request
from PIL import Image

sku, url, title, license_name, landing = sys.argv[1:6]
out_dir = "DATA_ROOT/folder-30"
req = urllib.request.Request(url, headers={"User-Agent": "NOVAI-local/1.0"})
tmp = "/tmp/manual_dl.orig"
with urllib.request.urlopen(req, timeout=90) as r, open(tmp, "wb") as fh:
    fh.write(r.read())
with Image.open(tmp) as raw:
    img = raw.convert("RGB")
    w, h = img.size
    side = min(w, h)
    left, top = (w - side) // 2, (h - side) // 2
    img.crop((left, top, left + side, top + side)).resize((900, 900), Image.LANCZOS).save(
        os.path.join(out_dir, sku + ".jpg"), quality=93)
item = {"sku": sku, "title": title, "source": "openverse", "license": license_name,
        "image_url": url, "foreign_landing_url": landing, "local_file": os.path.join(out_dir, sku + ".jpg")}
path = "/tmp/manual-photos.json"
data = {"items": []}
if os.path.exists(path):
    data = json.load(open(path))
data["items"] = [x for x in data["items"] if x["sku"] != sku] + [item]
json.dump(data, open(path, "w"), ensure_ascii=False, indent=1)
print("saved", sku, title)
