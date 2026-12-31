#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""供应商协议/配置更新包：内置 JSON 的加载与增量合并。

数据文件：server/protocols/protocol_updates.json
  {
    "format": "novai-protocol-updates/v1",
    "updates": [{
      "provider_id": "apimart",
      "name": "APIMart",
      "version": 1,
      "released_at": "2026-11-06",
      "summary": "一句话说明这次更新",
      "docs_url": "https://docs.apimart.ai/...",
      "new_models": {"chat": [], "image": [], "video": [], "audio": []},
      "protocol_changes": [{"field": "stream", "from": "false", "to": "true", "note": "..."}]
    }]
  }

设计铁律（与 server/protocols/registry.py 同一约定）
--------------------------------------------------
1. **加载失败只失效不抛异常**：文件写坏 / 条目类型不对只跳过该条目并记 warning，服务照常启动，
   接口返回空 items（GET 永远 200）。
2. 只做数据合并，不碰 HTTP、不碰密钥。写盘由调用方（main.save_api_providers）负责。
3. 合并只增量：新增模型追加到用户已有列表末尾、去重，绝不删除用户已有模型、不改 Key / 自定义名；
   协议字段只覆盖「provider 记录里本来就有的设置」，其余记录到 protocol_fields 里留档。
"""
from __future__ import annotations

import json
import logging
import os
from typing import Any, Dict, List, Optional, Tuple

logger = logging.getLogger("novai.protocols")

BASE_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
PROTOCOLS_DIR = os.path.dirname(os.path.abspath(__file__))
PROTOCOL_UPDATES_FILE = os.path.join(PROTOCOLS_DIR, "protocol_updates.json")

UPDATES_FORMAT = "novai-protocol-updates/v1"
MODEL_KINDS = ("chat", "image", "video", "audio")
# 允许被更新包直接覆盖的 provider 记录字段：这些是「平台接入方式」类设置。
# 模型列表 / Key / 名称 / 启用状态不在其中（更新只增量追加模型，不覆盖这些）。
PROVIDER_OVERRIDABLE_FIELDS = (
    "protocol", "image_request_mode", "image_generation_endpoint", "image_edit_endpoint",
    "use_proxy", "max_concurrency",
)

# 更新包可以附带「模型参数覆盖」：落到 provider.model_caps_overrides，/api/model-caps 合并后编辑器即用新参数。
# 字段白名单与 /api/model-caps 的 caps 结构同源，未知字段直接丢掉（不制造前端不认识的键）。
CAPS_LIST_FIELDS = ("ratios", "resolutions", "qualities", "modes", "output_formats", "sizes",
                    "skill", "length", "background", "draft_final_resolutions", "dynamic_range", "gen_modes")
CAPS_INT_LIST_FIELDS = ("durations", "batch")
CAPS_INT_FIELDS = ("n_max", "max_long_edge", "max_pixels", "min_pixels", "ref_max",
                   "video_ref_max", "audio_ref_max", "min_side", "size_step", "draft_expires_days")
CAPS_BOOL_FIELDS = ("exact_size", "mask_url", "base64_refs", "official_fallback", "send_resolution",
                    "thinking_mode", "prompt_only", "native_background", "send_size", "exact_size_pair",
                    "draft", "audio_default_on", "ratio_follows_first_frame", "nsfw_check",
                    # v11 起：gemini-nano-banana-3 的接口原生拆层开关（一次出背景 + 多张透明前景）
                    "layer_decomposition",
                    # v12 起：seedream-5-5 的 4K 必须精确像素且不带 resolution；happywan 参考图
                    # 要额外 generation_type=reference；pixverse-v7 参考用 *_references 专用字段
                    "exact_size_omit_resolution", "reference_requires_generation_type", "reference_media_fields")
CAPS_STR_FIELDS = ("fixed_resolution", "size_field", "response_version", "draft_resolution")
CAPS_FIELDS = CAPS_LIST_FIELDS + CAPS_INT_FIELDS + CAPS_BOOL_FIELDS + CAPS_STR_FIELDS
CAPS_KINDS = ("image", "video", "chat")


def _clean_strings(value: Any) -> List[str]:
    out: List[str] = []
    for item in (value if isinstance(value, list) else []):
        text = str(item if item is not None else "").strip()
        if text and text not in out:
            out.append(text)
    return out


MJ_VIDEO_LIST_FIELDS = ("motions", "video_types", "start_end_video_types", "animate_modes",
                        "billing", "input_sources")
MJ_VIDEO_STR_FIELDS = ("endpoint", "upstream_model", "motion_default", "video_type_default")
MJ_VIDEO_TIER_MAPS = ("base_by_tier", "start_end_by_tier", "billing_by_tier")
MJ_VIDEO_INT_FIELDS = ("batch_default", "index_min", "index_max", "duration_seconds")
MJ_VIDEO_BOOL_FIELDS = ("requires_first_frame", "supports_end_frame", "duration_fixed")


def _normalize_mj_video(value: Any) -> Dict[str, Any]:
    """Midjourney 视频能力位（image 的 mj.video / video 的 mj_video 同一形状）；未知字段丢弃。"""
    if not isinstance(value, dict) or not value:
        return {}
    out: Dict[str, Any] = {}
    for field in MJ_VIDEO_LIST_FIELDS:
        items = _clean_strings(value.get(field))
        if items:
            out[field] = items
    for field in MJ_VIDEO_STR_FIELDS:
        text = str(value.get(field) or "").strip()
        if text:
            out[field] = text
    for field in MJ_VIDEO_TIER_MAPS:
        source = value.get(field)
        if not isinstance(source, dict):
            continue
        bucket = {}
        for tier, target in source.items():
            tier_text = str(tier or "").strip()
            target_text = str(target or "").strip()
            if tier_text and target_text:
                bucket[tier_text] = target_text
        if bucket:
            out[field] = bucket
    numbers = []
    for item in (value.get("batch") if isinstance(value.get("batch"), list) else []):
        try:
            number = int(item)
        except (TypeError, ValueError):
            continue
        if number > 0 and number not in numbers:
            numbers.append(number)
    if numbers:
        out["batch"] = numbers
    for field in MJ_VIDEO_INT_FIELDS:
        try:
            number = int(value.get(field))
        except (TypeError, ValueError):
            continue
        if number >= 0:
            out[field] = number
    for field in MJ_VIDEO_BOOL_FIELDS:
        if field in value:
            out[field] = bool(value.get(field))
    return out


def normalize_caps(value: Any) -> Dict[str, Any]:
    """caps 字段级归一：列表去重、数字转 int、布尔转 bool；未知字段丢弃。"""
    if not isinstance(value, dict):
        return {}
    out: Dict[str, Any] = {}
    for field in CAPS_LIST_FIELDS:
        if field in value:
            out[field] = _clean_strings(value.get(field))
    for field in CAPS_INT_LIST_FIELDS:
        if field in value:
            numbers = []
            for item in (value.get(field) if isinstance(value.get(field), list) else []):
                try:
                    number = int(item)
                except (TypeError, ValueError):
                    continue
                if number not in numbers:
                    numbers.append(number)
            out[field] = numbers
    for field in CAPS_INT_FIELDS:
        if field in value:
            try:
                out[field] = max(0, int(value.get(field) or 0))
            except (TypeError, ValueError):
                continue
    for field in CAPS_BOOL_FIELDS:
        if field in value:
            out[field] = bool(value.get(field))
    for field in CAPS_STR_FIELDS:
        if field in value:
            out[field] = str(value.get(field) or "").strip()
    mj = value.get("mj")
    if isinstance(mj, dict) and mj:
        out["mj"] = {
            "versions": _clean_strings(mj.get("versions")),
            "speeds": _clean_strings(mj.get("speeds")),
            "hd": _clean_strings(mj.get("hd")),
        }
        # 2026-12 文档契约：draft / raw_versions / thinking 是按版本声明的白名单，qualities 是数字档
        for field in ("draft", "raw_versions", "thinking"):
            values = _clean_strings(mj.get(field))
            if values:
                out["mj"][field] = values
        qualities: List[Any] = []
        for item in (mj.get("qualities") if isinstance(mj.get("qualities"), list) else []):
            try:
                number = float(item)
            except (TypeError, ValueError):
                continue
            if number > 0 and number not in qualities:
                qualities.append(int(number) if float(number).is_integer() else number)
        if qualities:
            out["mj"]["qualities"] = qualities
        mj_video = _normalize_mj_video(mj.get("video"))
        if mj_video:
            out["mj"]["video"] = mj_video
    # 系列模式张数区间（kling-v4-image 的 sequential_image_generation_options.max_images 2–4）
    series = value.get("series")
    if isinstance(series, dict) and series:
        bucket = {}
        for key in ("min", "max"):
            try:
                number = int(series.get(key))
            except (TypeError, ValueError):
                continue
            if number > 0:
                bucket[key] = number
        if bucket:
            out["series"] = bucket
    return out


def normalize_model_caps(value: Any) -> List[dict]:
    """更新包的 model_caps 数组：每项 {model, kind, caps}。"""
    out: List[dict] = []
    seen = set()
    for item in (value if isinstance(value, list) else []):
        if not isinstance(item, dict):
            continue
        model = str(item.get("model") or "").strip()
        if not model:
            continue
        kind = str(item.get("kind") or "image").strip().lower()
        if kind not in CAPS_KINDS:
            kind = "image"
        caps = normalize_caps(item.get("caps"))
        if not caps:
            continue
        key = (model.lower(), kind)
        if key in seen:
            continue
        seen.add(key)
        out.append({"model": model, "kind": kind, "caps": caps})
    return out


# v2 更新包当初把 midjourney 的张数/速度契约写成 batch=[4] / speeds=["fast"]；代码表后来改成
# n_max=4 / 三档速度。更新包只做字段级合并、**删不掉旧键**（batch 会一直留在用户数据里），
# 所以按写死的旧契约特征把已存在的 midjourney 图生图覆盖丢掉，让 /api/model-caps 回落到代码表。
STALE_MIDJOURNEY_CAPS = {"batch": [4], "speeds": ["fast"]}


def is_stale_midjourney_image_caps(model: Any, kind: Any, caps: Any) -> bool:
    """旧契约（batch=[4] 且 mj.speeds 只有 ["fast"]）的 midjourney 图生图覆盖。

    两个特征必须同时成立才判定，且只认 image：用户/后续版本自己调过的覆盖不会命中，别的模型一律不碰。
    """
    if str(model or "").strip().lower() != "midjourney":
        return False
    if str(kind or "image").strip().lower() != "image":
        return False
    if not isinstance(caps, dict):
        return False
    mj = caps.get("mj") if isinstance(caps.get("mj"), dict) else {}
    return (list(caps.get("batch") or []) == STALE_MIDJOURNEY_CAPS["batch"]
            and list(mj.get("speeds") or []) == STALE_MIDJOURNEY_CAPS["speeds"])


# 2026-12 文档补进 mj 的新契约字段。v10 及更早的更新包把 mj 整块写死、没有这些键，
# 字段级合并会把 mj 整块覆盖回旧值 → 运行时丢掉 mj，让代码表（含 Niji 8 / draft / quality / raw）生效。
MIDJOURNEY_MJ_CONTRACT_FIELDS = ("draft", "qualities", "raw_versions")


def strip_stale_midjourney_mj_caps(model: Any, kind: Any, caps: Any) -> Any:
    """旧更新包写死的 midjourney mj（缺 2026-12 契约字段）→ 删掉 mj，回落到代码能力表。

    只认 midjourney 图片：其它模型 / 用户自己补齐了新字段的覆盖一律不动。
    """
    if str(model or "").strip().lower() != "midjourney":
        return caps
    if str(kind or "image").strip().lower() != "image":
        return caps
    if not isinstance(caps, dict):
        return caps
    mj = caps.get("mj")
    if not isinstance(mj, dict):
        return caps
    if any(field in mj for field in MIDJOURNEY_MJ_CONTRACT_FIELDS):
        return caps
    trimmed = dict(caps)
    trimmed.pop("mj", None)
    return trimmed


def normalize_parameter_changes(value: Any) -> List[dict]:
    out: List[dict] = []
    for item in (value if isinstance(value, list) else []):
        if not isinstance(item, dict):
            continue
        model = str(item.get("model") or "").strip()
        field = str(item.get("field") or "").strip()
        if not model or not field:
            continue
        out.append({
            "model": model,
            "field": field,
            "from": str(item.get("from") if item.get("from") is not None else ""),
            "to": str(item.get("to") if item.get("to") is not None else ""),
            "note": str(item.get("note") or ""),
        })
    return out

_cache: Optional[Dict[str, List[dict]]] = None


def _read_json(path: str) -> Optional[dict]:
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except Exception as exc:
        logger.warning("[ProtocolUpdates] 读取 %s 失败：%s", os.path.basename(path), exc)
        return None


def _clean_models(value: Any) -> List[str]:
    out: List[str] = []
    for item in (value if isinstance(value, list) else []):
        name = str(item or "").strip()
        if name and name not in out:
            out.append(name)
    return out


def _validate_update(entry: Any) -> Optional[dict]:
    """校验单条更新包；不合法返回 None（只失效，不抛异常）。"""
    if not isinstance(entry, dict):
        logger.warning("[ProtocolUpdates] 跳过非对象条目：%r", entry)
        return None
    provider_id = str(entry.get("provider_id") or "").strip().lower()
    if not provider_id:
        logger.warning("[ProtocolUpdates] 跳过缺少 provider_id 的条目：%r", entry)
        return None
    try:
        version = int(entry.get("version") or 0)
    except (TypeError, ValueError):
        version = 0
    if version <= 0:
        logger.warning("[ProtocolUpdates] 跳过 version 非正整数的条目：%s", provider_id)
        return None
    new_models_raw = entry.get("new_models") if isinstance(entry.get("new_models"), dict) else {}
    new_models = {kind: _clean_models(new_models_raw.get(kind)) for kind in MODEL_KINDS}
    changes: List[dict] = []
    for change in (entry.get("protocol_changes") if isinstance(entry.get("protocol_changes"), list) else []):
        if not isinstance(change, dict):
            continue
        field = str(change.get("field") or "").strip()
        if not field:
            continue
        changes.append({
            "field": field,
            "from": str(change.get("from") or ""),
            "to": str(change.get("to") or ""),
            "note": str(change.get("note") or ""),
        })
    return {
        "provider_id": provider_id,
        "name": str(entry.get("name") or "").strip(),
        "version": version,
        "released_at": str(entry.get("released_at") or "").strip(),
        "summary": str(entry.get("summary") or "").strip(),
        "docs_url": str(entry.get("docs_url") or "").strip(),
        "new_models": new_models,
        "protocol_changes": changes,
        "model_caps": normalize_model_caps(entry.get("model_caps")),
        "parameter_changes": normalize_parameter_changes(entry.get("parameter_changes")),
    }


def load_protocol_updates(force: bool = False) -> Dict[str, List[dict]]:
    """按 provider_id 分组的更新包（按 version 升序）。任何异常都降级为空表。"""
    global _cache, _bundled_max_version
    if _cache is not None and not force:
        return _cache
    if force:
        _bundled_max_version = None
    payload = _read_json(PROTOCOL_UPDATES_FILE)
    grouped: Dict[str, List[dict]] = {}
    if isinstance(payload, dict) and payload.get("format") == UPDATES_FORMAT:
        raw = payload.get("updates")
        for entry in (raw if isinstance(raw, list) else []):
            update = _validate_update(entry)
            if not update:
                continue
            grouped.setdefault(update["provider_id"], []).append(update)
    elif payload is not None:
        logger.warning("[ProtocolUpdates] %s 的 format 不是 %s，已忽略",
                       os.path.basename(PROTOCOL_UPDATES_FILE), UPDATES_FORMAT)
    for items in grouped.values():
        items.sort(key=lambda item: int(item.get("version") or 0))
    _cache = grouped
    return _cache


_bundled_max_version: Optional[int] = None


def bundled_max_version() -> int:
    """随包 protocol_updates.json 里最大的 version 号（只读，进程内缓存）。

    旧版写入用户数据目录的 model_caps_overrides 是不是「历史快照」以它为基准：
    比它小的协议版本已经落后于当前客户端自带的代码表。
    """
    global _bundled_max_version
    if _bundled_max_version is None:
        highest = 0
        for items in load_protocol_updates().values():
            for item in items:
                try:
                    highest = max(highest, int(item.get("version") or 0))
                except (TypeError, ValueError):
                    continue
        _bundled_max_version = highest
    return _bundled_max_version


def updates_for(provider_id: Any, force: bool = False) -> List[dict]:
    key = str(provider_id or "").strip().lower()
    return list(load_protocol_updates(force=force).get(key) or [])


def latest_update(provider_id: Any) -> Optional[dict]:
    items = updates_for(provider_id)
    return items[-1] if items else None


def latest_version(provider_id: Any) -> int:
    latest = latest_update(provider_id)
    return int(latest.get("version") or 0) if latest else 0


def pending_updates(provider_id: Any, current_version: Any) -> List[dict]:
    """当前已应用版本之后还需要合并的更新包（升序）。"""
    try:
        current = int(current_version or 0)
    except (TypeError, ValueError):
        current = 0
    return [item for item in updates_for(provider_id) if int(item.get("version") or 0) > current]


def build_updates_view(providers: List[dict], provider_ids: Optional[List[str]] = None) -> List[dict]:
    """/api/providers/protocol-updates 的 items：只列「有内置更新包」且调用方可见的平台。"""
    allowed = None
    if provider_ids is not None:
        allowed = {str(item or "").strip().lower() for item in provider_ids}
    view: List[dict] = []
    for provider in providers or []:
        if not isinstance(provider, dict):
            continue
        pid = str(provider.get("id") or "").strip().lower()
        if not pid or (allowed is not None and pid not in allowed):
            continue
        latest = latest_update(pid)
        if not latest:
            continue
        current = _safe_version(provider.get("protocol_version"))
        latest_version_value = int(latest.get("version") or 0)
        # 弹窗要展示「这次更新会改哪些参数」：优先列出尚未应用的更新，已是最新时退回最新一条。
        relevant = [item for item in updates_for(pid) if int(item.get("version") or 0) > current] or [latest]
        caps_map: Dict[Tuple[str, str], dict] = {}
        parameter_changes: List[dict] = []
        new_models_view: Dict[str, List[str]] = {kind: [] for kind in MODEL_KINDS}
        protocol_changes_view: List[dict] = []
        for item in relevant:
            for kind in MODEL_KINDS:
                for name in item.get("new_models", {}).get(kind) or []:
                    if name not in new_models_view[kind]:
                        new_models_view[kind].append(name)
            protocol_changes_view.extend(dict(change) for change in (item.get("protocol_changes") or []))
            for cap in item.get("model_caps") or []:
                key = (str(cap.get("model") or "").lower(), str(cap.get("kind") or "image"))
                merged_caps = dict((caps_map.get(key) or {}).get("caps") or {})
                merged_caps.update(cap.get("caps") or {})
                caps_map[key] = {"model": cap.get("model"), "kind": cap.get("kind") or "image", "caps": merged_caps}
            parameter_changes.extend(dict(change) for change in (item.get("parameter_changes") or []))
        view.append({
            "provider_id": pid,
            "name": provider.get("name") or latest.get("name") or pid,
            "current_version": current,
            "latest_version": latest_version_value,
            "available": latest_version_value > current,
            # 跨版本聚合：v2 只带参数覆盖时，v1 的新模型与协议变更不能从弹窗里消失
            "new_models": new_models_view,
            "protocol_changes": protocol_changes_view,
            "model_caps": list(caps_map.values()),
            "parameter_changes": parameter_changes,
            "summary": latest.get("summary") or "",
            "docs_url": latest.get("docs_url") or "",
            "released_at": latest.get("released_at") or "",
        })
    view.sort(key=lambda item: item["provider_id"])
    return view


def _safe_version(value: Any) -> int:
    try:
        return max(0, int(value or 0))
    except (TypeError, ValueError):
        return 0


def _empty_applied() -> Dict[str, Any]:
    return {"added_models": {kind: [] for kind in MODEL_KINDS}, "protocol_changes": [],
            "model_caps": [], "parameter_changes": []}


def apply_updates(provider: dict, updates: List[dict]) -> Tuple[dict, Dict[str, Any]]:
    """把更新包增量合并进 provider 记录，返回 (新记录, applied 摘要)。

    - 模型：追加到用户已有列表末尾、去重；保留用户已有顺序与自定义名（不重排、不覆盖）。
    - 协议字段：只覆盖 PROVIDER_OVERRIDABLE_FIELDS 里且记录本来就有/允许的字段；
      其余字段写进 protocol_fields 留档，不制造未知键。
    - protocol_version 推进到合并过的最大版本。
    """
    merged = json.loads(json.dumps(provider or {}, ensure_ascii=False))
    applied = _empty_applied()
    fields = dict(merged.get("protocol_fields") or {}) if isinstance(merged.get("protocol_fields"), dict) else {}
    overrides = dict(merged.get("model_caps_overrides") or {}) if isinstance(merged.get("model_caps_overrides"), dict) else {}
    # 已存量的旧契约覆盖先清掉：只合并新字段是删不掉 batch 的（实测 batch=[4] 会一直留着），
    # 不清就等于「应用了新版本也还是旧面板」。
    overrides = {
        key: value for key, value in overrides.items()
        if not (isinstance(value, dict) and is_stale_midjourney_image_caps(
            value.get("model") or key, value.get("kind"), value.get("caps")))
    }
    for update in sorted(updates or [], key=lambda item: int(item.get("version") or 0)):
        for kind in MODEL_KINDS:
            target_key = f"{kind}_models"
            existing = merged.get(target_key)
            if not isinstance(existing, list):
                existing = []
            for name in update.get("new_models", {}).get(kind) or []:
                if name in existing:
                    continue
                existing.append(name)
                applied["added_models"][kind].append(name)
            merged[target_key] = existing
        for change in update.get("protocol_changes") or []:
            field = str(change.get("field") or "").strip()
            if not field:
                continue
            fields[field] = change.get("to") or ""
            if field in PROVIDER_OVERRIDABLE_FIELDS and field in merged:
                merged[field] = change.get("to")
            applied["protocol_changes"].append(dict(change))
        # 模型参数覆盖：同一模型跨版本按字段合并（后版本优先），写进 provider.model_caps_overrides
        for cap in update.get("model_caps") or []:
            model = str(cap.get("model") or "").strip()
            if not model:
                continue
            key = model.lower()
            kind = str(cap.get("kind") or "image")
            new_caps = normalize_caps(cap.get("caps"))
            if is_stale_midjourney_image_caps(model, kind, new_caps):
                # 旧契约条目（batch=[4] / 只有 fast）不再写进覆盖，回落到代码表的新契约
                logger.info("[ProtocolUpdates] 跳过旧契约的 midjourney caps（v%s）", update.get("version"))
                continue
            previous = overrides.get(key) if isinstance(overrides.get(key), dict) else {}
            merged_caps = dict(previous.get("caps") or {})
            merged_caps.update(new_caps)
            overrides[key] = {"model": model, "kind": kind, "caps": merged_caps}
            applied["model_caps"].append({"model": model, "kind": kind, "fields": sorted(new_caps)})
        for change in update.get("parameter_changes") or []:
            applied["parameter_changes"].append(dict(change))
        merged["protocol_version"] = int(update.get("version") or 0)
    if fields:
        merged["protocol_fields"] = fields
    if overrides:
        merged["model_caps_overrides"] = overrides
    return merged, applied
