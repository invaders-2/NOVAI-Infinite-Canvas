# -*- coding: utf-8 -*-
"""拆分抠图模型：BiRefNet 变体顺序、HR 超时记忆、执行器选择、显式覆盖只用于基准。

不加载真模型：会话与推理都用假实现，只钉行为（HR 首次超时后本进程不再等、CoreML > DirectML > CPU、
SPLIT_MATTING_MODEL 覆盖时只用那一份）。
"""
import sys
import time
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from server.split_engine import config, matting
from server.split_engine.image_io import LoadedImage


@pytest.fixture
def clean_state(monkeypatch):
    monkeypatch.setattr(matting, "_SESSIONS", {})
    monkeypatch.setattr(matting, "_STATES", {})
    monkeypatch.setattr(matting, "_HR_DISABLED", {"flag": False})
    monkeypatch.setattr(matting, "_ACTIVE_INFO", {})
    monkeypatch.delenv("SPLIT_MATTING_MODEL", raising=False)
    monkeypatch.delenv("SPLIT_MATTING_INFER_SIZE", raising=False)
    monkeypatch.delenv("SPLIT_MATTING_VARIANT", raising=False)
    monkeypatch.delenv("SPLIT_MATTING_PROVIDER", raising=False)
    return monkeypatch


def _loaded():
    rgb = np.zeros((32, 32, 3), np.uint8)
    rgb[:, :] = (10, 20, 30)
    image = Image.fromarray(rgb, "RGB").convert("RGBA")
    return LoadedImage(work=image, width=32, height=32, up_x=1.0, up_y=1.0, source=image)


def test_variant_order_prefers_hr_then_base(clean_state):
    clean_state.setattr(matting, "_find_file",
                        lambda name: "/tmp/%s" % name)
    clean_state.setattr(config, "matting_variant", lambda: "auto")
    assert [item["name"] for item in matting._variant_order()] == ["hr", "base"]

    clean_state.setattr(config, "matting_variant", lambda: "hr-matting")
    assert [item["name"] for item in matting._variant_order()] == ["hr-matting", "base"]


def test_hr_timeout_disables_hr_for_this_process(clean_state):
    clean_state.setattr(matting, "_find_file", lambda name: "/tmp/%s" % name)
    clean_state.setattr(config, "matting_variant", lambda: "auto")
    clean_state.setattr(config, "matting_hr_timeout", lambda: 0.05)
    clean_state.setattr(matting, "_session", lambda entry: (object(), ""))
    sizes = []

    def fake_run(_session, _work, size):
        sizes.append(size)
        if size > 1024:
            time.sleep(0.3)
        alpha = np.zeros((64, 64), np.float32)
        alpha[:20, :] = 1.0   # 31% 前景：正常主体，不能被退化保护误杀
        return alpha

    clean_state.setattr(matting, "_run", fake_run)
    alpha, note = matting.segment(_loaded())
    assert alpha is not None
    assert matting._HR_DISABLED["flag"] is True
    assert 2048 in sizes and 1024 in sizes, sizes
    assert "2048" in note or "1024" in note

    sizes.clear()
    alpha, _note = matting.segment(_loaded())
    assert alpha is not None
    assert 2048 not in sizes, "HR 超时后本进程不应再等一次：%r" % (sizes,)
    assert [item["name"] for item in matting._variant_order()] == ["base"]


def test_provider_preference_coreml_dml_cpu(clean_state):
    clean_state.setattr(matting, "_available_providers",
                        lambda: {"CoreMLExecutionProvider", "DmlExecutionProvider", "CPUExecutionProvider"})
    assert matting._provider_choice() == "CoreMLExecutionProvider"
    specs = matting._provider_specs()
    assert specs[0][0] == "CoreMLExecutionProvider"
    assert specs[0][1]["ModelFormat"] == "MLProgram"
    assert specs[-1] == "CPUExecutionProvider"

    clean_state.setattr(matting, "_available_providers",
                        lambda: {"DmlExecutionProvider", "CPUExecutionProvider"})
    assert matting._provider_choice() == "DmlExecutionProvider"
    assert matting._provider_specs() == ["DmlExecutionProvider"]

    clean_state.setattr(matting, "_available_providers", lambda: {"CPUExecutionProvider"})
    assert matting._provider_choice() == "CPUExecutionProvider"
    assert matting._provider_specs() == ["CPUExecutionProvider"]


def test_manual_model_override_only_for_benchmarks(clean_state, tmp_path):
    model = tmp_path / "rmbg_2.0_quantized.onnx"
    model.write_bytes(b"x")
    clean_state.setenv("SPLIT_MATTING_MODEL", str(model))
    clean_state.setenv("SPLIT_MATTING_INFER_SIZE", "2048")
    entries = matting._variant_order()
    assert [item["name"] for item in entries] == [matting.MANUAL_VARIANT]
    assert entries[0]["path"] == str(model)
    assert entries[0]["size"] == 2048


def test_missing_model_reports_readable_reason(clean_state):
    clean_state.setattr(matting, "_find_file", lambda name: None)
    clean_state.setattr(config, "matting_variant", lambda: "auto")
    alpha, reason = matting.segment(_loaded())
    assert alpha is None
    assert "抠图模型未下载" in reason

def test_alpha_coverage_and_degenerate_bounds():
    """退化判据：正常人物/合影/商品在 20%~90%；几乎整图（>97%）或几乎没有前景（<0.2%）判退化。"""
    assert matting.alpha_coverage(np.zeros((10, 10), np.float32)) == 0.0
    assert matting.alpha_coverage(np.ones((10, 10), np.float32)) == 1.0

    def mask(ratio):
        flat = np.zeros(100 * 100, np.float32)
        flat[: int(round(ratio * 100 * 100))] = 1.0
        return flat.reshape(100, 100)

    for ratio in (0.2, 0.35, 0.5, 0.75, 0.9):
        assert not matting.is_degenerate(mask(ratio)), ratio
    assert not matting.is_degenerate(mask(matting.DEGENERATE_COVERAGE_MIN + 0.001))
    assert matting.is_degenerate(mask(0.98))
    assert matting.is_degenerate(mask(matting.DEGENERATE_COVERAGE_MIN / 2))
    assert matting.is_degenerate(mask(0.0))


def test_segment_marks_degenerate_alpha(clean_state):
    clean_state.setattr(matting, "_find_file", lambda name: "/tmp/%s" % name)
    clean_state.setattr(config, "matting_variant", lambda: "base")
    clean_state.setattr(matting, "_session", lambda entry: (object(), ""))
    clean_state.setattr(matting, "_run", lambda *args, **kwargs: np.ones((32, 32), np.float32))
    alpha, reason = matting.segment(_loaded())
    assert alpha is None
    assert "抠图结果异常" in reason and "几乎整图" in reason

    clean_state.setattr(matting, "_run", lambda *args, **kwargs: np.zeros((32, 32), np.float32))
    alpha, reason = matting.segment(_loaded())
    assert alpha is None
    assert "抠图结果异常" in reason and "几乎没有前景" in reason