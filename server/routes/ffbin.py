# -*- coding: utf-8 -*-
"""macOS / Linux 的 ffmpeg 按需下载接口（Windows 仍随包内置）。

- GET  /api/media/ffmpeg          是否已装 / 组件大小 / 下载源是否可用
- POST /api/media/ffmpeg/install  开始异步下载安装
- GET  /api/media/ffmpeg/status   轮询下载/安装进度

装到 <NOVAI_DATA_DIR>/bin/ffmpeg，并注入 FFMPEG_PATH/FFPROBE_PATH；失败只影响视频压缩/导出。
"""
from __future__ import annotations

from fastapi import APIRouter
from fastapi.responses import JSONResponse

from server import ffbin

router = APIRouter(prefix="/api/media", tags=["media-bin"])

ffbin.bootstrap()


@router.get("/ffmpeg")
def media_ffmpeg():
    return ffbin.status()


@router.post("/ffmpeg/install")
def media_ffmpeg_install():
    result = ffbin.start_install()
    if not result.get("ok"):
        return JSONResponse(status_code=409, content=result)
    return result


@router.get("/ffmpeg/status")
def media_ffmpeg_status():
    return {"ok": True, **ffbin.install_state()}
