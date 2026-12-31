# -*- coding: utf-8 -*-
"""Codex app-server 引擎：一个运行一个 app-server 进程，一次 thread，逐条翻译事件。

进程与线程：
- 每个运行单独起 `codex app-server`（stdio JSON-RPC 一行一条），进程 env 里带本次运行的
  NOVAI_AGENT_RUN_ID / NOVAI_CANVAS_ID / NOVAI_AUTHORIZED_FOLDERS / 令牌；config.toml 用
  mcp_servers.shotpad.env_vars 把这些值转给 MCP 子进程 —— 这是「run id 不串」的硬保证。
- CODEX_HOME 共享，所以下次运行可以 thread/resume 同一个 Codex thread；resume 失败
  （协议文档里的 no rollout found 等）就退回 thread/start，并在事件里说明。

事件：所有 Codex 通知都走 events.py 的纯函数翻译成现有任务事件；本文件只管进程、握手、
请求/响应匹配、审批回包、崩溃重启。engines 的 events() 产出 EngineEvent，调用方 publish 进 bus。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import sys
import time
from typing import Any, Dict, List, Optional

from server.agent_engine import config as engine_config
from server.agent_core import context_engine as engine_context
from server.agent_engine import events as engine_events
from server.agent_engine import folder_manifest as engine_folders
from server.agent_engine import playbooks as engine_playbooks
from server.agent_engine import process as engine_process
from server.agent_engine import prompt as engine_prompt
from server.agent_engine.base import (
    DONE, ERROR, ENGINE_CODEX, EngineEvent, AgentEngine, EngineUnavailable, ThreadSpec,
    THOUGHT, WORKER, APPROVAL_REQUEST,
)

CLIENT_NAME = "novai"
CLIENT_VERSION = "0.1.0"
HANDSHAKE_TIMEOUT = 20.0
REQUEST_TIMEOUT = 60.0
TURN_INTERRUPT_TIMEOUT = 15.0
TURN_STEER_TIMEOUT = 10.0
# 用户同意继续后等旧 turn 收尾的兜底：app-server 偶发丢 turn/completed（第 16 条真跑遇到过），
# 等太久会一直 turn_active=True 卡死。取 4 秒（需求 3~5 秒），超时就强制续跑。
LIMIT_RESUME_TIMEOUT_SECONDS = 4.0
APPROVAL_TIMEOUT_SECONDS = 600.0
MAX_RESTARTS = 3
RESTART_DELAY = 0.5
# 单次运行边界：工具调用次数 / 运行时长。到边界不硬杀，先 interrupt 再问用户。
ENV_MAX_TOOL_CALLS = "NOVAI_AGENT_MAX_TOOL_CALLS"
ENV_MAX_RUN_SECONDS = "NOVAI_AGENT_MAX_RUN_SECONDS"
DEFAULT_MAX_TOOL_CALLS = 60
DEFAULT_MAX_RUN_SECONDS = 1800.0
LIMIT_APPROVAL_KIND = "limit"
# 运行令牌只认本次运行签发的模型，换模型 /v1/responses 回 run_model_not_allowed（HTTP 400）。
# 这条不能进「要不要继续」：继续也不会换回允许的模型，只能停；文案里不出现 Codex。
MODEL_NOT_ALLOWED_TEXT = "这次运行不能换模型，已停止"
_TOOL_ITEM_TYPES = ("commandExecution", "mcpToolCall", "fileChange", "dynamicToolCall",
                    "webSearch", "imageView", "imageGeneration")
# Codex 0.139 会自己把 skills 全量清单塞进 developer 消息，来源包括 CODEX_HOME/skills、
# ~/.agents/skills 和工作区的 .agents/skills（实测 0.139 会扫用户 home 下的 .agents/skills，
# 与 CODEX_HOME 无关）。本机 222 条技能远超 2% 上下文预算，日志报
# 「Exceeded skills context budget ...」，gpt-5.4-mini 在这份长提示下只回计划、不发
# function_call（实测 0 工具调用，见 _dev-super-assistant/evidence/交付三-2-收尾-1128/model-filter）。
# Shotpad 的技能只走 MCP（mcp_servers.shotpad），Codex 自带的那套对所有模型一律关掉：
# 1) CODEX_HOME 隔离，用户 ~/.codex/skills 不会读；config.toml 里写死
#    [skills] include_instructions = false（见 config.render_config）；
# 2) thread/start / thread/resume 再显式覆盖一次 config，保证每个运行都带上，不依赖
#    config.toml 是否被用户手改。
# 关掉 skills 后模型容易把工具参数当正文输出，或用「我先直接去做什么」结束回合
# （实测 mini 写节点任务 0 工具调用）。这句对所有模型统一加：技能关了，工具契约就得在。
TOOL_CONTRACT_TEXT = ("如果你打算对画布做操作或读取，本轮的回复必须以工具调用提交，"
                      "不能用文字宣告打算做什么；工具参数（JSON）绝不能写进回复正文。")


class CodexRpcError(RuntimeError):
    def __init__(self, method: str, error: Any) -> None:
        self.method = method
        self.error = error if isinstance(error, dict) else {"message": str(error)}
        super().__init__("%s 失败：%s" % (method, self.error.get("message") or self.error))


def _now() -> float:
    return time.monotonic()


def _env_int(name: str, fallback: int) -> int:
    try:
        value = int(str(os.environ.get(name) or "").strip())
    except (TypeError, ValueError):
        return fallback
    return value if value > 0 else fallback


def _env_float(name: str, fallback: float) -> float:
    try:
        value = float(str(os.environ.get(name) or "").strip())
    except (TypeError, ValueError):
        return fallback
    return value if value > 0 else fallback


def sandbox_policy(spec: ThreadSpec) -> Dict[str, Any]:
    """turn/start 的沙箱对象（thread/start 用的是字符串枚举，两者不能混）。"""
    if spec.sandbox == "danger-full-access":
        return {"type": "dangerFullAccess"}
    if spec.sandbox == "read-only":
        return {"type": "readOnly", "networkAccess": False}
    # /tmp 与 TMPDIR 常被用来放独立数据目录（评测 / 预览数据目录都在 /tmp 下，画布 JSON 也在里面），
    # 放开写就等于给 shell 一条绕过画布工具直接改画布数据的路；写权限只留显式 writableRoots。
    return {"type": "workspaceWrite",
            "writableRoots": list(spec.folders_or_cwd()),
            "networkAccess": False,
            "excludeTmpdirEnvVar": True,
            "excludeSlashTmp": True}


# thread/tokenUsage/updated 的 params.tokenUsage → 我们自己的 snake_case（缓存命中要看得出省了多少）。
# 真机 codex 0.139 是嵌套结构（见 evidence/交付四-2-第二轮-1128/receipts/codex-raw-tokenusage.jsonl）：
#   {"total": {totalTokens/inputTokens/cachedInputTokens/outputTokens/reasoningOutputTokens},
#    "last":  {...同名字段...}, "modelContextWindow": 121600}
# total = 本次运行累计，last = 最近一次模型调用；字段同名，last 加 last_ 前缀区分。
# 早期/测试用的平铺结构（字段直接在根上）继续兼容。
_USAGE_KEYS = {
    "inputTokens": "input_tokens",
    "cachedInputTokens": "cached_input_tokens",
    "outputTokens": "output_tokens",
    "reasoningOutputTokens": "reasoning_output_tokens",
    "totalTokens": "total_tokens",
}
_USAGE_WINDOW_KEYS = ("modelContextWindow", "model_context_window")
_USAGE_NESTED_KEYS = ("total", "last") + _USAGE_WINDOW_KEYS


def _usage_field_name(key: Any) -> str:
    name = _USAGE_KEYS.get(str(key))
    if name:
        return name
    return re.sub(r"(?<!^)(?=[A-Z])", "_", str(key)).lower()


def _usage_fields(payload: Any, prefix: str = "") -> Dict[str, Any]:
    """一层计数对象 -> snake_case（只收数字；不认识的驼峰键也转一层，不丢上游新加的计数）。"""
    usage = {}  # type: Dict[str, Any]
    if not isinstance(payload, dict):
        return usage
    for key, value in payload.items():
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            continue
        usage[prefix + _usage_field_name(key)] = value
    return usage


def _usage_snake(payload: Any) -> Dict[str, Any]:
    """tokenUsage -> 拍平后的 snake_case：嵌套（total / last / modelContextWindow）优先，平铺也认。"""
    if not isinstance(payload, dict):
        return {}
    usage = _usage_fields(payload.get("total"))
    for key, value in _usage_fields(payload.get("last"), prefix="last_").items():
        usage[key] = value
    for key in _USAGE_WINDOW_KEYS:
        window = payload.get(key)
        if isinstance(window, (int, float)) and not isinstance(window, bool):
            usage["context_window"] = window
    # 平铺兼容：根上直接给 inputTokens / cachedInputTokens ...（嵌套里已有的不覆盖；
    # total / last / modelContextWindow 这几把键单独处理，不能当成计数再算一遍）
    flat = dict((key, value) for key, value in payload.items()
                if str(key) not in _USAGE_NESTED_KEYS)
    for name, value in _usage_fields(flat).items():
        usage.setdefault(name, value)
    return usage


def _budget_extra(summary: str) -> int:
    """从额度超限文案里估一个放宽量：本次还需要的积分 + 10 的余量。"""
    text = str(summary or "")
    needed = 0
    match = re.search(r"还需要\s*(\d+)", text)
    if match:
        needed = int(match.group(1))
    if needed <= 0:
        match = re.search(r"needed[\"=:\s]+(\d+)", text)
        if match:
            needed = int(match.group(1))
    return max(needed, 10) + 10


class CodexEngine(AgentEngine):
    name = ENGINE_CODEX

    def __init__(self, spec: ThreadSpec, argv: Optional[List[str]] = None,
                 env: Optional[Dict[str, str]] = None,
                 grace: float = engine_process.DEFAULT_GRACE_SECONDS,
                 approval_timeout: float = APPROVAL_TIMEOUT_SECONDS,
                 max_restarts: int = MAX_RESTARTS,
                 log: Optional[Any] = None) -> None:
        self.spec = spec
        self.argv = list(argv or [])
        self._env_override = dict(env or {})
        self._grace = float(grace)
        self._approval_timeout = float(approval_timeout)
        self._max_restarts = int(max_restarts)
        self._log_cb = log or spec.log
        self._proc = None  # type: Optional[engine_process.ManagedProcess]
        self._reader_task = None
        self._stderr_task = None
        self._watch_task = None
        self._restart_task = None
        self._queue = asyncio.Queue()  # type: asyncio.Queue
        self._pending = {}  # type: Dict[Any, asyncio.Future]
        self._next_id = 1
        self._server_requests = {}  # type: Dict[str, Dict[str, Any]]
        self._pending_budget = {}  # type: Dict[str, Dict[str, Any]]
        # 被中断的旧 turn 还会来一条 turn/completed；这一次 done 不是整次运行的结束。
        # 由 manager 消费（manager 自己发起的 interrupt 有 runner 标志，超时/拒绝走这里）。
        self._pending_continuation_dones = 0
        self.tool_calls = 0
        # 已用模型请求数：由 manager.charge_model_call 记账时同步过来，供同意继续时算上限下限
        self.model_calls = 0
        self._apply_limits()
        self._calls_cap = self._max_tool_calls
        self._run_started_at = _now()
        self._deadline = self._run_started_at + self._max_run_seconds
        self._pending_limit = None  # type: Optional[Dict[str, Any]]
        # 同意「模型请求上限」卡后模型上限的下限（2 × _calls_cap + 20 可能小于已用）
        self._model_calls_floor = 0
        self._limit_seq = 0
        self._limit_watch_task = None
        # 上游限额响应（HTTP 400）的两种用途：模型请求达到运行上限（转「要不要继续」确认）；
        # 评测花费到顶（直接结束本用例，不询问）。
        self._spend_cap_reported = False
        # 换模型被拒（400 run_model_not_allowed）：只报一次错 + 失败收尾，不询问继续。
        self._model_not_allowed_reported = False
        # 用户同意继续时旧 turn 还没收尾：等它完成后再发续跑 turn，别把失败 done 当整次运行结束。
        self._limit_resume_pending = False
        self._limit_resume_task = None  # type: Optional[asyncio.Task]
        # 超时兜底续跑后，旧 turn 迟到的 turn/completed 不能再改状态 / 发 done。
        self._ignored_turn_ids = set()  # type: set
        self._approval_tasks = {}  # type: Dict[str, asyncio.Task]
        self._state = engine_events.TranslationState(run_id=spec.run_id)
        # 上游 token / 缓存命中用量：thread/tokenUsage/updated 是「不产事件」的通知，只在这里留底
        self.token_usage = {}  # type: Dict[str, Any]
        self.thread_id = str(spec.resume_thread_id or "")
        self.turn_id = ""
        self.turn_active = False
        self.last_activity = _now()
        self.started_at = _now()
        self.start_count = 0
        self.pids = []  # type: List[int]
        self.restarts = 0
        self._closing = False
        self._closed = False
        self._startup_complete = False
        self._turn_completed = asyncio.Event()
        self._stderr_tail = []  # type: List[str]
        self._restart_lock = asyncio.Lock()
        self.codex_home = engine_config.codex_home(spec.data_root)
        self.codex_os_home = engine_config.codex_os_home(spec.data_root)
        self._mcp_env_path = ""
        # 授权文件夹清单 / 自治档：start_thread 时算一次，只拼到这次运行第一条 user input 前面。
        self._manifest_block = ""
        self._manifest_injected = False
        self._autonomy_injected = False
        # A3/A4：新会话第一轮 / resume 失败重建的第一轮要注入「画布记忆」；续上旧线程就不注入。
        self._new_thread = not bool(self.thread_id)
        self._memory_injected = bool(self.thread_id)
        self._rebuild_pending = False

    # ── 基础 ──────────────────────────────────────────────────────────────
    def _apply_limits(self) -> None:
        """D6：档位值来自 ThreadSpec（强模型更高）；env 显式设置优先，spec 为空回到默认。"""
        spec_calls = int(self.spec.max_tool_calls or 0)
        spec_seconds = float(self.spec.max_run_seconds or 0)
        self._max_tool_calls = _env_int(ENV_MAX_TOOL_CALLS, spec_calls or DEFAULT_MAX_TOOL_CALLS)
        self._max_run_seconds = _env_float(ENV_MAX_RUN_SECONDS,
                                           spec_seconds or DEFAULT_MAX_RUN_SECONDS)

    def _log(self, text: str) -> None:
        if callable(self._log_cb):
            try:
                self._log_cb(text)
                return
            except Exception:
                pass
        try:
            sys.stderr.write("[agent-engine] %s\n" % text)
            sys.stderr.flush()
        except Exception:
            pass

    def _mcp_env_payload(self) -> Dict[str, str]:
        return {
            "NOVAI_CODEX_TOKEN": self.spec.token,
            "NOVAI_AGENT_RUN_ID": self.spec.run_id,
            "NOVAI_CANVAS_ID": self.spec.canvas_id,
            "NOVAI_AUTHORIZED_FOLDERS": os.pathsep.join(self.spec.folders_or_cwd()),
            "NOVAI_BASE_URL": self.spec.base_url,
            "NOVAI_PORT": str(self.spec.port),
        }

    def _write_mcp_env(self) -> str:
        """把 NOVAI_* 写进 0600 env 文件；app-server 只拿文件路径，命令 env 里看不到这些值。"""
        directory = os.path.join(self.codex_home, "run_env")
        os.makedirs(directory, mode=0o700, exist_ok=True)
        run_key = re.sub(r"[^A-Za-z0-9._-]", "-", str(self.spec.run_id or ""))[:80] or "run"
        path = os.path.join(directory, "%s.json" % run_key)
        payload = json.dumps(self._mcp_env_payload(), ensure_ascii=False).encode("utf-8")
        tmp = path + ".tmp-%d" % os.getpid()
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.write(fd, payload)
        finally:
            os.close(fd)
        os.replace(tmp, path)
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
        self._mcp_env_path = path
        return path

    def _cleanup_mcp_env(self) -> None:
        path, self._mcp_env_path = self._mcp_env_path, ""
        if path:
            try:
                os.remove(path)
            except OSError:
                pass

    def _proc_env(self) -> Dict[str, str]:
        extra = dict(self._env_override)
        extra.update({
            "CODEX_HOME": self.codex_home,
            # HOME 一起隔离：Codex 0.139 会扫 $HOME/.agents/skills（与 CODEX_HOME 无关），
            # 不改 HOME 就会把真实用户 home 里 200+ 条技能塞进 developer 消息。
            "HOME": self.codex_os_home,
            # 模型令牌只走 app-server 自己进程的 env（config.toml 只声明 env_key）：
            # 不再内联进 http_headers，Codex 的 DEBUG 日志库也就拿不到它。
            engine_config.MCP_ENV_VAR: self._mcp_env_path,
            # RUST_LOG 只是保留一个收敛的默认值：实测压不住 Codex 自己的 logs_*.sqlite
            # DEBUG 行（session_init 仍会落，但不含令牌）。令牌不进日志靠的是「config.toml 只声明
            # env_key + 权限硬化 + 收尾清理 shell 快照」，不是靠日志级别。
            "RUST_LOG": str(self._env_override.get("RUST_LOG")
                            or os.environ.get("NOVAI_CODEX_LOG_LEVEL") or "warn"),
        })
        # app-server 的 env_key 读的是**这次运行的模型令牌**（只被 /v1/responses 认）；
        # MCP 子进程拿的是另一份本机令牌，走 0600 的 MCP env 文件（见 _mcp_env_payload），不在这里。
        if self.spec.model_token:
            extra["NOVAI_CODEX_TOKEN"] = str(self.spec.model_token)
        if os.name == "nt":
            extra["USERPROFILE"] = self.codex_os_home
        return engine_process.child_env(extra)

    def _push(self, items: List[EngineEvent]) -> None:
        for item in items or []:
            self._queue.put_nowait(item)

    # ── 单次运行边界（工具次数 / 时长）────────────────────────────────────
    def has_pending_limit(self) -> bool:
        return bool(self._pending_limit)

    def pending_limit_ids(self) -> List[str]:
        if not self._pending_limit:
            return []
        return [str(self._pending_limit.get("id") or "")]

    def pending_limit_reason(self) -> str:
        """当前待确认边界卡的原因（model_calls / tool_calls / time，空串 = 未知）。"""
        if not self._pending_limit:
            return ""
        return str(self._pending_limit.get("reason") or "")

    def elapsed_seconds(self) -> float:
        return max(0.0, _now() - self._run_started_at)

    def _limit_summary(self, reason: str) -> str:
        if reason == "model_calls":
            return ("本次运行的模型请求次数达到上限，是否继续？"
                    "继续会同时放宽工具与模型请求边界。")
        return ("本次运行达到边界：已调用 %d 次工具（上限 %d），已运行 %d 秒（上限 %d 秒）。"
                "是否继续？继续会再放宽一轮。" %
                (self.tool_calls, self._calls_cap, int(self.elapsed_seconds()), int(self._max_run_seconds)))

    def _begin_limit(self, reason: str, continuation: bool = True) -> Optional[str]:
        if self._pending_limit is not None or self._closing:
            return None
        self._limit_seq += 1
        limit_id = "limit:%s:%d" % (self.spec.run_id, self._limit_seq)
        summary = self._limit_summary(reason)
        self._pending_limit = {"id": limit_id, "kind": LIMIT_APPROVAL_KIND, "summary": summary,
                               "reason": reason}
        self._push([EngineEvent(APPROVAL_REQUEST, dict(self._pending_limit))])
        self._schedule_approval_timeout(limit_id)
        if continuation and self.turn_active:
            # 被 interrupt 的旧 turn 会来一条 done；随后按用户选择续跑/停止。
            # 上游 400 这条路旧 turn 自己会失败收尾，不能再多吞一条新 turn 的 done。
            self._pending_continuation_dones += 1
        return limit_id

    async def _trigger_limit(self, reason: str, continuation: bool = True) -> None:
        limit_id = self._begin_limit(reason, continuation=continuation)
        if not limit_id:
            return
        if self.turn_active and self.turn_id:
            try:
                await self._request("turn/interrupt",
                                    {"threadId": self.thread_id, "turnId": self.turn_id},
                                    timeout=15.0)
            except Exception as exc:
                self._log("[engine] 达到边界后 interrupt 失败：%r" % (exc,))

    # ── 上游 400 限额响应：运行模型上限 / 评测花费上限 ─────────────────────
    @staticmethod
    def _limit_signal(detail: Any) -> str:
        """上游错误文本里认三种限额信号：模型请求到顶 / 评测花费到顶 / 换模型被拒。"""
        low = str(detail or "").lower()
        if "eval_spend_cap" in low:
            return "spend"
        if "run_model_calls_exceeded" in low:
            return "model"
        if "run_model_not_allowed" in low:
            return "model_not_allowed"
        return ""

    def _handle_limit_signal(self, detail: Any, origin: str = "") -> str:
        """把上游 400 限额响应转成 Shotpad 自己的收尾；返回命中的类型（空串 = 不处理）。

        - model：进现有「到边界了，要不要继续」确认链（APPROVAL_REQUEST kind=limit），
          不判失败；同意后 _calls_cap 变大，manager 的模型上限跟着变大。
        - spend：评测花费到顶，直接结束本用例，不发确认、不重试。
        - model_not_allowed：本次运行只允许签发时的模型，换模型不能靠继续恢复，直接停
          （ERROR + DONE failed），不发确认。
        """
        signal = self._limit_signal(detail)
        if not signal:
            return ""
        self._log("[engine] 上游限额响应（%s）：%s" % (signal, str(detail or "")[:500]))
        if signal == "spend":
            if not self._spend_cap_reported:
                self._spend_cap_reported = True
                self._push([EngineEvent(ERROR, {
                    "message": "评测花费达到上限，本次评测用例已结束。",
                    "code": "eval_spend_cap"})])
            return signal
        if signal == "model_not_allowed":
            if not self._model_not_allowed_reported:
                self._model_not_allowed_reported = True
                # 先落 turn_active：避免边界巡检在收尾前再弹一张卡（这里不能问「继续」）。
                self.turn_active = False
                data = {"run_id": self.spec.run_id, "status": "failed",
                        "steps_executed": self._state.steps_executed, "rounds": 1,
                        "message": MODEL_NOT_ALLOWED_TEXT,
                        "failures": ["run_model_not_allowed"], "changes": {}}
                if self.token_usage:
                    data["usage"] = dict(self.token_usage)
                self._push([EngineEvent(ERROR, {"message": MODEL_NOT_ALLOWED_TEXT,
                                                "code": "run_model_not_allowed"}),
                            EngineEvent(DONE, data)])
            return signal
        if self._pending_limit is None and not self._closing:
            # 不吞 continuation：旧 turn 自己会失败收尾，多吞一条会把同意后的新 turn 也吞掉。
            asyncio.ensure_future(self._trigger_limit("model_calls", continuation=False))
        return signal

    def _turn_error_detail(self, params: Dict[str, Any]) -> str:
        turn = params.get("turn") if isinstance(params.get("turn"), dict) else {}
        error = turn.get("error") if isinstance(turn.get("error"), dict) else {}
        parts = [str(error.get("message") or ""), str(error.get("additionalDetails") or "")]
        return " ".join(part for part in parts if part).strip()

    def _cancel_limit_resume_timeout(self) -> None:
        task = self._limit_resume_task
        self._limit_resume_task = None
        if task is not None and not task.done() and task is not asyncio.current_task():
            task.cancel()

    def _schedule_limit_resume_timeout(self) -> None:
        """旧 turn 收尾超时兜底：app-server 可能丢 turn/completed，不能无限等。"""
        self._cancel_limit_resume_timeout()
        try:
            self._limit_resume_task = asyncio.ensure_future(self._resume_after_limit_timeout())
        except RuntimeError as exc:
            self._log("[engine] 无法启动续跑超时兜底：%r" % (exc,))

    async def _resume_after_limit_timeout(self) -> None:
        try:
            await asyncio.sleep(LIMIT_RESUME_TIMEOUT_SECONDS)
            if (self._closing or not self._limit_resume_pending
                    or not self.turn_active):
                return
            self._log("[engine] 旧 turn %.0f 秒内没有收尾，强制续跑"
                      % LIMIT_RESUME_TIMEOUT_SECONDS)
            # 旧 turn 迟到的 done 必须忽略：否则会把刚开的新 turn 当失败收掉。
            if self.turn_id:
                self._ignored_turn_ids.add(str(self.turn_id))
            self._limit_resume_pending = False
            self.turn_active = False
            self._turn_completed.set()
            await self.send("用户同意继续。请继续完成当前任务。")
        except asyncio.CancelledError:
            return
        except Exception as exc:
            # 兜底再失败也不能让运行永远等：明确发一条失败收尾。
            self._log("[engine] 续跑超时兜底失败：%r" % (exc,))
            if not self._closing:
                self._push([EngineEvent(ERROR, {
                    "message": "自动续跑失败：%s" % exc, "code": "codex_resume_failed"}),
                    EngineEvent(DONE, {
                        "run_id": self.spec.run_id, "status": "failed",
                        "steps_executed": self._state.steps_executed, "rounds": 1,
                        "message": "自动续跑失败，本次运行没有完成。",
                        "failures": ["codex_resume_failed"], "changes": {}})])

    def _check_limits(self) -> None:
        if self._closing or self._pending_limit is not None:
            return
        if not self.turn_active:
            return
        if self.tool_calls >= self._calls_cap or _now() > self._deadline:
            asyncio.ensure_future(self._trigger_limit("tool_calls" if self.tool_calls >= self._calls_cap
                                                      else "time"))

    async def _limit_watch_loop(self) -> None:
        while not self._closing and not self._closed:
            try:
                await asyncio.sleep(0.5)
                self._check_limits()
            except asyncio.CancelledError:
                return
            except Exception as exc:
                self._log("[engine] 边界检查异常：%r" % (exc,))

    def _push_done(self, status: str, message: str) -> None:
        data = {"run_id": self.spec.run_id, "status": status,
                "steps_executed": self._state.steps_executed, "rounds": 1,
                "message": message, "failures": [], "changes": {}}  # type: Dict[str, Any]
        if self.token_usage:
            data["usage"] = dict(self.token_usage)
        self._push([EngineEvent(DONE, data)])

    # ── 进程 ──────────────────────────────────────────────────────────────
    async def _spawn(self) -> None:
        self._startup_complete = False
        if not self.argv:
            raise EngineUnavailable("codex_not_found", "找不到 codex 可执行文件（可用 NOVAI_CODEX_BIN 指定）")
        try:
            # 每次启动前确保隔离配置就绪：config.toml 是静态的（模型由 thread/start 覆盖），
            # 令牌/运行 id 只走进程 env，不写盘；AGENTS.md 只写空（提示词只走 baseInstructions）。
            engine_config.ensure_home(self.spec.data_root, self.spec.base_url,
                                      self.spec.mcp_python, self.spec.mcp_main,
                                      model=self.spec.model, token=self.spec.token,
                                      model_context_window=int(self.spec.model_context_window or 0),
                                      model_auto_compact_token_limit=int(self.spec.model_auto_compact_token_limit or 0))
            # ensure_home 会把旧 codex_home 改名成 agent_home：__init__ / start_thread 里缓存的
            # 路径可能还是旧的，不刷新的话 os.makedirs 会把旧目录建回来，子进程也指回旧目录。
            self.codex_home = engine_config.codex_home(self.spec.data_root)
            self.codex_os_home = engine_config.codex_os_home(self.spec.data_root)
        except OSError as exc:
            self._log("准备 CODEX_HOME 失败（%s）：%s" % (self.codex_home, exc))
            raise EngineUnavailable("codex_home_failed",
                                    "准备 Shotpad agent 数据目录失败（%s）：%s"
                                    % (self.codex_home, exc))
        os.makedirs(self.codex_home, exist_ok=True)
        try:
            self._write_mcp_env()
        except OSError as exc:
            raise EngineUnavailable("codex_home_failed", "写 MCP env 文件失败：%s" % exc)
        managed = engine_process.ManagedProcess(self.argv, self._proc_env(), cwd=self.spec.cwd,
                                                log=self._log)
        try:
            pid = await managed.start()
        except FileNotFoundError as exc:
            raise EngineUnavailable("codex_not_found", "启动 codex app-server 失败：%s" % exc)
        except Exception as exc:
            raise EngineUnavailable("codex_spawn_failed", "启动 codex app-server 失败：%s" % exc)
        self._proc = managed
        self.pids.append(pid)
        self.start_count += 1
        self._reader_task = asyncio.ensure_future(self._read_loop(managed))
        self._stderr_task = asyncio.ensure_future(self._stderr_loop(managed))
        self._watch_task = asyncio.ensure_future(self._watch_exit(managed))
        self.last_activity = _now()

    async def _watch_exit(self, managed: engine_process.ManagedProcess) -> None:
        try:
            code = await managed.wait()
        except Exception:
            code = -1
        if managed is not self._proc or self._closing:
            return
        self._log("[engine] codex app-server 退出，code=%s，stderr 末尾：%s"
                  % (code, " | ".join(self._stderr_tail[-3:])))
        if self._closed:
            return
        if not self._startup_complete:
            # 握手还没完成就退出：不是「运行中崩溃」，不要把启动失败拖成 20 秒超时 + 反复重启
            for future in list(self._pending.values()):
                if not future.done():
                    future.set_exception(EngineUnavailable(
                        "codex_spawn_failed",
                        "codex app-server 启动后立即退出（code=%s）：%s"
                        % (code, " | ".join(self._stderr_tail[-3:]) or "无 stderr")))
            return
        if self.restarts >= self._max_restarts:
            self._push([EngineEvent(ERROR, {
                "message": "Shotpad 进程反复退出（已重启 %d 次），本次运行结束。stderr：%s"
                           % (self.restarts, " | ".join(self._stderr_tail[-3:])),
                "code": "codex_crashed"}),
                EngineEvent(DONE, {"run_id": self.spec.run_id, "status": "failed",
                                   "steps_executed": self._state.steps_executed, "rounds": 1,
                                   "message": "Shotpad 进程反复退出，本次运行没有完成。",
                                   "failures": ["codex_crashed"], "changes": {}})])
            return
        self.restarts += 1
        self._restart_task = asyncio.ensure_future(self._restart_after_crash())

    async def _stderr_loop(self, managed: engine_process.ManagedProcess) -> None:
        try:
            async for line in managed.stderr_lines():
                text = line.strip()
                if not text:
                    continue
                self._stderr_tail.append(text)
                del self._stderr_tail[:-40]
                self._log("[codex] " + text)
        except Exception:
            pass

    async def _read_loop(self, managed: engine_process.ManagedProcess) -> None:
        try:
            async for line in managed.stdout_lines():
                text = line.strip()
                if not text:
                    continue
                try:
                    msg = json.loads(text)
                except ValueError:
                    self._log("[engine] 忽略非 JSON 行：%s" % text[:200])
                    continue
                if not isinstance(msg, dict):
                    continue
                try:
                    await self._dispatch(msg)
                except Exception as exc:
                    self._log("[engine] 处理消息失败：%r" % exc)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            self._log("[engine] 读 stdout 失败：%r" % exc)

    async def _write(self, message: Dict[str, Any]) -> None:
        proc = self._proc
        if proc is None or proc.proc is None or proc.proc.stdin is None:
            raise EngineUnavailable("codex_spawn_failed", "codex app-server 没有运行")
        if proc.proc.stdin.is_closing():
            raise EngineUnavailable("codex_spawn_failed", "codex app-server 的 stdin 已关闭")
        data = (json.dumps(message, ensure_ascii=False) + "\n").encode("utf-8")
        proc.proc.stdin.write(data)
        try:
            await proc.proc.stdin.drain()
        except (BrokenPipeError, ConnectionResetError) as exc:
            raise EngineUnavailable("codex_spawn_failed", "写入 codex app-server 失败：%s" % exc)

    async def _request(self, method: str, params: Optional[Dict[str, Any]] = None,
                       timeout: float = REQUEST_TIMEOUT) -> Dict[str, Any]:
        request_id = self._next_id
        self._next_id += 1
        future = asyncio.get_running_loop().create_future()
        self._pending[request_id] = future
        try:
            await self._write({"id": request_id, "method": method, "params": params or {}})
            try:
                response = await asyncio.wait_for(future, timeout=timeout)
            except asyncio.TimeoutError:
                raise EngineUnavailable("codex_handshake_failed" if method == "initialize"
                                        else "codex_request_timeout",
                                        "%s 超时（%.0fs）" % (method, timeout))
        finally:
            self._pending.pop(request_id, None)
        if isinstance(response, dict) and "error" in response:
            raise CodexRpcError(method, response.get("error"))
        return response.get("result") if isinstance(response, dict) else {}

    async def _notify(self, method: str, params: Optional[Dict[str, Any]] = None) -> None:
        await self._write({"method": method, "params": params or {}})

    async def _dispatch(self, msg: Dict[str, Any]) -> None:
        self.last_activity = _now()
        method = str(msg.get("method") or "")
        if method and "id" in msg:
            await self._handle_server_request(msg)
            return
        if "id" in msg and ("result" in msg or "error" in msg):
            request_id = msg.get("id")
            future = self._pending.get(request_id)
            if future is not None and not future.done():
                future.set_result(msg)
            return
        if not method:
            return
        if method == "item/started":
            params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
            item = params.get("item") if isinstance(params.get("item"), dict) else {}
            if str(item.get("type") or "") in _TOOL_ITEM_TYPES:
                self.tool_calls += 1
                self._check_limits()
        if method == "thread/tokenUsage/updated":
            # 上游每次模型调用后报一次：inputTokens / cachedInputTokens / outputTokens /
            # reasoningOutputTokens / totalTokens。它不产任务事件，只留底给 done 与 status()。
            params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
            usage = _usage_snake(params.get("tokenUsage"))
            if usage:
                self.token_usage = usage
        if method == "turn/completed":
            # 真机 0.139 有时只在 turn/completed 里带一份用量（turn.usage），一并并进来
            params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
            turn = params.get("turn") if isinstance(params.get("turn"), dict) else {}
            usage = _usage_snake(turn.get("usage") or params.get("usage"))
            if usage:
                self.token_usage.update(usage)
        if method == "warning":
            params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
            message = str(params.get("message") or "").strip()
            self._log("[engine] 上游警告：%s" % message)
            visible = engine_events.warning_text(message)
            if visible:
                self._push([EngineEvent(THOUGHT, {"text": visible, "kind": "warning"})])
            return
        if method == "deprecationNotice":
            params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
            detail = str(params.get("summary") or params.get("details")
                         or params.get("message") or "").strip()
            self._log("[engine] 上游弃用提示：%s" % detail)
            return
        if method == "error":
            params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
            error = params.get("error") if isinstance(params.get("error"), dict) else {}
            detail = " ".join(str(error.get(key) or "") for key in
                              ("message", "additionalDetails")).strip()
            if self._handle_limit_signal(detail, "error"):
                return
        if method == "turn/completed":
            params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
            turn = params.get("turn") if isinstance(params.get("turn"), dict) else {}
            status = str(turn.get("status") or "").lower()
            turn_id = str(turn.get("id") or "")
            if turn_id and turn_id in self._ignored_turn_ids:
                # 超时兜底已经强制续跑，旧 turn 迟到的 done 直接丢，不能改新 turn 的状态。
                self._ignored_turn_ids.discard(turn_id)
                return
            # 关键顺序：先把「turn 已结束」落下来，后面任何限额分支 return 都不能跳过。
            # 之前 402/400 分支先 return，turn_active 一直为真；approval 随后只设
            # _limit_resume_pending，而这条 turn/completed 已经处理完，永远不会再来 → 死锁。
            self.turn_active = False
            self._turn_completed.set()
            if turn_id:
                self.turn_id = turn_id
            if self._limit_resume_pending and self._pending_limit is None:
                # 用户已同意继续，旧 turn 不论 completed/failed/interrupted 都吞掉 done 并续跑。
                self._cancel_limit_resume_timeout()
                self._limit_resume_pending = False
                if not self._closing:
                    await self.send("用户同意继续。请继续完成当前任务。")
                return
            # 已经按「不能换模型」收尾：这条 turn/completed 的 done 是重复的，不能再发一条
            if self._model_not_allowed_reported:
                return
            turn_signal = self._handle_limit_signal(self._turn_error_detail(params), "turn")
            if turn_signal in ("model", "model_not_allowed"):
                return
        translated = engine_events.translate_notification(msg, self._state)
        if translated:
            if method == "turn/completed" and self._spend_cap_reported:
                for item in translated:
                    if item.name == DONE:
                        item.data["message"] = "评测花费达到上限，本次评测用例已结束。"
            for item in translated:
                if item.name == DONE and self.token_usage:
                    item.data["usage"] = dict(self.token_usage)
                if item.name == APPROVAL_REQUEST and item.data.get("_budget"):
                    key = str(item.data.get("id") or "")
                    summary = item.data.get("summary") or ""
                    self._pending_budget[key] = {"summary": summary}
                    # 卡片要显示「放宽多少 / 放宽后上限」；amount 与同意时不带 amount 的回退值一致
                    from server.agent_engine import budget as budget_mod
                    _amount = _budget_extra(str(summary))
                    item.data["amount"] = _amount
                    item.data["limit"] = budget_mod.limit_for(self.spec.run_id) + _amount
                    self._schedule_approval_timeout(key)
            self._push(translated)
        if method == "turn/started":
            params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
            turn = params.get("turn") if isinstance(params.get("turn"), dict) else {}
            if turn.get("id"):
                self.turn_id = str(turn["id"])
            self.turn_active = True
            self._turn_completed.clear()
        if method == "turn/completed":
            self.turn_active = False
            self._turn_completed.set()
            params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
            turn = params.get("turn") if isinstance(params.get("turn"), dict) else {}
            if turn.get("id"):
                self.turn_id = str(turn["id"])

    async def _handle_server_request(self, msg: Dict[str, Any]) -> None:
        method = str(msg.get("method") or "")
        request_id = msg.get("id")
        params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
        if method in engine_events.APPROVAL_METHODS:
            key = str(request_id)
            self._server_requests[key] = {"id": request_id, "method": method, "params": params}
            event = engine_events.approval_event(msg)
            if event is not None:
                self._push([event])
                self._schedule_approval_timeout(key)
            return
        if method == "item/tool/requestUserInput":
            await self._write({"id": request_id, "result": {"answers": {}}})
            return
        if method == "mcpServer/elicitation/request":
            await self._write({"id": request_id, "result": {"action": "decline"}})
            return
        self._push([EngineEvent(THOUGHT, {
            "text": "Shotpad 请求了暂不支持的处理（%s），已拒绝。" % method, "kind": "warning"})])
        await self._write({"id": request_id, "error": {"code": -32601, "message": "method not supported"}})

    def _schedule_approval_timeout(self, key: str) -> None:
        if self._approval_timeout <= 0:
            return

        async def _timeout() -> None:
            try:
                await asyncio.sleep(self._approval_timeout)
                if (key in self._server_requests or key in self._pending_budget
                        or (self._pending_limit and str(self._pending_limit.get("id")) == key)) \
                        and not self._closing:
                    self._push([EngineEvent(THOUGHT, {
                        "text": "确认等了太久没有回应，已自动拒绝。", "kind": "warning"})])
                    await self.respond_approval(key, False)

            except asyncio.CancelledError:
                return

        self._approval_tasks[key] = asyncio.ensure_future(_timeout())

    # ── 握手 / 线程 / 轮次 ────────────────────────────────────────────────
    async def _handshake(self) -> None:
        await self._request("initialize", {
            "clientInfo": {"name": CLIENT_NAME, "version": CLIENT_VERSION},
            "capabilities": {},
        }, timeout=HANDSHAKE_TIMEOUT)
        await self._notify("initialized")

    def _thread_params(self) -> Dict[str, Any]:
        # Codex 默认的 baseInstructions 是「编码代理」口吻，模型会去翻仓库、只描述不动手；
        # Shotpad 的场景是画布助手，用 prompt.render_agents_md 的正文覆盖 base instructions
        # （这是提示词唯一的入口；CODEX_HOME/AGENTS.md 保持空文件，不再重复注入）。
        # D6：弱模型多加载一层补丁（别偷懒 / 别只交计划），强模型只有基础规则
        from server.agent_engine import multi_agent as _multi_agent
        enabled_now = _multi_agent.enabled()
        instructions = engine_prompt.render_agents_md(
            strong=self.spec.model_tier == "strong",
            multi_agent=enabled_now, role=str(self.spec.role or ""),
            single=bool(enabled_now and not str(self.spec.role or "")))
        developer = ("你现在在 Shotpad 画布助手里工作。用户在画布上让你做的事，"
                     "必须直接调用 shotpad_* 工具完成，不要用 shell 翻项目、"
                     "不要只描述打算怎么做。\n"
                     "本次运行的第一条用户消息开头有一段「授权文件夹清单」"
                     "（系统注入，不是用户说的话），里面是授权文件夹的目录、"
                     "文件总数和每个文件的相对路径 + 类型；用户提到的图片 / 文件"
                     "先按清单找，不要先反问路径。"
                     "\n" + engine_prompt.autonomy_notice(self.spec.autonomy))
        developer = developer + "\n" + TOOL_CONTRACT_TEXT
        # 所有模型统一关 skills（不按模型名特判）；dict 每次新建，避免被复用改写。
        overrides = {"skills": {"include_instructions": False}}
        # D2：原始档位按运行带给 /v1/responses——Codex 只发自己的枚举（minimal/low/medium/high/
        # xhigh），中间档与 max 在转换层回推不出来。覆盖按 key 合并进 model_providers 的
        # http_headers，这里只放档位头；鉴权由 config.toml 的 env_key 提供，Authorization
        # 绝不再进 thread 参数（否则会被 Codex 的会话日志带出去）。
        # 头值只留能安全进 HTTP 头的字符（换行 / 空白会让整个上游请求失败）。
        think_level = re.sub(r"[^A-Za-z0-9._-]", "", str(self.spec.think_level or ""))
        if think_level:
            overrides["model_providers"] = {
                "novai": {"http_headers": {"X-Novai-Think-Level": think_level}}}
        # A2：窗口 / 自动压缩阈值也在 thread 参数里再覆盖一次——config.toml 是共享的（多个运行
        # 同时跑时会被彼此改写），按 thread 覆盖才是每个运行自己的值。键名与 config.toml 一致。
        window = int(self.spec.model_context_window or 0)
        if window > 0:
            overrides["model_context_window"] = window
        compact_at = int(self.spec.model_auto_compact_token_limit or 0)
        if compact_at <= 0 and window > 0:
            compact_at = engine_context.auto_compact_tokens(window)
        if compact_at > 0:
            overrides["model_auto_compact_token_limit"] = compact_at
        params = {
            "cwd": self.spec.cwd,
            "model": self.spec.model,
            "modelProvider": "novai",
            "approvalPolicy": self.spec.approval_policy,
            "sandbox": self.spec.sandbox,
            "baseInstructions": instructions,
            "developerInstructions": developer,
            "config": overrides,
        }
        return params

    def _autonomy_block(self) -> str:
        return ("###### 系统注入 · 本次运行自治档（不是用户消息，由 Shotpad 在本次运行开始时写入）\n"
                + engine_prompt.autonomy_notice(self.spec.autonomy) + "\n"
                "###### 系统注入结束")

    def _canvas_block(self) -> str:
        """当前画布 id：和授权文件夹清单 / 自治档同一位置（首条 user input 开头），不进系统前缀。"""
        canvas_id = str(self.spec.canvas_id or "").strip()
        if not canvas_id:
            return ""
        return ("###### 系统注入 · 当前画布 id（不是用户消息，由 Shotpad 在本次运行开始时写入）\n"
                "当前画布 id：%s\n"
                "shotpad_* 工具不传 canvas_id 时默认就是这张画布。\n"
                "###### 系统注入结束" % canvas_id)

    def _build_manifest_block(self) -> str:
        try:
            return engine_folders.build_prompt_block(self.spec.folders_or_cwd())
        except Exception as exc:  # 扫描失败不能拖垮运行：不带清单也要能跑
            self._log("[engine] 授权文件夹清单生成失败（本次运行不带清单）：%r" % (exc,))
            return ""

    async def _thread_start(self) -> str:
        result = await self._request("thread/start", self._thread_params(), timeout=HANDSHAKE_TIMEOUT)
        thread = result.get("thread") if isinstance(result, dict) else {}
        thread_id = str((thread or {}).get("id") or "").strip()
        if not thread_id:
            raise EngineUnavailable("codex_handshake_failed", "thread/start 没有返回 thread id")
        self.thread_id = thread_id
        return thread_id

    async def _thread_resume(self, thread_id: str) -> str:
        params = self._thread_params()
        params["threadId"] = thread_id
        result = await self._request("thread/resume", params, timeout=HANDSHAKE_TIMEOUT)
        thread = result.get("thread") if isinstance(result, dict) else {}
        resolved = str((thread or {}).get("id") or thread_id).strip()
        self.thread_id = resolved
        return resolved

    def _rebuild_block(self) -> str:
        """A4：thread/resume 失败时，用 Shotpad 自己存的线程记录重建上下文（新线程的第一轮带上）。

        会话摘要 + 摘要之后按预算选的最近消息（超出预算的条数如实说明，可用 recall 工具检索）；
        画布记忆由 _memory_prefix 单独加在后面。"""
        summary = str(self.spec.thread_summary or "").strip()
        picked = engine_context.select_history(list(self.spec.history or []),
                                               engine_context.Budget(self.spec.model_context_window or 0).cap("history"),
                                               summary, int(self.spec.summary_upto or 0))
        recent = list(picked.get("recent") or [])
        if not summary and not recent:
            return ""
        lines = ["###### 系统注入 · 原会话无法恢复，已按 Shotpad 记录重建上下文（不是用户消息）"]
        if summary:
            lines.append("【这段对话之前的摘要】\n" + summary)
        if recent:
            lines.append("【最近对话（从旧到新）】")
            for item in recent:
                lines.append(("用户：" if item.get("role") == "user" else "助手：") + str(item.get("text") or ""))
        dropped = int(picked.get("dropped") or 0)
        if dropped > 0:
            lines.append("（还有 %d 条更早的对话没放进来；要翻旧事用 shotpad_recall_memory 检索）" % dropped)
        lines.append("###### 系统注入结束")
        return "\n".join(lines)

    def _memory_prefix(self) -> str:
        """A3：画布记忆段的包装（内容由 main 侧按档案 + 全局偏好 + 相关旧会话算好）。"""
        text = str(self.spec.memory_block or "").strip()
        if not text:
            return ""
        return ("###### 系统注入 · 新会话背景（画布记忆 / 技能索引，不是用户消息；"
                "之后一切以当前画布和用户这次的话为准）\n" + text + "\n###### 系统注入结束")

    async def start_thread(self, spec: ThreadSpec) -> str:
        self.spec = spec or self.spec
        self._state = engine_events.TranslationState(run_id=self.spec.run_id)
        self.codex_home = engine_config.codex_home(self.spec.data_root)
        self.codex_os_home = engine_config.codex_os_home(self.spec.data_root)
        self.tool_calls = 0
        self.model_calls = 0
        self._calls_cap = self._max_tool_calls
        self._model_calls_floor = 0
        self._run_started_at = _now()
        self._deadline = self._run_started_at + self._max_run_seconds
        self._pending_limit = None
        self._model_not_allowed_reported = False
        self._cancel_limit_resume_timeout()
        self._limit_resume_pending = False
        self._ignored_turn_ids = set()
        self._manifest_block = self._build_manifest_block()
        self._manifest_injected = False
        self._autonomy_injected = False
        # A3/A4：续上旧线程就不用注入画布记忆；开新线程 / resume 失败重建时才注入第一轮。
        self._new_thread = not bool(self.thread_id)
        self._memory_injected = bool(self.thread_id)
        self._rebuild_pending = False
        await self._spawn()
        try:
            await self._handshake()
        except Exception as exc:
            await self._shutdown_process()
            raise EngineUnavailable("codex_handshake_failed",
                                    "Shotpad 引擎握手失败：%s" % (exc,))
        try:
            thread_id = ""
            if self.thread_id:
                try:
                    thread_id = await self._thread_resume(self.thread_id)
                    self._new_thread = False
                    self._memory_injected = True
                except Exception as exc:
                    # A4：resume 失败不静默开新线程——用 Shotpad 自己存的会话记录重建上下文，
                    # 作为新线程的第一轮注入（manager 之后会把新的 codex thread id 写回 store）。
                    self._log("[engine] thread/resume 失败，按 Shotpad 记录重建：%r" % (exc,))
                    self._new_thread = True
                    self._memory_injected = False
                    self._rebuild_pending = True
                    self._push([EngineEvent(THOUGHT, {
                        "text": "原会话无法恢复，已按记录重建（%s）。" % exc,
                        "kind": "warning"})])
            if not thread_id:
                thread_id = await self._thread_start()
            self._startup_complete = True
            if self._limit_watch_task is None or self._limit_watch_task.done():
                self._limit_watch_task = asyncio.ensure_future(self._limit_watch_loop())
            return thread_id
        except EngineUnavailable:
            await self._shutdown_process()
            raise
        except Exception as exc:
            await self._shutdown_process()
            raise EngineUnavailable("codex_thread_failed", "创建 Shotpad 会话失败：%s" % (exc,))

    async def resume_thread(self, spec: ThreadSpec, thread_id: str) -> str:
        self.spec = spec or self.spec
        self.thread_id = str(thread_id or "")
        return await self.start_thread(self.spec)

    async def send(self, text: str, thread_id: str = "") -> str:
        if thread_id:
            self.thread_id = str(thread_id)
        if not self.thread_id:
            raise EngineUnavailable("codex_thread_failed", "没有可用的 Shotpad 会话")
        body = str(text or "")
        prefix = []
        if not self._autonomy_injected:
            prefix.append(self._autonomy_block())
            canvas_block = self._canvas_block()
            if canvas_block:
                prefix.append(canvas_block)
        inject_manifest = bool(self._manifest_block) and not self._manifest_injected
        if inject_manifest:
            prefix.append(self._manifest_block)
        # A3/A4：新会话第一轮、或 resume 失败重建的第一轮，在文件夹清单之后带上画布记忆；
        # resume 失败时先用 Shotpad 记录重建「摘要 + 最近对话」，再补画布记忆。
        if not self._memory_injected:
            rebuild = self._rebuild_block() if self._rebuild_pending else ""
            if rebuild:
                prefix.append(rebuild)
            memory_text = self._memory_prefix()
            if memory_text:
                prefix.append(memory_text)
                # 验收口：日志里能确认这一轮确实注入了记忆（只记长度，不记内容）
                self._log("[engine] 首轮注入记忆段 %d 字（new_thread=%s rebuild=%s）"
                          % (len(memory_text), self._new_thread, bool(rebuild)))
            if rebuild or memory_text or self._new_thread:
                self._memory_injected = True
            self._rebuild_pending = False
        # A5：焦点 / 指定技能每轮都拼（Codex 压缩后可能忘；只给 id / 标题 / 尺寸，图让模型用工具读）
        if self.spec.focus_brief:
            prefix.append(str(self.spec.focus_brief))
        if self.spec.skill_brief:
            prefix.append(str(self.spec.skill_brief))
        # 渐进式场景实战手册：仅在用户本轮命中商业精修 / 视频分镜 / 批量表格 / 海报文字时按需注入
        playbook_block = engine_playbooks.build_turn_block(
            body, focus_brief=self.spec.focus_brief, autonomy=self.spec.autonomy)
        if playbook_block:
            prefix.append(playbook_block)
        if prefix:
            # 只拼这次运行的第一条 user input：后面插话 / 续跑不再重复，也不改 Shotpad 线程里存的用户原话。
            body = "\n\n".join(prefix + [body])
        params = {
            "threadId": self.thread_id,
            "input": [{"type": "text", "text": body}],
            "cwd": self.spec.cwd,
            "model": self.spec.model,
            "approvalPolicy": self.spec.approval_policy,
            "sandboxPolicy": sandbox_policy(self.spec),
        }
        if self.spec.effort:
            params["effort"] = self.spec.effort
        result = await self._request("turn/start", params, timeout=REQUEST_TIMEOUT)
        self._autonomy_injected = True
        if inject_manifest:
            self._manifest_injected = True
        turn = result.get("turn") if isinstance(result, dict) else {}
        self.turn_id = str((turn or {}).get("id") or "")
        self.turn_active = True
        self._turn_completed.clear()
        self.last_activity = _now()
        return self.turn_id

    async def steer(self, message: str) -> bool:
        """运行中补充：turn 还在跑时塞进当前 turn（下一步生效），失败返回 False 由调用方回落。"""
        text = str(message or "").strip()
        if not text or not self.turn_active or not self.turn_id or not self.thread_id:
            return False
        try:
            await self._request("turn/steer", {
                "threadId": self.thread_id,
                "expectedTurnId": self.turn_id,
                "input": [{"type": "text", "text": text}],
            }, timeout=TURN_STEER_TIMEOUT)
        except Exception as exc:
            self._log("[engine] turn/steer 失败，回落 interrupt + 新 turn：%r" % (exc,))
            return False
        self.last_activity = _now()
        return True

    async def interrupt(self, thread_id: str = "", message: str = "") -> None:
        if thread_id:
            self.thread_id = str(thread_id)
        had_turn = self.turn_active and bool(self.turn_id)
        if had_turn and message:
            # 旧 turn 的 done 要吞掉一次：随后 send(message) 会开新 turn，新 turn 的 done 才是运行结束
            self._pending_continuation_dones += 1
        if had_turn:
            try:
                await self._request("turn/interrupt",
                                    {"threadId": self.thread_id, "turnId": self.turn_id},
                                    timeout=15.0)
            except Exception as exc:
                self._log("[engine] turn/interrupt 失败：%r" % (exc,))
            try:
                await asyncio.wait_for(self._turn_completed.wait(), timeout=TURN_INTERRUPT_TIMEOUT)
            except asyncio.TimeoutError:
                self.turn_active = False
                self._push_done("stopped", "已停止（Shotpad 没有在 15 秒内确认中断）。")
        elif not message:
            self._push_done("stopped", "已停止。")
        if message and not self._closing:
            await self.send(message)

    async def events(self):
        while True:
            item = await self._queue.get()
            if item is None:
                return
            yield item

    # ── 审批 / 额度 ───────────────────────────────────────────────────────
    def has_pending_budget(self) -> bool:
        return bool(self._pending_budget)

    def pending_budget_ids(self) -> List[str]:
        return list(self._pending_budget.keys())

    def has_pending_continuation(self) -> bool:
        return int(self._pending_continuation_dones) > 0

    def consume_pending_continuation(self) -> bool:
        if int(self._pending_continuation_dones) <= 0:
            return False
        self._pending_continuation_dones -= 1
        return True

    async def respond_approval(self, approval_id: str, allow: bool, scope: str = "",
                               amount: int = 0) -> bool:
        key = str(approval_id or "")
        self.last_activity = _now()
        task = self._approval_tasks.pop(key, None)
        # 超时任务会自己调到这里：不能 cancel 自己，否则后面开新 turn 的 await 直接被取消
        if task is not None and not task.done() and task is not asyncio.current_task():
            task.cancel()
        pending = self._server_requests.pop(key, None)
        if pending is not None:
            result = engine_events.approval_result(pending["method"], bool(allow), pending.get("params"))
            await self._write({"id": pending.get("id", _raw_id(key)), "result": result})
            return True
        limit = self._pending_limit
        if limit is not None and str(limit.get("id") or "") == key:
            self._pending_limit = None
            # 被中断 turn 的 done 在「等待额度/边界确认」期间已经被 manager 按
            # has_pending_* 吞掉了；这里的 continuation 计数不能再吞后续 done。
            self._pending_continuation_dones = 0
            if allow:
                # 放宽值必须跟本实例实际生效的边界一致（环境变量 / 测试改过的配置值），
                # 不能写死模块默认：否则 NOVAI_AGENT_MAX_TOOL_CALLS=3 的运行一同意就跳到 60。
                self._calls_cap = self.tool_calls + self._max_tool_calls
                self._deadline = _now() + self._max_run_seconds
                self._push([EngineEvent(THOUGHT, {
                    "text": "已同意继续：工具调用上限放宽到 %d 次，运行时长再放宽 %d 分钟。"
                            % (self._calls_cap, int(self._max_run_seconds // 60)),
                    "kind": "thought"})])
                if self.turn_active:
                    # 旧 turn 还在收尾（400 收尾 / interrupt）：先记下，等它的 done 到了再续跑；
                    # app-server 丢 done 时由 4 秒超时兜底强制续跑。
                    self._limit_resume_pending = True
                    self._schedule_limit_resume_timeout()
                elif not self._closing:
                    await self.send("用户同意继续。请继续完成当前任务。")
            else:
                # 和 _push_done 同一份 dict：这条收尾也要带 token_usage，否则 done 里连 usage 键都没有
                self._push_done("stopped", "已达到本次运行边界，用户选择停止。")
            return True
        budget = self._pending_budget.pop(key, None)
        if budget is not None:
            if allow:
                from server.agent_engine import budget as budget_mod
                requested = int(amount or 0)
                extra = requested if requested > 0 else _budget_extra(str(budget.get("summary") or ""))
                budget_mod.grant_extra(self.spec.run_id, extra)
                self._push([EngineEvent(THOUGHT, {
                    "text": "已同意放宽本次运行额度（+%d 积分），继续。" % extra, "kind": "thought"})])
                if not self.turn_active:
                    await self.send("用户同意了增加生成额度。请继续完成刚才被额度拦下的生成。")
            else:
                await self.interrupt(message="用户拒绝了增加生成额度：不要再调用花钱的生成工具，"
                                             "改用不花钱的做法，或停下来说明还需要什么。")
            return True
        return False

    async def _shutdown_process(self) -> None:
        proc = self._proc
        self._proc = None
        for task in (self._watch_task, self._reader_task, self._stderr_task):
            if task is not None and not task.done():
                task.cancel()
        if proc is not None:
            try:
                await proc.terminate(self._grace)
            except Exception as exc:
                self._log("[engine] 关闭进程失败：%r" % (exc,))

    async def close(self) -> None:
        if self._closed:
            return
        self._closing = True
        self._closed = True
        if self._restart_task is not None and not self._restart_task.done():
            self._restart_task.cancel()
        for task in list(self._approval_tasks.values()):
            if not task.done():
                task.cancel()
        self._approval_tasks.clear()
        self._cancel_limit_resume_timeout()
        if self._limit_watch_task is not None and not self._limit_watch_task.done():
            self._limit_watch_task.cancel()
        for future in list(self._pending.values()):
            if not future.done():
                future.set_exception(EngineUnavailable("codex_closed", "Shotpad 会话已关闭"))
        self._pending.clear()
        await self._shutdown_process()
        self._cleanup_mcp_env()
        self._queue.put_nowait(None)

    # ── 崩溃恢复 ──────────────────────────────────────────────────────────
    async def _restart_after_crash(self) -> None:
        async with self._restart_lock:
            if self._closing or self._closed:
                return
            self._push([EngineEvent(THOUGHT, {
                "text": "Shotpad 进程异常退出，正在自动重启…", "kind": "warning"})])
            try:
                await asyncio.sleep(RESTART_DELAY)
                await self._shutdown_process()
                await self._spawn()
                await self._handshake()
                resumed = False
                if self.thread_id:
                    try:
                        await self._thread_resume(self.thread_id)
                        resumed = True
                    except Exception as exc:
                        self._log("[engine] 崩溃重启后 thread/resume 失败：%r" % (exc,))
                if not resumed:
                    await self._thread_start()
                    # 换了新 thread，模型上下文是空的：下一轮要重新带上授权文件夹清单与自治档，
                    # 并按 Shotpad 记录重建上下文（A4）。
                    self._manifest_injected = False
                    self._autonomy_injected = False
                    self._new_thread = True
                    self._memory_injected = False
                    self._rebuild_pending = True
                self._startup_complete = True
                self._push([EngineEvent(WORKER, {
                    "id": "codex-engine", "title": "Shotpad 引擎", "status": "running",
                    "line": "进程已重启，会话已恢复"})])
            except Exception as exc:
                self._push([EngineEvent(ERROR, {
                    "message": "Shotpad 进程重启失败：%s" % exc, "code": "codex_restart_failed"}),
                    EngineEvent(DONE, {"run_id": self.spec.run_id, "status": "failed",
                                       "steps_executed": self._state.steps_executed, "rounds": 1,
                                       "message": "Shotpad 进程重启失败，本次运行没有完成。",
                                       "failures": ["codex_restart_failed"], "changes": {}})])
                return
            if self.turn_active:
                self.turn_active = False
                self._push([EngineEvent(ERROR, {
                    "message": "Shotpad 进程异常退出，当前这一轮已中断；会话已恢复，"
                               "可以重新发一条消息继续。", "code": "engine_restarted"}),
                    EngineEvent(DONE, {"run_id": self.spec.run_id, "status": "failed",
                                       "steps_executed": self._state.steps_executed, "rounds": 1,
                                       "message": "Shotpad 进程异常退出，已自动重启并恢复会话；这一轮没有完成。",
                                       "failures": ["engine_restarted"], "changes": {}})])

    # ── 状态 ──────────────────────────────────────────────────────────────
    @property
    def steps_executed(self) -> int:
        return int(self._state.steps_executed)

    def status(self) -> Dict[str, Any]:
        return {
            "engine": self.name,
            "pid": self._proc.pid if self._proc is not None else 0,
            "thread_id": self.thread_id,
            "turn_id": self.turn_id,
            "turn_active": self.turn_active,
            "restarts": self.restarts,
            "start_count": self.start_count,
            "codex_home": self.codex_home,
            "approval_policy": self.spec.approval_policy,
            "sandbox": self.spec.sandbox,
            "model": self.spec.model,
            "cwd": self.spec.cwd,
            "token_usage": dict(self.token_usage),
            "tool_calls": self.tool_calls,
            "tool_calls_limit": self._calls_cap,
            "elapsed_seconds": round(self.elapsed_seconds(), 1),
            "max_run_seconds": self._max_run_seconds,
            "pending_limit": str((self._pending_limit or {}).get("id") or ""),
            "idle_seconds": round(_now() - self.last_activity, 1),
        }


def _raw_id(key: str) -> Any:
    """审批 id 原样回给 Codex：JSON-RPC id 可能是数字或字符串。"""
    text = str(key)
    return int(text) if text.isdigit() else text
