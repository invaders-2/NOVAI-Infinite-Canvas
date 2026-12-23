#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""split_layers.py —— 智能画布「拆分图层」后端接口（beat 接入）。

- POST /api/canvas/split                开拆（云端默认；SPLIT_ENGINE=local 才是旧本地实现）
- GET  /api/canvas/split/quote          报价：可用性 + 模式 + 预计积分 + 档位 + 层数上限
- GET  /api/canvas/split/status/{jobId} 任务状态 / 刷新后接着等（按落盘 task id resume）
- POST /api/canvas/split/cancel         用户停止：立刻取消上游任务（一个/三个都取消）
- GET  /api/canvas/split/files/{job}/{f} 图层 PNG
- GET  /api/canvas/split/health         引擎状态
- GET  /api/canvas/split/fonts          本机字体索引（文字层换字体用）
- GET  /api/canvas/split/erase/quote    手动擦字报价（普通生图 1 张）
- POST /api/canvas/split/erase          手动擦字：把压在人物/物件层上的文字重绘掉（一次普通生图，不带拆解头）
- POST /api/canvas/split/layer-pixels   单层改用原图像素重合成（纯本地、不收费、不打上游）
- GET/POST/DELETE /api/canvas/split/own-key  「设置 → 自带 Key」读写（只服务拆分图层，0600 落盘）
- POST /api/canvas/split/own-key/test    用这把 Key 拉模型列表 + 最小 chat（不落盘、不回显 Key）

流程在 server/split_engine/pipeline_cloud.py（云端）与 pipeline.py（本地）：
预处理补边 → 提交原生分层任务 → 轮询（可取消/可恢复）→ 结果落盘转存 → 裁回原图 →
上游 RGBA 原样落层（一张上游图 = 一层，顺序/名字跟上游）→ 文字层 OCR。
返回 bbox 是原图整数像素，png 只裁到 bbox 大小、原图分辨率。
"""
from __future__ import annotations

import asyncio
import base64
import io
import logging
import sys
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlsplit

from fastapi import APIRouter, Request
from fastapi.responses import FileResponse, JSONResponse
from PIL import Image
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

router = APIRouter(prefix="/api/canvas", tags=["split-layers"])
logger = logging.getLogger("novai.split")

# GET status 最多等这么久（长轮询）：够覆盖大多数收尾，又不至于把代理挂死
STATUS_WAIT_SECONDS = 20.0
MAX_STEPS = 12
# 层的像素来源：upstream（默认，直接用上游拆出来的 RGBA）/ original（用原图重合成）
PIXEL_SOURCE_DEFAULT = "upstream"
PIXEL_SOURCE_ORIGINAL = "original"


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
    # 高清补全：local / cloud / auto（旧本地流水线用；云端分层恒为模型补背景）
    fill: Optional[str] = None
    cloudFill: Optional[bool] = None
    text: Optional[bool] = None
    # 只重试部分步骤（云端：按角色过滤，前端「部分失败重试」用）
    steps: Optional[List[str]] = None


class SplitCancelRequest(BaseModel):
    jobId: str = ""


class EraseBox(BaseModel):
    x: float = 0
    y: float = 0
    w: float = 0
    h: float = 0


class EraseRegion(BaseModel):
    image: Optional[str] = None
    bbox: Optional[EraseBox] = None


class LayerPixelsRequest(BaseModel):
    image: Optional[str] = None
    assetRef: Optional[str] = None   # noqa: N815 - 前端契约
    layer: Optional[EraseRegion] = None
    # 文字层改用原图像素时走墨色掩码重建（rebuild_text_layer），缺省按图片层处理
    text: Optional[bool] = None


class LayerOcrRequest(BaseModel):
    image: Optional[str] = None
    assetRef: Optional[str] = None   # noqa: N815 - 前端契约
    layer: Optional[EraseRegion] = None
    mode: Optional[str] = None


class OwnKeyRequest(BaseModel):
    baseUrl: Optional[str] = None     # noqa: N815 - 前端契约
    apiKey: Optional[str] = None      # noqa: N815
    chatModel: Optional[str] = None   # noqa: N815
    splitModel: Optional[str] = None  # noqa: N815


class EraseRequest(BaseModel):
    mode: Optional[str] = None
    image: Optional[str] = None
    assetRef: Optional[str] = None   # noqa: N815 - 前端契约
    layer: Optional[EraseRegion] = None
    texts: Optional[List[EraseRegion]] = None
    resolution: Optional[str] = None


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
    """延迟加载轻量模块：numpy/scipy/Pillow 缺失时不影响 NOVAI 主服务启动。

    本地实现（抠图/OCR/补全）只在 engine.run 里按 SPLIT_ENGINE=local 才 import。"""
    from server.split_engine import cloud, config, engine, errors, export, image_io, jobs, providers, store

    return {
        "cloud": cloud,
        "config": config,
        "engine": engine,
        "errors": errors,
        "export": export,
        "image_io": image_io,
        "jobs": jobs,
        "providers": providers,
        "store": store,
    }


def _error_body(code: str, message: str) -> Dict[str, Any]:
    return {"ok": False, "error": {"code": code, "message": message}}


def _error(code: str, message: str, status: int) -> JSONResponse:
    return JSONResponse(status_code=status, content=_error_body(code, message))


def _base_url(request: Request) -> str:
    return str(request.base_url).rstrip("/")


def _files_base(request_base: str, job_id: str) -> str:
    return "%s/api/canvas/split/files/%s" % (request_base, job_id)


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
    """返回 (allow_cloud_auto, force_cloud)；fill 参数兼容 local/cloud/auto（本地流水线用）。"""
    raw = str(payload.fill or "auto").strip().lower()
    if raw not in ("local", "cloud", "auto"):
        raw = "auto"
    forced = bool(payload.cloudFill) or raw == "cloud"
    return raw != "local", forced


def _parse_selection(raw: str) -> Optional[SplitSelection]:
    """报价/查询参数里的 selection 是 "x,y,w,h"（前端契约）。"""
    parts = [part for part in str(raw or "").split(",") if part.strip()]
    if len(parts) != 4:
        return None
    try:
        x, y, w, h = (float(part) for part in parts)
    except ValueError:
        return None
    return SplitSelection(x=x, y=y, w=w, h=h)


def _clean_steps(steps: Optional[List[str]]) -> Optional[List[str]]:
    if not steps:
        return None
    cleaned: List[str] = []
    for item in steps[:MAX_STEPS]:
        value = str(item or "").strip().lower()[:32]
        if value and value not in cleaned:
            cleaned.append(value)
    return cleaned or None


# ───────────────────────── 落盘 / 响应 ─────────────────────────
def _main_module():
    """只为复用现有 asset 导入：主后端在本进程里才用（单独跑引擎/测试时不 import main）。"""
    module = sys.modules.get("main")
    return module if module is not None else None


def _import_layer_assets(job_id: str, job_dir: Path, layers: List[Dict[str, Any]],
                         meta_layers: List[Dict[str, Any]]) -> None:
    """结果 PNG 立刻转存本地素材库：任务目录 24h 会被清理，素材库不会。"""
    module = _main_module()
    store_bytes = getattr(module, "store_uploaded_bytes", None) if module is not None else None
    if not callable(store_bytes):
        return
    for layer, meta_layer in zip(layers, meta_layers):
        try:
            raw = (job_dir / meta_layer["pngFile"]).read_bytes()
            url = store_bytes(
                raw,
                "%s-%s.png" % (job_id, meta_layer["id"]),
                "output",
                "%s-%s" % (job_id, meta_layer.get("name") or meta_layer["id"]),
            )
        except Exception:  # noqa: BLE001 - 转存失败不影响拆分结果
            logger.info("图层转存素材库失败 job=%s layer=%s", job_id, meta_layer.get("id"), exc_info=True)
            continue
        if url:
            layer["assetUrl"] = url
            meta_layer["assetUrl"] = url


def _save_layers(modules: Dict[str, Any], job_dir: Path, job_id: str, result,
                 request_base: str) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    export = modules["export"]
    files_base = _files_base(request_base, job_id)
    layers: List[Dict[str, Any]] = []
    meta_layers: List[Dict[str, Any]] = []
    for draft in result.layers:
        layer_id = draft.id or "L%d" % (len(layers) + 1)
        overlap = int(getattr(draft, "text_overlap", 0) or 0)
        if draft.kind == "text" or draft.role == "background":
            overlap = 0
        saved = export.save_layer(job_dir, layer_id, draft.image, draft.bbox, result.width,
                                  result.height, text_overlap=overlap)
        bbox = export.clamp_bbox(draft.bbox, result.width, result.height)
        pixel_source = str(getattr(draft, "pixel_source", "") or PIXEL_SOURCE_DEFAULT)
        layer: Dict[str, Any] = {
            "id": layer_id,
            "name": draft.name,
            "type": draft.kind,
            "role": draft.role,
            "z": int(draft.z),
            "bbox": {"x": bbox[0], "y": bbox[1], "w": bbox[2], "h": bbox[3]},
            "png": "%s/%s" % (files_base, saved["png"]),
            "thumb": "%s/%s" % (files_base, saved["thumb"]),
            "pixelSource": pixel_source,
            "visible": True,
        }
        if overlap > 0:
            layer["textOverlap"] = overlap
        if draft.kind == "text":
            layer["text"] = draft.text or ""
            layer["style"] = draft.style or {}
            layer["confidence"] = draft.confidence if draft.confidence is not None else 0.8
        layer_meta = getattr(draft, "meta", None) or {}
        if isinstance(layer_meta, dict) and layer_meta:
            layer["meta"] = layer_meta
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
            "pixelSource": pixel_source,
            "visible": True,
        }
        if "meta" in layer:
            meta_layer["meta"] = layer["meta"]
        if overlap > 0:
            meta_layer["textOverlap"] = overlap
        if draft.kind == "text":
            meta_layer["text"] = draft.text
            meta_layer["style"] = draft.style
            meta_layer["confidence"] = layer["confidence"]
        meta_layers.append(meta_layer)
    _import_layer_assets(job_id, job_dir, layers, meta_layers)
    for meta_layer, layer in zip(meta_layers, layers):
        if layer.get("assetUrl"):
            meta_layer["assetUrl"] = layer["assetUrl"]
    return layers, meta_layers


def _finalize_job(modules: Dict[str, Any], job, result, request_base: str, mode: str,
                  started: float, payload_steps=None) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """逐层落盘 + 转存素材库 + 写 meta.json/job.json；返回 (响应体, 元信息)。"""
    layer_started = time.perf_counter()
    layers, meta_layers = _save_layers(modules, job.directory, job.job_id, result, request_base)
    timings = dict(result.timings or {})
    timings["saveMs"] = int(round((time.perf_counter() - layer_started) * 1000))
    timings["totalMs"] = int(round((time.perf_counter() - started) * 1000))
    duration_ms = timings["totalMs"]
    warnings = _dedupe(result.warnings)
    extra = dict(getattr(result, "extra", {}) or {})
    partial = getattr(result, "partial", None) or {"ok": True, "failed_steps": []}
    price = getattr(result, "price", None) or {}
    body: Dict[str, Any] = {
        "ok": True,
        "jobId": job.job_id,
        "mode": mode,
        "engine": result.engine,
        "width": result.width,
        "height": result.height,
        "durationMs": duration_ms,
        "layers": layers,
        "warnings": warnings,
        "partial": partial,
        "price": price,
        "resolution": getattr(result, "resolution", "") or "",
        "model": getattr(result, "model", "") or "",
        "cloud": {
            "mode": extra.get("mode"),
            "fallback": bool(extra.get("fallback")),
            "plan": extra.get("plan"),
            "taskIds": extra.get("taskIds"),
            "cost": extra.get("upstreamCost"),
        },
        "source": {
            "sha256": result.source_sha256,
            "width": result.width,
            "height": result.height,
            "bytes": 0,
        },
        "fill": result.fill,
        "cloudBundle": bool(result.cloud_bundle),
        "timings": timings,
    }
    body["source"]["bytes"] = int((extra.get("sourceBytes") or 0))
    meta: Dict[str, Any] = {
        "ok": True,
        "jobId": job.job_id,
        "mode": mode,
        "engine": result.engine,
        "width": result.width,
        "height": result.height,
        "durationMs": duration_ms,
        "layerCount": len(layers),
        "textLayerCount": sum(1 for layer in layers if layer["type"] == "text"),
        "warnings": warnings,
        "createdAt": datetime.now().astimezone().isoformat(timespec="seconds"),
        "source": body["source"],
        "fill": result.fill,
        "cloudBundle": bool(result.cloud_bundle),
        "timings": timings,
        "partial": partial,
        "price": price,
        "resolution": body["resolution"],
        "model": body["model"],
        "cloud": body["cloud"],
        "request": {
            "mode": mode,
            "prompt": extra.get("prompt") or "",
            "selection": extra.get("selection"),
            "maxLayers": extra.get("maxLayers"),
            "fill": extra.get("fill") or "auto",
            "steps": list(payload_steps or []),
        },
        "layers": meta_layers,
    }
    try:
        modules["store"].write_meta(job.directory, meta)
    except OSError:
        logger.warning("写入任务元信息失败 job=%s", job.job_id)
    modules["jobs"].finish(job, meta)
    logger.info(
        "split job=%s mode=%s engine=%s layers=%d text=%d partial=%s duration=%dms",
        job.job_id, mode, result.engine, len(layers),
        sum(1 for layer in layers if layer["type"] == "text"),
        bool(partial.get("failed_steps")), duration_ms,
    )
    return body, meta


def _body_from_meta(meta: Dict[str, Any], job_id: str, request_base: str) -> Dict[str, Any]:
    """把落盘的元信息还原成和 POST /split 一样的响应（刷新后 resume / 轮询用）。"""
    files_base = _files_base(request_base, job_id)
    layers: List[Dict[str, Any]] = []
    for item in meta.get("layers") or []:
        if not isinstance(item, dict):
            continue
        layer: Dict[str, Any] = {
            "id": item.get("id"),
            "name": item.get("name"),
            "type": item.get("type"),
            "role": item.get("role"),
            "z": int(item.get("z") or 0),
            "bbox": item.get("bbox") or {"x": 0, "y": 0, "w": 0, "h": 0},
            "png": "%s/%s" % (files_base, item.get("pngFile")),
            "thumb": "%s/%s" % (files_base, item.get("thumbFile")),
            "pixelSource": item.get("pixelSource") or PIXEL_SOURCE_DEFAULT,
            "visible": bool(item.get("visible", True)),
        }
        if item.get("textOverlap"):
            layer["textOverlap"] = int(item["textOverlap"])
        if item.get("type") == "text":
            layer["text"] = item.get("text") or ""
            layer["style"] = item.get("style") or {}
            layer["confidence"] = item.get("confidence")
        if item.get("assetUrl"):
            layer["assetUrl"] = item["assetUrl"]
        if isinstance(item.get("meta"), dict) and item["meta"]:
            layer["meta"] = item["meta"]
        layers.append(layer)
    source = dict(meta.get("source") or {})
    return {
        "ok": True,
        "jobId": job_id,
        "state": "done",
        "mode": meta.get("mode") or "auto",
        "engine": meta.get("engine") or "",
        "width": meta.get("width") or 0,
        "height": meta.get("height") or 0,
        "durationMs": meta.get("durationMs") or 0,
        "layers": layers,
        "warnings": meta.get("warnings") or [],
        "partial": meta.get("partial") or {"ok": True, "failed_steps": []},
        "price": meta.get("price") or {},
        "resolution": meta.get("resolution") or "",
        "model": meta.get("model") or "",
        "cloud": meta.get("cloud") or {},
        "source": source,
        "fill": meta.get("fill") or "cloud",
        "cloudBundle": bool(meta.get("cloudBundle")),
        "timings": meta.get("timings") or {},
    }


# ───────────────────────── 拆分 ─────────────────────────
def _do_split(
    modules: Dict[str, Any],
    payload: SplitRequest,
    request_base: str,
    holder: Dict[str, Any],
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

    steps = _clean_steps(payload.steps)
    if mode == "custom" and not prompt and payload.selection is None and not steps:
        return 400, _error_body("INVALID_ARGS", "custom 模式需要 prompt 或 selection 至少一个")

    max_available = 16 if mode == "auto" else 24
    requested = payload.maxLayers
    if requested is not None and (not isinstance(requested, int) or isinstance(requested, bool)):
        return 400, _error_body("INVALID_ARGS", "maxLayers 必须是整数")
    max_layers = min(max_available, max(2, int(requested or max_available)))
    allow_cloud, force_cloud = _fill_mode(payload)

    config = modules["config"]
    cloud_engine = config.engine_mode() == config.ENGINE_CLOUD
    store = modules["store"]
    job = None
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

        if cloud_engine:
            # 云端任务先建目录再提交：任务号立刻能落盘，刷新后按 jobId 接着等
            job_id, job_dir = store.new_job()
            job = modules["jobs"].create(job_id, job_dir, {
                "state": "running",
                "engine": "cloud",
                "createdAt": int(time.time() * 1000),
                "source": {"sha256": loaded.sha256, "width": loaded.width,
                           "height": loaded.height, "bytes": int(loaded.source_bytes or 0)},
                "request": {"mode": mode, "prompt": prompt, "selection": selection,
                            "text": payload.text if payload.text is not None else True,
                            "maxLayers": max_layers, "steps": steps or []},
            })
            holder["job"] = job
            try:
                from server.split_engine import pipeline_cloud

                pipeline_cloud.save_source(job, loaded)
            except Exception:  # noqa: BLE001 - 源图没存下只影响 resume
                logger.warning("源图落盘失败 job=%s", job_id, exc_info=True)

        result = modules["engine"].run(
            loaded,
            mode=mode,
            prompt=prompt,
            selection=selection,
            max_layers=max_layers,
            want_text=payload.text if payload.text is not None else True,
            force_cloud_fill=force_cloud,
            allow_cloud=allow_cloud,
            should_cancel=cancel.is_set,
            job=job,
            steps=steps,
        )
        if not result.layers:
            raise split_error("ENGINE_FAILED", "引擎未生成任何图层", 500)

        result.extra = dict(getattr(result, "extra", {}) or {})
        result.extra.setdefault("prompt", prompt)
        result.extra.setdefault("selection", selection)
        result.extra.setdefault("maxLayers", max_layers)
        result.extra.setdefault("fill", payload.fill or "auto")
        result.extra["sourceBytes"] = int(loaded.source_bytes or 0)

        if job is None:
            job_id, job_dir = store.new_job()
            job = modules["jobs"].create(job_id, job_dir, {
                "state": "running",
                "engine": result.engine,
                "createdAt": int(time.time() * 1000),
            })
            holder.setdefault("job", job)
        body, _meta = _finalize_job(modules, job, result, request_base, mode, started, steps)
        return 200, body
    except split_error as exc:
        if job is not None:
            if exc.code == "CANCELLED":
                modules["jobs"].mark_cancelled(job)
            else:
                modules["jobs"].fail(job, exc.code, exc.message)
        return exc.status, _error_body(exc.code, exc.message)
    except Exception as exc:  # noqa: BLE001
        logger.exception("拆分失败")
        if job is not None:
            modules["jobs"].fail(job, "ENGINE_FAILED", "拆分引擎内部错误：%s" % exc)
        return 500, _error_body("ENGINE_FAILED", "拆分引擎内部错误：%s" % exc)


@router.post("/split")
async def split_layers(payload: SplitRequest, request: Request):
    started = time.perf_counter()
    try:
        modules = _modules()
    except Exception as exc:  # noqa: BLE001
        logger.exception("拆分引擎加载失败")
        return _error("ENGINE_FAILED", "拆分引擎依赖缺失：%s" % exc, 500)

    # 云端的轮询会持续 2–3 分钟：断开先按「可能是刷新」处理（保留任务、宽限期后取消），
    # 用户点停止走 POST /api/canvas/split/cancel 立刻取消。
    holder: Dict[str, Any] = {}
    cancel = threading.Event()
    finished = asyncio.Event()

    async def watch_disconnect() -> None:
        while not finished.is_set():
            await asyncio.sleep(0.2)
            if await request.is_disconnected():
                job = holder.get("job")
                if job is not None:
                    modules["jobs"].detach(job.job_id)
                else:
                    cancel.set()
                return

    watcher = asyncio.create_task(watch_disconnect())
    try:
        status, body = await run_in_threadpool(
            _do_split, modules, payload, _base_url(request), holder, cancel, started
        )
    except Exception as exc:  # noqa: BLE001
        logger.exception("拆分失败")
        return _error("ENGINE_FAILED", "拆分引擎内部错误：%s" % exc, 500)
    finally:
        finished.set()
        watcher.cancel()
        try:
            await watcher
        except asyncio.CancelledError:
            pass
    return JSONResponse(status_code=status, content=body)


# ───────────────────────── 状态 / 恢复 / 取消 ─────────────────────────
def _resume_job(modules: Dict[str, Any], job_id: str, directory: Path, request_base: str) -> Optional[JSONResponse]:
    """进程重启后按盘上的 task id 重新接上轮询，出结果就照常落盘。"""
    from server.split_engine import pipeline_cloud

    job = modules["jobs"].get(job_id)
    if job is None:
        job = modules["jobs"].create(job_id, directory, {})
    try:
        result = pipeline_cloud.resume(job)
    except Exception as exc:  # noqa: BLE001 - 恢复失败要把状态写清楚，不能挂在 running
        message = getattr(exc, "message", "") or str(exc)
        code = getattr(exc, "code", "SPLIT_RESUME_FAILED")
        modules["jobs"].fail(job, code, message)
        return None
    if result is None:
        return None
    state = modules["jobs"].read_state(directory)
    request = state.get("request") or {}
    body, _meta = _finalize_job(
        modules, job, result, request_base, str(request.get("mode") or "auto"),
        time.perf_counter(), request.get("steps"),
    )
    return JSONResponse(status_code=200, content={**body, "state": "done"})


async def _status(job_id: str, request: Request) -> Any:
    modules = _modules()
    job_id = str(job_id or "").strip()
    if not job_id:
        return _error("INVALID_ARGS", "jobId 不能为空", 400)
    try:
        directory = modules["store"].resolve_job_dir(job_id)
    except FileNotFoundError:
        return _error("NOT_FOUND", "任务不存在或已过期", 404)

    job = modules["jobs"].get(job_id)
    if job is not None and job.state == modules["jobs"].STATE_RUNNING:
        modules["jobs"].attach(job_id)
        await run_in_threadpool(modules["jobs"].wait, job, STATUS_WAIT_SECONDS)

    state = modules["jobs"].read_state(directory)
    current = str(state.get("state") or "")
    if current == modules["jobs"].STATE_RUNNING:
        if job is not None and job.state == modules["jobs"].STATE_RUNNING:
            # 原请求线程还在跑（断线宽限期内）：不重复开工，先回 running
            return {"ok": True, "jobId": job_id, "state": "running"}
        resumed = await run_in_threadpool(_resume_job, modules, job_id, directory, _base_url(request))
        if resumed is not None:
            return resumed
        state = modules["jobs"].read_state(directory)
        current = str(state.get("state") or modules["jobs"].STATE_RUNNING)

    if current == modules["jobs"].STATE_DONE:
        meta = state.get("result") or modules["store"].read_meta(directory) or {}
        return JSONResponse(status_code=200, content=_body_from_meta(meta, job_id, _base_url(request)))
    if current == modules["jobs"].STATE_CANCELLED:
        return _error("CANCELLED", "已取消", 499)
    if current == modules["jobs"].STATE_FAILED:
        error = state.get("error") or {}
        return _error(str(error.get("code") or "SPLIT_FAILED"),
                      str(error.get("message") or "拆分失败"), 502)
    return {"ok": True, "jobId": job_id, "state": "running"}


@router.get("/split/status/{job_id}")
async def split_status(job_id: str, request: Request):
    return await _status(job_id, request)


@router.get("/split/status")
async def split_status_query(request: Request, jobId: str = ""):  # noqa: N803 - 前端契约
    return await _status(jobId, request)


def _cancel_from_disk(modules: Dict[str, Any], job_id: str, directory: Path) -> bool:
    """进程重启后内存里没有任务线程：按盘上的 task id 尽力取消上游，再把状态标成已取消。"""
    state = modules["jobs"].read_state(directory)
    if str(state.get("state") or "") != modules["jobs"].STATE_RUNNING:
        return False
    tasks = {str(key): str(value) for key, value in (state.get("taskIds") or {}).items() if value}
    client = None
    try:
        if str(state.get("mode") or "") == "credits":
            from server.split_engine import cloud_layers

            client = cloud_layers.Client(modules["cloud"].gateway_base_url(),
                                         api_key=modules["cloud"].gateway_token(),
                                         bundle_id=str(state.get("bundleId") or ""), gateway=True)
        else:
            own = modules["providers"].find_own_key(str(state.get("model") or ""))
            if own.get("available"):
                from server.split_engine import cloud_layers

                client = cloud_layers.Client(str(own.get("base_url") or ""),
                                             api_key=str(own.get("api_key") or ""))
    except Exception:  # noqa: BLE001 - 没有 Key 也要能把本地状态标成已取消
        client = None
    if client is not None:
        for task_id in tasks.values():
            try:
                client.cancel(task_id)
            except Exception:  # noqa: BLE001
                logger.info("取消上游任务失败：%s", task_id)
    job = modules["jobs"].get(job_id) or modules["jobs"].create(job_id, directory, {})
    modules["jobs"].mark_cancelled(job)
    return True


@router.post("/split/cancel")
async def split_cancel(payload: SplitCancelRequest, request: Request):
    try:
        modules = _modules()
    except Exception as exc:  # noqa: BLE001
        return _error("ENGINE_FAILED", "拆分引擎依赖缺失：%s" % exc, 500)
    job_id = str(payload.jobId or "").strip()
    if not job_id:
        return _error("INVALID_ARGS", "jobId 不能为空", 400)
    job = modules["jobs"].get(job_id)
    if job is not None:
        modules["jobs"].cancel(job_id)
        return {"ok": True, "jobId": job_id, "cancelled": True}
    try:
        directory = modules["store"].resolve_job_dir(job_id)
    except FileNotFoundError:
        return _error("NOT_FOUND", "任务不存在或已过期", 404)
    cancelled = await run_in_threadpool(_cancel_from_disk, modules, job_id, directory)
    return {"ok": True, "jobId": job_id, "cancelled": bool(cancelled)}


# ───────────────────────── 报价 ─────────────────────────
def _quote_credits(quote: Optional[Dict[str, Any]]) -> Optional[int]:
    """典型「约 N 积分」：网关按 5 张输出估；老网关只回 credits 时也照读。"""
    if not isinstance(quote, dict):
        return None
    for key in ("credits", "credits_typical"):
        value = quote.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return int(round(float(value)))
    return None


def _quote_reserve(quote: Optional[Dict[str, Any]]) -> Optional[int]:
    """「需余额 ≥ M 积分」：网关 begin 实际冻结的预留额，余额不足就置灰。"""
    if not isinstance(quote, dict):
        return None
    for key in ("reserve", "credits_reserve"):
        value = quote.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return int(round(float(value)))
    return None


@router.get("/split/quote")
def split_quote(
    assetRef: Optional[str] = None,  # noqa: N803 - 前端契约
    path: Optional[str] = None,
    image: Optional[str] = None,
    mode: str = "auto",
    text: str = "",
    selection: str = "",
):
    """报价：参数与 /split 一致；积分模式的数字只来自网关 /v1/split/quote，拿不到就不报数。"""
    try:
        modules = _modules()
    except Exception as exc:  # noqa: BLE001
        return _error("ENGINE_FAILED", "拆分引擎依赖缺失：%s" % exc, 500)
    config = modules["config"]
    model = config.split_image_model()
    layers_cap = config.layers_cap()
    want_text = str(text or "").strip().lower() not in ("0", "false", "no", "off")
    width = height = 0
    if any(str(value or "").strip() for value in (assetRef, path, image)):
        try:
            loaded = modules["image_io"].load_source(image=image, asset_ref=assetRef, path=path)
            width, height = loaded.width, loaded.height
            # 只拆选区时按选区大小定档位（选区小则 1K，便宜）
            rect = _parse_selection(selection)
            if rect is not None and rect["w"] > 0 and rect["h"] > 0:
                cl = _clamp_selection(rect, width, height)
                width, height = cl["w"], cl["h"]
        except Exception:  # noqa: BLE001 - 读不到图也照样能给「可不可用」的答复
            logger.info("报价读图失败（按 1K 估价）", exc_info=True)
    resolution = config.resolution_for(width, height) if (width and height) else "1K"
    body: Dict[str, Any] = {
        "ok": True,
        "resolution": resolution,
        "layers_cap": layers_cap,
        "model": model,
    }
    if modules["cloud"].credits_ready():
        quote = modules["cloud"].quote_split(width or 1024, height or 1024, want_text, model, resolution, layers_cap)
        body.update({
            "available": True,
            "mode": "credits",
            "credits": _quote_credits(quote),
            "reserve": _quote_reserve(quote),
            "reason": "",
        })
        return body
    own = modules["providers"].find_own_key(model)
    if own.get("available"):
        # 中转站上的模型名可能不是 gemini-nano-banana-3：报价里回显真正会用的那个
        body["model"] = str(own.get("model") or model)
        body.update({"available": True, "mode": "own_key", "credits": None, "reserve": None,
                     "reason": ""})
        return body
    body.update({
        "available": False,
        "mode": "own_key",
        "credits": None,
        "reserve": None,
        "reason": str(own.get("reason") or "拆分图层需要积分模式，或一把能调用 %s 的生成服务 Key" % model),
    })
    return body


# ───────────────────────── 设置 → 自带 Key（只服务拆分图层） ─────────────────────────
def _key_preview(key: str) -> str:
    """只回显 sk-…abcd 这种预览，接口和日志都不出现完整 Key。"""
    key = str(key or "").strip()
    if not key:
        return ""
    if len(key) <= 8:
        return "…" + key[-2:] if len(key) > 2 else "…"
    return "%s…%s" % (key[:3], key[-4:])


def _own_key_body(modules: Dict[str, Any]) -> Dict[str, Any]:
    """GET / POST / DELETE 共用：configured 是这把 Key 有没有填，available 是拆分现在能不能用。"""
    config = modules["config"]
    stored = config.own_key_config()
    own = modules["providers"].find_own_key(config.split_image_model())
    available = bool(own.get("available"))
    configured = bool(stored.get("api_key"))
    return {
        "ok": True,
        "configured": configured,
        "available": available,
        "baseUrl": str(stored.get("base_url") or ""),
        "keyPreview": _key_preview(stored.get("api_key")),
        "chatModel": str(stored.get("chat_model") or config.OWN_KEY_CHAT_MODEL),
        "splitModel": str(stored.get("split_model") or config.own_key_split_model("")),
        "updatedAt": int(stored.get("updated_at") or 0),
        "reason": "" if available else str(own.get("reason")
                                          or "拆分图层需要 NOVAI 积分，或一把能调该模型的生成服务 Key"),
    }


@router.get("/split/own-key")
def split_own_key_get():
    try:
        modules = _modules()
    except Exception as exc:  # noqa: BLE001
        return _error("ENGINE_FAILED", "拆分引擎依赖缺失：%s" % exc, 500)
    return _own_key_body(modules)


@router.post("/split/own-key")
def split_own_key_save(payload: OwnKeyRequest):
    try:
        modules = _modules()
    except Exception as exc:  # noqa: BLE001
        return _error("ENGINE_FAILED", "拆分引擎依赖缺失：%s" % exc, 500)
    key = str(payload.apiKey or "").strip()
    if not key:
        return _error("INVALID_ARGS", "API Key 不能为空", 400)
    config = modules["config"]
    try:
        base = config.validate_own_key_base(payload.baseUrl or "")
    except ValueError as exc:
        return _error("INVALID_ARGS", str(exc), 400)
    try:
        config.save_own_key(base, key, payload.chatModel or "", payload.splitModel or "")
    except (OSError, ValueError) as exc:
        logger.exception("保存自带 Key 失败")
        return _error("OWN_KEY_SAVE_FAILED", "保存自带 Key 失败：%s" % exc, 500)
    logger.info("自带 Key 已保存 base=%s chatModel=%s splitModel=%s", base,
                config.own_key_chat_model(payload.chatModel or ""),
                config.own_key_split_model(payload.splitModel or ""))
    return _own_key_body(modules)


@router.delete("/split/own-key")
def split_own_key_delete():
    try:
        modules = _modules()
    except Exception as exc:  # noqa: BLE001
        return _error("ENGINE_FAILED", "拆分引擎依赖缺失：%s" % exc, 500)
    try:
        modules["config"].clear_own_key()
    except OSError as exc:
        logger.exception("清除自带 Key 失败")
        return _error("OWN_KEY_CLEAR_FAILED", "清除自带 Key 失败：%s" % exc, 500)
    logger.info("自带 Key 已清除")
    return _own_key_body(modules)


@router.post("/split/own-key/test")
def split_own_key_test(payload: OwnKeyRequest):
    """测试连接：拉模型列表 + 发一次最小 chat。不落盘，Key 只在本进程里用一次。"""
    try:
        modules = _modules()
    except Exception as exc:  # noqa: BLE001
        return _error("ENGINE_FAILED", "拆分引擎依赖缺失：%s" % exc, 500)
    config = modules["config"]
    stored = config.own_key_config()
    key = str(payload.apiKey or "").strip() or str(stored.get("api_key") or "")
    if not key:
        return _error("INVALID_ARGS", "还没有填 API Key", 400)
    base_raw = str(payload.baseUrl or "").strip() or str(stored.get("base_url") or "")
    try:
        base = config.validate_own_key_base(base_raw)
    except ValueError as exc:
        return _error("INVALID_ARGS", str(exc), 400)
    chat_model = str(payload.chatModel or "").strip() or str(stored.get("chat_model") or "")
    split_model = str(payload.splitModel or "").strip() or str(stored.get("split_model") or "")
    return modules["cloud"].own_key_probe(base, key, chat_model, split_model)


# ───────────────────────── 手动擦字（精修） ─────────────────────────
ERASE_MODES = ("credits", "own_key")
ERASE_RESOLUTIONS = ("1K", "2K")


def _erase_mode(modules: Dict[str, Any], wanted: str) -> str:
    mode = str(wanted or "").strip().lower()
    if mode in ERASE_MODES:
        return mode
    return "credits" if modules["cloud"].credits_ready() else "own_key"


def _decode_region(modules: Dict[str, Any], region: Any, label: str,
                   width: int, height: int) -> Tuple[Image.Image, Tuple[int, int, int, int]]:
    """把「PNG dataURL + bbox」解成 RGBA 层并夹到画布内；尺寸对不上就缩放到 bbox。"""
    split_error = modules["errors"].SplitError
    raw = str(getattr(region, "image", "") or "").strip()
    if not raw:
        raise split_error("INVALID_ARGS", "%s 缺少 image" % label, 400)
    box = getattr(region, "bbox", None)
    if box is None:
        raise split_error("INVALID_ARGS", "%s 缺少 bbox" % label, 400)
    try:
        x = int(round(float(box.x)))
        y = int(round(float(box.y)))
        w = int(round(float(box.w)))
        h = int(round(float(box.h)))
    except (TypeError, ValueError):
        raise split_error("INVALID_ARGS", "%s 的 bbox 必须是数字" % label, 400)
    if w <= 0 or h <= 0:
        raise split_error("INVALID_ARGS", "%s 的 bbox 宽高必须大于 0" % label, 400)
    if x < 0 or y < 0 or x >= width or y >= height:
        raise split_error("INVALID_ARGS", "%s 的 bbox 超出画布" % label, 400)
    w = min(w, width - x)
    h = min(h, height - y)
    image = modules["image_io"].load_rgba(raw)
    if image.size != (w, h):
        image = image.resize((w, h), Image.LANCZOS)
    return image, (x, y, w, h)


def _do_erase(modules: Dict[str, Any], payload: EraseRequest, request_base: str) -> Dict[str, Any]:
    """手动擦字：一次普通生图（不带 X-NOVAI-Split-Bundle、不建拆解单），只换文字像素。"""
    from server.split_engine import erase_text

    split_error = modules["errors"].SplitError
    config = modules["config"]
    cloud = modules["cloud"]
    model = config.split_image_model()
    mode = _erase_mode(modules, payload.mode or "")
    if mode == "credits" and not cloud.credits_ready():
        raise split_error("CLOUD_NOT_LOGGED_IN", "积分模式需要先登录 NOVAI 账号", 401)
    if mode == "own_key":
        own = modules["providers"].find_own_key(model)
        if not own.get("available"):
            raise split_error("ERASE_NOT_AVAILABLE",
                              str(own.get("reason") or "没有可用的生成服务 Key"), 503)
    if payload.layer is None:
        raise split_error("INVALID_ARGS", "缺少 layer（要擦的那一层）", 400)
    texts = [item for item in (payload.texts or []) if item is not None]
    if not texts:
        raise split_error("INVALID_ARGS", "缺少 texts（没有文字层可擦）", 400)
    if not any(str(value or "").strip() for value in (payload.image, payload.assetRef)):
        raise split_error("INVALID_ARGS", "缺少 image / assetRef（至少给一个）", 400)

    loaded = modules["image_io"].load_source(
        image=payload.image,
        asset_ref=payload.assetRef,
        request_host=urlsplit(request_base).hostname or "",
    )
    width, height = int(loaded.width), int(loaded.height)
    source_rgb = loaded.original_rgb()
    layer_image, layer_bbox = _decode_region(modules, payload.layer, "layer", width, height)
    text_regions = []
    for index, item in enumerate(texts):
        image, bbox = _decode_region(modules, item, "texts[%d]" % index, width, height)
        text_regions.append(erase_text.TextRegion(image=image, bbox=bbox))

    resolution = str(payload.resolution or "").strip().upper()
    if resolution not in ERASE_RESOLUTIONS:
        resolution = config.resolution_for(width, height)

    plan = erase_text.plan_erase(source_rgb, layer_image, layer_bbox, text_regions)
    if plan.replaced <= 0:
        raise split_error("NO_TEXT_OVERLAP", "这层没有压着文字，不用擦", 400)

    def redraw(prompt: str, data_uri: str):
        return cloud.redraw_region(model=model, prompt=prompt, image=data_uri,
                                   resolution=resolution, gateway=(mode == "credits"))

    try:
        result = erase_text.erase_layer_text(source_rgb, layer_image, layer_bbox,
                                             text_regions, redraw)
    except cloud.SplitCloudError as exc:
        raise split_error(str(exc.code or "ERASE_UPSTREAM_FAILED"), exc.message,
                          int(exc.status or 502)) from exc

    buffer = io.BytesIO()
    result.image.save(buffer, format="PNG", optimize=False)
    body: Dict[str, Any] = {
        "ok": True,
        "png": "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode(),
    }
    if result.cost is not None:
        body["cost"] = round(float(result.cost), 6)
    logger.info("manual erase mode=%s model=%s resolution=%s region=%s replaced=%d cost=%s",
                mode, model, resolution, plan.crop, result.replaced, result.cost)
    return body


@router.get("/split/erase/quote")
def erase_quote(mode: str = "", resolution: str = ""):
    """手动擦字报价：积分模式按「普通生图 1 张」向网关取价，自带 Key 模式只看有没有可用 Key。"""
    try:
        modules = _modules()
    except Exception as exc:  # noqa: BLE001
        return _error("ENGINE_FAILED", "拆分引擎依赖缺失：%s" % exc, 500)
    config = modules["config"]
    model = config.split_image_model()
    res = str(resolution or "").strip().upper()
    if res not in ERASE_RESOLUTIONS:
        res = "1K"
    wanted = _erase_mode(modules, mode)
    if wanted == "credits":
        if not modules["cloud"].credits_ready():
            return {"ok": True, "available": False, "mode": "credits", "credits": None,
                    "reason": "积分模式需要先登录 NOVAI 账号"}
        return {"ok": True, "available": True, "mode": "credits",
                "credits": modules["cloud"].quote_image_edit(model, res), "reason": ""}
    own = modules["providers"].find_own_key(model)
    available = bool(own.get("available"))
    return {
        "ok": True,
        "available": available,
        "mode": "own_key",
        "credits": None,
        "reason": "" if available else str(own.get("reason")
                                           or "自带 Key 需要能调用 %s 的生成服务 Key" % model),
    }


@router.post("/split/erase")
async def split_erase(payload: EraseRequest, request: Request):
    """手动擦字：先报价再出一张图，结果按文字像素落位；失败不写账、不扣本机的任何记录。"""
    started = time.perf_counter()
    try:
        modules = _modules()
    except Exception as exc:  # noqa: BLE001
        logger.exception("擦字引擎加载失败")
        return _error("ENGINE_FAILED", "拆分引擎依赖缺失：%s" % exc, 500)
    split_error = modules["errors"].SplitError
    try:
        body = await run_in_threadpool(_do_erase, modules, payload, _base_url(request))
    except split_error as exc:
        return _error(exc.code, exc.message, exc.status)
    except Exception as exc:  # noqa: BLE001
        logger.exception("手动擦字失败")
        return _error("ERASE_FAILED", "擦字失败：%s" % exc, 500)
    logger.info("manual erase done %.0fms", (time.perf_counter() - started) * 1000)
    return JSONResponse(status_code=200, content=body)


# ───────────────────────── 单层改用原图像素（纯本地，不收费） ─────────────────────────
def _do_layer_pixels(modules: Dict[str, Any], payload: LayerPixelsRequest,
                     request_base: str) -> Dict[str, Any]:
    """按 bbox 从源图取原图像素重合成这一层（纯本地）。

    图片层：这一层 PNG 的 alpha 当遮罩，走 _refine_alpha + _compose_rgba；
    文字层（text=true）：走 rebuild_text_layer 的墨色掩码重建（源图像素 + 二值 alpha），
    再把收紧后的字形按原绝对位置贴回 layer.bbox 大小的透明画布（超出 bbox 的裁掉），
    所以返回图的尺寸始终等于请求的 bbox w×h。
    """
    import numpy as np

    from server.split_engine import pipeline_cloud
    from server.split_engine.layer_types import Layer

    split_error = modules["errors"].SplitError
    if not any(str(value or "").strip() for value in (payload.image, payload.assetRef)):
        raise split_error("INVALID_ARGS", "缺少 image / assetRef（至少给一个）", 400)
    if payload.layer is None:
        raise split_error("INVALID_ARGS", "缺少 layer（要换像素的那一层）", 400)
    loaded = modules["image_io"].load_source(
        image=payload.image,
        asset_ref=payload.assetRef,
        request_host=urlsplit(request_base).hostname or "",
    )
    width, height = int(loaded.width), int(loaded.height)
    layer_image, layer_bbox = _decode_region(modules, payload.layer, "layer", width, height)
    source_rgb = loaded.original_rgb()
    if payload.text:
        x, y, w, h = layer_bbox
        text_layer = Layer(name="", kind="text", role="text", bbox=layer_bbox, image=layer_image)
        if pipeline_cloud.rebuild_text_layer(text_layer, source_rgb, (0, 0), width, height):
            # 重建结果 bbox 收紧到字形并集：按字形在原图里的位置贴回 bbox 大小的透明画布，
            # 这样调用方拿到图直接按旧 bbox 摆就行（超出 bbox 的字形裁掉）
            canvas = np.zeros((h, w, 4), np.uint8)
            piece = np.asarray(text_layer.image.convert("RGBA"), dtype=np.uint8)
            left = int(text_layer.bbox[0]) - x
            top = int(text_layer.bbox[1]) - y
            x0, y0 = max(0, left), max(0, top)
            x1 = min(w, left + piece.shape[1])
            y1 = min(h, top + piece.shape[0])
            if x1 > x0 and y1 > y0:
                canvas[y0:y1, x0:x1] = piece[y0 - top:y1 - top, x0 - left:x1 - left]
            layer_image = Image.fromarray(canvas, "RGBA")
        logger.info("layer pixels source=original text bbox=%s -> %s",
                    layer_bbox, (text_layer.bbox, text_layer.image.size))
    else:
        x, y, w, h = layer_bbox
        rgb = np.ascontiguousarray(source_rgb[y:y + h, x:x + w])
        alpha = np.asarray(layer_image.getchannel("A"), dtype=np.float32) / 255.0
        refined = pipeline_cloud._refine_alpha(rgb, alpha)
        rgba = pipeline_cloud._compose_rgba(rgb, refined)
        layer_image = Image.fromarray(np.ascontiguousarray(rgba), "RGBA")
        logger.info("layer pixels source=original bbox=%s", layer_bbox)
    buffer = io.BytesIO()
    layer_image.save(buffer, format="PNG", optimize=False)
    return {
        "ok": True,
        "png": "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode(),
        "pixelSource": PIXEL_SOURCE_ORIGINAL,
    }


@router.post("/split/layer-pixels")
async def split_layer_pixels(payload: LayerPixelsRequest, request: Request):
    """单层「用原图像素」：图片层用 alpha 遮罩、文字层用墨色掩码重建；纯本地、不收费、不打上游。"""
    try:
        modules = _modules()
    except Exception as exc:  # noqa: BLE001
        logger.exception("拆分引擎加载失败")
        return _error("ENGINE_FAILED", "拆分引擎依赖缺失：%s" % exc, 500)
    split_error = modules["errors"].SplitError
    try:
        body = await run_in_threadpool(_do_layer_pixels, modules, payload, _base_url(request))
    except split_error as exc:
        return _error(exc.code, exc.message, exc.status)
    except Exception as exc:  # noqa: BLE001
        logger.exception("单层改用原图像素失败")
        return _error("LAYER_PIXELS_FAILED", "改用原图像素失败：%s" % exc, 500)
    return JSONResponse(status_code=200, content=body)


# ───────────────────────── 单层文字识别（图片层「转成文字」） ─────────────────────────
def _do_layer_ocr(modules: Dict[str, Any], payload: LayerOcrRequest, request_base: str) -> Dict[str, Any]:
    """只识别这一层：复用 pipeline_cloud._apply_ocr 的同一套门槛 / 提示（ocr_layers 通道，计费照旧）。"""
    from server.split_engine import pipeline_cloud
    from server.split_engine.layer_types import Layer

    split_error = modules["errors"].SplitError
    if payload.layer is None:
        raise split_error("INVALID_ARGS", "缺少 layer（要识别的那一层）", 400)
    if not any(str(value or "").strip() for value in (payload.image, payload.assetRef)):
        raise split_error("INVALID_ARGS", "缺少 image / assetRef（至少给一个）", 400)
    loaded = modules["image_io"].load_source(
        image=payload.image,
        asset_ref=payload.assetRef,
        request_host=urlsplit(request_base).hostname or "",
    )
    width, height = int(loaded.width), int(loaded.height)
    layer_image, layer_bbox = _decode_region(modules, payload.layer, "layer", width, height)
    layer = Layer(name="", kind="image", role="subject", bbox=layer_bbox, image=layer_image)
    config = modules["config"]
    cloud = modules["cloud"]
    mode = "credits" if cloud.credits_ready() else "own_key"
    ctx = pipeline_cloud.Context(
        loaded=loaded, plan=pipeline_cloud.plan_canvas(width, height, "1K"),
        work_rgb=loaded.original_rgb(), width=width, height=height,
        mode=mode, gateway=(mode == "credits"),
        vision_model=config.cloud_vision_model(), want_text=True,
    )
    bundle_id = ""
    try:
        if mode == "credits":
            # 积分模式的识别只认拆解单的 bundle 头（无 bundle 的 chat 会被网关拒 401「登录已过期」）：
            # 开一个 text 步的拆解单、用完就 finish，未用的步骤由网关释放 —— 计费与拆分时的文字识别同一条路。
            try:
                begin = cloud.begin_split(
                    width=width, height=height, text=True, fill="cloud", fill_ratio=0.0,
                    prompt="", model=config.split_image_model(),
                    resolution=config.resolution_for(width, height),
                    layers_cap=config.layers_cap(), engine="cloud-layers",
                )
            except cloud.SplitCloudError as exc:
                raise split_error(
                    "SPLIT_CLOUD_UNAVAILABLE", exc.message or "云端拆分服务暂时不可用，请稍后重试",
                    402 if exc.status == 402 else 502,
                ) from exc
            if begin:
                bundle_id = str(begin.get("bundle_id") or "")
                ctx.bundle_id = bundle_id
                ctx.vision_model = str(begin.get("vision_model") or "") or config.cloud_vision_model()
            else:
                ctx.vision_model = config.cloud_vision_model()
        else:
            ctx.vision_model = config.vision_config().get("model") or config.cloud_vision_model()
        failed: List[str] = []
        pipeline_cloud._apply_ocr(ctx, [layer], failed)
    finally:
        if bundle_id:
            cloud.finish_split(bundle_id)
    if layer.kind == "text":
        return {"ok": True, "ocrText": layer.text or "", "textLayer": True,
                "style": layer.style or {}, "warnings": list(ctx.warnings)}
    return {"ok": True, "ocrText": str(layer.meta.get("ocrText") or ""), "textLayer": False,
            "textGate": layer.meta.get("textGate"), "warnings": list(ctx.warnings)}


@router.post("/split/layer-ocr")
async def split_layer_ocr(payload: LayerOcrRequest, request: Request):
    """单层文字识别：图片层「转成文字」没有 ocrText 时走这条；同一套 ocr_layers 通道（计费照旧）。"""
    try:
        modules = _modules()
    except Exception as exc:  # noqa: BLE001
        logger.exception("拆分引擎加载失败")
        return _error("ENGINE_FAILED", "拆分引擎依赖缺失：%s" % exc, 500)
    split_error = modules["errors"].SplitError
    try:
        body = await run_in_threadpool(_do_layer_ocr, modules, payload, _base_url(request))
    except split_error as exc:
        return _error(exc.code, exc.message, exc.status)
    except Exception as exc:  # noqa: BLE001
        logger.exception("单层文字识别失败")
        return _error("LAYER_OCR_FAILED", "这一层没认出文字：%s" % exc, 500)
    return JSONResponse(status_code=200, content=body)


# ───────────────────────── 状态 / 字体 / 文件 ─────────────────────────
@router.get("/split/health")
def split_health():
    try:
        modules = _modules()
    except Exception as exc:  # noqa: BLE001
        logger.exception("拆分引擎加载失败")
        return _error("ENGINE_FAILED", "拆分引擎依赖缺失：%s" % exc, 500)
    config = modules["config"]
    mode = config.engine_mode()
    model = config.split_image_model()
    info: Dict[str, Any] = {
        "ok": True,
        "engine": mode,
        "model": model,
        "vision": config.vision_ready(),
        "resolutions": list(config.RESOLUTIONS),
        "layersCap": config.layers_cap(),
        "cloud": {"credits": modules["cloud"].credits_ready()},
    }
    # 自带 Key 探测要读主后端平台配置（import main 很重）：主后端在同进程时才查，否则交给 /quote
    if _main_module() is not None:
        own = modules["providers"].find_own_key(model)
        info["cloud"]["selfKey"] = bool(own.get("available"))
        info["cloud"]["ownKeyReason"] = "" if own.get("available") else str(own.get("reason") or "")
    if mode == config.ENGINE_LOCAL:
        # 本地实现才碰抠图/补全/OCR 组件（商业路径不 import onnxruntime / tesseract）
        try:
            from server.split_engine import inpaint, matting, ocr

            manual = matting._manual_entry()
            variant = "manual" if manual else matting._variant()
            base_file = matting._find_file(matting.VARIANTS["base"]["file"])
            hr_file = matting._find_file(matting.VARIANTS["hr"]["file"])
            info["tesseract"] = ocr.is_available()
            info["matting"] = {
                "variant": variant,
                "ready": bool(base_file or hr_file or (manual and manual.get("path"))),
            }
            info["inpaint"] = {"ready": bool(inpaint._model_path()[0])}
        except Exception:  # noqa: BLE001 - 状态接口不能因为探测失败而 500
            logger.warning("本地引擎状态探测失败", exc_info=True)
            info["tesseract"] = False
            info["matting"] = {"variant": "unknown", "ready": False}
            info["inpaint"] = {"ready": False}
    return info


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
