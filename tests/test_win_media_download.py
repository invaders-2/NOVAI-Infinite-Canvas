#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Windows 端图片 / 视频 / 音频下载全链路修复（1207）的回归测试。

覆盖 4 项（全 mock，不发真实外网，数据目录用临时目录）：
  1) parse_windows_proxy_server：注册表 `https=host:port` 是 HTTP CONNECT 代理，必须拼成
     http:// 而不是 https://（否则 httpx 跟本地代理握手 TLS → WRONG_VERSION_NUMBER）；
     `http=…;https=…`、`socks=…` 与显式带协议头的写法保持正确；
  2) _replace_file_with_retry：前两次 PermissionError（杀软锁定 .part）第三次成功落盘，
     重试间隔 0.05 / 0.15s，仍失败（4 次）才抛给调用方；
  3) save_remote_audio_to_output 复用 media_download_client() 流式分块写 .part 再改名，
     正确识别 audio/x-wav / audio/mpeg / audio/mp4，且不留下临时文件；
  4) 音频拒绝 text/html / application/json 与网络异常时抛 HTTPException(502)（与基线契约一致），
     且 .part 临时文件不留残留；
  5) 两段式流式打包下载：prepare 落临时 zip（ZIP_STORED）并回 token，download-file 流它、响应后删包；
     过期 token / 跨账号 token 一律 404，全部条目失败给可读原因且不留残留。

跑法：
    python3 -m pytest tests/test_win_media_download.py -q
"""
from __future__ import annotations

import asyncio
import os
import shutil
import sys
import tempfile
import time
import unittest
import urllib.parse
import zipfile
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

_ROOT = Path(__file__).resolve().parents[1]
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

_TMP_DATA = tempfile.mkdtemp(prefix="novai-win-media-")
os.environ.setdefault("NOVAI_DATA_DIR", _TMP_DATA)
os.environ.pop("NOVAI_AUTH_ENABLED", None)
os.environ.pop("NOVAI_AUTH_DISABLED", None)

import main  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from server import net_proxy  # noqa: E402
from server.routes import assets  # noqa: E402


def tearDownModule():
    shutil.rmtree(_TMP_DATA, ignore_errors=True)


# ---------------------------------------------------------------------------
# 1) Windows 注册表 ProxyServer 解析
# ---------------------------------------------------------------------------
class WindowsProxyParseTest(unittest.TestCase):
    def test_https_key_maps_to_http_scheme(self):
        # 根因：https=host:port 指「HTTPS 流量走这个 HTTP 代理」，代理本身不是 TLS 端点
        self.assertEqual(net_proxy.parse_windows_proxy_server("https=127.0.0.1:7890"),
                         "http://127.0.0.1:7890")

    def test_http_and_https_pair_stays_http(self):
        self.assertEqual(
            net_proxy.parse_windows_proxy_server("http=127.0.0.1:7897;https=127.0.0.1:7897"),
            "http://127.0.0.1:7897",
        )

    def test_socks_key_uses_socks5h(self):
        self.assertEqual(net_proxy.parse_windows_proxy_server("socks=127.0.0.1:1080"),
                         "socks5h://127.0.0.1:1080")

    def test_explicit_scheme_in_value_is_respected(self):
        self.assertEqual(net_proxy.parse_windows_proxy_server("https=https://127.0.0.1:7890"),
                         "https://127.0.0.1:7890")

    def test_plain_host_port_and_empty_values(self):
        self.assertEqual(net_proxy.parse_windows_proxy_server("127.0.0.1:7890"), "http://127.0.0.1:7890")
        self.assertEqual(net_proxy.parse_windows_proxy_server("http://127.0.0.1:7890"), "http://127.0.0.1:7890")
        self.assertIsNone(net_proxy.parse_windows_proxy_server(""))
        self.assertIsNone(net_proxy.parse_windows_proxy_server("https=bad:port"))


# ---------------------------------------------------------------------------
# 2) 落盘改名重试（杀软短暂锁 .part）
# ---------------------------------------------------------------------------
class ReplaceFileRetryTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.mkdtemp(prefix="novai-replace-", dir=_TMP_DATA)
        self.addCleanup(shutil.rmtree, self.folder, True)
        self.src = os.path.join(self.folder, "clip.mp4.part")
        self.dst = os.path.join(self.folder, "clip.mp4")
        with open(self.src, "wb") as handle:
            handle.write(b"MEDIA-BYTES")

    def _run(self, failures):
        calls = {"n": 0}
        sleeps = []
        real_replace = os.replace

        def flaky_replace(src, dst):
            calls["n"] += 1
            if calls["n"] <= failures:
                raise PermissionError("file is locked by antivirus")
            real_replace(src, dst)

        async def fake_sleep(delay):
            sleeps.append(round(float(delay), 4))

        with patch.object(main.os, "replace", flaky_replace), \
                patch.object(main.asyncio, "sleep", fake_sleep):
            asyncio.run(main._replace_file_with_retry(self.src, self.dst))
        return calls["n"], sleeps

    def test_third_attempt_succeeds(self):
        attempts, sleeps = self._run(failures=2)
        self.assertEqual(attempts, 3)
        self.assertEqual(sleeps, [0.05, 0.15])
        self.assertFalse(os.path.exists(self.src), "临时文件应已被移走")
        with open(self.dst, "rb") as handle:
            self.assertEqual(handle.read(), b"MEDIA-BYTES")

    def test_gives_up_after_four_attempts(self):
        with self.assertRaises(PermissionError):
            self._run(failures=4)
        self.assertTrue(os.path.exists(self.src), "彻底失败时不能把原文件弄丢")


# ---------------------------------------------------------------------------
# 3) 音频流式落盘：连接池 + 分块 .part + 改名
# ---------------------------------------------------------------------------
class _FakeStreamResponse:
    """只实现流式接口，故意不提供 .content —— 回到整段读取就会 AttributeError。"""

    def __init__(self, owner, body, content_type):
        self._owner = owner
        self._body = body
        self.headers = {"Content-Type": content_type} if content_type else {}

    def raise_for_status(self):
        return None

    async def aiter_bytes(self, chunk_size=None):
        self._owner.chunk_sizes.append(chunk_size)
        size = int(chunk_size or 64 * 1024)
        for start in range(0, len(self._body), size):
            yield self._body[start:start + size]


class _FakeStreamCtx:
    def __init__(self, response):
        self._response = response

    async def __aenter__(self):
        return self._response

    async def __aexit__(self, *exc):
        return False


class _BrokenResponse:
    """写完首块后中断：验证半截 .part 会被清掉，且错误抛成 HTTPException。"""

    headers = {"Content-Type": "audio/mpeg"}

    def raise_for_status(self):
        return None

    async def aiter_bytes(self, chunk_size=None):
        yield b"ID3\x04" + b"\x05" * 1024
        raise RuntimeError("connection reset")


class FakeMediaClient:
    def __init__(self, body, content_type, fail=False):
        self.body = body
        self.content_type = content_type
        self.fail = fail
        self.calls = []
        self.chunk_sizes = []

    def stream(self, method, url, headers=None, timeout=None):
        self.calls.append({"method": method, "url": url, "headers": dict(headers or {})})
        if self.fail:
            raise RuntimeError("network down")
        return _FakeStreamCtx(_FakeStreamResponse(self, self.body, self.content_type))


def _output_dir():
    folder, _subdir = main.output_storage("output")
    os.makedirs(folder, exist_ok=True)
    return folder


def _stored_bytes(url):
    path = main.output_file_from_url(url)
    if not path or not os.path.exists(path):
        return None
    with open(path, "rb") as handle:
        return handle.read()


class AudioStreamingDownloadTest(unittest.TestCase):
    def _save(self, client, url):
        with patch.object(main, "media_download_client", lambda: client):
            return asyncio.run(main.save_remote_audio_to_output(url))

    def _assert_saved(self, saved, client, expected_ext, body):
        self.assertTrue(str(saved).startswith(("/output/", "/assets/output/")), saved)
        self.assertTrue(str(saved).lower().endswith(expected_ext), saved)
        self.assertEqual(_stored_bytes(saved), body)
        self.assertEqual(client.chunk_sizes, [main._MEDIA_AUDIO_CHUNK_SIZE])
        self.assertEqual(client.calls[0]["method"], "GET")
        self.assertIn("audio/*", client.calls[0]["headers"].get("Accept", ""))

    def test_wav_is_streamed_and_detected(self):
        body = b"RIFF" + b"\x01" * (300 * 1024)
        client = FakeMediaClient(body, "audio/x-wav")
        saved = self._save(client, "http://media.test/download?id=1")
        self._assert_saved(saved, client, ".wav", body)

    def test_mpeg_is_streamed(self):
        body = b"ID3\x04" + b"\x02" * (200 * 1024)
        client = FakeMediaClient(body, "audio/mpeg")
        saved = self._save(client, "http://media.test/a.mp3")
        self._assert_saved(saved, client, ".mp3", body)

    def test_mp4_audio_becomes_m4a_not_xm4a(self):
        body = b"\x00\x00\x00\x18ftypM4A " + b"\x03" * (200 * 1024)
        client = FakeMediaClient(body, "audio/mp4")
        saved = self._save(client, "http://media.test/a.m4a")
        self._assert_saved(saved, client, ".m4a", body)

    def test_no_part_file_left_behind(self):
        body = b"ID3\x04" + b"\x04" * 1024
        client = FakeMediaClient(body, "audio/mpeg")
        before = set(os.listdir(_output_dir()))
        self._save(client, "http://media.test/clean.mp3")
        leftovers = [name for name in set(os.listdir(_output_dir())) - before if name.endswith(".part")]
        self.assertEqual(leftovers, [])

    def test_html_and_json_are_rejected(self):
        for content_type in ("text/html; charset=utf-8", "application/json"):
            with self.subTest(content_type=content_type):
                url = "http://media.test/error" + str(abs(hash(content_type)))
                client = FakeMediaClient(b"<html>nope</html>", content_type)
                before = set(os.listdir(_output_dir()))
                with self.assertRaises(main.HTTPException) as caught:
                    self._save(client, url)
                self.assertEqual(caught.exception.status_code, 502)
                self.assertIn("保存音频失败", str(caught.exception.detail))
                added = set(os.listdir(_output_dir())) - before
                self.assertEqual(added, set(), "错误体不能落成音频文件")

    def test_network_failure_raises_and_leaves_no_part_file(self):
        url = "http://media.test/broken.wav"
        client = FakeMediaClient(b"", "audio/wav", fail=True)
        before = set(os.listdir(_output_dir()))
        with self.assertRaises(main.HTTPException) as caught:
            self._save(client, url)
        self.assertEqual(caught.exception.status_code, 502)
        added = set(os.listdir(_output_dir())) - before
        self.assertEqual(added, set())
        self.assertFalse([name for name in added if name.endswith(".part")])

    def test_failure_during_stream_removes_part_file(self):
        class BrokenBody(FakeMediaClient):
            def stream(self, method, url, headers=None, timeout=None):
                return _FakeStreamCtx(_BrokenResponse())

        url = "http://media.test/half.mp3"
        client = BrokenBody(b"", "audio/mpeg")
        before = set(os.listdir(_output_dir()))
        with self.assertRaises(main.HTTPException) as caught:
            self._save(client, url)
        self.assertEqual(caught.exception.status_code, 502)
        added = set(os.listdir(_output_dir())) - before
        self.assertFalse([name for name in added if name.endswith(".part")], added)


# ---------------------------------------------------------------------------
# 5) 两段式流式打包下载（prepare -> download-file）
# ---------------------------------------------------------------------------
def _write_output_media(name, body):
    folder, _subdir = main.output_storage("output")
    os.makedirs(folder, exist_ok=True)
    with open(os.path.join(folder, name), "wb") as handle:
        handle.write(body)
    return "/output/" + name


def _client():
    return TestClient(main.app)


class CanvasDownloadPrepareTest(unittest.TestCase):
    def test_local_items_and_token_download(self):
        image_url = _write_output_media("NOVAI-下载图.png", b"\x89PNG-test-bytes")
        video_url = _write_output_media("NOVAI-下载片段.mp4", b"\x00\x00\x00\x18ftypmp42")
        audio_url = _write_output_media("NOVAI-配音.mp3", b"ID3\x04test")
        client = _client()
        response = client.post("/api/canvas-assets/download-prepare", json={
            "filename": "NOVAI-打包-20261208",
            "items": [
                {"url": image_url, "name": "图片.png", "kind": "image"},
                {"url": video_url, "kind": "video"},
                {"url": audio_url, "name": "配音.mp3", "kind": "audio"},
                {"text": "这是说明文本", "name": "说明"},
            ],
        })
        self.assertEqual(response.status_code, 200, response.text)
        payload = response.json()
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["count"], 4)
        self.assertEqual(payload["failed"], [])
        self.assertEqual(payload["filename"], "NOVAI-打包-20261208.zip")
        self.assertTrue(payload["download_url"].startswith("/api/canvas-assets/download-file/"))
        token = payload["token"]
        zip_path = assets._DOWNLOAD_PACKAGES[token]["path"]
        self.assertTrue(os.path.isfile(zip_path))

        download = client.get(payload["download_url"])
        self.assertEqual(download.status_code, 200, download.text)
        self.assertEqual(download.headers["content-type"], "application/zip")
        disposition = download.headers["content-disposition"]
        self.assertIn("attachment", disposition)
        self.assertIn(urllib.parse.quote("NOVAI-打包-20261208.zip"), disposition)
        with zipfile.ZipFile(BytesIO(download.content)) as bundle:
            self.assertEqual(
                sorted(bundle.namelist()),
                sorted(["图片.png", "NOVAI-下载片段.mp4", "配音.mp3", "说明.md"]),
            )
            for info in bundle.infolist():
                self.assertEqual(info.compress_type, zipfile.ZIP_STORED)
            self.assertEqual(bundle.read("图片.png"), b"\x89PNG-test-bytes")
            self.assertEqual(bundle.read("说明.md").decode("utf-8"), "这是说明文本")
        self.assertNotIn(token, assets._DOWNLOAD_PACKAGES)
        self.assertFalse(os.path.exists(zip_path), "响应结束后临时 zip 必须删掉")
        self.assertFalse(os.path.isdir(os.path.dirname(zip_path)), "包的临时目录也要一起收掉")

    def test_expired_token_is_rejected(self):
        client = _client()
        response = client.post("/api/canvas-assets/download-prepare",
                               json={"items": [{"text": "过期内容", "name": "过期"}]})
        self.assertEqual(response.status_code, 200, response.text)
        token = response.json()["token"]
        with assets._DOWNLOAD_LOCK:
            assets._DOWNLOAD_PACKAGES[token]["expires_at"] = time.time() - 1
        download = client.get(f"/api/canvas-assets/download-file/{token}")
        self.assertEqual(download.status_code, 404)
        self.assertNotIn(token, assets._DOWNLOAD_PACKAGES)

    def test_token_belongs_to_owner(self):
        client = _client()
        with patch.object(assets, "_owner_id", return_value=1):
            response = client.post("/api/canvas-assets/download-prepare",
                                   json={"items": [{"text": "别人的包", "name": "私有"}]})
        self.assertEqual(response.status_code, 200, response.text)
        token = response.json()["token"]
        with patch.object(assets, "_owner_id", return_value=2):
            download = client.get(f"/api/canvas-assets/download-file/{token}")
        self.assertEqual(download.status_code, 404)
        self.assertIn(token, assets._DOWNLOAD_PACKAGES, "别人的 token 不能被这次请求销毁")
        with patch.object(assets, "_owner_id", return_value=1):
            own = client.get(f"/api/canvas-assets/download-file/{token}")
        self.assertEqual(own.status_code, 200, own.text)
        self.assertNotIn(token, assets._DOWNLOAD_PACKAGES)

    def test_all_items_failed_reports_reason_and_leaves_nothing(self):
        client = _client()
        base_dir = tempfile.mkdtemp(prefix="novai-download-test-", dir=_TMP_DATA)
        self.addCleanup(shutil.rmtree, base_dir, True)
        with patch.object(assets, "_download_temp_dir",
                          lambda: tempfile.mkdtemp(prefix="novai-download-", dir=base_dir)):
            response = client.post("/api/canvas-assets/download-prepare", json={
                "items": [
                    {"url": "/output/NOVAI-不存在-1.png", "name": "不存在.png"},
                    {"url": "/assets/output/NOVAI-不存在-2.mp4", "name": "也不存在.mp4"},
                ],
            })
        self.assertEqual(response.status_code, 404, response.text)
        detail = response.json()["detail"]
        self.assertIn("没有可下载的文件", detail)
        self.assertIn("不存在.png", detail)
        self.assertEqual(assets._DOWNLOAD_PACKAGES, {})
        self.assertEqual(os.listdir(base_dir), [], "失败时不能留下临时包")


class _FakeDownloadStreamResponse:
    """只实现流式接口：远程条目一旦回退成整段读取就会 AttributeError。"""

    def __init__(self, owner, body, content_type):
        self._owner = owner
        self._body = body
        self.headers = {"content-type": content_type}

    def raise_for_status(self):
        return None

    async def aiter_bytes(self, chunk_size=None):
        self._owner.chunk_sizes.append(chunk_size)
        size = int(chunk_size or 64 * 1024)
        for start in range(0, len(self._body), size):
            yield self._body[start:start + size]


class _FakeDownloadStreamCtx:
    def __init__(self, response):
        self._response = response

    async def __aenter__(self):
        return self._response

    async def __aexit__(self, *exc):
        return False


class _FakeDownloadClient:
    def __init__(self, routes):
        self.routes = routes
        self.calls = []
        self.chunk_sizes = []
        self.closed = False

    def stream(self, method, url, headers=None):
        self.calls.append({"method": method, "url": url})
        body, content_type = self.routes[url]
        return _FakeDownloadStreamCtx(_FakeDownloadStreamResponse(self, body, content_type))

    async def aclose(self):
        self.closed = True


class RemoteDownloadPackageTest(unittest.TestCase):
    def test_remote_media_enters_zip_and_html_fails_alone(self):
        image = b"\x89PNG\r\n\x1a\n" + b"\x01" * (300 * 1024)
        routes = {
            "http://media.test/NOVAI-remote.png": (image, "image/png"),
            "http://media.test/NOVAI-expired.html": (b"<html>expired</html>", "text/html"),
        }
        fake = _FakeDownloadClient(routes)
        client = _client()
        with patch.object(assets, "_download_client", lambda: fake):
            response = client.post("/api/canvas-assets/download-prepare", json={
                "items": [
                    {"url": "http://media.test/NOVAI-remote.png", "name": "远程图片.png"},
                    {"url": "http://media.test/NOVAI-expired.html", "name": "过期链接.png"},
                    {"text": "文本条目", "name": "备注"},
                ],
            })
        self.assertEqual(response.status_code, 200, response.text)
        payload = response.json()
        self.assertEqual(payload["count"], 2)
        self.assertEqual([item["name"] for item in payload["failed"]], ["过期链接.png"])
        self.assertIn("不是媒体文件", payload["failed"][0]["error"])
        self.assertEqual(fake.chunk_sizes, [assets._DOWNLOAD_CHUNK_BYTES])
        self.assertEqual(fake.calls[0]["method"], "GET")
        self.assertTrue(fake.closed)
        download = client.get(payload["download_url"])
        self.assertEqual(download.status_code, 200, download.text)
        with zipfile.ZipFile(BytesIO(download.content)) as bundle:
            self.assertEqual(sorted(bundle.namelist()), ["备注.md", "远程图片.png"])
            self.assertEqual(bundle.read("远程图片.png"), image)
        self.assertNotIn(payload["token"], assets._DOWNLOAD_PACKAGES)


if __name__ == "__main__":
    unittest.main()
