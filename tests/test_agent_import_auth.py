# -*- coding: utf-8 -*-
"""导入接口的服务端授权校验：/api/agent/import-files 只认「这次运行」登记的授权目录。

覆盖：
- 运行级登记（server/super_assistant/run_context.py）：目录与路径都 realpath，软链越界拒绝；
- 路由：登记 run A + 目录 → A 内文件成功；A 外文件 403；软链指向 A 外 403；
  没有 X-Novai-Run-Id / 未登记 → 403；请求体里塞 folders 不生效。
- 服务端二次校验独立于 MCP 侧 env 预检（这里直接打路由，不经过 MCP）。
"""
import asyncio
import os
import shutil
import sys
import tempfile
import unittest
import uuid
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP_DATA = os.environ.get("NOVAI_DATA_DIR") or ""
if not _TMP_DATA:
    _TMP_DATA = tempfile.mkdtemp(prefix="novai-import-auth-")
    os.environ["NOVAI_DATA_DIR"] = _TMP_DATA

import main  # noqa: E402
from fastapi import HTTPException  # noqa: E402
from starlette.requests import Request  # noqa: E402
from server.super_assistant import run_context, token as local_token  # noqa: E402
from server.routes.agent_beat_tools import AgentImportFilesPayload, agent_import_files  # noqa: E402


def make_request(host="127.0.0.1", run_id="", token=None):
    auth = "Bearer %s" % (local_token.get_local_token() if token is None else token)
    headers = [(b"authorization", auth.encode("utf-8"))]
    if run_id:
        headers.append((b"x-novai-run-id", run_id.encode("utf-8")))
    scope = {"type": "http", "method": "POST", "path": "/api/agent/import-files",
             "headers": headers, "client": (host, 51234), "query_string": b"",
             "server": ("127.0.0.1", 3948), "scheme": "http"}
    return Request(scope)


def import_call(paths, run_id="", host="127.0.0.1", extra=None):
    payload_data = {"paths": list(paths)}
    if extra:
        payload_data.update(extra)
    payload = AgentImportFilesPayload(**payload_data)
    return asyncio.run(agent_import_files(payload, make_request(host=host, run_id=run_id)))


def write_png(path, color=(30, 120, 200)):
    Image.new("RGB", (64, 64), color).save(path, "PNG")
    return path


class RunContextTests(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="novai-run-context-")
        self.folder_a = os.path.join(self.tmp, "a")
        self.folder_b = os.path.join(self.tmp, "b")
        os.makedirs(self.folder_a)
        os.makedirs(self.folder_b)
        self.run_id = "run-ctx-" + uuid.uuid4().hex[:8]

    def tearDown(self):
        run_context.unregister_run(self.run_id)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_register_and_check_inside(self):
        folders = run_context.register_run(self.run_id, [self.folder_a])
        self.assertEqual(folders, [os.path.realpath(self.folder_a)])
        path = write_png(os.path.join(self.folder_a, "ok.png"))
        checked = run_context.check_paths(self.run_id, [path, self.folder_a])
        self.assertTrue(checked["ok"], checked)
        self.assertEqual(checked["paths"], [os.path.realpath(path), os.path.realpath(self.folder_a)])
        self.assertEqual(run_context.authorized_folders(self.run_id), [os.path.realpath(self.folder_a)])

    def test_outside_is_rejected(self):
        run_context.register_run(self.run_id, [self.folder_a])
        path = write_png(os.path.join(self.folder_b, "evil.png"))
        checked = run_context.check_paths(self.run_id, [path])
        self.assertFalse(checked["ok"])
        self.assertEqual(checked["code"], "path_not_authorized")
        self.assertEqual(checked["outside"], [os.path.realpath(path)])

    def test_symlink_escaping_folder_is_rejected(self):
        run_context.register_run(self.run_id, [self.folder_a])
        target = write_png(os.path.join(self.folder_b, "real.png"))
        link = os.path.join(self.folder_a, "link.png")
        os.symlink(target, link)
        checked = run_context.check_paths(self.run_id, [link])
        self.assertFalse(checked["ok"], "软链指向授权目录外必须拒绝")
        self.assertEqual(checked["outside"], [os.path.realpath(target)])

    def test_symlinked_folder_registers_real_path(self):
        link_dir = os.path.join(self.tmp, "a-link")
        os.symlink(self.folder_a, link_dir)
        folders = run_context.register_run(self.run_id, [link_dir])
        self.assertEqual(folders, [os.path.realpath(self.folder_a)])
        path = write_png(os.path.join(self.folder_a, "ok.png"))
        self.assertTrue(run_context.check_paths(self.run_id, [path])["ok"])

    def test_missing_or_unregistered_run(self):
        self.assertEqual(run_context.check_paths("", [self.folder_a])["code"], "run_id_required")
        self.assertEqual(run_context.check_paths("no-such-run", [self.folder_a])["code"],
                         "run_not_registered")
        with self.assertRaises(ValueError):
            run_context.register_run("", [self.folder_a])

    def test_unregister(self):
        run_context.register_run(self.run_id, [self.folder_a])
        self.assertTrue(run_context.unregister_run(self.run_id))
        self.assertFalse(run_context.is_registered(self.run_id))
        self.assertEqual(run_context.authorized_folders(self.run_id), [])


class ImportRouteTests(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="novai-import-route-")
        self.folder_a = os.path.join(self.tmp, "a")
        self.folder_b = os.path.join(self.tmp, "b")
        os.makedirs(self.folder_a)
        os.makedirs(self.folder_b)
        self.run_id = "run-import-" + uuid.uuid4().hex[:8]
        run_context.register_run(self.run_id, [self.folder_a])

    def tearDown(self):
        run_context.unregister_run(self.run_id)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_file_inside_registered_folder_is_imported(self):
        path = write_png(os.path.join(self.folder_a, "inside.png"))
        result = import_call([path], run_id=self.run_id)
        self.assertTrue(result["ok"], result)
        self.assertEqual(len(result["files"]), 1)
        self.assertTrue(result["files"][0]["url"].startswith("/assets/"))

    def test_file_outside_registered_folder_is_rejected(self):
        path = write_png(os.path.join(self.folder_b, "outside.png"))
        with self.assertRaises(HTTPException) as ctx:
            import_call([path], run_id=self.run_id)
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(ctx.exception.detail["code"], "path_not_authorized")

    def test_symlink_outside_is_rejected(self):
        target = write_png(os.path.join(self.folder_b, "real.png"))
        link = os.path.join(self.folder_a, "link.png")
        os.symlink(target, link)
        with self.assertRaises(HTTPException) as ctx:
            import_call([link], run_id=self.run_id)
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(ctx.exception.detail["code"], "path_not_authorized")

    def test_missing_run_header_is_rejected(self):
        path = write_png(os.path.join(self.folder_a, "inside.png"))
        with self.assertRaises(HTTPException) as ctx:
            import_call([path], run_id="")
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(ctx.exception.detail["code"], "run_id_required")

    def test_unregistered_run_is_rejected(self):
        path = write_png(os.path.join(self.folder_a, "inside.png"))
        with self.assertRaises(HTTPException) as ctx:
            import_call([path], run_id="run-not-registered")
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(ctx.exception.detail["code"], "run_not_registered")

    def test_folders_in_body_are_ignored(self):
        path = write_png(os.path.join(self.folder_b, "outside.png"))
        with self.assertRaises(HTTPException) as ctx:
            import_call([path], run_id=self.run_id,
                        extra={"folders": [self.folder_b], "authorized_folders": [self.folder_b]})
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(ctx.exception.detail["code"], "path_not_authorized")

    def test_non_local_source_is_forbidden_before_folder_check(self):
        path = write_png(os.path.join(self.folder_a, "inside.png"))
        with self.assertRaises(HTTPException) as ctx:
            import_call([path], run_id=self.run_id, host="192.168.1.20")
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertNotIn("code", ctx.exception.detail if isinstance(ctx.exception.detail, dict) else {})


if __name__ == "__main__":
    unittest.main()
