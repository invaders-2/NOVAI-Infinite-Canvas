# -*- coding: utf-8 -*-
"""批量默认模型：助手没指定模型时不能落到「平台清单第一个」。

背景（真机 11 行批量全失败）：batch_generate 不传 settings 时 params.model 是空串，
画布侧只能回落到 store.defaultModel() → 模型列表第一个 → ModelScope 的社区免费模型
（MusePublic/Qwen-Image-Edit），并发 3 时最先被上游 429。这里锁死新的解析顺序：
设置里显式配置 > 主用平台（primary）声明第一个 > 其它有 key 的平台；并把模型随
agentRun 标记交给画布（params.model 仍留空，用户在画布上显式选的默认模型优先）。
"""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

if not os.environ.get("NOVAI_DATA_DIR"):
    os.environ["NOVAI_DATA_DIR"] = tempfile.mkdtemp(prefix="novai-batch-model-")

import main  # noqa: E402

PROVIDERS = [
    {"id": "modelscope", "enabled": True, "primary": False,
     "image_models": ["MusePublic/Qwen-Image-Edit", "Qwen/Qwen-Image-Edit"], "video_models": []},
    {"id": "apimart", "enabled": True, "primary": True,
     "image_models": ["flux-3-image", "seedream-5-5"], "video_models": ["seedance-2.5"]},
    {"id": "volcengine", "enabled": True, "primary": False,
     "image_models": ["doubao-seedream-5-0-pro-260628"], "video_models": []},
]


class BatchDefaultModelTests(unittest.TestCase):
    def test_primary_provider_wins_over_first_listed(self):
        with patch.object(main, "load_api_providers", new=lambda: [dict(p) for p in PROVIDERS]), \
             patch.object(main, "_agent_provider_ready", new=lambda provider: True), \
             patch.object(main, "load_settings", new=lambda: {}):
            model_id, source = main._agent_beat_default_media_model()
        self.assertEqual(model_id, "apimart::flux-3-image")
        self.assertEqual(source, "primary")

    def test_configured_default_in_settings_wins(self):
        with patch.object(main, "load_api_providers", new=lambda: [dict(p) for p in PROVIDERS]), \
             patch.object(main, "_agent_provider_ready", new=lambda provider: True), \
             patch.object(main, "load_settings", new=lambda: {"agent_image_model": "apimart::seedream-5-5"}):
            model_id, source = main._agent_beat_default_media_model()
        self.assertEqual(model_id, "apimart::seedream-5-5")
        self.assertEqual(source, "settings")

    def test_without_primary_uses_keyed_provider_not_first_listed(self):
        providers = [dict(p, primary=False) for p in PROVIDERS]
        ready = {"modelscope": False, "apimart": False, "volcengine": True}
        with patch.object(main, "load_api_providers", new=lambda: [dict(p) for p in providers]), \
             patch.object(main, "_agent_provider_ready", new=lambda provider: ready.get(provider.get("id"), False)), \
             patch.object(main, "load_settings", new=lambda: {}):
            model_id, source = main._agent_beat_default_media_model()
        self.assertEqual(model_id, "volcengine::doubao-seedream-5-0-pro-260628")
        self.assertEqual(source, "keyed")

    def test_no_usable_provider_returns_empty(self):
        with patch.object(main, "load_api_providers", new=lambda: []), \
             patch.object(main, "load_settings", new=lambda: {}):
            self.assertEqual(main._agent_beat_default_media_model(), ("", ""))

    def test_video_field_uses_video_models(self):
        with patch.object(main, "load_api_providers", new=lambda: [dict(p) for p in PROVIDERS]), \
             patch.object(main, "_agent_provider_ready", new=lambda provider: True), \
             patch.object(main, "load_settings", new=lambda: {}):
            model_id, source = main._agent_beat_batch_default_model("video")
        self.assertEqual(model_id, "apimart::seedance-2.5")
        self.assertEqual(source, "primary")


class BatchRunFlagTests(unittest.TestCase):
    def test_flag_carries_default_model_when_params_have_none(self):
        with patch.object(main, "load_api_providers", new=lambda: [dict(p) for p in PROVIDERS]), \
             patch.object(main, "_agent_provider_ready", new=lambda provider: True), \
             patch.object(main, "load_settings", new=lambda: {}):
            flag = main._agent_beat_batch_run_flag("image", {"model": "", "ratio": "1:1"})
        self.assertEqual(flag.get("model"), "apimart::flux-3-image")
        self.assertEqual(flag.get("modelSource"), "primary")
        self.assertTrue(flag.get("at"))

    def test_flag_keeps_explicit_model_untouched(self):
        with patch.object(main, "load_api_providers", new=lambda: [dict(p) for p in PROVIDERS]):
            flag = main._agent_beat_batch_run_flag("image", {"model": "apimart::seedream-5-5"})
        self.assertNotIn("model", flag)
        self.assertNotIn("modelSource", flag)


class BeatBatchGenerateNodeTests(unittest.TestCase):
    """batch_generate 落库的形状：params.model 留空（画布用户的默认模型优先）、agentRun 带后端默认模型。"""

    def _run(self):
        canvas = {"id": "c1", "kind": "classic", "nodes": [
            {"id": "img", "kind": "image", "type": "smart-image", "x": 0, "y": 0, "w": 240, "h": 240,
             "url": "/assets/input/p.png",
             "data": {"gen": {"title": "商品图", "prompt": "", "params": {"model": ""},
                              "hist": [{"url": "/assets/input/p.png"}], "hi": 0, "order": []}}},
        ], "connections": []}

        def mutate(_canvas_id, fn):
            fn(canvas)
            return canvas, None

        args = {"canvas_id": "c1", "beat": True, "media": "image", "rows": [["1", "主图"]],
                "columns": ["序号", "用途"], "common_prompt": "", "title": "批量",
                "settings": {}, "inputs": ["img"], "run": True, "input_modes": {}}
        with patch.object(main, "_agent_mutate_canvas", new=mutate), \
             patch.object(main, "_AGENT_BEAT_DEFER_GEN", new=main.contextvars.ContextVar("x", default=False)), \
             patch.object(main, "load_api_providers", new=lambda: [dict(p) for p in PROVIDERS]), \
             patch.object(main, "_agent_provider_ready", new=lambda provider: True), \
             patch.object(main, "load_settings", new=lambda: {}):
            result = main._agent_beat_batch_generate_run(args)
        return canvas, result

    def test_agent_run_flag_and_result_model(self):
        canvas, result = self._run()
        batch = [n for n in canvas["nodes"] if n.get("id") == result["node_id"]][0]
        self.assertEqual((batch.get("data", {}).get("gen") or {}).get("params", {}).get("model"), "")
        self.assertEqual(batch["data"]["agentRun"]["model"], "apimart::flux-3-image")
        self.assertEqual(batch["data"]["agentRun"]["modelSource"], "primary")
        self.assertEqual(result.get("model"), "apimart::flux-3-image")
        self.assertEqual(result.get("model_source"), "primary")
        self.assertIn("模型 apimart::flux-3-image", result.get("message") or "")


class MissingLocalReferenceTests(unittest.TestCase):
    """参考图是本机路径但文件不在素材目录时：出网前拦下并说清解析到哪个目录。"""

    def test_missing_asset_path_is_reported(self):
        with patch.object(main, "ASSETS_DIR", "/tmp/novai-definitely-not-here"):
            detail = main.missing_local_reference_detail([{"url": "/assets/uploads/nope.png"}])
        self.assertIn("在本机素材目录里找不到", detail)
        self.assertIn("/assets/uploads/nope.png", detail)

    def test_existing_local_file_passes(self):
        tmp = tempfile.mkdtemp(prefix="novai-assets-")
        os.makedirs(os.path.join(tmp, "uploads"))
        with open(os.path.join(tmp, "uploads", "ok.png"), "wb") as fh:
            fh.write(b"not-a-real-png")
        with patch.object(main, "ASSETS_DIR", tmp):
            self.assertEqual(main.missing_local_reference_detail([{"url": "/assets/uploads/ok.png"}]), "")

    def test_remote_and_data_urls_are_ignored(self):
        self.assertEqual(main.missing_local_reference_detail([
            {"url": "https://example.com/a.png"}, {"url": "data:image/png;base64,AAAA"}]), "")


class DoneRowLinesTests(unittest.TestCase):
    def test_rows_render_task_ids_and_errors(self):
        text = main._agent_beat_done_row_lines({"rows": [
            {"row": 1, "status": "completed", "taskId": "canvas_img_a"},
            {"row": 2, "status": "failed", "taskId": "canvas_img_b", "error": "请求过于频繁"},
        ]})
        self.assertIn("第 1 行；completed；task_id=canvas_img_a", text)
        self.assertIn("第 2 行；failed；task_id=canvas_img_b；原因：请求过于频繁", text)

    def test_missing_rows_is_empty(self):
        self.assertEqual(main._agent_beat_done_row_lines({}), "")


if __name__ == "__main__":
    unittest.main()
