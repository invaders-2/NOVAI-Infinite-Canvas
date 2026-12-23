# -*- coding: utf-8 -*-
"""AgentEngine：Codex app-server 与内置循环共用的一套接口。

为什么要有这层：
- /api/agent/run 默认走内置循环；显式 NOVAI_AGENT_ENGINE=codex 才启用 Codex（常驻
  app-server），找不到程序 / 启动失败 / 握手失败时自动回落到内置循环；
  两条路产生同一批任务事件，前端不需要区分引擎。
- 以后接 opencode / Claude Code 时只加一个实现，不改路由与总线。

事件口径：引擎只允许产出「现有任务总线」认识的名称（THOUGHT / MESSAGE / STEP_START ...），
调用方原样 publish 进 bus。不是随便造事件名的通用协议——这样前端已有的步骤、思考、
确认卡、完成态投影全部照旧。

线程口径：一个引擎实例对应一个 Codex thread / 一次运行（每个运行一个 app-server 进程，
MCP 的 NOVAI_AGENT_RUN_ID 才是进程级隔离的）。所以 start_thread 返回的 thread_id 由本实例持有；
传 thread_id 的方法参数只是给调用方留出「同一实例多 thread」的余量，当前实现只认自己那个。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Dict, List, Optional

ENGINE_CODEX = "codex"
ENGINE_LEGACY = "legacy"
ENV_ENGINE = "NOVAI_AGENT_ENGINE"
ENV_CODEX_CMD = "NOVAI_AGENT_CODEX_CMD"
ENV_CODEX_BIN = "NOVAI_CODEX_BIN"
ENV_FULL_ACCESS = "NOVAI_AGENT_FULL_ACCESS"
ENV_IDLE_SECONDS = "NOVAI_AGENT_IDLE_SECONDS"

# 事件名与 main.py 里 producer / 任务快照口径一致；engine_fallback 是本交付新增的一条。
THOUGHT = "thought"
REASONING_DELTA = "reasoning_delta"
MESSAGE = "message"
MESSAGE_DELTA = "message_delta"
STEP_START = "step_start"
STEP_RESULT = "step_result"
WORKER = "worker"
PLAN = "plan"
APPROVAL_REQUEST = "approval_request"
ENGINE_FALLBACK = "engine_fallback"
DONE = "done"
ERROR = "error"

ENGINE_EVENT_NAMES = frozenset({
    THOUGHT, REASONING_DELTA, MESSAGE, MESSAGE_DELTA, STEP_START, STEP_RESULT,
    WORKER, PLAN, APPROVAL_REQUEST, ENGINE_FALLBACK, DONE, ERROR,
})

# 运行级默认值
DEFAULT_IDLE_SECONDS = 600.0          # 空闲 10 分钟回收
DEFAULT_KILL_GRACE_SECONDS = 3.0      # SIGTERM 后 3 秒 SIGKILL
DEFAULT_RESTART_LIMIT = 3


@dataclass
class EngineEvent:
    """引擎事件：name 必须属于 ENGINE_EVENT_NAMES，data 直接进总线。"""
    name: str
    data: Dict[str, Any] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if self.name not in ENGINE_EVENT_NAMES:
            raise ValueError("未知引擎事件：%s" % self.name)
        if not isinstance(self.data, dict):
            raise ValueError("引擎事件 data 必须是对象：%s" % self.name)


@dataclass
class ThreadSpec:
    """启动一个 thread/运行所需的全部外部事实（由 main 侧收集，引擎不 import main）。"""
    run_id: str = ""
    canvas_id: str = ""
    thread_id: str = ""                 # Shotpad 线程 id（话题）；空 = 画布默认会话
    resume_thread_id: str = ""          # 上次这个会话对应的 Codex thread id（用于 thread/resume）
    instruction: str = ""
    history: List[Dict[str, Any]] = field(default_factory=list)
    cwd: str = ""                       # 授权文件夹（thread 的 cwd / workspace-write 根）
    folders: List[str] = field(default_factory=list)
    model: str = ""                     # 形如 <provider>/<model>，与 /v1/responses 的 model 口径一致
    provider: str = ""
    autonomy: str = "collab"
    approval_policy: str = "on-request"
    sandbox: str = "workspace-write"
    base_url: str = "http://127.0.0.1:3000"
    port: int = 3000
    data_root: str = ""
    token: str = ""                     # Shotpad 本机令牌（MCP 用；只进 0600 env 文件）
    # 运行级模型令牌：只给这次 Codex 的 app-server env（config.toml 的 env_key），
    # 只被 /v1/responses 认；结束 / 取消 / 异常时由 manager 作废。
    model_token: str = ""
    mcp_python: str = ""                # sys.executable
    mcp_main: str = ""                  # main.py 绝对路径
    effort: str = ""
    # D2：Shotpad 原始思考档位：Codex 只认自己的枚举，原值靠 thread 的 http_headers 带给 /v1/responses
    think_level: str = ""
    # A2：当前模型的窗口与自动压缩阈值（由 main 侧按模型目录算好传入；0 = 不覆盖，交给 Codex 元数据）
    model_context_window: int = 0
    model_auto_compact_token_limit: int = 0
    # 自动压缩如需换模型（平台 / 运行显式配置时才有值）：也要进运行令牌的模型白名单，
    # 否则 Codex 压缩那一次 /v1/responses 会被 403 打死。空串 = 压缩也用 spec.model。
    auto_compact_model: str = ""
    # A3：新会话第一轮要注入的「画布记忆」段（智能记忆关掉 / 没有内容时为空串）
    memory_block: str = ""
    # A4：thread/resume 失败时用 Shotpad 自己的记录重建上下文（会话摘要 + 摘要之后按预算选的消息）
    thread_summary: str = ""
    summary_upto: int = 0
    # A5：每轮拼进用户输入前面的「本轮焦点」与「指定技能」段（只有 id / 标题 / 尺寸，不塞 base64 / 技能全文）
    focus_brief: str = ""
    skill_brief: str = ""
    # D6：模型档位（strong / cheap）与按档位给的运行边界；None = 沿用 codex 的 env / 默认值
    model_tier: str = ""
    max_tool_calls: Optional[int] = None
    max_run_seconds: Optional[float] = None
    # B 多 agent P1：这次运行的执行身份（brain / worker / reviewer）与父子 / 任务归属
    role: str = ""
    parent_run_id: str = ""
    task_id: str = ""
    worker_id: str = ""
    node_scope: List[str] = field(default_factory=list)
    log: Optional[Any] = None

    def folders_or_cwd(self) -> List[str]:
        if self.folders:
            return list(self.folders)
        return [self.cwd] if self.cwd else []


class EngineUnavailable(RuntimeError):
    """引擎不可用（程序找不到 / 启动失败 / 握手失败）：调用方据此回落内置引擎。"""

    def __init__(self, reason: str, detail: str = "") -> None:
        super().__init__(detail or reason)
        self.reason = str(reason or "engine_unavailable")
        self.detail = str(detail or "")


class AgentEngine(object):
    """统一接口。实现方负责 start_thread / resume_thread / send / interrupt / events / close。"""

    name = "base"

    async def start_thread(self, spec: ThreadSpec) -> str:
        raise NotImplementedError

    async def resume_thread(self, spec: ThreadSpec, thread_id: str) -> str:
        raise NotImplementedError

    async def send(self, text: str, thread_id: str = "") -> str:
        raise NotImplementedError

    async def interrupt(self, thread_id: str = "", message: str = "") -> None:
        raise NotImplementedError

    def events(self) -> AsyncIterator[EngineEvent]:
        raise NotImplementedError

    async def close(self) -> None:
        raise NotImplementedError

    async def respond_approval(self, approval_id: str, allow: bool, scope: str = "",
                               amount: int = 0) -> bool:
        """回答一个 approval_request；返回是否真的回给了引擎。"""
        raise NotImplementedError

    def status(self) -> Dict[str, Any]:
        return {"engine": self.name}
