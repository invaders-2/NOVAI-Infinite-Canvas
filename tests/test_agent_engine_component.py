# -*- coding: utf-8 -*-
"""Codex 组件按需下载：清单解析、下载校验、安全解压、复用与回落。

全部走本机 HTTP 服务（127.0.0.1:0），不联网、不执行任何下载内容。
"""
import contextlib
import hashlib
import io
import json
import os
import stat
import sys
import tarfile
import tempfile
import threading
import unittest
import zipfile
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_engine import component  # noqa: E402
from server.agent_engine import config as engine_config  # noqa: E402

PAYLOAD = b"\xcf\xfa\xed\xfe-fake-codex-binary-for-tests\n" * 4


class _QuietHandler(SimpleHTTPRequestHandler):

    def log_message(self, *args):  # 测试输出不要被访问日志淹没
        pass

    def do_GET(self):
        self.server.hits[self.path] = self.server.hits.get(self.path, 0) + 1
        return SimpleHTTPRequestHandler.do_GET(self)


def _build_tar_gz(path, members):
    """members: [{'name','data','mode','type':'file'|'symlink','linkname'}]"""
    with tarfile.open(path, "w:gz") as tar:
        for item in members:
            info = tarfile.TarInfo(item["name"])
            if item.get("type") == "symlink":
                info.type = tarfile.SYMTYPE
                info.linkname = item.get("linkname") or "/etc/passwd"
                info.mode = 0o777
                tar.addfile(info)
                continue
            data = item.get("data") or b""
            info.size = len(data)
            info.mode = int(item.get("mode", 0o644))
            tar.addfile(info, io.BytesIO(data))


def _build_zip(path, members):
    with zipfile.ZipFile(path, "w") as archive:
        for item in members:
            info = zipfile.ZipInfo(item["name"])
            info.external_attr = int(item.get("mode", 0o644)) << 16
            archive.writestr(info, item.get("data") or b"")


def _sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


# 测试用固定 PAYLOAD 冒充三平台二进制；组件写死值在 _ServerMixin.setUp 里临时换成它，
# 真实写死值由 PinnedArtifactTests 用常量断言单独核对（不联网、不下载 200MB）。
FIXTURE_ARTIFACT = {"sha256": _sha256_bytes(PAYLOAD), "size": len(PAYLOAD)}

# 2026-11-28 本机实测（npm 包 @openai/codex@0.139.0-<平台> 的 vendor 二进制）：
#   npm pack @openai/codex@0.139.0-<平台>
#   tar -xzf <tgz>; shasum -a 256 vendor/<triple>/bin/codex(.exe); wc -c <bin>
# 原始输出见 docs/交付三-2-C补丁-1128.md；这里只做常量断言，不联网。
NPM_MEASURED_ARTIFACTS = {
    "darwin-arm64": ("c6ede9ef9b672ef5a99384e507bec5476cbb60934c03f19cbd0355d9fdd83915",
                     212170720),
    "darwin-x64": ("185ba5d0277e8b10f1af4d8cf26f0ee2c34df16318351755a592c2410b12ab26",
                   238873392),
    "win32-x64": ("77a84f8078400467ade4301d827b8bcea2d29b6838c9cd162bf3573b7ef97e10",
                  278610224),
}


class _ServerMixin(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        cls.www = tempfile.mkdtemp(prefix="codex-www-")
        cls.hits = {}
        handler = partial(_QuietHandler, directory=cls.www)
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        cls.httpd.hits = cls.hits
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()
        cls.base = "http://127.0.0.1:%d" % cls.httpd.server_address[1]

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.thread.join(timeout=5)

    def setUp(self):
        self.data_root = tempfile.mkdtemp(prefix="codex-data-")
        self.hits.clear()
        patcher = mock.patch.dict(component.COMPONENT_ARTIFACTS,
                                  dict((key, dict(FIXTURE_ARTIFACT))
                                       for key in component.SUPPORTED_PLATFORMS))
        patcher.start()
        self.addCleanup(patcher.stop)

    def tearDown(self):
        import shutil
        shutil.rmtree(self.data_root, ignore_errors=True)

    def _serve(self, name, content):
        path = os.path.join(self.www, name)
        with open(path, "wb") as handle:
            handle.write(content)
        return self.base + "/" + name, len(content), _sha256_bytes(content)

    def _manifest(self, name, files, version=None):
        doc = {"version": version or component.CODEX_COMPONENT_VERSION, "files": files}
        path = os.path.join(self.www, name)
        with open(path, "w", encoding="utf-8") as handle:
            json.dump(doc, handle)
        return self.base + "/" + name

    def _entry(self, archive_name, payload, platform_key="darwin-arm64", size=None, sha=None):
        url, _archive_size, _archive_sha = self._serve(archive_name, payload)
        pinned = component.COMPONENT_ARTIFACTS[platform_key]
        return {"platform": platform_key, "url": url,
                "sha256": sha if sha is not None else pinned["sha256"],
                "size": size if size is not None else pinned["size"]}


class PlatformTests(unittest.TestCase):

    def test_supported_platforms(self):
        self.assertEqual(component.current_platform("darwin", "arm64"), "darwin-arm64")
        self.assertEqual(component.current_platform("darwin", "aarch64"), "darwin-arm64")
        self.assertEqual(component.current_platform("darwin", "x86_64"), "darwin-x64")
        self.assertEqual(component.current_platform("win32", "AMD64"), "win32-x64")
        self.assertEqual(component.current_platform("linux", "x86_64"), "")
        self.assertEqual(component.current_platform("win32", "arm64"), "")

    def test_binary_names(self):
        self.assertEqual(component.codex_binary_name("darwin-arm64"), "novai-agent")
        self.assertEqual(component.codex_binary_name("win32-x64"), "novai-agent.exe")

    def test_local_machine_is_supported(self):
        # Linux 等不在支持范围的机器跳过（CI 是 ubuntu-latest，不能因此判红）
        if not component.current_platform():
            self.skipTest("当前系统不在组件支持范围")
        self.assertIn(component.current_platform(), component.SUPPORTED_PLATFORMS)


class PinnedArtifactTests(unittest.TestCase):
    """三平台哈希/size 写死在代码里：清单只给地址，哈希以代码为准。"""

    def test_version_is_locked(self):
        # 0.139.0-r2：r2 只是重新打包的修订号；下面的 NPM_MEASURED_ARTIFACTS 仍是同一份二进制哈希
        self.assertEqual(component.CODEX_COMPONENT_VERSION, "0.139.0-r2")
        # PATH 门槛用的是二进制真实版本，不能跟着组件落盘版本一起升
        self.assertEqual(component.CODEX_UPSTREAM_VERSION, "0.139.0")

    def test_pinned_table_covers_supported_platforms(self):
        self.assertEqual(sorted(component.COMPONENT_ARTIFACTS),
                         sorted(component.SUPPORTED_PLATFORMS))

    def test_pinned_values_match_npm_binaries(self):
        for key, (sha256, size) in NPM_MEASURED_ARTIFACTS.items():
            row = component.COMPONENT_ARTIFACTS[key]
            self.assertEqual(row["sha256"], sha256, key)
            self.assertEqual(row["size"], size, key)

    def test_unknown_platform_has_no_pinned_hash(self):
        with self.assertRaises(component.ComponentError) as raised:
            component.artifact_spec("linux-x64")
        self.assertEqual(raised.exception.code, "platform_unsupported")

    def test_component_names_and_notice_asset(self):
        self.assertEqual(component.COMPONENT_NAME, "novai-agent")
        self.assertEqual(component.NOTICES_DIRNAME, "THIRD_PARTY_NOTICES")
        self.assertEqual(component.LICENSE_FILE_NAME, "novai-agent-LICENSE.txt")
        self.assertEqual(component.NOTICE_FILE_NAME, "novai-agent-NOTICE.txt")
        header = component.NOTICE_FALLBACK_HEADER
        self.assertTrue(header.startswith("Shotpad agent 组件 第三方开源声明"), header[:60])
        for needle in ("OpenAI", "Apache License 2.0", "https://github.com/openai/codex"):
            self.assertIn(needle, header)

    def test_written_notice_uses_new_header_and_license_path(self):
        import shutil
        dest = tempfile.mkdtemp(prefix="codex-notice-")
        self.addCleanup(shutil.rmtree, dest, True)
        path = component._write_notice(dest, {"version": component.CODEX_COMPONENT_VERSION})
        self.assertEqual(os.path.dirname(path), os.path.join(dest, "THIRD_PARTY_NOTICES"))
        self.assertTrue(path.endswith(component.NOTICE_FILE_NAME))
        with open(path, encoding="utf-8") as handle:
            text = handle.read()
        self.assertTrue(text.startswith("Shotpad agent 组件 第三方开源声明"), text[:60])
        self.assertIn("OpenAI", text)
        self.assertIn("Apache License", text)
        self.assertIn("https://github.com/openai/codex", text)
        self.assertIn("novai-agent-LICENSE.txt", text)
        self.assertNotIn("LICENSE.txt（与本 NOTICE 同目录）", text)
        self.assertIn("Shotpad does not modify the Codex binary", text)


class ComponentVersionCompareTests(unittest.TestCase):
    """组件版本比较：-rN 是同一上游版本的修订号，不是新的上游版本。"""

    def test_parse_revision(self):
        self.assertEqual(component.parse_component_version("0.139.0-r2"), ((0, 139, 0), 2))
        self.assertEqual(component.parse_component_version("0.139.0"), ((0, 139, 0), 0))
        self.assertEqual(component.parse_component_version("0.140.0"), ((0, 140, 0), 0))
        self.assertIsNone(component.parse_component_version("abc"))
        self.assertIsNone(component.parse_component_version(""))

    def test_parse_with_prefix_text(self):
        self.assertEqual(component.parse_component_version("codex-cli 0.139.0"),
                         ((0, 139, 0), 0))
        self.assertEqual(component.parse_component_version("v0.139.0-r2"), ((0, 139, 0), 2))

    def test_revision_is_newer_than_plain_same_upstream(self):
        self.assertEqual(component.compare_component_versions("0.139.0-r2", "0.139.0"), 1)
        self.assertEqual(component.compare_component_versions("0.139.0", "0.139.0-r2"), -1)
        self.assertEqual(component.compare_component_versions("0.139.0-r2", "0.139.0-r2"), 0)

    def test_revision_stays_within_the_same_upstream(self):
        self.assertEqual(component.compare_component_versions("0.139.0-r2", "0.140.0"), -1)
        self.assertEqual(component.compare_component_versions("0.140.0", "0.139.0-r2"), 1)

    def test_unknown_side_returns_none(self):
        self.assertIsNone(component.compare_component_versions("0.139.0-r2", "unknown"))
        self.assertIsNone(component.compare_component_versions("", "0.139.0"))


class ManifestTests(unittest.TestCase):

    def _manifest(self, **overrides):
        pinned = component.COMPONENT_ARTIFACTS["darwin-arm64"]
        doc = {"version": component.CODEX_COMPONENT_VERSION,
               "files": [{"platform": "darwin-arm64", "url": "https://example.com/a.tar.gz",
                          "sha256": pinned["sha256"], "size": pinned["size"]}]}
        doc.update(overrides)
        return doc

    def test_parse_ok_from_str_and_bytes(self):
        doc = self._manifest()
        parsed = component.parse_manifest(json.dumps(doc))
        self.assertEqual(parsed["version"], component.CODEX_COMPONENT_VERSION)
        # 返回的是代码里的写死值（清单里同值字段只是核对）
        self.assertEqual(parsed["files"]["darwin-arm64"]["size"],
                         component.COMPONENT_ARTIFACTS["darwin-arm64"]["size"])
        self.assertEqual(parsed["files"]["darwin-arm64"]["sha256"],
                         component.COMPONENT_ARTIFACTS["darwin-arm64"]["sha256"])
        again = component.parse_manifest(json.dumps(doc).encode("utf-8"))
        self.assertEqual(again["files"]["darwin-arm64"]["url"], "https://example.com/a.tar.gz")

    def test_version_mismatch(self):
        with self.assertRaises(component.ComponentError) as raised:
            component.parse_manifest(self._manifest(version="0.100.0"))
        self.assertEqual(raised.exception.code, "version_mismatch")
        self.assertIn("0.100.0", raised.exception.detail)

    def test_bad_sha256_and_size(self):
        bad = self._manifest(files=[{"platform": "darwin-arm64", "url": "https://e/x",
                                     "sha256": "xyz", "size": 1}])
        with self.assertRaises(component.ComponentError) as raised:
            component.parse_manifest(bad)
        self.assertEqual(raised.exception.code, "manifest_invalid")
        zero = self._manifest(files=[{"platform": "darwin-arm64", "url": "https://e/x",
                                      "sha256": "a" * 64, "size": 0}])
        with self.assertRaises(component.ComponentError) as raised:
            component.parse_manifest(zero)
        self.assertEqual(raised.exception.code, "manifest_invalid")

    def test_duplicate_platform_and_bad_scheme(self):
        pinned = component.COMPONENT_ARTIFACTS["darwin-arm64"]
        dup = self._manifest(files=[
            {"platform": "darwin-arm64", "url": "https://e/a",
             "sha256": pinned["sha256"], "size": pinned["size"]},
            {"platform": "darwin-arm64", "url": "https://e/b",
             "sha256": pinned["sha256"], "size": pinned["size"]},
        ])
        with self.assertRaises(component.ComponentError) as raised:
            component.parse_manifest(dup)
        self.assertEqual(raised.exception.code, "duplicate_platform")
        ftp = self._manifest(files=[{"platform": "darwin-arm64", "url": "ftp://e/a",
                                     "sha256": "a" * 64, "size": 1}])
        with self.assertRaises(component.ComponentError) as raised:
            component.parse_manifest(ftp)
        self.assertEqual(raised.exception.code, "url_scheme")

    def test_manifest_sha256_must_match_pinned_value(self):
        pinned = component.COMPONENT_ARTIFACTS["darwin-arm64"]
        other = _sha256_bytes(b"some-other-file")
        doc = self._manifest(files=[{"platform": "darwin-arm64", "url": "https://e/x",
                                     "sha256": other, "size": pinned["size"]}])
        with self.assertRaises(component.ComponentError) as raised:
            component.parse_manifest(doc)
        self.assertEqual(raised.exception.code, "sha256_mismatch")
        self.assertIn("代码为准", raised.exception.detail)

    def test_manifest_size_must_match_pinned_value(self):
        pinned = component.COMPONENT_ARTIFACTS["darwin-arm64"]
        doc = self._manifest(files=[{"platform": "darwin-arm64", "url": "https://e/x",
                                     "sha256": pinned["sha256"],
                                     "size": pinned["size"] + 1}])
        with self.assertRaises(component.ComponentError) as raised:
            component.parse_manifest(doc)
        self.assertEqual(raised.exception.code, "size_mismatch")

    def test_manifest_without_sha_or_size_uses_pinned(self):
        pinned = component.COMPONENT_ARTIFACTS["darwin-arm64"]
        doc = self._manifest(files=[{"platform": "darwin-arm64", "url": "https://e/x"}])
        parsed = component.parse_manifest(doc)
        self.assertEqual(parsed["files"]["darwin-arm64"]["sha256"], pinned["sha256"])
        self.assertEqual(parsed["files"]["darwin-arm64"]["size"], pinned["size"])

    def test_http_allowed_only_for_loopback(self):
        pinned = component.COMPONENT_ARTIFACTS["darwin-arm64"]
        allowed = ("http://127.0.0.1:3937/a.tar.gz", "http://localhost:3937/a.tar.gz",
                   "http://[::1]:3937/a.tar.gz")
        for url in allowed:
            doc = self._manifest(files=[{"platform": "darwin-arm64", "url": url,
                                         "sha256": pinned["sha256"], "size": pinned["size"]}])
            self.assertEqual(component.parse_manifest(doc)["files"]["darwin-arm64"]["url"], url)
        rejected = ("http://evil.example/a.tar.gz", "http://127.0.0.1.evil.example/a.tar.gz",
                    "http://192.168.1.2:3937/a.tar.gz")
        for url in rejected:
            doc = self._manifest(files=[{"platform": "darwin-arm64", "url": url,
                                         "sha256": pinned["sha256"], "size": pinned["size"]}])
            with self.assertRaises(component.ComponentError) as raised:
                component.parse_manifest(doc)
            self.assertEqual(raised.exception.code, "url_scheme", url)

    def test_select_entry_missing_platform(self):
        parsed = component.parse_manifest(json.dumps(self._manifest()))
        with self.assertRaises(component.ComponentError) as raised:
            component.select_entry(parsed, "darwin-x64")
        self.assertEqual(raised.exception.code, "platform_unavailable")
        self.assertIn("darwin-arm64", raised.exception.detail)


    def test_urls_list_is_preferred_and_order_kept(self):
        pinned = component.COMPONENT_ARTIFACTS["darwin-arm64"]
        doc = self._manifest(files=[{
            "platform": "darwin-arm64",
            "url": "https://example.com/legacy.tar.gz",
            "urls": ["https://example.com/first.tar.gz",
                     "https://cdn.example.com/second.tar.gz"],
            "sha256": pinned["sha256"], "size": pinned["size"],
        }])
        entry = component.parse_manifest(doc)["files"]["darwin-arm64"]
        self.assertEqual(entry["url"], "https://example.com/first.tar.gz")
        self.assertEqual(entry["urls"], ["https://example.com/first.tar.gz",
                                         "https://cdn.example.com/second.tar.gz"])

    def test_legacy_single_url_still_works(self):
        pinned = component.COMPONENT_ARTIFACTS["darwin-arm64"]
        doc = self._manifest(files=[{"platform": "darwin-arm64",
                                     "url": "https://example.com/only.tar.gz",
                                     "sha256": pinned["sha256"], "size": pinned["size"]}])
        entry = component.parse_manifest(doc)["files"]["darwin-arm64"]
        self.assertEqual(entry["urls"], ["https://example.com/only.tar.gz"])
        self.assertEqual(entry["url"], "https://example.com/only.tar.gz")

    def test_bad_urls_shape_is_rejected(self):
        pinned = component.COMPONENT_ARTIFACTS["darwin-arm64"]
        for urls in ([], "https://e/a", [""], [123]):
            doc = self._manifest(files=[{"platform": "darwin-arm64", "urls": urls,
                                         "sha256": pinned["sha256"], "size": pinned["size"]}])
            with self.assertRaises(component.ComponentError) as raised:
                component.parse_manifest(doc)
            self.assertEqual(raised.exception.code, "manifest_invalid", urls)

    def test_every_url_is_validated(self):
        pinned = component.COMPONENT_ARTIFACTS["darwin-arm64"]
        doc = self._manifest(files=[{
            "platform": "darwin-arm64",
            "urls": ["https://example.com/ok.tar.gz", "ftp://example.com/bad.tar.gz"],
            "sha256": pinned["sha256"], "size": pinned["size"],
        }])
        with self.assertRaises(component.ComponentError) as raised:
            component.parse_manifest(doc)
        self.assertEqual(raised.exception.code, "url_scheme")
        self.assertIn("urls[1]", raised.exception.detail)

class InstallTests(_ServerMixin):

    def test_install_tar_gz_and_reuse(self):
        tar_name = "codex-darwin-arm64.tar.gz"
        tar_path = os.path.join(self.www, tar_name)
        _build_tar_gz(tar_path, [{"name": "vendor/aarch64-apple-darwin/bin/novai-agent",
                                  "data": PAYLOAD, "mode": 0o644}])
        with open(tar_path, "rb") as handle:
            payload_bytes = handle.read()
        entry = self._entry(tar_name, payload_bytes)
        manifest_url = self._manifest("manifest-ok.json", [entry])

        with mock.patch.dict(os.environ, {component.MANIFEST_ENV: ""}):
            result = component.ensure_component(self.data_root, manifest_url,
                                               platform_key="darwin-arm64")
            self.assertTrue(result["ok"], result)
            self.assertFalse(result["reused"])
            binary = result["path"]
            self.assertTrue(os.path.isfile(binary), binary)
            with open(binary, "rb") as handle:
                self.assertEqual(handle.read(), PAYLOAD)
            self.assertEqual(os.stat(binary).st_mode & 0o777, 0o755)
            target_dir = os.path.dirname(binary)
            notices = os.path.join(target_dir, component.NOTICES_DIRNAME)
            notice_path = os.path.join(notices, component.NOTICE_FILE_NAME)
            license_path = os.path.join(notices, component.LICENSE_FILE_NAME)
            self.assertTrue(os.path.isfile(notice_path), notice_path)
            self.assertTrue(os.path.isfile(license_path), license_path)
            # 许可/声明只在 THIRD_PARTY_NOTICES 下，不放组件根目录
            self.assertFalse(os.path.exists(os.path.join(target_dir, "NOTICE.txt")))
            self.assertFalse(os.path.exists(os.path.join(target_dir, "LICENSE.txt")))
            notice = open(notice_path, encoding="utf-8").read()
            self.assertTrue(notice.startswith("Shotpad agent 组件 第三方开源声明"), notice[:60])
            self.assertIn("OpenAI", notice)
            self.assertIn("Apache License", notice)
            self.assertIn("https://github.com/openai/codex", notice)
            self.assertIn("novai-agent-LICENSE.txt", notice)
            self.assertNotIn("LICENSE.txt（与本 NOTICE 同目录）", notice)
            self.assertIn("安装信息", notice)
            self.assertIn(component.CODEX_COMPONENT_VERSION, notice)
            license_text = open(license_path, encoding="utf-8").read()
            self.assertIn("Apache License", license_text)
            self.assertIn("Version 2.0", license_text)
            state = component.read_active(self.data_root)
            self.assertEqual(state["version"], component.CODEX_COMPONENT_VERSION)
            self.assertEqual(state["platform"], "darwin-arm64")
            self.assertEqual(state["sha256"], _sha256_bytes(PAYLOAD))
            self.assertEqual(state["size"], len(PAYLOAD))
            self.assertEqual(component.installed_bin(self.data_root, full=True),
                             os.path.realpath(binary))
            # 归档只下载一次
            self.assertEqual(self.hits.get("/" + tar_name), 1)
            again = component.ensure_component(self.data_root, manifest_url,
                                              platform_key="darwin-arm64")
            self.assertTrue(again["ok"], again)
            self.assertTrue(again["reused"])
            self.assertEqual(again["path"], binary)
            self.assertEqual(self.hits.get("/" + tar_name), 1)

    def test_install_zip_for_windows(self):
        zip_name = "codex-win32-x64.zip"
        zip_path = os.path.join(self.www, zip_name)
        _build_zip(zip_path, [{"name": "novai-agent.exe", "data": PAYLOAD, "mode": 0o644},
                              {"name": "README.txt", "data": b"ignored", "mode": 0o644}])
        with open(zip_path, "rb") as handle:
            payload_bytes = handle.read()
        entry = self._entry(zip_name, payload_bytes, platform_key="win32-x64")
        manifest_url = self._manifest("manifest-win.json", [entry])
        with mock.patch.dict(os.environ, {component.MANIFEST_ENV: ""}):
            result = component.ensure_component(self.data_root, manifest_url,
                                               platform_key="win32-x64")
        self.assertTrue(result["ok"], result)
        target_dir = component.component_dir(self.data_root, component.CODEX_COMPONENT_VERSION,
                                             "win32-x64")
        binary = os.path.join(target_dir, "novai-agent.exe")
        self.assertTrue(os.path.isfile(binary))
        with open(binary, "rb") as handle:
            self.assertEqual(handle.read(), PAYLOAD)
        self.assertFalse(os.path.exists(os.path.join(target_dir, "README.txt")))
        self.assertEqual(component.read_active(self.data_root)["platform"], "win32-x64")

    def test_bad_sha_deletes_and_reports(self):
        tar_name = "codex-badsha.tar.gz"
        tar_path = os.path.join(self.www, tar_name)
        _build_tar_gz(tar_path, [{"name": "bin/novai-agent", "data": PAYLOAD, "mode": 0o755}])
        with open(tar_path, "rb") as handle:
            payload_bytes = handle.read()
        entry = self._entry(tar_name, payload_bytes, sha="0" * 64)
        manifest_url = self._manifest("manifest-badsha.json", [entry])
        with mock.patch.dict(os.environ, {component.MANIFEST_ENV: ""}):
            result = component.ensure_component(self.data_root, manifest_url,
                                               platform_key="darwin-arm64")
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "sha256_mismatch")
        self.assertIn("sha256", result["detail"])
        final_dir = component.component_dir(self.data_root, component.CODEX_COMPONENT_VERSION,
                                            "darwin-arm64")
        self.assertFalse(os.path.isdir(final_dir))
        self.assertEqual(component.read_active(self.data_root), {})
        self.assertEqual(component.installed_bin(self.data_root, full=True), "")
        # 清单哈希与写死值不符时在下载前就拒绝，组件根目录都不会创建；即便创建了也不许留临时目录
        root = component.component_root(self.data_root)
        leftovers = ([name for name in os.listdir(root) if name.startswith(".download-")]
                     if os.path.isdir(root) else [])
        self.assertEqual(leftovers, [])

    def test_bad_size_reports(self):
        tar_name = "codex-badsize.tar.gz"
        tar_path = os.path.join(self.www, tar_name)
        _build_tar_gz(tar_path, [{"name": "bin/novai-agent", "data": PAYLOAD, "mode": 0o755}])
        with open(tar_path, "rb") as handle:
            payload_bytes = handle.read()
        entry = self._entry(tar_name, payload_bytes, size=len(payload_bytes) + 999)
        manifest_url = self._manifest("manifest-badsize.json", [entry])
        with mock.patch.dict(os.environ, {component.MANIFEST_ENV: ""}):
            result = component.ensure_component(self.data_root, manifest_url,
                                               platform_key="darwin-arm64")
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "size_mismatch")

    def test_first_url_404_falls_back_to_second(self):
        tar_name = "codex-multi-ok.tar.gz"
        tar_path = os.path.join(self.www, tar_name)
        _build_tar_gz(tar_path, [{"name": "bin/novai-agent", "data": PAYLOAD, "mode": 0o755}])
        with open(tar_path, "rb") as handle:
            payload_bytes = handle.read()
        entry = self._entry(tar_name, payload_bytes)
        missing = self.base + "/missing-first.tar.gz"
        entry["urls"] = [missing, entry["url"]]
        manifest_url = self._manifest("manifest-multi-404.json", [entry])
        with mock.patch.dict(os.environ, {component.MANIFEST_ENV: ""}):
            result = component.ensure_component(self.data_root, manifest_url,
                                               platform_key="darwin-arm64")
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["source"], entry["url"])
        self.assertEqual([row["code"] for row in result["attempts"]], ["download_failed"])
        self.assertEqual(result["attempts"][0]["url"], missing)
        self.assertEqual(self.hits.get("/missing-first.tar.gz"), 1)
        self.assertEqual(self.hits.get("/" + tar_name), 1)
        self.assertTrue(component.installed_bin(self.data_root, full=True))

    def test_first_url_wrong_binary_hash_falls_back_to_second(self):
        bad_name = "codex-first-tampered.tar.gz"
        bad_path = os.path.join(self.www, bad_name)
        # 长度不变、只改一个字节：走 sha256 校验失败，而不是先被 size 拦下
        tampered = PAYLOAD[:-1] + b"X"
        _build_tar_gz(bad_path, [{"name": "bin/novai-agent", "data": tampered, "mode": 0o755}])
        good_name = "codex-second-good.tar.gz"
        good_path = os.path.join(self.www, good_name)
        _build_tar_gz(good_path, [{"name": "bin/novai-agent", "data": PAYLOAD, "mode": 0o755}])
        with open(good_path, "rb") as handle:
            payload_bytes = handle.read()
        entry = self._entry(good_name, payload_bytes)
        bad_url = self.base + "/" + bad_name
        entry["urls"] = [bad_url, entry["url"]]
        manifest_url = self._manifest("manifest-multi-sha.json", [entry])
        with mock.patch.dict(os.environ, {component.MANIFEST_ENV: ""}):
            result = component.ensure_component(self.data_root, manifest_url,
                                               platform_key="darwin-arm64")
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["source"], entry["url"])
        self.assertEqual(result["attempts"][0]["url"], bad_url)
        self.assertEqual(result["attempts"][0]["code"], "sha256_mismatch")
        self.assertIn("sha256", result["attempts"][0]["detail"])
        binary = component.installed_bin(self.data_root, full=True)
        with open(binary, "rb") as handle:
            self.assertEqual(handle.read(), PAYLOAD)

    def test_all_urls_fail_reports_each_reason(self):
        tar_name = "codex-unused.tar.gz"
        tar_path = os.path.join(self.www, tar_name)
        _build_tar_gz(tar_path, [{"name": "bin/novai-agent", "data": PAYLOAD, "mode": 0o755}])
        with open(tar_path, "rb") as handle:
            payload_bytes = handle.read()
        entry = self._entry(tar_name, payload_bytes)
        first = self.base + "/missing-a.tar.gz"
        second = self.base + "/missing-b.tar.gz"
        entry["urls"] = [first, second]
        manifest_url = self._manifest("manifest-multi-fail.json", [entry])
        with mock.patch.dict(os.environ, {component.MANIFEST_ENV: ""}):
            result = component.ensure_component(self.data_root, manifest_url,
                                               platform_key="darwin-arm64")
        self.assertFalse(result["ok"])
        self.assertEqual([row["url"] for row in result["attempts"]], [first, second])
        self.assertEqual([row["code"] for row in result["attempts"]],
                         ["download_failed", "download_failed"])
        for row in result["attempts"]:
            self.assertTrue(row["detail"])
            self.assertIn(row["url"], result["detail"])
        self.assertEqual(result["code"], "download_failed")
        self.assertEqual(component.read_active(self.data_root), {})
        self.assertEqual(component.installed_bin(self.data_root), "")

    def test_platform_unavailable(self):
        tar_name = "codex-x64.tar.gz"
        tar_path = os.path.join(self.www, tar_name)
        _build_tar_gz(tar_path, [{"name": "bin/novai-agent", "data": PAYLOAD, "mode": 0o755}])
        with open(tar_path, "rb") as handle:
            payload_bytes = handle.read()
        entry = self._entry(tar_name, payload_bytes, platform_key="darwin-x64")
        manifest_url = self._manifest("manifest-x64.json", [entry])
        with mock.patch.dict(os.environ, {component.MANIFEST_ENV: ""}):
            result = component.ensure_component(self.data_root, manifest_url,
                                               platform_key="darwin-arm64")
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "platform_unavailable")

    def test_path_traversal_rejected(self):
        tar_name = "codex-traversal.tar.gz"
        tar_path = os.path.join(self.www, tar_name)
        _build_tar_gz(tar_path, [
            {"name": "bin/novai-agent", "data": PAYLOAD, "mode": 0o755},
            {"name": "../../../escape-codex.txt", "data": b"evil", "mode": 0o644},
        ])
        with open(tar_path, "rb") as handle:
            payload_bytes = handle.read()
        entry = self._entry(tar_name, payload_bytes)
        manifest_url = self._manifest("manifest-traversal.json", [entry])
        with mock.patch.dict(os.environ, {component.MANIFEST_ENV: ""}):
            result = component.ensure_component(self.data_root, manifest_url,
                                               platform_key="darwin-arm64")
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "unsafe_archive_path")
        self.assertFalse(os.path.exists(os.path.join(self.data_root, "escape-codex.txt")))
        self.assertFalse(os.path.exists(os.path.join(os.path.dirname(self.data_root),
                                                     "escape-codex.txt")))

    def test_absolute_path_and_symlink_rejected(self):
        abs_name = "codex-abs.tar.gz"
        abs_path = os.path.join(self.www, abs_name)
        _build_tar_gz(abs_path, [{"name": "/tmp/novai-codex-evil.txt", "data": b"x"}])
        with open(abs_path, "rb") as handle:
            abs_bytes = handle.read()
        link_name = "codex-link.tar.gz"
        link_path = os.path.join(self.www, link_name)
        _build_tar_gz(link_path, [{"name": "bin/novai-agent", "type": "symlink",
                                   "linkname": "/etc/passwd"}])
        with open(link_path, "rb") as handle:
            link_bytes = handle.read()
        manifest_url = self._manifest("manifest-unsafe.json", [
            self._entry(abs_name, abs_bytes, platform_key="darwin-arm64")])
        with mock.patch.dict(os.environ, {component.MANIFEST_ENV: ""}):
            result = component.ensure_component(self.data_root, manifest_url,
                                               platform_key="darwin-arm64")
            self.assertEqual(result["code"], "unsafe_archive_path")
            self.assertFalse(os.path.exists("/tmp/novai-codex-evil.txt"))
            link_manifest = self._manifest("manifest-link.json", [
                self._entry(link_name, link_bytes, platform_key="darwin-arm64")])
            second = component.ensure_component(self.data_root, link_manifest,
                                               platform_key="darwin-arm64")
            self.assertEqual(second["code"], "unsafe_archive_entry")

    def test_only_codex_binary_extracted(self):
        tar_name = "codex-extra.tar.gz"
        tar_path = os.path.join(self.www, tar_name)
        _build_tar_gz(tar_path, [
            {"name": "bin/novai-agent", "data": PAYLOAD, "mode": 0o755},
            {"name": "bin/evil.sh", "data": b"#!/bin/sh\necho evil\n", "mode": 0o755},
            {"name": "docs/readme.txt", "data": b"docs", "mode": 0o644},
            {"name": "LICENSE", "data": b"Apache License 2.0 (fixture)", "mode": 0o644},
        ])
        with open(tar_path, "rb") as handle:
            payload_bytes = handle.read()
        entry = self._entry(tar_name, payload_bytes)
        manifest_url = self._manifest("manifest-extra.json", [entry])
        with mock.patch.dict(os.environ, {component.MANIFEST_ENV: ""}):
            result = component.ensure_component(self.data_root, manifest_url,
                                               platform_key="darwin-arm64")
        self.assertTrue(result["ok"], result)
        target_dir = os.path.dirname(result["path"])
        names = sorted(os.listdir(target_dir))
        self.assertEqual(names, ["THIRD_PARTY_NOTICES", "novai-agent"])
        license_text = open(os.path.join(target_dir, component.NOTICES_DIRNAME,
                                         component.LICENSE_FILE_NAME), encoding="utf-8").read()
        # 仓库里的 Apache-2.0 原文优先，压缩包里的 fixture 许可证不应覆盖它
        self.assertIn("Apache License", license_text)
        self.assertIn("Version 2.0", license_text)
        self.assertNotIn("fixture", license_text)

    def test_corrupt_install_is_replaced(self):
        tar_name = "codex-corrupt.tar.gz"
        tar_path = os.path.join(self.www, tar_name)
        _build_tar_gz(tar_path, [{"name": "bin/novai-agent", "data": PAYLOAD, "mode": 0o755}])
        with open(tar_path, "rb") as handle:
            payload_bytes = handle.read()
        entry = self._entry(tar_name, payload_bytes)
        manifest_url = self._manifest("manifest-corrupt.json", [entry])
        with mock.patch.dict(os.environ, {component.MANIFEST_ENV: ""}):
            first = component.ensure_component(self.data_root, manifest_url,
                                               platform_key="darwin-arm64")
            self.assertTrue(first["ok"], first)
            with open(first["path"], "wb") as handle:
                handle.write(b"broken")
            self.assertEqual(component.installed_bin(self.data_root, full=False), "")
            self.assertEqual(component.installed_bin(self.data_root, full=True), "")
            second = component.ensure_component(self.data_root, manifest_url,
                                                platform_key="darwin-arm64")
        self.assertTrue(second["ok"], second)
        self.assertFalse(second["reused"])
        with open(second["path"], "rb") as handle:
            self.assertEqual(handle.read(), PAYLOAD)
        self.assertEqual(self.hits.get("/" + tar_name), 2)

    def test_download_404_is_readable(self):
        missing = {"platform": "darwin-arm64",
                   "url": self.base + "/not-there.tar.gz",
                   "sha256": FIXTURE_ARTIFACT["sha256"], "size": FIXTURE_ARTIFACT["size"]}
        manifest_url = self._manifest("manifest-404.json", [missing])
        with mock.patch.dict(os.environ, {component.MANIFEST_ENV: ""}):
            result = component.ensure_component(self.data_root, manifest_url,
                                               platform_key="darwin-arm64")
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "download_failed")
        self.assertTrue(result["detail"])

    def test_missing_manifest_url(self):
        with mock.patch.dict(os.environ, {component.MANIFEST_ENV: ""}):
            result = component.ensure_component(self.data_root, "", platform_key="darwin-arm64")
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "manifest_missing")
        self.assertIn(component.MANIFEST_ENV, result["detail"])

    def test_manifest_env_fallback(self):
        tar_name = "codex-env.tar.gz"
        tar_path = os.path.join(self.www, tar_name)
        _build_tar_gz(tar_path, [{"name": "novai-agent", "data": PAYLOAD, "mode": 0o755}])
        with open(tar_path, "rb") as handle:
            payload_bytes = handle.read()
        entry = self._entry(tar_name, payload_bytes)
        manifest_url = self._manifest("manifest-env.json", [entry])
        with mock.patch.dict(os.environ, {component.MANIFEST_ENV: manifest_url}):
            result = component.ensure_component(self.data_root, platform_key="darwin-arm64")
        self.assertTrue(result["ok"], result)

    def test_version_mismatch_blocks_install(self):
        tar_name = "codex-old.tar.gz"
        tar_path = os.path.join(self.www, tar_name)
        _build_tar_gz(tar_path, [{"name": "bin/novai-agent", "data": PAYLOAD, "mode": 0o755}])
        with open(tar_path, "rb") as handle:
            payload_bytes = handle.read()
        entry = self._entry(tar_name, payload_bytes)
        manifest_url = self._manifest("manifest-old.json", [entry], version="0.100.0")
        with mock.patch.dict(os.environ, {component.MANIFEST_ENV: ""}):
            result = component.ensure_component(self.data_root, manifest_url,
                                               platform_key="darwin-arm64")
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "version_mismatch")
        self.assertFalse(os.path.isdir(component.component_dir(
            self.data_root, component.CODEX_COMPONENT_VERSION, "darwin-arm64")))


class PinnedInstallTests(_ServerMixin):
    """清单哈希被改 / 归档内容被换 → 拒绝安装，不下载、不执行、不落版本目录。"""

    def test_manifest_sha_from_other_file_rejected_without_download(self):
        tar_name = "codex-pinned-sha-tamper.tar.gz"
        tar_path = os.path.join(self.www, tar_name)
        _build_tar_gz(tar_path, [{"name": "bin/novai-agent", "data": PAYLOAD, "mode": 0o755}])
        with open(tar_path, "rb") as handle:
            payload_bytes = handle.read()
        other_sha = _sha256_bytes(b"attackers-own-binary")
        entry = self._entry(tar_name, payload_bytes, sha=other_sha)
        manifest_url = self._manifest("manifest-pinned-sha.json", [entry])
        with mock.patch.dict(os.environ, {component.MANIFEST_ENV: ""}):
            result = component.ensure_component(self.data_root, manifest_url,
                                               platform_key="darwin-arm64")
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "sha256_mismatch")
        self.assertIn("代码为准", result["detail"])
        # 清单先被拒：归档一次都没被请求，也没有任何落盘
        self.assertIsNone(self.hits.get("/" + tar_name))
        self.assertFalse(os.path.isdir(component.component_dir(
            self.data_root, component.CODEX_COMPONENT_VERSION, "darwin-arm64")))
        self.assertEqual(component.read_active(self.data_root), {})
        self.assertEqual(component.installed_bin(self.data_root, full=True), "")

    def test_manifest_without_hash_installs_and_records_pinned(self):
        tar_name = "codex-no-hash.tar.gz"
        tar_path = os.path.join(self.www, tar_name)
        _build_tar_gz(tar_path, [{"name": "bin/novai-agent", "data": PAYLOAD, "mode": 0o755}])
        with open(tar_path, "rb") as handle:
            payload_bytes = handle.read()
        entry = self._entry(tar_name, payload_bytes)
        entry.pop("sha256")
        entry.pop("size")
        manifest_url = self._manifest("manifest-no-hash.json", [entry])
        with mock.patch.dict(os.environ, {component.MANIFEST_ENV: ""}):
            result = component.ensure_component(self.data_root, manifest_url,
                                               platform_key="darwin-arm64")
        self.assertTrue(result["ok"], result)
        state = component.read_active(self.data_root)
        self.assertEqual(state["sha256"], FIXTURE_ARTIFACT["sha256"])
        self.assertEqual(state["size"], FIXTURE_ARTIFACT["size"])
        with open(result["path"], "rb") as handle:
            self.assertEqual(handle.read(), PAYLOAD)

    def test_tampered_archive_content_rejected(self):
        marker = os.path.join(tempfile.gettempdir(), "novai-codex-executed-%d" % os.getpid())
        if os.path.exists(marker):
            os.remove(marker)
        script = ("#!/bin/sh\ntouch %s\n" % marker).encode("utf-8")
        self.assertLess(len(script), len(PAYLOAD))
        tampered = script + b"#" * (len(PAYLOAD) - len(script))
        self.assertEqual(len(tampered), len(PAYLOAD))
        self.assertNotEqual(tampered, PAYLOAD)
        tar_name = "codex-tampered.tar.gz"
        tar_path = os.path.join(self.www, tar_name)
        _build_tar_gz(tar_path, [{"name": "bin/novai-agent", "data": tampered, "mode": 0o755}])
        with open(tar_path, "rb") as handle:
            payload_bytes = handle.read()
        # 清单仍声明写死值（攻击者只换了归档内容）
        entry = self._entry(tar_name, payload_bytes)
        manifest_url = self._manifest("manifest-tampered.json", [entry])
        with mock.patch.dict(os.environ, {component.MANIFEST_ENV: ""}):
            result = component.ensure_component(self.data_root, manifest_url,
                                               platform_key="darwin-arm64")
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "sha256_mismatch")
        self.assertIn("未执行", result["detail"])
        self.assertFalse(os.path.exists(marker))
        self.assertFalse(os.path.isdir(component.component_dir(
            self.data_root, component.CODEX_COMPONENT_VERSION, "darwin-arm64")))
        self.assertEqual(component.read_active(self.data_root), {})
        self.assertEqual(component.installed_bin(self.data_root, full=True), "")
        # 下载临时目录与 staging 都清掉了
        root = component.component_root(self.data_root)
        self.assertEqual([name for name in os.listdir(root) if name.startswith(".download-")], [])
        version_dir = os.path.join(root, component.CODEX_COMPONENT_VERSION)
        staged = [name for name in os.listdir(version_dir)
                  if name.startswith(".staging-")] if os.path.isdir(version_dir) else []
        self.assertEqual(staged, [])


class SignatureTests(_ServerMixin):
    """macOS 签名：默认只记录，require_signature=True 才拦截（不签、不公证）。"""

    def test_non_macos_is_skipped(self):
        report = component.macos_signature_report("/tmp/whatever", platform_name="linux")
        self.assertFalse(report["checked"])
        self.assertTrue(report["ok"])

    def test_codesign_success_and_failure_are_recorded(self):
        ok = component.macos_signature_report(
            "/tmp/x", runner=lambda path, timeout: (0, "valid on disk"), platform_name="darwin")
        self.assertTrue(ok["checked"])
        self.assertTrue(ok["ok"])
        self.assertIn("valid on disk", ok["detail"])
        bad = component.macos_signature_report(
            "/tmp/x", runner=lambda path, timeout: (1, "code object is not signed at all"),
            platform_name="darwin")
        self.assertTrue(bad["checked"])
        self.assertFalse(bad["ok"])
        self.assertIn("not signed", bad["detail"])

    def test_missing_codesign_is_a_failure_not_crash(self):
        def runner(path, timeout):
            raise FileNotFoundError("codesign")
        report = component.macos_signature_report("/tmp/x", runner=runner, platform_name="darwin")
        self.assertTrue(report["checked"])
        self.assertFalse(report["ok"])
        self.assertIn("codesign", report["detail"])

    def test_install_requires_signature_only_when_asked(self):
        tar_name = "codex-signature.tar.gz"
        tar_path = os.path.join(self.www, tar_name)
        _build_tar_gz(tar_path, [{"name": "bin/novai-agent", "data": PAYLOAD, "mode": 0o755}])
        with open(tar_path, "rb") as handle:
            payload_bytes = handle.read()
        entry = self._entry(tar_name, payload_bytes)
        manifest_url = self._manifest("manifest-signature.json", [entry])
        fresh_root = tempfile.mkdtemp(prefix="codex-signature-")
        try:
            with mock.patch.dict(os.environ, {component.MANIFEST_ENV: ""}):
                # 默认不要求签名：假二进制（不是 Mach-O）也能装，结果记在 active.json
                result = component.ensure_component(self.data_root, manifest_url,
                                                   platform_key="darwin-arm64")
                self.assertTrue(result["ok"], result)
                signature = component.read_active(self.data_root).get("signature") or {}
                self.assertIn("checked", signature)
                self.assertIn("ok", signature)
                if sys.platform.startswith("darwin"):
                    self.assertTrue(signature["checked"])
                    self.assertFalse(signature["ok"])
                before = component.read_active(self.data_root)
                # 要求签名：同一份假二进制必须被拒
                rejected = component.ensure_component(self.data_root, manifest_url,
                                                     platform_key="darwin-arm64",
                                                     force=True, require_signature=True)
                # 强制重装失败不能毁掉已经装好的组件，也不改 active.json
                self.assertEqual(component.read_active(self.data_root), before)
                self.assertEqual(component.installed_bin(self.data_root, full=True),
                                 os.path.realpath(result["path"]))
                # 空目录 + 要求签名：直接失败，不留版本目录
                fresh_rejected = component.ensure_component(fresh_root, manifest_url,
                                                            platform_key="darwin-arm64",
                                                            require_signature=True)
            if sys.platform.startswith("darwin"):
                self.assertFalse(rejected["ok"])
                self.assertEqual(rejected["code"], "signature_invalid")
                self.assertFalse(fresh_rejected["ok"])
                self.assertEqual(fresh_rejected["code"], "signature_invalid")
                self.assertFalse(os.path.isdir(component.component_dir(
                    fresh_root, component.CODEX_COMPONENT_VERSION, "darwin-arm64")))
                self.assertEqual(component.read_active(fresh_root), {})
            else:
                self.assertTrue(rejected["ok"], rejected)
                self.assertTrue(fresh_rejected["ok"], fresh_rejected)
        finally:
            import shutil
            shutil.rmtree(fresh_root, ignore_errors=True)


class ResolveOrderTests(_ServerMixin):
    """env > 组件 > PATH（与 config.codex_argv 的顺序对齐）。"""

    def _install(self):
        if not component.current_platform():
            self.skipTest("当前系统不在组件支持范围")
        platform_key = component.current_platform()
        if platform_key.startswith("win32"):
            name = "codex.win.zip"
            path = os.path.join(self.www, name)
            _build_zip(path, [{"name": "novai-agent.exe", "data": PAYLOAD, "mode": 0o755}])
        else:
            name = "codex.local.tar.gz"
            path = os.path.join(self.www, name)
            _build_tar_gz(path, [{"name": "bin/novai-agent", "data": PAYLOAD, "mode": 0o755}])
        with open(path, "rb") as handle:
            payload_bytes = handle.read()
        entry = self._entry(name, payload_bytes, platform_key=platform_key)
        manifest_url = self._manifest("manifest-local.json", [entry])
        with mock.patch.dict(os.environ, {component.MANIFEST_ENV: ""}):
            result = component.ensure_component(self.data_root, manifest_url,
                                               platform_key=platform_key)
        self.assertTrue(result["ok"], result)
        return result["path"]

    def test_component_between_env_and_path(self):
        binary = os.path.realpath(self._install())
        env = {"PATH": "/nonexistent"}
        self.assertEqual(component.resolve_codex_bin(self.data_root, env), binary)
        self.assertEqual(engine_config.resolve_codex_bin(env, self.data_root), binary)
        self.assertEqual(engine_config.codex_argv(env, self.data_root), [binary, "app-server"])

    def test_env_bin_wins_over_component(self):
        binary = self._install()
        env = {"NOVAI_CODEX_BIN": "/tmp/fake-codex", "PATH": "/nonexistent"}
        self.assertEqual(engine_config.resolve_codex_bin(env, self.data_root), "/tmp/fake-codex")
        env_cmd = {"NOVAI_AGENT_CODEX_CMD": "/tmp/fake.py --flag", "PATH": "/nonexistent"}
        self.assertEqual(engine_config.resolve_codex_bin(env_cmd, self.data_root),
                         "/tmp/fake.py --flag")

    def test_component_can_be_disabled(self):
        binary = self._install()
        self.assertTrue(binary)
        self.assertEqual(component.resolve_codex_bin(self.data_root,
                                                     {"NOVAI_CODEX_COMPONENT": "off"}), "")

    def test_falls_back_to_path_without_component(self):
        bin_dir = tempfile.mkdtemp(prefix="codex-path-")
        try:
            fake = os.path.join(bin_dir, "codex")
            # PATH 来源要过 --version 门槛（>= CODEX_COMPONENT_VERSION），假二进制必须自报版本
            with open(fake, "w", encoding="utf-8") as handle:
                handle.write("#!/bin/sh\necho 'codex-cli %s'\n" % component.CODEX_COMPONENT_VERSION)
            os.chmod(fake, 0o755)
            env = {"PATH": bin_dir}
            # config 里 PATH 查找沿用 shutil.which（读进程 env），所以这里同时 patch os.environ
            engine_config.clear_version_cache()
            self.addCleanup(engine_config.clear_version_cache)
            with mock.patch.dict(os.environ, {"PATH": bin_dir, "NOVAI_CODEX_BIN": ""}):
                self.assertEqual(component.resolve_codex_bin(self.data_root, env), "")
                self.assertEqual(engine_config.resolve_codex_bin(env, self.data_root), fake)
        finally:
            import shutil
            shutil.rmtree(bin_dir, ignore_errors=True)

    def test_old_or_broken_path_binary_is_not_used(self):
        """PATH 上只有旧版 / 读不出版本的 codex 时，按「没找到」处理（0.139 协议不兼容）。"""
        bin_dir = tempfile.mkdtemp(prefix="codex-path-old-")
        try:
            fake = os.path.join(bin_dir, "codex")
            env = {"PATH": bin_dir}
            engine_config.clear_version_cache()
            self.addCleanup(engine_config.clear_version_cache)
            with mock.patch.dict(os.environ, {"PATH": bin_dir, "NOVAI_CODEX_BIN": ""}), \
                    mock.patch.object(engine_config, "COMMON_CODEX_PATHS", ()):
                for output in ("codex-cli 0.138.0", "not-a-version"):
                    with open(fake, "w", encoding="utf-8") as handle:
                        handle.write("#!/bin/sh\necho '%s'\n" % output)
                    os.chmod(fake, 0o755)
                    engine_config.clear_version_cache()
                    self.assertEqual(engine_config.resolve_codex_bin(env, self.data_root), "")
                    info = engine_config.resolve_codex_source(env, self.data_root)
                    self.assertEqual(info["source"], "none")
                    self.assertEqual(info["bin"], "")
                    self.assertIn("按没找到处理", info["detail"])
        finally:
            import shutil
            shutil.rmtree(bin_dir, ignore_errors=True)

    def test_data_root_env_fallback(self):
        binary = os.path.realpath(self._install())
        env = {"PATH": "/nonexistent", "NOVAI_DATA_DIR": self.data_root}
        self.assertEqual(engine_config.resolve_codex_bin(env), binary)
        self.assertEqual(engine_config.codex_argv(env), [binary, "app-server"])


class LegacyComponentMigrationTests(unittest.TestCase):
    """旧版 components/codex 改名到 components/novai-agent：不丢数据，active.json 相对路径照旧可解析。"""

    def setUp(self):
        import shutil
        self.root = tempfile.mkdtemp(prefix="codex-component-migrate-")
        self.addCleanup(shutil.rmtree, self.root, True)

    def _root(self):
        return os.path.join(self.root, component.COMPONENT_DIRNAME)

    def _new_dir(self):
        return os.path.join(self._root(), component.COMPONENT_NAME)

    def _legacy_dir(self):
        return os.path.join(self._root(), component.LEGACY_COMPONENT_NAME)

    def test_only_legacy_dir_is_renamed(self):
        legacy = self._legacy_dir()
        os.makedirs(os.path.join(legacy, "0.139.0", "darwin-arm64"))
        with open(os.path.join(legacy, "active.json"), "w", encoding="utf-8") as handle:
            handle.write('{"version": "0.139.0"}')
        self.assertEqual(component.migrate_legacy_component(self.root), self._new_dir())
        self.assertTrue(os.path.isdir(self._new_dir()))
        self.assertFalse(os.path.exists(legacy))
        self.assertTrue(os.path.isfile(os.path.join(self._new_dir(), "active.json")))
        # 幂等
        self.assertEqual(component.migrate_legacy_component(self.root), self._new_dir())
        self.assertFalse(os.path.exists(legacy))

    def test_both_dirs_keep_new_and_rename_old(self):
        new_dir = self._new_dir()
        legacy = self._legacy_dir()
        os.makedirs(new_dir)
        os.makedirs(legacy)
        with open(os.path.join(new_dir, "new.txt"), "w", encoding="utf-8") as handle:
            handle.write("new")
        with open(os.path.join(legacy, "old.txt"), "w", encoding="utf-8") as handle:
            handle.write("old")
        self.assertEqual(component.migrate_legacy_component(self.root), new_dir)
        self.assertFalse(os.path.exists(legacy), "旧路径不能再叫 components/codex")
        backups = [name for name in os.listdir(self._root())
                   if name.startswith(component.COMPONENT_NAME + ".legacy-")]
        self.assertEqual(len(backups), 1, backups)
        with open(os.path.join(self._root(), backups[0], "old.txt"),
                  encoding="utf-8") as handle:
            self.assertEqual(handle.read(), "old")
        with open(os.path.join(new_dir, "new.txt"), encoding="utf-8") as handle:
            self.assertEqual(handle.read(), "new")

    def test_rename_and_copy_failure_keeps_old_component(self):
        legacy = self._legacy_dir()
        os.makedirs(legacy)
        with open(os.path.join(legacy, "old.txt"), "w", encoding="utf-8") as handle:
            handle.write("old")
        with mock.patch.object(component.os, "rename",
                               side_effect=OSError("rename denied")), \
                mock.patch.object(component.shutil, "copytree",
                                  side_effect=OSError("copy denied")):
            self.assertEqual(component.migrate_legacy_component(self.root), legacy)
        self.assertTrue(os.path.isfile(os.path.join(legacy, "old.txt")))
        self.assertFalse(os.path.exists(self._new_dir()), "复制失败不能留半成品目录")

    def test_active_json_relative_bin_resolves_after_migration(self):
        platform_key = component.current_platform()
        if not platform_key:
            self.skipTest("当前系统不在组件支持范围")
        version = component.CODEX_COMPONENT_VERSION
        legacy = self._legacy_dir()
        binary_rel = "/".join([version, platform_key,
                               component.codex_binary_name(platform_key)])
        binary = os.path.join(legacy, *binary_rel.split("/"))
        os.makedirs(os.path.dirname(binary), exist_ok=True)
        with open(binary, "wb") as handle:
            handle.write(PAYLOAD)
        os.chmod(binary, 0o755)
        state = {
            "version": version,
            "platform": platform_key,
            "bin": binary_rel,
            "size": len(PAYLOAD),
            "sha256": _sha256_bytes(PAYLOAD),
        }
        with open(os.path.join(legacy, component.ACTIVE_NAME), "w", encoding="utf-8") as handle:
            json.dump(state, handle)
        self.assertEqual(component.migrate_legacy_component(self.root), self._new_dir())
        self.assertEqual(component.read_active(self.root)["bin"], binary_rel)
        resolved = component.installed_bin(self.root, full=True)
        self.assertEqual(resolved, os.path.realpath(
            os.path.join(self._new_dir(), *binary_rel.split("/"))))


class CliTests(_ServerMixin):

    def test_status_cli_returns_nonzero_when_missing(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = component.main(["--status", "--data-dir", self.data_root])
        self.assertEqual(code, 1)
        payload = json.loads(out.getvalue())
        self.assertEqual(payload["installed"], "")
        self.assertIn("version", payload)

    def test_status_cli_after_install(self):
        name = "codex-cli.tar.gz"
        path = os.path.join(self.www, name)
        _build_tar_gz(path, [{"name": "bin/novai-agent", "data": PAYLOAD, "mode": 0o755}])
        with open(path, "rb") as handle:
            payload_bytes = handle.read()
        platform_key = component.current_platform() or "darwin-arm64"
        if platform_key.startswith("win32"):
            self.skipTest("status 只认本机平台，Windows 用例由安装用例覆盖")
        entry = self._entry(name, payload_bytes, platform_key=platform_key)
        manifest_url = self._manifest("manifest-cli.json", [entry])
        with contextlib.redirect_stderr(io.StringIO()):
            code = component.main(["--manifest", manifest_url, "--data-dir", self.data_root,
                                   "--platform", platform_key])
        self.assertEqual(code, 0)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = component.main(["--status", "--data-dir", self.data_root])
        self.assertEqual(code, 0)
        payload = json.loads(out.getvalue())
        self.assertEqual(payload["installed"],
                         os.path.realpath(os.path.join(component.component_root(self.data_root),
                                                       payload["state"]["bin"])))


if __name__ == "__main__":
    unittest.main()
