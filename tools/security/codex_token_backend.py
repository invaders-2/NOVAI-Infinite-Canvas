#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""复验专用后端启动器（只给 tools/security/codex_token_scan.py 用，不参与产品运行）。

做两件仓库外无法做的事：
1) 把本机令牌固定成一个**每次运行都唯一的假值**（否则拿不到可扫描的字面量）；
2) 记录 manager 每次签发的**运行模型令牌**（随机值，不记录就没法扫描它有没有泄漏）。

模型令牌仍然由 server.super_assistant.run_tokens.issue() 正常生成（只旁听返回值），
本文件不改变签发 / 作废逻辑，也不进任何产品代码路径。
"""
import os
import runpy
import sys

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if REPO not in sys.path:
    sys.path.insert(0, REPO)

from server.super_assistant import run_tokens  # noqa: E402
from server.super_assistant import token as local_token  # noqa: E402


def main():
    fake_local = str(os.environ.get("NOVAI_SCAN_LOCAL_TOKEN") or "").strip()
    record_path = str(os.environ.get("NOVAI_SCAN_TOKEN_FILE") or "").strip()
    if not fake_local or not record_path:
        sys.stderr.write("[scan-backend] 缺少 NOVAI_SCAN_LOCAL_TOKEN / NOVAI_SCAN_TOKEN_FILE\n")
        return 2
    local_token._token = fake_local
    original_issue = run_tokens.issue

    def issue(run_id):
        token = original_issue(run_id)
        try:
            with open(record_path, "a", encoding="utf-8") as handle:
                handle.write(str(token) + "\n")
        except OSError:
            pass
        return token

    run_tokens.issue = issue
    runpy.run_path(os.path.join(REPO, "main.py"), run_name="__main__")
    return 0


if __name__ == "__main__":
    sys.exit(main())
