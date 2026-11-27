# -*- coding: utf-8 -*-
"""Codex 隔离配置：CODEX_HOME、config.toml、AGENTS.md、可执行文件定位。

隔离原则：
- 只用 <NOVAI_DATA_DIR>/codex_home，**绝不读写用户的 ~/.codex**（CODEX_HOME 显式指过去）；
- config.toml 是**静态**的：模型商 novai（base_url 指向本机 /v1，wire_api=responses），
  MCP 服务器 novai 用 `env_vars` 把每个运行的 NOVAI_* 环境变量转给子进程。
  这样 config 里不会出现令牌，多个运行并发也不需要抢写同一份配置；
  CODEX_HOME 仍然共享，thread/resume 才能在下次运行接上同一个 Codex thread。
- AGENTS.md 由 prompt.py 生成，带版本号；版本变了才重写。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import os
import shlex
import shutil
import sys
import threading
from typing import Any, Dict, List, Optional

from server.agent_engine import prompt as engine_prompt

CODEX_HOME_DIRNAME = "codex_home"
CONFIG_NAME = "config.toml"
AGENTS_NAME = "AGENTS.md"

# MCP 子进程要从 app-server 的进程 env 里继承的变量（值每运行一份，绝不写进 config.toml）
MCP_ENV_NAMES = (
    "NOVAI_CODEX_TOKEN",
    "NOVAI_AGENT_RUN_ID",
    "NOVAI_CANVAS_ID",
    "NOVAI_AUTHORIZED_FOLDERS",
    "NOVAI_BASE_URL",
    "NOVAI_PORT",
)

# 走 PATH 找不到时再看这些常见位置（与文档里的安装位置一致）
COMMON_CODEX_PATHS = (
    "~/.npm-global/bin/codex",
    "/usr/local/bin/codex",
    "/opt/homebrew/bin/codex",
    "~/.local/bin/codex",
    "~/.cargo/bin/codex",
)

_write_lock = threading.Lock()


def codex_home(data_root: str) -> str:
    root = str(data_root or "").strip() or os.path.expanduser("~")
    return os.path.join(root, CODEX_HOME_DIRNAME)


def sessions_dir(data_root: str) -> str:
    return os.path.join(codex_home(data_root), "sessions")


def _toml_string(value: Any) -> str:
    text = str(value or "")
    out = []
    for ch in text:
        if ch == "\\":
            out.append("\\\\")
        elif ch == '"':
            out.append('\\"')
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\r":
            out.append("\\r")
        elif ch == "\t":
            out.append("\\t")
        else:
            out.append(ch)
    return '"' + "".join(out) + '"'


def render_config(base_url: str, mcp_python: str, mcp_main: str,
                  model: str = "", mcp_env_names: Optional[List[str]] = None) -> str:
    """生成 config.toml 文本（纯函数，测试直接断言内容）。"""
    base = str(base_url or "").rstrip("/") or "http://127.0.0.1:3000"
    python = str(mcp_python or sys.executable)
    main_py = str(mcp_main or "").strip()
    args_toml = "[" + ", ".join(_toml_string(item) for item in mcp_argv_tail(main_py)) + "]"
    env_names = list(mcp_env_names or MCP_ENV_NAMES)
    env_toml = "[" + ", ".join(_toml_string(item) for item in env_names) + "]"
    lines = [
        "# NOVAI 超级助手专用 Codex 配置（自动生成，请勿手改）",
        "# 只影响 <NOVAI_DATA_DIR>/codex_home，不读写 ~/.codex。",
        "model_provider = \"novai\"",
        "check_for_update_on_startup = false",
        "",
        "[model_providers.novai]",
        "name = \"NOVAI\"",
        "base_url = %s" % _toml_string(base + "/v1"),
        "wire_api = \"responses\"",
        "env_key = \"NOVAI_CODEX_TOKEN\"",
        "requires_openai_auth = false",
        "",
        "[mcp_servers.novai]",
        "command = %s" % _toml_string(python),
        "args = %s" % args_toml,
        "env_vars = %s" % env_toml,
        "startup_timeout_sec = 30",
        "tool_timeout_sec = 960",
        "default_tools_enabled = true",
        "default_tools_approval_mode = \"approve\"",
        "",
        "# 命令（shell）里不能看到 NOVAI_* / 各类密钥；不依赖 Codex 默认策略。",
        "# 注意：这只影响 Codex 给命令的环境，app-server 自身仍要拿到 NOVAI_* 给 MCP env_vars 转发。",
        "[shell_environment_policy]",
        "inherit = \"all\"",
        "exclude = [\"NOVAI_*\", \"*KEY*\", \"*TOKEN*\", \"*SECRET*\", \"*PASSWORD*\"]",
    ]
    if model:
        lines.insert(2, "model = %s" % _toml_string(model))
    return "\n".join(lines) + "\n"


def mcp_argv_tail(main_py: str) -> List[str]:
    """MCP 子进程参数：源码跑 <main.py> --mcp；打包后主程序自己认 --mcp。"""
    if main_py and os.path.isfile(main_py):
        return [main_py, "--mcp"]
    return ["--mcp"]


def _atomic_write(path: str, content: str) -> bool:
    """内容没变就不写；变了用同目录临时文件 + replace 原子替换。返回是否真的写了。"""
    try:
        with open(path, "r", encoding="utf-8") as handle:
            if handle.read() == content:
                return False
    except (OSError, UnicodeDecodeError):
        pass
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = path + ".tmp-%d" % os.getpid()
    with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(content)
    os.replace(tmp, path)
    return True


def ensure_home(data_root: str, base_url: str, mcp_python: str, mcp_main: str,
                model: str = "") -> Dict[str, Any]:
    """确保 CODEX_HOME / config.toml / AGENTS.md 就绪；返回路径与是否发生写入。"""
    home = codex_home(data_root)
    os.makedirs(home, exist_ok=True)
    os.makedirs(os.path.join(home, "sessions"), exist_ok=True)
    config_path = os.path.join(home, CONFIG_NAME)
    agents_path = os.path.join(home, AGENTS_NAME)
    config_text = render_config(base_url, mcp_python, mcp_main, model=model)
    agents_text = engine_prompt.render_agents_md()
    with _write_lock:
        config_changed = _atomic_write(config_path, config_text)
        agents_changed = _atomic_write(agents_path, agents_text)
    return {"home": home, "config": config_path, "agents": agents_path,
            "config_changed": config_changed, "agents_changed": agents_changed}


def resolve_codex_bin(env: Optional[Dict[str, str]] = None) -> str:
    """找 codex 可执行文件：NOVAI_AGENT_CODEX_CMD > NOVAI_CODEX_BIN > PATH > 常见路径。

    NOVAI_AGENT_CODEX_CMD 是测试 / 自定义后端的入口（可以是带参数的一整行，按 shell 规则拆）。
    """
    env = env if isinstance(env, dict) else os.environ
    override = str(env.get("NOVAI_AGENT_CODEX_CMD") or "").strip()
    if override:
        return override
    configured = str(env.get("NOVAI_CODEX_BIN") or "").strip()
    if configured:
        return configured
    found = shutil.which("codex")
    if found:
        return found
    for candidate in COMMON_CODEX_PATHS:
        path = os.path.expanduser(candidate)
        if os.path.isfile(path) and os.access(path, os.X_OK):
            return path
    return ""


def codex_argv(env: Optional[Dict[str, str]] = None) -> List[str]:
    """启动 app-server 的完整 argv；找不到程序返回空列表。"""
    raw = resolve_codex_bin(env)
    if not raw:
        return []
    try:
        parts = shlex.split(raw)
    except ValueError:
        parts = [raw]
    if not parts:
        return []
    if len(parts) == 1:
        return [parts[0], "app-server"]
    # 自定义命令本身就带参数（fake app-server / 包装脚本）：原样使用，不硬塞 app-server
    return parts
