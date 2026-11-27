#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""量化单张本地抠图耗时（900x900 真照片），用于对照 MCP 单次调用 120s 超时。"""
import json, time, urllib.request

BASE = "http://127.0.0.1:3952"
body = json.dumps({"url": "/assets/uploads/product_real_SKU-A001.jpg", "mode": "local"}).encode()
req = urllib.request.Request(BASE + "/api/image/matting", data=body,
                             headers={"Content-Type": "application/json"}, method="POST")
t0 = time.time()
with urllib.request.urlopen(req, timeout=600) as resp:
    out = json.load(resp)
elapsed = round(time.time() - t0, 1)
print(json.dumps({"elapsed_s": elapsed, "response": out}, ensure_ascii=False))
json.dump({"elapsed_s": elapsed, "response": out}, open("/tmp/matting-timing.json", "w"), ensure_ascii=False, indent=1)
