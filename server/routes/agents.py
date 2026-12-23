#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""智能体 / 技能（统一「能力」）路由（契约冻结，前端按此对接）：

    GET  /api/capabilities                -> {capabilities:[{id,kind,name,category,icon,description,
                                                             tags,deliverables,enabled,available}]}
    GET  /api/capabilities/{id}           -> {capability:{...含 input_schema}}
    GET  /api/skills                      -> {skills:[...]}（等价 kind='skill'）
    GET  /api/skills/{id}/export          -> text/markdown（SKILL.md：frontmatter + 正文），Content-Disposition <id>.md
    PATCH /api/skills/{id}                -> body {enabled: bool} 启用/停用，写回 data/skills/<id>.json
                                             -> {ok, skill}；不存在 404
    DELETE /api/skills/{id}               -> 删除 data/skills/<id>.json -> {ok, deleted}；不存在 404、纯内置 400
    POST /api/skills/import               -> body {markdown, overwrite?} 导入 SKILL.md（也兼容旧的 JSON 定义）
    POST /api/skills/import-zip           -> multipart file=.zip, overwrite? 安装技能包（每份 SKILL.md 一个技能）
                                             -> {ok, skill, created}；name 非法 400、已存在未 overwrite 409
    GET  /api/agents                      -> {agents:[...]}（等价 kind='agent'，原字段不变）
    GET  /api/agents/{agent_id}           -> {agent:{...完整定义含 input_schema}}
    POST /api/agents/{agent_id}/run       -> multipart(form-data): file(可多个) + params(JSON 字符串)
                                             -> {run_id, session_id}
    POST /api/conversations/{conversation_id}/capabilities/{id}/run
                                          -> multipart(file 可多个 + params) 
                                             -> {run_id, conversation_id, user_message_id, assistant_message_id}
    GET  /api/agents/runs/{run_id}        -> {run:{run_id,agent_id,status,steps,artifacts,error,
                                                   created_at,updated_at,conversation_id,
                                                   capability_id,capability_name}}
    GET  /api/agents/runs/{run_id}/stream -> SSE（事件体与 /api/agent/run 完全一致）
    GET  /api/agents/runs/{run_id}/files/{name} -> 受控下载产物

运行循环复用 main.py 的 _agent_run_producer（通过 deps 注入），上下文用 FilesRunContext。
会话读写复用 main.py 的 load_conversation / save_conversation（通过 deps 注入，不另造存储）。
"""
from __future__ import annotations

import asyncio
import json
import os
import time
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Body, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, Response, StreamingResponse

from server.agents import catalog, platforms, registry, store
from server.agents.context import FilesRunContext
from server.agents.events import bus
from server.integrations import input_sources
from server.integrations import openclaw_capability
from server.integrations import video_sources
from server.skills import registry as skills_registry
from server.skills import skill_md
from server.skills import github_install
from server.skills import token_store
from server.skills import script_runner
from server.routes.deps import deps

router = APIRouter(prefix="/api")

# 运行中的后台任务强引用，避免被 GC
_TASKS = set()


class _BusQueue:
    """把生产循环塞进 queue 的 SSE 分片转发到事件总线（None 表示结束）。"""

    def __init__(self, run_id: str):
        self.run_id = run_id

    def put_nowait(self, chunk: Any) -> None:
        if chunk is None:
            bus.finish(self.run_id)
        else:
            bus.publish(self.run_id, chunk)


def _producer():
    fn = deps.get("AGENT_RUN_PRODUCER")
    if fn is None:
        raise HTTPException(status_code=500, detail="智能体运行时未初始化")
    return fn


def _sse(event: str, data: Dict[str, Any]) -> str:
    """与 main.py 的 _agent_sse_event 完全一致的 SSE 分片（经 deps 注入，避免循环 import）。"""
    fn = deps.get("AGENT_SSE_EVENT")
    if fn is not None:
        return fn(event, data)
    return "event: %s\ndata: %s\n\n" % (event, json.dumps(data, ensure_ascii=False))


def _capability_backend() -> str:
    """NOVAI_CAPABILITY_BACKEND=openclaw|local，默认 openclaw；local 才走原 Shotpad 循环。"""
    return openclaw_capability.backend_name()


def _has_url_input(payload: Dict[str, Any]) -> bool:
    """普通网页地址，以及报告链接/报告文件与视频链接/视频文件，都算有效输入。"""
    if openclaw_capability.extract_urls(payload):
        return True
    if input_sources.has_reference_input(payload):
        return True
    return video_sources.has_video_refs(payload)


# 这些是运行控制字段，不算「用户填了能力参数」
_CONTROL_KEYS = ("provider", "model", "ms_model", "max_steps", "url", "urls")


def _has_param_input(payload: Dict[str, Any]) -> bool:
    """能力自己的参数（如 userNeeds / brandInfo / videoType）是否填了值。

    有些能力（主图策划 / 详情页策划等）在 sealseek 侧就是「报告链接**或**用户需求」，
    只填需求也应该能跑；这个判断只用来放宽这类能力，不改变需要上传表格的能力。
    """
    for key, value in (payload or {}).items():
        if key in _CONTROL_KEYS:
            continue
        if value not in ("", None, [], {}):
            return True
    return False


def _start_openclaw_task(run_id: str, cap: Dict[str, Any], record: Dict[str, Any],
                         files: List[Dict[str, Any]], params: Dict[str, Any], on_finish=None) -> None:
    """把一次 run 交给 OpenClaw 执行；事件仍走同一事件总线，前端契约不变。"""

    def emit(event: str, data: Dict[str, Any]) -> None:
        bus.publish(run_id, _sse(event, data))

    async def _drive():
        try:
            await openclaw_capability.run(run_id, cap, record, files, params, emit)
        except asyncio.CancelledError:
            store.update_run(run_id, status="aborted", error="运行已取消")
            raise
        except Exception as exc:
            detail = "OpenClaw 能力运行异常：%s: %s" % (type(exc).__name__, exc)
            store.update_run(run_id, status="failed", error=detail, message=detail)
            emit("error", {"message": detail, "code": "openclaw_capability_exception"})
        finally:
            bus.finish(run_id)
            if on_finish is not None:
                try:
                    on_finish()
                except Exception as exc:
                    print("[Agents] run 收尾失败 %s: %s" % (run_id, exc))

    task = asyncio.create_task(_drive())
    _TASKS.add(task)
    task.add_done_callback(_TASKS.discard)


def _decode_params(raw: Optional[str]) -> Dict[str, Any]:
    text = str(raw or "").strip()
    if not text:
        return {}
    try:
        data = json.loads(text)
    except Exception as exc:
        raise HTTPException(status_code=400, detail="params 不是合法 JSON：%s" % exc)
    if not isinstance(data, dict):
        raise HTTPException(status_code=400, detail="params 必须是 JSON 对象")
    return data


def _decode_capability(raw: Optional[str]) -> Dict[str, Any]:
    """可选字段：sealseek 形态的 capability 描述符（type / agentId / skillCode / cardType）。

    缺省 / 非法都当作没带，不阻塞运行；它只用于如实记录这次运行挂的是哪个能力。
    """
    text = str(raw or "").strip()
    if not text:
        return {}
    try:
        data = json.loads(text)
    except Exception:
        return {}
    return data if isinstance(data, dict) else {}


def _get_capability_or_404(capability_id: str):
    cap, kind = catalog.get_capability(capability_id)
    if not cap:
        raise HTTPException(status_code=404, detail="能力不存在")
    return cap, kind


def _ensure_runnable(cap: Dict[str, Any]) -> None:
    if not cap.get("enabled", True):
        raise HTTPException(status_code=400, detail="该能力已停用")
    if not cap.get("available", True):
        raise HTTPException(status_code=400, detail="该能力即将上线，暂不可运行")


def _save_uploads(run_id: str, files: List[UploadFile], contents: List[bytes]) -> List[Dict[str, Any]]:
    folder = store.run_uploads_dir(run_id)
    saved: List[Dict[str, Any]] = []
    used = set()
    for upload, raw in zip(files, contents):
        base = store.safe_filename(upload.filename or "", default="upload")
        name, n = base, 1
        stem, ext = base.rsplit(".", 1) if "." in base else (base, "")
        while name.lower() in used:
            n += 1
            name = "%s-%d%s" % (stem, n, ("." + ext) if ext else "")
        used.add(name.lower())
        path = _safe_join(folder, name)
        with open(path, "wb") as f:
            f.write(raw)
        saved.append({"name": name, "original": upload.filename or name, "size": len(raw)})
    return saved


def _safe_join(folder: str, name: str) -> str:
    import os
    path = os.path.abspath(os.path.join(folder, name))
    if os.path.commonpath([path, os.path.abspath(folder)]) != os.path.abspath(folder):
        raise HTTPException(status_code=400, detail="非法文件名")
    return path


def _build_instruction(agent: Dict[str, Any], files: List[Dict[str, Any]], params: Dict[str, Any]) -> str:
    names = "、".join([str(f.get("name") or "") for f in files]) or "无"
    deliverables = agent.get("deliverables") or []
    deliver_text = "、".join([str(d.get("label") or d.get("name")) for d in deliverables]) or "按技能要求"
    parts = [
        "请使用「%s」完成本次分析。" % agent.get("name"),
        "输入文件：%s。" % names,
        "本次交付物：%s。" % deliver_text,
    ]
    subject = params.get("category") or params.get("product") or params.get("productName") or \
        params.get("targetMarket") or params.get("subject")
    if subject:
        parts.append("分析对象：%s。" % subject)
    if params.get("goal"):
        parts.append("补充要求：%s。" % params.get("goal"))
    parts.append("先调用 read_table 读取真实数据，再严格按技能说明完成分析与交付文件。")
    return "\n".join(parts)


def _user_message_text(cap: Dict[str, Any], files: List[Dict[str, Any]], params: Dict[str, Any]) -> str:
    for key in ("message", "goal", "content"):
        value = params.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    names = "、".join([str(f.get("name") or "") for f in files]) or "无"
    return "使用「%s」分析上传的文件：%s" % (cap.get("name") or cap.get("id"), names)


def _message_status(record: Dict[str, Any]) -> str:
    status = str(record.get("status") or "running")
    return status if status in ("running", "ok", "failed", "aborted") else status


def _steps_for_message(record: Dict[str, Any]) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for step in record.get("steps") or []:
        if not isinstance(step, dict):
            continue
        ok = bool(step.get("ok"))
        summary = str(step.get("description") or "")
        if not ok and step.get("error"):
            summary = ("%s：%s" % (summary, step["error"])) if summary else str(step["error"])
        out.append({
            "index": step.get("index"),
            "tool": str(step.get("tool") or ""),
            "status": "done" if ok else "failed",
            "summary": summary,
        })
    return out


def _artifact_label(record: Dict[str, Any], artifact: Dict[str, Any]) -> str:
    cap, _kind = catalog.get_capability(record.get("capability_id") or record.get("agent_id") or "")
    for item in (cap or {}).get("deliverables") or []:
        if not isinstance(item, dict):
            continue
        if item.get("name") == artifact.get("name") or item.get("kind") == artifact.get("kind"):
            return str(item.get("label") or item.get("name") or "")
    return str(artifact.get("name") or "")


def _artifacts_for_message(record: Dict[str, Any]) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for item in record.get("artifacts") or []:
        if not isinstance(item, dict):
            continue
        out.append({
            "kind": str(item.get("kind") or ""),
            "name": str(item.get("name") or ""),
            "url": str(item.get("url") or ""),
            "label": str(item.get("label") or _artifact_label(record, item)),
        })
    return out


def _assistant_message_fields(record: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "capability_id": record.get("capability_id") or record.get("agent_id") or "",
        "capability_name": record.get("capability_name") or "",
        "run_id": record.get("run_id"),
        "status": _message_status(record),
        "steps": _steps_for_message(record),
        "artifacts": _artifacts_for_message(record),
        "content": str(record.get("message") or ""),
    }


def sync_conversation_message(record: Dict[str, Any]) -> None:
    """把 run 的最新状态写回会话里的助手消息（幂等；非会话 run 直接跳过）。

    复用 main.py 的 load_conversation / save_conversation（经 deps 注入），不另造存储。
    """
    if not isinstance(record, dict):
        return
    conversation_id = str(record.get("conversation_id") or "")
    message_id = str(record.get("assistant_message_id") or "")
    user_id = str(record.get("conversation_user_id") or "")
    if not (conversation_id and message_id and user_id):
        return
    load = deps.get("CONVERSATION_LOAD")
    save = deps.get("CONVERSATION_SAVE")
    if load is None or save is None:
        return
    try:
        conversation = load(user_id, conversation_id)
    except Exception:
        return
    if not isinstance(conversation, dict):
        return
    messages = conversation.get("messages")
    if not isinstance(messages, list):
        return
    fields = _assistant_message_fields(record)
    changed = False
    for message in messages:
        if not isinstance(message, dict) or message.get("id") != message_id:
            continue
        for key, value in fields.items():
            if message.get(key) != value:
                message[key] = value
                changed = True
        break
    if not changed:
        return
    try:
        save(user_id, conversation)
    except Exception as exc:
        print("[Agents] 写回会话消息失败 %s: %s" % (conversation_id, exc))


def _conversation_io():
    load = deps.get("CONVERSATION_LOAD")
    save = deps.get("CONVERSATION_SAVE")
    resolve_user = deps.get("CONVERSATION_USER_ID")
    if load is None or save is None or resolve_user is None:
        raise HTTPException(status_code=500, detail="会话运行时未初始化")
    return load, save, resolve_user


def _resolve_chat(payload: Dict[str, Any]) -> Dict[str, Any]:
    resolve_chat = deps.get("AGENT_RESOLVE_CHAT")
    if resolve_chat is None:
        raise HTTPException(status_code=500, detail="智能体运行时未初始化")
    provider = str(payload.get("provider") or "").strip()
    model = str(payload.get("model") or "").strip()
    ms_model = str(payload.get("ms_model") or "").strip()
    return resolve_chat(provider, model, ms_model)


def _build_run_request(cap: Dict[str, Any], record: Dict[str, Any], files: List[Dict[str, Any]],
                       payload: Dict[str, Any], chat: Dict[str, Any]) -> Dict[str, Any]:
    ctx = FilesRunContext(record, cap, files, payload)
    normalize_focus = deps.get("AGENT_RUN_NORMALIZE_FOCUS")
    focus = normalize_focus(None) if normalize_focus else {}
    cap_steps = int(deps.get("AGENT_RUN_MAX_STEPS_CAP") or 24)
    # 缺省 / 0 / 负数 = 不限步数（默认）；正数仍生效并收敛到上限，与 /api/agent/run 同一口径
    try:
        max_steps = int(payload.get("max_steps") or 0)
    except (TypeError, ValueError):
        max_steps = 0
    max_steps = min(max_steps, cap_steps) if max_steps > 0 else 0
    return {
        "context": ctx,
        "canvas_id": "",
        "instruction": _build_instruction(cap, files, payload),
        "focus": focus,
        "history": [],
        "chat": chat,
        "max_steps": max_steps,
        "mode": "run",
        "approved_steps": [],
        "image_provider": "",
        "image_model": "",
        "use_thread": False,
    }


def _start_run_task(run_id: str, req: Dict[str, Any], on_finish=None) -> None:
    producer = _producer()

    async def _drive():
        try:
            await producer(req, _BusQueue(run_id))
        except asyncio.CancelledError:
            store.update_run(run_id, status="aborted", error="运行已取消")
            bus.finish(run_id)
            raise
        except Exception as exc:
            store.update_run(run_id, status="failed", error="%s: %s" % (type(exc).__name__, exc))
            bus.finish(run_id)
        finally:
            if on_finish is not None:
                try:
                    on_finish()
                except Exception as exc:
                    print("[Agents] run 收尾失败 %s: %s" % (run_id, exc))

    task = asyncio.create_task(_drive())
    _TASKS.add(task)
    task.add_done_callback(_TASKS.discard)


# --- 统一能力目录 ---

@router.get("/capabilities")
async def capabilities_list():
    return {"capabilities": catalog.list_capabilities()}


# 这两个固定段必须先于 /capabilities/{capability_id} 注册，否则会被当成能力 id
@router.get("/capabilities/platforms")
async def capabilities_platforms():
    return {"platforms": platforms.list_platforms()}


@router.get("/capabilities/suggestions")
async def capabilities_suggestions():
    return {"suggestions": catalog.list_suggestions()}


@router.get("/capabilities/{capability_id}")
async def capability_get(capability_id: str):
    cap, kind = _get_capability_or_404(capability_id)
    return {"capability": catalog.capability_detail(cap, kind)}


@router.get("/skills")
async def skills_list():
    counts = store.usage_counts()
    return {"skills": [skills_registry.public_skill(s, kind="skill", usage_count=counts.get(str(s.get("id")), 0))
                       for s in catalog.list_skills()]}


# ---------------------------------------------------------------------------
# SKILL.md（Agent Skills 开放规范）：导出 / 导入
# ---------------------------------------------------------------------------

_SKILL_METADATA_KEYS = ("display_name", "category", "icon", "tags", "platforms", "scenarios",
                        "usage_instruction", "deliverables", "input_schema", "enabled",
                        "skill_type", "source_skill_code")


def _raw_skill_json(skill_id: str) -> Dict[str, Any]:
    """读 data/skills/<id>.json 原文：导出时把导入时附带的 license/metadata/allowed-tools 一起带走。"""
    folder = skills_registry.skills_dir()
    path = os.path.join(folder, "%s.json" % skill_id)
    if not os.path.isfile(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except Exception:
        return {}
    return data if isinstance(data, dict) else {}


def _skill_md_metadata(skill: Dict[str, Any], raw: Dict[str, Any]) -> Dict[str, Any]:
    """导出用的 metadata：规范字段之外的技能信息都塞这里（导入时可原样还原）。"""
    metadata: Dict[str, Any] = {}
    if isinstance(raw.get("metadata"), dict):
        metadata.update(raw["metadata"])
    display = str(skill.get("name") or "").strip()
    if display and display != str(skill.get("id") or ""):
        metadata.setdefault("display_name", display)
    for key in ("category", "icon", "usage_instruction", "source_skill_code", "skill_type"):
        value = str(skill.get(key) or "").strip()
        if value:
            metadata.setdefault(key, value)
    for key in ("tags", "platforms", "scenarios"):
        value = skill.get(key) or []
        if isinstance(value, list) and value:
            metadata.setdefault(key, [str(item) for item in value])
    for key in ("deliverables", "input_schema"):
        value = skill.get(key)
        if value:
            metadata.setdefault(key, json.dumps(value, ensure_ascii=False))
    metadata.setdefault("enabled", "true" if skill.get("enabled", True) else "false")
    return metadata


@router.get("/skills/{skill_id}/export")
async def skills_export_md(skill_id: str):
    """按 Agent Skills 规范导出 SKILL.md（frontmatter + 正文），文件名 <id>.md。"""
    skill = skills_registry.get_skill(skill_id)
    if not skill:
        raise HTTPException(status_code=404, detail="技能不存在：%s" % (skill_id or "<空>"))
    raw = _raw_skill_json(str(skill.get("id") or skill_id))
    markdown = skill_md.serialize_skill_md({
        "id": skill.get("id"),
        "description": skill.get("description") or "",
        "license": raw.get("license") or skill.get("license") or "",
        "compatibility": raw.get("compatibility") or skill.get("compatibility") or "",
        "metadata": _skill_md_metadata(skill, raw),
        "allowed_tools": raw.get("allowed_tools") or skill.get("allowed_tools") or [],
        "skill_prompt": skill.get("skill_prompt") or "",
    })
    filename = "%s.md" % (skill.get("id") or skill_id)
    return Response(content=markdown, media_type="text/markdown; charset=utf-8",
                    headers={"Content-Disposition": 'attachment; filename="%s"' % filename})


def _github_token_state() -> Dict[str, Any]:
    """令牌状态（任何响应都不带明文）：configured / source / masked。"""
    return token_store.public_state()


# 这组固定段必须先于 /skills/{skill_id} 注册，否则 DELETE 会被当成删技能
@router.get("/skills/github-token")
async def skills_github_token_get():
    return _github_token_state()


@router.put("/skills/github-token")
async def skills_github_token_save(data: Dict[str, Any] = Body(...)):
    """保存令牌：先本地校验，再用 /rate_limit 只读验证；网络失败也照样保存。"""
    try:
        token = token_store.validate_token((data or {}).get("token"))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    info = None
    warning = ""
    try:
        info = await asyncio.to_thread(github_install.check_token, token)
    except github_install.GitHubSkillError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc))
    except Exception as exc:
        warning = "已保存，但验证时出错：%s: %s" % (type(exc).__name__, exc)
    if not isinstance(info, dict):
        info = None
    verified = info is not None
    token_store.save_token(token)
    state = _github_token_state()
    state.update({
        "saved": True,
        "verified": verified,
        "limit": (info or {}).get("limit"),
        "remaining": (info or {}).get("remaining"),
    })
    if not verified:
        state["message"] = warning or ("已保存，但没能连上 GitHub 验证（可能没网或被代理拦截）；"
                                       "先按未验证存下，安装技能时会用到")
    return state


@router.delete("/skills/github-token")
async def skills_github_token_clear():
    had_saved = bool(token_store.saved_token())
    token_store.clear_token()
    state = _github_token_state()
    if state["source"] == "env":
        state["message"] = "环境变量优先（NOVAI_GITHUB_TOKEN / GITHUB_TOKEN），界面无法清除"
    elif had_saved:
        state["message"] = "已清除后台保存的令牌"
    else:
        state["message"] = "后台本来没有保存令牌"
    return state


@router.get("/skills/github-relay")
async def skills_github_relay_get():
    """令牌中转状态（不含明文密钥）。"""
    return token_store.relay_state()


@router.put("/skills/github-relay")
async def skills_github_relay_save(data: Dict[str, Any] = Body(...)):
    """保存中转地址：只存地址和可选密钥，令牌留在中转服务上。"""
    payload = data or {}
    secret = payload.get("secret") if "secret" in payload else None
    try:
        state = token_store.save_relay(payload.get("url"), secret)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    state["saved"] = True
    if token_store.relay_source() == "env":
        state["message"] = "环境变量优先（NOVAI_GITHUB_RELAY），已保存的地址暂不生效"
    return state


@router.delete("/skills/github-relay")
async def skills_github_relay_clear():
    had_saved = bool(token_store.saved_relay_url())
    token_store.clear_relay()
    state = token_store.relay_state()
    if state["configured"] and token_store.relay_source() == "env":
        state["message"] = "环境变量优先（NOVAI_GITHUB_RELAY / NOVAI_GITHUB_RELAY_TOKEN），界面无法清除"
    elif had_saved:
        state["message"] = "已清除后台保存的中转配置"
    else:
        state["message"] = "后台本来没有中转配置"
    return state


def _skill_file_path(skill_id: str) -> str:
    folder = os.path.abspath(skills_registry.skills_dir())
    path = os.path.abspath(os.path.join(folder, "%s.json" % skill_id))
    if not path.startswith(folder + os.sep):        # 防路径穿越（id 来自注册表，这里再兜一层）
        raise HTTPException(status_code=400, detail="非法的技能名")
    return path


@router.patch("/skills/{skill_id}")
async def skills_update(skill_id: str, data: Dict[str, Any] = Body(...)):
    """启用 / 停用：把合并后的技能连同 enabled 写回 data/skills/<id>.json。"""
    skill = skills_registry.get_skill(skill_id)
    if not skill:
        raise HTTPException(status_code=404, detail="技能不存在：%s" % (skill_id or "<空>"))
    enabled = (data or {}).get("enabled")
    if not isinstance(enabled, bool):
        raise HTTPException(status_code=400, detail="enabled 必须是布尔值")
    definition = dict(_raw_skill_json(str(skill.get("id") or skill_id)))
    definition.update(skill)                        # 合并后定义覆盖原文，导出用的 license/metadata 等额外字段保留
    definition["enabled"] = enabled
    _write_skill_definition(definition)
    saved = skills_registry.get_skill(skill_id) or definition
    counts = store.usage_counts()
    return {"ok": True, "skill": skills_registry.public_skill(
        saved, kind="skill", usage_count=counts.get(str(saved.get("id")), 0))}


@router.delete("/skills/{skill_id}")
async def skills_delete(skill_id: str):
    """删除用户技能；随安装包分发的内置技能包只能停用，不能删。"""
    skill = skills_registry.get_skill(skill_id)
    if not skill:
        raise HTTPException(status_code=404, detail="技能不存在：%s" % (skill_id or "<空>"))
    if skill.get("builtin_pack"):
        raise HTTPException(status_code=400, detail="内置技能不能删除（可以停用）")
    path = _skill_file_path(str(skill.get("id") or skill_id))
    if not os.path.isfile(path):
        raise HTTPException(status_code=400, detail="内置技能不能删除")
    os.remove(path)
    return {"ok": True, "deleted": True}


def _skill_md_json_meta(metadata: Dict[str, Any], key: str, fallback: Any) -> Any:
    """metadata 里以 JSON 字符串存的复杂字段（input_schema / deliverables）还原。"""
    value = metadata.get(key)
    if value is None or value == "":
        return fallback
    if isinstance(value, (dict, list)):
        return value
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
        except Exception:
            return fallback
        return parsed if isinstance(parsed, type(fallback)) else fallback
    return fallback


def _skill_md_to_definition(parsed: Dict[str, Any], default_enabled: bool = False) -> Dict[str, Any]:
    """把 parse_skill_md 的结果落成 data/skills 里的技能定义（id = name）。

    默认**不启用**（2026-11-19 安全加固）：导入后要用户在「设置 → 技能」手动打开开关，
    否则外部仓库进来的提示词会立刻进画布助手。SKILL.md 的 metadata.enabled 可显式覆盖；
    覆盖已有技能时由调用方把原有状态传进 default_enabled，避免一次重导入把启用状态改掉。
    """
    metadata = parsed.get("metadata") if isinstance(parsed.get("metadata"), dict) else {}
    name = str(parsed.get("name") or "").strip()

    def meta_text(key: str, default: str = "") -> str:
        value = metadata.get(key)
        if value is None:
            return default
        text = str(value).strip()
        return text or default

    tags = metadata.get("tags") if isinstance(metadata.get("tags"), list) else []
    platforms = metadata.get("platforms") if isinstance(metadata.get("platforms"), list) else []
    scenarios = metadata.get("scenarios") if isinstance(metadata.get("scenarios"), list) else []
    schema = _skill_md_json_meta(metadata, "input_schema", {"files": [], "params": []})
    deliverables = _skill_md_json_meta(metadata, "deliverables", [])
    if not isinstance(schema, dict):
        schema = {"files": [], "params": []}
    deliverables = [item for item in deliverables if isinstance(item, dict)] if isinstance(deliverables, list) else []
    if "enabled" in metadata:
        enabled_raw = metadata.get("enabled")
        enabled = str(enabled_raw).strip().lower() not in ("false", "0", "no", "off", "")
    else:
        enabled = bool(default_enabled)
    return {
        "id": name,
        "name": meta_text("display_name", name),
        "category": meta_text("category", "我的技能"),
        "icon": meta_text("icon", ""),
        "description": parsed.get("description") or "",
        "tags": [str(item) for item in tags if str(item or "").strip()],
        "platforms": [str(item) for item in platforms if str(item or "").strip()],
        "scenarios": [str(item) for item in scenarios if str(item or "").strip()],
        "usage_instruction": meta_text("usage_instruction", ""),
        "source_skill_code": meta_text("source_skill_code", ""),
        "input_schema": schema,
        "deliverables": deliverables,
        "skill_prompt": parsed.get("body") or "",
        "enabled": enabled,
        "available": True,
        "skill_type": "mine",
        "license": parsed.get("license") or "",
        "compatibility": parsed.get("compatibility") or "",
        "metadata": metadata,
        "allowed_tools": list(parsed.get("allowed_tools") or []),
    }


def _write_skill_definition(skill: Dict[str, Any]) -> str:
    folder = os.path.abspath(skills_registry.skills_dir())
    os.makedirs(folder, exist_ok=True)
    path = os.path.abspath(os.path.join(folder, "%s.json" % skill["id"]))
    if not path.startswith(folder + os.sep):        # 防路径穿越（name 已限制字符，这里再兜一层）
        raise HTTPException(status_code=400, detail="非法的技能名")
    tmp = "%s.tmp" % path
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(skill, fh, ensure_ascii=False, indent=2)
    os.replace(tmp, path)
    return path


@router.post("/skills/import")
async def skills_import(data: Dict[str, Any] = Body(...)):
    """导入技能：传 markdown（SKILL.md）按开放规范解析；否则按旧的 JSON 定义导入。"""
    markdown = data.get("markdown") if isinstance(data, dict) else None
    if markdown is not None:
        return _import_skill_md(markdown, bool(data.get("overwrite")))
    try:
        skill, created = skills_registry.import_skill(data)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"skill": skills_registry.public_skill(skill, kind="skill"), "created": created}


@router.post("/skills/import-github")
async def skills_import_github(data: Dict[str, Any] = Body(...)):
    """下载并校验 GitHub 技能整包（SKILL.md + 同目录 references/scripts/assets），不执行仓库内容。"""
    try:
        fetched = await asyncio.to_thread(
            github_install.fetch_skill_bundle,
            str(data.get("url") or ""),
            path=str(data.get("path") or ""),
            ref=str(data.get("ref") or ""),
        )
    except github_install.GitHubSkillError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc))
    installed = _import_skill_md(fetched["markdown"], bool(data.get("overwrite")))
    files: List[str] = []
    scripts: List[str] = []
    errors: List[Dict[str, Any]] = []
    try:
        package = await asyncio.to_thread(script_runner.save_package, installed["skill"]["id"],
                                          fetched.get("files") or {}, fetched.get("path") or "",
                                          str(fetched.get("source_url") or ""))
        files = list(package.get("files") or [])
        scripts = list(package.get("scripts") or [])
    except Exception as exc:                 # 技能本身已装好；包文件落盘失败只影响 references / 脚本
        errors.append({"path": str(fetched.get("path") or ""),
                       "error": "技能已安装，但包内文件保存失败：%s" % exc})
    return {
        "ok": True,
        "skill": installed["skill"],
        "created": installed["created"],
        "repository": fetched["repository"],
        "ref": fetched["ref"],
        "path": fetched["path"],
        "source_url": fetched["source_url"],
        "files": files,
        "scripts": scripts,
        "total_bytes": int(fetched.get("total_bytes") or 0),
        "files_error": str(fetched.get("files_error") or ""),
        "errors": errors,
    }


MAX_SKILL_ZIP_BYTES = 10 * 1024 * 1024      # 默认值；实际用 redskill_install.max_bundle_bytes()（可配）
MAX_SKILLS_PER_ZIP = 20


@router.post("/skills/import-zip")
async def skills_import_zip(file: UploadFile = File(...), overwrite: str = Form("")):
    """上传 .zip 技能包安装（画布助手里「安装技能包」用）。

    包里每一份 SKILL.md（最多 3 层目录、最多 20 个）各装成一个技能；它旁边 references/ 下的 .md 内联成附录
    （Shotpad 技能只有一段正文，和 RedSkill 安装同一套处理）。完整包文件另存到 skills_dir/<技能id>/，
    安装时不执行任何脚本；之后助手要跑包内脚本走 run_skill_script，每次都先出确认卡等用户点执行。
    解压安全校验（绝对路径 / .. / 符号链接 / 解压后超过 20MB）复用 redskill_install。
    已有同名技能且没带 overwrite 时不覆盖，放进 conflicts 让前端问用户。"""
    from server.skills import redskill_install as rs

    zip_limit = rs.max_bundle_bytes()
    raw = await file.read(zip_limit + 1)
    if len(raw) > zip_limit:
        raise HTTPException(status_code=413, detail=(
            "技能包 %d 字节（%s），超过上限 %d 字节（%s；这是安全上限，不是内容上限；"
            "可用环境变量 NOVAI_SKILL_MAX_BUNDLE_BYTES 调整）"
            % (len(raw), rs._human_size(len(raw)), zip_limit, rs._human_size(zip_limit))))
    if not raw:
        raise HTTPException(status_code=400, detail="上传的技能包是空文件")
    try:
        files = await asyncio.to_thread(rs._read_bundle, raw)
    except rs.RedSkillError as exc:
        message = str(exc).replace("下载到的不是有效的 zip 包", "上传的文件不是有效的 zip 压缩包")
        raise HTTPException(status_code=400 if exc.status_code >= 500 else exc.status_code, detail=message)
    candidates = sorted(
        name for name in files
        if name.rsplit("/", 1)[-1].lower() == "skill.md" and len(name.split("/")) - 1 <= rs.MAX_SKILL_DEPTH)
    if not candidates:
        listing = "、".join(sorted(files)[:6]) or "（空包）"
        raise HTTPException(status_code=422, detail="压缩包里没有找到 SKILL.md（技能包至少要有一份 SKILL.md）；包内文件：%s" % listing)
    ow = str(overwrite or "").strip().lower() in ("1", "true", "yes", "on")
    installed: List[Dict[str, Any]] = []
    conflicts: List[Dict[str, Any]] = []
    errors: List[Dict[str, Any]] = []
    for path in candidates[:MAX_SKILLS_PER_ZIP]:
        try:
            markdown = rs._build_markdown(files, path)
        except rs.RedSkillError as exc:
            errors.append({"path": path, "error": str(exc)})
            continue
        # 包里带脚本：正文末尾附上脚本清单，助手才知道能用 run_skill_script 跑（每次运行前用户确认）
        prefix = path.rsplit("/", 1)[0] + "/" if "/" in path else ""
        pkg_scripts = sorted(
            name[len(prefix):] for name in files
            if name.startswith(prefix) and not name[len(prefix):].startswith("__MACOSX/")
            and os.path.splitext(name)[1].lower() in script_runner.SCRIPT_EXTS)
        appendix = script_runner.scripts_appendix({
            "scripts": pkg_scripts,
            "requirements": "requirements.txt" if (prefix + "requirements.txt") in files else ""})
        if appendix:
            markdown = markdown.rstrip() + appendix + "\n"
        try:
            result = _import_skill_md(markdown, ow)
        except HTTPException as exc:
            if exc.status_code == 409:
                name = ""
                try:
                    name = str(skill_md.parse_skill_md(markdown).get("name") or "")
                except Exception:
                    pass
                conflicts.append({"path": path, "name": name, "error": str(exc.detail)})
            else:
                errors.append({"path": path, "error": str(exc.detail)})
            continue
        package = {}
        try:
            package = await asyncio.to_thread(script_runner.save_package, result["skill"]["id"], files, path,
                                              str(file.filename or ""))
        except Exception as exc:                 # 技能本身已装好；包文件落盘失败只影响脚本
            errors.append({"path": path, "error": "技能已安装，但包内文件保存失败：%s" % exc})
        installed.append({"path": path, "skill": result["skill"], "created": result["created"],
                          "scripts": list(package.get("scripts") or [])})
    if not installed and not conflicts:
        raise HTTPException(status_code=422, detail="；".join("%s：%s" % (e["path"], e["error"]) for e in errors) or "技能包安装失败")
    return {
        "ok": bool(installed),
        "installed": installed,
        "conflicts": conflicts,
        "errors": errors,
        "skipped": max(0, len(candidates) - MAX_SKILLS_PER_ZIP),
        "file_name": str(file.filename or ""),
    }


def _import_skill_md(markdown: Any, overwrite: bool) -> Dict[str, Any]:
    if not isinstance(markdown, str) or not markdown.strip():
        raise HTTPException(status_code=400, detail="markdown 不能为空（要导入的 SKILL.md 文本）")
    if not overwrite and len(markdown.encode("utf-8")) > skill_md.MAX_MARKDOWN_BYTES:
        raise HTTPException(status_code=400, detail="markdown 超过 1MB 上限")
    try:
        parsed = skill_md.parse_skill_md(markdown)
    except skill_md.SkillMdError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    name = str(parsed.get("name") or "")
    existing = skills_registry.get_skill(name)
    if existing and not overwrite:
        raise HTTPException(status_code=409,
                            detail="技能已存在：%s（需要 overwrite: true 才能覆盖）" % name)
    skill = _skill_md_to_definition(
        parsed,
        default_enabled=bool(existing.get("enabled", False)) if existing else False,
    )
    _write_skill_definition(skill)
    saved = skills_registry.get_skill(name) or skill
    return {"ok": True, "skill": skills_registry.public_skill(saved, kind="skill"),
            "created": existing is None}


# --- 目录：列表 / 详情 ---

@router.get("/agents")
async def agents_list():
    # skills 目录里已登记的 id（关键词找钱 / 优势找钱）不再出现在智能体目录
    return {"agents": [registry.public_agent(a) for a in catalog.list_agents()]}


# --- 运行记录（必须先于 /agents/{agent_id} 注册，避免被通用段吞掉） ---

@router.get("/agents/runs/{run_id}")
async def agent_run_get(run_id: str):
    record = store.load_run(run_id)
    if not record:
        raise HTTPException(status_code=404, detail="运行记录不存在")
    sync_conversation_message(record)
    return {"run": store.public_run(record)}


@router.get("/agents/runs/{run_id}/stream")
async def agent_run_stream(run_id: str):
    if not store.load_run(run_id):
        raise HTTPException(status_code=404, detail="运行记录不存在")
    headers = {"Cache-Control": "no-cache", "Connection": "keep-alive", "X-Accel-Buffering": "no"}
    return StreamingResponse(bus.subscribe(run_id), media_type="text/event-stream", headers=headers)


@router.get("/agents/runs/{run_id}/files/{name}")
async def agent_run_file(run_id: str, name: str):
    path = store.is_safe_output_path(run_id, name)
    if not path:
        raise HTTPException(status_code=404, detail="产物不存在")
    return FileResponse(path, filename=store.safe_filename(name))


# --- 详情 ---

@router.get("/agents/{agent_id}")
async def agent_get(agent_id: str):
    cap, _kind = catalog.get_capability(agent_id)
    if not cap:
        raise HTTPException(status_code=404, detail="智能体不存在")
    return {"agent": cap}


# --- 运行（老契约：不需要会话，原样保留） ---

@router.post("/agents/{agent_id}/run")
async def agent_run_start(agent_id: str,
                          file: List[UploadFile] = File(default=[]),
                          params: str = Form("{}")):
    cap, kind = _get_capability_or_404(agent_id)
    _ensure_runnable(cap)
    payload = _decode_params(params)
    if not file and not _has_url_input(payload):
        # 需要上传文件的的能力仍必须给文件；其余能力（报告链接或用户需求二选一）允许只用参数跑
        if catalog.required_files(cap) or not _has_param_input(payload):
            raise HTTPException(status_code=400,
                                detail="请至少上传一个输入文件（表格 / 图片 / 视频），"
                                       "或提供网址、报告链接、视频链接、能力参数")
    backend = _capability_backend()
    # OpenClaw 后端不需要 Shotpad 侧的对话模型；local 后端才解析（挑不出会 400，不静默兜底）
    chat = _resolve_chat(payload) if backend == "local" else {"provider": "openclaw", "model": ""}

    contents = []
    for upload in file:
        contents.append(await upload.read())

    session_id = store.new_session_id()
    record = store.create_run(cap["id"], session_id, files=[], params=payload,
                              provider=chat.get("provider") or "", model=chat.get("model") or "",
                              capability_id=cap["id"], capability_name=cap.get("name") or "",
                              capability_kind=kind)
    run_id = record["run_id"]
    saved = _save_uploads(run_id, file, contents)
    store.update_run(run_id, files=saved)
    record["files"] = saved

    if backend == "openclaw":
        _start_openclaw_task(run_id, cap, record, saved, payload)
    else:
        req = _build_run_request(cap, record, saved, payload, chat)
        _start_run_task(run_id, req, on_finish=lambda: sync_conversation_message(store.load_run(run_id) or {}))
    return {"run_id": run_id, "session_id": session_id}


# --- 会话作用域运行：能力在对话里跑，结果写回会话 ---

@router.post("/conversations/{conversation_id}/capabilities/{capability_id}/run")
async def conversation_capability_run(conversation_id: str, capability_id: str, request: Request,
                                      file: List[UploadFile] = File(default=[]),
                                      params: str = Form("{}"),
                                      capability: str = Form(""),
                                      x_user_id: str = Header(default="")):
    cap, kind = _get_capability_or_404(capability_id)
    _ensure_runnable(cap)
    payload = _decode_params(params)
    descriptor = _decode_capability(capability)
    if catalog.required_files(cap) and not file and not _has_url_input(payload):
        raise HTTPException(status_code=400, detail="请至少上传一个输入文件（表格 / 图片 / 视频），或提供网址、报告链接、视频链接")
    backend = _capability_backend()
    chat = _resolve_chat(payload) if backend == "local" else {"provider": "openclaw", "model": ""}
    load_conversation, save_conversation, resolve_user = _conversation_io()
    user_id = resolve_user(x_user_id, request)
    conversation = load_conversation(user_id, conversation_id)

    contents = []
    for upload in file:
        contents.append(await upload.read())

    session_id = store.new_session_id()
    record = store.create_run(cap["id"], session_id, files=[], params=payload,
                              provider=chat.get("provider") or "", model=chat.get("model") or "",
                              conversation_id=conversation_id, capability_id=cap["id"],
                              capability_name=cap.get("name") or "", capability_kind=kind,
                              conversation_user_id=user_id)
    run_id = record["run_id"]
    saved = _save_uploads(run_id, file, contents)
    store.update_run(run_id, files=saved)
    record["files"] = saved

    now = int(time.time() * 1000)
    attachments = [{"name": f.get("name"), "original": f.get("original"), "size": f.get("size")}
                   for f in saved]
    user_message = {
        "id": store.new_message_id(),
        "role": "user",
        "content": _user_message_text(cap, saved, payload),
        "attachments": attachments,
        "capability_id": cap["id"],
        "capability_name": cap.get("name") or "",
        "created_at": now,
    }
    # 可选：如前端带了 sealseek 形态的 capability 描述符，就原样留档（刷新后仍能对上挂的是哪个能力）
    if descriptor:
        user_message["capability"] = descriptor
    assistant_message = {
        "id": store.new_message_id(),
        "role": "assistant",
        "type": "capability",
        "capability_id": cap["id"],
        "capability_name": cap.get("name") or "",
        "run_id": run_id,
        "status": "running",
        "steps": [],
        "artifacts": [],
        "content": "",
        "created_at": now,
    }
    messages = conversation.get("messages")
    if not isinstance(messages, list):
        messages = []
        conversation["messages"] = messages
    if not messages:
        conversation["title"] = (cap.get("name") or "新对话")[:80]
    messages.append(user_message)
    messages.append(assistant_message)
    conversation["updated_at"] = now
    save_conversation(user_id, conversation)
    store.update_run(run_id, assistant_message_id=assistant_message["id"])

    if backend == "openclaw":
        _start_openclaw_task(run_id, cap, record, saved, payload,
                             on_finish=lambda: sync_conversation_message(store.load_run(run_id) or {}))
    else:
        req = _build_run_request(cap, record, saved, payload, chat)
        _start_run_task(run_id, req, on_finish=lambda: sync_conversation_message(store.load_run(run_id) or {}))
    return {
        "run_id": run_id,
        "conversation_id": conversation_id,
        "user_message_id": user_message["id"],
        "assistant_message_id": assistant_message["id"],
    }
