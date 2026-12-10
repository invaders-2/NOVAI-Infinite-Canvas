# -*- coding: utf-8 -*-
"""文字层判定门槛：覆盖率 ≥40% + 照片内容兜底（人物层不再被误判成文字层）。

阈值标定用真机层做（见 _verification-text-gate-1210/，未提交），这里把六种情形钉住：
  a) 人物 + 衣服上的小字 0°C：OCR 认得出字，但字只盖住一小块 → 图片层
  b) 纯标题字层：框住整行字、覆盖 ≥40% → 文字层
  c) 带图形的 logo：graphic=true → 图片层（graphic 仍然参考）
  d) 彩色照片纹理 + 框盖满整层 → 图片层（证明不是只靠覆盖率）
  e) 模型没给文字框 → 图片层，日志里能看到原因
  f) 覆盖率边界：刚好 40% 过、39% 不过
  g) 模型按 0~1000 给的框也要认（真机就是这么回来的）
  h) 框整体错位（一个墨水都没盖住）不能用覆盖率否决，交给照片兜底
"""
from __future__ import annotations

import logging
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from server.split_engine import pipeline_cloud
from server.split_engine.layer_types import Layer

CANVAS = (800, 600)


def _context(width=800, height=600):
    class _Loaded:
        pass

    loaded = _Loaded()
    loaded.width = width
    loaded.height = height
    return pipeline_cloud.Context(loaded=loaded, plan=pipeline_cloud.plan_canvas(width, height, "1K"),
                                  work_rgb=None, width=width, height=height,
                                  mode="own_key", gateway=False, vision_model="m", want_text=True)


def _layer(image, bbox, role="subject"):
    return Layer(name="", kind="image", role=role, bbox=bbox, image=image, id="")


def _run_ocr(monkeypatch, layers, item, ctx=None):
    monkeypatch.setattr(pipeline_cloud, "ocr_layers", lambda candidates, **kwargs: {0: item})
    ctx = ctx or _context()
    failed: list = []
    pipeline_cloud._apply_ocr(ctx, layers, failed)
    return failed


def _photo_texture(width, height, seed=7):
    """彩色照片纹理：多色斑块 + 纵向渐变 + 噪点；只在不透明剪影里（模拟人像/静物层）。"""
    rng = np.random.default_rng(seed)
    yy, xx = np.mgrid[0:height, 0:width].astype(np.float32)
    blobs = np.zeros((height, width, 3), np.float32)
    for _ in range(12):
        cx, cy = rng.uniform(0, width), rng.uniform(0, height)
        sigma = rng.uniform(0.12, 0.45) * min(width, height)
        color = rng.integers(20, 236, size=3).astype(np.float32)
        weight = np.exp(-((xx - cx) ** 2 + (yy - cy) ** 2) / (2 * sigma * sigma))
        blobs += weight[..., None] * color
    blobs /= max(1e-6, float(blobs.max()))
    ramp = (yy / max(1.0, height - 1.0))[..., None]
    rgb = blobs * 200.0 + ramp * np.array([40.0, 24.0, 12.0]) + rng.normal(0.0, 4.0, (height, width, 3))
    rgb = np.clip(rgb, 0, 255).astype(np.uint8)
    mask = (((xx - width * 0.5) ** 2) / (width * 0.38) ** 2
            + ((yy - height * 0.52) ** 2) / (height * 0.42) ** 2) <= 1.0
    alpha = np.where(mask, 255, 0).astype(np.uint8)
    return Image.fromarray(np.dstack([rgb, alpha]), "RGBA")


def _stroke_rows(width, height, rows):
    image = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    for x0, y0, x1, y1 in rows:
        draw.rectangle((x0, y0, x1, y1), fill=(255, 255, 255, 255))
    return image


def test_person_layer_with_small_text_is_still_image(monkeypatch):
    """a) 人物层 + 衣服上印的 0°C：OCR 认得出字，但框只盖住一小块 → 必须还是图片层。"""
    image = _photo_texture(300, 280)
    layer = _layer(image, (300, 120, 300, 280))
    assert pipeline_cloud._ocr_candidates([layer], *CANVAS) == [layer], "门槛要真的跑到 OCR"

    boxes = [[0.42, 0.55, 0.16, 0.08]]
    assert pipeline_cloud.text_coverage(layer, pipeline_cloud._ocr_boxes({"boxes": boxes}, layer))         < pipeline_cloud.TEXT_MIN_COVERAGE
    assert pipeline_cloud.photo_likeness(np.asarray(image))[0] >= pipeline_cloud.PHOTO_LIKENESS_MAX

    failed = _run_ocr(monkeypatch, [layer], {"index": 1, "text": "0°C", "boxes": boxes})
    assert layer.kind == "image", "人物层不能被判成文字层"
    assert layer.text is None and layer.style is None, "OCR 结果要丢掉"
    assert failed == []


def test_pure_title_layer_goes_to_text(monkeypatch):
    """b) 纯标题字层：框住整行字、覆盖率过 40% → 文字层，原文保留。"""
    image = _stroke_rows(400, 120, [(10, 10, 389, 38), (10, 50, 299, 78), (10, 90, 199, 116)])
    layer = _layer(image, (60, 40, 400, 120), role="prop")
    boxes = [[0.0, 0.0, 1.0, 0.38], [0.0, 0.40, 1.0, 0.30]]

    parsed = pipeline_cloud._ocr_boxes({"boxes": boxes}, layer)
    coverage = pipeline_cloud.text_coverage(layer, parsed)
    assert coverage >= pipeline_cloud.TEXT_MIN_COVERAGE, ("标题层覆盖率必须过门槛", coverage)

    failed = _run_ocr(monkeypatch, [layer], {"index": 1, "text": "山野入冬 羽绒刚好", "boxes": boxes})
    assert layer.kind == "text" and layer.role == "text"
    assert layer.text == "山野入冬 羽绒刚好"
    assert layer.style and layer.style["fontSize"] > 0
    assert failed == []


def test_logo_with_graphic_flag_stays_image(monkeypatch):
    """c) 带图形的 logo：graphic=true 照旧保持图片层（框很大也一样）。"""
    image = Image.new("RGBA", (200, 160), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    draw.ellipse((20, 20, 180, 140), fill=(30, 140, 220, 255))
    draw.rectangle((50, 70, 150, 90), fill=(250, 250, 250, 255))
    layer = _layer(image, (500, 300, 200, 160), role="prop")

    failed = _run_ocr(monkeypatch, [layer],
                      {"index": 1, "text": "NOVAI", "graphic": True, "boxes": [[0.0, 0.0, 1.0, 1.0]]})
    assert layer.kind == "image"
    assert layer.text is None and layer.style is None
    assert failed == []


def test_photo_texture_layer_is_vetoed_even_with_full_boxes(monkeypatch):
    """d) 彩色照片纹理 + 框盖满整层：覆盖率不是唯一门槛，照片兜底要否掉它。"""
    image = _photo_texture(300, 280, seed=11)
    layer = _layer(image, (300, 120, 300, 280))
    boxes = [[0.0, 0.0, 1.0, 1.0]]
    parsed = pipeline_cloud._ocr_boxes({"boxes": boxes}, layer)
    assert pipeline_cloud.text_coverage(layer, parsed) >= pipeline_cloud.TEXT_MIN_COVERAGE
    score, detail = pipeline_cloud.photo_likeness(np.asarray(image))
    assert score >= pipeline_cloud.PHOTO_LIKENESS_MAX, (score, detail)
    assert detail["colors"] >= pipeline_cloud.PHOTO_COLOR_COUNT_MIN

    failed = _run_ocr(monkeypatch, [layer], {"index": 1, "text": "0°C", "boxes": boxes})
    assert layer.kind == "image", "照片纹理层不能当文字层，哪怕框盖满"
    assert layer.text is None
    assert failed == []


def test_missing_boxes_keeps_image_and_logs_reason(monkeypatch, caplog):
    """e) 模型没返回文字框：保持图片层，日志里要能看出原因。"""
    image = _stroke_rows(400, 120, [(10, 10, 389, 38), (10, 50, 299, 78), (10, 90, 199, 116)])
    layer = _layer(image, (60, 40, 400, 120), role="prop")

    with caplog.at_level(logging.INFO, logger="novai.split"):
        failed = _run_ocr(monkeypatch, [layer], {"index": 1, "text": "山野入冬 羽绒刚好"})
    assert layer.kind == "image" and layer.text is None
    assert failed == []
    messages = "\n".join(record.getMessage() for record in caplog.records)
    assert "文字覆盖" in messages, messages
    assert "0 个框" in messages, messages


def _coverage_edge_layer():
    pixels = np.zeros((20, 100, 4), np.uint8)
    pixels[0, :, :] = (255, 255, 255, 255)      # 一行 100 个墨点：覆盖率可以直接精确到 1%
    return Image.fromarray(pixels, "RGBA")


def test_per_mille_boxes_that_miss_ink_still_parse(monkeypatch, caplog):
    """千分位框落在透明区：不能被当成非法值丢掉（丢掉就等于「没给框」，会误伤真文字层）。"""
    image = Image.new("RGBA", (400, 120), (0, 0, 0, 0))
    ImageDraw.Draw(image).rectangle((380, 110, 395, 118), fill=(255, 255, 255, 255))
    layer = _layer(image, (0, 0, 400, 120), role="prop")
    boxes = [[10, 10, 50, 20]]
    parsed = pipeline_cloud._ocr_boxes({"boxes": boxes}, layer)
    assert parsed, "千分位框要能解析出来"
    assert pipeline_cloud.text_coverage(layer, parsed) == 0.0

    with caplog.at_level(logging.INFO, logger="novai.split"):
        _run_ocr(monkeypatch, [layer], {"index": 1, "text": "山野入冬", "boxes": boxes})
    assert layer.kind == "text"
    assert "没盖住任何墨水" in "\n".join(record.getMessage() for record in caplog.records)


def test_coverage_boundary_passes_at_exactly_forty_percent(monkeypatch):
    """f) 刚好 40%：过。"""
    layer = _layer(_coverage_edge_layer(), (40, 40, 100, 20), role="prop")
    boxes = [[0.0, 0.0, 0.40, 1.0]]
    assert pipeline_cloud.text_coverage(layer, pipeline_cloud._ocr_boxes({"boxes": boxes}, layer)) \
        == pipeline_cloud.TEXT_MIN_COVERAGE

    _run_ocr(monkeypatch, [layer], {"index": 1, "text": "刚好四成", "boxes": boxes})
    assert layer.kind == "text", "刚好 40% 要算文字层（>= 不是 >）"
    assert layer.text == "刚好四成"


def test_per_mille_boxes_are_understood(monkeypatch):
    """g) 模型常按 0~1000 返回：÷1000 才能对上，按层像素算会错位。"""
    image = Image.new("RGBA", (400, 120), (0, 0, 0, 0))
    ImageDraw.Draw(image).rectangle((40, 1, 120, 5), fill=(255, 255, 255, 255))
    layer = _layer(image, (0, 0, 400, 120), role="prop")
    boxes = pipeline_cloud._ocr_boxes({"boxes": [[100, 8, 201, 42]]}, layer)
    assert pipeline_cloud.text_coverage(layer, boxes) >= 0.9, ("千分位框要能对上", boxes)

    _run_ocr(monkeypatch, [layer], {"index": 1, "text": "山野入冬", "boxes": [[100, 8, 201, 42]]})
    assert layer.kind == "text" and layer.text == "山野入冬"


def test_boxes_that_miss_the_ink_do_not_veto(monkeypatch, caplog):
    """h) 框整体错位（一个墨水都没盖住）：不能据此否掉真文字层，交给照片兜底。"""
    image = _stroke_rows(400, 120, [(10, 10, 389, 38), (10, 50, 299, 78), (10, 90, 199, 116)])
    layer = _layer(image, (60, 40, 400, 120), role="prop")
    boxes = [[0.92, 0.85, 0.06, 0.10]]        # 右下角透明区：模型框错位
    assert pipeline_cloud.text_coverage(layer, pipeline_cloud._ocr_boxes({"boxes": boxes}, layer)) == 0.0

    with caplog.at_level(logging.INFO, logger="novai.split"):
        _run_ocr(monkeypatch, [layer], {"index": 1, "text": "山野入冬", "boxes": boxes})
    assert layer.kind == "text", "框错位不等于「文字只占一小块」"
    assert layer.text == "山野入冬"
    assert "没盖住任何墨水" in "\n".join(record.getMessage() for record in caplog.records)


def test_coverage_boundary_rejects_at_thirty_nine_percent(monkeypatch):
    """f) 39%：不过。"""
    layer = _layer(_coverage_edge_layer(), (40, 40, 100, 20), role="prop")
    boxes = [[0.0, 0.0, 0.39, 1.0]]
    coverage = pipeline_cloud.text_coverage(layer, pipeline_cloud._ocr_boxes({"boxes": boxes}, layer))
    assert 0.39 <= coverage < pipeline_cloud.TEXT_MIN_COVERAGE, coverage

    _run_ocr(monkeypatch, [layer], {"index": 1, "text": "差一点", "boxes": boxes})
    assert layer.kind == "image" and layer.text is None
