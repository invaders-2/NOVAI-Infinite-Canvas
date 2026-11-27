# -*- coding: utf-8 -*-
"""内置引擎适配器：把现有 _agent_run_producer / 总线驱动包成 AgentEngine。

语义差异（交付说明里写清）：
- 内置引擎是一条「服务端决策循环」，请求进来就带着 instruction 一路跑到结束，没有逐条
  工具审批、没有 app-server；它的 send() 只是启动那一次运行，第二次 send 不支持（返回同一个 turn）。
- 事件由 producer 直接 publish 进总线（总线格式与前端投影本来就是为它写的），所以本类的
  events() 只负责等驱动结束；不在中间做二次翻译，避免同一条事件被发两遍。
- interrupt() 取消驱动任务：producer 的 finally 会发 done(aborted) 并落线程，行为与 /cancel 一致。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import asyncio
from typing import Any, AsyncIterator, Callable, Dict, Optional

from server.agent_engine.base import (
    DONE, ENGINE_LEGACY, ERROR, AgentEngine, EngineEvent, ThreadSpec,
)


class LegacyEngine(AgentEngine):
    name = ENGINE_LEGACY

    def __init__(self, drive: Callable[..., Any], req: Dict[str, Any], bus: Any,
                 log: Optional[Callable[[str], None]] = None) -> None:
        self._drive = drive
        self._req = req or {}
        self._bus = bus
        self._log = log
        self._task = None  # type: Optional[asyncio.Task]
        self._thread_id = ""

    def _write_log(self, text: str) -> None:
        if callable(self._log):
            try:
                self._log(text)
            except Exception:
                pass

    async def start_thread(self, spec: ThreadSpec) -> str:
        spec = spec or ThreadSpec()
        self._thread_id = str(spec.thread_id or "") or ("legacy:%s" % (spec.run_id or "run"))
        return self._thread_id

    async def resume_thread(self, spec: ThreadSpec, thread_id: str) -> str:
        self._thread_id = str(thread_id or "")
        return await self.start_thread(spec)

    async def send(self, text: str = "", thread_id: str = "") -> str:
        if self._task is not None and not self._task.done():
            return "legacy:turn:1"
        self._task = asyncio.ensure_future(self._drive(self._req, self._bus))
        return "legacy:turn:1"

    async def interrupt(self, thread_id: str = "", message: str = "") -> None:
        if self._task is not None and not self._task.done():
            self._task.cancel()
        # 内置引擎的「插话」是 producer 的 steer 队列（由 /steer 路由塞进去），不在引擎侧造第二条路
        if message:
            self._write_log("[engine] 内置引擎忽略插话文本（请走 /api/agent/runs/{id}/steer）")

    async def events(self) -> AsyncIterator[EngineEvent]:
        task = self._task
        if task is None:
            return
        try:
            await task
        except asyncio.CancelledError:
            return
        except Exception as exc:
            yield EngineEvent(ERROR, {"message": "内置引擎运行异常：%s" % exc,
                                      "code": "legacy_run_exception"})
            return
        if self._bus is not None and not self._bus.get("done"):
            yield EngineEvent(DONE, {"run_id": str(self._req.get("run_id") or ""),
                                     "status": "ok", "steps_executed": 0, "rounds": 0,
                                     "message": "", "failures": [], "changes": {}})

    async def close(self) -> None:
        task = self._task
        self._task = None
        if task is not None and not task.done():
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):
                pass
