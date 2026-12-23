#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""云端画布搬运：本机 /api/cloud/canvas/*（令牌只在本机后端，前端只连本机）。

    POST   /api/cloud/canvas/upload            {canvas_id}       → {transfer_id, size, expires_at}
    GET    /api/cloud/canvas/transfers                          → 网关列表透传 {items, quota}
    POST   /api/cloud/canvas/restore           {transfer_id}     → {canvas_id, name, files}
    DELETE /api/cloud/canvas/transfers/{id}                     → {ok: true}

网关契约（dsh指令-云端画布搬运-1205.md 第二节，字段一字不差）：
    POST   /v1/cloud/canvas/transfers（multipart: file / canvas_id / canvas_name / sha256 / size / meta）
    GET    /v1/cloud/canvas/transfers
    GET    /v1/cloud/canvas/transfers/{id}/download
    DELETE /v1/cloud/canvas/transfers/{id}

打包 / 还原本体在 main.py（复用 _backup_* 备份实现），这里只做编排：
本模块通过 install(app, build_bundle, restore_bundle) 拿到两个回调，避免 main 循环导入。
"""
from __future__ import annotations

import asyncio
import os
import re
import shutil
import tempfile
from typing import Any, Callable, Dict, Optional

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from server.cloud import account, client
from server.cloud.client import CloudError
from server.cloud.isolation import require_host_owner
from server.cloud.routes import drop_session

CANVAS_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
MAX_UPLOAD_BYTES_ENV = "NOVAI_CANVAS_UPLOAD_MAX_BYTES"
DEFAULT_MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024

MSG_LOGIN_REQUIRED = "请先登录 Shotpad 账号"
MSG_MISSING = "云端副本不存在或已过期，请重新上传"
MSG_CHECKSUM = "云端画布包校验失败，请重新上传"
MSG_RESTORE_FAILED = "恢复失败，云端副本仍在，可重试"
MSG_UNAVAILABLE = "云端画布功能尚未就绪"

router = APIRouter(prefix="/api/cloud/canvas", dependencies=[Depends(require_host_owner)])

_BuildBundle = Callable[[str], Dict[str, Any]]
_RestoreBundle = Callable[..., Dict[str, Any]]
_CanvasExists = Callable[..., bool]
_OwnerOf = Callable[[Any], Optional[int]]
_build_bundle: Optional[_BuildBundle] = None
_restore_bundle: Optional[_RestoreBundle] = None
_canvas_exists: Optional[_CanvasExists] = None
_owner_of: Optional[_OwnerOf] = None


def install(app, build_bundle: _BuildBundle, restore_bundle: _RestoreBundle,
            canvas_exists: Optional[_CanvasExists] = None,
            owner_of: Optional[_OwnerOf] = None) -> None:
    """由 main.py 注入打包 / 还原 / 本机画布存在判断并挂路由（都依赖 main 里的实现）。"""
    global _build_bundle, _restore_bundle, _canvas_exists, _owner_of
    _build_bundle = build_bundle
    _restore_bundle = restore_bundle
    _canvas_exists = canvas_exists
    _owner_of = owner_of
    app.include_router(router)


class UploadRequest(BaseModel):
    canvas_id: str = ""


class RestoreRequest(BaseModel):
    transfer_id: str = ""


def _fail(error: CloudError) -> JSONResponse:
    return JSONResponse(status_code=error.status_code, content=error.payload())


def _clean_id(value: Any) -> str:
    clean = str(value or "").strip()
    return clean if CANVAS_ID_RE.match(clean) else ""


def max_upload_bytes() -> int:
    try:
        value = int(os.environ.get(MAX_UPLOAD_BYTES_ENV, "") or DEFAULT_MAX_UPLOAD_BYTES)
    except (TypeError, ValueError):
        value = DEFAULT_MAX_UPLOAD_BYTES
    return max(1, value)


def _login_required() -> CloudError:
    return CloudError(401, "CLOUD_SESSION_EXPIRED", MSG_LOGIN_REQUIRED)


def _cleanup(path: str) -> None:
    try:
        os.remove(path)
    except OSError:
        pass


def _remove_tree(path: str) -> None:
    shutil.rmtree(path, ignore_errors=True)


def _request_owner_id(request: Any) -> Optional[int]:
    """当前请求的本地登录用户 ID；回调缺失或抛异常一律当「没登录」，不让它把接口打挂。"""
    if _owner_of is None or request is None:
        return None
    try:
        value = _owner_of(request)
    except Exception:  # noqa: BLE001 - 归属只影响可见性，读不到就按本机模式走
        return None
    try:
        return int(value) if value is not None else None
    except (TypeError, ValueError):
        return None


def _gateway_item(transfer_id: str, data: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    items = data.get("items") if isinstance(data, dict) else None
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, dict):
            continue
        key = str(item.get("transfer_id") or item.get("id") or "")
        if key == transfer_id:
            return item
    return None


@router.post("/upload")
async def cloud_canvas_upload(payload: UploadRequest):
    token = account.token()
    if not token:
        return _fail(_login_required())
    canvas_id = _clean_id(payload.canvas_id)
    if not canvas_id:
        return _fail(CloudError(400, "invalid_canvas_id", "画布 ID 无效"))
    if _build_bundle is None:
        return _fail(CloudError(503, "canvas_transfer_unavailable", MSG_UNAVAILABLE))
    try:
        bundle = await asyncio.to_thread(_build_bundle, canvas_id)
    except CloudError as error:
        return _fail(error)
    except Exception as exc:  # noqa: BLE001
        print(f"[cloud-canvas] 打包画布失败 {canvas_id}: {exc}")
        return _fail(CloudError(500, "canvas_bundle_failed", "打包画布失败，请重试"))
    path = str(bundle.get("path") or "")
    try:
        size = int(bundle.get("size") or 0)
        if size > max_upload_bytes():
            return _fail(CloudError(413, "canvas_too_large", client.MSG_CANVAS_TOO_LARGE))
        data = await client.canvas_transfer_create(
            token,
            path,
            canvas_id=canvas_id,
            canvas_name=str(bundle.get("canvas_name") or ""),
            sha256=str(bundle.get("sha256") or ""),
            size=size,
            meta={"app_version": bundle.get("app_version") or ""},
        )
    except CloudError as error:
        if error.status_code == 401:
            await drop_session("canvas_upload")
        return _fail(error)
    finally:
        if path:
            _cleanup(path)
    return {
        "transfer_id": str(data.get("transfer_id") or ""),
        "size": data.get("size") if data.get("size") is not None else size,
        "expires_at": data.get("expires_at"),
    }


@router.get("/transfers")
async def cloud_canvas_transfers(request: Request):
    token = account.token()
    if not token:
        return _fail(_login_required())
    owner_id = _request_owner_id(request)
    try:
        data = await client.canvas_transfers(token)
    except CloudError as error:
        if error.status_code == 401:
            await drop_session("canvas_transfers")
        return _fail(error)
    items = data.get("items") if isinstance(data, dict) else None
    clean_items = []
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, dict):
            continue
        entry = dict(item)
        canvas_id = str(entry.get("canvas_id") or "")
        # 本机已有这张画布（且没进回收站、归属当前账号）→ 不需要提示恢复；画布被删后自然变回 false
        try:
            entry["local_exists"] = bool(_canvas_exists(canvas_id, owner_id)) if _canvas_exists and canvas_id else False
        except Exception:  # noqa: BLE001 - 判断失败按「本机没有」处理，让用户仍可恢复
            entry["local_exists"] = False
        clean_items.append(entry)
    return {
        "items": clean_items,
        "quota": data.get("quota") if isinstance(data.get("quota"), dict) else {},
    }


@router.post("/restore")
async def cloud_canvas_restore(payload: RestoreRequest, request: Request):
    token = account.token()
    if not token:
        return _fail(_login_required())
    transfer_id = _clean_id(payload.transfer_id)
    if not transfer_id:
        return _fail(CloudError(400, "invalid_transfer_id", "云端副本编号无效"))
    if _restore_bundle is None:
        return _fail(CloudError(503, "canvas_transfer_unavailable", MSG_UNAVAILABLE))
    owner_id = _request_owner_id(request)
    try:
        listed = await client.canvas_transfers(token)
    except CloudError as error:
        if error.status_code == 401:
            await drop_session("canvas_restore")
        return _fail(error)
    item = _gateway_item(transfer_id, listed if isinstance(listed, dict) else {})
    if item is None:
        return _fail(CloudError(404, "transfer_not_found", MSG_MISSING))
    expected_sha = str(item.get("sha256") or "").strip().lower()
    try:
        expected_size = int(item.get("size") or 0)
    except (TypeError, ValueError):
        expected_size = 0

    workdir = tempfile.mkdtemp(prefix="novai-canvas-restore-")
    zip_path = os.path.join(workdir, "canvas.zip")
    try:
        try:
            await client.canvas_transfer_download(token, transfer_id, zip_path)
        except CloudError as error:
            if error.status_code == 401:
                await drop_session("canvas_restore")
            return _fail(error)
        actual_size = os.path.getsize(zip_path)
        actual_sha = client.sha256_file(zip_path)
        if expected_size and expected_size != actual_size:
            return _fail(CloudError(502, "canvas_checksum_mismatch", MSG_CHECKSUM))
        if expected_sha and expected_sha != actual_sha:
            return _fail(CloudError(502, "canvas_checksum_mismatch", MSG_CHECKSUM))
        try:
            result = await asyncio.to_thread(_restore_bundle, zip_path, owner_id)
        except CloudError:
            raise
        except Exception as exc:  # noqa: BLE001
            print(f"[cloud-canvas] 恢复失败 {transfer_id[:12]}: {exc}")
            raise CloudError(500, "canvas_restore_failed", MSG_RESTORE_FAILED)
    except CloudError as error:
        return _fail(error)
    finally:
        _remove_tree(workdir)

    # 恢复成功才删云端副本；删除失败只记日志，不影响恢复结果
    try:
        await client.canvas_transfer_delete(token, transfer_id)
    except CloudError as error:
        print(f"[cloud-canvas] 删除云端副本失败（已恢复，可手动删除） {transfer_id[:12]}: {error.code}")
    except Exception as exc:  # noqa: BLE001
        print(f"[cloud-canvas] 删除云端副本失败（已恢复，可手动删除） {transfer_id[:12]}: {type(exc).__name__}")

    return {
        "canvas_id": str(result.get("canvas_id") or ""),
        "name": str(result.get("name") or "未命名画布"),
        "files": int(result.get("files") or 0),
    }


@router.delete("/transfers/{transfer_id}")
async def cloud_canvas_transfer_delete(transfer_id: str):
    token = account.token()
    if not token:
        return _fail(_login_required())
    clean = _clean_id(transfer_id)
    if not clean:
        return _fail(CloudError(400, "invalid_transfer_id", "云端副本编号无效"))
    try:
        await client.canvas_transfer_delete(token, clean)
    except CloudError as error:
        if error.status_code == 401:
            await drop_session("canvas_transfer_delete")
        elif error.status_code == 404:
            return {"ok": True}
        else:
            return _fail(error)
    return {"ok": True}
