# -*- coding: utf-8 -*-
"""GitHub 技能整包安装：SKILL.md 同目录的 references / scripts / assets 一起落盘。

全程用假 GitHub（monkeypatch github_install._request_bytes / _json），不打真实网络。
"""
import asyncio
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.skills import github_install  # noqa: E402
from server.skills import registry as skills_registry  # noqa: E402
from server.skills import script_runner  # noqa: E402
from server.routes import agents as agent_routes  # noqa: E402

from fastapi import HTTPException  # noqa: E402

REPO = "https://github.com/acme/tools"
MARKDOWN = "---\nname: bundle-test-skill\ndescription: 测试技能\n---\n技能正文：按 references/a.md 的规则做。"
REFERENCE = "# 参考文档\n\n这里是风格说明。" * 4
SCRIPT = "print('hello from run.py')\n"

CONTENT = {
    "skills/pdf/SKILL.md": MARKDOWN.encode("utf-8"),
    "skills/pdf/references/a.md": REFERENCE.encode("utf-8"),
    "skills/pdf/scripts/run.py": SCRIPT.encode("utf-8"),
}


def _blob(path, size=None, mode="100644"):
    return {"type": "blob", "mode": mode, "path": path,
            "size": len(CONTENT.get(path, b"")) if size is None else size}


TREE = {"tree": [
    _blob("skills/pdf/SKILL.md"),
    _blob("skills/pdf/references/a.md"),
    _blob("skills/pdf/scripts/run.py"),
]}


def _raw_path(url):
    return url.split("/main/", 1)[1] if "/main/" in url else ""


def _fake_downloads(calls):
    def handler(url, token, accept=github_install._JSON_ACCEPT):
        calls.append(url)
        path = _raw_path(url)
        if path in CONTENT:
            return CONTENT[path]
        raise AssertionError("不该请求 %s" % url)
    return handler


def _fetch(tree=None, handler=None, path="skills/pdf", ref="main"):
    calls = []
    content_handler = handler or _fake_downloads(calls)
    with mock.patch.object(github_install, "_request_bytes", side_effect=content_handler), \
            mock.patch.object(github_install, "_json", return_value=TREE if tree is None else tree), \
            mock.patch.object(github_install.token_store, "relay_url", return_value=""):
        result = github_install.fetch_skill_bundle(REPO, path=path, ref=ref)
    return result, calls


class BundleFetchTests(unittest.TestCase):

    def test_downloads_entire_skill_directory(self):
        result, calls = _fetch()
        self.assertEqual(result["path"], "skills/pdf/SKILL.md")
        self.assertEqual(result["repository"], "acme/tools")
        self.assertEqual(result["ref"], "main")
        self.assertEqual(set(result["files"]), set(CONTENT))
        self.assertEqual(result["files"]["skills/pdf/references/a.md"], CONTENT["skills/pdf/references/a.md"])
        self.assertEqual(result["files"]["skills/pdf/scripts/run.py"], CONTENT["skills/pdf/scripts/run.py"])
        self.assertEqual(result["file_count"], 3)
        self.assertEqual(result["total_bytes"], sum(len(v) for v in CONTENT.values()))
        self.assertEqual(result["files_error"], "")
        # SKILL.md 只取一次（复用已取到的正文），附件各一次；主机都在白名单里
        self.assertEqual(len(calls), 3)
        for url in calls:
            self.assertIn(github_install._host_of(url), github_install._ALLOWED_HOSTS)

    def test_listing_falls_back_to_jsdelivr(self):
        listing = {"files": [{"name": "/skills/pdf/SKILL.md"},
                             {"name": "/skills/pdf/references/a.md"},
                             {"name": "/README.md"}]}
        calls = []

        def handler(url, token, accept=github_install._JSON_ACCEPT):
            calls.append(url)
            if "data.jsdelivr.com" in url:
                return json.dumps(listing).encode("utf-8")
            path = _raw_path(url)
            if path in CONTENT:
                return CONTENT[path]
            raise AssertionError("不该请求 %s" % url)

        def rate_limited(url, token):
            raise github_install.RateLimitError("GitHub API 访问次数已达上限", 429)

        with mock.patch.object(github_install, "_request_bytes", side_effect=handler), \
                mock.patch.object(github_install, "_json", side_effect=rate_limited), \
                mock.patch.object(github_install.token_store, "relay_url", return_value=""):
            result = github_install.fetch_skill_bundle(REPO, path="skills/pdf", ref="main")

        self.assertEqual(set(result["files"]), {"skills/pdf/SKILL.md", "skills/pdf/references/a.md"})
        self.assertEqual(result["files_error"], "")
        self.assertTrue(any("data.jsdelivr.com" in url for url in calls))
        self.assertFalse(any("api.github.com" in url for url in calls))

    def test_single_file_declared_over_limit_is_413(self):
        tree = {"tree": [_blob("skills/pdf/SKILL.md"), _blob("skills/pdf/big.bin", 3000)]}
        with mock.patch.dict(os.environ, {"NOVAI_SKILL_MAX_MARKDOWN_BYTES": "2048"}):
            with self.assertRaises(github_install.GitHubSkillError) as ctx:
                _fetch(tree=tree)
        self.assertEqual(ctx.exception.status_code, 413)
        message = str(ctx.exception)
        self.assertIn("skills/pdf/big.bin", message)
        self.assertIn("3000", message)
        self.assertIn("2048", message)
        self.assertIn("NOVAI_SKILL_MAX_MARKDOWN_BYTES", message)

    def test_single_file_downloaded_over_limit_is_413(self):
        tree = {"tree": [_blob("skills/pdf/SKILL.md"), _blob("skills/pdf/big.bin", 0)]}
        calls = []
        base = _fake_downloads(calls)

        def handler(url, token, accept=github_install._JSON_ACCEPT):
            if _raw_path(url) == "skills/pdf/big.bin":
                calls.append(url)
                return b"x" * 3000
            return base(url, token, accept)

        with mock.patch.dict(os.environ, {"NOVAI_SKILL_MAX_MARKDOWN_BYTES": "2048"}):
            with self.assertRaises(github_install.GitHubSkillError) as ctx:
                _fetch(tree=tree, handler=handler)
        self.assertEqual(ctx.exception.status_code, 413)
        self.assertIn("skills/pdf/big.bin", str(ctx.exception))
        self.assertIn("3000", str(ctx.exception))

    def test_bundle_over_total_limit_is_413(self):
        tree = {"tree": [_blob("skills/pdf/SKILL.md"),
                         _blob("skills/pdf/references/a.md", 600),
                         _blob("skills/pdf/references/b.md", 600)]}
        with mock.patch.dict(os.environ, {"NOVAI_SKILL_MAX_BUNDLE_BYTES": "1024"}):
            with self.assertRaises(github_install.GitHubSkillError) as ctx:
                _fetch(tree=tree)
        self.assertEqual(ctx.exception.status_code, 413)
        message = str(ctx.exception)
        self.assertIn("整包上限", message)
        self.assertIn("1024", message)
        self.assertIn("NOVAI_SKILL_MAX_BUNDLE_BYTES", message)

    def test_too_many_files_is_413(self):
        tree = {"tree": [_blob("skills/pdf/SKILL.md"),
                         _blob("skills/pdf/references/a.md"),
                         _blob("skills/pdf/references/b.md")]}
        with mock.patch.dict(os.environ, {"NOVAI_SKILL_MAX_BUNDLE_FILES": "2"}):
            with self.assertRaises(github_install.GitHubSkillError) as ctx:
                _fetch(tree=tree)
        self.assertEqual(ctx.exception.status_code, 413)
        self.assertIn("文件数上限", str(ctx.exception))
        self.assertIn("NOVAI_SKILL_MAX_BUNDLE_FILES", str(ctx.exception))

    def test_unsafe_paths_are_ignored(self):
        tree = {"tree": [
            _blob("skills/pdf/SKILL.md"),
            _blob("skills/pdf/references/a.md"),
            _blob("skills/pdf/../../evil.py", 10),
            _blob("/etc/passwd", 10),
            _blob(r"skills/pdf/..\evil.py", 10),
            _blob("C:/Windows/system32/evil.dll", 10),
            _blob("skills/pdf/link.py", 10, mode="120000"),
            {"type": "tree", "path": "skills/pdf/nested"},
            _blob("other/skill/SKILL.md", 10),
        ]}
        result, calls = _fetch(tree=tree)
        self.assertEqual(set(result["files"]), {"skills/pdf/SKILL.md", "skills/pdf/references/a.md"})
        self.assertEqual(result["file_count"], 2)
        self.assertEqual(len(calls), 2)
        joined = " ".join(calls)
        self.assertNotIn("evil", joined)
        self.assertNotIn("passwd", joined)

    def test_listing_failure_only_installs_skill_md(self):
        def handler(url, token, accept=github_install._JSON_ACCEPT):
            if "raw.githubusercontent.com" in url:
                return MARKDOWN.encode("utf-8")
            raise github_install.GitHubSkillError("jsDelivr 清单不可用", 502)

        def rate_limited(url, token):
            raise github_install.RateLimitError("GitHub API 访问次数已达上限", 429)

        with mock.patch.object(github_install, "_request_bytes", side_effect=handler), \
                mock.patch.object(github_install, "_json", side_effect=rate_limited), \
                mock.patch.object(github_install.token_store, "relay_url", return_value=""):
            result = github_install.fetch_skill_bundle(REPO, path="skills/pdf", ref="main")

        self.assertEqual(set(result["files"]), {"skills/pdf/SKILL.md"})
        self.assertEqual(result["file_count"], 1)
        self.assertIn("无法列出技能目录里的文件", result["files_error"])
        self.assertIn("jsDelivr 清单不可用", result["files_error"])

    def test_missing_skill_md_keeps_original_error(self):
        def handler(url, token, accept=github_install._JSON_ACCEPT):
            raise github_install.GitHubSkillError("仓库、分支或 SKILL.md 不存在；私有仓库请配置有效令牌", 404)

        with mock.patch.object(github_install, "_request_bytes", side_effect=handler), \
                mock.patch.object(github_install.token_store, "relay_url", return_value=""):
            with self.assertRaises(github_install.GitHubSkillError) as ctx:
                github_install.fetch_skill_bundle(REPO, path="skills/pdf/SKILL.md", ref="main")

        self.assertEqual(ctx.exception.status_code, 404)
        self.assertIn("SKILL.md 不存在", str(ctx.exception))

    def test_token_only_goes_to_github_hosts(self):
        raw_headers = github_install._request_headers(
            "https://raw.githubusercontent.com/acme/tools/main/SKILL.md", "secret", "*/*")
        self.assertEqual(raw_headers.get("Authorization"), "Bearer secret")
        cdn_headers = github_install._request_headers(
            "https://cdn.jsdelivr.net/gh/acme/tools@main/SKILL.md", "secret", "*/*")
        self.assertNotIn("Authorization", cdn_headers)
        with self.assertRaises(github_install.GitHubSkillError):
            github_install._assert_allowed_url("https://evil.example/acme/tools")

    def test_relay_bundle_lists_and_downloads_through_relay(self):
        files = {
            "skills/pdf/SKILL.md": MARKDOWN.encode("utf-8"),
            "skills/pdf/references/a.md": REFERENCE.encode("utf-8"),
        }

        def fake_relay(relay_url, secret, path, params):
            target = relay_url + path
            if path == "/v1/list":
                return 200, json.dumps({"files": sorted(files)}).encode("utf-8"), target
            if path == "/v1/raw":
                data = files.get(params.get("path"))
                if data is None:
                    return 404, b"", target
                return 200, data, target
            raise AssertionError("不该请求中转 %s" % path)

        with mock.patch.object(github_install.token_store, "relay_url", return_value="https://relay.test"), \
                mock.patch.object(github_install.token_store, "relay_secret", return_value=""), \
                mock.patch.object(github_install, "_relay_request", side_effect=fake_relay), \
                mock.patch.object(github_install, "_request_bytes",
                                  side_effect=AssertionError("中转模式不该直连")):
            result = github_install.fetch_skill_bundle(REPO, path="skills/pdf", ref="main")

        self.assertEqual(set(result["files"]), set(files))
        self.assertEqual(result["file_count"], 2)
        self.assertEqual(result["total_bytes"], sum(len(v) for v in files.values()))
        self.assertEqual(result["files_error"], "")


_TMP = tempfile.mkdtemp(prefix="novai-github-bundle-")


class RouteBundleTests(unittest.TestCase):

    skill_id = "bundle-test-skill"

    def setUp(self):
        self._previous_data_dir = skills_registry._DATA_DIR
        skills_registry.set_data_dir(os.path.join(_TMP, "data"))
        self._cleanup()

    def tearDown(self):
        self._cleanup()
        skills_registry.set_data_dir(self._previous_data_dir)

    def _cleanup(self):
        root = skills_registry.skills_dir()
        json_path = os.path.join(root, self.skill_id + ".json")
        if os.path.isfile(json_path):
            os.remove(json_path)
        shutil.rmtree(os.path.join(root, self.skill_id), ignore_errors=True)

    def _install(self, overwrite=False, save_side_effect=None):
        calls = []

        def handler(url, token, accept=github_install._JSON_ACCEPT):
            calls.append(url)
            path = _raw_path(url)
            if path in CONTENT:
                return CONTENT[path]
            raise AssertionError("不该请求 %s" % url)

        patches = [
            mock.patch.object(github_install, "_request_bytes", side_effect=handler),
            mock.patch.object(github_install, "_json", return_value=TREE),
            mock.patch.object(github_install.token_store, "relay_url", return_value=""),
        ]
        if save_side_effect is not None:
            patches.append(mock.patch.object(script_runner, "save_package", side_effect=save_side_effect))
        for patch in patches:
            patch.start()
        try:
            return asyncio.run(agent_routes.skills_import_github({
                "url": REPO,
                "path": "skills/pdf",
                "ref": "main",
                "overwrite": overwrite,
            }))
        finally:
            for patch in reversed(patches):
                patch.stop()

    def test_route_saves_whole_package_and_returns_files(self):
        result = self._install()
        self.assertTrue(result["ok"])
        self.assertTrue(result["created"])
        self.assertEqual(result["skill"]["id"], self.skill_id)
        self.assertEqual(result["files"], ["SKILL.md", "references/a.md", "scripts/run.py"])
        self.assertEqual(result["scripts"], ["scripts/run.py"])
        self.assertEqual(result["total_bytes"], sum(len(v) for v in CONTENT.values()))
        self.assertEqual(result["files_error"], "")
        self.assertEqual(result["errors"], [])

        package = os.path.join(skills_registry.skills_dir(), self.skill_id)
        with open(os.path.join(package, "SKILL.md"), "r", encoding="utf-8") as fh:
            self.assertEqual(fh.read(), MARKDOWN)
        with open(os.path.join(package, "references", "a.md"), "rb") as fh:
            self.assertEqual(fh.read(), CONTENT["skills/pdf/references/a.md"])
        with open(os.path.join(package, "scripts", "run.py"), "rb") as fh:
            self.assertEqual(fh.read(), CONTENT["skills/pdf/scripts/run.py"])
        manifest = script_runner.read_manifest(self.skill_id)
        self.assertEqual(manifest.get("files"), ["SKILL.md", "references/a.md", "scripts/run.py"])
        self.assertEqual(manifest.get("scripts"), ["scripts/run.py"])
        # 落盘后的包能被 run_skill_script 的路径解析找到
        self.assertTrue(script_runner.resolve_script(self.skill_id, "scripts/run.py")
                        .endswith(os.path.join("scripts", "run.py")))

    def test_route_keeps_409_and_overwrite(self):
        self._install()
        with self.assertRaises(HTTPException) as ctx:
            self._install()
        self.assertEqual(ctx.exception.status_code, 409)
        again = self._install(overwrite=True)
        self.assertFalse(again["created"])
        self.assertEqual(again["files"], ["SKILL.md", "references/a.md", "scripts/run.py"])

    def test_route_keeps_skill_when_package_save_fails(self):
        result = self._install(save_side_effect=RuntimeError("磁盘满了"))
        self.assertTrue(result["ok"])
        self.assertEqual(result["files"], [])
        self.assertEqual(result["scripts"], [])
        self.assertEqual(len(result["errors"]), 1)
        self.assertIn("技能已安装", result["errors"][0]["error"])
        self.assertIn("磁盘满了", result["errors"][0]["error"])
        self.assertTrue(os.path.isfile(os.path.join(skills_registry.skills_dir(),
                                                    self.skill_id + ".json")))


if __name__ == "__main__":
    unittest.main()
