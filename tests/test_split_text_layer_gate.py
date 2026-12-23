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


def _gradient_title(width=816, height=107, columns=12, rows=3):
    """合成渐变墨色标题：细笔画字形 + 横向饱和渐变。

    对应真机样本 synthetic/渐变墨色标题.png（photo_likeness 0.929、被判图片层）：
    彩色平滑渐变把饱和度/颜色熵顶满，但字形碎片、细笔画、RGB 一条渐变线是文字的指纹。
    """
    image = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    left, bar_w = 18, 44
    gap = (width - 2 * left - columns * bar_w) // max(1, columns - 1)
    for column in range(columns):
        x0 = left + column * (bar_w + gap)
        for row in range(rows):
            y0 = 12 + row * 31
            draw.rectangle((x0, y0, x0 + bar_w - 1, y0 + 11), fill=(255, 255, 255, 255))
    pixels = np.asarray(image).copy()
    mask = pixels[..., 3] > pipeline_cloud.OCR_INK_ALPHA
    ramp = np.broadcast_to(np.linspace(0.0, 1.0, width, dtype=np.float32), (height, width))
    for channel, (start, end) in enumerate(((250, 45), (80, 89), (44, 252))):
        pixels[..., channel][mask] = (start + (end - start) * ramp)[mask]
    return Image.fromarray(pixels, "RGBA")


def _person_layer(width=300, height=360, seed=13):
    """人像剪影：头 + 身体一整块，内部是照片纹理（对应衣服上印字的真机人物层）。"""
    texture = np.asarray(_photo_texture(width, height, seed=seed)).copy()
    yy, xx = np.mgrid[0:height, 0:width]
    head = (xx - width * 0.5) ** 2 + (yy - height * 0.22) ** 2 <= (min(width, height) * 0.16) ** 2
    body = (((xx - width * 0.5) / (width * 0.24)) ** 2
            + ((yy - height * 0.62) / (height * 0.30)) ** 2) <= 1.0
    mask = head | body
    texture[..., 3] = np.where(mask, 255, 0).astype(np.uint8)
    texture[~mask, :3] = 0
    return Image.fromarray(texture, "RGBA")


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
    # 阈值按 1223 原尺寸彩色字标定（7.5 / 1600）后，这张合成照片的 colors=758 靠色熵 8.5 + 色相分散过线
    assert detail["colorEntropy"] >= pipeline_cloud.PHOTO_COLOR_ENTROPY_MIN, detail
    assert detail["hueBins"] >= 2, detail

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


def test_gradient_title_overrides_photo_veto(monkeypatch, caplog):
    """i) 渐变墨色标题：photo_likeness 仍高（0.9+），但文字结构证据要把它放回文字层。"""
    image = _gradient_title()
    layer = _layer(image, (20, 40, image.width, image.height), role="prop")
    boxes = [[0.0, 0.0, 1.0, 1.0]]

    score, detail = pipeline_cloud.photo_likeness(np.asarray(image))
    assert score >= pipeline_cloud.PHOTO_LIKENESS_MAX, (score, detail)
    structure, structural = pipeline_cloud.text_structure_score(np.asarray(image))
    assert structure >= pipeline_cloud.TEXT_STRUCTURE_MIN, (structure, structural)
    assert pipeline_cloud._ocr_candidates([layer], *CANVAS) == [layer]

    with caplog.at_level(logging.INFO, logger="novai.split"):
        failed = _run_ocr(monkeypatch, [layer], {"index": 1, "text": "渐变标题", "boxes": boxes})
    assert layer.kind == "text" and layer.role == "text"
    assert layer.text == "渐变标题"
    assert layer.style and layer.style["fontSize"] > 0
    assert failed == []
    messages = "\n".join(record.getMessage() for record in caplog.records)
    assert "按文字层" in messages, messages


def test_person_layer_with_full_boxes_is_still_image(monkeypatch):
    """j) 人像层 + 模型把框盖满整层（最坏情况）：照片/结构否决仍要保住图片层。"""
    image = _person_layer()
    layer = _layer(image, (250, 120, image.width, image.height))
    boxes = [[0.0, 0.0, 1.0, 1.0]]

    assert pipeline_cloud.text_coverage(
        layer, pipeline_cloud._ocr_boxes({"boxes": boxes}, layer)) >= pipeline_cloud.TEXT_MIN_COVERAGE
    score, detail = pipeline_cloud.photo_likeness(np.asarray(image))
    assert score >= pipeline_cloud.PHOTO_LIKENESS_MAX, (score, detail)
    structure, structural = pipeline_cloud.text_structure_score(np.asarray(image))
    assert structure < pipeline_cloud.TEXT_STRUCTURE_MIN, (structure, structural)

    failed = _run_ocr(monkeypatch, [layer], {"index": 1, "text": "0°C", "boxes": boxes})
    assert layer.kind == "image", "人像层不能因为模型框盖满就变成文字层"
    assert layer.text is None and layer.style is None
    assert failed == []


def test_solid_ink_title_still_text(monkeypatch):
    """k) 纯色墨（黑字）标题：photo_likeness 本来就低，结构门槛不能误伤它。"""
    image = _stroke_rows(400, 120, [(10, 10, 389, 38), (10, 50, 299, 78), (10, 90, 199, 116)])
    pixels = np.asarray(image).copy()
    mask = pixels[..., 3] > pipeline_cloud.OCR_INK_ALPHA
    pixels[..., :3][mask] = (24, 24, 24)
    solid = Image.fromarray(pixels, "RGBA")
    layer = _layer(solid, (60, 40, 400, 120), role="prop")
    boxes = [[0.0, 0.0, 1.0, 1.0]]

    assert pipeline_cloud.photo_likeness(np.asarray(solid))[0] < pipeline_cloud.PHOTO_LIKENESS_MAX
    structure, structural = pipeline_cloud.text_structure_score(np.asarray(solid))
    assert structure > 0 and structural["colorLinearity"] == 1.0, structural
    _run_ocr(monkeypatch, [layer], {"index": 1, "text": "纯色标题", "boxes": boxes})
    assert layer.kind == "text" and layer.text == "纯色标题"


# ── 2026-12-23 彩色文字真机样本（job 20261223-133116，缩到最长边 480 的测试副本） ──
FIXTURE_DIR = Path(__file__).resolve().parent / "fixtures" / "split_text_layer_gate"


def _sample_layer(name):
    image = Image.open(FIXTURE_DIR / (name + ".png")).convert("RGBA")
    return _layer(image, (0, 0, image.width, image.height), role="subject")


def test_colored_text_sample_layers_gate(monkeypatch, caplog):
    """真机彩色字：L5/L6/L7 判文字（原来被饱和度刷成图片），L2/L3/L4 照片仍判图片。

    样本缩到最长边 480；数值标定用原尺寸层的表见回报。
    """
    names = ["L2", "L3", "L4", "L5", "L6", "L7"]
    layers = [_sample_layer(name) for name in names]
    ctx = _context(480, 480)
    assert pipeline_cloud._ocr_candidates(layers, *CANVAS) == layers, "六层都要进 OCR 候选"

    long_text = "彩色标题" * 100
    def fake_ocr(candidates, **kwargs):
        return {i: {"index": i + 1, "text": long_text, "boxes": [[0.0, 0.0, 1.0, 1.0]]} for i in range(len(candidates))}
    monkeypatch.setattr(pipeline_cloud, "ocr_layers", fake_ocr)
    failed = []
    with caplog.at_level(logging.WARNING, logger="novai.split"):
        pipeline_cloud._apply_ocr(ctx, layers, failed)

    for name, layer in zip(names, layers):
        if name in ("L5", "L6", "L7"):
            assert layer.kind == "text", name + " 是彩色文字，必须判文字层（不是图片）"
            assert layer.text == long_text[:200]
            assert not layer.meta.get("textGate"), name + " 判成文字的不写 textGate"
        else:
            assert layer.kind == "image", name + " 是照片，必须仍判图片层"
            assert layer.meta["ocrText"] == long_text[:200], name + " 要留 ocrText（截断 200 字）"
            gate = layer.meta["textGate"]
            assert set(gate) == {"coverage", "photo", "structure", "reason"}, gate
            assert gate["reason"] == "photo", (name, gate)
            assert gate["coverage"] >= pipeline_cloud.TEXT_MIN_COVERAGE, gate
            assert gate["photo"] >= 0 and gate["structure"] < pipeline_cloud.TEXT_STRUCTURE_MIN, gate

    assert "有 3 层认出了文字，但按图片层保留（可在层上点『转成文字』）" in ctx.warnings, ctx.warnings
    assert failed == []
    warnings = [record for record in caplog.records if record.levelno == logging.WARNING]
    assert any("保持图片层" in record.getMessage() for record in warnings), "门槛日志要是 WARNING（安装版看得见）"


def test_colored_text_structure_uses_color_concentration(monkeypatch):
    """text_structure_score 的 ramp 二选一：渐变线 或 主色集中（前 8 个粗量化主色覆盖 ≥80%）。"""
    for name in ("L5", "L6", "L7"):
        rgba = np.asarray(_sample_layer(name).image)
        structure, detail = pipeline_cloud.text_structure_score(rgba)
        assert detail["colorConcentration"] >= pipeline_cloud.TEXT_COLOR_CONCENTRATION_MIN, (name, detail)
        assert detail["ramp"] == 1.0, (name, detail)
        assert structure >= pipeline_cloud.TEXT_STRUCTURE_MIN, (name, structure, detail)
        if name in ("L5", "L6"):
            assert detail["colorLinearity"] < pipeline_cloud.TEXT_COLOR_LINEARITY_MIN, name + " 不是渐变字，靠主色集中"
    photo = np.asarray(_sample_layer("L2").image)
    _, photo_detail = pipeline_cloud.text_structure_score(photo)
    assert photo_detail["colorConcentration"] < pipeline_cloud.TEXT_COLOR_CONCENTRATION_MIN, photo_detail


def test_hue_dispersion_gates_saturation_evidence():
    """饱和度只在色相分散时算照片证据：彩色字（单色相）不再被 satFraction 单独刷成照片。"""
    for name in ("L5", "L6", "L7"):
        score, detail = pipeline_cloud.photo_likeness(np.asarray(_sample_layer(name).image))
        assert detail["satFraction"] >= pipeline_cloud.PHOTO_SAT_FRACTION_MIN, (name, detail)
        assert detail["hueBins"] <= 1 and detail["hueEntropy"] < pipeline_cloud.PHOTO_HUE_ENTROPY_MIN, (name, detail)
    for name in ("L2", "L3"):
        _, detail = pipeline_cloud.photo_likeness(np.asarray(_sample_layer(name).image))
        assert detail["hueBins"] >= 2 and detail["hueEntropy"] >= pipeline_cloud.PHOTO_HUE_ENTROPY_MIN, (name, detail)


def test_core_veto_records_text_gate_for_graphic_and_coverage(monkeypatch):
    """被 graphic / 覆盖率刷掉的层也要留 ocrText + textGate（前端要能点「转成文字」）。"""
    image = _stroke_rows(400, 120, [(10, 10, 389, 38), (10, 50, 299, 78), (10, 90, 199, 116)])
    graphic_layer = _layer(image.copy(), (60, 40, 400, 120), role="prop")
    cover_layer = _layer(image.copy(), (60, 40, 400, 120), role="prop")
    ctx = _context()
    def fake_ocr(candidates, **kwargs):
        return {0: {"index": 1, "text": "图形文字", "graphic": True, "boxes": [[0.0, 0.0, 1.0, 1.0]]},
                1: {"index": 2, "text": "只盖一点", "boxes": [[0.0, 0.0, 0.05, 0.1]]}}
    monkeypatch.setattr(pipeline_cloud, "ocr_layers", fake_ocr)
    failed = []
    pipeline_cloud._apply_ocr(ctx, [graphic_layer, cover_layer], failed)
    assert graphic_layer.kind == "image" and graphic_layer.meta["textGate"]["reason"] == "graphic"
    assert cover_layer.kind == "image" and cover_layer.meta["textGate"]["reason"] == "coverage"
    assert graphic_layer.meta["ocrText"] == "图形文字" and cover_layer.meta["ocrText"] == "只盖一点"
    assert any("有 2 层认出了文字" in warning for warning in ctx.warnings), ctx.warnings

# ── 2026-12-23 返工：被刷掉层带 ocrStyle / 多行字号 / 单层 OCR 走普通 chat / 形态指标只算一次 ──


def test_rejected_layer_carries_ocr_style(monkeypatch):
    """被门槛刷掉的层也要有 ocrStyle：颜色来自墨水（不是 #FFFFFF），字号来自行高估算。"""
    image = _stroke_rows(400, 120, [(10, 10, 389, 38), (10, 50, 299, 78), (10, 90, 199, 116)])
    layer = _layer(image, (60, 40, 400, 120), role="prop")
    _run_ocr(monkeypatch, [layer],
             {"index": 1, "text": "图形文字", "graphic": True, "boxes": [[0.0, 0.0, 1.0, 1.0]]})
    assert layer.kind == "image"
    style = layer.meta.get("ocrStyle")
    assert style, layer.meta
    assert style["fontSize"] > 0 and style["color"] and style["fontFamily"]
    assert style["color"] == pipeline_cloud._ink_color(np.asarray(image))
    # 旧语义不变：图片层的 top-level style / text 仍是空的
    assert layer.style is None and layer.text is None


def test_multiline_big_layer_font_size_not_930(monkeypatch):
    """多行大层不能把整层墨迹跨度当单行字高（真机「主体 5」曾在页面兜底成 930px）。"""
    image = Image.open(FIXTURE_DIR / "L6.png").convert("RGBA")
    layer = _layer(image, (0, 0, image.width, image.height), role="subject")
    content = "非遗联名系列-云云板鞋\n真皮牛皮 | 4级防泼耐污 | ≈5cm增高 | 吸湿抗菌 | 超轻不累脚\n正码正拍"
    ctx = _context(image.width, image.height)
    monkeypatch.setattr(pipeline_cloud, "ocr_layers", lambda candidates, **kw: {0: {
        "index": 1, "text": content, "graphic": True,
        "boxes": [[0.0, 0.02, 0.75, 0.12], [0.0, 0.28, 0.95, 0.08], [0.0, 0.78, 0.35, 0.12]],
    }})
    failed = []
    pipeline_cloud._apply_ocr(ctx, [layer], failed)
    style = layer.meta["ocrStyle"]
    assert 8 <= style["fontSize"] < 200, style
    assert style["fontSize"] <= int(min(image.width, image.height) * 0.6) + 1, style
    assert style["color"].upper() != "#FFFFFF", style


def test_multiline_font_size_without_boxes_uses_line_count(monkeypatch):
    """没有 OCR 框时按换行行数均分 ink_height，不能按整层总高估。"""
    image = Image.open(FIXTURE_DIR / "L5.png").convert("RGBA")
    layer = _layer(image, (0, 0, image.width, image.height), role="subject")
    content = "第一行标题\n第二行说明文字\n第三行小字"
    ctx = _context(image.width, image.height)
    monkeypatch.setattr(pipeline_cloud, "ocr_layers", lambda candidates, **kw: {0: {
        "index": 1, "text": content, "graphic": True,
    }})
    failed = []
    pipeline_cloud._apply_ocr(ctx, [layer], failed)
    style = layer.meta["ocrStyle"]
    assert 8 <= style["fontSize"] < 200, style
    # 行数均分后字号明显小于「整层总高 / 0.8」的旧口径
    assert style["fontSize"] < int(pipeline_cloud.text_util.ink_height(np.asarray(image)) / 0.8)


def test_colored_text_photo_likeness_below_threshold():
    """1223 标定阈值（7.5 / 1600）后，480 缩图的彩色文字层 photo_likeness 也要 < 0.45。"""
    for name in ("L5", "L6", "L7"):
        score, detail = pipeline_cloud.photo_likeness(np.asarray(_sample_layer(name).image))
        assert score < pipeline_cloud.PHOTO_LIKENESS_MAX, (name, score, detail)


def test_apply_ocr_computes_morphology_only_once(monkeypatch):
    """photo_likeness 与 text_structure_score 共用一份形态指标：label / distance_transform 各算一次。"""
    image = _stroke_rows(400, 120, [(10, 10, 389, 38), (10, 50, 299, 78), (10, 90, 199, 116)])
    layer = _layer(image, (60, 40, 400, 120), role="prop")
    counts = {"label": 0, "edt": 0}
    orig_label = pipeline_cloud.ndimage.label
    orig_edt = pipeline_cloud.ndimage.distance_transform_edt

    def counting_label(*args, **kwargs):
        counts["label"] += 1
        return orig_label(*args, **kwargs)

    def counting_edt(*args, **kwargs):
        counts["edt"] += 1
        return orig_edt(*args, **kwargs)

    monkeypatch.setattr(pipeline_cloud.ndimage, "label", counting_label)
    monkeypatch.setattr(pipeline_cloud.ndimage, "distance_transform_edt", counting_edt)
    _run_ocr(monkeypatch, [layer],
             {"index": 1, "text": "共享形态指标", "boxes": [[0.0, 0.0, 1.0, 1.0]]})
    assert layer.kind == "text"
    assert counts == {"label": 1, "edt": 1}, counts


def _layer_ocr_route_modules(monkeypatch):
    """给 routes.split_layers._do_layer_ocr 造一套最小 modules（不碰真网关/磁盘）。"""
    import base64
    import io
    import types
    from server.routes import split_layers as routes
    from server.split_engine.errors import SplitError

    buf = io.BytesIO()
    Image.new("RGBA", (40, 30), (200, 30, 60, 255)).save(buf, "PNG")
    data_url = "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()
    seen = {"quote": 0, "begin": 0}

    class _Cloud:
        def credits_ready(self):
            return True

        def quote_split(self, *args, **kwargs):
            seen["quote"] += 1
            return {"credits": 5, "reserve": 10, "vision_model": "gemini-4-hydrogen"}

        def begin_split(self, *args, **kwargs):
            seen["begin"] += 1
            raise AssertionError("单层 OCR 不能开 begin_split 冻结整单拆图额度")

    class _Config:
        @staticmethod
        def cloud_vision_model():
            return "gemini-2.5-flash-lite"

        @staticmethod
        def split_image_model():
            return "gemini-nano-banana-3"

        @staticmethod
        def resolution_for(width, height):
            return "1K"

        @staticmethod
        def layers_cap():
            return 7

        @staticmethod
        def vision_config():
            return {"model": "own-vision"}

    class _Loaded:
        width = 40
        height = 30

        def original_rgb(self):
            return np.zeros((30, 40, 3), np.uint8)

    class _ImageIO:
        @staticmethod
        def load_source(**kwargs):
            return _Loaded()

        @staticmethod
        def load_rgba(raw):
            return Image.open(io.BytesIO(base64.b64decode(raw.split(",", 1)[1]))).convert("RGBA")

    modules = {
        "errors": types.SimpleNamespace(SplitError=SplitError),
        "image_io": _ImageIO,
        "cloud": _Cloud(),
        "config": _Config,
    }
    payload = routes.LayerOcrRequest(
        image=data_url,
        layer=routes.EraseRegion(image=data_url, bbox=routes.EraseBox(x=0, y=0, w=40, h=30)))
    return routes, modules, payload, seen


def test_layer_ocr_credits_uses_plain_chat_not_begin_split(monkeypatch):
    """积分模式单层 OCR 不开 begin_split；走网关普通 chat，用 quote 给的视觉模型名。"""
    routes, modules, payload, seen = _layer_ocr_route_modules(monkeypatch)
    ctxs = []

    def fake_apply_ocr(ctx, layers, failed):
        ctxs.append(ctx)
        layers[0].meta["ocrText"] = "主体 5"
        layers[0].meta["textGate"] = {"coverage": 0.97, "photo": 0.2, "structure": 0.7, "reason": "graphic"}
        layers[0].meta["ocrStyle"] = {"fontSize": 63, "color": "#BD2749"}

    monkeypatch.setattr(pipeline_cloud, "_apply_ocr", fake_apply_ocr)
    body = routes._do_layer_ocr(modules, payload, "http://127.0.0.1:9")
    ctx = ctxs[0]
    assert ctx.mode == "credits" and ctx.gateway is True and ctx.bundle_id == ""
    assert ctx.vision_model == "gemini-4-hydrogen"
    assert seen == {"quote": 1, "begin": 0}
    # 被门槛刷掉的图片层：把 ocrStyle 作为 style 一起返回（前端转文字直接用）
    assert body["style"] == {"fontSize": 63, "color": "#BD2749"}
    assert body["ocrText"] == "主体 5" and body["textLayer"] is False


def test_layer_ocr_returns_style_for_text_layer(monkeypatch):
    """认出字且过了门槛：返回 layer.style。"""
    routes, modules, payload, seen = _layer_ocr_route_modules(monkeypatch)

    def fake_apply_ocr(ctx, layers, failed):
        layers[0].kind = "text"
        layers[0].text = "标题文字"
        layers[0].style = {"fontSize": 42, "color": "#E5517B"}

    monkeypatch.setattr(pipeline_cloud, "_apply_ocr", fake_apply_ocr)
    body = routes._do_layer_ocr(modules, payload, "http://127.0.0.1:9")
    assert body["textLayer"] is True
    assert body["style"] == {"fontSize": 42, "color": "#E5517B"}
    assert seen["begin"] == 0

