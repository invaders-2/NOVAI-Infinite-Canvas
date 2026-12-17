"""抠图双模式（2026-12-13）：云端默认可用，本地模型/组件按需下载。

守的行为：
- 云端 mode=api（默认）：取生成图 alpha 缩到原图尺寸、主体像素来自原图、落盘透明 PNG；
  有 cv2+numpy 走精修，没有（安装包）也必须用 PIL 兜底出同样的透明 PNG。
- 无 alpha / alpha 退化 / 全不透明 → 502 可读原因并退款；没有可用透明背景模型 → 400。
- 计费按 canvas_audio_split 的写法：start → settle（成功）/ refund（失败），params 只给 resolution + rows=1。
- mode=local：模型 + numpy/cv2/onnxruntime 齐即用（默认开，NOVAI_MATTING_LOCAL=0 硬关）；
  缺模型 / 缺组件分别给不同 400 文案。
- /api/matting/model/status|download|cancel 与 /api/split/deps* 路由已挂回。
- pydeps 安装跳过已装模块的 wheel（随包已有 numpy/scipy），下载总量只算实际要下的。
"""
import asyncio
import hashlib
import os
import sys
import tempfile
import types
import unittest
import unittest.mock
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
os.environ.setdefault("NOVAI_DATA_DIR", tempfile.mkdtemp(prefix="novai-matting-cloud-test-"))
import main
from server import pydeps
from PIL import Image


def run(coro):
    return asyncio.run(coro)


def seed_asset(subdir, image, prefix):
    """写真图到素材目录，返回可被 output_file_from_url 反解的 /assets/ URL。"""
    folder = os.path.join(main.ASSETS_DIR, subdir)
    os.makedirs(folder, exist_ok=True)
    name = "%s-%s.png" % (prefix, uuid.uuid4().hex[:10])
    image.save(os.path.join(folder, name), "PNG")
    return "/assets/%s/%s" % (subdir, name)


def generated_image(size=(64, 64), alpha="normal", mode="RGBA"):
    """生成图：alpha=normal 左上角透明、其余不透明（主体在中间）；none=全透明；rgb=无 alpha 通道。"""
    if mode == "RGB":
        return Image.new("RGB", size, (20, 200, 90))
    if alpha == "none":
        return Image.new("RGBA", size, (0, 0, 0, 0))
    image = Image.new("RGBA", size, (20, 200, 90, 255))
    if alpha == "normal":
        image.paste(Image.new("RGBA", (size[0] // 2, size[1] // 2), (0, 0, 0, 0)), (0, 0))
    return image


class FakeDownloadResponse:
    def __init__(self, payload, status_code=200):
        self.payload = payload
        self.status_code = status_code
        self.headers = {"Content-Length": str(len(payload))}

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def raise_for_status(self):
        return None

    def iter_content(self, chunk_size=1024):
        for start in range(0, len(self.payload), chunk_size):
            yield self.payload[start:start + chunk_size]


def small_spec(root, payload):
    return {"variant": "birefnet", "url": "https://example.invalid/model.onnx",
            "size": len(payload), "sha256": hashlib.sha256(payload).hexdigest(),
            "path": os.path.join(root, "birefnet_1024.onnx")}


class MattingDownloadRouteTests(unittest.TestCase):
    def test_download_routes_are_mounted(self):
        paths = [str(getattr(route, "path", "")) for route in main.app.routes]
        for path in ("/api/matting/model/status", "/api/matting/model/download",
                     "/api/matting/model/cancel"):
            self.assertIn(path, paths)

    def test_download_helpers_are_restored(self):
        self.assertTrue(hasattr(main, "_matting_download_spec"))
        self.assertTrue(hasattr(main, "_download_matting_model"))
        self.assertTrue(hasattr(main, "matting_model_status"))
        self.assertTrue(hasattr(main, "matting_model_download"))
        self.assertTrue(hasattr(main, "matting_model_cancel"))

    def test_download_spec_matches_public_model(self):
        spec = main._matting_download_spec()
        self.assertEqual(spec["variant"], "birefnet")
        self.assertEqual(spec["url"], "https://huggingface.co/onnx-community/BiRefNet-ONNX/resolve/main/onnx/model.onnx")
        self.assertEqual(spec["size"], 972666916)
        self.assertEqual(spec["sha256"], "58f621f00f5d756097615970a88a791584600dcf7c45b18a0a6267535a1ebd3c")
        self.assertTrue(spec["path"].endswith("birefnet_1024.onnx"))

    def test_status_reports_download_fields(self):
        body = run(main.matting_model_status())
        for key in ("downloaded", "downloading", "verifying", "progress", "downloaded_mb",
                    "total_mb", "model_size_mb", "speed_mbps", "eta_seconds", "attempt",
                    "retrying", "hint", "cancelled", "error", "runtime_ready", "available",
                    "load_error"):
            self.assertIn(key, body)
        self.assertEqual(body["model_size_mb"], 928)
        self.assertFalse(body["downloaded"])

    def test_download_writes_model_and_clears_session(self):
        payload = b"fake-birefnet-bytes" * 2048
        root = tempfile.mkdtemp(prefix="novai-matting-download-")
        spec = small_spec(root, payload)
        task_id = "test_matting_download"
        main._MODEL_DOWNLOAD_TASKS[task_id] = {"downloading": True, "progress": 0, "error": "",
                                               "done": False, "cancel": False, "downloaded": 0,
                                               "total": spec["size"]}
        self.addCleanup(lambda: main._MODEL_DOWNLOAD_TASKS.pop(task_id, None))
        with unittest.mock.patch.object(main, "_matting_download_spec", return_value=spec), \
                unittest.mock.patch("main.requests.get", return_value=FakeDownloadResponse(payload)), \
                unittest.mock.patch.object(main, "_MATTING_SESSION", object()):
            main._download_matting_model(task_id)
        with open(spec["path"], "rb") as fh:
            self.assertEqual(fh.read(), payload)
        task = main._MODEL_DOWNLOAD_TASKS[task_id]
        self.assertTrue(task["done"])
        self.assertEqual(task["progress"], 100)
        self.assertEqual(task["error"], "")
        self.assertIsNone(main._MATTING_SESSION)

    def test_download_rejects_corrupted_payload(self):
        payload = b"corrupted-model" * 1024
        root = tempfile.mkdtemp(prefix="novai-matting-corrupt-")
        spec = small_spec(root, payload)
        spec["sha256"] = "0" * 64
        task_id = "test_matting_corrupt"
        main._MODEL_DOWNLOAD_TASKS[task_id] = {"downloading": True, "progress": 0, "error": "",
                                               "done": False, "cancel": False, "downloaded": 0,
                                               "total": spec["size"]}
        self.addCleanup(lambda: main._MODEL_DOWNLOAD_TASKS.pop(task_id, None))
        with unittest.mock.patch.object(main, "_matting_download_spec", return_value=spec), \
                unittest.mock.patch("main.requests.get", return_value=FakeDownloadResponse(payload)):
            main._download_matting_model(task_id)
        self.assertFalse(os.path.exists(spec["path"]))
        self.assertIn("校验失败", main._MODEL_DOWNLOAD_TASKS[task_id]["error"])

    def test_download_route_starts_task_without_blocking(self):
        payload = b"fake-model"
        root = tempfile.mkdtemp(prefix="novai-matting-route-")
        spec = small_spec(root, payload)
        started = []

        class FakeThread:
            def __init__(self, target=None, args=(), daemon=None):
                self.args = args

            def start(self):
                started.append(self.args)

        self.addCleanup(lambda: main._MODEL_DOWNLOAD_TASKS.pop(main._MATTING_MODEL_TASK_ID, None))
        with unittest.mock.patch.object(main, "_matting_download_spec", return_value=spec), \
                unittest.mock.patch.object(main, "_matting_model_downloaded", return_value=False), \
                unittest.mock.patch.object(main, "Thread", FakeThread):
            body = run(main.matting_model_download())
        self.assertTrue(body["ok"])
        self.assertEqual(started, [(main._MATTING_MODEL_TASK_ID,)])
        self.assertTrue(main._MODEL_DOWNLOAD_TASKS[main._MATTING_MODEL_TASK_ID]["downloading"])

    def test_cancel_marks_running_task(self):
        task = {"downloading": True, "cancel": False}
        with unittest.mock.patch.dict(main._MODEL_DOWNLOAD_TASKS, {main._MATTING_MODEL_TASK_ID: task}):
            body = run(main.matting_model_cancel())
        self.assertTrue(body["ok"])
        self.assertTrue(task["cancel"])


class MattingLocalModeTests(unittest.TestCase):
    def payload(self, mode="local"):
        return main.ImageMattingRequest(url="/assets/input/test-c19.png", mode=mode)

    def fake_source(self):
        handle = tempfile.NamedTemporaryFile(suffix=".png", delete=False)
        handle.write(b"fake")
        handle.close()
        self.addCleanup(lambda: os.path.exists(handle.name) and os.remove(handle.name))
        return handle.name

    def test_local_mode_works_by_default(self):
        seen = {}

        def fake_run(src, out):
            seen["ran"] = True

        with unittest.mock.patch.dict(os.environ, {}, clear=False), \
                unittest.mock.patch.object(main, "output_file_from_url", return_value=self.fake_source()), \
                unittest.mock.patch.object(main, "_matting_preflight_error", return_value=""), \
                unittest.mock.patch.object(main, "run_image_matting", side_effect=fake_run):
            os.environ.pop("NOVAI_MATTING_LOCAL", None)
            result = run(main.image_matting(self.payload()))
        self.assertTrue(seen.get("ran"))
        self.assertTrue(result["url"].startswith("/assets/"))

    def test_local_mode_can_be_hard_disabled(self):
        with unittest.mock.patch.dict(os.environ, {"NOVAI_MATTING_LOCAL": "0"}), \
                unittest.mock.patch.object(main, "output_file_from_url", return_value=self.fake_source()):
            with self.assertRaises(main.HTTPException) as caught:
                run(main.image_matting(self.payload()))
        self.assertEqual(caught.exception.status_code, 400)
        self.assertIn("本地抠图已关闭", str(caught.exception.detail))

    def test_local_mode_missing_model_returns_400(self):
        with unittest.mock.patch.dict(os.environ, {}, clear=False), \
                unittest.mock.patch.object(main, "output_file_from_url", return_value=self.fake_source()), \
                unittest.mock.patch.object(main, "_matting_preflight_error",
                                           return_value=main._MATTING_MODEL_MISSING_DETAIL):
            os.environ.pop("NOVAI_MATTING_LOCAL", None)
            with self.assertRaises(main.HTTPException) as caught:
                run(main.image_matting(self.payload()))
        self.assertEqual(caught.exception.status_code, 400)
        self.assertIn("本地抠图模型未下载", str(caught.exception.detail))
        self.assertIn("928 MB", str(caught.exception.detail))

    def test_local_mode_missing_components_returns_400(self):
        with unittest.mock.patch.dict(os.environ, {}, clear=False), \
                unittest.mock.patch.object(main, "output_file_from_url", return_value=self.fake_source()), \
                unittest.mock.patch.object(main, "_matting_preflight_error",
                                           return_value=main._MATTING_COMPONENTS_MISSING_DETAIL):
            os.environ.pop("NOVAI_MATTING_LOCAL", None)
            with self.assertRaises(main.HTTPException) as caught:
                run(main.image_matting(self.payload()))
        self.assertEqual(caught.exception.status_code, 400)
        self.assertIn("本地抠图组件未安装", str(caught.exception.detail))

    def test_local_mode_does_not_build_session_on_event_loop(self):
        # 建会话（CoreML 首次编译）必须在线程里：接口层同步建会把整个后端卡住几十秒
        seen = {}

        def fake_run(src, out):
            seen["ran"] = True

        with unittest.mock.patch.dict(os.environ, {}, clear=False), \
                unittest.mock.patch.object(main, "output_file_from_url", return_value=self.fake_source()), \
                unittest.mock.patch.object(main, "_matting_preflight_error", return_value=""), \
                unittest.mock.patch.object(main, "run_image_matting", side_effect=fake_run), \
                unittest.mock.patch.object(main, "_matting_session",
                                           side_effect=AssertionError("会话只能在 to_thread 里建")):
            os.environ.pop("NOVAI_MATTING_LOCAL", None)
            result = run(main.image_matting(self.payload()))
        self.assertTrue(seen.get("ran"))
        self.assertTrue(result["url"].startswith("/assets/"))


class SplitDepsRouteTests(unittest.TestCase):
    def wheel(self, pkg, size):
        return {"filename": "%s-1.0-py3-none-any.whl" % pkg, "package": pkg,
                "version": "1.0", "size": size, "sha256": "0" * 64}

    def manifest(self):
        return {"python": "3.11", "platform": "darwin-arm64",
                "wheels": [self.wheel("numpy", 50 * 1048576),
                           self.wheel("scipy", 60 * 1048576),
                           self.wheel("opencv-python-headless", 30 * 1048576),
                           self.wheel("onnxruntime", 90 * 1048576),
                           self.wheel("protobuf", 2 * 1048576)]}

    def test_split_deps_routes_are_mounted(self):
        paths = [str(getattr(route, "path", "")) for route in main.app.routes]
        for path in ("/api/split/deps", "/api/split/deps/install", "/api/split/deps/status"):
            self.assertIn(path, paths)

    def test_status_skips_installed_packages_in_total(self):
        with unittest.mock.patch.object(pydeps, "load_manifest", return_value=self.manifest()), \
                unittest.mock.patch.object(pydeps, "_module_available",
                                           side_effect=lambda name: name in ("numpy", "scipy")):
            body = pydeps.status()
        self.assertEqual(body["installed"], ["numpy", "scipy"])
        self.assertEqual(body["missing"], ["cv2", "onnxruntime"])
        self.assertEqual(body["total_mb"], 122.0)
        filenames = [item["package"] for item in body["wheels"]]
        self.assertEqual(filenames, ["opencv-python-headless", "onnxruntime", "protobuf"])
        self.assertTrue(body["sources_ready"])
        self.assertIn("install", body)

    def test_install_worker_only_downloads_missing_packages(self):
        manifest = self.manifest()
        downloaded = []
        target = tempfile.mkdtemp(prefix="novai-pydeps-test-")

        def fake_download(item, dest_dir, sources, progress):
            downloaded.append(item["package"])
            return os.path.join(dest_dir, item["filename"])

        with unittest.mock.patch.object(pydeps, "_module_available",
                                        side_effect=lambda name: name in ("numpy", "scipy")), \
                unittest.mock.patch.object(pydeps, "extra_dir", return_value=target), \
                unittest.mock.patch.object(pydeps, "_download", side_effect=fake_download), \
                unittest.mock.patch.object(pydeps, "add_to_sys_path", return_value=True), \
                unittest.mock.patch.object(pydeps, "_verify_imports", return_value={}), \
                unittest.mock.patch.object(pydeps, "_frozen", return_value=False), \
                unittest.mock.patch.object(pydeps.subprocess, "run",
                                           return_value=types.SimpleNamespace(returncode=0,
                                                                              stdout="", stderr="")):
            pydeps._install_worker(manifest, {"base_url": "https://mirror.invalid",
                                             "allow_pypi": True, "index_base": "",
                                             "source": "mirror"}, pydeps._needed_wheels(manifest))
        self.assertEqual(downloaded, ["opencv-python-headless", "onnxruntime", "protobuf"])
        self.assertEqual(pydeps.install_state()["state"], "done")

    def test_ssl_context_uses_certifi_ca(self):
        import certifi
        seen = {}

        def fake_context(**kwargs):
            seen.update(kwargs)
            return "ctx"

        with unittest.mock.patch.object(pydeps.ssl, "create_default_context", side_effect=fake_context):
            self.assertEqual(pydeps._ssl_context(), "ctx")
        self.assertEqual(seen.get("cafile"), certifi.where())

    def test_wheel_lookup_passes_ssl_context(self):
        import json
        payload = json.dumps({"urls": [{"filename": "coloredlogs-15.0.1-py3-none-any.whl",
                                         "url": "https://files.pythonhosted.org/packages/x.whl"}]}).encode()

        class Response:
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

            def read(self):
                return payload

        context = object()
        item = {"filename": "coloredlogs-15.0.1-py3-none-any.whl",
                "package": "coloredlogs", "version": "15.0.1"}
        sources = {"base_url": "", "index_base": "https://pypi.org/pypi",
                   "allow_pypi": True, "source": "pypi"}
        with unittest.mock.patch.object(pydeps, "_ssl_context", return_value=context), \
                unittest.mock.patch.object(pydeps.urllib.request, "urlopen",
                                           return_value=Response()) as called:
            url = pydeps._wheel_url(item, sources)
        self.assertEqual(url, "https://files.pythonhosted.org/packages/x.whl")
        self.assertIs(called.call_args.kwargs.get("context"), context)

    def test_wheel_download_passes_ssl_context(self):
        body = b"wheel-test-bytes"

        class Response:
            def __init__(self):
                self.chunks = [body, b""]

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

            def read(self, size=-1):
                return self.chunks.pop(0) if self.chunks else b""

        context = object()
        item = {"filename": "x-1.0-py3-none-any.whl", "package": "x", "version": "1.0",
                "size": len(body), "sha256": hashlib.sha256(body).hexdigest()}
        sources = {"base_url": "https://mirror.invalid/wheels", "index_base": "",
                   "allow_pypi": True, "source": "mirror"}
        target = tempfile.mkdtemp(prefix="novai-pydeps-ssl-test-")
        with unittest.mock.patch.object(pydeps, "_ssl_context", return_value=context), \
                unittest.mock.patch.object(pydeps.urllib.request, "urlopen",
                                           return_value=Response()) as called:
            path = pydeps._download(item, target, sources, lambda n: None)
        self.assertEqual(path, os.path.join(target, item["filename"]))
        self.assertIs(called.call_args.kwargs.get("context"), context)
        with open(path, "rb") as handle:
            self.assertEqual(handle.read(), body)


class _CloudMattingBase(unittest.TestCase):
    provider = {"id": "apimart", "name": "APIMart", "enabled": True,
                "image_models": ["gemini-nano-banana-3"]}

    def setUp(self):
        self.calls = {"start": [], "settle": [], "refund": [], "build": []}
        self.addCleanup(unittest.mock.patch.stopall)

    def patch_cloud(self, generated, provider=None):
        async def fake_build(payload, *args, **kwargs):
            self.calls["build"].append(payload)
            return {"images": [generated], "provider_id": "apimart",
                    "model": getattr(payload, "model", ""), "raw_usage": None}

        chosen = provider or self.provider
        unittest.mock.patch.object(main, "member_provider",
                                   lambda provider="", default="apimart": "apimart").start()
        unittest.mock.patch.object(main, "get_api_provider",
                                   lambda provider_id="apimart": chosen).start()
        unittest.mock.patch.object(main, "build_online_image_result", fake_build).start()
        unittest.mock.patch.object(main, "credits_charge_start",
                                   side_effect=self._start).start()
        unittest.mock.patch.object(main, "credits_charge_settle",
                                   side_effect=self._settle).start()
        unittest.mock.patch.object(main, "credits_charge_refund",
                                   side_effect=self._refund).start()
        unittest.mock.patch.object(main, "credits_attach",
                                   side_effect=lambda result, credits: {**result, "credits": credits}
                                   if credits else result).start()

    def _start(self, *args, **kwargs):
        self.calls["start"].append({"args": args, "kwargs": kwargs})
        return {"id": 7}

    def _settle(self, charge, result=None, **kwargs):
        self.calls["settle"].append({"charge": charge, "result": result})
        return {"balance_after": 0}

    def _refund(self, charge, reason=""):
        self.calls["refund"].append({"charge": charge, "reason": reason})
        return {"balance_after": 18}

    def post(self, url):
        return run(main.image_matting(main.ImageMattingRequest(url=url)))


class MattingCloudModeTests(_CloudMattingBase):
    def test_cloud_matting_outputs_original_pixels_with_alpha(self):
        src_url = seed_asset("input", Image.new("RGB", (48, 32), (12, 34, 56)), "cloud-src")
        gen_url = seed_asset("output", generated_image((64, 64)), "online")
        self.patch_cloud(gen_url)

        body = self.post(src_url)

        self.assertTrue(body["url"].startswith("/assets/output/matting_"), body["url"])
        self.assertEqual(body["kind"], "image")
        self.assertEqual(body["mime"], "image/png")
        out_path = main.output_file_from_url(body["url"])
        self.assertTrue(out_path and os.path.isfile(out_path), body["url"])

        with Image.open(out_path) as out:
            self.assertEqual(out.mode, "RGBA")
            self.assertEqual(out.size, (48, 32))
            alpha = out.getchannel("A")
            self.assertEqual(alpha.getpixel((0, 0)), 0)
            self.assertEqual(alpha.getpixel((24, 16)), 255)
            # 主体像素来自原图（不是生成图的绿色）
            self.assertEqual(out.convert("RGBA").getpixel((24, 16))[:3], (12, 34, 56))

        self.assertEqual(len(self.calls["build"]), 1)
        request = self.calls["build"][0]
        self.assertEqual(request.provider_id, "apimart")
        self.assertEqual(request.model, "gemini-nano-banana-3")
        self.assertEqual(request.size, "auto")
        self.assertEqual(request.ratio, "auto")
        self.assertEqual(request.background, "transparent")
        self.assertEqual(request.n, 1)
        self.assertEqual(request.resolution, "1K")
        self.assertEqual(request.reference_images[0].url, src_url)

        self.assertEqual(len(self.calls["start"]), 1)
        kind, model, params = self.calls["start"][0]["args"]
        self.assertEqual(kind, "image")
        self.assertEqual(model, "gemini-nano-banana-3")
        self.assertEqual(params["resolution"], "1K")
        self.assertEqual(params["rows"], 1)
        self.assertNotIn("width", params)
        self.assertNotIn("height", params)
        self.assertEqual(self.calls["start"][0]["kwargs"].get("provider"), "apimart")
        self.assertEqual(len(self.calls["settle"]), 1)
        self.assertEqual(self.calls["refund"], [])
        self.assertIn("credits", body)

    @unittest.skipUnless(main._refine_deps_available(), "本机没有 cv2/numpy，精修路径不可用")
    def test_cloud_matting_uses_refiner_when_deps_available(self):
        src_url = seed_asset("input", Image.new("RGB", (48, 32), (12, 34, 56)), "cloud-refine-src")
        gen_url = seed_asset("output", generated_image((64, 64)), "online-refine")
        self.patch_cloud(gen_url)

        with unittest.mock.patch.object(main, "_refine_deps_available", return_value=True):
            body = self.post(src_url)

        out_path = main.output_file_from_url(body["url"])
        self.assertTrue(out_path and os.path.isfile(out_path), body["url"])
        with Image.open(out_path) as out:
            self.assertEqual(out.mode, "RGBA")
            self.assertEqual(out.size, (48, 32))
            alpha = out.getchannel("A")
            self.assertEqual(alpha.getpixel((0, 0)), 0)
            self.assertEqual(out.convert("RGBA").getpixel((40, 24))[:3], (12, 34, 56))

    def test_cloud_matting_pil_fallback_without_cv2(self):
        # 安装包没有 cv2/numpy：必须用 PIL 兜底，同样出「原图像素 + 模型轮廓」的透明 PNG
        src_url = seed_asset("input", Image.new("RGB", (48, 32), (12, 34, 56)), "cloud-pil-src")
        gen_url = seed_asset("output", generated_image((64, 64)), "online-pil")
        self.patch_cloud(gen_url)

        with unittest.mock.patch.object(main, "_refine_deps_available", return_value=False):
            body = self.post(src_url)

        out_path = main.output_file_from_url(body["url"])
        self.assertTrue(out_path and os.path.isfile(out_path), body["url"])
        with Image.open(out_path) as out:
            self.assertEqual(out.mode, "RGBA")
            self.assertEqual(out.size, (48, 32))
            alpha = out.getchannel("A")
            self.assertEqual(alpha.getpixel((0, 0)), 0)
            self.assertEqual(alpha.getpixel((40, 24)), 255)
            self.assertEqual(out.convert("RGBA").getpixel((40, 24))[:3], (12, 34, 56))

    def test_cloud_matting_uses_2k_for_large_source(self):
        src_url = seed_asset("input", Image.new("RGB", (1600, 900), (12, 34, 56)), "cloud-big-src")
        gen_url = seed_asset("output", generated_image((64, 36)), "online-big")
        self.patch_cloud(gen_url)

        self.post(src_url)

        self.assertEqual(self.calls["build"][0].resolution, "2K")
        self.assertEqual(self.calls["start"][0]["args"][2]["resolution"], "2K")

    def test_cloud_matting_without_alpha_returns_502_and_refunds(self):
        src_url = seed_asset("input", Image.new("RGB", (32, 24), (12, 34, 56)), "cloud-rgb-src")
        gen_url = seed_asset("output", generated_image((64, 64), mode="RGB"), "online-rgb")
        self.patch_cloud(gen_url)

        with self.assertRaises(main.HTTPException) as caught:
            self.post(src_url)

        self.assertEqual(caught.exception.status_code, 502)
        self.assertIn("透明背景", str(caught.exception.detail))
        self.assertEqual(len(self.calls["refund"]), 1)
        self.assertEqual(self.calls["refund"][0]["reason"], "matting_failed")
        self.assertEqual(self.calls["settle"], [])

    def test_cloud_matting_degenerate_alpha_returns_502_and_refunds(self):
        src_url = seed_asset("input", Image.new("RGB", (32, 24), (12, 34, 56)), "cloud-clear-src")
        gen_url = seed_asset("output", generated_image((64, 64), alpha="none"), "online-clear")
        self.patch_cloud(gen_url)

        with self.assertRaises(main.HTTPException) as caught:
            self.post(src_url)

        self.assertEqual(caught.exception.status_code, 502)
        self.assertIn("主体", str(caught.exception.detail))
        self.assertEqual(len(self.calls["refund"]), 1)
        self.assertEqual(self.calls["settle"], [])

    def test_cloud_matting_fully_opaque_alpha_returns_502_and_refunds(self):
        src_url = seed_asset("input", Image.new("RGB", (32, 24), (12, 34, 56)), "cloud-opaque-src")
        gen_url = seed_asset("output", Image.new("RGBA", (64, 64), (20, 200, 90, 255)), "online-opaque")
        self.patch_cloud(gen_url)

        with self.assertRaises(main.HTTPException) as caught:
            self.post(src_url)

        self.assertEqual(caught.exception.status_code, 502)
        self.assertIn("背景", str(caught.exception.detail))
        self.assertEqual(len(self.calls["refund"]), 1)
        self.assertEqual(self.calls["settle"], [])

    def test_cloud_matting_without_transparent_model_returns_400(self):
        src_url = seed_asset("input", Image.new("RGB", (32, 24), (12, 34, 56)), "cloud-nomodel-src")
        self.patch_cloud("/assets/output/unused.png",
                         provider={"id": "apimart", "name": "APIMart", "enabled": True,
                                   "image_models": ["seedream-5-0-pro"]})

        with self.assertRaises(main.HTTPException) as caught:
            self.post(src_url)

        self.assertEqual(caught.exception.status_code, 400)
        self.assertIn("gemini-nano-banana-3", str(caught.exception.detail))
        self.assertEqual(self.calls["build"], [])
        self.assertEqual(self.calls["start"], [])

    def test_model_missing_message_in_credits_mode_points_to_admin(self):
        provider = {"id": "apimart", "name": "APIMart",
                    "image_models": ["seedream-5-0-pro"]}
        with unittest.mock.patch.object(main.cloud_account, "is_credits_mode", return_value=True):
            with self.assertRaises(main.HTTPException) as caught:
                main._matting_cloud_model(provider)
        self.assertEqual(caught.exception.status_code, 400)
        self.assertIn("云端的抠图模型暂时不可用", str(caught.exception.detail))
        self.assertNotIn("API 设置", str(caught.exception.detail))

    def test_model_selection_prefers_nano_banana_then_native_background(self):
        provider = {"id": "apimart", "name": "APIMart",
                    "image_models": ["seedream-5-0-pro", "gemini-nano-banana-3"]}
        self.assertEqual(main._matting_cloud_model(provider), "gemini-nano-banana-3")
        provider = {"id": "apimart", "name": "APIMart",
                    "image_models": ["seedream-5-0-pro", "seedream-5-5"]}
        self.assertEqual(main._matting_cloud_model(provider), "seedream-5-5")


if __name__ == "__main__":
    unittest.main()
