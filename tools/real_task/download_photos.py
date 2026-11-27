#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""下载 30 张真实商品照片（Wikimedia Commons，CC0 / 公有领域 / CC BY / CC BY-SA），
裁成 900x900 存成 SKU-A001..A030，并写来源清单 photos.json。

只裁切/缩放，不画图、不合成。每张记录：Commons 文件页、直链、许可证、作者。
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
API = "https://commons.wikimedia.org/w/api.php"
UA = {"User-Agent": "NOVAI-real-task/1.0 (local verification; contact: local)"}

QUERIES = [
    "bottle on wooden table", "ceramic mug coffee table", "leather wallet desk",
    "backpack mountain trail", "sneakers on pavement", "wristwatch on wrist",
    "sunglasses on sand", "headphones on desk", "camera on table",
    "perfume bottle dresser", "teddy bear bed", "wooden chair living room",
    "table lamp bedroom", "cast iron pan kitchen", "chef knife cutting board",
    "plant pot windowsill", "candle holder table", "scarf hanging",
    "wool hat snow", "leather gloves", "book on table", "notebook pen desk",
    "umbrella rain street", "bicycle helmet", "water bottle hiking",
    "tea tin kitchen", "honey jar breakfast", "coffee beans bag",
    "chocolate bar table", "soap bar bathroom",
]

OK_LICENSES = ("cc0", "public domain", "cc by", "cc-by", "pd")


def api(params, tries=5):
    url = API + "?" + urllib.parse.urlencode(params)
    last = None
    for i in range(tries):
        req = urllib.request.Request(url, headers=UA)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return json.load(resp)
        except Exception as exc:  # noqa: BLE001
            last = exc
            time.sleep(2.0 * (i + 1) + 1.0)
    raise last


def search(term, limit=12):
    data = api({
        "action": "query", "format": "json", "generator": "search",
        "gsrsearch": "filetype:bitmap " + term, "gsrnamespace": "6", "gsrlimit": str(limit),
        "prop": "imageinfo", "iiprop": "url|extmetadata|size|mime", "iiurlwidth": "1400",
    })
    pages = (data.get("query") or {}).get("pages") or {}
    return list(pages.values())


def pick(pages, used_titles, keywords=()):
    scored = []
    for p in pages:
        title = str(p.get("title") or "").lower()
        score = sum(1 for k in keywords if k in title)
        scored.append((score, p))
    scored.sort(key=lambda x: -x[0])
    for score, p in scored:
        title = str(p.get("title") or "")
        if score <= 0 and keywords:
            continue
        if title in used_titles:
            continue
        ii = (p.get("imageinfo") or [{}])[0]
        if str(ii.get("mime") or "") not in ("image/jpeg", "image/png"):
            continue
        md = ii.get("extmetadata") or {}
        lic = str((md.get("LicenseShortName") or {}).get("value") or "")
        low = lic.lower()
        if not any(k in low for k in OK_LICENSES):
            continue
        if int(ii.get("width") or 0) < 900 or int(ii.get("height") or 0) < 900:
            continue
        return p, ii, md, lic
    return None, None, None, None


def fetch(url, path):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=60) as resp, open(path, "wb") as fh:
        fh.write(resp.read())


def square(src, dst, size=900):
    with Image.open(src) as raw:
        img = raw.convert("RGB")
        w, h = img.size
        side = min(w, h)
        left, top = (w - side) // 2, (h - side) // 2
        img = img.crop((left, top, left + side, top + side)).resize((size, size), Image.LANCZOS)
        img.save(dst, quality=93)


def main():
    os.makedirs(OUT, exist_ok=True)
    for name in os.listdir(OUT):
        if name.lower().endswith((".jpg", ".jpeg", ".png")):
            os.remove(os.path.join(OUT, name))
    manifest, used, tmp = [], set(), "/tmp/photo-dl"
    os.makedirs(tmp, exist_ok=True)
    for idx, term in enumerate(QUERIES, start=1):
        sku = "SKU-A%03d" % idx
        picked = None
        keywords = tuple(w.lower() for w in term.replace(",", " ").split() if len(w) > 2)
        for attempt_term in (term, term.split()[0] + " object", term.split()[0]):
            pages = search(attempt_term)
            page, ii, md, lic = pick(pages, used, keywords if attempt_term != term.split()[0] else ())
            if page:
                picked = (attempt_term, page, ii, md, lic)
                break
            time.sleep(1.5)
        if not picked:
            print("MISS", sku, term, flush=True)
            continue
        attempt_term, page, ii, md, lic = picked
        title = str(page.get("title") or "")
        used.add(title)
        raw_path = os.path.join(tmp, sku + ".orig")
        url = ii.get("thumburl") or ii.get("url")
        try:
            fetch(url, raw_path)
        except Exception as exc:  # noqa: BLE001
            print("DL FAIL", sku, repr(exc)[:120], flush=True)
            continue
        dst = os.path.join(OUT, sku + ".jpg")
        square(raw_path, dst)
        artist = str((md.get("Artist") or {}).get("value") or "")
        artist = artist.replace("<", " <")[:120]
        manifest.append({
            "sku": sku, "query": term, "matched_query": attempt_term,
            "commons_title": title,
            "commons_page": "https://commons.wikimedia.org/wiki/" + urllib.parse.quote(title.replace(" ", "_")),
            "image_url": url,
            "license": lic,
            "artist": artist,
            "credit": str((md.get("Credit") or {}).get("value") or "")[:160],
            "local_file": dst,
        })
        print("OK", sku, lic, title[:60], flush=True)
        time.sleep(1.2)
    if MANIFEST:
        os.makedirs(os.path.dirname(MANIFEST), exist_ok=True)
        with open(MANIFEST, "w", encoding="utf-8") as fh:
            json.dump({"count": len(manifest), "items": manifest}, fh, ensure_ascii=False, indent=1)
    print("total", len(manifest), flush=True)


if __name__ == "__main__":
    main()