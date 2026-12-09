#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""split_layers.py —— 智能画布「拆分图层」后端接口（beat 接入）。

- POST /api/canvas/split
- GET  /api/canvas/split/files/{job_id}/{file_name}
- GET  /api/canvas/split/health
- GET  /api/canvas/split/fonts

流程在 server/split_engine/pipeline.py：分割主体 → 提取文字 → 补全背景，三步失败不连坐。
输入支持 image（dataURL）/ assetRef（本机素材地址）/ path（同机素材文件）；
返回 bbox 是原图整数像素，png 只裁到 bbox 大小、原图分辨率；不返回 credits（前端不展示积分）。
"""
from __future__ import annotations

import asyncio
import logging
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlsplit

from fastapi import APIRouter, Request
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

router = APIRouter(prefix="/api/canvas", tags=["split-layers"])
logger = logging.getLogger("novai.split")


class SplitSelection(BaseModel):
    x: float = 0
    y: float = 0
    w: float = 0
    h: float = 0


class SplitRequest(BaseModel):
    image: Optional[str] = None
    # 画布素材地址（/assets/...、/output/... 或同源绝对地址）与同机素材路径
    assetRef: Optional[str] = None
    path: Optional[str] = None
    mode: Optional[str] = None
    prompt: Optional[str] = None
    selection: Optional[SplitSelection] = None
    maxLayers: Optional[int] = None
    # 高清补全：local / cloud / auto（默认 auto：洞面积 > 15% 才走云端）
    fill: Optional[str] = None
    cloudFill: Optional[bool] = None
    text: Optional[bool] = None


_MAIN_ROOTS_READY = {"done": False}


def _register_main_roots() -> None:
    """把主后端真实的 assets/output 目录告诉 split_engine（它的 data_root 可能不是主数据根）。"""
    if _MAIN_ROOTS_READY["done"]:
        return
    _MAIN_ROOTS_READY["done"] = True
    try:
        from server.split_engine import image_io

        roots = []
        try:
            import main as _main

            roots.extend([Path(_main.ASSETS_DIR), Path(_main.OUTPUT_DIR)])
        except Exception:  # noqa: BLE001 - 单独跑引擎时没有 main
            pass
        image_io.register_roots(roots)
    except Exception:  # noqa: BLE001
        logger.warning("注册素材目录失败", exc_info=True)


def _modules() -> Dict[str, Any]:
    """延迟加载：numpy/scipy/Pillow 缺失时不影响 NOVAI 主服务启动。"""
    from server.split_engine import cloud, config, errors, export, image_io, pipeline, store

    return {
        "cloud": cloud,
        "config": config,
        "errors": errors,
        "export": export,
        "image_io": image_io,
        "pipeline": pipeline,
        "store": store,
    }


def _error_body(code: str, message: str) -> Dict[str, Any]:
    return {"ok": False, "error": {"code": code, "message": message}}


def _error(code: str, message: str, status: int) -> JSONResponse:
    return JSONResponse(status_code=status, content=_error_body(code, message))


def _base_url(request: Request) -> str:
    return str(request.base_url).rstrip("/")


def _clamp_selection(selection: SplitSelection, width: int, height: int) -> Dict[str, int]:
    x = min(max(0.0, float(selection.x)), width - 1)
    y = min(max(0.0, float(selection.y)), height - 1)
    w = min(max(1.0, float(selection.w)), width - x)
    h = min(max(1.0, float(selection.h)), height - y)
    return {"x": int(round(x)), "y": int(round(y)), "w": int(round(w)), "h": int(round(h))}


def _dedupe(items: List[str]) -> List[str]:
    seen = set()
    result: List[str] = []
    for item in items:
        if item and item not in seen:
            seen.add(item)
            result.append(item)
    return result


def _fill_mode(payload: SplitRequest) -> tuple:
    """返回 (allow_cloud_auto, force_cloud)；fill 参数兼容 local/cloud/auto。"""
    raw = str(payload.fill or "auto").strip().lower()
    if raw not in ("local", "cloud", "auto"):
        raw = "auto"
    forced = bool(payload.cloudFill) or raw == "cloud"
    return raw != "local", forced


@router.get("/split/health")
def split_health():
    try:
        from server.split_engine import cloud, config, matting, ocr

        from server.split_engine import inpaint as inpaint_engine
    except Exception as exc:  # noqa: BLE001
        logger.exception("拆分引擎加载失败")
        return _error("ENGINE_FAILED", "拆分引擎依赖缺失：%s" % exc, 500)
    try:
        manual = matting._manual_entry()
        variant = "manual" if manual else config.matting_variant()
        base_file = matting._find_file(matting.VARIANTS["base"]["file"])
        hr_file = matting._find_file(matting.VARIANTS["hr"]["file"])
        matting_ready = bool(base_file or hr_file or (manual and manual.get("path")))
        inpaint_ready = bool(inpaint_engine._model_path()[0])
    except Exception:  # noqa: BLE001 - 状态接口不能因为探测失败而 500
        logger.warning("拆分引擎状态探测失败", exc_info=True)
        variant, matting_ready, inpaint_ready = "unknown", False, False
    return {
        "ok": True,
        "engine": config.effective_engine(),
        "tesseract": ocr.is_available(),
        "vision": config.vision_ready(),
        "cloud": {
            "credits": cloud.credits_ready(),
            "selfKey": cloud.self_key_vision_ready(),
            "cloudFill": cloud.self_key_fill_ready(),
        },
        "matting": {"variant": variant, "ready": matting_ready},
        "inpaint": {"ready": inpaint_ready},
    }


@router.get("/split/fonts")
def split_fonts():
    try:
        from server.split_engine import fonts as font_engine
    except Exception as exc:  # noqa: BLE001
        logger.exception("字体索引加载失败")
        return _error("ENGINE_FAILED", "字体索引不可用：%s" % exc, 500)
    try:
        items = font_engine.families()
    except Exception as exc:  # noqa: BLE001
        logger.exception("字体索引读取失败")
        return _error("ENGINE_FAILED", "字体索引读取失败：%s" % exc, 500)
    return {"ok": True, "fonts": items}


def _do_split(
    modules: Dict[str, Any],
    payload: SplitRequest,
    request_base: str,
    cancel: threading.Event,
    started: float,
) -> Tuple[int, Dict[str, Any]]:
    """同步拆分：读图解码、跑流水线、逐层编码落盘、写 meta 都在这里，由线程池执行不占事件循环。"""
    split_error = modules["errors"].SplitError
    if not any(str(value or "").strip() for value in (payload.image, payload.assetRef, payload.path)):
        return 400, _error_body("INVALID_ARGS", "缺少 image / assetRef / path（至少给一个）")

    mode = (payload.mode or "auto").strip().lower()
    if mode not in {"auto", "custom"}:
        return 400, _error_body("INVALID_ARGS", "mode 必须是 auto 或 custom")

    prompt = (payload.prompt or "").strip()
    if len(prompt) > 300:
        prompt = prompt[:300]

    if mode == "custom" and not prompt and payload.selection is None:
        return 400, _error_body("INVALID_ARGS", "custom 模式需要 prompt 或 selection 至少一个")

    max_available = 16 if mode == "auto" else 24
    requested = payload.maxLayers
    if requested is not None and (not isinstance(requested, int) or isinstance(requested, bool)):
        return 400, _error_body("INVALID_ARGS", "maxLayers 必须是整数")
    max_layers = min(max_available, max(2, int(requested or max_available)))
    allow_cloud, force_cloud = _fill_mode(payload)

    store = modules["store"]
    try:
        store.prune()
        _register_main_roots()
        loaded = modules["image_io"].load_source(
            image=payload.image,
            asset_ref=payload.assetRef,
            path=payload.path,
            request_host=urlsplit(request_base).hostname or "",
        )

        selection = None
        if payload.selection is not None:
            if payload.selection.w <= 0 or payload.selection.h <= 0:
                return 400, _error_body("INVALID_ARGS", "selection 的 w/h 必须大于 0")
            selection = _clamp_selection(payload.selection, loaded.width, loaded.height)

        result = modules["pipeline"].run(
            loaded,
            mode=mode,
            prompt=prompt,
            selection=selection,
            max_layers=max_layers,
            want_text=payload.text if payload.text is not None else True,
            force_cloud_fill=force_cloud,
            allow_cloud=allow_cloud,
            should_cancel=cancel.is_set,
        )
        if not result.layers:
            return 500, _error_body("ENGINE_FAILED", "引擎未生成任何图层")

        job_id, job_dir = store.new_job()
        files_base = "%s/api/canvas/split/files/%s" % (request_base, job_id)
        layers: List[Dict[str, Any]] = []
        meta_layers: List[Dict[str, Any]] = []
        for draft in result.layers:
            layer_id = draft.id or "L%d" % (len(layers) + 1)
            saved = modules["export"].save_layer(
                job_dir, layer_id, draft.image, draft.bbox, result.width, result.height
            )
            bbox = modules["export"].clamp_bbox(draft.bbox, result.width, result.height)
            layer: Dict[str, Any] = {
                "id": layer_id,
                "name": draft.name,
                "type": draft.kind,
                "role": draft.role,
                "z": int(draft.z),
                "bbox": {"x": bbox[0], "y": bbox[1], "w": bbox[2], "h": bbox[3]},
                "png": "%s/%s" % (files_base, saved["png"]),
                "thumb": "%s/%s" % (files_base, saved["thumb"]),
                "visible": True,
            }
            if draft.kind == "text":
                layer["text"] = draft.text or ""
                layer["style"] = draft.style or {}
                layer["confidence"] = draft.confidence if draft.confidence is not None else 0.8
            layers.append(layer)

            meta_layer = {
                "id": layer_id,
                "name": draft.name,
                "type": draft.kind,
                "role": draft.role,
                "z": layer["z"],
                "bbox": layer["bbox"],
                "pngFile": saved["png"],
                "thumbFile": saved["thumb"],
                "pngBytes": saved["pngBytes"],
                "visible": True,
            }
            if draft.kind == "text":
                meta_layer["text"] = draft.text
                meta_layer["style"] = draft.style
                meta_layer["confidence"] = layer["confidence"]
            meta_layers.append(meta_layer)
    except split_error as exc:
        return exc.status, _error_body(exc.code, exc.message)
    except Exception as exc:  # noqa: BLE001
        logger.exception("拆分失败")
        return 500, _error_body("ENGINE_FAILED", "拆分引擎内部错误：%s" % exc)

    duration_ms = int(round((time.perf_counter() - started) * 1000))
    warnings = _dedupe(result.warnings)
    response = {
        "ok": True,
        "jobId": job_id,
        "mode": mode,
        "engine": result.engine,
        "width": result.width,
        "height": result.height,
        "durationMs": duration_ms,
        "layers": layers,
        "warnings": warnings,
        # 追加字段（不破坏旧前端）：源图哈希 + 尺寸、补全方式、各步耗时
        "source": {
            "sha256": result.source_sha256,
            "width": result.width,
            "height": result.height,
            "bytes": int(loaded.source_bytes or 0),
        },
        "fill": result.fill,
        "cloudBundle": bool(result.cloud_bundle),
        "timings": result.timings,
    }
    try:
        store.write_meta(
            job_dir,
            {
                "ok": True,
                "jobId": job_id,
                "mode": mode,
                "engine": result.engine,
                "width": result.width,
                "height": result.height,
                "durationMs": duration_ms,
                "layerCount": len(layers),
                "textLayerCount": sum(1 for layer in layers if layer["type"] == "text"),
                "warnings": warnings,
                "createdAt": datetime.now().astimezone().isoformat(timespec="seconds"),
                "source": response["source"],
                "fill": result.fill,
                "cloudBundle": bool(result.cloud_bundle),
                "timings": result.timings,
                "request": {
                    "mode": mode,
                    "prompt": prompt,
                    "selection": selection,
                    "maxLayers": max_layers,
                    "fill": payload.fill or "auto",
                },
                "layers": meta_layers,
            },
        )
    except OSError:
        logger.warning("写入任务元信息失败 job=%s", job_id)

    logger.info(
        "split job=%s mode=%s engine=%s layers=%d text=%d fill=%s duration=%dms",
        job_id,
        mode,
        result.engine,
        len(layers),
        sum(1 for layer in layers if layer["type"] == "text"),
        result.fill,
        duration_ms,
    )
    return 200, response


@router.post("/split")
async def split_layers(payload: SplitRequest, request: Request):
    started = time.perf_counter()
    try:
        modules = _modules()
    except Exception as exc:  # noqa: BLE001
        logger.exception("拆分引擎加载失败")
        return _error("ENGINE_FAILED", "拆分引擎依赖缺失：%s" % exc, 500)

    # 客户端断开（用户点停止 / 关页面 / 网络断）就是不要这次拆分了：
    # 每 0.2s 问一次连接状态，断开后置位，流水线在下一步之前停下并主动 finish 拆解单，不多扣后续步骤。
    cancel = threading.Event()

    async def watch_disconnect() -> None:
        while not cancel.is_set():
            await asyncio.sleep(0.2)
            if await request.is_disconnected():
                cancel.set()
                return

    watcher = asyncio.create_task(watch_disconnect())
    try:
        status, body = await run_in_threadpool(
            _do_split, modules, payload, _base_url(request), cancel, started
        )
    except Exception as exc:  # noqa: BLE001
        logger.exception("拆分失败")
        return _error("ENGINE_FAILED", "拆分引擎内部错误：%s" % exc, 500)
    finally:
        watcher.cancel()
        try:
            await watcher
        except asyncio.CancelledError:
            pass
    return JSONResponse(status_code=status, content=body)


@router.get("/split/files/{job_id}/{file_name}")
def split_layer_file(job_id: str, file_name: str):
    try:
        store = _modules()["store"]
    except Exception as exc:  # noqa: BLE001
        logger.exception("拆分任务存储加载失败")
        return _error("ENGINE_FAILED", "拆分引擎依赖缺失：%s" % exc, 500)

    try:
        directory = store.resolve_job_dir(job_id)
    except FileNotFoundError:
        return _error("NOT_FOUND", "job 不存在或已过期", 404)

    if not store.valid_file_name(file_name):
        return _error("NOT_FOUND", "文件不存在", 404)

    path = (directory / file_name).resolve()
    if path.parent != directory or not path.is_file():
        return _error("NOT_FOUND", "文件不存在", 404)

    return FileResponse(
        path,
        media_type="image/png",
        headers={"Cache-Control": "public, max-age=86400"},
    )
