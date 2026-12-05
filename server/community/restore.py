#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""社区克隆的还原逻辑：局域网版与云端社区共用。

局域网路由与 /api/cloud/community 的克隆走同一套还原：
    clone_canvas  画布：媒体本地化 → 新建画布 → 写来源
    clone_skill   技能：白名单取字段 → 强制成本机「我导入的」技能
    clone_prompt  提示词：进提示词库的「社区」分组

媒体来源由调用方给一个 async fetch_media(url) -> (path, content_type)：
局域网从作者节点缓存取，云端从下载下来的发布包 media/ 取。
Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y。
"""
from __future__ import annotations

import asyncio
import copy
import re
import secrets
import uuid
from typing import Any, Awaitable, Callable, Dict, List, Optional, Tuple

from server.community import packager, store
from server.routes.deps import deps

CLONE_MEDIA_CONCURRENCY = 4
MediaFetcher = Callable[[str], Awaitable[Tuple[Optional[str], str]]]


def author_account_id(author: Any) -> str:
    """局域网字段是 account_id，云端字段是 user_id：还原时两边都认。"""
    data = author if isinstance(author, dict) else {}
    return str(data.get("account_id") or data.get("user_id") or "")


def mark_missing_media(nodes: Any, failed_items: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """克隆时没下来的素材标到节点 data.mediaMissing（收集口径跟发布一致：站内 / 社区地址也算）。

    只写提示信息、不动 URL；清空死链在 clone_canvas 里单独做。
    """
    wanted: Dict[str, Dict[str, Any]] = {}
    for entry in failed_items or []:
        url = str(entry.get("url") or "")
        if url:
            wanted[url] = entry
    marked: List[Dict[str, Any]] = []
    if not isinstance(nodes, list):
        return marked
    for node in nodes:
        if not isinstance(node, dict):
            continue
        hits: List[Dict[str, str]] = []
        for url in packager.collect_canvas_media(node):
            info = wanted.get(url)
            if info:
                hits.append({"url": url, "error": str(info.get("error") or "")})
        if not hits:
            continue
        data = node.get("data") if isinstance(node.get("data"), dict) else None
        if data is None:
            node["data"] = {"mediaMissing": hits}
            data = node["data"]
        else:
            data["mediaMissing"] = hits
        marked.append({
            "node_id": str(node.get("id") or ""),
            "node_title": str(((data or {}).get("gen") or {}).get("title") or node.get("title") or "")[:40],
            "items": hits,
        })
    return marked


async def clone_canvas(item: Dict[str, Any], payload: Dict[str, Any], fetch_media: MediaFetcher,
                       owner_id: Optional[int] = None) -> Dict[str, Any]:
    from server.routes.canvas_share import _store_media_file
    item_id = str(item.get("id") or "")
    mapping: Dict[str, str] = {}
    copied = 0
    failed: List[Dict[str, str]] = []
    semaphore = asyncio.Semaphore(CLONE_MEDIA_CONCURRENCY)

    async def one(url: str) -> Tuple[str, str, str]:
        """返回 (url, 本地地址, 错误)；视频多的画布以前逐个串行下载，这里 4 路并行。"""
        async with semaphore:
            path, content_type = await fetch_media(url)
        if not path:
            return url, "", "素材没有下载下来"
        ok, local, error = _store_media_file(url, path, content_type, keep_source=True)
        if ok and local:
            return url, local, ""
        return url, "", error or "本机落盘失败"

    # data: URL 自带的素材跟着 payload 走，本来就能显示（也不能当文件下载），原样留着
    urls = [str(url or "") for url in packager.collect_canvas_media(payload)
            if not str(url or "").lower().startswith("data:")]
    results = await asyncio.gather(*[one(url) for url in urls], return_exceptions=True)
    for url, result in zip(urls, results):
        if isinstance(result, BaseException):
            failed.append({"url": url, "error": "下载失败"})
            continue
        _url, local, error = result
        if local:
            mapping[url] = local
            copied += 1
        else:
            failed.append({"url": url, "error": error})
    new_payload = packager._rewrite_strings(payload, mapping)
    nodes = new_payload.get("nodes") if isinstance(new_payload.get("nodes"), list) else []
    connections = new_payload.get("connections") if isinstance(new_payload.get("connections"), list) else []
    base_title = str(item.get("title") or "画布")[:70]
    new_canvas = None
    maker = deps.get("NEW_CANVAS")
    if callable(maker):
        try:
            new_canvas = maker(base_title + "（克隆）")
        except Exception:
            new_canvas = None
    if not isinstance(new_canvas, dict):
        new_canvas = {
            "id": uuid.uuid4().hex,
            "title": (base_title + "（克隆）")[:80],
            "icon": "",
            "kind": "classic",
            "owner": "",
            "color": "",
            "pinned": False,
            "project": "",
            "created_at": store.now_ms(),
            "updated_at": store.now_ms(),
            "nodes": [],
            "connections": [],
            "viewport": {"x": 0, "y": 0, "scale": 1},
        }
    new_canvas["title"] = (base_title + "（克隆）")[:80]
    new_canvas["nodes"] = nodes
    new_canvas["connections"] = connections
    if isinstance(new_payload.get("settings"), dict) and new_payload.get("settings"):
        new_canvas["settings"] = new_payload.get("settings")
    # 登录态下画布要归属当前用户，否则打开时被判「无权访问该画布」
    if owner_id:
        new_canvas["owner_id"] = int(owner_id)
    new_canvas["source"] = {
        "item_id": item_id,
        "version": int(item.get("version") or 1),
        "author": dict(item.get("author") or {}),
    }
    if failed:
        # 先按原地址标「素材缺失」（地址还在才能对上节点），再把死链清空
        marked = mark_missing_media(new_canvas.get("nodes"), failed)
        if marked:
            new_canvas["media_missing"] = marked
        # 清空而不是留着：/api/community/public/media/<作者作品>/… 在本机一定 404，
        # 留着就等于把作者机器上的死链写进我的画布，下次再发布又是「媒体 0 张」。
        cleared = packager._rewrite_strings(new_canvas.get("nodes") or [],
                                           {str(entry.get("url") or ""): "" for entry in failed})
        new_canvas["nodes"] = cleared if isinstance(cleared, list) else (new_canvas.get("nodes") or [])
    saver = deps.get("SAVE_CANVAS")
    if not callable(saver):
        raise RuntimeError("画布服务未就绪")
    saver(new_canvas)
    return {"kind": "canvas", "target_id": str(new_canvas.get("id") or ""),
            "title": new_canvas.get("title"), "copied": copied, "failed": len(failed),
            "missing": len(failed), "failed_items": failed[:5]}


def clone_skill(item: Dict[str, Any], payload: Dict[str, Any]) -> Dict[str, Any]:
    """克隆技能：对端发来的包不可信——先按白名单取字段，再强制成本机「我导入的」技能。"""
    from server.skills import registry
    source_payload = payload if isinstance(payload, dict) else {}
    # 白名单：system / env / 未知字段进来一律丢掉（防止对端塞 skill_type=system 顶掉系统技能）
    definition: Dict[str, Any] = {}
    for field in packager.SKILL_FIELDS:
        if field in source_payload:
            definition[field] = copy.deepcopy(source_payload.get(field))
    original_id = str(definition.get("id") or "skill")
    base = re.sub(r"[^A-Za-z0-9._-]", "-", original_id)[:56] or "skill"
    new_id = "%s-c%s" % (base, secrets.token_hex(2))
    author = item.get("author") if isinstance(item.get("author"), dict) else {}
    definition["id"] = new_id
    definition["name"] = str(definition.get("name") or original_id)
    definition["enabled"] = False          # 克隆来的技能默认停用，确认后才启用
    definition["available"] = True
    definition["skill_type"] = "mine"      # 克隆来的是我自己的技能，绝不继承 system / subscribe
    # 作者署名挪到 source 里（不丢），技能管理据此显示「来自 XXX」
    definition["source"] = {
        "type": "community",
        "item_id": str(item.get("id") or ""),
        "version": int(item.get("version") or 1),
        "author": {
            "account_id": author_account_id(author),
            "nickname": str(author.get("nickname") or ""),
        },
    }
    try:
        skill, _created = registry.import_skill(definition)
    except ValueError as exc:
        raise ValueError(str(exc)) from exc
    return {"kind": "skill", "target_id": str(skill.get("id") or new_id),
            "title": skill.get("name") or definition["name"], "copied": 0, "failed": 0,
            "needs_enable": True,
            "message": "来自 %s 的技能，确认后启用" % str(author.get("nickname") or "对方"),
            "source": definition["source"]}


def ensure_prompt_library() -> Dict[str, Any]:
    loader = deps.get("load_prompt_libraries")
    saver = deps.get("save_prompt_libraries")
    if not callable(loader) or not callable(saver):
        raise RuntimeError("提示词库未就绪")
    data = loader()
    libraries = data.get("libraries") or []
    for library in libraries:
        if str(library.get("id") or "") == "community":
            return library
    library = {
        "id": "community",
        "name": "社区",
        "type": "prompt",
        "categories": [{"id": "community", "name": "社区"}],
        "items": [],
    }
    libraries.append(library)
    data["libraries"] = libraries
    data["active_library_id"] = data.get("active_library_id") or "community"
    saver(data)
    return library


def clone_prompt(item: Dict[str, Any], payload: Dict[str, Any]) -> Dict[str, Any]:
    loader = deps.get("load_prompt_libraries")
    saver = deps.get("save_prompt_libraries")
    normalize = deps.get("normalize_prompt_library_item")
    if not callable(loader) or not callable(saver):
        raise RuntimeError("提示词库未就绪")
    ensure_prompt_library()
    data = loader()
    library = None
    for entry in data.get("libraries") or []:
        if str(entry.get("id") or "") == "community":
            library = entry
            break
    if library is None:
        raise RuntimeError("提示词库未就绪")
    raw = {
        "id": "tpl_%s" % secrets.token_hex(6),
        "name": str(payload.get("name") or item.get("title") or "提示词"),
        "category": "community",
        "positive": str(payload.get("positive") or ""),
        "negative": str(payload.get("negative") or ""),
        "created_at": store.now_ms(),
        "updated_at": store.now_ms(),
    }
    entry = normalize(raw) if callable(normalize) else raw
    library.setdefault("items", []).insert(0, entry)
    categories = library.get("categories") if isinstance(library.get("categories"), list) else []
    if not any(str(cat.get("id")) == "community" for cat in categories):
        categories.append({"id": "community", "name": "社区"})
    library["categories"] = categories
    data["active_library_id"] = str(library.get("id") or "community")
    saver(data)
    return {"kind": "prompt", "target_id": str(entry.get("id") or ""),
            "title": entry.get("name"), "copied": 0, "failed": 0, "library_id": "community"}
