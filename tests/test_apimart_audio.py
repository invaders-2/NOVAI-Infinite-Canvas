"""画布音频节点（POST /api/canvas-audio）：提交体映射 / 任务 URL / 结果解析（纯函数）。"""
from types import SimpleNamespace
import re
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import main


def payload(**kw):
    base = dict(provider_id="apimart", model="suno", prompt="", custom=False, instrumental=False,
                title="", style="", duration=None, bpm=None, length=None, audio_format="")
    base.update(kw)
    return SimpleNamespace(**base)


class ApimartAudioSubmitBodyTests(unittest.TestCase):

    def test_suno_custom_lyrics(self):
        body = main.apimart_audio_submit_body("suno", payload(prompt="[verse] 歌词", custom=True,
                                                              title="歌名", style="pop", duration=30, audio_format="mp3"))
        self.assertEqual(body["model"], "suno")
        self.assertEqual(body["version"], main.APIMART_SUNO_VERSION)
        self.assertIs(body["custom"], True)
        self.assertEqual(body["prompt"], "[verse] 歌词")
        self.assertEqual(body["title"], "歌名")
        self.assertEqual(body["style"], "pop")
        self.assertEqual(body["duration"], 30)
        self.assertEqual(body["audio_format"], "mp3")
        self.assertNotIn("instrumental", body)

    def test_suno_minimal_body(self):
        body = main.apimart_audio_submit_body("suno-v6", payload(prompt="轻快的钢琴"))
        self.assertEqual(body, {"model": "suno", "version": main.APIMART_SUNO_VERSION, "custom": False, "prompt": "轻快的钢琴"})

    def test_flowmusic_mapping(self):
        body = main.apimart_audio_submit_body("flowmusic", payload(prompt="lofi 鼓点", title="夜色", bpm=90, length=60))
        self.assertEqual(body, {"model": "flowmusic", "sound_prompt": "lofi 鼓点", "title": "夜色", "bpm": 90, "length": 60})

    def test_unknown_audio_model_fallback(self):
        body = main.apimart_audio_submit_body("some-music-model", payload(prompt="hello", title="T"))
        self.assertEqual(body, {"model": "some-music-model", "prompt": "hello", "title": "T"})

    def test_suno_new_protocol_fields_pass_through(self):
        body = main.apimart_audio_submit_body("suno", payload(
            prompt="x", custom=True, version="v6.1-wild", max_mode=True, variety="high",
            negative_tags="metal", vocal_gender="Female", style_weight=0.6,
            weirdness_constraint=0.3, audio_weight=0, auto_lyrics=False, persona_id="p1"))
        self.assertEqual(body["version"], "v6.1-wild")
        self.assertIs(body["max_mode"], True)
        self.assertEqual(body["variety"], "high")
        self.assertEqual(body["negative_tags"], "metal")
        self.assertEqual(body["vocal_gender"], "Female")
        self.assertEqual(body["style_weight"], 0.6)
        self.assertEqual(body["weirdness_constraint"], 0.3)
        self.assertEqual(body["audio_weight"], 0.0)  # 0 是合法权重，不能当空值丢
        self.assertIs(body["auto_lyrics"], False)
        self.assertEqual(body["persona_id"], "p1")

    def test_suno_custom_model_id_excludes_version(self):
        body = main.apimart_audio_submit_body("suno", payload(prompt="x", custom_model_id="cm-123", version="v6.1"))
        self.assertEqual(body["custom_model_id"], "cm-123")
        self.assertNotIn("version", body)

    def test_flowmusic_version_passes_through(self):
        body = main.apimart_audio_submit_body("flowmusic", payload(prompt="x", version="lyria-4"))
        self.assertEqual(body["version"], "lyria-4")


class ProviderAudioModelsTests(unittest.TestCase):

    def test_normalize_provider_keeps_audio_models(self):
        provider = main.normalize_provider({"id": "apimart-x", "name": "APIMart X",
                                            "base_url": "https://api.apib.ai", "audio_models": [" suno ", "suno", "flowmusic"]})
        self.assertEqual(provider["audio_models"], ["suno", "flowmusic"])

    def test_public_provider_exposes_audio_models(self):
        item = main.public_provider({"id": "apimart-x", "name": "APIMart X", "audio_models": ["suno"]})
        self.assertEqual(item["audio_models"], ["suno"])
        self.assertEqual(main.public_provider({"id": "apimart-x", "name": "APIMart X"})["audio_models"], [])


class ApimartAudioUrlTests(unittest.TestCase):

    def test_music_url_dedupes_v1(self):
        self.assertEqual(main.apimart_music_url("https://api.apib.ai", "/music/generations"),
                         "https://api.apib.ai/v1/music/generations")
        self.assertEqual(main.apimart_music_url("https://api.apib.ai/v1", "/music/generations"),
                         "https://api.apib.ai/v1/music/generations")
        self.assertEqual(main.apimart_music_task_url("https://api.apib.ai/v1", "task_1"),
                         "https://api.apib.ai/v1/music/tasks/task_1?language=zh")

    def test_task_id_from_list_or_dict(self):
        self.assertEqual(main.apimart_music_task_id({"code": 200, "data": [{"task_id": "t1"}]}), "t1")
        self.assertEqual(main.apimart_music_task_id({"data": {"task_id": "t2"}}), "t2")
        self.assertEqual(main.apimart_music_task_id({"task_id": "t3"}), "t3")
        self.assertEqual(main.apimart_music_task_id({"data": []}), "")

    def test_audio_urls_compatible_keys(self):
        raw = {"data": {"result": {"music": [
            {"audio_url": "https://x/a.mp3"},
            {"wav_url": "https://x/b.wav"},
            {"url": ["https://x/c.m4a"]},
            {"audioUrl": "https://x/d.mp3"},
            {"audio_url": "not-a-url"},
        ]}}}
        self.assertEqual(main.apimart_music_audio_urls(raw),
                         ["https://x/a.mp3", "https://x/b.wav", "https://x/c.m4a", "https://x/d.mp3"])

    def test_title_priority(self):
        raw = {"data": {"result": {"music": [{"title": "上游标题", "audio_url": "https://x/a.mp3"}]}}}
        self.assertEqual(main.apimart_music_title(raw, payload(title="用户标题")), "上游标题")
        self.assertEqual(main.apimart_music_title({}, payload(title="用户标题")), "用户标题")
        self.assertEqual(main.apimart_music_title({}, payload()), "Audio")

    def test_untitled_placeholder_is_not_used(self):
        raw = {"data": {"result": {"music": [{"title": "Untitled", "audio_url": "https://x/a.mp3"}]}}}
        self.assertEqual(main.apimart_music_title(raw, payload(title="用户标题")), "用户标题")
        self.assertEqual(main.apimart_music_title(raw, payload()), "Audio")
        self.assertEqual(
            main.apimart_music_title({"data": {"result": {"music": [{"title": " untitled ", "audio_url": "https://x/a.mp3"}]}}},
                                     payload()),
            "Audio")

    def test_cost_fields_only_when_present(self):
        raw = {"data": {"status": "completed", "cost": 0.0123, "credits_cost": 0.123,
                        "result": {"music": [{"audio_url": "https://x/a.mp3"}]}}}
        self.assertEqual(main.apimart_music_cost(raw), {"cost": 0.0123, "credits_cost": 0.123})
        self.assertEqual(main.apimart_music_cost({"data": {"status": "completed"}}), {})
        self.assertEqual(main.apimart_music_cost({}), {})


class SeedAudio15Tests(unittest.TestCase):

    def test_submit_body_generate_passes_all_supported_fields(self):
        body = main.apimart_seed_audio_submit_body(payload(
            model="seed-audio-1.5", prompt="发一段音效", task_type="generate",
            audio_urls=["https://x/a.wav"], output_format="ogg_opus", include=["subtitles.srt"],
            watermark=True, audio_config={"speech_rate": 10}))
        self.assertEqual(body["model"], "seed-audio-1.5")
        self.assertEqual(body["task_type"], "generate")
        self.assertEqual(body["prompt"], "发一段音效")
        self.assertEqual(body["audio_urls"], ["https://x/a.wav"])
        self.assertEqual(body["output_format"], "ogg_opus")
        self.assertEqual(body["include"], ["subtitles.srt"])
        self.assertIs(body["watermark"], True)
        self.assertEqual(body["audio_config"], {"speech_rate": 10})

    def test_submit_body_separate_keeps_prompt_and_audio(self):
        body = main.apimart_seed_audio_submit_body(payload(
            model="seed-audio-1.5", prompt="拆成人声和伴奏", task_type="separate",
            audio_urls=["https://x/mix.wav"]))
        self.assertEqual(body["task_type"], "separate")
        self.assertEqual(body["prompt"], "拆成人声和伴奏")

    def test_submit_body_dubbing_omits_prompt_and_needs_target_language(self):
        body = main.apimart_seed_audio_submit_body(payload(
            model="seed-audio-1.5", prompt="不该发出去", task_type="dubbing",
            video_urls=["https://x/talk.mp4"], dubbing_config={"target_language": "en"}))
        self.assertEqual(body["task_type"], "dubbing")
        self.assertNotIn("prompt", body)
        self.assertEqual(body["dubbing_config"], {"target_language": "en"})
        with self.assertRaises(main.HTTPException):
            main.apimart_seed_audio_submit_body(payload(task_type="dubbing", video_urls=["https://x/talk.mp4"]))

    def test_invalid_task_type_and_format_are_400(self):
        with self.assertRaises(main.HTTPException):
            main.apimart_seed_audio_submit_body(payload(task_type="nope"))
        with self.assertRaises(main.HTTPException):
            main.apimart_seed_audio_submit_body(payload(output_format="exe"))

    def test_task_url_uses_generic_tasks_path(self):
        self.assertEqual(main.apimart_seed_audio_task_url("https://api.apib.ai/v1", "task_sa"),
                         "https://api.apib.ai/v1/tasks/task_sa?language=zh")

    def test_result_urls_from_audios_url_list_and_items(self):
        raw = {"code": 200, "data": {"status": "completed", "duration_ms": 12345, "result": {
            "audios": [{"url": ["https://x/a.mp3", "https://x/b.mp3"],
                         "items": [{"url": "https://x/c.mp3", "type": "speaker"}]}],
            "dubbed_video": {"url": "https://x/v.mp4"}}}}
        self.assertEqual(main.apimart_seed_audio_urls(raw),
                         ["https://x/a.mp3", "https://x/b.mp3", "https://x/c.mp3"])
        self.assertEqual(main.apimart_seed_audio_duration_seconds(raw), 12.345)

    def test_caps_lookup_uses_normalized_model_name_and_kinds_do_not_look_like_tts(self):
        provider = {"id": "novai-cloud", "protocol": "apimart", "base_url": "https://api.novai.site"}
        caps = main.apimart_audio_model_caps(provider, "seed-audio-1.5")
        self.assertIsNotNone(caps)
        kinds = caps["kinds"]
        self.assertIn("音频生成", kinds)
        self.assertIn("音频分轨", kinds)
        self.assertIn("视频翻配", kinds)
        for kind in kinds:
            self.assertIsNone(re.search(r"tts|speech|配音|voice", kind, re.I))


class ApimartAudioSourceTests(unittest.TestCase):

    def test_route_and_contract_fields(self):
        source = Path(main.__file__).read_text(encoding="utf-8")
        self.assertIn('@app.post("/api/canvas-audio")', source)
        self.assertIn("async def generate_canvas_audio(payload: CanvasAudioRequest)", source)
        self.assertIn('"/music/generations"', source)
        self.assertIn('"canvas_meta": {"node_type": "audio", "title": title, "media_url": first, "auto_place": True},', source)
        self.assertIn("APIMART_MUSIC_FIRST_DELAY = 3.0", source)
        self.assertIn("APIMART_MUSIC_POLL_INTERVAL = 5.0", source)
        self.assertIn("APIMART_MUSIC_TIMEOUT = 900.0", source)
        self.assertIn("APIMART_MUSIC_PLACEHOLDER_TITLES", source)
        self.assertIn('detail=f"请求音频接口失败：{type(exc).__name__}: {exc}"', source)
        self.assertIn("response.update(cost)", source)


if __name__ == "__main__":
    unittest.main()
