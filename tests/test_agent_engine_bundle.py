# -*- coding: utf-8 -*-
"""组件分发：本地 HTTP 服务下载 / 校验 / 失败回落（不接公网）。"""
import http.server
import json
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_engine import bundle  # noqa: E402


class LocalServer:
    def __init__(self, directory):
        handler = lambda *args, **kwargs: http.server.SimpleHTTPRequestHandler(
            *args, directory=str(directory), **kwargs)
        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.port = self.httpd.server_address[1]

    def url(self, name):
        return "http://127.0.0.1:%d/%s" % (self.port, name)

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


class BundleTests(unittest.TestCase):

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="bundle-src-")
        self.binary = os.path.join(self.dir, "codex")
        with open(self.binary, "w", encoding="utf-8") as handle:
            handle.write("#!/bin/sh\necho fake-codex\n")
        os.chmod(self.binary, 0o755)
        self.raw = open(self.binary, "rb").read()
        self.sha = bundle._sha256(self.binary)
        self.server = LocalServer(self.dir)
        self.data_root = tempfile.mkdtemp(prefix="bundle-data-")
        self.platform = bundle.platform_key()

    def tearDown(self):
        self.server.close()

    def manifest(self, sha=None, url=None, platform=None):
        return {"format": 1, "version": "0.139.0", "files": [{
            "platform": platform or self.platform,
            "url": url or self.server.url("codex"),
            "sha256": sha or self.sha,
            "size": len(self.raw),
        }]}

    def test_download_and_verify_local_file(self):
        raw = json.dumps(self.manifest())
        manifest = bundle.parse_manifest(raw)
        result = bundle.ensure_component(self.data_root, manifest, platform_id=self.platform)
        self.assertTrue(result["ok"])
        self.assertTrue(result["downloaded"])
        self.assertTrue(os.path.isfile(result["path"]))
        self.assertTrue(os.access(result["path"], os.X_OK))
        self.assertEqual(open(result["path"], "rb").read(), self.raw)
        again = bundle.ensure_component(self.data_root, manifest, platform_id=self.platform)
        self.assertFalse(again["downloaded"], "已有组件应复用，不重复下载")

    def test_sha256_mismatch_leaves_no_component(self):
        manifest = self.manifest(sha="0" * 64)
        target = bundle.installed_bin(self.data_root, "0.139.0", self.platform)
        with self.assertRaises(bundle.BundleError) as ctx:
            bundle.ensure_component(self.data_root, manifest, platform_id=self.platform)
        self.assertEqual(ctx.exception.code, "sha256_mismatch")
        self.assertFalse(os.path.exists(target))

    def test_download_failure_keeps_legacy_usable(self):
        manifest = self.manifest(url=self.server.url("missing"))
        with self.assertRaises(bundle.BundleError) as ctx:
            bundle.ensure_component(self.data_root, manifest, platform_id=self.platform)
        self.assertEqual(ctx.exception.code, "download_failed")
        target = bundle.installed_bin(self.data_root, "0.139.0", self.platform)
        self.assertFalse(os.path.exists(target))

    def test_unsupported_platform(self):
        manifest = self.manifest()
        with self.assertRaises(bundle.BundleError) as ctx:
            bundle.ensure_component(self.data_root, manifest, platform_id="solaris-sparc")
        self.assertEqual(ctx.exception.code, "platform_unsupported")

    def test_manifest_validation(self):
        with self.assertRaises(bundle.BundleError):
            bundle.parse_manifest({"format": 2, "version": "1", "files": []})
        with self.assertRaises(bundle.BundleError):
            bundle.parse_manifest({"format": 1, "version": "", "files": []})
        with self.assertRaises(bundle.BundleError):
            bundle.parse_manifest({"format": 1, "version": "1", "files": [
                {"platform": "x", "url": "u", "sha256": "bad"}]})

    def test_download_manifest_from_local_server(self):
        with open(os.path.join(self.dir, "manifest.json"), "w", encoding="utf-8") as handle:
            json.dump(self.manifest(), handle)
        manifest = bundle.download_manifest(self.server.url("manifest.json"))
        self.assertEqual(manifest["version"], "0.139.0")
        self.assertEqual(manifest["files"][0]["platform"], self.platform)

    def test_macos_signature_check(self):
        fake = os.path.join(self.dir, "fake")
        open(fake, "w").close()

        class Result:
            def __init__(self, code):
                self.returncode = code
                self.stdout = b""
                self.stderr = b""

        if not sys.platform.startswith("darwin"):
            info = bundle.verify_macos_signature(fake)
            self.assertFalse(info["checked"])
            return
        good = bundle.verify_macos_signature(fake, runner=lambda *a, **k: Result(0))
        self.assertTrue(good["valid"])
        bad = bundle.verify_macos_signature(fake, runner=lambda *a, **k: Result(1))
        self.assertFalse(bad["valid"])
        with self.assertRaises(bundle.BundleError) as ctx:
            bundle.verify_macos_signature(fake, require=True, runner=lambda *a, **k: Result(1))
        self.assertEqual(ctx.exception.code, "signature_invalid")


if __name__ == "__main__":
    unittest.main()
