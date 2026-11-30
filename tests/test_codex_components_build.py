# -*- coding: utf-8 -*-
"""发布侧组件产物：三平台压缩包 + manifest.json 的构建与自检。

用假的小二进制，不碰真的 200MB 文件；真实二进制的产物见 08-组件产物.md。
"""
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.agent_engine import component  # noqa: E402
from tools import build_codex_components as builder  # noqa: E402

PLATFORMS = ("darwin-arm64", "darwin-x64", "win32-x64")
VERSION = "0.0.0-buildtest"
FAKE = {
    "darwin-arm64": b"\xcf\xfa\xed\xfe-fake-arm64-codex\n" * 12,
    "darwin-x64": b"\xcf\xfa\xed\xfe-fake-x64-codex\n" * 15,
    "win32-x64": b"MZ-fake-win32-codex\n" * 18,
}


def _sha256(data):
    return hashlib.sha256(data).hexdigest()


class BuilderTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="codex-components-test-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.out = os.path.join(self.tmp, "out")
        self.spec = builder.load_bundle_spec()
        self.table, self.overrides = self._make_sources(self.tmp)

    def _make_sources(self, root):
        table = {}
        overrides = {}
        for platform_key in PLATFORMS:
            name = builder.binary_name(platform_key, self.spec)
            folder = os.path.join(root, "src", platform_key)
            os.makedirs(folder, exist_ok=True)
            path = os.path.join(folder, name)
            with open(path, "wb") as handle:
                handle.write(FAKE[platform_key])
            os.chmod(path, 0o755)
            table[platform_key] = {"sha256": _sha256(FAKE[platform_key]),
                                   "size": len(FAKE[platform_key])}
            overrides[platform_key] = path
        return table, overrides

    def build(self, **kwargs):
        options = {"out_dir": self.out, "version": VERSION, "artifacts": self.table,
                   "spec": self.spec, "overrides": self.overrides}
        options.update(kwargs)
        return builder.build_components(**options)

    def read_manifest(self):
        with open(os.path.join(self.out, builder.MANIFEST_NAME), "r", encoding="utf-8") as handle:
            return json.load(handle)

    # ── 规则来源 ──────────────────────────────────────────────────────────
    def test_binary_name_comes_from_bundle_spec(self):
        for platform_key in PLATFORMS:
            self.assertEqual(builder.binary_name(platform_key, self.spec),
                             component.codex_binary_name(platform_key))
        self.assertEqual(builder.archive_filename("darwin-arm64", VERSION),
                         "novai-agent-%s-darwin-arm64.tar.gz" % VERSION)
        self.assertEqual(builder.archive_filename("win32-x64", VERSION),
                         "novai-agent-%s-win32-x64.zip" % VERSION)

    def test_binary_name_matches_prepare_codex_javascript_rule(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("没有 node，跳过与打包脚本的交叉校验")
        script = ("const a=require('./desktop/scripts/codex-artifacts');"
                  "console.log(JSON.stringify(" + json.dumps(list(PLATFORMS)) + ".map("
                  "p=>[p,a.bundleBinaryName(p)])))")
        output = subprocess.check_output([node, "-e", script], cwd=str(ROOT),
                                         text=True, timeout=60)
        from_js = dict(json.loads(output))
        for platform_key in PLATFORMS:
            self.assertEqual(builder.binary_name(platform_key, self.spec), from_js[platform_key])

    def test_default_binary_sources_prefers_new_names_then_legacy(self):
        sources = builder.default_binary_sources("darwin-arm64", "0.139.1", self.spec)
        new_vendor = os.path.join(str(ROOT), "desktop", "vendor", "novai-agent",
                                  "darwin-arm64", "novai-agent")
        new_cache = os.path.join(str(ROOT), "desktop", ".cache", "novai-agent",
                                 "darwin-arm64", "0.139.1", "novai-agent")
        self.assertEqual(sources[0], new_vendor)
        self.assertEqual(sources[1], new_cache)
        # 旧 0.139.0 落点只作过渡兜底，必须排在新路径之后
        legacy = [item for item in sources[2:] if os.path.join("desktop", "vendor") in item
                  or os.path.join("desktop", ".cache") in item]
        self.assertTrue(legacy, sources)
        self.assertTrue(all("codex" in item for item in legacy), legacy)
        win = builder.default_binary_sources("win32-x64", "0.139.1", self.spec)
        self.assertTrue(win[0].endswith(os.path.join("win32-x64", "novai-agent.exe")), win[0])
        self.assertTrue(any(item.endswith(os.path.join("win32-x64", "codex.exe")) for item in win),
                        win)

    # ── 产物 ──────────────────────────────────────────────────────────────
    def test_archive_names_carry_no_codex_path_segment(self):
        """打包产物路径里不允许再出现 codex 段（用户下载到的就是 novai-agent-*）。"""
        self.assertEqual(builder.ARCHIVE_PREFIX, "novai-agent")
        self.build(base_url="https://cdn.example.com/components")
        manifest = self.read_manifest()
        seen = []
        for row in manifest["files"]:
            seen.append(row["url"].rsplit("/", 1)[-1])
            seen.extend(url.rsplit("/", 1)[-1] for url in row["urls"])
        for platform_key in PLATFORMS:
            seen.append(builder.archive_filename(platform_key, VERSION))
            seen.extend(builder.archive_member_names(platform_key, self.spec))
        for value in seen:
            self.assertNotIn("codex", value.lower(), value)
            self.assertFalse([part for part in value.split("/") if part.lower() == "codex"], value)

    def test_builds_archives_with_install_layout(self):
        result = self.build()
        self.assertEqual(sorted(result["files"]), sorted(PLATFORMS))
        for platform_key in PLATFORMS:
            filename = builder.archive_filename(platform_key, VERSION)
            path = os.path.join(self.out, filename)
            self.assertTrue(os.path.isfile(path), path)
            expected = list(builder.archive_member_names(platform_key, self.spec))
            if filename.endswith(".zip"):
                with zipfile.ZipFile(path) as archive:
                    self.assertEqual(sorted(archive.namelist()), sorted(expected))
            else:
                with tarfile.open(path, "r:gz") as archive:
                    self.assertEqual(sorted(archive.getnames()), sorted(expected))
            self.assertEqual(result["files"][platform_key]["archive_size"], os.path.getsize(path))

    def test_manifest_uses_binary_hash_and_relative_filename(self):
        self.build()
        manifest = self.read_manifest()
        self.assertEqual(manifest["version"], VERSION)
        self.assertEqual([row["platform"] for row in manifest["files"]], list(PLATFORMS))
        for row in manifest["files"]:
            platform_key = row["platform"]
            self.assertEqual(row["url"], builder.archive_filename(platform_key, VERSION))
            self.assertEqual(row["sha256"], self.table[platform_key]["sha256"])
            self.assertEqual(row["size"], self.table[platform_key]["size"])
            self.assertNotEqual(row["archive_sha256"], row["sha256"])

    def test_rebuild_is_byte_identical_and_reuses_files(self):
        first = self.build()
        snapshot = {}
        for platform_key in PLATFORMS:
            filename = builder.archive_filename(platform_key, VERSION)
            path = os.path.join(self.out, filename)
            stat = os.stat(path)
            with open(path, "rb") as handle:
                snapshot[platform_key] = (handle.read(), stat.st_mtime_ns)
        with open(os.path.join(self.out, builder.MANIFEST_NAME), "rb") as handle:
            manifest_bytes = handle.read()

        second = self.build()
        for platform_key in PLATFORMS:
            filename = builder.archive_filename(platform_key, VERSION)
            path = os.path.join(self.out, filename)
            with open(path, "rb") as handle:
                data = handle.read()
            self.assertEqual(data, snapshot[platform_key][0])
            self.assertEqual(os.stat(path).st_mtime_ns, snapshot[platform_key][1],
                             "内容没变时不应重写压缩包")
            self.assertFalse(second["files"][platform_key]["archive_changed"])
            self.assertEqual(first["files"][platform_key]["archive_sha256"],
                             second["files"][platform_key]["archive_sha256"])
        with open(os.path.join(self.out, builder.MANIFEST_NAME), "rb") as handle:
            self.assertEqual(handle.read(), manifest_bytes)
        self.assertFalse(second["manifest_changed"])

    def test_tar_header_has_no_filename_or_mtime(self):
        self.build()
        for platform_key in ("darwin-arm64", "darwin-x64"):
            path = os.path.join(self.out, builder.archive_filename(platform_key, VERSION))
            with open(path, "rb") as handle:
                head = handle.read(10)
            self.assertEqual(head[:2], b"\x1f\x8b")
            self.assertEqual(head[3] & 0x08, 0, "gzip 头不能带文件名（临时文件名带 PID，跨进程会变）")
            self.assertEqual(head[4:8], b"\x00\x00\x00\x00", "gzip 头 mtime 必须固定为 0")

    # ── 能被生产代码消费 ──────────────────────────────────────────────────
    def test_archive_is_consumable_by_extract_binary(self):
        result = self.build()
        for platform_key in PLATFORMS:
            archive_path = result["files"][platform_key]["archive_path"]
            work = os.path.join(self.tmp, "extract-" + platform_key)
            extracted = component.extract_binary(archive_path, platform_key, work)
            with open(os.path.join(work, extracted["binary_name"]), "rb") as handle:
                data = handle.read()
            self.assertEqual(_sha256(data), self.table[platform_key]["sha256"])
            self.assertEqual(len(data), self.table[platform_key]["size"])
            self.assertEqual(extracted["license_name"], "LICENSE.txt")

    def test_absolute_url_manifest_passes_component_parser(self):
        base_url = "http://127.0.0.1:9/components"
        self.build(base_url=base_url)
        manifest_text = open(os.path.join(self.out, builder.MANIFEST_NAME),
                             "r", encoding="utf-8").read()
        with mock.patch.object(component, "COMPONENT_ARTIFACTS", self.table), \
                mock.patch.object(component, "CODEX_COMPONENT_VERSION", VERSION):
            parsed = component.parse_manifest(manifest_text)
        self.assertEqual(parsed["version"], VERSION)
        for platform_key in PLATFORMS:
            entry = parsed["files"][platform_key]
            self.assertEqual(entry["url"],
                             base_url + "/" + builder.archive_filename(platform_key, VERSION))
            self.assertEqual(entry["sha256"], self.table[platform_key]["sha256"])
            self.assertEqual(entry["size"], self.table[platform_key]["size"])

    def test_relative_manifest_needs_hosting_rewrite(self):
        self.build()
        manifest_text = open(os.path.join(self.out, builder.MANIFEST_NAME),
                             "r", encoding="utf-8").read()
        with mock.patch.object(component, "COMPONENT_ARTIFACTS", self.table), \
                mock.patch.object(component, "CODEX_COMPONENT_VERSION", VERSION):
            with self.assertRaises(component.ComponentError) as caught:
                component.parse_manifest(manifest_text)
        self.assertEqual(caught.exception.code, "url_scheme")

    def test_multiple_base_urls_are_written_in_order(self):
        bases = ["http://127.0.0.1:9/mirror-a",
                 "https://github.com/x/releases/download/v1/"]
        self.build(base_urls=bases)
        manifest = self.read_manifest()
        for row in manifest["files"]:
            filename = row["url"].rsplit("/", 1)[-1]
            self.assertEqual(row["urls"], [
                "http://127.0.0.1:9/mirror-a/" + filename,
                "https://github.com/x/releases/download/v1/" + filename,
            ])
            self.assertEqual(row["url"], row["urls"][0])
        manifest_text = json.dumps(manifest, ensure_ascii=False)
        with mock.patch.object(component, "COMPONENT_ARTIFACTS", self.table), \
                mock.patch.object(component, "CODEX_COMPONENT_VERSION", VERSION):
            parsed = component.parse_manifest(manifest_text)
        for platform_key in PLATFORMS:
            self.assertEqual(len(parsed["files"][platform_key]["urls"]), 2)

    def test_cli_accepts_repeated_base_url_in_order(self):
        captured = {}

        def fake_build(out_dir, version, artifacts, spec, **kwargs):
            captured.update({"out": out_dir, "base_urls": kwargs.get("base_urls")})
            return {"version": version, "files": {}, "manifest": "",
                    "manifest_changed": False, "out_dir": out_dir}

        with mock.patch.object(builder, "build_components", side_effect=fake_build):
            code = builder.main(["--out", self.out, "--base-url", "https://a",
                                 "--base-url", "https://cdn.example.com/b"])
        self.assertEqual(code, 0)
        self.assertEqual(captured["base_urls"], ["https://a", "https://cdn.example.com/b"])

    # ── 校验失败必须大声报错 ──────────────────────────────────────────────
    def test_hash_mismatch_aborts_with_expected_and_actual(self):
        broken = dict((key, dict(row)) for key, row in self.table.items())
        broken["darwin-arm64"]["sha256"] = "0" * 64
        with self.assertRaises(builder.BuildError) as caught:
            builder.build_components(self.out, VERSION, broken, self.spec,
                                     overrides=self.overrides)
        message = str(caught.exception)
        self.assertIn("0" * 64, message)
        self.assertIn(_sha256(FAKE["darwin-arm64"]), message)
        self.assertIn("期望 sha256", message)
        self.assertFalse(os.path.exists(
            os.path.join(self.out, builder.archive_filename("darwin-arm64", VERSION))))

    def test_missing_binary_is_fetched_through_callback_then_built(self):
        fetched = {}

        def sources(platform_key, version, spec):
            return [os.path.join(self.tmp, "fetched", platform_key,
                                 builder.binary_name(platform_key, spec))]

        def fetch(platform_key):
            path = sources(platform_key, VERSION, self.spec)[0]
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "wb") as handle:
                handle.write(FAKE[platform_key])
            os.chmod(path, 0o755)
            fetched[platform_key] = path

        with mock.patch.object(builder, "default_binary_sources", side_effect=sources):
            result = builder.build_components(self.out, VERSION, self.table, self.spec,
                                              fetch=fetch)
        self.assertEqual(sorted(fetched), sorted(PLATFORMS))
        for platform_key in PLATFORMS:
            self.assertEqual(result["files"][platform_key]["source"], fetched[platform_key])

    def test_missing_binary_without_fetch_fails_loudly(self):
        with mock.patch.object(builder, "default_binary_sources",
                               return_value=[os.path.join(self.tmp, "nowhere", "codex")]):
            with self.assertRaises(builder.BuildError) as caught:
                builder.build_components(self.out, VERSION, self.table, self.spec)
        self.assertIn("找不到", str(caught.exception))
        self.assertIn("不存在", str(caught.exception))

    def test_cli_exits_nonzero_on_mismatch(self):
        bad = os.path.join(self.tmp, "src", "bad-codex")
        with open(bad, "wb") as handle:
            handle.write(b"not-the-real-binary")
        code = builder.main(["--out", self.out, "--binary", "darwin-arm64=" + bad])
        self.assertEqual(code, 1)

    def test_spec_binary_name_mismatch_is_rejected(self):
        drifted = json.loads(json.dumps(self.spec))
        drifted["binary"] = {"win32": "codex", "default": "codex"}
        with self.assertRaises(builder.BuildError) as caught:
            builder.build_components(self.out, VERSION, self.table, drifted,
                                     overrides=self.overrides)
        self.assertIn("规则文件与 component.py", str(caught.exception))


if __name__ == "__main__":
    unittest.main()
