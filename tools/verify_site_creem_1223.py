#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Creem 二次审核（2026-12-23）官网整改的机器验收。"""
from __future__ import annotations

import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
PAGES = ["index.html", "docs.html", "pricing.html", "legal/terms.html",
         "legal/refund.html", "legal/privacy.html", "legal/acceptable-use.html"]


def read(name):
    with open(os.path.join(ROOT, name), encoding="utf-8") as fh:
        return fh.read()


def main():
    bad = []
    for name in PAGES + ["community.html"]:
        body = read(name)
        if "novai.club" in body and "@" in body:
            for m in re.finditer(r"[A-Za-z0-9._%+-]+@novai\.club", body):
                bad.append("%s 仍有旧邮箱 %s" % (name, m.group(0)))
        for old in ("lwp19940324@gmail.com", "hello@novai.club"):
            if old in body:
                bad.append("%s 仍有旧邮箱 %s" % (name, old))
    for name in PAGES:
        body = read(name)
        if "support@novai.site" not in body:
            bad.append("%s 缺 support@novai.site" % name)
        if 'href="/pricing"' not in body and "pricing.html" not in body and name != "docs.html":
            bad.append("%s 没有价格页链接" % name)
    docs = read("docs.html")
    for word in ("数字人", "口播", "对口型"):
        if word in docs:
            bad.append("docs.html 仍有「%s」" % word)
    if "8 种方式" in docs:
        bad.append("docs.html 的 8 种方式标题没改成 7 种")
    index = read("index.html")
    if 'href="/pricing"' not in index:
        bad.append("index.html 导航/页脚没有 /pricing 链接")
    if 'href="/legal/acceptable-use"' not in index:
        bad.append("index.html 页脚没有 acceptable-use 链接")
    terms = read("legal/terms.html")
    for phrase in ("换脸、深度伪造及任何其他面部替换", "数字人口播或对口型视频", "邮箱验证码登录"):
        if phrase not in terms:
            bad.append("terms.html 缺 %s" % phrase)
    if "邀请码注册" in terms:
        bad.append("terms.html 还说邀请码注册")
    refund = read("legal/refund.html")
    for phrase in ("重复扣款", "付款成功但积分未到账", "购买时公布的政策", "60 天"):
        if phrase not in refund:
            bad.append("refund.html 缺 %s" % phrase)
    for phrase in ("7 日内", "超过 7 日", "Stripe", "EPay", "支付宝", "微信"):
        if phrase in refund:
            bad.append("refund.html 还有旧政策词 %s" % phrase)
    acceptable = read("legal/acceptable-use.html")
    for phrase in ("face swaps, deepfakes, and any other face replacement",
                   "talking-portrait or lip-sync video",
                   "own provider key go directly"):
        if phrase not in acceptable.lower():
            bad.append("acceptable-use.html 缺 %s" % phrase)

    title_match = re.search(r"<title>(.*?)</title>", acceptable, re.IGNORECASE | re.DOTALL)
    acceptable_title = title_match.group(1) if title_match else ""
    if "可接受使用政策" not in acceptable_title or "积分与退款政策" in acceptable_title:
        bad.append("acceptable-use.html 的 <title> 应为「可接受使用政策」")
    if "novai.club" in terms:
        bad.append("terms.html 仍有旧域名 novai.club")

    if bad:
        print("FAIL")
        for item in bad:
            print(" -", item)
        return 1
    print("PASS: 官网 Creem 二次审核整改验收（邮箱 / pricing / refund / terms / acceptable-use / docs）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
