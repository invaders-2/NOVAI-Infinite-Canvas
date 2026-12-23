#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""画布云端协作的本机代理（/api/cloud/collab/*，令牌只在本机后端，前端只连本机）。

HTTP（都要求本机回环 + 已登录 Shotpad 云账号，见 docs/collab-client-api.md）：
    POST   /rooms                           {canvas_id, title?}  → {room, role, canvas_id, snapshot_uploaded}
    GET    /rooms/mine                                        → {rooms:[... 带 local_exists / local_canvas_id]}
    POST   /rooms/{id}/invite-friends        {user_ids, role}     → 网关透传
    POST   /rooms/{id}/invite-link           {role, expires_in_days} → {code, url, expires_at, ...}
    POST   /join                             {code}              → {room, role, canvas_id}
    POST   /rooms/{id}/join                                    → {room, role, canvas_id}（好友邀请，已是成员）
    GET    /rooms/{id}                                        → {room}（含成员 / 在线数）
    DELETE /rooms/{id}/members/{user_id}                       → 网关透传（自己 = 退出）
    POST   /rooms/{id}/close                                   → {ok, room}
    GET    /rooms/{id}/snapshot                                → {doc, seq}
    PUT    /rooms/{id}/snapshot?seq=N    画布 JSON（≤20MB）        → 网关透传（409 原样上抛）
    POST   /rooms/{id}/media/upload         {url}               → {media_id, size, sha256, name}
    GET|POST /rooms/{id}/media/{mid}/fetch                      → {url}（本机素材地址）
    POST   /rooms/{id}/media/{mid}/received                     → 网关透传
    POST   /rooms/{id}/media/{mid}/request                      → 网关透传
    POST   /media/import                    {url}               → {url}（上游直链落盘，带主机白名单）
    WS     /rooms/{id}/ws：本机带 Bearer 连网关 /v1/collab/rooms/{id}/ws，双向原样转发。

网关契约（novai-gateway feat/cloud-collab-1214 的 novai_gateway/collab*.py，见 docs/collab-api.md）：
    建房 / 我的房间 / 成员 / 邀请 / 加入 / 关闭 / 快照 / 素材 ticket+complete+received+request。
    快照是原始画布 JSON 字节（网关 gzip 落盘），网关用响应头 X-Collab-Seq 回序号。

本机画布记录：load_canvas → canvas["collab"] = {room_id, role, owner, canvas_title, status} → save_canvas，
列表通过 main.canvas_record() 的白名单带出来；画布内容始终留在本机，云端只中转快照 / 素材。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y。
"""
from __future__ import annotations

import asyncio
import inspect
import ipaddress
import json
import mimetypes
import os
import re
import shutil
import tempfile
import time
import urllib.parse
import uuid
from typing import Any, Dict, List, Optional, Tuple

import httpx
import websockets
from fastapi import APIRouter, Depends, HTTPException, Request, WebSocket
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from websockets.exceptions import ConnectionClosed

from server.cloud import account, client
from server.cloud.client import CloudError
from server.cloud.isolation import require_host_owner
from server.cloud.routes import drop_session
from server.local_host import is_loopback_host
from server.routes import canvas_share as lan_share
from server.routes.deps import deps

router = APIRouter(prefix="/api/cloud/collab", dependencies=[Depends(require_host_owner)])
# WebSocket 不能挂 require_host_owner(Request)：单独一个 router，在握手内自己做回环判定
ws_router = APIRouter()

MSG_LOGIN_REQUIRED = "请先登录 Shotpad 账号"
MSG_SNAPSHOT_TOO_LARGE = "画布快照超过 20MB，无法同步"
MSG_MEDIA_TOO_LARGE = "单个素材超过 1GB 上限，无法同步"
MSG_MEDIA_NOT_FOUND = "本机找不到这个素材文件"
MSG_MEDIA_UNSUPPORTED = "这种素材类型暂时不能协作同步（支持图片 / 音频 / MP4 / WebM）"
MSG_UNAVAILABLE = "画布服务未就绪"

ROOM_ID_RE = re.compile(r"^[0-9a-f]{32}$")
MEDIA_ID_RE = re.compile(r"^[0-9a-f]{32}$")
INVITE_CODE_RE = re.compile(r"^[2-9A-HJ-NP-Z]{10}$")
FILE_URL_RE = re.compile(r"^file://", re.IGNORECASE)
WINDOWS_PATH_RE = re.compile(r"^[A-Za-z]:[\\/]")

SNAPSHOT_MAX_BYTES = 20 * 1024 * 1024
MEDIA_MAX_BYTES = 1024 * 1024 * 1024
REMOTE_IMPORT_MAX_BYTES = 1024 * 1024 * 1024
REMOTE_IMPORT_MAX_REDIRECTS = 3

# 素材重传 / 导入只认这些上游与云端主机（后缀匹配）；再叠加网关自己的域名与 NOVAI_COLLAB_IMPORT_HOSTS
DEFAULT_IMPORT_HOSTS = (
    "apimart.ai", "apib.ai", "getapib.org", "myqcloud.com", "novai.club", "novai.site", "shotpad.cn",
)
IMPORT_HOSTS_ENV = "NOVAI_COLLAB_IMPORT_HOSTS"

SYNC_CONTENT_FALLBACK = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
    ".gif": "image/gif", ".bmp": "image/bmp", ".avif": "image/avif",
    ".mp4": "video/mp4", ".webm": "video/webm",
    ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".aac": "audio/aac",
    ".ogg": "audio/ogg", ".flac": "audio/flac",
}

WS_CLOSE_HOST_ONLY = 1008
WS_CLOSE_UNAUTHORIZED = 4401
WS_CLOSE_FORBIDDEN = 4403
WS_CLOSE_INTERNAL = 1011
_CLOSED_ROOM_REASONS = ("removed", "room_closed", "not_member")


def install(app) -> None:
    """挂 WebSocket 代理路由（HTTP 路由在 main.py 的 include_router 区显式挂）。幂等。"""
    app.include_router(ws_router)


class CreateRoomRequest(BaseModel):
    canvas_id: str = ""
    title: str = ""


class InviteFriendsRequest(BaseModel):
    user_ids: List[int] = []
    role: str = "editor"


class InviteLinkRequest(BaseModel):
    role: str = "editor"
    expires_in_days: int = 7


class JoinRequest(BaseModel):
    code: str = ""


class MediaRequest(BaseModel):
    url: str = ""


def _fail(error: CloudError) -> JSONResponse:
    return JSONResponse(status_code=error.status_code, content=error.payload())


def _login_required() -> CloudError:
    return CloudError(401, "CLOUD_SESSION_EXPIRED", MSG_LOGIN_REQUIRED)


def _now_ms() -> int:
    return int(time.time() * 1000)


def _data_dir() -> str:
    return str(account.data_dir())


def _canvas_dir() -> str:
    bound = deps.get("CANVAS_DIR")
    if isinstance(bound, str) and bound:
        return bound
    return os.path.join(_data_dir(), "canvases")


def _room_id(value: Any) -> str:
    clean = str(value or "").strip().lower()
    if not ROOM_ID_RE.match(clean):
        raise CloudError(400, "invalid_room_id", "协作房间编号无效")
    return clean


def _media_id(value: Any) -> str:
    clean = str(value or "").strip().lower()
    if not MEDIA_ID_RE.match(clean):
        raise CloudError(400, "invalid_media_id", "协作素材编号无效")
    return clean


def _invite_code(value: Any) -> str:
    """邀请码：大小写不敏感，允许直接粘贴 novai://collab/<code> 或整条链接。"""
    text = str(value or "").strip()
    lower = text.lower()
    if lower.startswith("novai://collab/"):
        text = text[len("novai://collab/"):]
    text = text.split("?", 1)[0].split("#", 1)[0].strip().upper().replace(" ", "")
    if not INVITE_CODE_RE.match(text):
        raise CloudError(400, "invalid_invite_code", "邀请码格式不对")
    return text


def _room_title(value: Any) -> str:
    title = str(value or "").strip() or "未命名画布"
    return title[:80]


def _role(value: Any) -> str:
    role = str(value or "").strip().lower()
    if role not in ("editor", "viewer"):
        raise CloudError(400, "invalid_role", "权限只能是可编辑或只读")
    return role


# ---------------------------------------------------------------- 本机画布读写

def _load_canvas(canvas_id: str) -> Dict[str, Any]:
    loader = deps.get("LOAD_CANVAS")
    if not callable(loader):
        raise CloudError(503, "canvas_unavailable", MSG_UNAVAILABLE)
    try:
        canvas = loader(canvas_id)
    except HTTPException as exc:
        code = "canvas_not_found" if int(exc.status_code or 0) == 404 else "canvas_error"
        raise CloudError(int(exc.status_code or 500), code, str(exc.detail or "画布读取失败"))
    if not isinstance(canvas, dict):
        raise CloudError(500, "canvas_invalid", "画布数据不完整，请重新打开这张画布")
    return canvas


def _save_canvas(canvas: Dict[str, Any]) -> None:
    saver = deps.get("SAVE_CANVAS")
    if not callable(saver):
        raise CloudError(503, "canvas_unavailable", MSG_UNAVAILABLE)
    saver(canvas)


def _require_manage(canvas: Dict[str, Any], request: Request) -> None:
    checker = deps.get("REQUIRE_CANVAS_ACCESS")
    if not callable(checker):
        return
    try:
        checker(canvas, request, "manage")
    except HTTPException as exc:
        raise CloudError(int(exc.status_code or 403), "canvas_forbidden",
                         str(exc.detail or "需要管理权限"))


def _canvas_owner(request: Optional[Request]) -> Optional[int]:
    owner_of = deps.get("CURRENT_CANVAS_OWNER_ID")
    if not callable(owner_of) or request is None:
        return None
    try:
        value = owner_of(request)
    except Exception:  # noqa: BLE001 - 归属只影响可见性，读不到按本机模式
        return None
    try:
        return int(value) if value is not None else None
    except (TypeError, ValueError):
        return None


def _iter_canvas_dicts():
    directory = _canvas_dir()
    try:
        names = os.listdir(directory)
    except OSError:
        return
    for name in names:
        if not name.endswith(".json"):
            continue
        try:
            with open(os.path.join(directory, name), "r", encoding="utf-8") as handle:
                data = json.load(handle)
        except (OSError, ValueError):
            continue
        if isinstance(data, dict):
            yield data


def _canvas_id_for_room(room_id: str) -> str:
    """本机哪张画布绑着这个协作房间（回收站里的不算）。"""
    target = str(room_id or "").strip().lower()
    if not target:
        return ""
    for data in _iter_canvas_dicts():
        if data.get("deleted_at"):
            continue
        collab = data.get("collab") if isinstance(data.get("collab"), dict) else {}
        if str(collab.get("room_id") or "").strip().lower() == target:
            return str(data.get("id") or "")
    return ""


def _mark_room_canvas(room_id: str, status: str) -> str:
    """把本机这张协作画布的 collab.status 落盘（closed 时画布内容原样保留）。"""
    canvas_id = _canvas_id_for_room(room_id)
    if not canvas_id:
        return ""
    try:
        canvas = _load_canvas(canvas_id)
    except CloudError:
        return ""
    collab = canvas.get("collab") if isinstance(canvas.get("collab"), dict) else None
    if not collab:
        return ""
    collab["status"] = str(status or "closed")
    canvas["collab"] = collab
    try:
        _save_canvas(canvas)
    except Exception as exc:  # noqa: BLE001 - 状态标记失败不该挡住关闭 / 退出
        print("[collab] 更新本机协作状态失败 %s: %s" % (canvas_id, exc))
        return ""
    return canvas_id


def _record_collab(canvas: Dict[str, Any], room_id: str, role: str, owner: bool,
                   canvas_title: str, status: str = "open") -> None:
    canvas["collab"] = {
        "room_id": str(room_id),
        "role": str(role),
        "owner": bool(owner),
        "canvas_title": str(canvas_title or "")[:80],
        "status": str(status or "open"),
    }


NODE_KINDS = frozenset((
    "image", "video", "audio", "model3d", "timeline", "scene3d", "table",
    "smart-batch", "smart-loop", "text", "note", "group",
))
NODE_DEFAULT_SIZE = {
    "image": (320, 320), "video": (568, 320), "audio": (568, 320), "model3d": (420, 260),
    "table": (650, 360), "smart-batch": (320, 160), "smart-loop": (320, 160),
    "timeline": (560, 280), "scene3d": (640, 400), "text": (320, 320),
    "note": (220, 168), "group": (320, 240),
}
# 与前端 novaiBackend.legacyKind 同一张映射表：老画布只有 type，没有 kind
LEGACY_KIND_BY_TYPE = {
    "image": "image", "video": "video", "audio": "audio",
    "generator": "image", "midjourney": "image", "comfy": "image", "rh": "image",
    "prompt": "text", "llm": "text",
    "group": "group", "promptGroup": "group", "smart-group": "group",
    "table": "table", "smart-table": "table",
    "smart-batch": "smart-batch", "smart-loop": "smart-loop", "timeline": "timeline",
    "scene3d": "scene3d", "model3d": "model3d", "smart-model3d": "model3d",
    "smart-image": "image", "smart-video": "video", "smart-audio": "audio",
    "smart-text": "text", "smart-prompt": "text", "smart-label": "note",
}
EDGE_SIDES = ("left", "right")


def _legacy_kind(raw: Dict[str, Any]) -> str:
    kind = str(raw.get("kind") or "")
    if kind in NODE_KINDS:
        return kind
    node_type = str(raw.get("type") or "")
    if node_type == "image":
        media_kind = str(raw.get("mediaKind") or "")
        return media_kind if media_kind in ("video", "audio") else "image"
    if node_type == "output":
        images = raw.get("images") if isinstance(raw.get("images"), list) else []
        first = images[0] if images and isinstance(images[0], dict) else {}
        media_kind = str(first.get("kind") or first.get("mediaKind") or "")
        return media_kind if media_kind in ("video", "audio") else "image"
    return LEGACY_KIND_BY_TYPE.get(node_type, "note")


def _first_media_url(raw: Dict[str, Any]) -> str:
    for key in ("url", "originalUrl"):
        value = raw.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    for key in ("images", "generatedOutputs"):
        rows = raw.get(key)
        if not isinstance(rows, list):
            continue
        for item in rows:
            if isinstance(item, str) and item.strip():
                return item.strip()
            if isinstance(item, dict):
                for field in ("url", "src", "thumb"):
                    value = item.get(field)
                    if isinstance(value, str) and value.strip():
                        return value.strip()
    variants = raw.get("variants")
    if isinstance(variants, list):
        for item in variants:
            if isinstance(item, str) and item.strip():
                return item.strip()
    return ""


def _canvas_next_node(item: Any, index: int) -> Optional[Dict[str, Any]]:
    """本机 classic 节点 → canvas-next CanvasNode（前端 sanitizeDoc 只认 kind/edges）。

    已有 kind 的节点（Shotpad 画布正常保存的）原样透传，只补齐 kind / x / y / w / h / text；
    老画布只有 type 时按 novaiBackend.legacyKind 映射，并把首张媒体图补成 url。
    """
    if not isinstance(item, dict):
        return None
    raw = dict(item)
    node_id = str(raw.get("id") or "legacy_%d" % index)[:64]
    kind = _legacy_kind(raw)
    default_w, default_h = NODE_DEFAULT_SIZE.get(kind, (320, 320))
    def _number(*keys: str, fallback: float = 0.0) -> float:
        for key in keys:
            value = raw.get(key)
            if isinstance(value, bool) or value is None:
                continue
            try:
                number = float(value)
            except (TypeError, ValueError):
                continue
            if number == number and abs(number) != float("inf"):
                return number
        return fallback
    text = ""
    for key in ("text", "outputText", "content", "title", "name"):
        value = raw.get(key)
        if isinstance(value, str) and value:
            text = value
            break
    node = dict(raw)
    node["id"] = node_id
    node["kind"] = kind
    node["x"] = _number("x")
    node["y"] = _number("y")
    node["w"] = _number("w", "width", fallback=default_w) or default_w
    node["h"] = _number("h", "height", fallback=default_h) or default_h
    node["text"] = text
    if not isinstance(node.get("url"), str) or not str(node.get("url")).strip():
        media_url = _first_media_url(raw)
        if media_url:
            node["url"] = media_url
    if kind == "group":
        children = raw.get("children") if isinstance(raw.get("children"), list) else raw.get("items")
        node["children"] = [str(child) for child in children] if isinstance(children, list) else []
    if not isinstance(raw.get("data"), dict):
        # 与前端 convertNode 同口径：迁移出来的老节点把原始字段留在 data.legacy
        if "kind" not in item:
            node["data"] = {"legacy": raw}
    return node


def _canvas_next_nodes(items: Any) -> List[Dict[str, Any]]:
    rows = items if isinstance(items, list) else []
    out: List[Dict[str, Any]] = []
    for index, item in enumerate(rows):
        node = _canvas_next_node(item, index)
        if node is not None:
            out.append(node)
    return out


def _canvas_edges(data: Dict[str, Any]) -> List[Dict[str, Any]]:
    """画布连线 → canvas-next edges（connections 与 edges 两种都接受）。

    口径照前端 serverDocToDoc：id / from / to 必有，fromSide 只在 left/right 时带；
    端点不存在或自连的边丢掉（与 sanitizeDoc 一致）。
    """
    if isinstance(data.get("edges"), list):
        source = data.get("edges")
    elif isinstance(data.get("connections"), list):
        source = data.get("connections")
    else:
        source = []
    node_ids = set()
    for node in data.get("nodes") if isinstance(data.get("nodes"), list) else []:
        if isinstance(node, dict) and str(node.get("id") or ""):
            node_ids.add(str(node.get("id")))
    edges: List[Dict[str, Any]] = []
    for index, item in enumerate(source):
        if not isinstance(item, dict):
            continue
        edge_id = str(item.get("id") or "legacy_edge_%d" % index)[:64]
        source_id = str(item.get("from") or item.get("fromId") or "")
        target_id = str(item.get("to") or item.get("toId") or "")
        if not edge_id or not source_id or not target_id or source_id == target_id:
            continue
        if node_ids and (source_id not in node_ids or target_id not in node_ids):
            continue
        edge: Dict[str, Any] = {"id": edge_id, "from": source_id, "to": target_id}
        side = item.get("fromSide")
        if side in EDGE_SIDES:
            edge["fromSide"] = side
        edges.append(edge)
    return edges


def _canvas_next_doc(data: Dict[str, Any], viewport: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """统一成前端 canvas-next 文档形状：{title, icon, nodes, edges, comments, settings, viewport}。"""
    source = data if isinstance(data, dict) else {}
    nodes = _canvas_next_nodes(source.get("nodes"))
    doc: Dict[str, Any] = {
        "title": str(source.get("title") or "")[:80],
        "icon": str(source.get("icon") or "")[:32],
        "nodes": nodes,
        "edges": _canvas_edges({"nodes": nodes,
                                 "edges": source.get("edges"),
                                 "connections": source.get("connections")}),
        "comments": source.get("comments") if isinstance(source.get("comments"), list) else [],
        "settings": source.get("settings") if isinstance(source.get("settings"), dict) else {},
        "viewport": (viewport if isinstance(viewport, dict)
                     else source.get("viewport") if isinstance(source.get("viewport"), dict)
                     else {"x": 0, "y": 0, "scale": 1}),
    }
    return doc


def _canvas_doc(canvas: Dict[str, Any]) -> Dict[str, Any]:
    """建房首份快照：本机 classic 画布 → 前端 canvas-next 文档（nodes + edges），
    与 transport 之后 maybeUploadSnapshot 上传的格式一致。"""
    snapshot = lan_share.canvas_snapshot(canvas)
    viewport = canvas.get("viewport") if isinstance(canvas.get("viewport"), dict) else None
    snapshot = dict(snapshot)
    if viewport is not None:
        snapshot["viewport"] = viewport
    return _canvas_next_doc(snapshot)


def _snapshot_view(raw: Dict[str, Any]) -> Dict[str, Any]:
    """GET 快照返回给前端前统一形状：classic connections 自动转 edges，其余字段原样保留。

    nodes 不重建（前端上传的 canvas-next 节点原样喂给 adoptSnapshot；旧 classic 节点里的
    kind / url 已由 _canvas_next_node 在写入时补齐）。"""
    source = raw if isinstance(raw, dict) else {}
    viewport = source.get("viewport") if isinstance(source.get("viewport"), dict) else {
        "x": 0, "y": 0, "scale": 1}
    return {
        "title": str(source.get("title") or "")[:80],
        "icon": str(source.get("icon") or "")[:32],
        "nodes": source.get("nodes") if isinstance(source.get("nodes"), list) else [],
        "edges": _canvas_edges(source),
        "comments": source.get("comments") if isinstance(source.get("comments"), list) else [],
        "settings": source.get("settings") if isinstance(source.get("settings"), dict) else {},
        "viewport": viewport,
    }


def _canvas_content(doc: Dict[str, Any]) -> Dict[str, Any]:
    """从云端快照里取能落进本机画布的内容字段；id / owner / deleted_at 一律由本机决定。"""
    data = doc if isinstance(doc, dict) else {}
    content: Dict[str, Any] = {}
    nodes = data.get("nodes")
    content["nodes"] = nodes if isinstance(nodes, list) else []
    connections = data.get("connections")
    if not isinstance(connections, list):
        edges = data.get("edges")
        connections = edges if isinstance(edges, list) else []
    content["connections"] = connections
    settings = data.get("settings")
    content["settings"] = settings if isinstance(settings, dict) else {}
    viewport = data.get("viewport")
    content["viewport"] = viewport if isinstance(viewport, dict) else {"x": 0, "y": 0, "scale": 1}
    comments = data.get("comments")
    if isinstance(comments, list):
        content["comments"] = comments
    logs = data.get("logs")
    if isinstance(logs, list):
        content["logs"] = logs[-500:]
    return content


def _create_local_canvas(room: Dict[str, Any], role: str, doc: Dict[str, Any],
                         owner_id: Optional[int]) -> str:
    room_id = str(room.get("id") or "")
    base_title = str(room.get("canvas_title") or "未命名画布").strip() or "未命名画布"
    content = _canvas_content(doc)
    stamp = _now_ms()
    canvas: Dict[str, Any] = {
        "id": uuid.uuid4().hex,
        "title": (base_title + "（协作）")[:80],
        "icon": str((doc or {}).get("icon") or "🧩")[:32],
        "kind": "classic",
        "owner": "",
        "color": "",
        "pinned": False,
        "created_at": stamp,
        "updated_at": stamp,
        "nodes": content["nodes"],
        "connections": content["connections"],
        "settings": content["settings"],
        "viewport": content["viewport"],
    }
    if isinstance(content.get("comments"), list):
        canvas["comments"] = content["comments"]
    if isinstance(content.get("logs"), list):
        canvas["logs"] = content["logs"]
    if owner_id is not None:
        canvas["owner_id"] = int(owner_id)
    _record_collab(canvas, room_id, role, role == "owner", base_title, "open")
    _save_canvas(canvas)
    return canvas["id"]


# ---------------------------------------------------------------- 网关调用 / 401 收口

async def _gateway(awaitable, reason: str):
    """网关调用统一收口：401 清本机令牌（drop_session），其余错误原样上抛。"""
    try:
        return await awaitable
    except CloudError as error:
        if error.status_code == 401:
            await drop_session(reason)
        raise


async def _fetch_snapshot(token: str, room_id: str) -> Tuple[Dict[str, Any], int]:
    """拉云端快照；网关说「还没有快照」时按空文档处理（新房间很正常）。"""
    try:
        raw, seq = await client.collab_snapshot_get(token, room_id)
    except CloudError as error:
        if error.status_code == 404 and error.code in ("snapshot_missing", "not_found"):
            return {}, 0
        raise
    try:
        doc = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        raise CloudError(502, "snapshot_invalid", "云端快照格式不对，请稍后重试")
    return (doc if isinstance(doc, dict) else {}), int(seq or 0)


async def _enter_room(room: Dict[str, Any], role: str, request: Request) -> Dict[str, Any]:
    """加入成功后建本机画布（已有就复用），返回 {room, role, canvas_id}。"""
    token = account.token()
    room_id = _room_id(room.get("id"))
    title = str(room.get("canvas_title") or "未命名画布").strip() or "未命名画布"
    existing = await asyncio.to_thread(_canvas_id_for_room, room_id)
    if existing:
        canvas = await asyncio.to_thread(_load_canvas, existing)
        _record_collab(canvas, room_id, role, role == "owner", title, "open")
        await asyncio.to_thread(_save_canvas, canvas)
        return {"room": room, "role": role, "canvas_id": existing, "created": False}
    doc, seq = await _fetch_snapshot(token, room_id)
    owner_id = _canvas_owner(request)
    try:
        canvas_id = await asyncio.to_thread(_create_local_canvas, room, role, doc, owner_id)
    except OSError as exc:
        raise CloudError(500, "canvas_create_failed", "本机新建协作画布失败，请重试（%s）" % exc)
    return {"room": room, "role": role, "canvas_id": canvas_id, "created": True,
            "snapshot_seq": int(seq or 0)}


# ---------------------------------------------------------------- 建房 / 列表

@router.post("/rooms")
async def cloud_collab_room_create(payload: CreateRoomRequest, request: Request):
    token = account.token()
    if not token:
        return _fail(_login_required())
    canvas_id = str(payload.canvas_id or "").strip()
    if not canvas_id:
        return _fail(CloudError(400, "invalid_canvas", "缺少画布 ID"))
    try:
        canvas = await asyncio.to_thread(_load_canvas, canvas_id)
        _require_manage(canvas, request)
        doc = await asyncio.to_thread(_canvas_doc, canvas)
        title = _room_title(payload.title or doc.get("title") or canvas.get("title"))
        data = await _gateway(client.collab_call("POST", "/rooms", token,
                                                 body={"canvas_title": title}),
                              "collab_room_create")
        room = data.get("room") if isinstance(data.get("room"), dict) else {}
        room_id = _room_id(room.get("id"))
        snapshot_uploaded = True
        warning = ""
        try:
            raw = json.dumps(doc, ensure_ascii=False).encode("utf-8")
            if len(raw) > SNAPSHOT_MAX_BYTES:
                raise CloudError(413, "payload_too_large", MSG_SNAPSHOT_TOO_LARGE)
            await client.collab_snapshot_put(token, room_id, 0, raw)
        except CloudError as error:
            if error.status_code == 401:
                await drop_session("collab_room_create")
                raise
            snapshot_uploaded = False
            warning = "协作房间已建好，初始快照没传上去：%s" % (error.detail or "稍后由画布自动补传")
            print("[collab] 初始快照上传失败 room=%s: %s" % (room_id, error.detail), flush=True)
        _record_collab(canvas, room_id, "owner", True, title, "open")
        await asyncio.to_thread(_save_canvas, canvas)
        return {"room": room, "role": "owner", "canvas_id": canvas_id,
                "snapshot_uploaded": snapshot_uploaded, "warning": warning}
    except CloudError as error:
        if error.status_code == 401:
            await drop_session("collab_room_create")
        return _fail(error)
    except Exception as exc:  # noqa: BLE001 - 建房失败给中文，不甩 500 栈
        print("[collab] 建房失败 %s: %s" % (canvas_id, exc), flush=True)
        return _fail(CloudError(500, "collab_room_create_failed", "发起协作失败，请重试"))


@router.get("/rooms/mine")
async def cloud_collab_rooms_mine():
    token = account.token()
    if not token:
        return _fail(_login_required())
    try:
        data = await _gateway(client.collab_call("GET", "/rooms/mine", token),
                              "collab_rooms_mine")
    except CloudError as error:
        return _fail(error)
    rooms = data.get("rooms") if isinstance(data.get("rooms"), list) else []
    result = []
    for item in rooms:
        if not isinstance(item, dict):
            continue
        entry = dict(item)
        room_id = str(entry.get("id") or "")
        canvas_id = await asyncio.to_thread(_canvas_id_for_room, room_id)
        entry["local_exists"] = bool(canvas_id)
        entry["local_canvas_id"] = canvas_id
        result.append(entry)
    return {"rooms": result}


@router.get("/rooms/{room_id}")
async def cloud_collab_room_detail(room_id: str):
    token = account.token()
    if not token:
        return _fail(_login_required())
    try:
        rid = _room_id(room_id)
        data = await _gateway(client.collab_call("GET", "/rooms/" + rid, token),
                              "collab_room_detail")
        return {"room": data.get("room") if isinstance(data.get("room"), dict) else {}}
    except CloudError as error:
        return _fail(error)


# ---------------------------------------------------------------- 邀请 / 加入

@router.post("/rooms/{room_id}/invite-friends")
async def cloud_collab_invite_friends(room_id: str, payload: InviteFriendsRequest):
    token = account.token()
    if not token:
        return _fail(_login_required())
    try:
        rid = _room_id(room_id)
        if not payload.user_ids:
            raise CloudError(400, "invalid_user_ids", "请选择要邀请的好友")
        user_ids: List[int] = []
        for value in payload.user_ids:
            try:
                target = int(value)
            except (TypeError, ValueError):
                raise CloudError(400, "invalid_user_id", "好友编号不合法")
            if target > 0 and target not in user_ids:
                user_ids.append(target)
        if not user_ids:
            raise CloudError(400, "invalid_user_ids", "请选择要邀请的好友")
        role = _role(payload.role)
        return await _gateway(client.collab_call("POST", "/rooms/" + rid + "/invite-friends",
                                                 token, body={"user_ids": user_ids, "role": role}),
                              "collab_invite_friends")
    except CloudError as error:
        return _fail(error)


@router.post("/rooms/{room_id}/invite-link")
async def cloud_collab_invite_link(room_id: str, payload: InviteLinkRequest):
    token = account.token()
    if not token:
        return _fail(_login_required())
    try:
        rid = _room_id(room_id)
        role = _role(payload.role)
        try:
            days = int(payload.expires_in_days)
        except (TypeError, ValueError):
            raise CloudError(400, "invalid_expires", "有效期只能是 1-30 天")
        data = await _gateway(client.collab_call("POST", "/rooms/" + rid + "/invite-link",
                                                 token, body={"role": role, "expires_in_days": days}),
                              "collab_invite_link")
        invite = data.get("invite") if isinstance(data.get("invite"), dict) else {}
        code = str(invite.get("code") or "")
        if not code:
            raise CloudError(502, "collab_bad_response", "云端没有返回邀请码，请重试")
        return {
            "code": code,
            "url": str(invite.get("url") or ("novai://collab/" + code)),
            "room_id": str(invite.get("room_id") or rid),
            "role": str(invite.get("role") or role),
            "expires_at": int(invite.get("expires_at") or 0),
            "created_at": int(invite.get("created_at") or 0),
        }
    except CloudError as error:
        return _fail(error)


@router.post("/join")
async def cloud_collab_join(payload: JoinRequest, request: Request):
    token = account.token()
    if not token:
        return _fail(_login_required())
    try:
        code = _invite_code(payload.code)
        data = await _gateway(client.collab_call("POST", "/join", token, body={"code": code}),
                              "collab_join")
        room = data.get("room") if isinstance(data.get("room"), dict) else {}
        role = str(data.get("role") or room.get("role") or "editor")
        return await _enter_room(room, role, request)
    except CloudError as error:
        return _fail(error)


@router.post("/rooms/{room_id}/join")
async def cloud_collab_join_room(room_id: str, request: Request):
    """好友邀请卡场景：用户已经是房间成员，不用邀请码。"""
    token = account.token()
    if not token:
        return _fail(_login_required())
    try:
        rid = _room_id(room_id)
        data = await _gateway(client.collab_call("GET", "/rooms/" + rid, token),
                              "collab_join_room")
        room = data.get("room") if isinstance(data.get("room"), dict) else {}
        role = str(room.get("role") or "")
        if role not in ("owner", "editor", "viewer"):
            raise CloudError(403, "not_member", "你已不在这个协作房间里")
        return await _enter_room(room, role, request)
    except CloudError as error:
        return _fail(error)


# ---------------------------------------------------------------- 成员 / 结束

@router.delete("/rooms/{room_id}/members/{user_id}")
async def cloud_collab_member_remove(room_id: str, user_id: int):
    token = account.token()
    if not token:
        return _fail(_login_required())
    try:
        rid = _room_id(room_id)
        data = await _gateway(client.collab_call(
            "DELETE", "/rooms/" + rid + "/members/" + str(int(user_id)), token),
            "collab_member_remove")
        if isinstance(data, dict) and data.get("left"):
            await asyncio.to_thread(_mark_room_canvas, rid, "closed")
        return data
    except CloudError as error:
        return _fail(error)


@router.post("/rooms/{room_id}/close")
async def cloud_collab_room_close(room_id: str):
    token = account.token()
    if not token:
        return _fail(_login_required())
    try:
        rid = _room_id(room_id)
        data = await _gateway(client.collab_call("POST", "/rooms/" + rid + "/close",
                                                 token, body={}),
                              "collab_room_close")
        await asyncio.to_thread(_mark_room_canvas, rid, "closed")
        room = data.get("room") if isinstance(data.get("room"), dict) else {}
        return {"ok": True, "room": room}
    except CloudError as error:
        return _fail(error)


# ---------------------------------------------------------------- 快照

@router.get("/rooms/{room_id}/snapshot")
async def cloud_collab_snapshot_get(room_id: str):
    token = account.token()
    if not token:
        return _fail(_login_required())
    try:
        rid = _room_id(room_id)
        doc, seq = await _fetch_snapshot(token, rid)
        return {"doc": _snapshot_view(doc), "seq": int(seq or 0)}
    except CloudError as error:
        if error.status_code == 401:
            await drop_session("collab_snapshot_get")
        return _fail(error)


@router.put("/rooms/{room_id}/snapshot")
async def cloud_collab_snapshot_put(room_id: str, request: Request):
    token = account.token()
    if not token:
        return _fail(_login_required())
    try:
        rid = _room_id(room_id)
        declared = str(request.query_params.get("seq") or "").strip()
        try:
            seq = int(declared)
        except (TypeError, ValueError):
            raise CloudError(400, "invalid_seq", "缺少或非法的快照序号 seq")
        if seq < 0:
            raise CloudError(400, "invalid_seq", "快照序号不能是负数")
        raw = await request.body()
        if len(raw) > SNAPSHOT_MAX_BYTES:
            raise CloudError(413, "payload_too_large", MSG_SNAPSHOT_TOO_LARGE)
        data = await _gateway(client.collab_snapshot_put(token, rid, seq, raw),
                              "collab_snapshot_put")
        return data
    except CloudError as error:
        return _fail(error)


# ---------------------------------------------------------------- 素材：本机文件解析

def _media_roots() -> List[Tuple[str, str]]:
    """本机素材根目录 → 对外 URL 前缀（长前缀优先，/assets/library 先于 /assets）。"""
    roots: List[Tuple[str, str]] = []
    for key, prefix in (("ASSET_LIBRARY_DIR", "/assets/library"), ("ASSETS_DIR", "/assets"),
                        ("OUTPUT_DIR", "/output")):
        value = deps.get(key)
        if isinstance(value, str) and value:
            roots.append((os.path.abspath(value.rstrip("/")), prefix))
    roots.sort(key=lambda item: len(item[1]), reverse=True)
    return roots


def _file_url_path(value: str) -> str:
    parsed = urllib.parse.urlsplit(value)
    if parsed.scheme.lower() != "file":
        return ""
    if parsed.netloc and parsed.netloc.lower() not in ("", "localhost"):
        return ""
    path = urllib.parse.unquote(parsed.path or "")
    if re.match(r"^/[A-Za-z]:", path):
        path = path[1:]
    return path


def _url_prefix_path(value: str) -> str:
    text = value.split("?", 1)[0].split("#", 1)[0]
    text = urllib.parse.unquote(text).replace("\\", "/")
    for root, prefix in _media_roots():
        if text == prefix or text.startswith(prefix + "/"):
            rel = text[len(prefix):].lstrip("/")
            return os.path.join(root, rel)
    return ""


def _within_roots(path: str) -> str:
    target = os.path.abspath(str(path or ""))
    if not target or not os.path.isfile(target):
        return ""
    for root, _prefix in _media_roots():
        try:
            if os.path.commonpath([root, target]) == root:
                return target
        except ValueError:
            continue
    return ""


def _local_media_path(url: Any) -> str:
    """把画布里的本机素材地址解析成真实文件：/assets、/output、file://、素材目录内的绝对路径。

    只允许落在素材根目录（ASSETS_DIR / ASSET_LIBRARY_DIR / OUTPUT_DIR）里面，
    不接受任意绝对路径，避免变成「读本机任意文件」的入口。
    """
    text = str(url or "").strip()
    if not text:
        return ""
    if FILE_URL_RE.match(text):
        return _within_roots(_file_url_path(text))
    if text.startswith("data:") or text.lower().startswith(("http://", "https://")):
        return ""
    mapped = _url_prefix_path(text)
    if mapped:
        return _within_roots(mapped)
    if text.startswith("/") or WINDOWS_PATH_RE.match(text) or text.startswith("\\\\"):
        return _within_roots(text)
    return ""


def _safe_media_name(path: str, fallback: str = "media") -> str:
    name = os.path.basename(str(path or "").replace("\\", "/")).strip()
    name = re.sub(r'[\x00-\x1f<>:"|?*]+', "", name).strip()
    if not name or name in (".", ".."):
        name = fallback
    if len(name) > 120:
        stem, ext = os.path.splitext(name)
        name = stem[:max(1, 120 - len(ext))] + ext
    return name


def _sync_content_type(name: str) -> str:
    """网关只收 image/*、audio/*、video/mp4、video/webm；其它格式明确拒绝（不谎报类型）。"""
    ctype = (mimetypes.guess_type(str(name or ""))[0] or "").split(";", 1)[0].strip().lower()
    if not ctype:
        ctype = SYNC_CONTENT_FALLBACK.get(os.path.splitext(str(name or ""))[1].lower(), "")
    if ctype.startswith(("image/", "audio/")) or ctype in ("video/mp4", "video/webm"):
        return ctype
    raise CloudError(400, "invalid_content_type", MSG_MEDIA_UNSUPPORTED)


# ---------------------------------------------------------------- 素材：上传 / 拉回

@router.post("/rooms/{room_id}/media/upload")
async def cloud_collab_media_upload(room_id: str, payload: MediaRequest):
    token = account.token()
    if not token:
        return _fail(_login_required())
    try:
        rid = _room_id(room_id)
        path = await asyncio.to_thread(_local_media_path, payload.url)
        if not path:
            raise CloudError(404, "media_not_found", MSG_MEDIA_NOT_FOUND)
        try:
            size = int(os.path.getsize(path))
        except OSError:
            raise CloudError(500, "media_not_found", MSG_MEDIA_NOT_FOUND)
        if size <= 0:
            raise CloudError(400, "invalid_size", "素材是空文件，无法同步")
        if size > MEDIA_MAX_BYTES:
            raise CloudError(413, "payload_too_large", MSG_MEDIA_TOO_LARGE)
        name = _safe_media_name(path)
        content_type = _sync_content_type(name)
        sha256 = await asyncio.to_thread(client.sha256_file, path)
        ticket = await _gateway(client.collab_media_ticket(token, rid, {
            "name": name, "size": size, "content_type": content_type, "sha256": sha256,
        }), "collab_media_ticket")
        media_id = str(ticket.get("media_id") or "").strip().lower()
        upload_url = str(ticket.get("url") or "").strip()
        if not media_id or not upload_url:
            raise CloudError(502, "collab_bad_response", "云端没有返回素材上传地址，请重试")
        await _gateway(client.collab_media_put(token, upload_url, ticket.get("headers") or {}, path),
                       "collab_media_put")
        done = await _gateway(client.collab_media_complete(token, rid, {
            "media_id": media_id, "sha256": sha256, "size": size,
        }), "collab_media_complete")
        media = done.get("media") if isinstance(done.get("media"), dict) else {}
        return {
            "media_id": media_id,
            "size": int(media.get("size") or size),
            "sha256": sha256,
            "name": str(media.get("name") or name),
        }
    except CloudError as error:
        return _fail(error)
    except Exception as exc:  # noqa: BLE001
        print("[collab] 素材上传失败 %s: %s" % (room_id, exc), flush=True)
        return _fail(CloudError(500, "collab_media_upload_failed", "素材同步失败，请重试"))


async def _fetch_media(room_id: str, media_id: str):
    token = account.token()
    if not token:
        return _fail(_login_required())
    workdir = ""
    try:
        rid = _room_id(room_id)
        mid = _media_id(media_id)
        workdir = tempfile.mkdtemp(prefix="novai-collab-media-")
        dest = os.path.join(workdir, "media.bin")
        content_type, filename = await _gateway(
            client.collab_media_download(token, rid, mid, dest, max_bytes=MEDIA_MAX_BYTES),
            "collab_media_download")
        name = _safe_media_name(filename or "media")
        label = "collab-media://%s/%s/%s" % (rid, mid, name)
        ok, local, error = await asyncio.to_thread(
            lan_share._store_media_file, label, dest, content_type or "")
        if not ok or not local:
            raise CloudError(422, "media_unsupported",
                             "这个素材本机存不下来：%s" % (error or "格式不支持"))
        received = True
        try:
            await client.collab_media_received(token, rid, mid)
        except CloudError as exc:
            received = False
            print("[collab] 确认收到素材失败 %s: %s" % (mid, exc.detail), flush=True)
        return {"url": local, "media_id": mid, "name": name, "received": received}
    except CloudError as error:
        if error.status_code == 401:
            await drop_session("collab_media_fetch")
        return _fail(error)
    except Exception as exc:  # noqa: BLE001
        print("[collab] 拉回素材失败 %s: %s" % (media_id, exc), flush=True)
        return _fail(CloudError(500, "collab_media_fetch_failed", "素材下载失败，请稍后重试"))
    finally:
        if workdir:
            shutil.rmtree(workdir, ignore_errors=True)


@router.get("/rooms/{room_id}/media/{media_id}/fetch")
async def cloud_collab_media_fetch_get(room_id: str, media_id: str):
    return await _fetch_media(room_id, media_id)


@router.post("/rooms/{room_id}/media/{media_id}/fetch")
async def cloud_collab_media_fetch_post(room_id: str, media_id: str):
    return await _fetch_media(room_id, media_id)


@router.post("/rooms/{room_id}/media/{media_id}/received")
async def cloud_collab_media_received(room_id: str, media_id: str):
    token = account.token()
    if not token:
        return _fail(_login_required())
    try:
        return await _gateway(client.collab_media_received(token, _room_id(room_id),
                                                          _media_id(media_id)),
                              "collab_media_received")
    except CloudError as error:
        if error.status_code == 401:
            await drop_session("collab_media_received")
        return _fail(error)


@router.post("/rooms/{room_id}/media/{media_id}/request")
async def cloud_collab_media_request(room_id: str, media_id: str):
    token = account.token()
    if not token:
        return _fail(_login_required())
    try:
        return await _gateway(client.collab_media_request(token, _room_id(room_id),
                                                          _media_id(media_id)),
                              "collab_media_request")
    except CloudError as error:
        if error.status_code == 401:
            await drop_session("collab_media_request")
        return _fail(error)


# ---------------------------------------------------------------- 素材：上游直链落盘（防 SSRF）

def _import_hosts() -> Tuple[str, ...]:
    hosts: List[str] = []
    for value in DEFAULT_IMPORT_HOSTS:
        if value not in hosts:
            hosts.append(value)
    try:
        gateway_host = (urllib.parse.urlsplit(account.gateway_base_url()).hostname or "").lower()
    except Exception:  # noqa: BLE001
        gateway_host = ""
    if gateway_host and gateway_host not in hosts:
        hosts.append(gateway_host)
    extra = os.environ.get(IMPORT_HOSTS_ENV, "")
    for piece in extra.split(","):
        host = piece.strip().lower().lstrip(".")
        if host and host not in hosts:
            hosts.append(host)
    return tuple(hosts)


def _host_allowed(host: str) -> bool:
    value = str(host or "").strip().lower().rstrip(".")
    if not value:
        return False
    for allowed in _import_hosts():
        if value == allowed or value.endswith("." + allowed):
            return True
    return False


async def _public_addresses(host: str) -> List[str]:
    loop = asyncio.get_running_loop()
    try:
        infos = await loop.getaddrinfo(host, None)
    except (OSError, UnicodeError) as exc:
        raise CloudError(502, "media_host_unresolved", "素材地址解析失败，请检查网络后重试") from exc
    addresses: List[str] = []
    for info in infos:
        try:
            address = str(info[4][0])
        except (IndexError, TypeError):
            continue
        if address not in addresses:
            addresses.append(address)
    return addresses


def _is_public_address(value: str) -> bool:
    try:
        address = ipaddress.ip_address(str(value or "").strip().strip("[]"))
    except ValueError:
        return False
    return not (address.is_private or address.is_loopback or address.is_link_local
                or address.is_reserved or address.is_multicast or address.is_unspecified)


async def _checked_media_url(url: str) -> str:
    """上游直链校验：只 http(s)、主机在白名单、端口是 80/443、解析出的 IP 不是内网。"""
    text = str(url or "").strip()
    try:
        parsed = urllib.parse.urlsplit(text)
    except ValueError:
        raise CloudError(400, "media_url_invalid", "素材地址格式不对")
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise CloudError(400, "media_url_invalid", "只支持 http(s) 素材直链")
    if parsed.username or parsed.password:
        raise CloudError(400, "media_url_invalid", "素材地址不能带账号密码")
    host = parsed.hostname.lower().rstrip(".")
    try:
        port = parsed.port
    except ValueError:
        raise CloudError(400, "media_url_invalid", "素材地址端口不合法")
    if port not in (None, 80, 443):
        raise CloudError(400, "media_url_invalid", "素材地址端口不合法")
    if not _host_allowed(host):
        raise CloudError(403, "media_host_not_allowed",
                         "只允许同步 Shotpad 上游 / 云端素材直链，这个域名不在白名单里")
    try:
        addresses = await _public_addresses(host)
    except CloudError:
        raise
    if not addresses or not all(_is_public_address(item) for item in addresses):
        raise CloudError(403, "media_host_not_allowed", "素材地址解析到了内网地址，已拒绝")
    return text


async def _download_remote(url: str, dest_path: str) -> Tuple[str, int]:
    """流式下载上游直链到临时文件；每一跳都重新校验主机（防通过 302 跳内网）。"""
    current = str(url or "").strip()
    content_type = "application/octet-stream"
    hops = 0
    timeout = httpx.Timeout(connect=15.0, read=600.0, write=60.0, pool=15.0)
    http = httpx.AsyncClient(timeout=timeout, trust_env=False, follow_redirects=False)
    part = dest_path + ".part"
    written = 0
    try:
        while True:
            target = await _checked_media_url(current)
            request = http.build_request("GET", target, headers={
                "User-Agent": "NOVAI-Collab/1.0", "Accept": "*/*",
            })
            response = await http.send(request, stream=True)
            try:
                if response.is_redirect:
                    location = response.headers.get("location")
                    hops += 1
                    if hops > REMOTE_IMPORT_MAX_REDIRECTS:
                        raise CloudError(502, "media_redirect_loop", "素材地址跳转次数过多")
                    current = urllib.parse.urljoin(target, str(location or ""))
                    continue
                if response.status_code >= 400:
                    await response.aread()
                    raise CloudError(502, "media_download_failed",
                                     "下载素材失败（云端返回 %d）" % response.status_code)
                content_type = str(response.headers.get("content-type") or content_type)
                with open(part, "wb") as out:
                    async for chunk in response.aiter_bytes(client.TRANSFER_CHUNK):
                        written += len(chunk)
                        if written > REMOTE_IMPORT_MAX_BYTES:
                            raise CloudError(413, "payload_too_large", MSG_MEDIA_TOO_LARGE)
                        out.write(chunk)
                os.replace(part, dest_path)
                return content_type, written
            finally:
                await response.aclose()
    except httpx.HTTPError as exc:
        raise CloudError(503, "media_unreachable",
                         "连不上素材地址，请检查网络后重试（%s）" % type(exc).__name__) from exc
    except OSError as exc:
        raise CloudError(500, "media_write_failed", "素材落盘失败，请检查磁盘空间（%s）" % exc)
    finally:
        await http.aclose()
        if os.path.exists(part):
            try:
                os.remove(part)
            except OSError:
                pass


@router.post("/media/import")
async def cloud_collab_media_import(payload: MediaRequest):
    """协作里收到的上游生成结果直链（会过期）→ 本机素材目录。"""
    token = account.token()
    if not token:
        return _fail(_login_required())
    url = str(payload.url or "").strip()
    if not url:
        return _fail(CloudError(400, "media_url_invalid", "缺少素材地址"))
    if url.startswith(("/assets/", "/output/")) or FILE_URL_RE.match(url):
        local = await asyncio.to_thread(_local_media_path, url)
        if local:
            name = _safe_media_name(local)
            label = "collab-import://%s" % name
            ok, stored, error = await asyncio.to_thread(
                lan_share._store_media_file, label, local, _sync_content_type(name), True)
            if ok and stored:
                return {"url": stored, "size": os.path.getsize(local), "name": name}
            return _fail(CloudError(422, "media_unsupported",
                                    "这个素材本机存不下来：%s" % (error or "格式不支持")))
        return _fail(CloudError(404, "media_not_found", MSG_MEDIA_NOT_FOUND))
    workdir = ""
    try:
        workdir = tempfile.mkdtemp(prefix="novai-collab-import-")
        dest = os.path.join(workdir, "media.bin")
        content_type, size = await _download_remote(url, dest)
        upload_name = _safe_media_name(_import_name_from_url(url) or "media")
        if not os.path.splitext(upload_name)[1]:
            ext = mimetypes.guess_extension((content_type or "").split(";", 1)[0].strip()) or ".bin"
            upload_name = upload_name + ext
        name = upload_name
        label = "collab-import://%s" % name
        ok, local, error = await asyncio.to_thread(
            lan_share._store_media_file, label, dest, content_type or "")
        if not ok or not local:
            raise CloudError(422, "media_unsupported", "这个素材本机存不下来：%s" % (error or "格式不支持"))
        return {"url": local, "size": size, "name": name}
    except CloudError as error:
        return _fail(error)
    except Exception as exc:  # noqa: BLE001
        print("[collab] 导入上游素材失败: %s" % exc, flush=True)
        return _fail(CloudError(500, "media_import_failed", "素材导入失败，请稍后重试"))
    finally:
        if workdir:
            shutil.rmtree(workdir, ignore_errors=True)


def _import_name_from_url(url: str) -> str:
    try:
        path = urllib.parse.urlsplit(str(url or "")).path
    except ValueError:
        return ""
    return urllib.parse.unquote(os.path.basename(path))


# ---------------------------------------------------------------- WebSocket 代理

def _header_kwargs(headers: Dict[str, str]) -> Dict[str, Any]:
    """websockets 12-16 的参数名不同（12 legacy=extra_headers，新 asyncio=additional_headers）。"""
    try:
        params = inspect.signature(websockets.connect).parameters
    except (TypeError, ValueError):
        params = {}
    if "additional_headers" in params:
        return {"additional_headers": dict(headers)}
    return {"extra_headers": dict(headers)}


async def _connect_upstream(url: str, headers: Dict[str, str]):
    return await websockets.connect(
        url, **_header_kwargs(headers),
        open_timeout=10, ping_interval=20, ping_timeout=20,
        max_size=None, close_timeout=5,
    )


async def _ws_reject(websocket: WebSocket, code: int, error_code: str, message: str) -> None:
    try:
        await websocket.send_json({"type": "error", "code": error_code, "message": message})
    except Exception:  # noqa: BLE001 - 对端已断就别再抛
        pass
    try:
        await websocket.close(code=code)
    except Exception:  # noqa: BLE001
        pass


@ws_router.websocket("/api/cloud/collab/rooms/{room_id}/ws")
async def cloud_collab_ws_proxy(websocket: WebSocket, room_id: str):
    """前端只连本机；本机带 Bearer 连网关并双向原样转发，网关关闭码原样转给前端。

    不能挂 require_host_owner(Request) 依赖，这里按 /ws/stats 的写法自己判回环：
    这条链路会用宿主云令牌替调用者连网关。
    """
    await websocket.accept()
    host = websocket.client.host if websocket.client else ""
    if not is_loopback_host(host):
        await _ws_reject(websocket, WS_CLOSE_HOST_ONLY, "host_only", "云端协作只在本机可用")
        return
    token = account.token()
    if not token:
        await _ws_reject(websocket, WS_CLOSE_UNAUTHORIZED, "unauthorized", MSG_LOGIN_REQUIRED)
        return
    try:
        rid = _room_id(room_id)
        url = client.collab_ws_url(rid)
    except CloudError as error:
        await _ws_reject(websocket, WS_CLOSE_FORBIDDEN, error.code, error.detail)
        return
    headers = {"Authorization": "Bearer " + token}
    try:
        upstream = await _connect_upstream(url, headers)
    except Exception as exc:  # noqa: BLE001 - 网络 / 网关握手失败都给可读提示
        print("[collab] 连接网关 WS 失败 room=%s: %s" % (rid, exc), flush=True)
        await _ws_reject(websocket, WS_CLOSE_INTERNAL, "collab_unreachable",
                         "连不上云端协作，请检查网络后重试")
        return
    close_code = 1000
    close_reason = ""
    error_code = ""

    async def client_to_upstream() -> None:
        while True:
            message = await websocket.receive()
            if message.get("type") == "websocket.disconnect":
                return
            data = message.get("text")
            if data is None:
                data = message.get("bytes")
            if data is None:
                continue
            await upstream.send(data)

    async def upstream_to_client() -> None:
        nonlocal close_code, close_reason, error_code
        try:
            async for message in upstream:
                if isinstance(message, (bytes, bytearray)):
                    await websocket.send_bytes(bytes(message))
                    continue
                text = str(message)
                try:
                    parsed = json.loads(text)
                    if isinstance(parsed, dict) and parsed.get("type") == "error":
                        error_code = str(parsed.get("code") or "")
                except ValueError:
                    pass
                await websocket.send_text(text)
        except ConnectionClosed as exc:
            close_code = int(getattr(exc, "code", 1000) or 1000)
            close_reason = str(getattr(exc, "reason", "") or "")
        except Exception as exc:  # noqa: BLE001 - 上游单条异常按连接结束处理
            close_code = int(getattr(exc, "code", WS_CLOSE_INTERNAL) or WS_CLOSE_INTERNAL)
            close_reason = str(getattr(exc, "reason", "") or type(exc).__name__)

    tasks = [asyncio.create_task(client_to_upstream()),
             asyncio.create_task(upstream_to_client())]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        for task in tasks:
            try:
                await task
            except asyncio.CancelledError:
                pass
            except Exception:  # noqa: BLE001
                pass
        try:
            await upstream.close()
        except Exception:  # noqa: BLE001
            pass
    if close_code == WS_CLOSE_UNAUTHORIZED:
        await drop_session("collab_ws")
    elif close_code == WS_CLOSE_FORBIDDEN and error_code in _CLOSED_ROOM_REASONS:
        try:
            await asyncio.to_thread(_mark_room_canvas, rid, "closed")
        except Exception:  # noqa: BLE001 - 状态标记失败不影响断开
            pass
    try:
        await websocket.close(code=close_code if 1000 <= close_code <= 4999 else WS_CLOSE_INTERNAL,
                              reason=close_reason[:100])
    except Exception:  # noqa: BLE001 - 前端可能已经断开
        pass

