import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = tempfile.mkdtemp(prefix="novai-pixverse-test-")
if "main" not in sys.modules:
    os.environ.setdefault("NOVAI_DATA_DIR", _TMP)

import main
from server.integrations import pixverse


class PixverseClientTests(unittest.TestCase):
    def test_upload_voice_generate_and_poll_contract(self):
        calls = []

        def handler(request):
            calls.append(request)
            path = request.url.path
            if path == "/openapi/v2/media/upload":
                return httpx.Response(200, json={"ErrCode": 0, "Resp": {"media_id": 11, "media_type": "audio", "url": "https://media.example/a.wav"}})
            if path == "/openapi/v2/video/tts_speaker":
                return httpx.Response(200, json={"ErrCode": 0, "Resp": {"speaker_id": "speaker-test"}})
            if path == "/openapi/v2/video/lip_sync/generate":
                return httpx.Response(200, json={"ErrCode": 0, "Resp": {"video_id": 22, "credits": 4}})
            if path == "/openapi/v2/video/result/22":
                return httpx.Response(200, json={"ErrCode": 0, "Resp": {"status": 1, "url": "https://media.example/result.mp4"}})
            return httpx.Response(404, json={"ErrCode": 404, "ErrMsg": "not found"})

        async def run():
            transport = httpx.MockTransport(handler)
            async with httpx.AsyncClient(transport=transport) as client:
                uploaded = await pixverse.upload_media(client, pixverse.DEFAULT_BASE_URL, "key", file_url="https://example.com/a.wav")
                speaker = await pixverse.create_custom_voice(client, pixverse.DEFAULT_BASE_URL, "key", uploaded["media_id"])
                submitted = await pixverse.generate_lipsync(client, pixverse.DEFAULT_BASE_URL, "key", video_media_id=7,
                                                            speaker_id=speaker, script="new line")
                result = await pixverse.wait_for_video(client, pixverse.DEFAULT_BASE_URL, "key", 22, interval=0)
                return speaker, submitted, result

        speaker, submitted, result = asyncio.run(run())
        self.assertEqual(speaker, "speaker-test")
        self.assertEqual(pixverse._resp(submitted)["video_id"], 22)
        self.assertEqual(pixverse._resp(result)["url"], "https://media.example/result.mp4")
        self.assertEqual(len(calls), 4)
        self.assertEqual(calls[0].headers["API-KEY"], "key")
        self.assertIn("file_url=", calls[0].read().decode())


class PixverseCanvasTests(unittest.TestCase):
    def provider(self):
        return {"id": "pixverse", "name": "PixVerse", "base_url": pixverse.DEFAULT_BASE_URL, "protocol": "pixverse"}

    def test_lipsync_entry_is_closed_with_readable_message(self):
        payload = main.CanvasVideoRequest(prompt="new line", provider_id="pixverse", model="pixverse-lipsync",
                                         videos=["https://example.com/source.mp4"], voice_consent=True)
        with patch("server.integrations.pixverse.generate_lipsync", new=AsyncMock()) as generate:
            with self.assertRaises(main.HTTPException) as caught:
                asyncio.run(main.generate_pixverse_lipsync(payload, self.provider()))
        self.assertEqual(caught.exception.status_code, 400)
        self.assertIn("Shotpad 暂不提供让人物开口说话的视频功能", str(caught.exception.detail))
        generate.assert_not_awaited()

    def test_lipsync_entry_closed_even_with_audio_and_consent(self):
        payload = main.CanvasVideoRequest(prompt="new line", provider_id="pixverse", model="pixverse-lipsync",
                                         videos=["https://example.com/source.mp4"],
                                         audios=["https://example.com/voice.wav"], voice_consent=True)
        with self.assertRaises(main.HTTPException) as caught:
            asyncio.run(main.generate_pixverse_lipsync(payload, self.provider()))
        self.assertEqual(caught.exception.status_code, 400)
        self.assertIn("不提供让人物开口说话", str(caught.exception.detail))


class PixverseAgentAndPricingTests(unittest.TestCase):
    def test_lipsync_video_tool_is_removed(self):
        self.assertNotIn("lipsync_video", main.AGENT_TOOLS)
        self.assertNotIn("lipsync_video", main.AGENT_PLAN_GENERATION_TOOLS)
        self.assertFalse(hasattr(main, "_agent_tool_lipsync_video_validate"))
        self.assertFalse(hasattr(main, "_agent_tool_lipsync_video_run"))
        self.assertFalse(hasattr(main, "_agent_tool_lipsync_video_preview"))

    def test_official_per_second_pricing_is_not_fallback(self):
        from server.credits import pricing
        quote = pricing.estimate("video", "pixverse-lipsync", {"duration": 5}, provider="pixverse")
        self.assertFalse(quote["pricing_fallback"])
        self.assertEqual(quote["cost"], 20)
        self.assertEqual(quote["unit"], "per_second")


if __name__ == "__main__":
    unittest.main()
