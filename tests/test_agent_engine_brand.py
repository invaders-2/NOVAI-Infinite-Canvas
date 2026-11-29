# -*- coding: utf-8 -*-
"""对外品牌：用户可见文案不出现 Codex；三类上游英文 warning 只写日志。"""
import asyncio
import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = os.environ.get("NOVAI_DATA_DIR") or ""
if not _TMP:
    _TMP = tempfile.mkdtemp(prefix="novai-brand-")
    os.environ["NOVAI_DATA_DIR"] = _TMP

from server.agent_engine import events as engine_events  # noqa: E402
from server.agent_engine.base import ThreadSpec  # noqa: E402
from server.agent_engine.codex import CodexEngine  # noqa: E402

VIEW_KEYS = ("text", "summary", "message", "description", "title", "line")


def _visible_texts(value, out):
    if isinstance(value, dict):
        for key, item in value.items():
            if key in VIEW_KEYS and isinstance(item, str) and item:
                out.append(item)
            else:
                _visible_texts(item, out)
    elif isinstance(value, list):
        for item in value:
            _visible_texts(item, out)
    return out


def test_three_upstream_warnings_are_swallowed():
    swallowed = [
        "Model metadata for gpt-5.4 not found. Defaulting to fallback metadata; "
        "this can degrade performance and cause issues.",
        "resuming session with different model: previous=gpt-5.4, current=gpt-5.4-mini",
        "server reported model gpt-5.4-mini while requested model was gpt-5.4",
        "on-failure approval policy is deprecated and will be removed in a future release. "
        "Use on-request for interactive approvals or never for non-interactive runs.",
    ]
    for text in swallowed:
        assert engine_events.warning_text(text) == "", text


def test_other_upstream_warning_gets_one_generic_line():
    assert engine_events.warning_text("something unexpected happened") == "助手提示：上游有警告（详情见日志）"


def test_event_visible_text_never_says_codex():
    state = engine_events.TranslationState(run_id="run_brand")
    batches = [
        engine_events.translate_notification({"method": "turn/plan/updated", "params": {
            "plan": [{"step": "先看画布", "status": "pending"}]}}, state),
        engine_events.translate_notification({"method": "error", "params": {
            "error": {"message": "upstream boom"}, "willRetry": True}}, state),
        engine_events.translate_notification({"method": "warning", "params": {
            "message": "something odd"}}, state),
        engine_events.translate_notification({"method": "turn/completed", "params": {
            "turn": {"status": "failed", "error": {"message": "boom"}}}}, state),
    ]
    texts = []
    for batch in batches:
        for item in batch:
            _visible_texts(item.data, texts)
    assert texts, "应有用户可见文案"
    for text in texts:
        assert "codex" not in text.lower(), text


def test_engine_logs_and_swallows_english_warnings():
    async def scenario():
        logs = []
        engine = CodexEngine(ThreadSpec(run_id="run_warn"), log=logs.append)
        await engine._dispatch({"method": "warning", "params": {
            "message": "Model metadata for m not found. Defaulting to fallback metadata."}})
        first = []
        while not engine._queue.empty():
            first.append(engine._queue.get_nowait())
        await engine._dispatch({"method": "warning", "params": {"message": "other odd thing"}})
        second = []
        while not engine._queue.empty():
            second.append(engine._queue.get_nowait())
        return first, second, logs

    first, second, logs = asyncio.run(scenario())
    assert first == [], "元数据缺失不能透传思考区"
    assert len(second) == 1
    assert second[0].data.get("text") == "助手提示：上游有警告（详情见日志）"
    assert any("Model metadata" in text for text in logs), "原文只写日志"
