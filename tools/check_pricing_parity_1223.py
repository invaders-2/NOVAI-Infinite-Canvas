#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Creem 二次审核（2026-12-23）：官网 /pricing 六档数字 ↔ 网关 creem.PACK_SPECS 比对。

用法：
    python3 tools/check_pricing_parity_1223.py \
        --site pricing.html \
        --gateway ../_wt-gw-creem1223/novai_gateway/creem.py

退出码 0 = 六档数字一致；非 0 = 有差异（打印逐项）。
"""
from __future__ import annotations

import argparse
import os
import re
import sys


def load_gateway_packs(path):
    with open(path, encoding="utf-8") as fh:
        text = fh.read()
    packs = []
    for m in re.finditer(r'"amount_usd"\s*:\s*([0-9.]+)\s*,\s*"credits"\s*:\s*([0-9]+)', text):
        packs.append((float(m.group(1)), int(m.group(2))))
    return packs


def load_site_packs(path):
    with open(path, encoding="utf-8") as fh:
        text = fh.read()
    rows = re.findall(
        r"<tr><td>\$([0-9]+\.[0-9]{2})</td><td>([0-9,]+)</td><td>\$([0-9]+\.[0-9]{5})</td></tr>",
        text,
    )
    return [(float(a), int(b.replace(",", "")), c) for a, b, c in rows]


def main() -> int:
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser()
    ap.add_argument("--site", default=os.path.join(here, "..", "pricing.html"))
    ap.add_argument("--gateway", default=os.environ.get("NOVAI_GATEWAY_CREEM", ""))
    args = ap.parse_args()
    if not args.gateway:
        print("需要 --gateway <novai_gateway/creem.py> 或 NOVAI_GATEWAY_CREEM", file=sys.stderr)
        return 2

    gw = load_gateway_packs(args.gateway)
    site = load_site_packs(args.site)
    if not gw:
        print("网关 PACK_SPECS 没读到（检查文件路径）", file=sys.stderr)
        return 2

    # 页面中英两张表；每张都要正好六档（停售档不在页面里时也只比在售档，数量不硬编码）
    print("gateway packs:", gw)
    print("site rows:", len(site), "(含中文/英文两表)")
    if len(site) % 2 != 0:
        print("FAIL: 页面两张表行数不是偶数")
        return 1
    half = len(site) // 2
    for label, part in (("中文表", site[:half]), ("English 表", site[half:])):
        got = [(a, c) for a, c, _ in part]
        if got != gw:
            print("FAIL", label, "数字与网关不一致：", got, "!=", gw)
            return 1
        for amount, credits, unit in part:
            want = "%.5f" % (amount / credits)
            if unit != want:
                print("FAIL", label, "%s / %s 的单价写成 %s，应为 %s" % (amount, credits, unit, want))
                return 1
    print("PASS: 官网 pricing.html 的中文/English 六档（价格/积分/每积分单价）与网关 PACK_SPECS 完全一致")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
