/**
 * 自定义协议 novai://share/<token> 的前端接收端（Electron 壳）。
 *
 * 链路：系统 → desktop/main.js（open-url / second-instance / 首启 argv）→
 *       preload 的 window.NOVAI_DEEP_LINK → 这里 → 打开云端分享。
 *
 * 「打开云端分享」的客户端接入还在并行开发：
 *   · 如果那边提供了 window.__NOVAI_OPEN_CLOUD_SHARE__(token)，优先调用它；
 *   · 否则尝试 GET /api/cloud/share/<token>（接口就绪后无需改本文件）；
 *   · 接口还没有（404）时广播 novai:open-cloud-share 事件并给可读提示，不崩。
 *
 * 去重：主进程给每个意图分配自增 id，事件 + 启动补取可能拿到同一条，按 id 忽略重复。
 */
import { openCloudLogin, toast } from './store.js';

const TOKEN_RE = /^[0-9a-f]{32}$/;
let initialized = false;

/** 协作邀请码：10 位易读字符；也接受整条 novai://collab/<code>。 */
export function normalizeCollabCode(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const deep = /novai:(?:\/\/)?collab\/([0-9A-Za-z]{10})/i.exec(raw);
    if (deep) return deep[1].toUpperCase();
    return /^[0-9A-Za-z]{10}$/.test(raw) ? raw.toUpperCase() : '';
}

/** 加入协作邀请：成功时广播 novai:open-collab-invite（App.vue 负责打开新画布）。 */
export async function openCollabInvite(code) {
    const normalized = normalizeCollabCode(code);
    if (!normalized) {
        toast('邀请码格式不对，请重新复制邀请链接', { danger: true, duration: 5000 });
        return false;
    }
    let response = null;
    try {
        response = await fetch('/api/cloud/collab/join', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ code: normalized }),
            cache: 'no-store',
        });
    } catch (err) {
        toast('连不上后端，暂时加入不了协作', { danger: true, duration: 6000 });
        return false;
    }
    let data = null;
    try { data = await response.json(); } catch (_) { data = null; }
    if (response.ok) {
        const canvasId = String((data && (data.canvas_id || data.canvasId)) || '');
        if (!canvasId) {
            toast('已加入协作，但没拿到画布，请到画布列表看看', { danger: true, duration: 5000 });
            return false;
        }
        window.dispatchEvent(new CustomEvent('novai:open-collab-invite', {
            detail: { canvasId: canvasId, room: (data && data.room) || null, role: String((data && data.role) || ''), code: normalized },
        }));
        toast('已加入协作，正在打开画布');
        return true;
    }
    const detail = String((data && (data.detail || data.message)) || '');
    if (response.status === 401) {
        toast('请先登录 Shotpad 账号，再加入协作', { danger: true, duration: 6000 });
        openCloudLogin();
        return false;
    }
    if (response.status === 404 || response.status === 410) {
        toast('邀请已过期或被撤销', { danger: true, duration: 6000 });
        return true;
    }
    if (response.status === 403) {
        toast(detail || '你已被移出协作', { danger: true, duration: 6000 });
        return true;
    }
    if (response.status === 409) {
        toast(detail || '对方已结束协作', { danger: true, duration: 6000 });
        return true;
    }
    toast('加入协作失败（后端返回 ' + response.status + '）', { danger: true, duration: 6000 });
    return false;
}

/** 打开一个云端分享 token；返回是否成功发起（接口未就绪时返回 false 但已提示）。 */
export async function openShareToken(token) {
    const normalized = String(token || '').trim().toLowerCase();
    if (!TOKEN_RE.test(normalized)) return false;

    const hook = window.__NOVAI_OPEN_CLOUD_SHARE__;
    if (typeof hook === 'function') {
        try {
            await hook(normalized);
            return true;
        } catch (err) {
            toast('打开分享失败：' + (err && err.message ? err.message : '未知错误'), { danger: true, duration: 6000 });
            return false;
        }
    }

    let response = null;
    try {
        response = await fetch('/api/cloud/share/' + encodeURIComponent(normalized), {
            headers: { Accept: 'application/json' },
            cache: 'no-store',
        });
    } catch (err) {
        toast('连不上后端，暂时打不开分享链接', { danger: true, duration: 6000 });
        return false;
    }

    if (response.ok) {
        let data = null;
        try { data = await response.json(); } catch (_) { data = null; }
        window.dispatchEvent(new CustomEvent('novai:open-cloud-share', { detail: { token: normalized, data } }));
        if (!data) toast('分享已收到，但内容为空或格式不对', { danger: true, duration: 5000 });
        return true;
    }

    if (response.status === 404 || response.status === 410) {
        let data = null;
        try { data = await response.json(); } catch (_) { data = null; }
        window.dispatchEvent(new CustomEvent('novai:open-cloud-share', { detail: { token: normalized, data } }));
        toast(data?.detail || '这个分享链接无效，或者已经过期/被撤销了', { danger: true, duration: 6000 });
        return true;
    }

    if (response.status === 401) {
        toast('请先登录 Shotpad 账号，再打开云端分享', { danger: true, duration: 6000 });
        return false;
    }
    toast('打不开分享链接（后端返回 ' + response.status + '）', { danger: true, duration: 6000 });
    return false;
}

/** 挂上桌面壳的 deep link 通道；网页版 / 旧壳没有 window.NOVAI_DEEP_LINK 时什么都不做。 */
export function initDeepLink() {
    if (initialized || typeof window === 'undefined') return () => {};
    const bridge = window.NOVAI_DEEP_LINK;
    if (!bridge) return () => {};
    initialized = true;
    const seenIds = new Set();
    const handle = (intent) => {
        if (!intent) return;
        if (intent.id !== undefined && intent.id !== null) {
            if (seenIds.has(intent.id)) return;
            seenIds.add(intent.id);
        }
        if (intent.type === 'share' && intent.token) { void openShareToken(intent.token); return; }
        if (intent.type === 'collab') { void openCollabInvite(intent.code || intent.token || ''); }
    };
    // preload 的 forwardSourceEvent 会把主进程投递原样派发成 window 事件；collab 意图走这里（桥上只放行 share）
    const onDomEvent = (event) => handle(event && event.detail);
    try { window.addEventListener('novai:deep-link', onDomEvent); } catch (_) { /* 没有窗口环境 */ }
    let unsubscribe = () => {};
    try {
        if (typeof bridge.onShareOpen === 'function') unsubscribe = bridge.onShareOpen(handle) || (() => {});
        if (typeof bridge.takePending === 'function') {
            bridge.takePending().then(handle).catch(() => {});
        }
    } catch (_) { /* 桥异常不影响主界面 */ }
    return () => {
        try { unsubscribe(); } catch (_) {}
        try { window.removeEventListener('novai:deep-link', onDomEvent); } catch (_) {}
        initialized = false;
    };
}
