# -*- coding: utf-8 -*-
"""OCR 空批兜底：一批返回空/缺项时拆单张、再换更简问法，避免整批文字静默丢失。"""
from __future__ import annotations

import json
import sys
from pathlib import Path

from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from server.split_engine import pipeline_cloud
from server.split_engine.layer_types import Layer


def _context(width=800, height=600):
    class _Loaded:
        pass

    loaded = _Loaded()
    loaded.width = width
    loaded.height = height
    return pipeline_cloud.Context(loaded=loaded, plan=pipeline_cloud.plan_canvas(width, height, "1K"),
                                  work_rgb=None, width=width, height=height,
                                  mode="own_key", gateway=False, vision_model="m", want_text=True)


def _text_layer(index, width=400, height=100):
    image = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    for top in (10, 40, 70):
        draw.rectangle((0, top, width - 1, top + 15), fill=(255, 255, 255, 255))
    return Layer(name="L%d" % index, kind="image", role="prop",
                 bbox=(index * 410, 20, width, height), image=image, id="L%d" % index)


def _item(index, text="标题", boxes=None):
    return {"index": index, "text": text, "boxes": boxes or [[0.0, 0.0, 1.0, 1.0]]}


def _run(monkeypatch, fake, layers):
    calls = []

    def wrapped(candidates, **kwargs):
        calls.append((len(candidates), bool(kwargs.get("simple"))))
        return fake(candidates, **kwargs)

    monkeypatch.setattr(pipeline_cloud, "ocr_layers", wrapped)
    monkeypatch.setattr(pipeline_cloud.time, "sleep", lambda *_: None)
    ctx = _context()
    failed: list = []
    pipeline_cloud._apply_ocr(ctx, layers, failed)
    return ctx, failed, calls


def test_empty_batch_splits_to_single_layers(monkeypatch):
    """一批返回空（不是异常）→ 自动拆单张，单张正常问法就能拿到文字。"""
    def fake(candidates, **kwargs):
        if len(candidates) > 1:
            return {}
        return {0: _item(1, "标题")}

    layers = [_text_layer(0), _text_layer(1)]
    ctx, failed, calls = _run(monkeypatch, fake, layers)
    assert calls == [(2, False), (1, False), (1, False)], calls
    assert failed == []
    assert all(layer.kind == "text" for layer in layers)
    assert ctx.warnings == []


def test_partial_batch_retries_only_the_missing_layer(monkeypatch):
    """一批 2 张只回 1 张：只补问缺的那张，不整批重来。"""
    def fake(candidates, **kwargs):
        if len(candidates) == 2:
            return {0: _item(1, "第一张")}
        return {0: _item(1, "补回来的第二张")}

    layers = [_text_layer(0), _text_layer(1)]
    ctx, failed, calls = _run(monkeypatch, fake, layers)
    assert calls == [(2, False), (1, False)], calls
    assert failed == []
    assert [layer.text for layer in layers] == ["第一张", "补回来的第二张"]


def test_single_empty_retries_with_simple_prompt(monkeypatch):
    """单张正常问法返回空 → 换更简问法再问，拿到文字后仍按覆盖率门槛判定。"""
    def fake(candidates, **kwargs):
        if kwargs.get("simple"):
            return {0: _item(1, "简问恢复")}
        return {}

    layers = [_text_layer(0)]
    ctx, failed, calls = _run(monkeypatch, fake, layers)
    assert calls == [(1, False), (1, True)], calls
    assert failed == []
    assert layers[0].kind == "text" and layers[0].text == "简问恢复"


def test_all_empty_warns_once_and_marks_text_failed(monkeypatch):
    """拆批 + 简问都失败才给 warnings，且只提示一次、failed_steps 带 text。"""
    def fake(candidates, **kwargs):
        return {}

    layers = [_text_layer(0), _text_layer(1)]
    ctx, failed, calls = _run(monkeypatch, fake, layers)
    assert calls == [(2, False), (1, False), (1, True), (1, False), (1, True)], calls
    assert failed == ["text"]
    warnings = [line for line in ctx.warnings if "没认出来" in line]
    assert len(warnings) == 1, ctx.warnings
    assert "2 层" in warnings[0], warnings
    assert all(layer.kind == "image" for layer in layers)


def test_no_text_answer_is_not_retried_as_empty_batch(monkeypatch):
    """模型明确回答「这层没字」（text 空 + graphic）是有效结果，不能当空批反复重问。"""
    def fake(candidates, **kwargs):
        return {index: _item(index + 1, "", []) for index in range(len(candidates))}

    layers = [_text_layer(0), _text_layer(1)]
    ctx, failed, calls = _run(monkeypatch, fake, layers)
    assert calls == [(2, False)], calls
    assert failed == [] and ctx.warnings == []
    assert all(layer.kind == "image" for layer in layers)


def test_index_only_response_is_treated_as_empty_and_retried(monkeypatch):
    """只有 index、text 空、也没有 graphic/boxes 的残缺回包，按空批继续降级。"""
    def fake(candidates, **kwargs):
        if kwargs.get("simple"):
            return {0: _item(1, "补回来")}
        return {0: {"index": 1}}

    layers = [_text_layer(0)]
    ctx, failed, calls = _run(monkeypatch, fake, layers)
    assert calls == [(1, False), (1, True)], calls
    assert failed == []
    assert layers[0].kind == "text" and layers[0].text == "补回来"


def test_simple_prompt_asks_for_one_overall_box(monkeypatch):
    """简问法仍要求一个整体文字框（覆盖率门槛要用），但不再要求逐行框。"""
    seen = {}

    def fake_chat(model, messages, **kwargs):
        seen["messages"] = messages
        return json.dumps({"items": [{"index": 1, "text": "标题",
                                      "boxes": [[0.0, 0.0, 1.0, 0.1]]}]}, ensure_ascii=False)

    monkeypatch.setattr(pipeline_cloud.cloud, "chat_completion", fake_chat)
    got = pipeline_cloud.ocr_layers([_text_layer(0)], model="m", simple=True)
    assert got[0]["text"] == "标题"
    prompt = seen["messages"][-1]["content"][-1]["text"]
    assert "只回答四件事" in prompt, prompt
    assert "整体外框" in prompt, prompt
    assert "每段文字" not in prompt, prompt
