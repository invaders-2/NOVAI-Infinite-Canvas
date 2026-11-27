#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""准备项 3/4：把一张真实照片放进素材目录，验证 GET 可取，再用产品自带本地抠图（RMBG）跑一次并做像素检查。"""
import json
import os
import shutil
import sys
import urllib.request

from PIL import Image

BASE = os.environ.get("NOVAI_BASE", "http://127.0.0.1:3952")
ASSETS = "DATA_ROOT/assets/uploads"
SRC = "DATA_ROOT/folder-30/SKU-A001.jpg"


def post_json(path, body):
    req = urllib.request.Request(BASE + path, data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=180) as resp:
        return json.load(resp)


def get_code(path):
    with urllib.request.urlopen(BASE + path, timeout=30) as resp:
        return resp.status, len(resp.read())


def main():
    os.makedirs(ASSETS, exist_ok=True)
    name = "product_real_SKU-A001.jpg"
    shutil.copy(SRC, os.path.join(ASSETS, name))
    url = "/assets/uploads/" + name
    code, size = get_code(url)
    print("GET", url, "->", code, size, "bytes")
    status = json.load(urllib.request.urlopen(BASE + "/api/matting/model/status", timeout=20))
    print("model", {k: status.get(k) for k in ("downloaded", "available", "runtime_ready")})
    result = post_json("/api/image/matting", {"url": url, "mode": "local"})
    print("matting resp", json.dumps(result, ensure_ascii=False)[:300])
    out_url = result.get("url") or ""
    local = os.path.join("DATA_ROOT/assets", out_url.replace("/assets/", ""))
    with Image.open(local) as im:
        rgba = im.convert("RGBA")
        w, h = rgba.size
        corners = [rgba.getpixel(p) for p in ((2, 2), (w - 3, 2), (2, h - 3), (w - 3, h - 3))]
        center = rgba.getpixel((w // 2, h // 2))
        alpha = rgba.getchannel("A")
        hist = alpha.histogram()
        transparent = sum(hist[:10])
        print("out", local, rgba.size, "corners", corners, "center", center)
        print("alpha: transparent_px", transparent, "opaque_px", sum(hist[250:]))
        print("is_transparent_png", im.format, im.mode, "corners_alpha", [c[3] for c in corners])
    with open("DATA_ROOT/matting-check.json", "w", encoding="utf-8") as fh:
        json.dump({"input_url": url, "get": [code, size], "model": status, "response": result,
                   "output_local": local, "corners": corners, "center": center,
                   "transparent_px": transparent, "opaque_px": sum(hist[250:])}, fh, ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
