from __future__ import annotations

import asyncio
import base64
import json
from collections import OrderedDict
import os
import re
import shutil
import tempfile
import threading
import time
import urllib.parse
import uuid
import zipfile
from typing import Any, Dict, List, Optional

import httpx
from PIL import Image
from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel
from starlette.background import BackgroundTask

from server import asset_meta
from server import net_proxy
from server.agents import store as agent_store
from server.routes.deps import deps

router = APIRouter(prefix="/api")


def _media_client_proxy() -> Dict[str, Any]:
    """素材下载/上传客户端参数：显式代理（跟随「使用系统代理」开关），不让 httpx 解析 NO_PROXY。"""
    builder = deps.get("provider_httpx_proxy")
    if callable(builder):
        return dict(builder(None) or {})
    return {"trust_env": False, **net_proxy.httpx_proxy(None)}


# --- 素材归属（2026-11）：登录后只看自己的；没登录 = 本机模式全量 ---

def _owner_id():
    """当前素材归属账号：登录（含 optional）返回 id，没登录返回 None。"""
    getter = deps.get("current_asset_owner_id")
    if callable(getter):
        try:
            value = getter()
            return int(value) if value is not None else None
        except (TypeError, ValueError):
            return None
    return None


def _library_dir():
    getter = deps.get("asset_library_dir")
    if callable(getter):
        return getter()
    return deps.ASSET_LIBRARY_DIR


def _visible_lib():
    loader = deps.get("load_asset_library")
    return deps.visible_asset_library(_owner_id(), loader=loader if callable(loader) else None)


def _lib_view(lib):
    """返回给前端的资产库：登录态一定是过滤后的视图，绝不能把别人的库整份回传。"""
    return _visible_lib() if _owner_id() is not None else lib


def _url_readable(url):
    """API 读/下载文件时的归属判断：users/{uid} 只给本人（或共享画布成员）；机器级旧路径保持公共。"""
    text = str(url or "")
    m = re.match(r"^/assets/users/(\d+)/", urllib.parse.unquote(text.split("?", 1)[0]))
    if not m:
        return True
    return bool(deps.can_read_other_user_asset(int(m.group(1)), text))


def _require_library(lib, library_id=None):
    library = deps.owned_asset_library(lib, library_id or "", _owner_id())
    if not library:
        raise HTTPException(status_code=404, detail="资产库不存在")
    return library


def _require_category(lib, category_id, library_id=""):
    library, cat = deps.owned_asset_category(lib, category_id, library_id, _owner_id())
    if not library or not cat:
        raise HTTPException(status_code=404, detail="分类不存在")
    return library, cat


def _require_item(lib, item_id, library_id=""):
    library, cat, item = deps.owned_asset_item(lib, item_id, library_id, _owner_id())
    if not item:
        raise HTTPException(status_code=404, detail="资产不存在")
    return library, cat, item


def _set_owner(obj):
    owner = _owner_id()
    if owner is not None and isinstance(obj, dict):
        obj["owner_id"] = owner
    return obj


def _prompt_library_or_404(data, library_id="", need_write=False):
    library = deps.find_prompt_library(data, library_id)
    if not library:
        raise HTTPException(status_code=404, detail="提示词库不存在")
    if need_write and not deps.prompt_library_writable(library, _owner_id()):
        raise HTTPException(status_code=404, detail="提示词库不存在")
    return library


# --- Pydantic 模型（自 main.py 迁入，字段定义保持不变） ---

class CanvasAssetCheckRequest(BaseModel):
    urls: List[str] = []


class CanvasAssetDownloadRequest(BaseModel):
    urls: List[str] = []
    items: List[Dict[str, Any]] = []
    filename: str = "canvas-output-images.zip"


class CanvasAssetDownloadPrepareRequest(BaseModel):
    items: List[Dict[str, Any]] = []
    filename: str = ""


class LocalAssetCaptionRequest(BaseModel):
    names: List[str] = []
    provider: str = "comfly"
    model: str = ""
    ms_model: str = ""
    prompt: str = "描述图片"


class LocalAssetCaptionSaveRequest(BaseModel):
    name: str = ""
    caption: str = ""


class LocalAssetUrlImportItem(BaseModel):
    url: str = ""
    name: str = ""
    data: str = ""          # 可选：base64 / dataURL，由插件在网页上下文里读取（blob: 等无法服务端下载的素材）
    content_type: str = ""  # 配合 data 使用，用于推断扩展名


class LocalAssetUrlImportRequest(BaseModel):
    items: List[LocalAssetUrlImportItem] = []
    folder: str = ""
    # 素材站的 CDN 多数按 Referer 做防盗链（B 站 443/4483 主机无 Referer 直接 403），可选带上
    referer: str = ""
    page_url: str = ""
    pageUrl: str = ""


class LocalAssetFmp4ImportItem(BaseModel):
    url: str = ""
    # DASH 的 init 常常是同一 URL 的前几个字节（B 站 playurl: segment_base.initialization = "0-1011"）
    range: str = ""


class LocalAssetFmp4ImportRequest(BaseModel):
    # 旧报文：桌面端采集到的顺序，urls[0] = init 段，其后 = 播放窗口里抓到的有序分片
    urls: List[str] = []
    # 新报文：带字节区间，同一 URL 可出现多次（init + 后续分片）；两者都给时以 items 为准
    items: List[LocalAssetFmp4ImportItem] = []
    referer: str = ""
    page_url: str = ""
    pageUrl: str = ""
    name: str = ""
    folder: str = ""


class LocalAssetFolderRequest(BaseModel):
    parent: str = ""
    path: str = ""
    name: str = ""


class LocalAssetRenameRequest(BaseModel):
    path: str = ""
    name: str = ""


class AssetLibraryCategoryRequest(BaseModel):
    name: str = "新文件夹"
    type: str = "image"
    library_id: str = ""
    # 父分类 id（空 = 顶级）；子文件夹功能入口
    parent_id: str = ""


class AssetLibraryRequest(BaseModel):
    name: str = "资产库"


class AssetLibraryAddRequest(BaseModel):
    category_id: str = ""
    url: str = ""
    name: str = ""
    library_id: str = ""
    # 用途（product/model/scene/source/depth/style/sound，也认中文）；空 = 按类型 / 文件夹自动推断
    use: str = ""
    # 由哪个素材生成（深度视频 → 原视频），条目 id 或 url
    derived_from: str = ""


class AssetLibraryItemPatchRequest(BaseModel):
    """改素材条目：None = 不改。use 传空串 = 清掉手动用途、回到自动推断。"""
    name: Optional[str] = None
    use: Optional[str] = None
    derived_from: Optional[str] = None
    library_id: str = ""


class AssetProductRequest(BaseModel):
    name: str = ""
    selling_points: Optional[str] = None
    # [{"item_id": "...", "label": "正面"}]，也可以只给 item_id 字符串或 {"url": ...}
    angles: Optional[List[Any]] = None
    # true = 追加角度（去重）；false = 整体替换
    append: bool = False


class AssetLibraryBatchAddRequest(BaseModel):
    category_id: str = ""
    library_id: str = ""
    items: List[AssetLibraryAddRequest] = []


def _generation_sidecar(rel):
    """本地上传的生成信息旁车文件（与 .classification.json 同基名）。"""
    return deps._local_upload_classification_path(rel)[:-len(".classification.json")] + ".generation.json"


class SharedFolderRegister(BaseModel):
    path: str = ""
    name: str = ""


class SharedFolderImport(BaseModel):
    library_id: str = ""
    category_id: str = ""
    folder_id: str = ""
    paths: List[str] = []


class AssetLibraryRenameRequest(BaseModel):
    name: str = ""
    library_id: str = ""
    # 可选：改名同时改分类类型（image/video/audio；workflow 不允许改）
    type: str = ""
    # 可选：移动分类（None=不改；""=移到顶级；其它=挂到该父分类下）
    parent_id: Optional[str] = None


class AssetLibraryBatchDeleteRequest(BaseModel):
    ids: List[str] = []
    library_id: str = ""


class AssetLibraryBatchMoveRequest(BaseModel):
    ids: List[str] = []
    library_id: str = ""
    target_library_id: str = ""
    target_category_id: str = ""


class AssetLibraryBatchCropRequest(BaseModel):
    ids: List[str] = []
    library_id: str = ""
    target_library_id: str = ""
    target_category_id: str = ""
    mode: str = "square"


class AssetAvatarRegisterRequest(BaseModel):
    library_id: str = ""
    provider_id: str = ""
    project_name: str = "default"
    group_name: str = ""


class PromptLibraryRequest(BaseModel):
    name: str = "提示词库"


class PromptLibraryItemRequest(BaseModel):
    library_id: str = ""
    item_id: str = ""
    name: str = "提示词"
    category: str = "custom"
    positive: str = ""
    negative: str = ""
    scene: str = ""


class PromptLibraryBatchDeleteRequest(BaseModel):
    ids: List[str] = []


class PromptLibraryCategoryRequest(BaseModel):
    name: str = "新分组"
    library_id: str = ""


class StoragePathPayload(BaseModel):
    data_root: str = ""
    path: str = ""
    dry_run: bool = False


class AssetRegisterRequest(BaseModel):
    url: str = ""
    name: str = ""
    kind: str = ""
    mime: str = ""
    natural_w: int = 0
    natural_h: int = 0
    canvas_id: str = ""
    source: str = ""
    asset_id: str = ""
    created_at: int = 0


# --- import-urls 的类型兜底：CDN 不给正确 Content-Type 时按文件头魔数识别 ---
# 花瓣等图床的"原图"地址常常返回 application/octet-stream 且路径没有扩展名，
# 这时按魔数识别成图片/视频再落盘；识别不出才走原来的报错文案。

_MEDIA_SNIFF_BYTES = 64
# ftyp 的 major brand：这些归 mp4（M4V/3gp 也属 mp4 家族），qt 归 mov
_MP4_FTYP_BRANDS = (
    b"isom", b"iso2", b"iso3", b"iso4", b"iso5", b"iso6", b"mp41", b"mp42",
    b"avc1", b"dash", b"mmp4", b"MSNV", b"M4V ", b"M4VH", b"M4VP", b"f4v ",
    b"3gp4", b"3gp5", b"3g2a", b"3g2b",
)


def _sniff_media_ext(head):
    """按文件头识别媒体格式，返回 (kind, ext)；识别不出返回 None。

    图片复用 deps._sniff_image_ext_bytes（png/jpg/webp/gif/bmp），这里再补 avif；
    视频认 mp4/ftyp、mov/ftyp-qt、webm/EBML 头。
    """
    head = head or b""
    image_ext = deps._sniff_image_ext_bytes(head)
    if image_ext:
        return "image", image_ext
    if len(head) >= 12 and head[4:8] == b"ftyp":
        brand = head[8:12]
        if brand in (b"avif", b"avis"):
            return "image", ".avif"
        if brand == b"qt  ":
            return "video", ".mov"
        if brand in _MP4_FTYP_BRANDS or brand.startswith(b"3g"):
            return "video", ".mp4"
        return None
    if head[:4] == b"\x1aE\xdf\xa3" and b"webm" in head[:_MEDIA_SNIFF_BYTES].lower():
        return "video", ".webm"
    return None


# fMP4 分片（MSE 播放时能抓到的 .m4s 真链）：styp/moof/sidx/mdat 开头，只有 2~6 秒，
# 不是整段视频；按普通视频落盘只会得到放不出来的坏节点，所以单独给出可理解的提示。
_FMP4_FRAGMENT_BOXES = (b"styp", b"moof", b"sidx", b"mdat")
_FMP4_FRAGMENT_ERROR = "拿到的是视频分片（.m4s），不是整段视频：先在素材面板里播完整段、或换一条直链 mp4 再拖"


def _is_fmp4_fragment(head):
    head = head or b""
    return len(head) >= 8 and head[4:8] in _FMP4_FRAGMENT_BOXES


# --- fMP4 分片拼接：init.mp4（ftyp）+ 有序 .m4s 顺序拼接 = 整段可播视频 ---
# 站点只给分片时，单段既不是整段视频也播不了；拼接产物是 ftyp 开头，不会被 _is_fmp4_fragment 拦。
_FMP4_MAX_SEGMENTS = 600
_FMP4_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024
_FMP4_BROWSER_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
_FMP4_INIT_ERROR = "第一段不是 init 段（缺少 ftyp 盒）：拼接必须先抓到 init.mp4，再按顺序拼上分片"


def _is_fmp4_init_segment(head):
    """init 段 = 4 字节长度 + 'ftyp'（ffmpeg / 站点生成的 init.mp4 都是这个形态）。"""
    head = head or b""
    return len(head) >= 12 and head[4:8] == b"ftyp"


_FMP4_RANGE_RE = re.compile(r"^\s*(\d+)\s*-\s*(\d+)\s*$")


def _parse_fmp4_range(value):
    """把 "0-1011" 解析成 (0, 1011)；空或非法返回 None（调用方按非法报错）。"""
    match = _FMP4_RANGE_RE.match(str(value or ""))
    if not match:
        return None
    start, end = int(match.group(1)), int(match.group(2))
    return (start, end) if end >= start else None


def _fmp4_request_specs(payload):
    """旧 urls / 新 items 归一成 [{url, range, bounds}]，按 (url, range) 去重并保序。

    去重必须带 range：DASH 的 init 与后续分片是同一个 URL 的不同字节区间，
    只按 URL 去重会把 init 之后的分片全当重复丢掉。
    """
    raw = []
    items = getattr(payload, "items", None) or []
    if items:
        for entry in items:
            raw.append((str(getattr(entry, "url", "") or "").strip(), str(getattr(entry, "range", "") or "").strip()))
    else:
        for url in getattr(payload, "urls", None) or []:
            raw.append((str(url or "").strip(), ""))
    specs = []
    seen = set()
    for url, range_text in raw:
        if not url or (url, range_text) in seen:
            continue
        seen.add((url, range_text))
        bounds = None
        if range_text:
            bounds = _parse_fmp4_range(range_text)
            if bounds is None:
                raise HTTPException(status_code=400, detail=f"第 {len(specs) + 1} 段 range 不合法：{range_text[:40]}（应形如 0-1011）")
        specs.append({"url": url, "range": range_text, "bounds": bounds})
    return specs


async def _assert_public_fmp4_url(url, index):
    """沿用 page_import 的 SSRF 校验（放行公网 http(s)、任意端口）；失败带段号。

    素材 CDN 常跑在非标准端口（B 站 4483 / 8082），端口不参与安全判定：
    真正的拦截是「解析结果必须是公网地址」，私网 / 本机 / 元数据地址照样拒绝。
    """
    from server.routes.page_import import PageImportError, assert_public_url

    try:
        await assert_public_url(url, allow_any_port=True)
    except PageImportError as exc:
        raise HTTPException(status_code=400, detail=f"第 {index} 段地址不允许访问：{exc.message}")
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"第 {index} 段地址校验失败：{type(exc).__name__} {exc}".strip())


def _stitch_video_meta(path):
    """拼接产物取宽高 / 时长：复用 main.py 的 ffprobe 探测（deps 里绑定）。"""
    meta = {}
    try:
        dimensions = deps.get("probe_video_dimensions")
        if callable(dimensions):
            width, height = dimensions(path)
            if width and height:
                meta["width"] = int(width)
                meta["height"] = int(height)
    except Exception:
        pass
    try:
        duration = deps.get("probe_video_file_duration_seconds")
        if callable(duration):
            value = duration(path)
            if value:
                meta["duration"] = round(float(value), 2)
    except Exception:
        pass
    return meta


def _resolve_media_kind_ext(name_path, content_type, content):
    """决定落盘的 (kind, ext)：先按 Content-Type/扩展名，认不出再按文件头魔数。"""
    kind, ext = deps._local_upload_kind_ext(name_path, content_type)
    if kind not in ("image", "video"):
        sniffed = _sniff_media_ext((content or b"")[:_MEDIA_SNIFF_BYTES])
        if sniffed:
            return sniffed
    if kind == "image":
        real = deps._sniff_image_ext_bytes((content or b"")[:16])
        if real and not (real == ".jpg" and ext == ".jpeg"):
            ext = real
    return kind, ext


# --- 素材 handler（自 main.py 迁入，函数体照抄，模块级符号改为 deps.XXX） ---

# ===== local-assets 族 =====

@router.post("/local-assets/upload")
async def upload_local_assets(files: List[UploadFile] = File(...), folder: str = Form("")):
    if deps.local_output_readonly_name(folder):
        raise HTTPException(status_code=403, detail="「画布生成」是只读目录：生成物由画布产出，不能往里上传")
    uploaded = []
    folder_rel, folder_abs = deps._local_upload_safe_folder(folder)
    os.makedirs(folder_abs, exist_ok=True)
    for file in files:
        content = await file.read()
        if not content:
            continue
        kind, ext = deps._local_upload_kind_ext(file.filename, file.content_type)
        if kind is None:
            continue
        base = os.path.splitext(os.path.basename(file.filename or "file"))[0]
        base = re.sub(r"[^0-9A-Za-z一-鿿._-]+", "_", base).strip("_") or "file"
        base = base[:60]
        filename = f"up_{uuid.uuid4().hex[:12]}_{base}{ext}"
        rel_name = f"{folder_rel}/{filename}".lstrip("/")
        path = os.path.join(folder_abs, filename)
        with open(path, "wb") as f:
            f.write(content)
        uploaded.append(deps._local_upload_item(rel_name))
    return {"files": uploaded}


@router.post("/local-assets/import-urls")
async def import_local_assets_from_urls(payload: LocalAssetUrlImportRequest):
    if deps.local_output_readonly_name(payload.folder):
        raise HTTPException(status_code=403, detail="「画布生成」是只读目录：生成物由画布产出，不能往里导入")
    uploaded = []
    results = []
    folder_rel, folder_abs = deps._local_upload_safe_folder(payload.folder)
    os.makedirs(folder_abs, exist_ok=True)
    timeout = httpx.Timeout(connect=20.0, read=120.0, write=30.0, pool=20.0)
    headers = {"User-Agent": "Infinite-Canvas-Asset-Importer/1.0"}
    referer = str(payload.referer or "").strip() or str(payload.page_url or payload.pageUrl or "").strip()
    if referer.startswith(("http://", "https://")):
        headers["Referer"] = referer
    async with httpx.AsyncClient(http2=False, verify=deps._SSL_CONTEXT, timeout=timeout, follow_redirects=True, headers=headers, **_media_client_proxy()) as client:
        for entry in (payload.items or [])[:200]:
            src_url = str(entry.url or "").strip()
            inline_data = str(entry.data or "").strip()
            result = {"url": src_url, "ok": False, "file": "", "error": ""}
            if not inline_data and not src_url.startswith(("http://", "https://")):
                result["error"] = "仅支持 http(s) 素材地址"
                results.append(result)
                continue
            try:
                if inline_data:
                    # 插件已在网页上下文里把字节读成 base64（dataURL 形如 data:<ct>;base64,<payload>）
                    content_type = str(entry.content_type or "").split(";", 1)[0].strip().lower()
                    b64 = inline_data
                    if inline_data.startswith("data:"):
                        header, _, b64 = inline_data.partition(",")
                        if not content_type:
                            content_type = header[5:].split(";", 1)[0].strip().lower()
                    try:
                        content = base64.b64decode(b64, validate=False)
                    except Exception:
                        raise HTTPException(status_code=400, detail="素材数据无法解码")
                    name_path = urllib.parse.urlparse(src_url).path
                else:
                    response = await client.get(src_url)
                    response.raise_for_status()
                    content_type = response.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
                    content = response.content
                    name_path = urllib.parse.urlparse(src_url).path
                # 分片只有几秒、拼不成整段：Content-Type 说是视频还是 octet-stream 都不能落节点
                if _is_fmp4_fragment(content[:_MEDIA_SNIFF_BYTES]):
                    raise HTTPException(status_code=400, detail=_FMP4_FRAGMENT_ERROR)
                # Content-Type 认不出时按魔数兜底（花瓣原图常返回 application/octet-stream）
                kind, ext = _resolve_media_kind_ext(name_path, content_type, content)
                if kind not in ("image", "video"):
                    raise HTTPException(status_code=400, detail=f"不是图片或视频资源：{content_type or src_url}")
                if not content:
                    raise HTTPException(status_code=400, detail="素材内容为空")
                # entry.name 可能自带扩展名（采集器常传完整文件名），先 splitext 去掉，否则会和下面拼接的 ext 叠成 .png.png
                if entry.name:
                    base = os.path.splitext(entry.name)[0]
                else:
                    base = os.path.splitext(os.path.basename(urllib.parse.unquote(name_path)))[0]
                base = base or ("web-video" if kind == "video" else "web-image")
                base = re.sub(r"[^0-9A-Za-z一-鿿._-]+", "_", base).strip("_") or ("web-video" if kind == "video" else "web-image")
                base = base[:60]
                # 兜底：若 base 末尾已是同一扩展名，去掉一层再拼，杜绝重复后缀
                if ext and base.lower().endswith(ext.lower()):
                    base = base[:-len(ext)].rstrip(".") or ("web-video" if kind == "video" else "web-image")
                filename = f"up_{uuid.uuid4().hex[:12]}_{base}{ext}"
                rel_name = f"{folder_rel}/{filename}".lstrip("/")
                path = os.path.join(folder_abs, filename)
                with open(path, "wb") as f:
                    f.write(content)
                # 从画布存进来的生成图：把提示词 / 模型等生成信息一起带过来
                try:
                    gen = await asyncio.to_thread(deps.generation_meta_for_url, src_url)
                    if gen:
                        deps._write_local_upload_generation(rel_name, gen)
                except Exception:
                    pass
                item = deps._local_upload_item(rel_name)
                uploaded.append(item)
                result.update({"ok": True, "file": rel_name, "item": item})
            except HTTPException as exc:
                result["error"] = str(exc.detail or "导入失败")
            except Exception as exc:
                # 支持定位：httpx 的异常 str 常常是空的（超时 / 连接被重置），
                # 只回「导入失败」用户与我们都看不出是防盗链 403 还是网络问题。
                status = getattr(getattr(exc, "response", None), "status_code", 0) or 0
                kind = type(exc).__name__
                detail = str(exc).strip()
                if status:
                    result["error"] = f"下载失败：HTTP {status}"
                elif detail:
                    result["error"] = f"下载失败：{kind} {detail}"[:300]
                else:
                    result["error"] = f"下载失败：{kind}"
            results.append(result)
    return {"ok": True, "count": len(uploaded), "files": uploaded, "items": results}


@router.post("/local-assets/import-fmp4")
async def import_local_assets_from_fmp4(payload: LocalAssetFmp4ImportRequest):
    """按给定顺序把 init.mp4 + 分片拼成整段视频，落成本机素材（结构与 import-urls 一致）。

    站点只给 fMP4 分片时，单段 .m4s 打不开；桌面端负责「有哪些段、顺序、Referer」，
    下载与拼接走这里（签名地址通常不带 cookie 也能下），主进程不传 base64。

    报文两种：旧 urls（每条一个地址）与带字节区间的 items（[{url, range}]）。
    DASH 站的 init 常是同一 URL 的前几个字节（Range: bytes=0-1011），所以去重按 (url, range)。
    """
    if deps.local_output_readonly_name(payload.folder):
        raise HTTPException(status_code=403, detail="「画布生成」是只读目录：生成物由画布产出，不能往里导入")
    specs = _fmp4_request_specs(payload)
    if not specs:
        raise HTTPException(status_code=400, detail="没有可拼接的分片地址：需要 init 段 + 至少一段分片")
    if len(specs) > _FMP4_MAX_SEGMENTS:
        raise HTTPException(status_code=400, detail=f"分片太多：{len(specs)} 段，上限 {_FMP4_MAX_SEGMENTS} 段")
    lead = specs[0]
    if lead["bounds"] is not None and lead["bounds"][0] != 0:
        raise HTTPException(status_code=400, detail="第一段不是 init 段：拼接要按 init → 分片的顺序传（init 的 range 从 0 开始）")
    for index, spec in enumerate(specs, start=1):
        if not spec["url"].startswith(("http://", "https://")):
            raise HTTPException(status_code=400, detail=f"第 {index} 段不是 http(s) 地址：{spec['url'][:120]}")
        await _assert_public_fmp4_url(spec["url"], index)

    referer = str(payload.referer or "").strip() or str(payload.page_url or payload.pageUrl or "").strip()
    headers = {"User-Agent": _FMP4_BROWSER_UA, "Accept": "video/*,*/*;q=0.8"}
    if referer.startswith(("http://", "https://")):
        headers["Referer"] = referer

    # 只有一条且没有 range：本身就是整段（普通 mp4 直链 / B 站 DASH 的 baseUrl 整轨），头是 ftyp 就直存
    whole_file = len(specs) == 1 and specs[0]["bounds"] is None
    timeout = httpx.Timeout(connect=20.0, read=120.0, write=30.0, pool=20.0)
    chunks: List[bytes] = []
    total = 0
    async with httpx.AsyncClient(http2=False, verify=deps._SSL_CONTEXT, timeout=timeout, follow_redirects=True, headers=headers, **_media_client_proxy()) as client:
        for index, spec in enumerate(specs, start=1):
            request_headers = dict(headers)
            expected = None
            if spec["bounds"] is not None:
                start, end = spec["bounds"]
                expected = end - start + 1
                request_headers["Range"] = f"bytes={start}-{end}"
            try:
                response = await client.get(spec["url"], headers=request_headers)
            except httpx.HTTPStatusError as exc:
                status = getattr(getattr(exc, "response", None), "status_code", 0) or 0
                raise HTTPException(status_code=400, detail=f"第 {index} 段下载失败：HTTP {status}")
            except Exception as exc:
                detail = str(exc).strip()
                raise HTTPException(status_code=400, detail=f"第 {index} 段下载失败：{type(exc).__name__}{' ' + detail if detail else ''}"[:300])
            status = int(getattr(response, "status_code", 0) or 0)
            if status >= 400:
                raise HTTPException(status_code=400, detail=f"第 {index} 段下载失败：HTTP {status}")
            content = response.content or b""
            if not content:
                raise HTTPException(status_code=400, detail=f"第 {index} 段内容为空")
            if expected is not None and len(content) != expected:
                if status == 200:
                    raise HTTPException(status_code=400, detail=f"第 {index} 段没按 Range 返回：HTTP 200 给回 {len(content)} 字节，期望 {expected} 字节")
                raise HTTPException(status_code=400, detail=f"第 {index} 段 Range 长度不符：期望 {expected} 字节，实际 {len(content)} 字节")
            head = content[:_MEDIA_SNIFF_BYTES]
            if index == 1:
                if not _is_fmp4_init_segment(head):
                    raise HTTPException(status_code=400, detail=_FMP4_INIT_ERROR)
            elif _is_fmp4_init_segment(head):
                # init 段重复出现（同一地址被采集两次 / 同一 URL 两个 0 起点 range）时跳过：
                # 两张 ftyp 连排会拼出放不出来的文件
                continue
            total += len(content)
            if total > _FMP4_MAX_TOTAL_BYTES:
                raise HTTPException(
                    status_code=400,
                    detail=f"拼接总大小超过 2GB（已下载 {index} 段 / {round(total / 1024 / 1024)}MB）",
                )
            chunks.append(content)

    if not whole_file and len(chunks) < 2:
        raise HTTPException(status_code=400, detail="只拿到 init 段，没有分片：在面板里播一遍再拖")
    content = b"".join(chunks)
    # 产物以 ftyp 开头：这里按魔数确认是视频，再落盘（分片守卫不参与，它挡的是单段 .m4s）
    sniffed = _sniff_media_ext(content[:_MEDIA_SNIFF_BYTES])
    if not sniffed or sniffed[0] != "video":
        raise HTTPException(status_code=400, detail="拼接结果不是可识别的视频（init 段可能不是 fMP4）")
    ext = sniffed[1]
    folder_rel, folder_abs = deps._local_upload_safe_folder(payload.folder)
    os.makedirs(folder_abs, exist_ok=True)
    base = os.path.splitext(str(payload.name or "").strip())[0]
    base = re.sub(r"[^0-9A-Za-z一-鿿._-]+", "_", base).strip("_")[:60] or "web-video-stitch"
    filename = f"up_{uuid.uuid4().hex[:12]}_{base}{ext}"
    rel_name = f"{folder_rel}/{filename}".lstrip("/")
    path = os.path.join(folder_abs, filename)
    with open(path, "wb") as handle:
        handle.write(content)
    item = deps._local_upload_item(rel_name)
    item.update(_stitch_video_meta(path))
    return {
        "ok": True,
        "count": 1,
        "files": [item],
        "items": [{"url": specs[0]["url"], "ok": True, "file": rel_name, "item": item}],
        "segments": len(chunks),
        "bytes": total,
        "whole_file": whole_file,
        "referer": headers.get("Referer", ""),
    }


@router.get("/local-assets")
async def list_local_assets(folder: str = "", q: str = "", limit: int = 0):
    tree, items = deps._local_upload_tree_and_items()
    items = [item for item in (items or []) if isinstance(item, dict)]
    # folders 汇总（不改既有 items/tree 契约）：前端可直接拿它渲染文件夹列表，不用自己扫 tree。
    # 汇总用全量（含「画布生成」），这样根视图不返回生成物时左栏的文件夹计数仍然准确。
    folder_counts = {}
    for item in items:
        path = str(item.get("folder") or "").replace("\\", "/").strip("/")
        folder_counts[path] = folder_counts.get(path, 0) + 1
    folders = [{"path": path, "name": path.rsplit("/", 1)[-1] if path else "全部上传", "count": count}
               for path, count in sorted(folder_counts.items())]
    folder_key = str(folder or "").replace("\\", "/").strip().strip("/")
    # 根视图（不指定 folder / folder=__root__）不返回画布生成物：否则几百个只读生成物会把
    # 「本地上传」列表淹没。它们只属于「画布生成」文件夹，明确选该 folder 时才返回。
    root_scope = folder_key in ("", "__root__", "root")
    generated_hidden = 0
    if root_scope:
        kept = []
        for item in items:
            if str(item.get("source") or "") == "output":
                generated_hidden += 1
                continue
            kept.append(item)
        items = kept
    query = str(q or "").strip().lower()
    try:
        limit_value = max(0, min(int(limit or 0), 2000))
    except (TypeError, ValueError):
        limit_value = 0

    def _in_folder_scope(item):
        item_folder = str(item.get("folder") or "").replace("\\", "/").strip("/")
        if folder_key and folder_key not in ("__root__", "root"):
            return item_folder == folder_key or item_folder.startswith(folder_key + "/")
        if folder_key:
            return not item_folder
        return True

    def _matches_query(item):
        if not query:
            return True
        haystack = " ".join(str(item.get(key) or "") for key in
                            ("name", "caption", "file", "classification")).lower()
        return query in haystack

    scoped = [item for item in items if _in_folder_scope(item)]
    filtered = [item for item in scoped if _matches_query(item)]
    limited = filtered[:limit_value] if limit_value else filtered
    # 扫描上限的截断/跳过信息：tree["scan"] 由扫描函数写入（mock 出来的 tree 可能不是 dict，容错）
    scan = tree.get("scan") if isinstance(tree, dict) else None
    if not isinstance(scan, dict):
        scan = {}
    truncated = bool(scan.get("truncated"))
    notice = ""
    if truncated:
        notice = "素材数量超过扫描上限（最多 %s 个媒体文件），已只列出一部分；可清理一些素材或按文件夹查看。" % (
            scan.get("max_entries") or "20000")
    # count / total 都按「当前作用域」算：根视图不含生成物，folder=画布生成 时才是它们的数量
    return {"items": limited, "tree": tree, "folders": folders,
            "count": len(limited), "total": len(scoped), "generated_hidden": generated_hidden,
            "truncated": truncated,
            "scan": scan,
            "notice": notice}


@router.post("/local-assets/folders")
async def create_local_asset_folder(payload: LocalAssetFolderRequest, request: Request):
    deps.ensure_same_origin_request(request)
    if deps.local_output_readonly_name(payload.parent):
        raise HTTPException(status_code=403, detail="「画布生成」是只读目录，不能在里面新建文件夹")
    parent_rel, parent_abs = deps._local_upload_safe_folder(payload.parent)
    if not os.path.isdir(parent_abs):
        raise HTTPException(status_code=404, detail="父文件夹不存在")
    name = deps._local_upload_safe_folder_name(payload.name)
    rel = f"{parent_rel}/{name}".lstrip("/")
    if deps.local_output_readonly_name(rel):
        raise HTTPException(status_code=403, detail="「画布生成」是内置的只读目录，不能重建同名文件夹")
    _, abs_path = deps._local_upload_safe_folder(rel)
    if os.path.exists(abs_path):
        raise HTTPException(status_code=400, detail="同名文件夹已存在")
    os.makedirs(abs_path, exist_ok=False)
    tree, items = deps._local_upload_tree_and_items()
    return {"ok": True, "folder": {"path": rel, "name": name}, "tree": tree, "items": items}


@router.patch("/local-assets/folders")
async def rename_local_asset_folder(payload: LocalAssetFolderRequest, request: Request):
    deps.ensure_same_origin_request(request)
    if deps.local_output_readonly_name(payload.path):
        raise HTTPException(status_code=403, detail="「画布生成」是只读目录，不能重命名")
    rel, abs_path = deps._local_upload_safe_folder(payload.path)
    if not rel:
        raise HTTPException(status_code=400, detail="根目录不能重命名")
    if not os.path.isdir(abs_path):
        raise HTTPException(status_code=404, detail="文件夹不存在")
    name = deps._local_upload_safe_folder_name(payload.name)
    parent = os.path.dirname(rel).replace("\\", "/")
    new_rel = f"{parent}/{name}".lstrip("/")
    if deps.local_output_readonly_name(new_rel):
        raise HTTPException(status_code=403, detail="「画布生成」是内置的只读目录，不能重名占用")
    _, new_abs = deps._local_upload_safe_folder(new_rel)
    if os.path.exists(new_abs):
        raise HTTPException(status_code=400, detail="同名文件夹已存在")
    os.rename(abs_path, new_abs)
    tree, items = deps._local_upload_tree_and_items()
    return {"ok": True, "folder": {"path": new_rel, "name": name}, "tree": tree, "items": items}


@router.patch("/local-assets/items")
async def rename_local_asset_item(payload: LocalAssetRenameRequest, request: Request):
    deps.ensure_same_origin_request(request)
    if deps.local_output_readonly_name(payload.path):
        raise HTTPException(status_code=403, detail="「画布生成」里的素材是画布生成物，只读：不能改名")
    rel, abs_path = deps._local_upload_safe_path(payload.path)
    if not os.path.isfile(abs_path):
        raise HTTPException(status_code=404, detail="本地素材不存在")
    kind, ext = deps._local_upload_kind_ext(rel, "")
    if kind is None:
        raise HTTPException(status_code=400, detail="不支持的素材类型")
    new_stem = deps._local_upload_safe_file_stem(payload.name)
    old_ext = os.path.splitext(rel)[1] or ext
    parent = os.path.dirname(rel).replace("\\", "/")
    new_rel = f"{parent}/{new_stem}{old_ext}".lstrip("/")
    if new_rel == rel:
        tree, items = deps._local_upload_tree_and_items()
        return {"ok": True, "item": deps._local_upload_item(rel), "tree": tree, "items": items}
    _, new_abs = deps._local_upload_abs(new_rel)
    if os.path.exists(new_abs):
        raise HTTPException(status_code=400, detail="同名素材已存在")
    os.rename(abs_path, new_abs)
    old_caption = deps._local_upload_caption_path(rel)
    new_caption = deps._local_upload_caption_path(new_rel)
    if os.path.isfile(old_caption) and not os.path.exists(new_caption):
        os.rename(old_caption, new_caption)
    old_classification = deps._local_upload_classification_path(rel)
    new_classification = deps._local_upload_classification_path(new_rel)
    if os.path.isfile(old_classification) and not os.path.exists(new_classification):
        os.rename(old_classification, new_classification)
    old_gen, new_gen = _generation_sidecar(rel), _generation_sidecar(new_rel)
    if os.path.isfile(old_gen) and not os.path.exists(new_gen):
        os.rename(old_gen, new_gen)
    tree, items = deps._local_upload_tree_and_items()
    return {"ok": True, "item": deps._local_upload_item(new_rel), "old_path": rel, "tree": tree, "items": items}


@router.post("/local-assets/delete")
async def delete_local_assets(payload: dict, request: Request):
    deps.ensure_same_origin_request(request)
    names = payload.get("names") if isinstance(payload, dict) else None
    if not isinstance(names, list):
        names = []
    deleted = []
    blocked = []
    for name in names:
        if deps.local_output_readonly_name(name):
            blocked.append(str(name))
            continue
        try:
            rel, path = deps._local_upload_safe_path(name)
        except HTTPException:
            continue
        if os.path.isfile(path):
            try:
                os.remove(path)
                txt_path = deps._local_upload_caption_path(rel)
                if os.path.isfile(txt_path):
                    os.remove(txt_path)
                cls_path = deps._local_upload_classification_path(rel)
                if os.path.isfile(cls_path):
                    os.remove(cls_path)
                gen_path = _generation_sidecar(rel)
                if os.path.isfile(gen_path):
                    os.remove(gen_path)
                deleted.append(rel)
            except OSError:
                pass
    if blocked and not deleted:
        raise HTTPException(status_code=403, detail="「画布生成」里的素材是画布生成物，只读：不能在这里删除（要删原文件请在画布里删节点或去 assets/output 处理）")
    return {"deleted": deleted, "readonly": blocked}


@router.post("/local-assets/move")
async def move_local_assets(payload: dict, request: Request):
    """把选中的本地素材移动到目标文件夹（folder 为空表示根目录）；连同 .txt / .classification.json 兄弟文件一起搬。"""
    deps.ensure_same_origin_request(request)
    names = payload.get("names") if isinstance(payload, dict) else None
    if not isinstance(names, list) or not names:
        raise HTTPException(status_code=400, detail="没有选择素材")
    folder_value = str(payload.get("folder") or "").strip() if isinstance(payload, dict) else ""
    if deps.local_output_readonly_name(folder_value):
        raise HTTPException(status_code=403, detail="「画布生成」是只读目录：不能把素材移动进去")
    target_rel, target_abs = deps._local_upload_safe_folder(folder_value)
    if target_rel and not os.path.isdir(target_abs):
        raise HTTPException(status_code=404, detail="目标文件夹不存在")
    blocked = [str(name) for name in names if deps.local_output_readonly_name(name)]
    if blocked and len(blocked) == len(names):
        raise HTTPException(status_code=403, detail="「画布生成」里的素材是画布生成物，只读：不能移动到别的文件夹")
    moved = 0
    for name in names:
        if deps.local_output_readonly_name(name):
            continue
        try:
            rel, abs_path = deps._local_upload_safe_path(name)
        except HTTPException:
            continue
        if not os.path.isfile(abs_path):
            continue
        base = os.path.basename(rel)
        new_rel = f"{target_rel}/{base}".lstrip("/") if target_rel else base
        if new_rel == rel:
            continue  # 已在目标文件夹，跳过
        _, new_abs = deps._local_upload_abs(new_rel)
        if os.path.exists(new_abs):
            # 同名冲突：加短随机后缀，避免覆盖已有文件
            stem, ext = os.path.splitext(base)
            base = f"{stem}_{uuid.uuid4().hex[:6]}{ext}"
            new_rel = f"{target_rel}/{base}".lstrip("/") if target_rel else base
            _, new_abs = deps._local_upload_abs(new_rel)
        try:
            os.makedirs(os.path.dirname(new_abs), exist_ok=True)
            os.rename(abs_path, new_abs)
            for src_sib, dst_sib in (
                (deps._local_upload_caption_path(rel), deps._local_upload_caption_path(new_rel)),
                (deps._local_upload_classification_path(rel), deps._local_upload_classification_path(new_rel)),
                (_generation_sidecar(rel), _generation_sidecar(new_rel)),
            ):
                if os.path.isfile(src_sib) and not os.path.exists(dst_sib):
                    os.rename(src_sib, dst_sib)
            moved += 1
        except OSError:
            continue
    tree, items = deps._local_upload_tree_and_items()
    return {"ok": True, "moved": moved, "readonly": blocked, "items": items, "tree": tree}


@router.post("/local-assets/caption")
async def caption_local_assets(payload: LocalAssetCaptionRequest):
    prompt = (payload.prompt or "描述图片").strip() or "描述图片"
    items = []
    ok_count = 0
    for name in (payload.names or [])[:100]:
        item = {"name": name, "ok": False, "caption": "", "caption_file": "", "error": ""}
        try:
            if deps.local_output_readonly_name(name):
                raise HTTPException(status_code=403, detail="「画布生成」里的素材是只读的生成物，不能反推提示词")
            filename, path = deps._local_upload_safe_path(name)
            if not os.path.isfile(path):
                raise HTTPException(status_code=404, detail="文件不存在")
            kind, _ = deps._local_upload_kind_ext(filename, "")
            if kind != "image":
                raise HTTPException(status_code=400, detail="仅支持图片素材反推提示词")
            caption, resolved_model = await deps.caption_image_with_provider(
                path,
                prompt,
                payload.provider,
                payload.model,
                payload.ms_model,
            )
            txt_path = deps._local_upload_caption_path(filename)
            with open(txt_path, "w", encoding="utf-8", newline="") as f:
                f.write(caption)
            item.update({
                "ok": True,
                "name": filename,
                "caption": caption,
                "caption_file": os.path.basename(txt_path),
                "model": resolved_model,
            })
            ok_count += 1
        except HTTPException as exc:
            item["error"] = str(exc.detail or "反推失败")
        except Exception as exc:
            item["error"] = str(exc) or "反推失败"
        items.append(item)
    return {"ok": True, "count": ok_count, "items": items}


@router.patch("/local-assets/caption")
async def save_local_asset_caption(payload: LocalAssetCaptionSaveRequest):
    if deps.local_output_readonly_name(payload.name):
        raise HTTPException(status_code=403, detail="「画布生成」里的素材是只读的生成物，不能保存提示词")
    filename, path = deps._local_upload_safe_path(payload.name)
    if not os.path.isfile(path):
        raise HTTPException(status_code=404, detail="文件不存在")
    kind, _ = deps._local_upload_kind_ext(filename, "")
    if kind != "image":
        raise HTTPException(status_code=400, detail="仅支持图片素材保存提示词")
    caption = str(payload.caption or "")[:100000]
    txt_path = deps._local_upload_caption_path(filename)
    with open(txt_path, "w", encoding="utf-8", newline="") as f:
        f.write(caption)
    return {"ok": True, "caption": caption, "caption_file": os.path.basename(txt_path)}


# ===== asset-library / prompt-libraries / shared-folders 族 =====

_ASSET_LIBRARY_MEDIA_TYPES = ("image", "video", "audio")
_ASSET_LIBRARY_MEDIA_LABELS = {"image": "图片", "video": "视频", "audio": "音频"}
_ASSET_LIBRARY_AUTO_CATEGORY = {"video": ("videos", "视频"), "audio": ("audios", "音频")}


def _asset_library_parent_id(cat) -> str:
    return str((cat or {}).get("parent_id") or "").strip()


def _asset_library_children(categories, category_id):
    return [cat for cat in categories if _asset_library_parent_id(cat) == category_id]


def _asset_library_descendants(categories, category_id):
    """返回该分类下的所有子孙分类 id（不含自己），用于递归删除/防环。"""
    descendants = set()
    frontier = {category_id}
    guard = 0
    while frontier and guard < 1000:
        guard += 1
        next_frontier = set()
        for cat in categories:
            cat_id = str(cat.get("id") or "")
            if cat_id and cat_id not in descendants and cat_id != category_id and _asset_library_parent_id(cat) in frontier:
                descendants.add(cat_id)
                next_frontier.add(cat_id)
        frontier = next_frontier
    return descendants


def _asset_library_subtree(categories, category_id):
    """该分类自己 + 所有子孙分类（父在前）。"""
    ids = {category_id} | _asset_library_descendants(categories, category_id)
    return [cat for cat in categories if str(cat.get("id") or "") in ids]


def _asset_library_child_dir(library, parent_cat, name, current_id=""):
    """子分类的磁盘目录：父 dir + 唯一子目录名，真正嵌套在 library/<父>/<子>/。"""
    parent_dir = str(parent_cat.get("dir") or "").strip("/").strip()
    base = deps.sanitize_asset_name(name or "子文件夹", "子文件夹").strip(" .") or "子文件夹"
    siblings = {
        str(cat.get("dir") or "").rstrip("/").rsplit("/", 1)[-1]
        for cat in (library.get("categories") or [])
        if _asset_library_parent_id(cat) == str(parent_cat.get("id") or "") and str(cat.get("id") or "") != current_id
    }
    candidate = base
    index = 2
    while candidate in siblings or os.path.exists(os.path.join(_library_dir(), parent_dir, candidate)):
        candidate = f"{base}_{index}"
        index += 1
    return f"{parent_dir}/{candidate}".strip("/") if parent_dir else candidate


def _asset_library_media_type(cat) -> str:
    """分类的媒体类型：image/video/audio；workflow 与未知都按 image 处理（兼容老分类）。"""
    cat_type = str((cat or {}).get("type") or "image").strip().lower()
    return cat_type if cat_type in _ASSET_LIBRARY_MEDIA_TYPES else "image"


def _ensure_asset_library_media_category(lib, library, media_kind):
    """按媒体类型找分类；视频/音频没有就自动建「视频」「音频」。
    只在真正需要时追加，不动 characters/scenes/workflows 的结构与 type。"""
    categories = library.setdefault("categories", [])
    category = next((cat for cat in categories if _asset_library_media_type(cat) == media_kind), None)
    if category:
        return category
    preset = _ASSET_LIBRARY_AUTO_CATEGORY.get(media_kind)
    if not preset:
        return None
    base_id, label = preset
    existing_ids = {str(cat.get("id") or "") for cat in categories}
    category_id = base_id if base_id not in existing_ids else f"cat_{uuid.uuid4().hex[:12]}"
    category = {"id": category_id, "name": label, "type": media_kind, "items": []}
    owner = _owner_id()
    if owner is not None:
        category["owner_id"] = owner
    categories.append(category)
    if (library.get("id") or "") == (lib.get("active_library_id") or ""):
        lib["categories"] = categories
    return category


def _resolve_asset_library_target_category(lib, library, category_id, media_kind):
    """返回 (category, error)。category_id 为空/auto 时按媒体类型自动选或建分类；
    指定分类时校验类型匹配：图片分类不能收视频/音频，反之亦然。"""
    wanted = str(category_id or "").strip()
    if not wanted or wanted.lower() in ("auto", "auto_media", "auto:media"):
        return _ensure_asset_library_media_category(lib, library, media_kind), ""
    category = deps.find_asset_category_in_library(lib, wanted, library.get("id") or "")
    if not category:
        return None, "分类不存在"
    category_type = _asset_library_media_type(category)
    if category_type != media_kind:
        want_label = _ASSET_LIBRARY_MEDIA_LABELS.get(media_kind, media_kind)
        cat_label = _ASSET_LIBRARY_MEDIA_LABELS.get(category_type, category_type)
        return None, (f"分类「{category.get('name') or category_type}」是{cat_label}分类，"
                      f"不能存{want_label}；请换到{want_label}分类（没有时留空 category_id 会自动创建）")
    return category, ""


# 助手 / 技能存素材时，没指定文件夹就按用途落到这些文件夹（没有就建），不再全塞进第一个图片分类（「角色」）
_USE_DEFAULT_FOLDER = {"product": "产品", "model": "模特", "scene": "场景", "source": "视频素材",
                       "depth": "深度视频", "style": "风格参考", "sound": "音效"}


def _folder_by_name(lib, library, name, media_kind):
    """在库里按名字找分类（媒体类型要对得上），找不到就建一个顶级分类。"""
    name = deps.sanitize_asset_name(name, "未分组")[:40]
    categories = library.setdefault("categories", [])
    for cat in categories:
        if str(cat.get("name") or "") == name and _asset_library_media_type(cat) == media_kind:
            return cat
    cat = {"id": f"cat_{uuid.uuid4().hex[:12]}", "name": name, "type": media_kind, "items": [], "parent_id": ""}
    owner = _owner_id()
    if owner is not None:
        cat["owner_id"] = owner
    categories.append(cat)
    if (library.get("id") or "") == (lib.get("active_library_id") or ""):
        lib["categories"] = categories
    return cat


def save_urls_to_asset_library(entries, *, library="", folder="", use="", derived_from=""):
    """把一批本地媒体 URL 存进资产库（画布助手的 save_asset 工具用）。

    entries: [{"url", "name"?, "label"?}]；library: 库名或 id（空 = 当前激活库）；
    folder: 文件夹名（空 = 按用途 / 媒体类型自动选）。返回 (lib, [(entry, item)], errors)。
    """
    owner = _owner_id()
    lib = deps.load_asset_library()
    wanted = str(library or "").strip()
    target = None
    if wanted:
        target = next((l for l in (lib.get("libraries") or [])
                       if (l.get("id") == wanted or l.get("name") == wanted)
                       and (owner is None or str(l.get("owner_id") or "") == str(owner))), None)
        if target is None:
            return lib, [], [{"url": "", "error": f"没有叫「{wanted}」的资产库"}]
    else:
        target = deps.owned_asset_library(lib, "", owner) if owner is not None else deps.find_asset_library(lib, "")
        if target is None:
            return lib, [], [{"url": "", "error": "当前账号还没有素材库，请刷新页面后重试"}]
    norm_use = asset_meta.normalize_use(use)
    added, errors = [], []
    for entry in (entries or [])[:50]:
        url = str((entry or {}).get("url") or "").strip()
        existing = None
        if owner is not None:
            _, _, visible_existing = asset_meta.find_item(deps.visible_asset_library(owner), url=url)
            if visible_existing:
                _, _, existing = asset_meta.find_item(lib, item_id=str(visible_existing.get("id") or ""))
        else:
            _, _, existing = asset_meta.find_item(lib, url=url)
        if existing:  # 已经是素材库里的条目：只补用途，不再复制一份
            if norm_use:
                asset_meta.set_manual_use(existing, norm_use)
            added.append((entry, existing))
            continue
        src = deps.output_file_from_url(url)
        if not src or not os.path.isfile(src):
            errors.append({"url": url, "error": "只支持本机 /assets 或 /output 里的图片 / 视频 / 音频"})
            continue
        media_kind = deps.asset_library_media_kind(src)
        if media_kind not in _ASSET_LIBRARY_MEDIA_TYPES:
            errors.append({"url": url, "error": "该文件类型不能存进素材库"})
            continue
        if folder:
            cat = _folder_by_name(lib, target, folder, media_kind)
        elif norm_use in _USE_DEFAULT_FOLDER:
            cat = _folder_by_name(lib, target, _USE_DEFAULT_FOLDER[norm_use], media_kind)
        elif media_kind == "image":
            cat = _folder_by_name(lib, target, "未分组", media_kind)
        else:
            cat = _ensure_asset_library_media_category(lib, target, media_kind)
        _, item = deps.make_asset_library_item(src, str(entry.get("name") or "") or os.path.basename(src),
                                               subdir=cat.get("dir") or "")
        gen = deps.generation_meta_for_url(url)
        if gen:
            item["generation"] = gen
        _apply_item_meta(lib, item, cat, norm_use, derived_from)
        cat.setdefault("items", []).append(item)
        added.append((entry, item))
    if added:
        deps.save_asset_library(lib)
    return lib, added, errors


def _apply_item_meta(lib, item, cat, use="", derived_from=""):
    """新条目落库前：记下来源素材，再定用途（明确给了就按手动，否则自动推断）。"""
    if derived_from:
        asset_meta.link_derived(lib, item, derived_from)
    if asset_meta.normalize_use(use):
        asset_meta.set_manual_use(item, use)
    else:
        asset_meta.apply_auto_use(item, (cat or {}).get("name") or "")


def _asset_library_src_or_error(url):
    if not _url_readable(url):
        raise HTTPException(status_code=404, detail="素材不存在")
    src = deps.output_file_from_url(url)
    if not src:
        raise HTTPException(status_code=400, detail="只支持保存本地 /assets 或 /output 媒体（图片/视频/音频）")
    media_kind = deps.asset_library_media_kind(src)
    if media_kind not in _ASSET_LIBRARY_MEDIA_TYPES:
        raise HTTPException(status_code=400, detail="该文件类型不能存进素材库（工作流请用工作流上传接口）")
    return src, media_kind

@router.post("/asset-library/workflows/upload")
async def upload_asset_library_workflows(
    files: List[UploadFile] = File(...),
    library_id: str = Form(""),
    category_id: str = Form(""),
):
    owner = _owner_id()
    lib = deps.load_asset_library()
    _, cat = deps.asset_library_workflow_category(lib, library_id, category_id, owner)
    added = []
    for file in files[:100]:
        raw = await file.read()
        filename = file.filename or "canvas-workflow.zip"
        lower = filename.lower()
        if not (lower.endswith(".json") or lower.endswith(".zip") or raw[:2] == b"PK"):
            continue
        item = deps.make_workflow_library_item_from_bytes(raw, filename, os.path.splitext(filename)[0])
        _set_owner(item)
        cat.setdefault("items", []).append(item)
        added.append(item)
    if not added:
        raise HTTPException(status_code=400, detail="没有可上传的工作流文件")
    deps.save_asset_library(lib)
    return {"library": _visible_lib(), "items": added}


@router.get("/asset-library")
async def get_asset_library():
    return {"library": _visible_lib()}


@router.get("/asset-library/items/{item_id}/workflow")
async def get_asset_library_item_workflow(item_id: str):
    """读回工作流条目的 JSON 内容（模板面板/个人模板用）。

    浏览器端原来直接 fetch item.url（/assets/library/...）：生产同源能取到，
    但 vite dev 只代理 /api，静态路径 404 → 模板读不出来。这里统一走 API，
    dev / 生产行为一致；文件只允许落在 ASSET_LIBRARY_DIR 下。
    """
    lib = _visible_lib()
    found = None
    for library in lib.get("libraries", []):
        for cat in library.get("categories", []):
            for item in cat.get("items", []):
                if str(item.get("id") or "") == item_id:
                    found = item
                    break
            if found:
                break
        if found:
            break
    if not found or str(found.get("kind") or "") != "workflow":
        raise HTTPException(status_code=404, detail="工作流条目不存在")
    path = deps.output_file_from_url(str(found.get("url") or ""))
    if not path:
        raise HTTPException(status_code=404, detail="工作流文件不存在")
    if path.lower().endswith(".zip"):
        raise HTTPException(status_code=415, detail="压缩包格式的模板暂不支持读取")
    if not os.path.isfile(path):
        raise HTTPException(status_code=404, detail="工作流文件不存在")
    try:
        with open(path, "r", encoding="utf-8") as f:
            workflow = json.load(f)
    except (OSError, ValueError) as exc:
        raise HTTPException(status_code=422, detail="工作流文件不是合法 JSON：%s" % exc)
    return {"ok": True, "workflow": workflow}


# ===== 智能体/技能产物（只读）：让资产库也能看到能力运行生成的文件 =====
# 产物落在 {DATA_DIR}/agent_outputs/<run_id>/，运行记录在 {DATA_DIR}/agent_runs/<run_id>.json。
# 这里只扫描、只返回：不写入资产库索引，既有接口的字段含义与行为都不变。

_AGENT_ARTIFACT_KIND_BY_EXT = {
    ".html": "html", ".htm": "html",
    ".xlsx": "xlsx", ".xlsm": "xlsx", ".xls": "xlsx",
    ".csv": "csv",
    ".md": "markdown", ".markdown": "markdown",
    ".txt": "text",
    ".pdf": "pdf",
    ".doc": "doc", ".docx": "doc",
    ".json": "json",
    ".zip": "zip",
}


def _agent_artifact_kind(name: str, declared: str = "") -> str:
    ext = os.path.splitext(str(name or ""))[1].lower()
    return _AGENT_ARTIFACT_KIND_BY_EXT.get(ext) or str(declared or "file")


def _agent_run_record(runs_dir: str, run_id: str) -> Dict[str, Any]:
    path = os.path.join(runs_dir, "%s.json" % run_id)
    if not os.path.isfile(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            record = json.load(f)
    except Exception:
        return {}
    return record if isinstance(record, dict) else {}


def _agent_artifact_item(run_id: str, name: str, path: str,
                         declared_kind: str, record: Dict[str, Any]) -> Dict[str, Any]:
    try:
        size = os.path.getsize(path)
        mtime_ms = int(os.path.getmtime(path) * 1000)
    except OSError:
        size, mtime_ms = 0, 0
    try:
        updated = float(record.get("updated_at") or record.get("created_at") or 0)
    except (TypeError, ValueError):
        updated = 0.0
    source = str(record.get("capability_name") or record.get("capability_id") or "").strip()
    return {
        "id": "artifact:%s:%s" % (run_id, name),
        "name": name,
        "url": agent_store.artifact_url(run_id, name),
        "kind": _agent_artifact_kind(name, declared_kind),
        "size": size,
        # 与资产库条目同口径：毫秒时间戳（asset_library 用 now_ms 写入）
        "created_at": int(updated * 1000) if updated else mtime_ms,
        "source": source or "智能体产物",
        "category": source,
        "run_id": run_id,
    }


@router.get("/asset-library/agent-artifacts")
async def list_agent_artifacts():
    data_dir = str(deps.DATA_DIR or "")
    runs_dir = os.path.join(data_dir, "agent_runs")
    outputs_dir = os.path.join(data_dir, "agent_outputs")
    items: List[Dict[str, Any]] = []
    if os.path.isdir(outputs_dir):
        for run_id in sorted(os.listdir(outputs_dir)):
            if run_id.startswith("."):
                continue
            run_dir = os.path.join(outputs_dir, run_id)
            if not os.path.isdir(run_dir):
                continue
            record = _agent_run_record(runs_dir, run_id)
            declared: Dict[str, str] = {}
            for artifact in record.get("artifacts") or []:
                if isinstance(artifact, dict) and artifact.get("name"):
                    declared[str(artifact["name"])] = str(artifact.get("kind") or "")
            for name in sorted(os.listdir(run_dir)):
                path = os.path.join(run_dir, name)
                # 产物接口按 safe_filename 定位文件，名字不规范的跳过，避免列出打不开的死链
                if name.startswith(".") or not os.path.isfile(path):
                    continue
                if agent_store.safe_filename(name) != name:
                    continue
                items.append(_agent_artifact_item(run_id, name, path, declared.get(name, ""), record))
    items.sort(key=lambda it: int(it.get("created_at") or 0), reverse=True)
    return {"items": items, "count": len(items)}


def _prompt_lib_view():
    return deps.visible_prompt_libraries(_owner_id())


@router.get("/prompt-libraries")
async def get_prompt_libraries():
    return {"library": _prompt_lib_view()}


@router.post("/prompt-libraries")
async def create_prompt_library(payload: PromptLibraryRequest):
    data = deps.load_prompt_libraries()
    owner = _owner_id()
    library = {
        "id": f"lib_{uuid.uuid4().hex[:12]}",
        "name": deps.sanitize_asset_name(payload.name, "提示词库"),
        "type": "prompt",
        "categories": [],
        "items": [],
    }
    if owner is not None:
        library["owner_id"] = owner
    data.setdefault("libraries", []).append(library)
    deps.set_active_prompt_library(data, library["id"], owner)
    data = deps.save_prompt_libraries(data)
    new_lib = next((lib for lib in data.get("libraries", []) if lib.get("id") == library["id"]), library)
    return {"library": _prompt_lib_view(), "prompt_library": new_lib}


@router.patch("/prompt-libraries/{library_id}")
async def rename_prompt_library(library_id: str, payload: PromptLibraryRequest):
    data = deps.load_prompt_libraries()
    library = _prompt_library_or_404(data, library_id, need_write=True)
    library["name"] = deps.sanitize_asset_name(payload.name, library.get("name") or "提示词库")
    data = deps.save_prompt_libraries(data)
    return {"library": _prompt_lib_view(), "prompt_library": library}


@router.delete("/prompt-libraries/{library_id}")
async def delete_prompt_library(library_id: str):
    if library_id == "system" and _owner_id() is None:
        raise HTTPException(status_code=400, detail="系统提示词库不能删除，可以删除其中的提示词")
    data = deps.load_prompt_libraries()
    _prompt_library_or_404(data, library_id, need_write=True)
    libraries = data.get("libraries", []) or []
    kept = [lib for lib in libraries if lib.get("id") != library_id]
    data["libraries"] = kept
    if data.get("active_library_id") == library_id:
        data["active_library_id"] = "system"
    data = deps.save_prompt_libraries(data)
    return {"library": _prompt_lib_view()}


@router.post("/prompt-libraries/items")
async def add_prompt_library_item(payload: PromptLibraryItemRequest):
    data = deps.load_prompt_libraries()
    library = _prompt_library_or_404(data, payload.library_id, need_write=True)
    if not str(payload.positive or "").strip():
        raise HTTPException(status_code=400, detail="提示词内容不能为空")
    item = deps.normalize_prompt_library_item({
        "id": f"tpl_{uuid.uuid4().hex[:12]}",
        "name": payload.name,
        "category": payload.category,
        "positive": payload.positive,
        "negative": payload.negative,
        "scene": payload.scene,
        "created_at": deps.now_ms(),
        "updated_at": deps.now_ms(),
    })
    library.setdefault("items", []).insert(0, item)
    deps.set_active_prompt_library(data, library.get("id") or "", _owner_id())
    data = deps.save_prompt_libraries(data)
    return {"library": _prompt_lib_view(), "item": item}


@router.patch("/prompt-libraries/items/{item_id}")
async def update_prompt_library_item(item_id: str, payload: PromptLibraryItemRequest):
    owner = _owner_id()
    data = deps.load_prompt_libraries()
    for library in data.get("libraries", []) or []:
        if not deps.prompt_library_writable(library, owner):
            continue
        if payload.library_id and library.get("id") != payload.library_id:
            continue
        for index, item in enumerate(library.get("items", []) or []):
            if item.get("id") == item_id:
                next_item = deps.normalize_prompt_library_item({
                    **item,
                    "name": payload.name or item.get("name"),
                    "category": payload.category or item.get("category"),
                    "positive": payload.positive or item.get("positive"),
                    "negative": payload.negative,
                    "scene": payload.scene,
                    "updated_at": deps.now_ms(),
                })
                library["items"][index] = next_item
                data = deps.save_prompt_libraries(data)
                return {"library": _prompt_lib_view(), "item": next_item}
    raise HTTPException(status_code=404, detail="提示词不存在")


@router.delete("/prompt-libraries/items/{item_id}")
async def delete_prompt_library_item(item_id: str):
    owner = _owner_id()
    data = deps.load_prompt_libraries()
    removed = None
    for library in data.get("libraries", []) or []:
        if not deps.prompt_library_writable(library, owner):
            continue
        keep = []
        for item in library.get("items", []) or []:
            if item.get("id") == item_id:
                removed = item
            else:
                keep.append(item)
        library["items"] = keep
    if not removed:
        raise HTTPException(status_code=404, detail="提示词不存在")
    data = deps.save_prompt_libraries(data)
    return {"library": _prompt_lib_view(), "removed": 1}


@router.post("/prompt-libraries/items/delete")
async def batch_delete_prompt_library_items(payload: PromptLibraryBatchDeleteRequest):
    ids = {str(item) for item in (payload.ids or []) if str(item)}
    if not ids:
        raise HTTPException(status_code=400, detail="没有选择提示词")
    owner = _owner_id()
    data = deps.load_prompt_libraries()
    removed = 0
    for library in data.get("libraries", []) or []:
        if not deps.prompt_library_writable(library, owner):
            continue
        keep = []
        for item in library.get("items", []) or []:
            if item.get("id") in ids:
                removed += 1
            else:
                keep.append(item)
        library["items"] = keep
    data = deps.save_prompt_libraries(data)
    return {"library": _prompt_lib_view(), "removed": removed}


@router.post("/prompt-libraries/categories")
async def add_prompt_library_category(payload: PromptLibraryCategoryRequest):
    data = deps.load_prompt_libraries()
    library = deps.find_prompt_library(data, payload.library_id) or deps.find_prompt_library(data, "system")
    if not library:
        raise HTTPException(status_code=404, detail="提示词库不存在")
    if not deps.prompt_library_writable(library, _owner_id()):
        raise HTTPException(status_code=404, detail="提示词库不存在")
    name = deps.sanitize_asset_name(payload.name, "新分组")
    existing = {str(c.get("id")) for c in (library.get("categories") or []) if isinstance(c, dict)} | deps.PROMPT_BUILTIN_CATEGORY_IDS
    cat_id = f"pcat_{uuid.uuid4().hex[:10]}"
    while cat_id in existing:
        cat_id = f"pcat_{uuid.uuid4().hex[:10]}"
    category = {"id": cat_id, "name": name}
    library.setdefault("categories", []).append(category)
    data = deps.save_prompt_libraries(data)
    return {"library": _prompt_lib_view(), "category": category}


@router.patch("/prompt-libraries/categories/{category_id}")
async def rename_prompt_library_category(category_id: str, payload: PromptLibraryCategoryRequest):
    # 系统库（内置）分组也允许重命名：分组的 id 不变，只改显示名，
    # 这样画布与素材库管理共用同一份分组数据，重命名两端实时同步。
    name = deps.sanitize_asset_name(payload.name, "")
    if not name:
        raise HTTPException(status_code=400, detail="分组名称不能为空")
    owner = _owner_id()
    data = deps.load_prompt_libraries()
    updated = False
    for library in data.get("libraries", []) or []:
        if not deps.prompt_library_writable(library, owner):
            continue
        for cat in library.get("categories") or []:
            if isinstance(cat, dict) and cat.get("id") == category_id:
                cat["name"] = name
                updated = True
    if not updated:
        raise HTTPException(status_code=404, detail="分组不存在")
    data = deps.save_prompt_libraries(data)
    return {"library": _prompt_lib_view()}


@router.delete("/prompt-libraries/categories/{category_id}")
async def delete_prompt_library_category(category_id: str):
    # 系统库（内置）分组也允许删除，与素材库管理/画布保持一致。
    owner = _owner_id()
    data = deps.load_prompt_libraries()
    found = False
    for library in data.get("libraries", []) or []:
        if not deps.prompt_library_writable(library, owner):
            continue
        cats = library.get("categories") or []
        kept = [c for c in cats if not (isinstance(c, dict) and c.get("id") == category_id)]
        if len(kept) != len(cats):
            found = True
            library["categories"] = kept
            # 被删分组下的条目改挂到剩余的第一个分组；若已无分组则归到“未分类”。
            fallback = next((str(c.get("id")) for c in kept if isinstance(c, dict) and c.get("id")), "")
            for item in library.get("items", []) or []:
                if isinstance(item, dict) and item.get("category") == category_id:
                    item["category"] = fallback
    if not found:
        raise HTTPException(status_code=404, detail="分组不存在")
    data = deps.save_prompt_libraries(data)
    return {"library": _prompt_lib_view()}


@router.post("/asset-library/libraries")
async def create_asset_library(payload: AssetLibraryRequest):
    owner = _owner_id()
    lib = deps.load_asset_library()
    library = {"id": f"lib_{uuid.uuid4().hex[:12]}", "name": deps.sanitize_asset_name(payload.name, "资产库"), "type": "asset", "categories": []}
    image_cat = {"id": f"cat_{uuid.uuid4().hex[:12]}", "name": "默认分组", "type": "image", "items": []}
    wf_cat = {"id": f"wf_{uuid.uuid4().hex[:12]}", "name": "工作流", "type": "workflow", "items": []}
    if owner is not None:
        library["owner_id"] = owner
        image_cat["owner_id"] = owner
        wf_cat["owner_id"] = owner
    library["categories"].append(image_cat)
    library["categories"].append(wf_cat)
    lib.setdefault("libraries", []).append(library)
    deps.set_active_asset_library(lib, library["id"], owner)
    deps.save_asset_library(lib)
    return {"library": _visible_lib(), "asset_library": library}


@router.patch("/asset-library/libraries/{library_id}")
async def rename_asset_library(library_id: str, payload: AssetLibraryRenameRequest):
    lib = deps.load_asset_library()
    library = _require_library(lib, library_id)
    library["name"] = deps.sanitize_asset_name(payload.name, library.get("name") or "资产库")
    deps.save_asset_library(lib)
    return {"library": _visible_lib(), "asset_library": library}


@router.delete("/asset-library/libraries/{library_id}")
async def delete_asset_library(library_id: str):
    owner = _owner_id()
    lib = deps.load_asset_library()
    library = _require_library(lib, library_id)
    libraries = lib.get("libraries") or []
    if owner is not None:
        owned = [item for item in libraries if str(item.get("owner_id") or "") == str(owner)]
        if len(owned) <= 1:
            raise HTTPException(status_code=400, detail="至少保留一个资产库")
    elif len(libraries) <= 1:
        raise HTTPException(status_code=400, detail="至少保留一个资产库")
    lib["libraries"] = [item for item in libraries if item.get("id") != library.get("id")]
    if lib.get("active_library_id") == library.get("id"):
        lib["active_library_id"] = (lib["libraries"] or [{}])[0].get("id")
    if owner is not None:
        remaining = [item for item in lib["libraries"] if str(item.get("owner_id") or "") == str(owner)]
        if remaining:
            deps.set_active_asset_library(lib, remaining[0].get("id"), owner)
    deps.save_asset_library(lib)
    return {"library": _visible_lib()}


@router.post("/asset-library/categories")
async def create_asset_library_category(payload: AssetLibraryCategoryRequest):
    owner = _owner_id()
    lib = deps.load_asset_library()
    library = _require_library(lib, payload.library_id)
    categories = library.setdefault("categories", [])
    parent_id = str(payload.parent_id or "").strip()
    parent = None
    raw_type = str(payload.type or "").strip().lower()
    if parent_id:
        parent = next((cat for cat in categories if str(cat.get("id") or "") == parent_id), None)
        if not parent:
            raise HTTPException(status_code=404, detail="父分类不存在")
        parent_raw_type = str(parent.get("type") or "image").strip().lower()
        cat_type = parent_raw_type if parent_raw_type in ("workflow", "video", "audio") else "image"
        if raw_type and raw_type != cat_type:
            raise HTTPException(status_code=400,
                                detail=f"子分类类型必须与父分类一致（父分类是 {cat_type}）")
    else:
        cat_type = raw_type if raw_type in ("workflow", "video", "audio") else "image"
    category = {"id": f"cat_{uuid.uuid4().hex[:12]}",
                "name": deps.sanitize_asset_name(payload.name, "新文件夹"),
                "type": cat_type, "parent_id": parent_id, "items": []}
    if owner is not None:
        category["owner_id"] = owner
    if cat_type == "image":
        # 图片分组在 library/ 下建真实文件夹；子分类建在父分类目录里面（真正嵌套）
        if parent is not None:
            if not str(parent.get("dir") or "").strip():
                parent["dir"] = deps.unique_asset_category_dir(library, parent.get("name") or "分组")
            category["dir"] = _asset_library_child_dir(library, parent, payload.name)
        else:
            category["dir"] = deps.unique_asset_category_dir(library, payload.name)
        try:
            os.makedirs(os.path.join(_library_dir(), category["dir"]), exist_ok=True)
        except Exception as exc:
            print(f"创建分组文件夹失败: {exc}")
    categories.append(category)
    deps.set_active_asset_library(lib, library.get("id"), owner)
    deps.save_asset_library(lib)
    return {"library": _visible_lib(), "category": category}


@router.patch("/asset-library/categories/{category_id}")
async def rename_asset_library_category(category_id: str, payload: AssetLibraryRenameRequest):
    lib = deps.load_asset_library()
    library, cat = _require_category(lib, category_id, payload.library_id)
    if payload.name:
        cat["name"] = deps.sanitize_asset_name(payload.name, cat.get("name") or "新文件夹")
    wanted_type = str(payload.type or "").strip().lower()
    if wanted_type:
        raw_current_type = str(cat.get("type") or "").strip().lower()
        current_type = _asset_library_media_type(cat)
        if wanted_type not in _ASSET_LIBRARY_MEDIA_TYPES:
            raise HTTPException(status_code=400, detail="分类类型只能是 image/video/audio")
        if wanted_type == "workflow" or raw_current_type == "workflow":
            raise HTTPException(status_code=400, detail="工作流分类不能改类型")
        if wanted_type != current_type:
            if cat.get("items"):
                raise HTTPException(status_code=400, detail="分类下还有素材，不能改类型；请先清空该分类")
            cat["type"] = wanted_type
    if payload.parent_id is not None:
        categories = library.setdefault("categories", [])
        target_parent_id = str(payload.parent_id or "").strip()
        current_parent_id = _asset_library_parent_id(cat)
        if target_parent_id != current_parent_id:
            if target_parent_id == category_id:
                raise HTTPException(status_code=400, detail="不能把分类挂到自己下面")
            if target_parent_id in _asset_library_descendants(categories, category_id):
                raise HTTPException(status_code=400, detail="不能把分类移动到它自己的子分类下")
            parent = None
            if target_parent_id:
                parent = next((c for c in categories if str(c.get("id") or "") == target_parent_id), None)
                if not parent:
                    raise HTTPException(status_code=404, detail="父分类不存在")
                if _asset_library_media_type(parent) != _asset_library_media_type(cat):
                    raise HTTPException(status_code=400, detail="父子分类类型不一致，不能移动")
            if _asset_library_children(categories, category_id):
                raise HTTPException(status_code=400, detail="分类下还有子分类，暂不支持移动；请先删除或移走子分类")
            if cat.get("items"):
                raise HTTPException(status_code=400, detail="分类下还有素材，暂不支持移动；请先移走素材")
            old_dir = str(cat.get("dir") or "").strip("/").strip()
            if _asset_library_media_type(cat) == "image":
                if parent is None:
                    new_dir = deps.unique_asset_category_dir(library, cat.get("name") or "分组")
                else:
                    if not str(parent.get("dir") or "").strip():
                        parent["dir"] = deps.unique_asset_category_dir(library, parent.get("name") or "分组")
                    new_dir = _asset_library_child_dir(library, parent, cat.get("name") or "分组", current_id=category_id)
                if old_dir and new_dir and old_dir != new_dir:
                    old_abs = os.path.join(_library_dir(), old_dir)
                    new_abs = os.path.join(_library_dir(), new_dir)
                    try:
                        os.makedirs(os.path.dirname(new_abs), exist_ok=True)
                        if os.path.isdir(old_abs):
                            os.rename(old_abs, new_abs)
                    except Exception as exc:
                        raise HTTPException(status_code=500, detail=f"移动分组文件夹失败：{exc}")
                cat["dir"] = new_dir or old_dir
            cat["parent_id"] = target_parent_id
    deps.save_asset_library(lib)
    return {"library": _visible_lib(), "category": cat}


@router.delete("/asset-library/categories/{category_id}")
async def delete_asset_library_category(category_id: str, library_id: str = "", force: Optional[bool] = None):
    lib = deps.load_asset_library()
    library, cat = _require_category(lib, category_id, library_id)
    if cat.get("type") == "workflow" and category_id == "workflows" and (library.get("id") or "") == "default":
        raise HTTPException(status_code=400, detail="默认工作流分类不能删除")
    categories = library.setdefault("categories", [])
    subtree = _asset_library_subtree(categories, category_id)
    subtree_items = [item for node in subtree for item in (node.get("items") or []) if isinstance(item, dict)]
    child_count = len(subtree) - 1
    # 显式 force=false：分类（或其子分类）里还有素材/子分类时拒绝，给出计数
    if force is False and (subtree_items or child_count):
        parts = []
        if subtree_items:
            parts.append(f"{len(subtree_items)} 个素材")
        if child_count:
            parts.append(f"{child_count} 个子分类")
        raise HTTPException(status_code=400,
                            detail="分类下还有 " + "、".join(parts) + "，请先移走或删除，或传 force=true 强制删除（会连同子分类一起删）")
    # 递归删除：先清素材文件，再从深到浅删磁盘目录，最后从分类树里移除整棵子树
    for node in subtree:
        for item in (node.get("items") or []):
            deps.remove_asset_library_file(item)
    for node in sorted(subtree, key=lambda c: len(str(c.get("dir") or "")), reverse=True):
        node_dir = str(node.get("dir") or "").strip("/").strip()
        if not node_dir:
            continue
        try:
            target = os.path.join(_library_dir(), node_dir)
            if os.path.isdir(target) and os.path.abspath(target).startswith(os.path.abspath(_library_dir()) + os.sep):
                shutil.rmtree(target, ignore_errors=True)
        except Exception as exc:
            print(f"删除分组文件夹失败: {exc}")
    removed_ids = {str(node.get("id") or "") for node in subtree}
    library["categories"] = [c for c in categories if str(c.get("id") or "") not in removed_ids]
    deps.save_asset_library(lib)
    return {"library": _lib_view(lib), "deleted_categories": len(subtree), "deleted_items": len(subtree_items)}


@router.post("/asset-library/items")
async def add_asset_library_item(payload: AssetLibraryAddRequest):
    lib = deps.load_asset_library()
    library = _require_library(lib, payload.library_id)
    src, media_kind = _asset_library_src_or_error(payload.url)
    cat, error = _resolve_asset_library_target_category(lib, library, payload.category_id, media_kind)
    if error:
        raise HTTPException(status_code=404 if error == "分类不存在" else 400, detail=error)
    _, item = deps.make_asset_library_item(src, payload.name or os.path.basename(src), subdir=cat.get("dir") or "")
    gen = await asyncio.to_thread(deps.generation_meta_for_url, payload.url)
    if gen:
        item["generation"] = gen
    _apply_item_meta(lib, item, cat, payload.use, payload.derived_from)
    cat.setdefault("items", []).append(item)
    # 先落库并返回（save 内部会广播 ws）
    deps.save_asset_library(lib)
    return {"library": _lib_view(lib), "item": item, "category": cat}


@router.post("/asset-library/items/batch")
async def batch_add_asset_library_items(payload: AssetLibraryBatchAddRequest):
    added = []
    errors = []
    lib = deps.load_asset_library()
    library = _require_library(lib, payload.library_id)
    # 目标分类允许为空/auto：按每个条目的媒体类型自动落到图片/视频/音频分类，混合批量也能一次存
    target = str(payload.category_id or "").strip()
    for entry in (payload.items or [])[:200]:
        entry.library_id = payload.library_id
        src = deps.output_file_from_url(entry.url)
        if not src:
            errors.append({"url": entry.url, "error": "只支持保存本地 /assets 或 /output 媒体"})
            continue
        media_kind = deps.asset_library_media_kind(src)
        if media_kind not in _ASSET_LIBRARY_MEDIA_TYPES:
            errors.append({"url": entry.url, "error": "该文件类型不能存进素材库"})
            continue
        cat, error = _resolve_asset_library_target_category(lib, library, target, media_kind)
        if error:
            errors.append({"url": entry.url, "error": error})
            continue
        entry.category_id = cat.get("id") or ""
        _, item = deps.make_asset_library_item(src, entry.name or os.path.basename(src), subdir=cat.get("dir") or "")
        gen = await asyncio.to_thread(deps.generation_meta_for_url, entry.url)
        if gen:
            item["generation"] = gen
        _apply_item_meta(lib, item, cat, entry.use, entry.derived_from)
        cat.setdefault("items", []).append(item)
        added.append((item, src, entry))
    deps.save_asset_library(lib)
    return {"library": _lib_view(lib), "items": [item for item, _src, _entry in added], "errors": errors}


@router.get("/shared-folders")
async def list_shared_folders():
    data = deps.shared_folders_load()
    folders = []
    for entry in data.get("folders", []):
        abs_path = deps.shared_folder_abs(entry)
        folders.append({
            "id": entry.get("id"),
            "name": entry.get("name") or os.path.basename(abs_path) or abs_path,
            "rel": entry.get("rel") or "",
            "path": abs_path,
            "exists": os.path.isdir(abs_path),
            "created_at": entry.get("created_at"),
        })
    return {"folders": folders}


@router.post("/shared-folders")
async def register_shared_folder(payload: SharedFolderRegister):
    abs_path, rel = deps.shared_resolve_register(payload.path)
    name = deps.sanitize_asset_name(payload.name or os.path.basename(abs_path), "共享文件夹")
    with deps.SHARED_FOLDERS_LOCK:
        data = deps.shared_folders_load()
        for entry in data.get("folders", []):
            if os.path.normpath(deps.shared_folder_abs(entry)) == os.path.normpath(abs_path):
                entry["name"] = name
                deps.shared_folders_save(data)
                return {"folder": {**entry, "path": abs_path, "exists": True}}
        entry = {
            "id": f"shared_{uuid.uuid4().hex[:12]}",
            "name": name,
            "rel": rel,
            "created_at": deps.now_ms(),
        }
        data.setdefault("folders", []).append(entry)
        deps.shared_folders_save(data)
    return {"folder": {**entry, "path": abs_path, "exists": True}}


@router.delete("/shared-folders/{folder_id}")
async def unregister_shared_folder(folder_id: str):
    with deps.SHARED_FOLDERS_LOCK:
        data = deps.shared_folders_load()
        before = len(data.get("folders", []))
        data["folders"] = [f for f in data.get("folders", []) if f.get("id") != folder_id]
        if len(data["folders"]) == before:
            raise HTTPException(status_code=404, detail="共享文件夹不存在")
        deps.shared_folders_save(data)
    return {"ok": True}


@router.get("/shared-folders/{folder_id}/tree")
async def get_shared_folder_tree(folder_id: str):
    entry = deps.shared_folder_by_id(folder_id)
    if not entry:
        raise HTTPException(status_code=404, detail="共享文件夹不存在")
    abs_path = deps.shared_folder_abs(entry)
    if not os.path.isdir(abs_path):
        raise HTTPException(status_code=404, detail="文件夹已不存在")
    tree = deps.scan_shared_tree(folder_id, abs_path, "", entry.get("name") or os.path.basename(abs_path))
    return {"folder": {"id": folder_id, "name": entry.get("name"), "path": abs_path}, "tree": tree}


@router.get("/shared-folders/{folder_id}/file")
async def get_shared_folder_file(folder_id: str, path: str = ""):
    entry = deps.shared_folder_by_id(folder_id)
    if not entry:
        raise HTTPException(status_code=404, detail="共享文件夹不存在")
    folder_abs = deps.shared_folder_abs(entry)
    abs_path = deps.shared_child_abs(folder_abs, path)
    if not os.path.isfile(abs_path):
        raise HTTPException(status_code=404, detail="文件不存在")
    ext = os.path.splitext(abs_path)[1].lower()
    if ext not in deps.SHARED_MEDIA_EXTS:
        raise HTTPException(status_code=400, detail="不支持的文件类型")
    return FileResponse(abs_path, media_type=deps.content_type_for_path(abs_path))


@router.post("/shared-folders/import")
async def import_shared_folder_files(payload: SharedFolderImport):
    entry = deps.shared_folder_by_id(payload.folder_id)
    if not entry:
        raise HTTPException(status_code=404, detail="共享文件夹不存在")
    folder_abs = deps.shared_folder_abs(entry)
    lib = deps.load_asset_library()
    _library, cat = _require_category(lib, payload.category_id, payload.library_id)
    if cat.get("type") != "image":
        raise HTTPException(status_code=400, detail="该分类暂不支持添加媒体")
    added = []
    for rel in (payload.paths or [])[:200]:
        abs_path = deps.shared_child_abs(folder_abs, rel)
        if not os.path.isfile(abs_path):
            continue
        ext = os.path.splitext(abs_path)[1].lower()
        if ext not in deps.SHARED_MEDIA_EXTS:
            continue
        _, item = deps.make_asset_library_item(abs_path, os.path.basename(abs_path), subdir=cat.get("dir") or "")
        cat.setdefault("items", []).append(item)
        added.append(item)
    deps.save_asset_library(lib)
    return {"library": _lib_view(lib), "items": added}


@router.patch("/asset-library/items/{item_id}")
async def rename_asset_library_item(item_id: str, payload: AssetLibraryItemPatchRequest):
    """改名 / 改用途 / 记来源素材（只改传了的字段）。"""
    lib = deps.load_asset_library()
    _, cat, item = _require_item(lib, item_id)
    if payload.name is not None:
        item["name"] = deps.sanitize_asset_name(payload.name, item.get("name") or "asset")
    if payload.use is not None:
        if str(payload.use).strip() and not asset_meta.normalize_use(payload.use):
            raise HTTPException(status_code=400, detail="用途只能是：" + "、".join(asset_meta.ASSET_USES.values()))
        if not asset_meta.set_manual_use(item, payload.use):
            asset_meta.apply_auto_use(item, (cat or {}).get("name") or "")
    if payload.derived_from is not None:
        if not str(payload.derived_from).strip():
            item.pop("derived_from", None)
        elif not asset_meta.link_derived(lib, item, payload.derived_from):
            raise HTTPException(status_code=404, detail="来源素材不存在")
    deps.save_asset_library(lib)
    return {"library": _lib_view(lib), "item": item}


# ===== 产品档案 =====

@router.get("/asset-library/products")
async def list_asset_products():
    lib = deps.load_asset_library()
    return {"products": [asset_meta.product_view(lib, p)
                         for p in asset_meta.visible_products(lib, _owner_id()) if isinstance(p, dict)],
            "uses": asset_meta.ASSET_USES}


@router.post("/asset-library/products")
async def create_asset_product(payload: AssetProductRequest):
    """新建产品档案；同名产品已存在时按更新处理（append=true 追加角度）。"""
    lib = deps.load_asset_library()
    try:
        product = asset_meta.upsert_product(lib, name=payload.name, selling_points=payload.selling_points,
                                            angles=payload.angles, append=payload.append, owner_id=_owner_id())
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    deps.save_asset_library(lib)
    return {"product": asset_meta.product_view(lib, product)}


@router.patch("/asset-library/products/{product_id}")
async def update_asset_product(product_id: str, payload: AssetProductRequest):
    lib = deps.load_asset_library()
    if not asset_meta.find_product(lib, product_id=product_id, owner_id=_owner_id()):
        raise HTTPException(status_code=404, detail="产品档案不存在")
    product = asset_meta.upsert_product(lib, product_id=product_id, name=payload.name,
                                        selling_points=payload.selling_points, angles=payload.angles,
                                        append=payload.append, owner_id=_owner_id())
    deps.save_asset_library(lib)
    return {"product": asset_meta.product_view(lib, product)}


@router.delete("/asset-library/products/{product_id}")
async def delete_asset_product(product_id: str):
    lib = deps.load_asset_library()
    if not asset_meta.find_product(lib, product_id=product_id, owner_id=_owner_id()):
        raise HTTPException(status_code=404, detail="产品档案不存在")
    if not asset_meta.delete_product(lib, product_id):
        raise HTTPException(status_code=404, detail="产品档案不存在")
    deps.save_asset_library(lib)
    return {"ok": True}


@router.post("/asset-library/items/{item_id}/register-avatar")
async def register_asset_library_avatar(item_id: str, payload: AssetAvatarRegisterRequest):
    lib = deps.load_asset_library()
    _library, _cat, target_item = _require_item(lib, item_id, payload.library_id)
    provider = deps.get_api_provider(payload.provider_id)
    platform = deps.avatar_platform_for_provider(provider)
    if platform not in deps.AVATAR_SUPPORTED_PLATFORMS:
        name = (provider or {}).get("name") or (provider or {}).get("id") or "该平台"
        raise HTTPException(status_code=400, detail=f"「{name}」暂不支持数字人/真人认证（目前仅生成服务可用，其它平台待接入官方资产 API）。")
    kind = str(target_item.get("kind") or "image").lower()
    if kind not in ("image", "video", "audio"):
        kind = "image"
    if platform == "apimart":
        project_name = str(payload.project_name or "default").strip() or "default"
        async with httpx.AsyncClient(http2=False, verify=deps._SSL_CONTEXT, timeout=deps.VIDEO_POLL_TIMEOUT, **_media_client_proxy()) as client:
            public_url = await deps.upload_media_for_apimart(client, provider, target_item.get("url") or "", kind)
        if not deps.valid_apimart_video_image_input(public_url):
            reason = public_url[4:] if isinstance(public_url, str) and public_url.startswith("ERR:") else "无法获取公网可访问地址"
            raise HTTPException(status_code=400, detail=f"素材无法提交到生成服务：{reason}\n请配置 PUBLIC_BASE_URL，或确认本地文件存在。")
        task_id = await deps.submit_apimart_avatar_asset(
            provider, public_url, target_item.get("name") or "asset", kind,
            project_name=project_name, group_name=payload.group_name,
        )
    elif platform == "volcengine":
        # 火山以 API 设置里配置的 ProjectName 为准（必须与视频生成 key 的项目一致）
        project_name = str(provider.get("volcengine_project_name") or deps.VOLCENGINE_DEFAULT_PROJECT_NAME).strip() or deps.VOLCENGINE_DEFAULT_PROJECT_NAME
        public_url = deps.volcengine_public_asset_url(target_item.get("url") or "")
        if public_url.startswith("ERR:"):
            raise HTTPException(status_code=400, detail=public_url[4:])
        task_id = await deps.submit_volcengine_avatar_asset(
            public_url, target_item.get("name") or "asset", kind,
            project_name=project_name, group_name=payload.group_name or "",
        )
    else:
        raise HTTPException(status_code=400, detail="该平台的认证后端尚未接入。")
    regs = target_item.get("registrations")
    if not isinstance(regs, dict):
        regs = {}
    regs[platform] = {
        "provider_id": provider["id"],
        "project_name": project_name,
        "task_id": task_id,
        "status": "Processing",
        "detail": "已提交，审核中",
        "asset_uri": "",
        "asset_id": "",
        "registered_at": deps.now_ms(),
    }
    target_item["registrations"] = regs
    deps.save_asset_library(lib)
    return {"library": _lib_view(lib), "item": target_item}


@router.post("/asset-library/items/{item_id}/avatar-status")
async def check_asset_library_avatar(item_id: str, payload: AssetAvatarRegisterRequest):
    lib = deps.load_asset_library()
    _library, _cat, target_item = _require_item(lib, item_id, payload.library_id)
    regs = target_item.get("registrations") if isinstance(target_item.get("registrations"), dict) else {}
    provider = deps.get_api_provider(payload.provider_id or "")
    platform = deps.avatar_platform_for_provider(provider)
    if platform not in deps.AVATAR_SUPPORTED_PLATFORMS:
        raise HTTPException(status_code=400, detail="该平台暂不支持数字人/真人认证审核。")
    reg = regs.get(platform) if isinstance(regs.get(platform), dict) else {}
    task_id = str(reg.get("task_id") or "").strip()
    if not task_id:
        raise HTTPException(status_code=400, detail="该素材还没有提交到这个平台的认证审核。")
    if platform == "apimart":
        result = await deps.check_apimart_avatar_task(provider, task_id)
    elif platform == "volcengine":
        result = await deps.check_volcengine_avatar_task(
            task_id, str(reg.get("project_name") or deps.VOLCENGINE_DEFAULT_PROJECT_NAME).strip() or deps.VOLCENGINE_DEFAULT_PROJECT_NAME,
        )
    else:
        raise HTTPException(status_code=400, detail="该平台的认证后端尚未接入。")
    reg["status"] = result["status"]
    reg["detail"] = result.get("detail") or ""
    if result["status"] == "Active" and result.get("asset_uri"):
        reg["asset_uri"] = result["asset_uri"]
        reg["asset_id"] = result["asset_uri"].replace("asset://", "")
    regs[platform] = reg
    target_item["registrations"] = regs
    deps.save_asset_library(lib)
    return {"library": _lib_view(lib), "item": target_item}


@router.delete("/asset-library/items/{item_id}")
async def delete_asset_library_item(item_id: str):
    owner = _owner_id()
    lib = deps.load_asset_library()
    removed = None
    for library in lib.get("libraries", []):
        if owner is not None and str(library.get("owner_id") or "") != str(owner):
            continue
        for cat in library.get("categories", []):
            keep = []
            for item in cat.get("items", []):
                if item.get("id") == item_id:
                    removed = item
                else:
                    keep.append(item)
            cat["items"] = keep
    if not removed:
        raise HTTPException(status_code=404, detail="资产不存在")
    deps.remove_asset_library_file(removed)  # 同时删除本地文件，避免磁盘上堆积
    deps.save_asset_library(lib)
    return {"library": _lib_view(lib)}


@router.post("/asset-library/items/delete")
async def batch_delete_asset_library_items(payload: AssetLibraryBatchDeleteRequest):
    ids = {str(item) for item in (payload.ids or []) if str(item)}
    if not ids:
        raise HTTPException(status_code=400, detail="没有选择资产")
    owner = _owner_id()
    lib = deps.load_asset_library()
    removed = 0
    removed_items = []
    for library in lib.get("libraries", []):
        if owner is not None and str(library.get("owner_id") or "") != str(owner):
            continue
        if payload.library_id and library.get("id") != payload.library_id:
            continue
        for cat in library.get("categories", []):
            keep = []
            for item in cat.get("items", []):
                if item.get("id") in ids:
                    removed += 1
                    removed_items.append(item)
                else:
                    keep.append(item)
            cat["items"] = keep
    for item in removed_items:  # 批量删除同时清理本地文件
        deps.remove_asset_library_file(item)
    deps.save_asset_library(lib)
    return {"library": _lib_view(lib), "removed": removed}


@router.post("/asset-library/items/move")
async def batch_move_asset_library_items(payload: AssetLibraryBatchMoveRequest):
    ids = {str(item) for item in (payload.ids or []) if str(item)}
    if not ids:
        raise HTTPException(status_code=400, detail="没有选择资产")
    owner = _owner_id()
    lib = deps.load_asset_library()
    _target_library, target_cat = _require_category(lib, payload.target_category_id, payload.target_library_id)
    target_type = target_cat.get("type") or "image"
    moved = []
    for library in lib.get("libraries", []):
        if owner is not None and str(library.get("owner_id") or "") != str(owner):
            continue
        if payload.library_id and library.get("id") != payload.library_id:
            continue
        for cat in library.get("categories", []):
            if (cat.get("type") or "image") != target_type:
                continue
            keep = []
            for item in cat.get("items", []):
                if item.get("id") in ids:
                    moved.append(item)
                else:
                    keep.append(item)
            cat["items"] = keep
    existing_ids = {item.get("id") for item in target_cat.get("items", [])}
    for item in moved:
        if item.get("id") not in existing_ids:
            target_cat.setdefault("items", []).append(item)
            existing_ids.add(item.get("id"))
    deps.save_asset_library(lib)
    return {"library": _lib_view(lib), "moved": len(moved)}


@router.post("/asset-library/items/crop")
async def batch_crop_asset_library_items(payload: AssetLibraryBatchCropRequest):
    ids = {str(item) for item in (payload.ids or []) if str(item)}
    if not ids:
        raise HTTPException(status_code=400, detail="没有选择资产")
    owner = _owner_id()
    lib = deps.load_asset_library()
    target_cat = None
    if payload.target_category_id:
        _target_library, target_cat = _require_category(lib, payload.target_category_id, payload.target_library_id)
        if target_cat.get("type") != "image":
            raise HTTPException(status_code=400, detail="目标分组不支持媒体")
    added = []
    for library in lib.get("libraries", []):
        if owner is not None and str(library.get("owner_id") or "") != str(owner):
            continue
        if payload.library_id and library.get("id") != payload.library_id:
            continue
        for cat in library.get("categories", []):
            if cat.get("type") != "image":
                continue
            source_items = [item for item in (cat.get("items", []) or []) if item.get("id") in ids]
            for item in source_items:
                src = deps.output_file_from_url(item.get("url") or "")
                if not src or not os.path.isfile(src):
                    continue
                try:
                    with Image.open(src) as img:
                        img = img.convert("RGBA")
                        w, h = img.size
                        side = min(w, h)
                        if side <= 0:
                            continue
                        left = max(0, (w - side) // 2)
                        top = max(0, (h - side) // 2)
                        cropped = img.crop((left, top, left + side, top + side))
                        tmp = tempfile.NamedTemporaryFile(delete=False, suffix=".png")
                        tmp_path = tmp.name
                        tmp.close()
                        try:
                            cropped.save(tmp_path, "PNG")
                            base_name = os.path.splitext(item.get("name") or "asset")[0] + "_crop.png"
                            dest_cat = target_cat or cat
                            _, next_item = deps.make_asset_library_item(tmp_path, base_name, subdir=dest_cat.get("dir") or "")
                            dest_cat.setdefault("items", []).append(next_item)
                            added.append(next_item)
                        finally:
                            try:
                                os.remove(tmp_path)
                            except Exception:
                                pass
                except Exception:
                    continue
    deps.save_asset_library(lib)
    return {"library": _lib_view(lib), "added": len(added), "items": added}


# ===== canvas-assets 族 =====

# 图片头尺寸缓存：键绑定真实文件版本（路径 + 大小 + 纳秒 mtime），同 URL 换图不会沿用旧尺寸；
# 上限 4096 条，按最近使用顺序淘汰。
_canvas_asset_dims_cache: "OrderedDict[tuple, tuple]" = OrderedDict()
_CANVAS_ASSET_DIMS_MAX = 4096
_canvas_asset_dims_lock = threading.Lock()


def _canvas_asset_image_dims(url: str):
    """读本地图片真实尺寸（老画布节点没写 natural_w/h 时兜底）；远程/读不到返回 None。"""
    try:
        path = deps.output_file_from_url(url)
    except Exception:
        path = None
    if not path:
        return None
    try:
        st = os.stat(path)
    except OSError:
        return None
    cache_key = (str(path), int(st.st_size), int(st.st_mtime_ns))
    with _canvas_asset_dims_lock:
        hit = _canvas_asset_dims_cache.get(cache_key)
        if hit is not None:
            _canvas_asset_dims_cache.move_to_end(cache_key)
            return hit
    dims = None
    try:
        if os.path.isfile(path):
            with Image.open(path) as img:
                width, height = img.size
            if width > 0 and height > 0:
                dims = (int(width), int(height))
    except Exception:
        dims = None
    if dims:
        with _canvas_asset_dims_lock:
            _canvas_asset_dims_cache[cache_key] = dims
            while len(_canvas_asset_dims_cache) > _CANVAS_ASSET_DIMS_MAX:
                _canvas_asset_dims_cache.popitem(last=False)
    return dims


def _visible_usage_refs(visible_items, wanted_urls):
    """按可见素材的原排序重建引用；只处理本次要返回的 URL，先过滤再截断。"""
    refs_by_url: Dict[str, List[Dict[str, Any]]] = {}
    for item in visible_items:
        if not isinstance(item, dict):
            continue
        url = str(item.get("url") or "")
        if url not in wanted_urls:
            continue
        refs = refs_by_url.setdefault(url, [])
        canvas_id = item.get("canvas_id")
        if not any(ref.get("id") == canvas_id for ref in refs):
            refs.append({
                "id": canvas_id,
                "title": item.get("canvas_title"),
                "kind": item.get("canvas_kind"),
                "node_id": item.get("node_id"),
            })
    return refs_by_url


def _fill_canvas_asset_dims(items):
    """只给本次真正要返回、且缺尺寸的条目补 natural_w/h（画布真实尺寸 → 注册表 → 本地图片头）。"""
    missing = [it for it in items
               if isinstance(it, dict) and not (int(it.get("natural_w") or 0) > 0
                                                and int(it.get("natural_h") or 0) > 0)]
    if not missing:
        return
    needed_urls = {str(it.get("url") or "") for it in missing}
    try:
        registry = deps.load_assets_registry() or {}
    except Exception:
        registry = {}
    dimensions = {}
    for record in (registry.get("assets") or []):
        if not isinstance(record, dict):
            continue
        url = str(record.get("url") or "").strip()
        if not url or url not in needed_urls:
            continue
        try:
            width = int(record.get("natural_w") or 0)
            height = int(record.get("natural_h") or 0)
        except (TypeError, ValueError):
            continue
        if width > 0 and height > 0:
            dimensions[url] = (width, height)
    for item in missing:
        url = str(item.get("url") or "")
        size_pair = dimensions.get(url)
        if not size_pair and url:
            # 注册表和画布节点都没有尺寸的老数据：直接读本地图片头，字段仍是 natural_w/natural_h（int）
            size_pair = _canvas_asset_image_dims(url)
        if size_pair:
            item["natural_w"], item["natural_h"] = size_pair


@router.get("/canvas-assets")
async def list_canvas_assets(canvas: str = "", category: str = "", q: str = "", limit: int = 0):
    # canvas_assets_index 遍历画布目录并逐文件核对版本，放进线程池避免阻塞事件循环
    # （否则画布多时一次请求就会卡住整个 asyncio loop，连 WebSocket 一起掉线）。
    index = await asyncio.to_thread(deps.canvas_assets_index)
    owner = _owner_id()
    items = [it for it in (index.get("items") or []) if isinstance(it, dict)]
    canvases = [record for record in (index.get("canvases") or []) if isinstance(record, dict)]
    if owner is not None:
        shares = deps.canvas_shared_roles_for_user(owner)
        allowed = set()
        for record in canvases:
            cid = str(record.get("id") or "")
            if str(record.get("owner_id") or "") == str(owner) or cid in shares:
                allowed.add(cid)
        canvases = [record for record in canvases if str(record.get("id") or "") in allowed]
        items = [it for it in items if str(it.get("canvas_id") or "") in allowed]
    canvas_key = str(canvas or "").strip().lower()
    category_key = str(category or "").strip().lower()
    query = str(q or "").strip().lower()
    try:
        limit_value = max(0, min(int(limit or 0), 2000))
    except (TypeError, ValueError):
        limit_value = 0

    def _match(canvas_id, title, kinds, haystack, check_query=True):
        if canvas_key and canvas_key not in str(canvas_id or "").lower() and canvas_key not in str(title or "").lower():
            return False
        if category_key and category_key not in ("all", "全部") and category_key not in kinds:
            return False
        if check_query and query and query not in haystack:
            return False
        return True

    filtered_items = []
    for item in items:
        kinds = {str(item.get("kind") or "").lower(), str(item.get("canvas_kind") or "").lower()}
        haystack = " ".join(str(item.get(key) or "") for key in
                            ("name", "url", "canvas_title", "node_title", "gen_prompt", "gen_model")).lower()
        if _match(item.get("canvas_id"), item.get("canvas_title"), kinds, haystack):
            filtered_items.append(item)
    # 素材类目（image/video/audio/text）不是画布种类：这时只保留「含该素材的画布」，
    # 避免 category=image 把画布列表过滤成空；画布种类（smart/classic）仍按画布自身匹配
    asset_kind_category = category_key not in ("", "all", "全部", "smart", "classic")
    matching_canvas_ids = {str(item.get("canvas_id") or "") for item in filtered_items}
    filtered_canvases = []
    for record in canvases:
        if asset_kind_category and str(record.get("id") or "") not in matching_canvas_ids:
            continue
        kinds = {str(record.get("kind") or "").lower()}
        haystack = " ".join(str(record.get(key) or "") for key in ("id", "title", "owner")).lower()
        # q 搜的是素材名，画布列表应保留「含命中的素材」的画布（或标题/id 本身命中），不能因为
        # 素材名不匹配画布标题就被过滤成空
        if query and str(record.get("id") or "") not in matching_canvas_ids and query not in haystack:
            continue
        record_kinds = kinds if not asset_kind_category else {category_key}
        if _match(record.get("id"), record.get("title"), record_kinds, haystack, check_query=False):
            filtered_canvases.append(record)
    # 先筛选、再截断，最后才复制并补 used_in / 尺寸：路由不改共享条目，也不做用不上的解码
    selected_items = [dict(it) for it in (filtered_items[:limit_value] if limit_value else filtered_items)]
    if owner is not None:
        wanted_urls = {str(it.get("url") or "") for it in selected_items}
        refs_by_url = _visible_usage_refs(items, wanted_urls)
        for item in selected_items:
            refs = refs_by_url.get(str(item.get("url") or "")) or []
            if len(refs) > 1:
                item["used_in"] = refs[:12]
            else:
                item.pop("used_in", None)
    # 尺寸补齐要读注册表 / 本地图片头：文件读取留在后台线程，别占事件循环
    await asyncio.to_thread(_fill_canvas_asset_dims, selected_items)
    result = dict(index)
    result["canvases"] = filtered_canvases
    result["items"] = selected_items
    # 分类计数按当前账号可见范围重算，不能把别人的画布数量带出去
    canvas_counts = {"all": 0, "smart": 0, "classic": 0}
    item_counts = {"all": 0, "smart": 0, "classic": 0}
    for record in canvases:
        kind = normalize_kind = str(record.get("kind") or "classic")
        if normalize_kind not in ("smart", "classic"):
            normalize_kind = "classic"
        canvas_counts["all"] += 1
        canvas_counts[normalize_kind] += 1
    for item in items:
        kind = str(item.get("canvas_kind") or "classic")
        if kind not in ("smart", "classic"):
            kind = "classic"
        item_counts["all"] += 1
        item_counts[kind] += 1
    result["categories"] = [
        {"id": "all", "name": "全部画布", "count": item_counts["all"], "canvas_count": canvas_counts["all"]},
        {"id": "smart", "name": "旧版智能画布", "count": item_counts["smart"], "canvas_count": canvas_counts["smart"]},
        {"id": "classic", "name": "智能画布", "count": item_counts["classic"], "canvas_count": canvas_counts["classic"]},
    ]
    # 新增字段（不改既有字段含义）：过滤后数量 + 过滤前总数，方便前端显示「已筛选 N / 共 M」
    result["count"] = len(result["items"])
    result["total"] = len(items)
    return result


@router.post("/canvas-assets/check")
async def check_canvas_assets(payload: CanvasAssetCheckRequest):
    result = {}
    for url in payload.urls[:3000]:
        text = str(url or "").strip()
        if not text:
            continue
        if text.startswith("/output/") or text.startswith("/assets/"):
            result[text] = bool(deps.output_file_from_url(text)) and _url_readable(text)
        else:
            result[text] = True
    return {"exists": result}


@router.post("/canvas-assets/download")
async def download_canvas_assets(payload: CanvasAssetDownloadRequest):
    # 几百 MB 的包不能再整包待在内存里：超过 16MB 自动滚到系统临时文件，读完再按原样一次性回给旧调用方
    buffer = tempfile.SpooledTemporaryFile(max_size=16 * 1024 * 1024)
    used_names = set()
    count = 0
    raw_items = payload.items or [{"url": url} for url in payload.urls]
    # 图片 / 视频 / 音频本身已经压缩过，再 deflate 只会白烧 CPU 和内存，包也不会小多少
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_STORED) as zf:
        for raw in raw_items[:1000]:
            if isinstance(raw, dict):
                text = str(raw.get("url") or "").strip()
                requested_name = str(raw.get("name") or "").strip()
            else:
                text = str(raw or "").strip()
                requested_name = ""
            if not text:
                continue
            if not _url_readable(text):
                continue
            path = deps.output_file_from_url(text)
            content = None
            content_type = ""
            if path and os.path.isfile(path):
                base = deps.sanitize_export_filename(requested_name or os.path.basename(path), os.path.basename(path) or f"image-{count + 1}.png")
            else:
                local_by_name = deps.local_media_file_by_basename(deps.filename_from_media_url(text, ""))
                if local_by_name and os.path.isfile(local_by_name):
                    path = local_by_name
                    base = deps.sanitize_export_filename(requested_name or os.path.basename(path), os.path.basename(path) or f"image-{count + 1}.png")
                else:
                    try:
                        remote = deps.fetch_remote_media_bytes(text)
                    except Exception:
                        remote = None
                    if not remote:
                        continue
                    content, content_type = remote
                    base = deps.sanitize_export_filename(requested_name or deps.filename_from_media_url(text, f"image-{count + 1}.bin"), f"image-{count + 1}.bin")
            name, ext = os.path.splitext(base)
            archive_name = base
            suffix = 2
            while archive_name in used_names:
                archive_name = f"{name}-{suffix}{ext}"
                suffix += 1
            used_names.add(archive_name)
            if path and os.path.isfile(path):
                zf.write(path, archive_name)
            else:
                zf.writestr(archive_name, content)
            count += 1
    if count <= 0:
        buffer.close()
        raise HTTPException(status_code=404, detail="没有可下载的文件")
    buffer.seek(0)
    try:
        package = buffer.read()
    finally:
        buffer.close()
    filename = re.sub(r'[\\/:*?"<>|]+', "_", payload.filename or "canvas-output-images.zip")
    if not filename.lower().endswith(".zip"):
        filename += ".zip"
    encoded = urllib.parse.quote(filename)
    headers = {"Content-Disposition": f"attachment; filename*=UTF-8''{encoded}"}
    return Response(package, media_type="application/zip", headers=headers)


# --- 两段式流式打包下载：prepare 回 token，download-file 再流这个 zip ---
# 一次响应里现打包，几百 MB 的视频会把内存和连接一起占死；拆成两段后打包结果落系统临时目录，
# 打包失败能独立报错，下载阶段只读文件、可断点重试。
_DOWNLOAD_TTL_SECONDS = 600
_DOWNLOAD_MAX_ITEMS = 500
_DOWNLOAD_MAX_REMOTE_BYTES = 200 * 1024 * 1024
_DOWNLOAD_CHUNK_BYTES = 256 * 1024
_DOWNLOAD_PACKAGES: Dict[str, Dict[str, Any]] = {}
_DOWNLOAD_LOCK = threading.Lock()


def _download_temp_dir() -> str:
    """每个包独占一个临时目录：测试可 monkeypatch，线上也不会和系统其它临时文件混在一起。"""
    return tempfile.mkdtemp(prefix="novai-download-")


def _download_drop_package(entry) -> None:
    """删包文件并收掉它的临时目录；删不掉就当垃圾留在系统临时目录，不能影响响应。"""
    path = str(entry.get("path") or "") if isinstance(entry, dict) else ""
    if not path:
        return
    folder = os.path.dirname(path)
    try:
        os.remove(path)
    except OSError:
        pass
    try:
        os.rmdir(folder)
    except OSError:
        pass


def _download_sweep_expired() -> None:
    """惰性清理：每次打包顺手收掉过期包，token 注册表不会随进程一直长。"""
    now = time.time()
    with _DOWNLOAD_LOCK:
        expired = [token for token, entry in _DOWNLOAD_PACKAGES.items()
                   if float(entry.get("expires_at") or 0) <= now]
        dropped = [_DOWNLOAD_PACKAGES.pop(token) for token in expired]
    for entry in dropped:
        _download_drop_package(entry)


def _download_drop_token(token: str) -> None:
    """响应彻底发完才删：FileResponse 还在读这个 zip，提前删会让下载断在半路。"""
    with _DOWNLOAD_LOCK:
        entry = _DOWNLOAD_PACKAGES.pop(token, None)
    _download_drop_package(entry)


def _download_unique_name(name: str, used) -> str:
    stem, ext = os.path.splitext(name)
    candidate = name
    index = 2
    while candidate in used:
        candidate = f"{stem}-{index}{ext}"
        index += 1
    used.add(candidate)
    return candidate


def _download_item_name(entry: Dict[str, Any], fallback: str) -> str:
    # 先取 basename 再净化：name 里带 ../ 或盘符时不能把条目写到包外
    name = deps.sanitize_export_filename(os.path.basename(str(entry.get("name") or "").strip()), fallback)
    return fallback if not name.strip(".") else name


def _download_text_entry_name(name: str) -> str:
    return name if os.path.splitext(name)[1] else f"{name}.md"


def _download_client() -> httpx.AsyncClient:
    """远程条目用的客户端：与素材导入同一份代理口径；测试直接 monkeypatch 这里替掉整个网络。"""
    return httpx.AsyncClient(
        http2=False,
        verify=deps._SSL_CONTEXT,
        follow_redirects=True,
        timeout=httpx.Timeout(connect=10.0, read=60.0, write=60.0, pool=10.0),
        headers={"User-Agent": "NOVAI-Download-Packager/1.0"},
        **_media_client_proxy(),
    )


async def _download_remote_to_file(client, url: str, chunk_path: str) -> None:
    """远程条目流式落到临时分块文件：单条 200MB 封顶，别让一条坏链接把磁盘写满。"""
    total = 0
    headers = {"Accept": "image/*,video/*,audio/*,*/*;q=0.5"}
    async with client.stream("GET", url, headers=headers) as response:
        response.raise_for_status()
        content_type = str(response.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
        if content_type in ("text/html", "application/json"):
            # 过期 / 防盗链的地址会以 200 回一页 HTML，当成素材存进去只会得到一个打不开的文件
            raise RuntimeError(f"上游返回的不是媒体文件（{content_type}）")
        with open(chunk_path, "wb") as handle:
            async for chunk in response.aiter_bytes(_DOWNLOAD_CHUNK_BYTES):
                if not chunk:
                    continue
                total += len(chunk)
                if total > _DOWNLOAD_MAX_REMOTE_BYTES:
                    raise RuntimeError("超过单条 200MB 上限")
                handle.write(chunk)
    if total <= 0:
        raise RuntimeError("文件内容为空")


def _download_failure_text(exc: Exception) -> str:
    status = int(getattr(getattr(exc, "response", None), "status_code", 0) or 0)
    if status:
        return f"下载失败：HTTP {status}"
    detail = str(exc).strip()
    if not detail:
        return type(exc).__name__
    return f"{type(exc).__name__} {detail}"[:200]


@router.post("/canvas-assets/download-prepare")
async def prepare_canvas_assets_download(payload: CanvasAssetDownloadPrepareRequest):
    items = list(payload.items or [])
    if len(items) > _DOWNLOAD_MAX_ITEMS:
        raise HTTPException(status_code=400,
                            detail=f"一次最多打包 {_DOWNLOAD_MAX_ITEMS} 个文件，请分批下载")
    owner = _owner_id()
    _download_sweep_expired()
    temp_dir = _download_temp_dir()
    zip_path = os.path.join(temp_dir, f"novai-{uuid.uuid4().hex}.zip")
    used_names = set()
    failed: List[Dict[str, str]] = []
    count = 0
    client = None
    try:
        try:
            with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_STORED) as zf:
                for index, raw in enumerate(items, start=1):
                    entry = raw if isinstance(raw, dict) else {"url": str(raw or "")}
                    url = str(entry.get("url") or "").strip()
                    text = "" if entry.get("text") is None else str(entry.get("text"))
                    label = str(entry.get("name") or url or f"第 {index} 项")
                    if not url and text:
                        archive_name = _download_unique_name(
                            _download_text_entry_name(_download_item_name(entry, f"text-{index}")), used_names)
                        try:
                            zf.writestr(archive_name, text.encode("utf-8"))
                            count += 1
                        except Exception as exc:
                            failed.append({"name": archive_name, "error": f"写入失败：{exc}"})
                        continue
                    if not url:
                        failed.append({"name": label, "error": "缺少 url 或 text"})
                        continue
                    if not _url_readable(url):
                        failed.append({"name": label, "error": "无权访问该文件"})
                        continue
                    is_remote = url.lower().startswith(("http://", "https://"))
                    # 远程地址不查本地同名文件：同名就悄悄换成另一份内容，用户会拿到错的素材
                    local_path = None if is_remote else (
                        deps.output_file_from_url(url)
                        or deps.local_media_file_by_basename(deps.filename_from_media_url(url, "")))
                    if local_path and os.path.isfile(local_path):
                        archive_name = _download_unique_name(
                            _download_item_name(entry, os.path.basename(local_path)), used_names)
                        try:
                            zf.write(local_path, archive_name)
                            count += 1
                        except Exception as exc:
                            failed.append({"name": archive_name, "error": f"写入失败：{exc}"})
                        continue
                    if not is_remote:
                        failed.append({"name": label, "error": "本地文件不存在"})
                        continue
                    archive_name = _download_unique_name(
                        _download_item_name(entry, deps.filename_from_media_url(url, f"file-{index}.bin")),
                        used_names)
                    chunk_path = os.path.join(temp_dir, f"chunk-{uuid.uuid4().hex}.part")
                    try:
                        if client is None:
                            client = _download_client()
                        await _download_remote_to_file(client, url, chunk_path)
                        zf.write(chunk_path, archive_name)
                        count += 1
                    except Exception as exc:
                        failed.append({"name": archive_name, "error": _download_failure_text(exc)})
                    finally:
                        try:
                            os.remove(chunk_path)
                        except OSError:
                            pass
        finally:
            if client is not None:
                await client.aclose()
    except BaseException:
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise
    if count <= 0:
        shutil.rmtree(temp_dir, ignore_errors=True)
        reasons = "；".join(f"{item['name']}：{item['error']}" for item in failed[:3])
        raise HTTPException(status_code=404,
                            detail=f"没有可下载的文件：{reasons or '没有可打包的条目'}")
    filename = deps.sanitize_export_filename(str(payload.filename or "").strip(), "Shotpad-download.zip")
    if not filename.lower().endswith(".zip"):
        filename += ".zip"
    token = uuid.uuid4().hex
    with _DOWNLOAD_LOCK:
        _DOWNLOAD_PACKAGES[token] = {
            "path": zip_path,
            "filename": filename,
            "owner_id": owner,
            "expires_at": time.time() + _DOWNLOAD_TTL_SECONDS,
            "count": count,
        }
    return {
        "ok": True,
        "token": token,
        "download_url": f"/api/canvas-assets/download-file/{token}",
        "filename": filename,
        "count": count,
        "failed": failed,
    }


@router.get("/canvas-assets/download-file/{token}")
def download_canvas_asset_package(token: str):
    owner = _owner_id()
    now = time.time()
    entry = None
    stale = None
    with _DOWNLOAD_LOCK:
        record = _DOWNLOAD_PACKAGES.get(token)
        if record is not None and float(record.get("expires_at") or 0) <= now:
            stale = _DOWNLOAD_PACKAGES.pop(token, None)
        elif record is not None and record.get("owner_id") == owner:
            entry = dict(record)
    if stale is not None:
        _download_drop_package(stale)
    if entry is not None and not os.path.isfile(str(entry.get("path") or "")):
        with _DOWNLOAD_LOCK:
            _DOWNLOAD_PACKAGES.pop(token, None)
        _download_drop_package(entry)
        entry = None
    # 不存在 / 已过期 / 别人的包一律同一个 404：token 不能变成探测别人文件的入口
    if entry is None:
        raise HTTPException(status_code=404, detail="下载链接已失效，请重新打包")
    headers = {"Content-Disposition": f"attachment; filename*=UTF-8''{urllib.parse.quote(entry['filename'])}"}
    return FileResponse(
        entry["path"],
        media_type="application/zip",
        filename=None,
        headers=headers,
        background=BackgroundTask(_download_drop_token, token),
    )


# ===== storage 族 =====
# 存储位置只有一套实现（main.storage_location_*）：数据库/画布/素材库/生成物一起跟随，
# 配置写在稳定位置（Windows %APPDATA%\NOVAI，其它 ~/.NOVAI）而不是数据目录里。
# 这里的两个接口是旧半成品的兼容入口，行为已与 /api/config/storage 完全一致。

@router.get("/storage/settings")
async def api_storage_settings():
    """当前存储位置 + 将要跟随迁移的内容清单（设置页 / 素材库路径条共用）。"""
    return await asyncio.to_thread(deps.storage_location_info)


@router.put("/storage/settings")
async def api_save_storage_settings(payload: StoragePathPayload):
    """设置新的存储位置并迁移（空路径 = 恢复默认）。body 兼容 {data_root} 与 {path}，支持 dry_run。"""
    body = {"path": payload.path or payload.data_root or "", "dry_run": bool(payload.dry_run)}
    return await asyncio.to_thread(deps.storage_location_move, body)


@router.post("/storage/rollback")
async def api_rollback_storage_settings():
    """回滚到上一次迁移前的位置（旧数据一直保留，只是把配置指回去）。"""
    return await asyncio.to_thread(deps.storage_location_rollback)


@router.post("/storage/apply")
async def api_apply_storage_settings():
    """将当前存储路径配置应用到实际目录结构，确保所有必要子目录存在。"""
    dirs_to_ensure = [
        deps.OUTPUT_DIR, deps.ASSETS_DIR, deps.OUTPUT_INPUT_DIR(), deps.OUTPUT_OUTPUT_DIR(),
        deps.ASSET_LIBRARY_DIR, deps.LOCAL_UPLOAD_DIR(), deps.STATIC_DIR, deps.WORKFLOW_DIR,
        deps.CONVERSATION_DIR, deps.CANVAS_DIR, deps.DATA_DIR, deps.MEDIA_PREVIEW_DIR,
    ]
    created = []
    for d in dirs_to_ensure:
        if not os.path.isdir(d):
            try:
                os.makedirs(d, exist_ok=True)
                created.append(d)
            except OSError as exc:
                raise HTTPException(status_code=400, detail=f"无法创建目录 {d}：{exc}") from exc
    return {"applied": True, "created_dirs": created}


@router.get("/storage-settings")
async def get_storage_settings():
    settings = deps.load_storage_settings()
    return {
        "dirs": settings["dirs"],
        "defaults": {key: os.path.abspath(value) for key, value in deps.DEFAULT_STORAGE_DIRS.items()},
    }


@router.patch("/storage-settings")
async def update_storage_settings(payload: Dict[str, str]):
    return deps.save_storage_settings(payload or {})


@router.get("/storage-files")
async def list_storage_files(kind: str = "generated", offset: int = 0, limit: int = 80):
    root = deps.storage_kind_dir(kind)
    os.makedirs(root, exist_ok=True)
    offset = max(0, int(offset or 0))
    limit = max(20, min(200, int(limit or 80)))
    items = []
    for current, dirs, files in os.walk(root):
        dirs[:] = sorted([d for d in dirs if not d.startswith(".") and not d.startswith("._")], key=str.lower)
        for name in sorted(files, key=str.lower):
            if name.startswith(".") or name.startswith("._"):
                continue
            if os.path.splitext(name)[1].lower() not in deps.STORAGE_IMAGE_EXTS:
                continue
            item = deps.storage_file_item(kind, root, os.path.join(current, name))
            if item:
                items.append(item)
    items.sort(key=lambda item: item.get("created_at") or 0, reverse=True)
    total = len(items)
    page_items = items[offset:offset + limit]
    return {
        "kind": kind,
        "root": root,
        "items": page_items,
        "total": total,
        "offset": offset,
        "limit": limit,
        "has_more": offset + len(page_items) < total,
    }


@router.get("/storage-files/{kind}/{rel_path:path}")
async def get_storage_file(kind: str, rel_path: str):
    path = deps.storage_file_path(kind, rel_path)
    if not path or not os.path.isfile(path):
        raise HTTPException(status_code=404, detail="文件不存在")
    return FileResponse(path, media_type=deps.content_type_for_path(path))


@router.post("/storage-files/delete")
async def delete_storage_files(payload: Dict[str, Any]):
    kind = str((payload or {}).get("kind") or "").strip()
    rels = [str(item or "").strip() for item in ((payload or {}).get("items") or []) if str(item or "").strip()]
    if not rels:
        raise HTTPException(status_code=400, detail="请选择要删除的文件")
    removed = 0
    for rel in rels:
        path = deps.storage_file_path(kind, rel)
        if not path or not os.path.isfile(path):
            continue
        try:
            os.remove(path)
            removed += 1
        except OSError:
            pass
    return {"removed": removed}


# ===== assets 族 =====

@router.post("/assets/register")
async def register_asset_api(payload: AssetRegisterRequest):
    if not str(payload.url or "").strip():
        raise HTTPException(status_code=400, detail="url 不能为空")
    record = deps.register_canvas_asset(
        url=payload.url,
        name=payload.name,
        kind=payload.kind,
        mime=payload.mime,
        natural_w=payload.natural_w,
        natural_h=payload.natural_h,
        canvas_id=payload.canvas_id,
        source=payload.source,
        asset_id_hint=payload.asset_id,
        created_at=payload.created_at,
    )
    return {"asset": record}


@router.get("/assets")
async def list_assets_api(canvas_id: str = ""):
    if canvas_id:
        canvas = deps.load_canvas(canvas_id)
        assets = deps.collect_canvas_assets(canvas)
        return {"assets": assets, "canvas_id": canvas_id, "total": len(assets)}
    registry = deps.load_assets_registry()
    assets = registry.get("assets", [])
    return {"assets": assets, "total": len(assets)}


@router.get("/assets/{asset_id}")
async def get_asset_api(asset_id: str):
    registry = deps.load_assets_registry()
    rec = deps.find_asset_registry_record(registry, asset_id=str(asset_id or ""))
    if not rec:
        raise HTTPException(status_code=404, detail="资产不存在")
    return {"asset": rec}
