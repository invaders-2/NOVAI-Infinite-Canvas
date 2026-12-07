#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""_canvas_llm_stream_impl：data: [DONE] 之后的尾包不能被丢掉。

以前读到 [DONE] 直接 break，紧跟其后的 usage / 尾段 delta 全部丢失，网关只能按兜底估价结算。
现在标记 saw_done 后继续排空（有行数上限），本文件离线 mock 上游验证：
  1) [DONE] 后隔一帧补 delta：尾段必须出现在 done 文本里，流正常结束；
  2) [DONE] 与尾包在同一帧（没有空行分隔）：同样不能丢；
  3) 没有尾包的普通流：行为不变（done 文本 = 已有增量）。

跑法：
    python3 -m pytest tests/test_canvas_llm_done_tail.py -x -q
"""
from __future__ import annotations

import asyncio
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))

_TMP_DATA = tempfile.mkdtemp(prefix="novai-done-tail-test-")
os.environ.setdefault("NOVAI_DATA_DIR", _TMP_DATA)
os.environ.pop("NOVAI_AUTH_ENABLED", None)
os.environ.pop("NOVAI_AUTH_DISABLED", None)

import main  # noqa: E402


class _StreamMockHandler(BaseHTTPRequestHandler):
    """离线假上游：按 server.sse_frames 原样回 SSE（记录请求体）。"""

    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            body = {}
        with self.server.log_lock:
            self.server.requests.append(body)
        data = self.server.sse_frames.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        hold_open = bool(getattr(self.server, "hold_open", False))
        if hold_open:
            # 不写 Content-Length：响应体到连接关闭才结束。发完帧后既不补数据也不关连接，
            # 模拟「上游已经发过 [DONE] 但连接挂着」的真实情况（服务端排空必须有时间上限）。
            self.send_header("Connection", "close")
        else:
            self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
        self.wfile.flush()
        if hold_open:
            time.sleep(6)


def apimart_provider(**overrides) -> dict:
    provider = {
        "id": "apimart",
        "name": "APIMART",
        "base_url": "https://api.apimart.ai",
        "protocol": "apimart",
        "image_request_mode": "openai",
        "enabled": True,
        "primary": True,
        "image_model": "",
        "image_models": [],
        "chat_models": ["gpt-5.5", "gpt-4o-mini"],
        "video_models": [],
        "audio_models": [],
        "model_names": {},
        "model_protocols": {},
        "ms_loras": [],
        "ms_defaults_version": 0,
        "rh_apps": [],
        "rh_workflows": [],
        "volcengine_project_name": "",
        "volcengine_region": "",
        "lovart_auto_confirm": False,
        "lovart_project_id": "",
        "lovart_unlimited": False,
        "max_concurrency": 0,
        "use_proxy": "auto",
        "protocol_version": 0,
    }
    provider.update(overrides)
    return provider


class DoneTailTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _StreamMockHandler)
        cls.server.requests = []
        cls.server.sse_frames = ""
        cls.server.hold_open = False
        cls.server.log_lock = threading.Lock()
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        host, port = cls.server.server_address[:2]
        cls.base_url = f"http://{host}:{port}"

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=5)

    def setUp(self) -> None:
        self.server.hold_open = False
        self.tmpdir = tempfile.mkdtemp(prefix="novai-done-tail-")
        self._orig_providers_file = main.API_PROVIDERS_FILE
        main.API_PROVIDERS_FILE = os.path.join(self.tmpdir, "api_providers.json")
        env_patch = patch.dict(os.environ, {"API_PROVIDER_APIMART_KEY": "sk-unit-test"})
        env_patch.start()
        self.addCleanup(env_patch.stop)
        self.addCleanup(self._restore)
        with self.server.log_lock:
            self.server.requests.clear()
        main.save_api_providers([apimart_provider(base_url=self.base_url)])

    def _restore(self) -> None:
        main.API_PROVIDERS_FILE = self._orig_providers_file
        shutil.rmtree(self.tmpdir, ignore_errors=True)

    def _run_stream(self, charge=None) -> list:
        async def run():
            response = await main._canvas_llm_stream_impl(
                main.CanvasLLMRequest(message="hi", provider="apimart", model="gpt-4o-mini"),
                charge=charge)
            chunks = []
            async for chunk in response.body_iterator:
                chunks.append(chunk.decode("utf-8") if isinstance(chunk, bytes) else str(chunk))
            return "".join(chunks)

        raw = asyncio.run(run())
        events = []
        for line in raw.splitlines():
            text = line.strip()
            if not text.startswith("data:"):
                continue
            try:
                events.append(json.loads(text[5:].strip()))
            except json.JSONDecodeError:
                continue
        return events

    @staticmethod
    def _delta_text(events: list) -> str:
        return "".join(str(e.get("delta") or "") for e in events if e.get("type") == "delta")

    @staticmethod
    def _done_text(events: list) -> str:
        done = [e for e in events if e.get("type") == "done"]
        return str(done[-1].get("text") or "") if done else ""

    def test_tail_event_after_done_is_kept(self) -> None:
        """[DONE] 之后（隔一帧）补的 delta 必须收进 done 文本，不能被 break 丢掉。"""
        self.server.sse_frames = (
            'data: {"choices":[{"delta":{"content":"前半"}}]}\n\n'
            'data: [DONE]\n\n'
            'data: {"choices":[{"delta":{"content":"尾包"}}],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\n'
        )
        events = self._run_stream()
        types = [e.get("type") for e in events]
        self.assertIn("done", types, "流必须正常收尾（不能提前中断）")
        self.assertEqual(self._delta_text(events), "前半尾包", "尾包 delta 不能丢")
        self.assertEqual(self._done_text(events), "前半尾包", "done 文本要包含尾包")

    def test_tail_event_in_same_frame_as_done_is_kept(self) -> None:
        """[DONE] 与尾包写在同一帧（没有空行分隔）也不能丢。"""
        self.server.sse_frames = (
            'data: {"choices":[{"delta":{"content":"前半"}}]}\n\n'
            'data: [DONE]\ndata: {"choices":[{"delta":{"content":"尾包"}}]}\n\n'
        )
        events = self._run_stream()
        self.assertEqual(self._done_text(events), "前半尾包", "同帧尾包不能丢")

    def test_upstream_holds_connection_open_after_done(self) -> None:
        """[DONE] 后上游既不补数据也不关连接：排空必须有时间上限，3 秒内正常收尾并结算。

        旧实现（排空没有超时）会一直等下一行，只能等读超时才收尾，期间 SSE 不结束也不结算。
        """
        self.server.hold_open = True
        self.server.sse_frames = (
            'data: {"choices":[{"delta":{"content":"前半"}}]}\n\n'
            'data: [DONE]\n\n'
            'data: {"choices":[{"delta":{"content":"尾包"}}],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\n'
        )
        calls = {"settle": 0, "refund": 0}

        def settle(*_args, **_kwargs):
            calls["settle"] += 1
            return {}

        def refund(*_args, **_kwargs):
            calls["refund"] += 1
            return {}

        started = time.monotonic()
        with patch.object(main, "credits_charge_settle", side_effect=settle), \
                patch.object(main, "credits_charge_refund", side_effect=refund):
            events = self._run_stream(charge=object())
        elapsed = time.monotonic() - started
        self.assertLess(elapsed, 3.0, "上游挂住连接时必须在 3 秒内收尾（被读超时兜底会表现为积分迟迟不刷新）：%.2fs" % elapsed)
        self.assertEqual(self._done_text(events), "前半尾包", "已经到达的尾包仍要读全")
        self.assertIn("done", [e.get("type") for e in events], "仍要正常吐出 done 事件")
        self.assertEqual(calls["settle"], 1, "正常收尾要结算（不能卡住不结算）")
        self.assertEqual(calls["refund"], 0, "正常收尾不该走退款")

    def test_plain_stream_without_tail_is_unchanged(self) -> None:
        """没有尾包的普通流：done 文本仍然正确，行为不变。"""
        self.server.sse_frames = (
            'data: {"choices":[{"delta":{"content":"只有正文"}}]}\n\n'
            'data: [DONE]\n\n'
        )
        events = self._run_stream()
        self.assertEqual(self._done_text(events), "只有正文")
        self.assertNotIn("error", [e.get("type") for e in events], "正常流不该报错")

    def test_reasoning_delta_still_forwarded(self) -> None:
        """reasoning / delta / done 语义保持不变。"""
        self.server.sse_frames = (
            'data: {"choices":[{"delta":{"reasoning_content":"想一下"}}]}\n\n'
            'data: {"choices":[{"delta":{"content":"正文"}}]}\n\n'
            'data: [DONE]\n\n'
        )
        events = self._run_stream()
        self.assertIn("reasoning", [e.get("type") for e in events], "reasoning 事件照旧下发")
        self.assertEqual(self._done_text(events), "正文")


if __name__ == "__main__":
    unittest.main()
