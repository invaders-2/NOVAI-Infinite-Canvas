"""视频提示词 4000 字符上限放开：默认 20 万，只保留一道防超长 body 的技术安全线。

覆盖：
  1. 5000 / 100000 字符的提示词能通过 CanvasVideoRequest 校验（原来的 4000 上限已放开）；
  2. 200001 字符仍被拒，friendly_validation_error 输出新的后端上限 200000；
  3. 默认值 >= 100000（防止以后被人改回小值）；
  4. HTTP 层：POST /api/canvas-video 带 5000 字符 prompt 不是 422，响应里没有「提示词过长」。
"""
import os
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT))
os.environ.setdefault("NOVAI_DATA_DIR", tempfile.mkdtemp(prefix="novai-video-prompt-test-"))

import main  # noqa: E402
from pydantic import ValidationError  # noqa: E402


class CanvasVideoPromptLimitTests(unittest.TestCase):
    def test_5000_chars_accepted(self):
        payload = main.CanvasVideoRequest(prompt="视" * 5000)
        self.assertEqual(len(payload.prompt), 5000)

    def test_100000_chars_accepted(self):
        payload = main.CanvasVideoRequest(prompt="x" * 100000)
        self.assertEqual(len(payload.prompt), 100000)

    def test_200001_chars_rejected_with_friendly_message(self):
        with self.assertRaises(ValidationError) as caught:
            main.CanvasVideoRequest(prompt="x" * 200001)
        message = main.friendly_validation_error(caught.exception.errors())
        self.assertIn("提示词过长", message)
        self.assertIn("当前内容超过后端上限 200000 个字符", message)

    def test_default_limit_is_at_least_100000(self):
        self.assertGreaterEqual(main.VIDEO_PROMPT_MAX_LENGTH, 100000)


class CanvasVideoHttpTests(unittest.TestCase):
    def test_5000_chars_passes_http_validation(self):
        from fastapi.testclient import TestClient

        async def fake_run(task_id, payload):
            return {"videos": ["/assets/output/fake.mp4"]}

        with unittest.mock.patch.object(main, "member_provider", side_effect=lambda pid: pid), \
             unittest.mock.patch.object(main, "get_api_provider", return_value=None), \
             unittest.mock.patch.object(main, "credits_charge_start", return_value=None), \
             unittest.mock.patch.object(main, "task_create", return_value={"id": "vpcap-task"}), \
             unittest.mock.patch.object(main, "task_set_status"), \
             unittest.mock.patch.object(main, "task_get", return_value={}), \
             unittest.mock.patch.object(main, "credits_attach", side_effect=lambda result, credits: result), \
             unittest.mock.patch.object(main, "run_canvas_video_task", side_effect=fake_run):
            client = TestClient(main.app)
            response = client.post("/api/canvas-video", json={"prompt": "x" * 5000})
        self.assertNotEqual(response.status_code, 422, response.text)
        self.assertNotIn("提示词过长", response.text)
        self.assertEqual(response.status_code, 200, response.text)


if __name__ == "__main__":
    unittest.main()
