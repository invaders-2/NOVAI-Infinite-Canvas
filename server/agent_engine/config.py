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

from server.agent_engine import component as engine_component
from server.agent_engine import prompt as engine_prompt

CODEX_HOME_DIRNAME = "codex_home"
CONFIG_NAME = "config.toml"
AGENTS_NAME = "AGENTS.md"

# MCP 子进程需要的 NOVAI_* 值（写进每运行的 0600 env 文件，由 mcp_launcher.py 读取后 exec MCP）
MCP_ENV_NAMES = (
    "NOVAI_CODEX_TOKEN",
    "NOVAI_AGENT_RUN_ID",
    "NOVAI_CANVAS_ID",
    "NOVAI_AUTHORIZED_FOLDERS",
    "NOVAI_BASE_URL",
    "NOVAI_PORT",
)

# app-server 只拿这一个变量：MCP launcher 用它找到每运行的 env 文件。
# 名字刻意不含 NOVAI / KEY / TOKEN / SECRET，避免 shell_environment_policy 失效时把配置名带进命令。
MCP_ENV_VAR = "MCP_ENV_FILE"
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
                  model: str = "", mcp_env_names: Optional[List[str]] = None,
                  token: str = "") -> str:
    """生成 config.toml 文本（纯函数，测试直接断言内容）。"""
    base = str(base_url or "").rstrip("/") or "http://127.0.0.1:3000"
    python = str(mcp_python or sys.executable)
    main_py = str(mcp_main or "").strip()
    launcher = os.path.join(os.path.dirname(os.path.abspath(__file__)), "mcp_launcher.py")
    args_toml = "[" + ", ".join(_toml_string(item) for item in mcp_argv_tail(main_py, launcher)) + "]"
    env_names = list(mcp_env_names or [MCP_ENV_VAR])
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
        # 令牌放 0600 config 的静态 Authorization 头，不放 app-server env：
        # Codex 0.139 跑命令时会继承 app-server env 且忽略 shell_environment_policy，
        # env_key 方案会让命令 env 里出现 NOVAI_CODEX_TOKEN。
        "env_key = \"NOVAI_CODEX_TOKEN\"" if not token else
        "http_headers = { Authorization = %s }" % _toml_string("Bearer " + str(token)),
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
        "# 命令（shell）里不能看到 NOVAI_* / 各类密钥。即使 Codex 0.139 的 exec 路径",
        "# 忽略本策略，app-server env 里也不放 NOVAI_*（MCP 走 MCP_ENV_FILE launcher）。",
        "[shell_environment_policy]",
        "inherit = \"core\"",
        "exclude = [\"NOVAI_*\", \"*KEY*\", \"*TOKEN*\", \"*SECRET*\", \"*PASSWORD*\"]",
    ]
    if model:
        lines.insert(2, "model = %s" % _toml_string(model))
    return "\n".join(lines) + "\n"


def mcp_argv_tail(main_py: str, launcher: str = "") -> List[str]:
    """MCP 子进程参数：先过 mcp_launcher.py（读 MCP_ENV_FILE 注入 NOVAI_*），再 exec 主程序。

    源码跑 <launcher> <main.py> --mcp；打包后 <launcher> "" --mcp，由 launcher 调 <python> --mcp。
    """
    launcher_path = str(launcher or "").strip() or os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "mcp_launcher.py")
    target = main_py if main_py and os.path.isfile(main_py) else ""
    return [launcher_path, target, "--mcp"]


def _atomic_write(path: str, content: str, mode: Optional[int] = None) -> bool:
    """内容没变就不写；变了用同目录临时文件 + replace 原子替换。返回是否真的写了。"""
    try:
        with open(path, "r", encoding="utf-8") as handle:
            if handle.read() == content:
                if mode is not None:
                    try:
                        os.chmod(path, mode)
                    except OSError:
                        pass
                return False
    except (OSError, UnicodeDecodeError):
        pass
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = path + ".tmp-%d" % os.getpid()
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
    fd = os.open(tmp, flags, mode if mode is not None else 0o644)
    try:
        os.write(fd, content.encode("utf-8"))
    finally:
        os.close(fd)
    if mode is not None:
        try:
            os.chmod(tmp, mode)
        except OSError:
            pass
    os.replace(tmp, path)
    return True


def ensure_home(data_root: str, base_url: str, mcp_python: str, mcp_main: str,
                model: str = "", token: str = "") -> Dict[str, Any]:
    """确保 CODEX_HOME / config.toml / AGENTS.md 就绪；返回路径与是否发生写入。"""
    home = codex_home(data_root)
    os.makedirs(home, exist_ok=True)
    os.makedirs(os.path.join(home, "sessions"), exist_ok=True)
    config_path = os.path.join(home, CONFIG_NAME)
    agents_path = os.path.join(home, AGENTS_NAME)
    config_text = render_config(base_url, mcp_python, mcp_main, model=model, token=token)
    agents_text = engine_prompt.render_agents_md()
    with _write_lock:
        config_changed = _atomic_write(config_path, config_text, mode=0o600 if token else None)
        agents_changed = _atomic_write(agents_path, agents_text)
    return {"home": home, "config": config_path, "agents": agents_path,
            "config_changed": config_changed, "agents_changed": agents_changed}


def data_root_from_env(env: Optional[Dict[str, str]] = None) -> str:
    """数据目录：没有显式传 data_root 时按 NOVAI_DATA_DIR 找（组件落点在同根下）。"""
    source = env if isinstance(env, dict) else os.environ
    return str(source.get("NOVAI_DATA_DIR") or "").strip()


def resolve_codex_bin(env: Optional[Dict[str, str]] = None,
                      data_root: Optional[str] = None) -> str:
    """找 codex 可执行文件：NOVAI_AGENT_CODEX_CMD > NOVAI_CODEX_BIN > 组件 > PATH > 常见路径。

    NOVAI_AGENT_CODEX_CMD 是测试 / 自定义后端的入口（可以是带参数的一整行，按 shell 规则拆）。
    组件 = <NOVAI_DATA_DIR>/components/codex 下已安装且校验通过的那份（component.py 负责下载）。
    """
    env = env if isinstance(env, dict) else os.environ
    override = str(env.get("NOVAI_AGENT_CODEX_CMD") or "").strip()
    if override:
        return override
    configured = str(env.get("NOVAI_CODEX_BIN") or "").strip()
    if configured:
        return configured
    root = str(data_root or "").strip() or data_root_from_env(env)
    component_bin = engine_component.resolve_codex_bin(root, env)
    if component_bin:
        return component_bin
    found = shutil.which("codex")
    if found:
        return found
    for candidate in COMMON_CODEX_PATHS:
        path = os.path.expanduser(candidate)
        if os.path.isfile(path) and os.access(path, os.X_OK):
            return path
    return ""


def codex_argv(env: Optional[Dict[str, str]] = None,
               data_root: Optional[str] = None) -> List[str]:
    """启动 app-server 的完整 argv；找不到程序返回空列表。"""
    raw = resolve_codex_bin(env, data_root)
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
