#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""列 Openverse 候选（标题/许可/尺寸），用于人工挑图。用法：python3 ov_candidates.py "<query>" [n]"""
import json, sys, urllib.parse, urllib.request
q = sys.argv[1]; n = int(sys.argv[2]) if len(sys.argv) > 2 else 12
params = {"q": q, "license": "cc0,by,by-sa,pdm", "page_size": str(n), "mature": "false"}
url = "https://api.openverse.org/v1/images/?" + urllib.parse.urlencode(params)
req = urllib.request.Request(url, headers={"User-Agent": "NOVAI-local/1.0"})
with urllib.request.urlopen(req, timeout=30) as r:
    d = json.load(r)
for i, it in enumerate(d.get("results") or []):
    print(i, "|", (it.get("title") or "")[:70], "|", it.get("license"), it.get("license_version"),
          "|", it.get("width"), "x", it.get("height"), "|", (it.get("url") or "")[:90])
