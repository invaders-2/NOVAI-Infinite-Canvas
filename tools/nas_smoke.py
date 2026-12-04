#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""群晖网盘接入层冒烟脚本（可重复运行）。

串起：配置 → 登录 → 列目录 → 缩略图 → 原图流式下载 → 索引 → 建目录 → 上传。
只写 素材/_smoke/；按当前能力边界，脚本不做任何网盘删除，测试文件留给人工作业清理。
用法：
    venv/bin/python tools/nas_smoke.py
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Dict, Optional

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from server.nas import (  # noqa: E402
    NasError,
    NasIndex,
    get_client,
    get_config,
    get_thumb,
)
from server.nas.client import is_video_path  # noqa: E402

DEFAULT_WORKFLOW = "/电商云盘/视觉部/---视觉部内部AI---/优秀案例工作流"
DEFAULT_IMAGE_DIR = "/电商云盘/4.杭州图盘/30周年baby直播"
DEFAULT_IMAGE = DEFAULT_IMAGE_DIR + "/DSC03719.JPG"
DEFAULT_VIDEO = (
    "/电商云盘/视觉部/---视觉部内部AI---/2026/视频/俞文鑫/"
    "2026年11月23视频调用-4s13次- 3s5次-图片13次/WTB46058成品3.mp4"
)


def elapsed(started: float) -> float:
    return round(time.perf_counter() - started, 3)


def human_bytes(size: int) -> str:
    value = float(size)
    for unit in ("B", "KB", "MB", "GB"):
        if value < 1024 or unit == "GB":
            return "%.1f %s" % (value, unit)
        value /= 1024.0
    return "%.1f B" % value


def first_image_in(client: Any, directory: str) -> Optional[str]:
    try:
        listing = client.list_dir(directory, limit=200, sort="name")
    except NasError:
        return None
    for entry in listing["entries"]:
        if not entry["isdir"] and entry["type"] in (
            "jpg", "jpeg", "png", "webp", "gif", "bmp", "tif", "tiff", "heic", "heif",
        ):
            return entry["path"]
    return None


def main() -> int:
    parser = argparse.ArgumentParser(description="群晖网盘接入层冒烟")
    parser.add_argument("--workflow", default=DEFAULT_WORKFLOW)
    parser.add_argument("--image", default=DEFAULT_IMAGE)
    parser.add_argument("--video", default=DEFAULT_VIDEO)
    parser.add_argument("--skip-video", action="store_true")
    parser.add_argument("--json", action="store_true", help="末尾输出 JSON 摘要")
    args = parser.parse_args()

    summary: Dict[str, Any] = {"steps": {}, "failures": []}
    failures = summary["failures"]

    def check(name: str, condition: bool, detail: str) -> None:
        summary["steps"][name] = {"ok": bool(condition), "detail": detail}
        print("[%s] %s：%s" % ("PASS" if condition else "FAIL", name, detail))
        if not condition:
            failures.append(name)

    config = get_config()
    print("== 配置 ==")
    print(json.dumps(config.as_public_dict(), ensure_ascii=False))
    print("cache_dir=%s session=%s" % (config.cache_dir, config.session))
    print("凭据已配置：%s" % config.credentials_configured)
    if not config.enabled:
        print("NAS_ENABLED=false，冒烟跳过。")
        return 2
    if not config.credentials_configured:
        print("缺少 NAS_ACCOUNT / NAS_PASSWD，冒烟跳过。")
        return 2

    client = get_client()
    started = time.perf_counter()
    client.login()
    login_seconds = elapsed(started)
    summary["login_seconds"] = login_seconds
    print("[PASS] 登录：%.3fs" % login_seconds)

    print("\n== 网盘状态 ==")
    started = time.perf_counter()
    reachable = client.ping()
    status_seconds = elapsed(started)
    print(
        "enabled=%s reachable=%s writable=%s root=%s (%.3fs)"
        % (config.enabled, reachable, config.allow_write, config.root, status_seconds)
    )
    check("status.reachable", reachable, "%s / %.3fs" % (reachable, status_seconds))

    print("\n== 目录列表 ==")
    started = time.perf_counter()
    root_listing = client.list_dir(config.root, offset=0, limit=100, sort="name")
    root_seconds = elapsed(started)
    print("素材：total=%d 本页=%d %.3fs" % (root_listing["total"], len(root_listing["entries"]), root_seconds))
    check("browse.root", root_seconds < 1.5, "total=%d / %.3fs" % (root_listing["total"], root_seconds))

    started = time.perf_counter()
    workflow = client.list_dir(args.workflow, offset=0, limit=100, sort="name")
    workflow_seconds = elapsed(started)
    print(
        "优秀案例工作流：total=%d 本页=%d %.3fs"
        % (workflow["total"], len(workflow["entries"]), workflow_seconds)
    )
    check("browse.workflow", workflow_seconds < 1.5, "total=%d / %.3fs" % (workflow["total"], workflow_seconds))
    if workflow["total"] < 300:
        print("  注意：规格写约 370 条，网盘当前只有 total=%d（以实际为准）" % workflow["total"])

    if workflow["total"] > 100:
        page2 = client.list_dir(args.workflow, offset=0, limit=100, sort="name")
        page3 = client.list_dir(args.workflow, offset=100, limit=100, sort="name")
        check(
            "browse.pagination",
            len(page3["entries"]) > 0 and page2["entries"][0]["path"] != page3["entries"][0]["path"],
            "offset=0/100 各 %d 条" % (len(page2["entries"]), len(page3["entries"])),
        )

    print("\n== 缩略图 ==")
    image_path = args.image
    try:
        client.stat(image_path)
    except NasError:
        image_path = first_image_in(client, DEFAULT_IMAGE_DIR) or ""
    if not image_path:
        check("thumb.image", False, "找不到测试图片")
    else:
        started = time.perf_counter()
        thumb_path, thumb_mime = get_thumb(image_path, "sm")
        thumb_seconds = elapsed(started)
        thumb_bytes = os.path.getsize(thumb_path)
        print(
            "sm：%s %s %d bytes（%.1f KB）%.3fs"
            % (image_path, thumb_mime, thumb_bytes, thumb_bytes / 1024.0, thumb_seconds)
        )
        check("thumb.sm", thumb_bytes < 40 * 1024, "%d bytes < 40KB / %.3fs" % (thumb_bytes, thumb_seconds))
        started = time.perf_counter()
        cached_path, _ = get_thumb(image_path, "sm")
        cache_seconds = elapsed(started)
        check(
            "thumb.cache",
            cached_path == thumb_path and cache_seconds < 0.2,
            "命中缓存 %.4fs" % cache_seconds,
        )
        started = time.perf_counter()
        md_path, _ = get_thumb(image_path, "md")
        md_seconds = elapsed(started)
        print("md：%d bytes（%.1f KB）%.3fs" % (os.path.getsize(md_path), os.path.getsize(md_path) / 1024.0, md_seconds))

    if not args.skip_video and args.video:
        try:
            video_entry = client.stat(args.video)
        except NasError:
            video_entry = None
        if video_entry and not video_entry["isdir"]:
            started = time.perf_counter()
            video_thumb, _ = get_thumb(args.video, "sm")
            video_seconds = elapsed(started)
            video_bytes = os.path.getsize(video_thumb)
            print("视频首帧：%d bytes（%.1f KB）%.3fs" % (video_bytes, video_bytes / 1024.0, video_seconds))
            check("thumb.video", video_bytes < 40 * 1024, "%d bytes / %.3fs" % (video_bytes, video_seconds))
        else:
            print("视频样例不存在，跳过视频缩略图。")

    print("\n== 原图流式下载 ==")
    if image_path:
        stat_entry = client.stat(image_path)
        started = time.perf_counter()
        stream = client.open_stream(image_path, start=0, end=1024 * 1024 - 1)
        try:
            payload = b"".join(stream.iter_content(256 * 1024))
            status_code = stream.status_code
            total_size = stream.total_size
            mime = stream.mime
        finally:
            stream.close()
        stream_seconds = elapsed(started)
        speed = (len(payload) / 1024.0 / 1024.0) / stream_seconds if stream_seconds else 0
        print(
            "Range 0-1MB：status=%s bytes=%d total=%d mime=%s %.3fs（%.1f MB/s）"
            % (status_code, len(payload), total_size, mime, stream_seconds, speed)
        )
        check(
            "stream.range",
            status_code == 206 and len(payload) == 1024 * 1024 and total_size == stat_entry["size"],
            "206 / 1MB / total=%d" % total_size,
        )

    print("\n== 建目录 ==")
    if config.allow_write:
        started = time.perf_counter()
        folder = client.create_folder(config.root, "_smoke")
        mkdir_seconds = elapsed(started)
        print("mkdir：%s（%.3fs）" % (folder["path"], mkdir_seconds))
        check("mkdir", folder.get("ok") is True and folder.get("path", "").endswith("/_smoke"), folder["path"])
    else:
        print("NAS_ALLOW_WRITE=false，跳过写操作。")

    print("\n== 上传（重名自动加后缀，不覆盖） ==")
    uploaded = []
    smoke_dir = config.root + "/_smoke"
    if config.allow_write:
        name = "nas-smoke-%d.txt" % int(time.time())
        body_one = b"novai nas smoke one %d" % int(time.time())
        body_two = b"novai nas smoke two %d" % int(time.time())
        started = time.perf_counter()
        first = client.upload(smoke_dir, name, body_one)
        first_seconds = elapsed(started)
        started = time.perf_counter()
        second = client.upload(smoke_dir, name, body_two)
        second_seconds = elapsed(started)
        print("上传 1：%s（%.3fs）" % (first["path"], first_seconds))
        print("上传 2：%s（%.3fs）" % (second["path"], second_seconds))
        uploaded = [first["path"], second["path"]]
        check("upload.first", client.stat(first["path"])["size"] == len(body_one), human_bytes(len(body_one)))
        check(
            "upload.suffix",
            second["name"] != name and " (" in second["name"] and second["name"].endswith(".txt"),
            second["name"],
        )
        with client.open_stream(second["path"]) as stream:
            readback = b"".join(stream.iter_content(65536))
        check("upload.readback", readback == body_two, "%d bytes 回读一致" % len(readback))
        print("留在网盘（按新规则由人工清理）：%s" % "、".join(uploaded))

    print("\n== SQLite 索引 ==")
    temp_dir = tempfile.mkdtemp(prefix="nas-smoke-index-")
    db_path = os.path.join(temp_dir, "index.sqlite3")
    try:
        index = NasIndex(client=client, config=config, db_path=db_path)
        started = time.perf_counter()
        scan_root = index.scan(config.root)
        root_scan_seconds = elapsed(started)
        started = time.perf_counter()
        scan_workflow = index.scan(args.workflow)
        workflow_scan_seconds = elapsed(started)
        started = time.perf_counter()
        rescan_workflow = index.scan(args.workflow)
        rescan_seconds = elapsed(started)
        print(
            "扫描 素材：dirs=%d files=%d changed=%d removed=%d %.3fs"
            % (scan_root["directories"], scan_root["files"], scan_root["changed"], scan_root["removed"], root_scan_seconds)
        )
        print(
            "扫描 优秀案例工作流：dirs=%d files=%d changed=%d %.3fs"
            % (
                scan_workflow["directories"], scan_workflow["files"],
                scan_workflow["changed"], workflow_scan_seconds,
            )
        )
        print("增量重扫：changed=%d %.3fs" % (rescan_workflow["changed"], rescan_seconds))
        hits = index.query("黄梦婕", limit=20)
        print("检索「黄梦婕」：%d 条" % len(hits))
        for hit in hits:
            print("  - %s" % hit["name"])
        check("index.scan", scan_workflow["complete"] and scan_workflow["files"] >= 1, "files=%d" % scan_workflow["files"])
        check("index.incremental", rescan_workflow["changed"] == 0, "changed=%d" % rescan_workflow["changed"])
        check("index.query", len(hits) >= 1, "%d 条" % len(hits))
        print("索引统计：%s" % json.dumps(index.stats(), ensure_ascii=False))
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)

    print("\n== 汇总 ==")
    if failures:
        print("失败项：%s" % "、".join(failures))
    else:
        print("全部通过。")
    if args.json:
        print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 1 if failures else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except NasError as exc:
        print("冒烟中断：%s: %s" % (exc.__class__.__name__, exc))
        sys.exit(1)
