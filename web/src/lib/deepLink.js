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
import { toast } from './store.js';

const TOKEN_RE = /^[0-9a-f]{32}$/;
let initialized = false;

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
        toast('请先登录 NOVAI 账号，再打开云端分享', { danger: true, duration: 6000 });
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
        if (!intent || intent.type !== 'share' || !intent.token) return;
        if (intent.id !== undefined && intent.id !== null) {
            if (seenIds.has(intent.id)) return;
            seenIds.add(intent.id);
        }
        void openShareToken(intent.token);
    };
    let unsubscribe = () => {};
    try {
        if (typeof bridge.onShareOpen === 'function') unsubscribe = bridge.onShareOpen(handle) || (() => {});
        if (typeof bridge.takePending === 'function') {
            bridge.takePending().then(handle).catch(() => {});
        }
    } catch (_) { /* 桥异常不影响主界面 */ }
    return () => {
        try { unsubscribe(); } catch (_) {}
        initialized = false;
    };
}
