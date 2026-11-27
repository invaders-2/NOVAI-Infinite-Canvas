#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""MCP stdio 启动器：从每运行的 0600 env 文件注入 NOVAI_*，再 exec 主程序（main.py --mcp）。

为什么需要它：Codex 的 shell 环境和 app-server 共用一份进程 env；如果把 NOVAI_CODEX_TOKEN /
NOVAI_* 直接放在 app-server env 里，Codex 跑 shell 命令时（0.139 的 exec 路径还会忽略
shell_environment_policy）命令能读到这些变量。把值放进 MCP_ENV_FILE（0600、按运行一份），
app-server env 只留 MCP_ENV_FILE 一个变量名，命令里就看不到 NOVAI_* / 密钥值。

stdout 是 MCP 协议通道：本文件只在导入/读取失败时写 stderr，然后原样 exec。
"""
from __future__ import annotations

import json
import os
import sys


def _load_env(path: str) -> dict:
    if not path:
        return {}
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError) as exc:
        sys.stderr.write("[novai-mcp-launcher] 读取 MCP env 失败：%s\n" % exc)
        sys.stderr.flush()
        return {}
    if not isinstance(data, dict):
        return {}
    return {str(key): str(value) for key, value in data.items() if value is not None}


def main() -> int:
    env_file = str(os.environ.get("MCP_ENV_FILE") or "").strip()
    for key, value in _load_env(env_file).items():
        os.environ[key] = value
    args = list(sys.argv[1:])
    main_py = args[0] if args else ""
    rest = args[1:] if args else []
    if main_py and os.path.isfile(main_py):
        target = [sys.executable, main_py] + rest
    else:
        # 打包后主程序自己认 --mcp：sys.executable --mcp
        target = [sys.executable] + rest
    try:
        os.execv(target[0], target)
    except OSError as exc:
        sys.stderr.write("[novai-mcp-launcher] exec 失败：%s\n" % exc)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
