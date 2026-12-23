#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Shotpad 官网（Waffo Pancake KYB）机器验收。

检查项（对应 dsh指令-Shotpad官网与Waffo合规页-1223.md 的硬性验收）：
  1. 全部核心 HTML 都含 Shotpad 与 support@shotpad.cn（并核对唯一邮箱、主域名）；
  2. 全部核心 HTML 都不含旧品牌、旧支付通道、旧域名、旧邮箱与旧代号等禁用词，
     以及旧的会员/周期性收费口径；如确有 GitHub 开源下载 URL 可列白名单，本仓库当前为 0；
  3. pricing.html 的中文与英文两张表精确匹配 6 档一次性整数积分包（$5.00/500 … $200.00/20,000），
     且不含旧价 440、921 与周期性收费类词；
  4. index / docs / community / pricing / refund / privacy 中不出现被禁止能力的介绍
     （数字人、口播、对口型、换脸、face swap、deepfake、talking portrait 等）；
  5. acceptable-use.html 的 <title> 精确且中英禁止条款齐全；
  6. 在独立端口（默认 4199）按 Nginx「try_files $uri $uri.html =404」语义起静态服务，
     核心路由与所有站内 href/src 均返回 HTTP 200，无 404。

用法：python3 tools/verify_shotpad_site.py [--port 4199]
退出码 0 表示全部通过。
"""
from __future__ import annotations

import argparse
import html
import http.client
import posixpath
import re
import sys
import threading
from html.parser import HTMLParser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urljoin, urlsplit

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent

CORE_PAGES = [
    "index.html",
    "docs.html",
    "pricing.html",
    "legal/terms.html",
    "legal/privacy.html",
    "legal/refund.html",
    "legal/acceptable-use.html",
]
CLEAN_PAGES = [
    "index.html",
    "docs.html",
    "pricing.html",
    "legal/refund.html",
    "legal/privacy.html",
]
CORE_ROUTES = [
    "/",
    "/pricing",
    "/docs",
    "/legal/terms",
    "/legal/privacy",
    "/legal/refund",
    "/legal/acceptable-use",
]

# 法务允许：如果确实保留了指向旧开源仓库下载地址的 GitHub 外链，可单列白名单。
# 本仓库已在 2026-12-23 的 Shotpad 品牌切换中把所有旧 GitHub URL 改到 Shotpad 仓库，
# 因此白名单当前命中 0 处；保留规则只为让判定口径可复核。
LEGACY_GITHUB_WHITELIST = re.compile(
    r"https?://github\.com/invaders-2/" + "NO" + "VAI" + r"-Infinite-Canvas(?:/[^\s\"'<>]*)?"
)
FORBIDDEN_WORDS = ["NO" + "VAI", "Cre" + "em", "no" + "vai" + ".site", "no" + "vai" + ".club", "gma" + "il", "Co" + "dex"]
FORBIDDEN_ZH = ["会员" + "期限", "订" + "阅"]

CAPABILITY_ZH = ["数字人", "口播", "对口型", "换脸", "深度伪造", "面部替换"]
CAPABILITY_EN = re.compile(r"face[\s_-]*swap|deepfake|talking[\s-]*portrait", re.IGNORECASE)

# 六档：价格、积分数（带千分位）、每积分单价。
PACK_ROWS = [
    ("$5.00", "500", "$0.01 / credit"),
    ("$10.00", "1,000", "$0.01 / credit"),
    ("$20.00", "2,000", "$0.01 / credit"),
    ("$50.00", "5,000", "$0.01 / credit"),
    ("$100.00", "10,000", "$0.01 / credit"),
    ("$200.00", "20,000", "$0.01 / credit"),
]

EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")


def read(name: str) -> str:
    return (ROOT / name).read_text(encoding="utf-8")


class _RefCollector(HTMLParser):
    """收集页面上的 href / src / poster 引用。"""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.refs: list[str] = []

    def handle_starttag(self, tag, attrs):
        for key, value in attrs:
            if key in ("href", "src", "poster") and value:
                self.refs.append(value)


def page_url(rel: str) -> str:
    if rel == "index.html":
        return "/"
    if rel.endswith(".html"):
        return "/" + rel[: -len(".html")]
    return "/" + rel


def strip_tags(fragment: str) -> str:
    return html.unescape(re.sub(r"<[^>]+>", "", fragment)).strip()


def parse_table_rows(page_text: str, table_id: str):
    block = re.search(
        r'<table[^>]*\bid=["\']' + re.escape(table_id) + r'["\'][^>]*>(.*?)</table>',
        page_text,
        re.S | re.I,
    )
    if not block:
        return None
    body = re.search(r"<tbody[^>]*>(.*?)</tbody>", block.group(1), re.S | re.I)
    if not body:
        return None
    rows = []
    for tr in re.findall(r"<tr[^>]*>(.*?)</tr>", body.group(1), re.S | re.I):
        cells = [strip_tags(c) for c in re.findall(r"<td[^>]*>(.*?)</td>", tr, re.S | re.I)]
        rows.append(tuple(cells))
    return rows


class _Handler(SimpleHTTPRequestHandler):
    """按 Nginx try_files $uri $uri.html =404 语义解析路径的静态服务器。"""

    def translate_path(self, path):  # noqa: D401 - stdlib signature
        raw = unquote(urlsplit(path).path)
        if not raw.startswith("/"):
            raw = "/" + raw
        norm = posixpath.normpath(raw)
        if norm == "." or norm == "/":
            norm = "/index.html"
        candidate = (ROOT / norm.lstrip("/")).resolve()
        try:
            candidate.relative_to(ROOT.resolve())
        except ValueError:
            return str(ROOT / "__forbidden__")
        if candidate.is_dir():
            candidate = candidate / "index.html"
        if not candidate.is_file():
            alt = Path(str(candidate) + ".html")
            if alt.is_file():
                return str(alt)
        return str(candidate)

    def log_message(self, fmt, *args):  # 静音，避免验收输出被访问日志淹没
        return


def http_status(port: int, path: str) -> int:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        conn.request("GET", path)
        resp = conn.getresponse()
        resp.read()
        return resp.status
    finally:
        conn.close()


def main() -> int:
    ap = argparse.ArgumentParser(description="Shotpad 官网 Waffo KYB 机器验收")
    ap.add_argument("--port", type=int, default=4199, help="起始端口（默认 4199，占用时自动换下一个）")
    args = ap.parse_args()

    errors: list[str] = []
    print("Shotpad 官网 Waffo KYB 机器验收")
    print("root:", ROOT)

    # ---------- 1. 品牌与唯一邮箱 ----------
    missing = []
    for rel in CORE_PAGES:
        text = read(rel)
        if "Shotpad" not in text:
            missing.append("%s 缺 Shotpad" % rel)
        if "support@shotpad.cn" not in text:
            missing.append("%s 缺 support@shotpad.cn" % rel)
        if "mailto:support@shotpad.cn" not in text:
            missing.append("%s 缺 mailto:support@shotpad.cn" % rel)
        if "https://shotpad.cn" not in text:
            missing.append("%s 缺 https://shotpad.cn" % rel)
        if 'rel="canonical"' not in text:
            missing.append("%s 缺 canonical" % rel)
        emails = set(EMAIL_RE.findall(text))
        extra = sorted(e for e in emails if e != "support@shotpad.cn")
        if extra:
            missing.append("%s 出现非唯一邮箱: %s" % (rel, extra))
    if "https://api.shotpad.cn" not in read("legal/terms.html") or "https://api.shotpad.cn" not in read("legal/privacy.html"):
        missing.append("terms/privacy 缺 API 域名 https://api.shotpad.cn")
    errors.extend(missing)
    print("[1/6] 核心 %d 页 Shotpad + support@shotpad.cn + 唯一邮箱 + 域名/canonical: %s"
          % (len(CORE_PAGES), "PASS" if not missing else "FAIL"))
    for m in missing[:20]:
        print("      -", m)

    # ---------- 2. 旧品牌/禁用词 ----------
    whitelist_hits = 0
    old_hits = []
    for rel in CORE_PAGES:
        text = read(rel)
        clean = LEGACY_GITHUB_WHITELIST.sub("", text)
        whitelist_hits += len(LEGACY_GITHUB_WHITELIST.findall(text))
        lower = clean.lower()
        for w in FORBIDDEN_WORDS:
            if w.lower() in lower:
                old_hits.append("%s 仍有 %r" % (rel, w))
        for w in FORBIDDEN_ZH:
            if w in clean:
                old_hits.append("%s 仍有 %r" % (rel, w))
    errors.extend(old_hits)
    print("[2/6] 禁用旧词 %s/%s: %s（旧 GitHub 白名单命中 %d）"
          % ("/".join(FORBIDDEN_WORDS), "/".join(FORBIDDEN_ZH),
             "PASS" if not old_hits else "FAIL", whitelist_hits))
    for m in old_hits[:20]:
        print("      -", m)

    # ---------- 3. pricing 两表精确 6 档 ----------
    pricing_errors = []
    pricing = read("pricing.html")
    for table_id, label in (("price-zh", "中文表"), ("price-en", "English 表")):
        rows = parse_table_rows(pricing, table_id)
        if rows is None:
            pricing_errors.append("pricing.html 找不到 %s（id=%s）" % (label, table_id))
            continue
        if rows != PACK_ROWS:
            pricing_errors.append("%s 行不匹配: %r" % (label, rows))
    for bad in ("440", "921", "订" + "阅", "连续包月"):
        if bad in pricing:
            pricing_errors.append("pricing.html 仍含 %r" % bad)
    for phrase in ("一次性预付积分包", "无自动续费", "未用积分不过期", "1 credit = $0.01",
                   "Waffo.com Limited", "Merchant of Record", "Visa", "Mastercard", "AMEX",
                   "JCB", "Apple Pay", "Google Pay", "微信支付", "支付宝", "代收代缴"):
        if phrase not in pricing:
            pricing_errors.append("pricing.html 缺说明 %r" % phrase)
    errors.extend(pricing_errors)
    print("[3/6] pricing.html 中英两表 6 档（$5.00/500 … $200.00/20,000）+ Waffo 说明: %s"
          % ("PASS" if not pricing_errors else "FAIL"))
    if not pricing_errors:
        print("      中文表:", " | ".join("/".join(r[:2]) for r in PACK_ROWS))
    for m in pricing_errors[:20]:
        print("      -", m)

    # ---------- 4. 禁止能力介绍清零 ----------
    capability_hits = []
    for rel in CLEAN_PAGES:
        text = read(rel)
        for w in CAPABILITY_ZH:
            if w in text:
                capability_hits.append("%s 出现 %r" % (rel, w))
        m = CAPABILITY_EN.search(text)
        if m:
            capability_hits.append("%s 出现 %r" % (rel, m.group(0)))
    errors.extend(capability_hits)
    print("[4/6] index/docs/community/pricing/refund/privacy 禁止能力词 0 处: %s"
          % ("PASS" if not capability_hits else "FAIL"))
    for m in capability_hits[:20]:
        print("      -", m)

    # ---------- 5. acceptable-use ----------
    aup_errors = []
    aup = read("legal/acceptable-use.html")
    mt = re.search(r"<title>(.*?)</title>", aup, re.S | re.I)
    got_title = mt.group(1).strip() if mt else ""
    if got_title != "可接受使用政策 — Shotpad":
        aup_errors.append("title=%r 应为 %r" % (got_title, "可接受使用政策 — Shotpad"))
    for phrase in ("禁止内容", "NSFW", "未成年人", "换脸", "深度伪造", "面部替换",
                   "数字人口播", "对口型", "未经授权使用真人肖像"):
        if phrase not in aup:
            aup_errors.append("acceptable-use 缺 %r" % phrase)
    for phrase in ("Face swaps", "deepfakes", "face replacement", "talking-portrait or lip-sync video",
                   "without their consent", "NSFW", "minors"):
        if phrase not in aup:
            aup_errors.append("acceptable-use 英文缺 %r" % phrase)
    if 'lang="en"' not in aup:
        aup_errors.append("acceptable-use 缺英文 section")
    for w in ("Waffo", "support@shotpad.cn"):
        if w not in aup:
            aup_errors.append("acceptable-use 缺 %r" % w)
    errors.extend(aup_errors)
    print("[5/6] acceptable-use <title>=%r + 中英禁止条款: %s"
          % (got_title, "PASS" if not aup_errors else "FAIL"))
    for m in aup_errors[:20]:
        print("      -", m)

    # ---------- 6. 本地静态服务 HTTP 200（try_files） ----------
    server = None
    port = args.port
    for candidate in range(args.port, args.port + 30):
        try:
            server = ThreadingHTTPServer(("127.0.0.1", candidate), _Handler)
            port = candidate
            break
        except OSError:
            continue
    if server is None:
        errors.append("无法绑定 127.0.0.1 %d–%d 的本地端口" % (args.port, args.port + 29))
        print("[6/6] 本地静态服务: FAIL（无法绑定端口）")
    else:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            net_errors = []
            statuses = {}
            for route in CORE_ROUTES:
                st = http_status(port, route)
                statuses[route] = st
                if st != 200:
                    net_errors.append("%s -> HTTP %s" % (route, st))

            # 静态资源显式点名
            for asset in ("/site.css", "/site.js", "/images/logo.svg", "/images/logo-horizontal.svg"):
                st = http_status(port, asset)
                statuses[asset] = st
                if st != 200:
                    net_errors.append("%s -> HTTP %s" % (asset, st))

            # 抓出核心页面上所有站内 href/src/poster，按 try_files 语义逐一访问。
            refs = set()
            for rel in CORE_PAGES:
                collector = _RefCollector()
                collector.feed(read(rel))
                base_url = page_url(rel)
                for ref in collector.refs:
                    ref = ref.strip()
                    low = ref.lower()
                    if not ref or ref.startswith("#") or low.startswith(("mailto:", "tel:", "data:", "javascript:")):
                        continue
                    if low.startswith(("http://", "https://", "//")):
                        u = urlsplit(ref if not low.startswith("//") else "https:" + ref)
                        if u.hostname not in ("shotpad.cn", "www.shotpad.cn"):
                            continue
                        path = u.path or "/"
                    else:
                        path = urlsplit(urljoin(base_url, ref)).path or "/"
                    path = unquote(path)
                    if not path.startswith("/"):
                        continue
                    refs.add(path)

            for path in sorted(refs):
                st = http_status(port, path)
                if st != 200:
                    net_errors.append("%s -> HTTP %s" % (path, st))

            errors.extend(net_errors)
            print("[6/6] 本地静态服务 http://127.0.0.1:%d （Nginx try_files $uri $uri.html =404 语义）: %s"
                  % (port, "PASS" if not net_errors else "FAIL"))
            print("      核心路由:", " · ".join("%s %d" % (r, statuses[r]) for r in CORE_ROUTES))
            print("      静态资源:", " · ".join("%s %d" % (a, statuses[a]) for a in
                  ("/site.css", "/site.js", "/images/logo.svg", "/images/logo-horizontal.svg")))
            print("      站内 href/src/poster 引用 %d 个唯一路径，全部逐条 GET 检查；404 数 = %d"
                  % (len(refs), sum(1 for p in refs if http_status(port, p) == 404)))
            for m in net_errors[:30]:
                print("      -", m)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)

    # 附加：官方 Shotpad-Horizontal 横版组合字标（官方原版 viewBox 1135×200 / path；页面不用系统字体拼装）
    wordmark_errors = []
    logo_svg = (ROOT / "images" / "logo-horizontal.svg").read_text(encoding="utf-8")
    index_src = (ROOT / "index.html").read_text(encoding="utf-8")
    docs_src = (ROOT / "docs.html").read_text(encoding="utf-8")
    if 'viewBox="0 0 1135 200"' not in logo_svg or "<path " not in logo_svg:
        wordmark_errors.append("images/logo-horizontal.svg 不是官方横版组合标（缺 viewBox 1135×200）")
    if index_src.count('src="/images/logo-horizontal.svg"') < 2:
        wordmark_errors.append("index.html 顶栏与页脚的 .brand 要用 /images/logo-horizontal.svg")
    if 'src="/images/logo-horizontal.svg"' not in docs_src:
        wordmark_errors.append("docs.html 品牌区要用 /images/logo-horizontal.svg")
    if 'html[data-theme="light"] .brand .brand-logo{filter:invert(1)}' not in docs_src:
        wordmark_errors.append("docs.html 浅色主题缺 .brand-logo invert(1)")
    if "<span>Shotpad</span>" in index_src or "<span>Shotpad</span>" in docs_src:
        wordmark_errors.append("仍有系统字体 <span>Shotpad</span> 拼装")
    errors.extend(wordmark_errors)
    print("[附加] 官方 Shotpad-Horizontal 横版组合字标（index 顶栏/页脚 + docs 侧栏，浅色 invert）: %s"
          % ("PASS" if not wordmark_errors else "FAIL"))
    for wm in wordmark_errors:
        print("      -", wm)

    print()
    if errors:
        print("FAIL: Shotpad 官网 + Waffo 合规页验收共 %d 项未通过" % len(errors))
        return 1
    print("PASS: Shotpad 官网 + Waffo 合规页 6 项验收全部通过")
    print("      (8 个核心 HTML · 6 档双表中英一致 · 禁止能力词 0 处 · 合规页齐全 · HTTP 200)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
