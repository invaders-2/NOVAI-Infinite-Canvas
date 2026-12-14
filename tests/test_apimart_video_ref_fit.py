"""APIMart 视频参考图尺寸预处理：短边 ≥300、长边 ≤6000、极端比例补边。

用户实测上游报「Reference image #6 ... Height must be between 300px and 6000px」并退回积分：
一张 3196×232 的 logo 长条图直接提交就被整单拒。这里守五件事：
  * 违规图按比例缩到能落进区间，必要时补边，绝不拉伸像素（宽高比误差 <1%）；
  * 本来就合规的图原样放行，不产生新文件；
  * 缩完仍超范围（如 12000×200）先缩到上限再补边，两个边界同时满足；
  * 原图一个字节都不动（内容与 mtime 都不变）；
  * 能力表没声明边长限制的模型完全不处理，外链不下载。
全部离线：只碰临时目录里的本地文件。
"""
import base64
import os
import sys
from pathlib import Path

import pytest
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import main

SEEDANCE_CAPS = {"input_min_side": 300, "input_max_side": 6000}
OTHER_CAPS = {"durations": (5,)}


@pytest.fixture(autouse=True)
def _clean_cache():
    main._APIMART_REF_FIT_CACHE.clear()
    yield
    main._APIMART_REF_FIT_CACHE.clear()


def _isolate_output_dir(monkeypatch, tmp_path):
    monkeypatch.setattr(main, "output_path_for",
                        lambda filename, category="output": str(tmp_path / filename))
    monkeypatch.setattr(main, "output_url_for",
                        lambda filename, category="output": "/assets/output/" + filename)

    def resolve(url):
        text = str(url or "")
        if not text.startswith("/assets/output/"):
            return None
        path = tmp_path / text[len("/assets/output/"):]
        return str(path) if path.exists() else None

    monkeypatch.setattr(main, "output_file_from_url", resolve)


def _png(path, size):
    Image.new("RGB", size, (30, 60, 90)).save(str(path), format="PNG")
    return str(path)


def _ref(name):
    return "/assets/output/" + name


def test_tall_narrow_logo_is_scaled_without_stretching(monkeypatch, tmp_path, capsys):
    _isolate_output_dir(monkeypatch, tmp_path)
    source = _png(tmp_path / "logo.png", (3196, 232))
    before = Path(source).read_bytes()
    before_mtime = os.stat(source).st_mtime_ns

    url, size = main.apimart_video_reference_fit(_ref("logo.png"), SEEDANCE_CAPS)

    assert url.startswith("/assets/output/apimart_ref_fit_"), url
    assert url != _ref("logo.png")
    out_path = tmp_path / url[len("/assets/output/"):]
    assert out_path.exists()
    with Image.open(out_path) as out:
        width, height = out.size
    assert min(width, height) >= 300, (width, height)
    assert max(width, height) <= 6000, (width, height)
    ratio, expected = width / height, 3196 / 232
    assert abs(ratio - expected) / expected < 0.01, (width, height)
    assert size == {"width": width, "height": height}
    assert Path(source).read_bytes() == before, "原图一个字节都不许动"
    assert os.stat(source).st_mtime_ns == before_mtime, "原图 mtime 不许变"
    stdout = capsys.readouterr().out
    assert "[ref-fit]" in stdout, stdout
    assert "3196x232" in stdout, stdout
    assert "APIMart" not in stdout, stdout


def test_compliant_image_passes_through_untouched(monkeypatch, tmp_path):
    _isolate_output_dir(monkeypatch, tmp_path)
    _png(tmp_path / "photo.png", (3584, 4800))

    url, size = main.apimart_video_reference_fit(_ref("photo.png"), SEEDANCE_CAPS)

    assert url == _ref("photo.png")
    assert size == {"width": 3584, "height": 4800}
    assert not list(tmp_path.glob("apimart_ref_fit_*")), "合规图不许另存"


def test_extreme_ratio_scales_then_pads(monkeypatch, tmp_path):
    _isolate_output_dir(monkeypatch, tmp_path)
    _png(tmp_path / "wide.png", (12000, 200))

    url, size = main.apimart_video_reference_fit(_ref("wide.png"), SEEDANCE_CAPS)

    assert url.startswith("/assets/output/apimart_ref_fit_"), url
    with Image.open(tmp_path / url[len("/assets/output/"):]) as out:
        width, height = out.size
    assert max(width, height) <= 6000, (width, height)
    assert min(width, height) >= 300, (width, height)
    assert size == {"width": width, "height": height}


def test_model_without_side_limits_is_untouched(monkeypatch, tmp_path):
    _isolate_output_dir(monkeypatch, tmp_path)
    source = _png(tmp_path / "logo.png", (3196, 232))

    url, size = main.apimart_video_reference_fit(_ref("logo.png"), OTHER_CAPS)

    assert url == _ref("logo.png")
    assert size is None
    assert os.path.getsize(source) > 0
    assert not list(tmp_path.glob("apimart_ref_fit_*"))


def test_data_url_reference_is_processed(monkeypatch, tmp_path):
    _isolate_output_dir(monkeypatch, tmp_path)
    source = _png(tmp_path / "logo.png", (3196, 232))
    data_url = "data:image/png;base64," + base64.b64encode(Path(source).read_bytes()).decode("ascii")

    assert main.apimart_video_reference_source_size(data_url) == {"width": 3196, "height": 232}
    url, size = main.apimart_video_reference_fit(data_url, SEEDANCE_CAPS)

    # Image.open() 不收裸 bytes，data URL 曾因此静默跳过预处理（用户实测 embedded null byte）
    assert url.startswith("/assets/output/apimart_ref_fit_"), url
    with Image.open(tmp_path / url[len("/assets/output/"):]) as out:
        width, height = out.size
    assert min(width, height) >= 300, (width, height)
    assert max(width, height) <= 6000, (width, height)
    assert size == {"width": width, "height": height}


def test_alpha_image_pads_with_transparent_background(monkeypatch, tmp_path):
    _isolate_output_dir(monkeypatch, tmp_path)
    Image.new("RGBA", (12000, 200), (255, 0, 0, 255)).save(str(tmp_path / "wide.png"), format="PNG")

    url, _size = main.apimart_video_reference_fit(_ref("wide.png"), SEEDANCE_CAPS)

    with Image.open(tmp_path / url[len("/assets/output/"):]) as out:
        assert out.mode == "RGBA"
        assert out.getpixel((0, 0))[3] == 0, "带 alpha 的图补边要用透明底"


def test_palette_transparency_also_uses_transparent_background(monkeypatch, tmp_path):
    _isolate_output_dir(monkeypatch, tmp_path)
    palette = Image.new("P", (12000, 200), 0)
    palette.putpalette([255, 0, 0] * 256)
    palette.info["transparency"] = 0
    palette.save(str(tmp_path / "wide.png"), format="PNG")

    url, _size = main.apimart_video_reference_fit(_ref("wide.png"), SEEDANCE_CAPS)

    # P 模式带 transparency 也是 alpha 图，补边要透明底而不是白底
    with Image.open(tmp_path / url[len("/assets/output/"):]) as out:
        assert out.mode == "RGBA"
        assert out.getpixel((0, 0))[3] == 0


def test_remote_url_is_never_downloaded(monkeypatch, tmp_path):
    _isolate_output_dir(monkeypatch, tmp_path)

    url, size = main.apimart_video_reference_fit("https://example.com/a.png", SEEDANCE_CAPS)

    assert url == "https://example.com/a.png"
    assert size is None
    assert not list(tmp_path.glob("apimart_ref_fit_*"))


def test_cache_hit_reuses_output(monkeypatch, tmp_path, capsys):
    _isolate_output_dir(monkeypatch, tmp_path)
    _png(tmp_path / "logo.png", (3196, 232))

    first = main.apimart_video_reference_fit(_ref("logo.png"), SEEDANCE_CAPS)
    files = sorted(p.name for p in tmp_path.glob("apimart_ref_fit_*"))
    capsys.readouterr()
    second = main.apimart_video_reference_fit(_ref("logo.png"), SEEDANCE_CAPS)

    assert first == second
    assert sorted(p.name for p in tmp_path.glob("apimart_ref_fit_*")) == files, "缓存命中不许再编码"
    assert "[ref-fit]" not in capsys.readouterr().out
