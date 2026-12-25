# -*- coding: utf-8 -*-
"""Codex 隔离配置：CODEX_HOME、config.toml、AGENTS.md、可执行文件定位。

隔离原则：
- 只用 <NOVAI_DATA_DIR>/agent_home，**绝不读写用户的 ~/.codex**（CODEX_HOME 显式指过去）；
- config.toml 是**静态**的：模型商 novai（base_url 指向本机 /v1，wire_api=responses），
  MCP 服务器 shotpad 用 `env_vars` 把每个运行的 NOVAI_* 环境变量转给子进程。
  这样 config 里不会出现令牌，多个运行并发也不需要抢写同一份配置；
  CODEX_HOME 仍然共享，thread/resume 才能在下次运行接上同一个 Codex thread。
- 子进程的 HOME 也隔离到 <CODEX_HOME>/home（Windows 还有 USERPROFILE），里面放一个空的
  .agents/skills：Codex 0.139 会扫用户 home 下的 ~/.agents/skills，隔离后只可能看到我们自己的
  技能目录（本来就是空的——Shotpad 技能只走 MCP）；thread/resume 靠 CODEX_HOME，不受 HOME 影响。
- AGENTS.md 不再承载提示词：提示词正文只走 thread/start 的 baseInstructions（prompt.py）。
  这里只把它写成空文件，把老版本写进去的正文覆盖掉——Codex 仍会读这个路径，
  空文件既不会报错，也不会退回内置的「编码代理」提示词（baseInstructions 已经覆盖）。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import glob
import json
import logging
import os
import re
import shlex
import shutil
import subprocess
import sys
import threading
import time
from typing import Any, Dict, List, Optional, Tuple

from server.agent_core import context_engine as engine_context
from server.agent_engine import component as engine_component
from server.agent_engine import process as engine_process

CODEX_HOME_DIRNAME = "agent_home"
# 旧版数据目录名：启动时一次性改名到 agent_home（CODEX_HOME 环境变量名保持不变）
LEGACY_HOME_DIRNAME = "codex_home"
# 子进程 HOME 的落点（相对 CODEX_HOME）：Codex 会扫 $HOME/.agents/skills，隔离后只看到这一个空目录
CODEX_OS_HOME_DIRNAME = "home"
CODEX_OS_SKILLS_REL = (".agents", "skills")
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
# 名字刻意不含 Shotpad / KEY / TOKEN / SECRET，避免 shell_environment_policy 失效时把配置名带进命令。
MCP_ENV_VAR = "MCP_ENV_FILE"
# MCP args 里的引擎标记：stdio_entry 靠它区分「引擎子进程」和「人手动调试」，
# 引擎模式缺 NOVAI_BASE_URL / 令牌 / run id 时直接退 78，不许退回默认 3000。
MCP_ENGINE_FLAG = "--engine"
# 走 PATH 找不到时再看这些常见位置（与文档里的安装位置一致）。
# novai-agent 优先；后面保留 codex 旧位置，兼容用户机器上已装的 Codex CLI。
COMMON_CODEX_PATHS = (
    "~/.npm-global/bin/novai-agent",
    "/usr/local/bin/novai-agent",
    "/opt/homebrew/bin/novai-agent",
    "~/.local/bin/novai-agent",
    "~/.cargo/bin/novai-agent",
    "~/.npm-global/bin/codex",
    "/usr/local/bin/codex",
    "/opt/homebrew/bin/codex",
    "~/.local/bin/codex",
    "~/.cargo/bin/codex",
)

# 随包自带（交付四-1）：安装包每个平台带一份 novai-agent，桌面壳把绝对路径 / 版本号传进来；
# 同目录还有打包岗位生成的 novai-agent-bundle.json（version/platform/bin/sha256/size/source）。
ENV_CODEX_BUNDLED = "NOVAI_CODEX_BUNDLED"
ENV_CODEX_BUNDLED_VERSION = "NOVAI_CODEX_BUNDLED_VERSION"
BUNDLE_MANIFEST_NAME = "novai-agent-bundle.json"
VERSION_PROBE_TIMEOUT = 5.0
VERSION_CACHE_TTL = 30.0

# 解析结果的来源（状态接口与统计都只用这几个值）
SOURCE_ENV = "env"
SOURCE_COMPONENT = "component"
SOURCE_BUNDLED = "bundled"
SOURCE_PATH = "path"
SOURCE_NONE = "none"
# 状态展示的中文标签：后端唯一一份，前端别另抄
SOURCE_LABELS = {
    SOURCE_ENV: "环境变量",
    SOURCE_COMPONENT: "在线升级组件",
    SOURCE_BUNDLED: "随包自带",
    SOURCE_PATH: "PATH",
    SOURCE_NONE: "未找到",
}

_VERSION_RE = re.compile(r"(\d+(?:\.\d+)+)")
_version_cache = {}  # type: Dict[str, Dict[str, Any]]

_write_lock = threading.Lock()

logger = logging.getLogger("novai.agent_engine.config")


def _unique_legacy_path(base: str) -> str:
    """旧目录改名的落点：<base>.legacy-<时间戳>，同名已存在时加序号。"""
    stamp = time.strftime("%Y%m%d-%H%M%S")
    candidate = "%s.legacy-%s" % (base, stamp)
    serial = 1
    while os.path.exists(candidate):
        serial += 1
        candidate = "%s.legacy-%s-%d" % (base, stamp, serial)
    return candidate


def _move_tree(source: str, target: str) -> bool:
    """同盘先 os.rename；跨盘 / 权限不允许时退回复制再删旧。失败清掉半成品并返回 False。"""
    try:
        os.rename(source, target)
        return True
    except OSError as exc:
        logger.info("目录改名失败（%s），改为复制：%s → %s", exc, source, target)
    try:
        shutil.copytree(source, target)
    except (OSError, shutil.Error) as exc:
        shutil.rmtree(target, ignore_errors=True)
        logger.warning("复制旧目录失败（%s）：%s → %s", exc, source, target)
        return False
    shutil.rmtree(source, ignore_errors=True)
    return True


def _prune_legacy_homes(base: str, keep: str) -> None:
    """只留最近一份 legacy：删掉同一父目录下其它 <base>.legacy-*（best-effort）。

    降级再升级会一轮轮产生 codex_home，每轮迁移都留一份 legacy 会无限堆积；保留刚迁出的
    那一份就够回溯，其余删掉。失败只记 warning，不影响本次迁移结果。
    """
    parent = os.path.dirname(base) or "."
    prefix = os.path.basename(base) + ".legacy-"
    keep_real = os.path.realpath(keep)
    try:
        names = os.listdir(parent)
    except OSError as exc:
        logger.warning("清理旧数据目录失败（读不了父目录 %s）：%s", parent, exc)
        return
    for name in names:
        path = os.path.join(parent, name)
        if not name.startswith(prefix) or os.path.realpath(path) == keep_real:
            continue
        if os.path.islink(path) or not os.path.isdir(path):
            continue
        try:
            shutil.rmtree(path)
        except OSError as exc:
            logger.warning("删除旧数据目录失败（%s）：%s", exc, path)
            continue
        logger.info("已清理旧数据目录：%s", path)


def migrate_legacy_home(data_root: str) -> str:
    """把旧版 codex_home 迁到 agent_home；返回迁移后实际可用的 home。

    - 只有旧目录：同盘 rename；失败退回复制，复制成功再删旧目录；
    - 新旧都有：agent_home 优先，旧目录改名成 agent_home.legacy-<时间戳>（数据不丢，
      用户路径里不再出现 codex），并清掉更早的 agent_home.legacy-*，只留这一份；
    - 改名与复制都失败：保留旧目录并返回旧路径（codex_home() 也会回退到它）。
    没有旧目录时什么都不做，重复调用幂等。
    """
    root = str(data_root or "").strip() or os.path.expanduser("~")
    new_home = os.path.join(root, CODEX_HOME_DIRNAME)
    legacy = os.path.join(root, LEGACY_HOME_DIRNAME)
    if not os.path.isdir(legacy):
        return new_home
    if not os.path.exists(new_home):
        if _move_tree(legacy, new_home):
            logger.info("旧数据目录已迁移：%s → %s", legacy, new_home)
            return new_home
        logger.warning("旧数据目录迁移失败，继续用旧目录：%s", legacy)
        return legacy
    target = _unique_legacy_path(new_home)
    try:
        os.rename(legacy, target)
    except OSError as exc:
        logger.warning("旧数据目录改名失败（%s），保留在原处：%s", exc, legacy)
    else:
        logger.info("agent_home 已存在，旧目录改名保留：%s → %s", legacy, target)
        _prune_legacy_homes(new_home, target)
    return new_home


def codex_home(data_root: str) -> str:
    root = str(data_root or "").strip() or os.path.expanduser("~")
    home = os.path.join(root, CODEX_HOME_DIRNAME)
    if not os.path.isdir(home):
        legacy = os.path.join(root, LEGACY_HOME_DIRNAME)
        if os.path.isdir(legacy):
            return legacy
    return home


def sessions_dir(data_root: str) -> str:
    return os.path.join(codex_home(data_root), "sessions")


def codex_os_home(data_root: str) -> str:
    """Codex 子进程的 HOME：<NOVAI_DATA_DIR>/agent_home/home（不再指向真实用户 home）。"""
    return os.path.join(codex_home(data_root), CODEX_OS_HOME_DIRNAME)


def codex_os_skills_dir(data_root: str) -> str:
    return os.path.join(codex_os_home(data_root), *CODEX_OS_SKILLS_REL)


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


def _toml_inline_str_dict(pairs: Dict[str, str]) -> str:
    """{k: v} -> TOML 内联表 { "k" = "v", ... }（键也加引号，避免踩裸键规则）。"""
    items = ['%s = %s' % (_toml_string(str(key)), _toml_string(str(value)))
             for key, value in (pairs or {}).items()]
    return "{ " + ", ".join(items) + " }"


def _render_user_mcp_servers(servers: Optional[List[Dict[str, Any]]]) -> List[str]:
    """把用户自己装的 MCP 服务（data/mcp_servers.json）写进 Codex 的 config.toml。

    为什么必须有：内置引擎会把 mcp__<server>__<tool> 直接摆给模型（main.py 的
    _mcp_registry.agent_tool_entries），而 Codex 只读 config.toml 的 [mcp_servers.*]。
    不同步的话「装好的 MCP + 教模型调 mcp__photoshop__* 的内置技能」在 Codex 引擎下必然
    走不通：模型看不到那些工具，只能退回 novai_photoshop_*（要么 502，要么不按技能流程走）。

    只透传 enabled 的 stdio 服务：env 值以内联表写进 config.toml，所以 config.toml 必须
    保持 0600（ensure_home 已按 0600 落盘）。名字冲突（"shotpad" 是本引擎自己的 MCP，旧名 "novai" 也跳过）直接跳过。
    """
    lines = []  # type: List[str]
    for server in servers or []:
        if not isinstance(server, dict):
            continue
        name = str(server.get("name") or "").strip()
        if not name or name in ("shotpad", "novai") or not server.get("enabled"):
            continue
        command = str(server.get("command") or "").strip()
        if str(server.get("type") or "stdio") != "stdio" or not command:
            continue
        args = [str(item) for item in (server.get("args") or []) if isinstance(item, str)]
        try:
            timeout = float(server.get("timeout") or 0)
        except (TypeError, ValueError):
            timeout = 0.0
        lines.append("")
        lines.append("[mcp_servers.%s]" % _toml_string(name))
        lines.append("command = %s" % _toml_string(command))
        if args:
            lines.append("args = [%s]" % ", ".join(_toml_string(item) for item in args))
        env = server.get("env") or {}
        if isinstance(env, dict) and env:
            lines.append("env = %s" % _toml_inline_str_dict(env))
        lines.append("startup_timeout_sec = 30")
        if timeout > 0:
            lines.append("tool_timeout_sec = %d" % int(timeout))
        # 与 [mcp_servers.shotpad] 同口径：工具默认可用、不逐次弹审批（Shotpad 自己的闸门在工具侧）
        lines.append("default_tools_enabled = true")
        lines.append("default_tools_approval_mode = \"approve\"")
    return lines


def render_config(base_url: str, mcp_python: str, mcp_main: str,
                  model: str = "", mcp_env_names: Optional[List[str]] = None,
                  token: str = "", model_context_window: int = 0,
                  model_auto_compact_token_limit: int = 0,
                  user_mcp_servers: Optional[List[Dict[str, Any]]] = None) -> str:
    """生成 config.toml 文本（纯函数，测试直接断言内容）。

    A2：Codex 0.139 的窗口 / 压缩阈值键名（在 0.139.0 的二进制里核过）是根上的
    model_context_window 与 model_auto_compact_token_limit。不写这两项时，自定义供应商的
    模型查不到元数据，Codex 日志会打「Model metadata for `X` not found. Defaulting to
    fallback metadata」，也就不知道该在多少 token 时自动压缩。两个值由调用方按模型算好传进来。"""
    base = str(base_url or "").rstrip("/") or "http://127.0.0.1:3000"
    python = str(mcp_python or sys.executable)
    main_py = str(mcp_main or "").strip()
    launcher = os.path.join(os.path.dirname(os.path.abspath(__file__)), "mcp_launcher.py")
    args_toml = "[" + ", ".join(_toml_string(item) for item in mcp_argv_tail(main_py, launcher)) + "]"
    env_names = list(mcp_env_names or [MCP_ENV_VAR])
    env_toml = "[" + ", ".join(_toml_string(item) for item in env_names) + "]"
    lines = [
        "# Shotpad 超级助手专用配置（自动生成，请勿手改）",
        "# 只影响 <NOVAI_DATA_DIR>/agent_home，不读写 ~/.codex。",
        "model_provider = \"novai\"",
        "check_for_update_on_startup = false",
        # D1：自定义 provider 的模型不在 Codex 内置目录里，显式声明「能出推理摘要」并让 Codex
        # 请求 auto 摘要；否则 reasoning summary 只会在上游白给时才出现，甚至完全不下发。
        "model_reasoning_summary = \"auto\"",
        "model_supports_reasoning_summaries = true",
        "",
        "# 新版助手自带的技能一律不注入（Shotpad 技能只走 MCP）：0.139 会把 skills 清单写进",
        "# developer 消息，来源含 CODEX_HOME/skills、用户 home 的 ~/.agents/skills 和工作区",
        "# .agents/skills；技能多时报 Exceeded skills context budget 并挤掉工具调用。",
        "[skills]",
        "include_instructions = false",
        "",
        # 0.139 启动 app-server 时会去 chatgpt.com / github.com 拉 featured / curated 插件清单
        # （本机代理实测每个 app-server 启动 4 次 CONNECT）；Shotpad 的工具全走 MCP，不需要也不该发这些请求。
        # 键名在 0.139.0 的二进制里核过（[features] plugins），关掉后同一实测 0 次外连。
        "[features]",
        "plugins = false",
        # Codex 自带的子 agent 一律关闭：Shotpad 的多 agent 只走 shotpad_dispatch_worker。
        # 键名在 0.139.0 二进制里核过：feature 列表含 multi_agent / multi_agent_v2，
        # 并有 features.multi_agent_v2.* 的错误文案；两个键都显式关。
        "multi_agent = false",
        "multi_agent_v2 = false",
        # Codex 自带的 goal 三件（get_goal / create_goal / update_goal）不用：画布助手的目标
        # 由 Shotpad 自己的计划 / 任务清单承担。键名在 0.139.0 核过：codex features list 有
        # goals（stable）；真机 mock 抓包确认关掉后模型可见工具里没有这三个。
        "goals = false",
        "",
        "[model_providers.novai]",
        "name = \"Shotpad\"",
        "base_url = %s" % _toml_string(base + "/v1"),
        "wire_api = \"responses\"",
        # 令牌绝不写进 config.toml：Codex 0.139 会把 ModelProviderInfo（含 http_headers 里的
        # Authorization）以 DEBUG 打进自己的 logs_*.sqlite（实测 0644 可读）。改为只声明 env_key，
        # 令牌只经 app-server 进程 env 交给 Codex（0600 的 MCP env 文件另给 MCP 子进程）。
        "env_key = \"NOVAI_CODEX_TOKEN\"",
        "requires_openai_auth = false",
        "",
        "[mcp_servers.shotpad]",
        "command = %s" % _toml_string(python),
        "args = %s" % args_toml,
        "env_vars = %s" % env_toml,
        "startup_timeout_sec = 30",
        "tool_timeout_sec = 960",
        "default_tools_enabled = true",
        "default_tools_approval_mode = \"approve\"",
    ]
    if model:
        lines.insert(2, "model = %s" % _toml_string(model))
    # A2：窗口 + 自动压缩阈值（0 / 非法 = 调用方没算；没填窗口的模型下面按 128k 兜底）
    try:
        window = int(model_context_window or 0)
    except (TypeError, ValueError):
        window = 0
    try:
        compact_at = int(model_auto_compact_token_limit or 0)
    except (TypeError, ValueError):
        compact_at = 0
    # 自定义供应商的模型不在 Codex 内置元数据里：不写窗口，压缩时机就由 Codex 的 fallback
    # 元数据决定。调用方没算窗口时按 Shotpad 预算同一份口径保守估 128k
    # （context_engine.CONTEXT_ESTIMATE_DEFAULT），别让窗口留空。
    if model and window <= 0:
        window = int(engine_context.CONTEXT_ESTIMATE_DEFAULT)
    if window > 0:
        lines.insert(3, "model_context_window = %d" % window)
        if compact_at > 0:
            lines.insert(4, "model_auto_compact_token_limit = %d" % compact_at)
    elif compact_at > 0:
        lines.insert(3, "model_auto_compact_token_limit = %d" % compact_at)
    # 用户自己装的 MCP 服务（data/mcp_servers.json）同步给 Codex：内置引擎已经把
    # mcp__<server>__<tool> 摆给模型，Codex 引擎不写这段就看不到，依赖 MCP 的技能会失效。
    lines.extend(_render_user_mcp_servers(user_mcp_servers))
    lines.extend([
        "",
        "# 命令（shell）里不能看到 NOVAI_* / 各类密钥。即使新版助手 0.139 的 exec 路径",
        "# 忽略本策略，app-server env 里也不放 NOVAI_*（MCP 走 MCP_ENV_FILE launcher）。",
        "[shell_environment_policy]",
        "inherit = \"core\"",
        "exclude = [\"NOVAI_*\", \"*KEY*\", \"*TOKEN*\", \"*SECRET*\", \"*PASSWORD*\"]",
    ])
    return "\n".join(lines) + "\n"


def mcp_argv_tail(main_py: str, launcher: str = "") -> List[str]:
    """MCP 子进程参数：先过 mcp_launcher.py（读 MCP_ENV_FILE 注入 NOVAI_*），再 exec 主程序。

    源码跑 <launcher> <main.py> --mcp --engine；打包后 <launcher> "" --mcp --engine，
    由 launcher 调 <python> --mcp --engine（--engine 让 stdio_entry 走引擎模式的硬校验）。
    """
    launcher_path = str(launcher or "").strip() or os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "mcp_launcher.py")
    target = main_py if main_py and os.path.isfile(main_py) else ""
    return [launcher_path, target, "--mcp", MCP_ENGINE_FLAG]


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


# 安全项：走 env_key 时令牌在 app-server 进程 env 里，Codex 执行 shell 会把 env 写进
# <agent_home>/shell_snapshots/*.sh（实测 0644）。这里只做两件事：
# 1) 权限硬化（best-effort）：agent_home / shell_snapshots 0700，config.toml / *.sh / logs_*.sqlite 0600；
# 2) 收尾清理 shell 快照（由调用方在「同一 data_root 没有其它运行」时调用）。
# sessions / state_5.sqlite / goals / memories 是运行记录，永远不删。
_LOG_GLOBS = ("logs_*.sqlite", "logs_*.sqlite-wal", "logs_*.sqlite-shm",
              "logs_*.sqlite-journal")
_SNAPSHOT_GLOB = "shell_snapshots/*.sh"


def _chmod_best_effort(path: str, mode: int) -> None:
    try:
        os.chmod(path, mode)
    except OSError:
        pass


def harden_runtime_permissions(data_root: str) -> None:
    """把可能含令牌的 Codex 运行产物收到 0700 / 0600；失败不影响运行。"""
    home = codex_home(data_root)
    if not home or not os.path.isdir(home):
        return
    _chmod_best_effort(home, 0o700)
    _chmod_best_effort(os.path.join(home, CONFIG_NAME), 0o600)
    snapshots = os.path.join(home, "shell_snapshots")
    if os.path.isdir(snapshots):
        _chmod_best_effort(snapshots, 0o700)
        for path in glob.glob(os.path.join(snapshots, "*.sh")):
            _chmod_best_effort(path, 0o600)
    for pattern in _LOG_GLOBS:
        for path in glob.glob(os.path.join(home, pattern)):
            _chmod_best_effort(path, 0o600)


def purge_shell_snapshots(data_root: str) -> List[str]:
    """删掉 <agent_home>/shell_snapshots/*.sh（可能含 export NOVAI_CODEX_TOKEN=...）。"""
    home = codex_home(data_root)
    removed = []  # type: List[str]
    if not home or not os.path.isdir(home):
        return removed
    for path in glob.glob(os.path.join(home, _SNAPSHOT_GLOB)):
        try:
            os.remove(path)
            removed.append(path)
        except OSError:
            continue
    return removed


def purge_legacy_run_secrets(data_root: str) -> Dict[str, int]:
    """启动时清掉上一轮可能残留的令牌痕迹：logs_*.sqlite* 与 shell_snapshots/*.sh。

    这时后端还没有任何运行，删的只可能是上一次进程留下的日志库 / shell 快照（两者都可能
    含 env_key 的令牌或命令环境）。sessions / state_5.sqlite / goals* / memories* /
    config.toml / run_env 是运行记录或静态配置，永远不动。重复调用幂等。
    返回删掉的数量（不返回数据根路径，日志里也不需要脱敏）。
    """
    result = {"logs_removed": 0, "snapshots_removed": 0}  # type: Dict[str, int]
    home = codex_home(data_root)
    if not home or not os.path.isdir(home):
        return result
    for pattern in _LOG_GLOBS:
        for path in glob.glob(os.path.join(home, pattern)):
            if not os.path.isfile(path):
                continue
            try:
                os.remove(path)
                result["logs_removed"] += 1
            except OSError:
                continue
    for path in glob.glob(os.path.join(home, _SNAPSHOT_GLOB)):
        if not os.path.isfile(path):
            continue
        try:
            os.remove(path)
            result["snapshots_removed"] += 1
        except OSError:
            continue
    return result


def user_mcp_servers(data_root: str = "") -> List[Dict[str, Any]]:
    """用户自己装的 MCP 服务（已校验、只留 enabled）；读失败一律当没有，不影响启动。

    与内置引擎同一份配置和同一个总开关（<数据根>/data/mcp_settings.json），不另立口径。
    显式给 data_root 时只读那个数据根（测试与多实例都不串），否则沿用 mcp_config 的默认路径。
    """
    try:
        from server.mcp import config as mcp_config

        override = mcp_config.env_override()
        if override == "off":
            return []
        base = str(data_root or "").strip()
        if base:
            settings = {}
            try:
                with open(os.path.join(base, "data", mcp_config.SETTINGS_FILENAME),
                          "r", encoding="utf-8") as handle:
                    settings = json.load(handle)
            except (OSError, ValueError):
                settings = {}
            if override != "on" and not (isinstance(settings, dict)
                                         and settings.get("enabled") is True):
                return []
            loaded = mcp_config.load_config(os.path.join(base, "data",
                                                         mcp_config.CONFIG_FILENAME))
        else:
            if override != "on" and not mcp_config.enabled():
                return []
            loaded = mcp_config.load_config()
    except Exception as exc:
        logger.warning("读取用户 MCP 配置失败（按没有处理）：%r", exc)
        return []
    return [server for server in (loaded.get("servers") or {}).values()
            if isinstance(server, dict) and server.get("enabled")]


def ensure_home(data_root: str, base_url: str, mcp_python: str, mcp_main: str,
                model: str = "", token: str = "", model_context_window: int = 0,
                model_auto_compact_token_limit: int = 0) -> Dict[str, Any]:
    """确保 CODEX_HOME / config.toml / AGENTS.md 就绪；返回路径与是否发生写入。

    AGENTS.md 固定写空：提示词正文只走 baseInstructions，写正文会被 Codex 当 user 消息
    再发一遍（同一份提示词付两次钱）。返回的 agents_changed 表示这次是否真的改写了文件。
    """
    # 老版本落盘目录先改名（codex_home → agent_home，components/codex → components/novai-agent）
    home = migrate_legacy_home(data_root)
    engine_component.migrate_legacy_component(data_root)
    os.makedirs(home, exist_ok=True)
    os.makedirs(os.path.join(home, "sessions"), exist_ok=True)
    # HOME 隔离的落点：空 home + 只有我们自己技能的空 .agents/skills（Codex 不再扫真实 ~/.agents/skills）
    os_home = codex_os_home(data_root)
    os.makedirs(os_home, exist_ok=True)
    os.makedirs(os.path.join(os_home, *CODEX_OS_SKILLS_REL), exist_ok=True)
    config_path = os.path.join(home, CONFIG_NAME)
    agents_path = os.path.join(home, AGENTS_NAME)
    config_text = render_config(base_url, mcp_python, mcp_main, model=model, token=token,
                                model_context_window=model_context_window,
                                model_auto_compact_token_limit=model_auto_compact_token_limit,
                                user_mcp_servers=user_mcp_servers(data_root))
    with _write_lock:
        # config.toml 已不含任何运行值，仍按 0600 落盘（纵深防御，也避免旧文件被降权复用）
        config_changed = _atomic_write(config_path, config_text, mode=0o600)
        # AGENTS.md 写空（覆盖老版本留下的正文）：提示词只走 baseInstructions，
        # 这个文件再放正文就会被 Codex 当 user 消息重复发一遍。内容没变时不重写。
        agents_changed = _atomic_write(agents_path, "")
    # 每次启动前顺手把 home / 快照 / 日志库权限收紧（失败不影响运行）
    harden_runtime_permissions(data_root)
    return {"home": home, "os_home": os_home, "config": config_path, "agents": agents_path,
            "config_changed": config_changed, "agents_changed": agents_changed}


def data_root_from_env(env: Optional[Dict[str, str]] = None) -> str:
    """数据目录：没有显式传 data_root 时按 NOVAI_DATA_DIR 找（组件落点在同根下）。"""
    source = env if isinstance(env, dict) else os.environ
    return str(source.get("NOVAI_DATA_DIR") or "").strip()


def version_text(value: Any) -> str:
    """从版本号文本里取出可展示的版本（"codex-cli 0.139.0" -> "0.139.0"）；取不出返回空串。"""
    match = _VERSION_RE.search(str(value or ""))
    return match.group(1) if match else ""


def parse_version(value: Any) -> Optional[Tuple[int, ...]]:
    """把 "0.139.0" / "v0.139.0" / "codex-cli 0.139.0" 解析成数字元组；解析不出返回 None（未知）。

    只认至少两位的数字段：避免把 "codex-cli 1" 这类文本里的单个数字当成版本。
    """
    text = version_text(value)
    if not text:
        return None
    try:
        return tuple(int(part) for part in text.split("."))
    except ValueError:
        return None


def compare_versions(left: Any, right: Any) -> Optional[int]:
    """比较版本：左>右返回 1，相等 0，左<右 -1；任一版本未知返回 None（调用方按「未知用随包」处理）。"""
    lv, rv = parse_version(left), parse_version(right)
    if lv is None or rv is None:
        return None
    width = max(len(lv), len(rv))
    lv = lv + (0,) * (width - len(lv))
    rv = rv + (0,) * (width - len(rv))
    if lv < rv:
        return -1
    return 0 if lv == rv else 1


def probe_codex_version(bin_path: str, timeout: float = VERSION_PROBE_TIMEOUT) -> str:
    """跑 `<bin> --version` 取版本号；超时 / 非零退出 / 读不出都返回空串（未知）。

    只在随包那份既没环境变量版本、也没有 novai-agent-bundle.json 时兜底。结果按路径缓存 30 秒，
    状态接口轮询不会反复拉进程。子进程只拿最小 env（不把服务端令牌带出去）。
    """
    raw = str(bin_path or "").strip()
    if not raw:
        return ""
    now = time.time()
    cached = _version_cache.get(raw)
    if isinstance(cached, dict) and now - float(cached.get("at") or 0) < VERSION_CACHE_TTL:
        return str(cached.get("value") or "")
    value = ""
    try:
        parts = shlex.split(raw) or [raw]
        completed = subprocess.run(parts + ["--version"], stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, timeout=timeout,
                                   env=engine_process.child_env())
        if int(completed.returncode or 0) == 0:
            value = version_text((completed.stdout or b"").decode("utf-8", "replace"))
    except Exception:
        value = ""
    _version_cache[raw] = {"at": now, "value": value}
    return value


def clear_version_cache() -> None:
    """单测用：清掉 --version 探测缓存（换了假二进制之后立刻生效）。"""
    _version_cache.clear()


def bundled_manifest_path(bin_path: str) -> str:
    """随包清单固定放在二进制同目录（novai-agent-bundle.json），由打包岗位写入。"""
    raw = str(bin_path or "").strip()
    if not raw:
        return ""
    return os.path.join(os.path.dirname(os.path.abspath(raw)), BUNDLE_MANIFEST_NAME)


def read_bundle_manifest(bin_path: str) -> Dict[str, Any]:
    path = bundled_manifest_path(bin_path)
    if not path or not os.path.isfile(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def bundled_bin(env: Optional[Dict[str, str]] = None) -> str:
    """随包自带的那份 codex（桌面壳用 NOVAI_CODEX_BUNDLED 传绝对路径）。

    只读使用：这里只判存在 / 可执行，绝不复制、不改权限、不往数据目录落任何东西。
    """
    source = env if isinstance(env, dict) else os.environ
    raw = str(source.get(ENV_CODEX_BUNDLED) or "").strip()
    if not raw:
        return ""
    path = os.path.abspath(os.path.expanduser(raw))
    if not os.path.isfile(path):
        return ""
    if os.name != "nt" and not os.access(path, os.X_OK):
        return ""
    return path


def bundled_version(env: Optional[Dict[str, str]] = None, bin_path: str = "") -> str:
    """随包版本：NOVAI_CODEX_BUNDLED_VERSION > 同目录 novai-agent-bundle.json > `<bin> --version`。"""
    source = env if isinstance(env, dict) else os.environ
    explicit = str(source.get(ENV_CODEX_BUNDLED_VERSION) or "").strip()
    if explicit:
        return explicit
    from_manifest = str(read_bundle_manifest(bin_path).get("version") or "").strip()
    if from_manifest:
        return from_manifest
    return probe_codex_version(bin_path)


def component_version(data_root: str) -> str:
    """在线升级组件的版本：<NOVAI_DATA_DIR>/components/novai-agent/active.json 里的 version。"""
    state = engine_component.read_active(str(data_root or ""))
    return str(state.get("version") or "").strip()


def _picked(info: Dict[str, Any], source: str, bin_path: str, version: Any,
            detail: str) -> Dict[str, Any]:
    result = dict(info)
    result.update({"source": source, "bin": str(bin_path or ""),
                   "version": str(version or "").strip(), "detail": detail})
    return result


def _path_candidates() -> List[str]:
    """PATH 上的 agent 候选：先 novai-agent，再回退 codex（兼容已有 Codex CLI）。

    只看 PATH 与常见安装位置（已去重、只要可执行文件）。
    """
    candidates = []  # type: List[str]
    for name in ("novai-agent", "codex"):
        found = shutil.which(name) or ""
        if found and found not in candidates:
            candidates.append(found)
    for candidate in COMMON_CODEX_PATHS:
        path = os.path.expanduser(candidate)
        if path not in candidates and os.path.isfile(path) and os.access(path, os.X_OK):
            candidates.append(path)
    return candidates


def _resolve_codex_info(env: Optional[Dict[str, str]] = None,
                        data_root: Optional[str] = None) -> Dict[str, Any]:
    """完整解析：环境变量 > 在线升级组件（比随包新才算）> 随包自带 > PATH（含常见路径）。

    规则（版本取值：组件 active.json.version / 随包 NOVAI_CODEX_BUNDLED_VERSION，
    缺省读同目录 novai-agent-bundle.json，再缺省 `<bin> --version`）：
    - 组件版本 > 随包版本 -> 用组件（先比上游数字，再比 -rN 修订号）；
    - 相等、组件更旧、任一版本未知 -> 用随包（保守：随包那份是安装包自带的已知资产）；
    - 随包不存在 -> 用组件；组件也没有 -> PATH / 常见路径，逐个 `--version` 只认
      >= CODEX_UPSTREAM_VERSION（0.139.0，二进制真实版本）的；读不出版本按没找到处理
      -> 都没有 -> none。
    随包那份只读使用，绝不复制到数据目录。
    """
    source_env = env if isinstance(env, dict) else os.environ
    root = str(data_root or "").strip() or data_root_from_env(source_env)
    info = {
        "source": SOURCE_NONE, "bin": "", "version": "", "detail": "",
        "component_bin": "", "component_version": "",
        "bundled_bin": "", "bundled_version": "",
    }

    override = str(source_env.get("NOVAI_AGENT_CODEX_CMD") or "").strip()
    if override:
        info.update({"source": SOURCE_ENV, "bin": override,
                     "detail": "环境变量 NOVAI_AGENT_CODEX_CMD 指定的命令（测试 / 自定义后端）"})
        return info
    configured = str(source_env.get("NOVAI_CODEX_BIN") or "").strip()
    if configured:
        info.update({"source": SOURCE_ENV, "bin": configured,
                     "detail": "环境变量 NOVAI_CODEX_BIN 指定的二进制"})
        return info

    info["component_bin"] = engine_component.resolve_codex_bin(root, source_env)
    if info["component_bin"]:
        info["component_version"] = component_version(root)
    info["bundled_bin"] = bundled_bin(source_env)
    if info["bundled_bin"]:
        info["bundled_version"] = bundled_version(source_env, info["bundled_bin"])

    if info["component_bin"] and info["bundled_bin"]:
        # 组件版本带 -rN 修订号：0.139.0-r2 比随包 0.139.0 新，但仍比 0.140.0 旧
        verdict = engine_component.compare_component_versions(info["component_version"],
                                                              info["bundled_version"])
        if verdict is not None and verdict > 0:
            return _picked(info, SOURCE_COMPONENT, info["component_bin"],
                           info["component_version"],
                           "在线升级组件 %s 比随包自带 %s 新，用组件"
                           % (info["component_version"], info["bundled_version"]))
        component_text = info["component_version"] or "未知"
        bundled_text = info["bundled_version"] or "未知"
        if verdict is None:
            detail = "组件版本 %s / 随包版本 %s 有未知，保守用随包自带" % (component_text, bundled_text)
        elif verdict == 0:
            detail = "组件与随包版本相同（%s），优先随包自带" % bundled_text
        else:
            detail = "随包自带 %s 不比在线升级组件 %s 旧，用随包" % (bundled_text, component_text)
        return _picked(info, SOURCE_BUNDLED, info["bundled_bin"], info["bundled_version"], detail)
    if info["bundled_bin"]:
        return _picked(info, SOURCE_BUNDLED, info["bundled_bin"], info["bundled_version"],
                       "没有可用的在线升级组件，用随包自带 %s" % (info["bundled_version"] or "（版本未知）"))
    if info["component_bin"]:
        return _picked(info, SOURCE_COMPONENT, info["component_bin"], info["component_version"],
                       "没有随包自带（NOVAI_CODEX_BUNDLED 未指向可用文件），用在线升级组件")

    rejected = []  # type: List[str]
    for path in _path_candidates():
        version = probe_codex_version(path)
        # PATH 门槛按二进制真实版本判：组件版本 0.139.0-r2 只是落盘/清单版本，不能拿来卡上游 0.139.0
        verdict = compare_versions(version, engine_component.CODEX_UPSTREAM_VERSION)
        # 读不出版本也算不合格：PATH 上可能是旧版 / 包装脚本 / 坏文件，不能拿它去跑 0.139 协议。
        if verdict is not None and verdict >= 0:
            return _picked(info, SOURCE_PATH, path, "",
                           "没有环境变量 / 在线组件 / 随包自带，退回 PATH 里找到的 codex"
                           "（版本 %s）" % version)
        rejected.append("%s（版本 %s）" % (path, version or "读不出"))
    if rejected:
        return _picked(info, SOURCE_NONE, "", "",
                       "PATH 里的 codex 都低于 %s 或读不出版本，按没找到处理：%s"
                       % (engine_component.CODEX_UPSTREAM_VERSION, "、".join(rejected)))
    return _picked(info, SOURCE_NONE, "", "",
                   "没有可用的 codex：环境变量 / 在线组件 / 随包自带 / PATH 都没找到")


def resolve_codex_source(env: Optional[Dict[str, str]] = None,
                         data_root: Optional[str] = None) -> Dict[str, str]:
    """结构化解析结果 {source, bin, version, detail}。

    source ∈ env / component / bundled / path / none。version 是解析阶段认得的版本：
    - env：空（不猜用户那条命令是什么）；
    - component：active.json.version；
    - bundled：环境变量 / novai-agent-bundle.json / `--version` 探到的；
    - path：空（解析时只拿 `--version` 做版本门槛，展示用真实版本仍由
      /api/agent/engine/status 的 `--version` 探测补上）。
    """
    info = _resolve_codex_info(env, data_root)
    return {"source": str(info.get("source") or SOURCE_NONE),
            "bin": str(info.get("bin") or ""),
            "version": str(info.get("version") or ""),
            "detail": str(info.get("detail") or "")}


def codex_source_info(env: Optional[Dict[str, str]] = None,
                      data_root: Optional[str] = None) -> Dict[str, str]:
    """状态展示口径：四键之外补中文标签、组件版本、随包版本。"""
    info = _resolve_codex_info(env, data_root)
    source = str(info.get("source") or SOURCE_NONE)
    return {"source": source,
            "source_label": SOURCE_LABELS.get(source, source),
            "bin": str(info.get("bin") or ""),
            "version": str(info.get("version") or ""),
            "detail": str(info.get("detail") or ""),
            "component_version": str(info.get("component_version") or ""),
            "bundled_version": str(info.get("bundled_version") or "")}


def resolve_codex_bin(env: Optional[Dict[str, str]] = None,
                      data_root: Optional[str] = None) -> str:
    """找 codex 可执行文件：环境变量 > 在线升级组件（比随包新）> 随包自带 > PATH > 常见路径。

    NOVAI_AGENT_CODEX_CMD 是测试 / 自定义后端的入口（可以是带参数的一整行，按 shell 规则拆），
    语义不变。组件 = <NOVAI_DATA_DIR>/components/novai-agent 下已安装且校验通过的那份；
    随包 = 桌面壳用 NOVAI_CODEX_BUNDLED 指向的安装包自带二进制（只读）。薄封装，
    结构化信息用 resolve_codex_source / codex_source_info。
    """
    return _resolve_codex_info(env, data_root)["bin"]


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
