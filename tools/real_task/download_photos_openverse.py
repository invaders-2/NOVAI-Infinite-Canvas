#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""从 Openverse（聚合 CC0 / CC BY / CC BY-SA / 公有领域）下载 30 张真实商品照片。

只做裁切/缩放（中心方形裁到 900x900），不画图、不合成。每张记录标题、落地页、原图直链、
许可证与版本、作者，写进 photos.json。
"""
from __future__ import annotations

DATA_ROOT = os.environ.get("NOVAI_DATA_ROOT", "/tmp/novai-rerun")
REAL_ROOT = os.environ.get("NOVAI_REAL_ROOT", "/tmp/novai-real")

import json
import os
import sys
import time
import urllib.parse
import urllib.request

from PIL import Image

OUT = sys.argv[1] if len(sys.argv) > 1 else "DATA_ROOT/folder-30"
MANIFEST = sys.argv[2] if len(sys.argv) > 2 else None
API = "https://api.openverse.org/v1/images/"
UA = {"User-Agent": "NOVAI-real-task/1.0 (local verification)"}

QUERIES = [
    ("mug", ["ceramic coffee mug", "coffee mug on table", "cup of coffee"]),
    ("bottle", ["glass water bottle", "water bottle on table", "bottle of water"]),
    ("backpack", ["backpack on the ground", "backpack bag", "rucksack"]),
    ("sneakers", ["pair of sneakers", "running shoes", "sneakers"]),
    ("watch", ["wristwatch", "watch on table", "wrist watch"]),
    ("sunglasses", ["sunglasses", "sunglasses on table"]),
    ("headphones", ["headphones", "headphones on desk"]),
    ("camera", ["vintage camera", "camera on table", "photo camera"]),
    ("perfume", ["perfume bottle", "perfume", "bottle of perfume"]),
    ("teddy", ["teddy bear", "stuffed bear"]),
    ("lamp", ["table lamp", "desk lamp", "lamp on table"]),
    ("skillet", ["cast iron skillet", "frying pan", "skillet"]),
    ("knife", ["chef knife", "kitchen knife", "knife on cutting board"]),
    ("plant", ["potted plant", "houseplant in pot", "plant in pot"]),
    ("candle", ["candle holder", "candle on table", "burning candle"]),
    ("scarf", ["wool scarf", "scarf", "knitted scarf"]),
    ("beanie", ["knitted hat", "beanie hat", "wool hat"]),
    ("gloves", ["leather gloves", "gloves", "pair of gloves"]),
    ("book", ["stack of books", "books on table", "open book"]),
    ("notebook", ["notebook and pen", "notebook", "notebook on desk"]),
    ("umbrella", ["umbrella", "umbrella in rain"]),
    ("helmet", ["bicycle helmet", "helmet", "cycling helmet"]),
    ("teapot", ["ceramic teapot", "teapot"]),
    ("honey", ["jar of honey", "honey jar", "honey"]),
    ("coffee", ["coffee beans", "bag of coffee", "roasted coffee beans"]),
    ("chocolate", ["chocolate bar", "chocolate", "bar of chocolate"]),
    ("soap", ["bar of soap", "soap", "handmade soap"]),
    ("basket", ["wicker basket", "basket", "woven basket"]),
    ("clock", ["wall clock", "clock on wall", "alarm clock"]),
    ("vase", ["ceramic vase", "vase with flowers", "flower vase"]),
]

ALLOW = {"cc0", "by", "by-sa", "pdm"}


def api(query, page_size=15):
    params = {"q": query, "license": "cc0,by,by-sa,pdm", "page_size": str(page_size), "mature": "false"}
    url = API + "?" + urllib.parse.urlencode(params)
    last = None
    for i in range(5):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=30) as resp:
                return json.load(resp)
        except Exception as exc:  # noqa: BLE001
            last = exc
            time.sleep(2.0 * (i + 1))
    raise last


def fetch(url, path):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=90) as resp, open(path, "wb") as fh:
        fh.write(resp.read())


def square(src, dst, size=900):
    with Image.open(src) as raw:
        img = raw.convert("RGB")
        w, h = img.size
        side = min(w, h)
        left, top = (w - side) // 2, (h - side) // 2
        img.crop((left, top, left + side, top + side)).resize((size, size), Image.LANCZOS).save(dst, quality=93)


def main():
    os.makedirs(OUT, exist_ok=True)
    for name in os.listdir(OUT):
        if name.lower().endswith((".jpg", ".jpeg", ".png")):
            os.remove(os.path.join(OUT, name))
    manifest, used = [], set()
    tmp = "/tmp/photo-dl-open"
    os.makedirs(tmp, exist_ok=True)
    for idx, (kw, queries) in enumerate(QUERIES, start=1):
        sku = "SKU-A%03d" % idx
        chosen, used_query = None, ""
        for query in queries:
            try:
                data = api(query)
            except Exception as exc:  # noqa: BLE001
                print("API FAIL", sku, query, repr(exc)[:100], flush=True)
                continue
            for it in data.get("results") or []:
                title = str(it.get("title") or "")
                if title in used:
                    continue
                lic = str(it.get("license") or "").lower()
                if lic not in ALLOW:
                    continue
                if int(it.get("width") or 0) < 900 or int(it.get("height") or 0) < 900:
                    continue
                low = title.lower()
                tags = str(it.get("tags") or "").lower()
                if kw not in low and kw not in tags:
                    continue
                chosen, used_query = it, query
                break
            if chosen:
                break
            time.sleep(1.6)
        if not chosen:
            print("MISS", sku, kw, flush=True)
            continue
        title = str(chosen.get("title") or "")
        used.add(title)
        raw_path = os.path.join(tmp, sku + ".orig")
        try:
            fetch(chosen.get("url") or chosen.get("thumbnail"), raw_path)
            square(raw_path, os.path.join(OUT, sku + ".jpg"))
        except Exception as exc:  # noqa: BLE001
            print("DL FAIL", sku, repr(exc)[:120], flush=True)
            continue
        manifest.append({
            "sku": sku, "query": used_query, "keyword": kw,
            "title": title.strip(),
            "source": "openverse",
            "foreign_landing_url": chosen.get("foreign_landing_url"),
            "creator": chosen.get("creator"),
            "creator_url": chosen.get("creator_url"),
            "license": chosen.get("license"),
            "license_version": chosen.get("license_version"),
            "license_url": chosen.get("license_url"),
            "provider": chosen.get("provider"),
            "image_url": chosen.get("url"),
            "original_size": [chosen.get("width"), chosen.get("height")],
            "local_file": os.path.join(OUT, sku + ".jpg"),
        })
        print("OK", sku, chosen.get("license"), title[:56].replace("\n", " "), flush=True)
        time.sleep(1.5)
    if MANIFEST:
        os.makedirs(os.path.dirname(MANIFEST), exist_ok=True)
        with open(MANIFEST, "w", encoding="utf-8") as fh:
            json.dump({"count": len(manifest), "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
                       "source": "Openverse API (CC0 / CC BY / CC BY-SA / PDM)", "items": manifest},
                      fh, ensure_ascii=False, indent=1)
    print("total", len(manifest), flush=True)


if __name__ == "__main__":
    main()