#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""主程序内置的 MCP stdio 服务：python3 main.py --mcp（打包后是 Shotpad --mcp）。

外部 Agent（Claude Desktop / Codex / Claude CLI / Kimi / Hermes / DSH 等）spawn 这条命令，
一行一条 JSON-RPC 走 stdin/stdout。stdout 只写协议 JSON，所有日志走 stderr。
默认连本机已运行的 Shotpad：SHOTPAD_BASE_URL，端口取 SHOTPAD_PORT（主程序启动时会回写实际端口），
都没给就按 3000 —— 这条默认值只给人手动调试用。引擎子进程（有 MCP_ENV_FILE 或 argv 带
--engine）缺配置时直接以 78 退出：3000 是正式安装版，而后端对 127.0.0.1 是本机信任，
env 一丢就会把工具调用写进用户正在用的画布（交付四-2 事故就是这条路径）。

为什么放在主程序里：安装版没打包 shotpad_mcp_server.py，_connect_info() 只能用 sys.executable，
打包后那就是应用主程序本身；不带 --mcp 会再起一个后端（端口冲突），协议也完全不对。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import json
import os
import sys
from typing import Any, Dict, List, Optional, Tuple

from server.mcp import protocol

DEFAULT_PORT = 3000
DEFAULT_TIMEOUT = 30.0
# 引擎子进程缺配置时的退出码（sysexits 的 EX_CONFIG）：宁可起不来，也不许退回 3000
EXIT_CONFIG_ERROR = 78
# 引擎生成的 config.toml 会在 MCP args 里带上它（MCP_ENV_FILE 之外的第二重标记）
ENGINE_FLAG = "--engine"


def _default_base_url() -> str:
    try:
        port = int(str(os.environ.get("SHOTPAD_PORT", os.environ.get("NOVAI_PORT")) or "").strip())
    except (TypeError, ValueError):
        port = DEFAULT_PORT
    if not 0 < port < 65536:
        port = DEFAULT_PORT
    return "http://127.0.0.1:%d" % port


def _to_timeout(raw: Any, fallback: float = DEFAULT_TIMEOUT) -> float:
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return fallback
    return value if value > 0 else fallback


def resolve_config(base_url: Optional[str] = None, token: Optional[str] = None,
                   timeout: Optional[float] = None) -> Tuple[str, str, float]:
    """显式入参 > 环境变量 > 默认值。环境变量每次调用时现读，方便测试与客户端覆盖。"""
    resolved_base = str(base_url or "").strip() or str(os.environ.get("SHOTPAD_BASE_URL", os.environ.get("NOVAI_BASE_URL")) or "").strip()
    resolved_token = str(token or "").strip() or str(os.environ.get("SHOTPAD_API_TOKEN", os.environ.get("NOVAI_API_TOKEN")) or "").strip()
    if timeout is None:
        resolved_timeout = _to_timeout(os.environ.get("SHOTPAD_MCP_TIMEOUT", os.environ.get("NOVAI_MCP_TIMEOUT")))
    else:
        resolved_timeout = _to_timeout(timeout)
    return (resolved_base or _default_base_url()), resolved_token, resolved_timeout


def is_engine_mode(env: Optional[Dict[str, str]] = None,
                   argv: Optional[List[str]] = None) -> bool:
    """引擎子进程 vs 人手动调试：有 MCP_ENV_FILE，或命令行带 --engine，就算引擎启动的。"""
    source_env = os.environ if env is None else env
    source_argv = sys.argv if argv is None else argv
    if str(source_env.get("MCP_ENV_FILE") or "").strip():
        return True
    return ENGINE_FLAG in [str(item) for item in (source_argv or [])]


def _valid_http_base(value: str) -> bool:
    text = str(value or "").strip()
    for scheme in ("http://", "https://"):
        if text.lower().startswith(scheme):
            return len(text) > len(scheme)
    return False


def _valid_port(value: Any) -> bool:
    try:
        port = int(str(value or "").strip())
    except (TypeError, ValueError):
        return False
    return 0 < port < 65536


def validate_engine_env(env: Optional[Dict[str, str]] = None) -> str:
    """引擎模式的启动前硬校验：返回错误文案，空串=通过（手动调试模式永远通过）。

    必须在任何 HTTP 请求之前调用：缺 SHOTPAD_BASE_URL 时 resolve_config 会退回
    _default_base_url()（默认 3000），那正是要杜绝的「打到正式安装版」。
    """
    source = os.environ if env is None else env
    if not is_engine_mode(source):
        return ""
    base = str(source.get("SHOTPAD_BASE_URL", source.get("NOVAI_BASE_URL")) or "").strip()
    if base and not _valid_http_base(base):
        return "引擎模式 SHOTPAD_BASE_URL 不是合法的 http/https 地址（%s），拒绝启动" % base
    if not base and not _valid_port(source.get("SHOTPAD_PORT", source.get("NOVAI_PORT"))):
        return "引擎模式缺少 SHOTPAD_BASE_URL/SHOTPAD_PORT，拒绝启动（不会默认连 3000）"
    if not str(source.get("SHOTPAD_CODEX_TOKEN", source.get("NOVAI_CODEX_TOKEN")) or "").strip():
        return "引擎模式缺少 SHOTPAD_CODEX_TOKEN，拒绝启动（没有令牌连不上本次运行的实例）"
    if not str(source.get("SHOTPAD_AGENT_RUN_ID", source.get("NOVAI_AGENT_RUN_ID")) or "").strip():
        return "引擎模式缺少 SHOTPAD_AGENT_RUN_ID，拒绝启动（无法确认属于哪次运行）"
    return ""


def _drain_line(stream: Any) -> None:
    """超长行：把这一行剩下的字节读完丢掉，避免下一轮读到半截 JSON。"""
    while True:
        chunk = stream.readline(protocol.MAX_INPUT_BYTES)
        if not chunk or chunk.endswith(b"\n"):
            return


def _write(response: Dict[str, Any]) -> bool:
    """一条响应一行，立即 flush；客户端提前断开时返回 False。"""
    try:
        text = json.dumps(response, ensure_ascii=False)
    except Exception as exc:                       # 兜底：序列化失败也只回一条错误，不崩进程
        protocol.log("序列化响应失败：%r" % (exc,))
        text = json.dumps(protocol._err(None, protocol.INTERNAL_ERROR, "内部错误：响应无法序列化"),
                          ensure_ascii=False)
    try:
        sys.stdout.write(text + "\n")
        sys.stdout.flush()
        return True
    except (BrokenPipeError, ValueError):
        return False


def apply_env_file(path: str = "") -> int:
    """把 MCP 的每运行 0600 env 文件读进 os.environ，返回注入了几个变量。

    为什么主程序里也要做一遍：打包后 agent_engine 的 MCP 命令是
    <打包后的主程序> mcp_launcher.py main.py --mcp，而 PyInstaller 的 onefile 二进制会忽略
    参数里的脚本路径、直接跑内置的 main.py —— mcp_launcher.py 根本没被执行，它那步
    SHOTPAD_* 注入就不会发生。少了 SHOTPAD_BASE_URL，stdio_entry 会退回 SHOTPAD_PORT、再退回
    3000，于是"跑在 3947 的实例"会把画布工具调用打到 3000 上的另一个实例去。

    显式传入 > 环境变量 MCP_ENV_FILE；文件缺失 / 坏掉时静默跳过（行为同 launcher）。
    """
    env_file = str(path or os.environ.get("MCP_ENV_FILE") or "").strip()
    if not env_file:
        return 0
    try:
        with open(env_file, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return 0
    if not isinstance(data, dict):
        return 0
    applied = 0
    for key, value in data.items():
        if value is None:
            continue
        os.environ[str(key)] = str(value)
        applied += 1
    return applied


def run_stdio(base_url: Optional[str] = None, token: Optional[str] = None,
              timeout: Optional[float] = None) -> int:
    """跑 stdio 服务直到 stdin EOF；返回进程退出码。"""
    apply_env_file()
    error = validate_engine_env()
    if error:
        protocol.log(error)                    # stdout 是协议通道，原因只写 stderr
        return EXIT_CONFIG_ERROR
    resolved_base, resolved_token, resolved_timeout = resolve_config(base_url, token, timeout)
    if not is_engine_mode():
        protocol.log("手动调试模式：没有 MCP_ENV_FILE/--engine，按 %s 连接"
                     "（引擎启动的 MCP 不会走这条路）" % resolved_base)
    protocol.log("stdio 启动：base_url=%s timeout=%s" % (resolved_base, resolved_timeout))
    stream = sys.stdin.buffer
    while True:
        try:
            raw = stream.readline(protocol.MAX_INPUT_BYTES + 1)
        except Exception as exc:
            protocol.log("读 stdin 失败：%r" % (exc,))
            return 1
        if not raw:
            break
        if len(raw) > protocol.MAX_INPUT_BYTES and not raw.endswith(b"\n"):
            _drain_line(stream)
            if not _write(protocol._err(None, protocol.INVALID_REQUEST, "输入超过 1MB 上限")):
                return 0
            continue
        text = raw.decode("utf-8", "replace").strip()
        if not text:
            continue
        try:
            message = json.loads(text)
        except Exception as exc:
            if not _write(protocol._err(None, protocol.PARSE_ERROR, "不是合法 JSON：%s" % exc)):
                return 0
            continue
        try:
            if isinstance(message, list):
                response: Any = protocol._err(None, protocol.INVALID_REQUEST,
                                              "stdio 传输只支持单条 JSON-RPC 消息")
            else:
                response = protocol.build_response(message, resolved_base, resolved_token,
                                                   resolved_timeout)
        except Exception as exc:
            protocol.log("处理消息异常：%r" % (exc,))
            request_id = message.get("id") if isinstance(message, dict) else None
            response = protocol._err(request_id, protocol.INTERNAL_ERROR,
                                     "内部错误：%s: %s" % (type(exc).__name__, exc))
        if response is None:
            continue
        if not _write(response):
            return 0
    protocol.log("stdin 关闭，退出")
    return 0
