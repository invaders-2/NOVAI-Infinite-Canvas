#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""量「热」抠图耗时：同一后端进程里连续对两张不同真照片调 /api/image/matting(mode=local)。

第 1 张含模型加载（冷），第 2 张是热路径。结果写 JSON。
"""
import json, os, shutil, sys, time, urllib.request

BASE = os.environ.get("NOVAI_BASE", "http://127.0.0.1:3952")
SRC_DIR = "DATA_ROOT/folder-30"
UP = "DATA_ROOT/assets/uploads"
OUT = sys.argv[1] if len(sys.argv) > 1 else "DATA_ROOT/matting-hot.json"


def upload(sku):
    os.makedirs(UP, exist_ok=True)
    name = "hot_%s.jpg" % sku
    shutil.copy(os.path.join(SRC_DIR, sku + ".jpg"), os.path.join(UP, name))
    return "/assets/uploads/" + name


def call(url):
    body = json.dumps({"url": url, "mode": "local"}).encode()
    req = urllib.request.Request(BASE + "/api/image/matting", data=body,
                                 headers={"Content-Type": "application/json"}, method="POST")
    t0 = time.time()
    with urllib.request.urlopen(req, timeout=900) as resp:
        data = json.load(resp)
    return round(time.time() - t0, 1), data


def main():
    skus = sys.argv[2].split(",") if len(sys.argv) > 2 else ["SKU-A001", "SKU-A002"]
    rows = []
    for sku in skus:
        url = upload(sku)
        elapsed, resp = call(url)
        rows.append({"sku": sku, "url": url, "elapsed_s": elapsed, "response": resp})
        print(sku, "elapsed", elapsed, "s ->", resp.get("url"), flush=True)
    payload = {"base": BASE, "runs": rows,
               "note": "同一后端进程连续调用；第 1 张含 onnxruntime 模型加载"}
    json.dump(payload, open(OUT, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print("saved", OUT)


if __name__ == "__main__":
    main()
