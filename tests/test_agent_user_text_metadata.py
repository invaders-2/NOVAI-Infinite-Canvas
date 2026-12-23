# -*- coding: utf-8 -*-
"""画布助手发给 novai-cloud 的请求体要带 metadata.novai_user_text。

网关按「用户自己写的文字」审内容，取值优先级是请求体 metadata.novai_user_text →
最后一条 role=user 消息 → 兜底文案；客户端把用户原文直接带上，审核口径才准，
也不用把整包上下文（系统提示 / 画布地图 / 工具结果）送给审核。

覆盖：
  1. novai-cloud 请求体里的值等于用户原文（技能胶囊展开前），技能正文只进 system 提示；
  2. 自带 Key（自建 provider）的请求体没有这个字段，一个字节都不多；
  3. 运行中插话那一轮：字段含插话内容（多条按换行拼接），后续轮次不丢；
  4. 字段里没有 system 提示 / 画布地图 / 工具结果的特征串；
  5. metadata 里别的键原样保留。

模型与工具全打桩：进程内起一个离线假上游，只记录 /chat/completions 的请求体。
"""
import asyncio
import contextlib
import io
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import AsyncMock, patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP_DATA = os.environ.get("NOVAI_DATA_DIR") or ""
_CREATED_TMP = not _TMP_DATA
if _CREATED_TMP:
    _TMP_DATA = tempfile.mkdtemp(prefix="novai-agent-user-text-")
    os.environ["NOVAI_DATA_DIR"] = _TMP_DATA

import main  # noqa: E402

CANVAS_ID = "c-user-text"
INSTRUCTION = "把这张图做成白底，包装上的字保留"
SKILL_MARKER = "SKILL-CAPSULE-MARKER"
CANVAS_MARKER = "CANVAS-MAP-MARKER"
TOOL_MARKER = "TOOL-RESULT-MARKER"
SYSTEM_MARKER = "你是 Shotpad 无限画布的智能助手 Agent"
SKILL_BODY = "## 白底处理流程\n" + SKILL_MARKER + " 第一步抠图，第二步补白底，第三步导出。"
DONE_REPLY = json.dumps({"done": True, "message": "完成"}, ensure_ascii=False)


def canvas_snapshot():
    return {"id": CANVAS_ID, "kind": "smart", "title": "测试画布",
            "nodes": [{"id": "p1", "type": "smart-prompt", "alias": CANVAS_MARKER,
                       "title": CANVAS_MARKER, "text": "黄昏海边"}],
            "connections": []}


def chat_config(provider_id, base_url):
    provider_cfg = ({"id": "novai-cloud", "protocol": "apimart", "base_url": base_url}
                    if provider_id == "novai-cloud"
                    else {"id": provider_id, "protocol": "openai", "base_url": base_url})
    return {"provider": provider_id, "base": base_url + "/v1", "headers": {},
            "model": "novai-chat-test", "provider_cfg": provider_cfg}


class _UpstreamHandler(BaseHTTPRequestHandler):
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
        with self.server.lock:
            self.server.bodies.append(body)
            self.server.raws.append(raw.decode("utf-8"))
            text = (self.server.replies.pop(0) if self.server.replies else DONE_REPLY)
        data = json.dumps({"choices": [{"message": {"content": text}}]},
                          ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class UserTextMetadataTests(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _UpstreamHandler)
        cls.server.bodies = []
        cls.server.raws = []
        cls.server.replies = []
        cls.server.lock = threading.Lock()
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        host, port = cls.server.server_address[:2]
        cls.base_url = "http://%s:%s" % (host, port)

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=5)

    def setUp(self):
        env = patch.dict(os.environ, {"NOVAI_AGENT_V2_STREAM": "0",
                                      "NOVAI_AGENT_NATIVE_TOOLS": "0"})
        env.start()
        self.addCleanup(env.stop)
        with self.server.lock:
            self.server.bodies.clear()
            self.server.raws.clear()
            self.server.replies.clear()
        main._AGENT_RUN_BUS.clear()
        self.addCleanup(main._AGENT_RUN_BUS.clear)

    def bodies(self):
        with self.server.lock:
            return [dict(body) for body in self.server.bodies]

    def raws(self):
        with self.server.lock:
            return list(self.server.raws)

    def run_producer(self, instruction=INSTRUCTION, skill_prompt="", steers=None,
                     provider_id="novai-cloud", replies=None):
        if replies:
            with self.server.lock:
                self.server.replies.extend(replies)
        run_id = "run_user_text_" + uuid.uuid4().hex[:8]
        req = {"run_id": run_id, "canvas_id": CANVAS_ID, "instruction": instruction,
               "focus": main._agent_run_normalize_focus(None), "history": [],
               "chat": chat_config(provider_id, self.base_url),
               "max_steps": 4, "mode": "run", "approved_steps": [], "skill_id": "",
               "skill_ref": "", "skill_prompt": skill_prompt,
               "skill_name": "白底技能" if skill_prompt else "",
               "renderer": "", "use_thread": False, "autonomy": "collab",
               "enforce_write_confirmation": True}
        bus = main._agent_run_bus_new(run_id, CANVAS_ID)
        bus["request"] = dict(req)
        if steers:
            bus["steer"] = list(steers)

        async def go():
            with contextlib.redirect_stdout(io.StringIO()), \
                    patch.object(main, "load_canvas", return_value=canvas_snapshot()), \
                    patch.object(main, "agent_session_save"), \
                    patch.object(main, "_agent_v2_memory_schedule", new=lambda *a, **k: None), \
                    patch.object(main, "agent_execute_step",
                                 new=AsyncMock(return_value={"ok": True,
                                                             "result": {"rows": [TOOL_MARKER]}})):
                await main._agent_run_producer(req, None, bus=bus)

        asyncio.run(go())
        return self.bodies()

    def test_cloud_request_carries_original_instruction(self):
        bodies = self.run_producer(skill_prompt=SKILL_BODY)
        self.assertEqual(len(bodies), 1)
        metadata = bodies[0].get("metadata") or {}
        self.assertEqual(metadata.get("novai_user_text"), INSTRUCTION)
        system_text = next(str(m.get("content") or "") for m in bodies[0]["messages"]
                           if m.get("role") == "system")
        self.assertIn(SKILL_MARKER, system_text)

    def test_field_excludes_system_canvas_and_tool_text(self):
        bodies = self.run_producer(skill_prompt=SKILL_BODY)
        text = (bodies[0].get("metadata") or {}).get("novai_user_text") or ""
        for marker in (SYSTEM_MARKER, CANVAS_MARKER, SKILL_MARKER):
            self.assertNotIn(marker, text)

    def test_tool_results_stay_out_of_the_field(self):
        replies = [json.dumps({"steps": [{"tool": "get_canvas", "args": {}}], "done": False},
                              ensure_ascii=False), DONE_REPLY]
        bodies = self.run_producer(replies=replies)
        self.assertEqual(len(bodies), 2)
        second = json.dumps(bodies[1]["messages"], ensure_ascii=False)
        self.assertIn(TOOL_MARKER, second)
        for body in bodies:
            self.assertEqual((body.get("metadata") or {}).get("novai_user_text"), INSTRUCTION)

    def test_byok_request_has_no_user_text_field(self):
        self.run_producer(provider_id="openai")
        bodies = self.bodies()
        self.assertEqual(len(bodies), 1)
        self.assertNotIn("metadata", bodies[0])
        self.assertNotIn("novai_user_text", self.raws()[0])

    def test_steer_round_carries_interjections(self):
        bodies = self.run_producer(steers=["再加一张白底图", "尺寸 1080x1080"])
        self.assertEqual(len(bodies), 1)
        expected = INSTRUCTION + "\n再加一张白底图\n尺寸 1080x1080"
        self.assertEqual((bodies[0].get("metadata") or {}).get("novai_user_text"), expected)

    def test_steer_text_survives_later_rounds(self):
        replies = [json.dumps({"steps": [{"tool": "get_canvas", "args": {}}], "done": False},
                              ensure_ascii=False), DONE_REPLY]
        bodies = self.run_producer(steers=["换成蓝底"], replies=replies)
        self.assertEqual(len(bodies), 2)
        for body in bodies:
            self.assertIn("换成蓝底", (body.get("metadata") or {}).get("novai_user_text") or "")

    def test_stream_request_carries_user_text(self):
        main._AGENT_USER_TEXT.set(INSTRUCTION)
        self.addCleanup(main._AGENT_USER_TEXT.set, "")
        chat = chat_config("novai-cloud", self.base_url)
        asyncio.run(main._agent_run_stream_chat(chat, [{"role": "user", "content": INSTRUCTION}]))
        bodies = self.bodies()
        self.assertEqual(len(bodies), 1)
        self.assertEqual((bodies[0].get("metadata") or {}).get("novai_user_text"), INSTRUCTION)

    def test_existing_metadata_keys_are_kept(self):
        from server.cloud.account import CLOUD_PROVIDER_ID
        main._AGENT_USER_TEXT.set(INSTRUCTION)
        self.addCleanup(main._AGENT_USER_TEXT.set, "")
        chat = {"provider": CLOUD_PROVIDER_ID, "provider_cfg": {"id": CLOUD_PROVIDER_ID}}
        body = {"model": "m", "messages": [], "metadata": {"trace_id": "t-1"}}
        main._agent_apply_user_text_metadata(chat, body)
        self.assertEqual(body["metadata"], {"trace_id": "t-1", "novai_user_text": INSTRUCTION})


def tearDownModule():
    if _CREATED_TMP:
        shutil.rmtree(_TMP_DATA, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
