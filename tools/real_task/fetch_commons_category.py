#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""按 Wikimedia Commons 分类抓真实商品照片（分类成员基本都是实拍），裁 900x900。

用法：python3 fetch_commons_category.py <out_dir> <manifest.json> <sku> <category> [count]
输出：out_dir/<sku>.jpg + 追加/更新 manifest
"""
from __future__ import annotations

import json
import os
import sys
import time
import urllib.parse
import urllib.request

from PIL import Image

API = "https://commons.wikimedia.org/w/api.php"
UA = {"User-Agent": "NOVAI-real-task/1.0 (local verification)"}
BAD_WORDS = ("diagram", "logo", "map", "chart", "spectrum", "graph", "drawing", "poster",
             "advertisement", "infographic", "coat of arms", "icon", "sketch")


def api(params, tries=5):
    url = API + "?" + urllib.parse.urlencode(params)
    last = None
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=30) as resp:
                return json.load(resp)
        except Exception as exc:  # noqa: BLE001
            last = exc
            time.sleep(2.0 * (i + 1))
    raise last


def category_files(cat, limit=20):
    data = api({"action": "query", "format": "json", "list": "categorymembers",
                "cmtitle": "Category:" + cat, "cmtype": "file", "cmlimit": str(limit)})
    return [m["title"] for m in (data.get("query") or {}).get("categorymembers") or []]


def imageinfo(titles):
    out = {}
    for i in range(0, len(titles), 10):
        chunk = titles[i:i + 10]
        data = api({"action": "query", "format": "json", "titles": "|".join(chunk),
                    "prop": "imageinfo", "iiprop": "url|extmetadata|size|mime", "iiurlwidth": "1600"})
        for p in ((data.get("query") or {}).get("pages") or {}).values():
            ii = (p.get("imageinfo") or [{}])[0]
            out[p.get("title")] = ii
    return out


def ok_license(ii):
    md = ii.get("extmetadata") or {}
    lic = str((md.get("LicenseShortName") or {}).get("value") or "").lower()
    return any(k in lic for k in ("cc0", "public domain", "cc by", "pd")), lic, md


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
    out_dir, manifest_path, sku, cat = sys.argv[1:5]
    count = int(sys.argv[5]) if len(sys.argv) > 5 else 1
    os.makedirs(out_dir, exist_ok=True)
    titles = [t for t in category_files(cat, 40) if not any(b in t.lower() for b in BAD_WORDS)]
    infos = imageinfo(titles)
    picked = 0
    manifest = {"items": []}
    if os.path.exists(manifest_path):
        manifest = json.load(open(manifest_path, encoding="utf-8"))
    for title in titles:
        if picked >= count:
            break
        ii = infos.get(title) or {}
        if str(ii.get("mime") or "") not in ("image/jpeg", "image/png"):
            continue
        if int(ii.get("width") or 0) < 900 or int(ii.get("height") or 0) < 900:
            continue
        good, lic, md = ok_license(ii)
        if not good:
            continue
        url = ii.get("thumburl") or ii.get("url")
        tmp_path = "/tmp/commons_tmp.jpg"
        try:
            fetch(url, tmp_path)
            square(tmp_path, os.path.join(out_dir, sku + ".jpg"))
        except Exception as exc:  # noqa: BLE001
            print("FAIL", title, repr(exc)[:100], flush=True)
            continue
        item = {
            "sku": sku, "title": title.replace("File:", ""), "source": "wikimedia-commons",
            "commons_page": "https://commons.wikimedia.org/wiki/" + urllib.parse.quote(title.replace(" ", "_")),
            "image_url": url, "license": lic,
            "artist": str((md.get("Artist") or {}).get("value") or "")[:160],
            "credit": str((md.get("Credit") or {}).get("value") or "")[:160],
            "category": cat,
            "local_file": os.path.join(out_dir, sku + ".jpg"),
        }
        manifest["items"] = [x for x in manifest.get("items", []) if x.get("sku") != sku] + [item]
        manifest["count"] = len(manifest["items"])
        json.dump(manifest, open(manifest_path, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
        print("OK", sku, lic, title[:60], flush=True)
        picked += 1
        time.sleep(0.8)
    if not picked:
        print("MISS", sku, cat, flush=True)


if __name__ == "__main__":
    main()
