// 社区前端公共件：接口封装 + 类型标签 + 时间 / 体积 / 计数格式化。
// 登录 Shotpad 云账号后走云端社区 /api/cloud/community/*（全站共享、先审后发）；
// 未登录保持局域网版 /api/community/*（开源版行为不变）。
import { cloud, loadCloud } from './cloud.js';

export const LAN_PREFIX = '/api/community';
export const CLOUD_PREFIX = '/api/cloud/community';

export const KINDS = ['canvas', 'skill', 'prompt'];

export const KIND_META = {
    canvas: { label: '画布', icon: 'canvas', unit: '个节点' },
    skill: { label: '技能', icon: 'wand2', unit: '' },
    prompt: { label: '提示词', icon: 'type', unit: '' },
};

export const CATEGORIES = ['电商', '海报', '人像', '分镜视频', '角色设定', '其它'];

export function kindMeta(kind) { return KIND_META[kind] || KIND_META.canvas; }

/** 等云登录态就绪：社区页可能在 App 的 /api/cloud/me 返回之前就开始请求。 */
export async function ensureCloudState() {
    if (!cloud.loaded && (!cloud.error || cloud.loading)) {
        try { await loadCloud(); } catch (e) { /* 读不到按未登录处理 */ }
    }
    return !!cloud.loggedIn;
}

/** 当前是否走云端社区（同步读，模板 / 封面地址用）。 */
export function isCloudCommunity() { return !!cloud.loggedIn; }

/** 来源选择这类只在本机数据里的接口永远走局域网前缀（云端作品包也由本机打包）。 */
function isLocalOnly(path) {
    return /^\/source(?:[?#]|$)/.test(path) || /^\/settings(?:[?#]|$)/.test(path);
}

/** 本地「我的发布」路径 → 云端同义接口；云端契约用 /items/{id}/unlist|relist|delete。 */
function cloudRequest(path, method) {
    const clean = String(path || '');
    const match = clean.match(/^\/mine\/([^/?#]+)(\/unlist|\/relist)?$/);
    if (!match) return { path: clean, method };
    const id = match[1];
    if (match[2]) return { path: '/items/' + id + match[2], method };
    if (String(method || '').toUpperCase() === 'DELETE') return { path: '/items/' + id + '/delete', method: 'POST' };
    return { path: '/items/' + id, method };
}

async function requestCommunity(prefix, path, options, cloudMode) {
    const opts = { credentials: 'same-origin', headers: { Accept: 'application/json' }, ...options };
    if (opts.body && typeof opts.body !== 'string' && !(opts.body instanceof FormData)) {
        opts.headers = { ...opts.headers, 'Content-Type': 'application/json' };
        opts.body = JSON.stringify(opts.body);
    }
    if (opts.method) opts.method = String(opts.method).toUpperCase();
    const response = await fetch(prefix + path, opts);
    let body = null;
    try { body = await response.json(); } catch (e) { body = null; }
    if (!response.ok) {
        // 云端会话过期：后端已清令牌，前端同步一次登录态，页面会切回局域网并显示登录引导
        if (response.status === 401 && cloudMode) {
            try { await loadCloud({ force: true }); } catch (e) { /* 读不到就保持现状 */ }
        }
        const detail = (body && body.detail) || ('请求失败（' + response.status + '）');
        const error = new Error(typeof detail === 'string' ? detail : '请求失败');
        error.status = response.status;
        error.body = body;
        error.code = (body && body.code) || '';
        error.cloud = !!cloudMode;
        throw error;
    }
    return body || {};
}

/** 社区接口入口：登录云账号打云端，否则保持局域网版调用方式不变。 */
export async function communityApi(path, options = {}) {
    const cloudMode = await ensureCloudState();
    const useCloud = cloudMode && !isLocalOnly(path);
    if (!useCloud) return requestCommunity(LAN_PREFIX, path, options, false);
    const routed = cloudRequest(path, options.method);
    return requestCommunity(CLOUD_PREFIX, routed.path, { ...options, method: routed.method }, true);
}

/** 永远走本机局域网接口：来源选择这类只在本机数据里的能力。 */
export function localCommunityApi(path, options = {}) {
    return requestCommunity(LAN_PREFIX, path, options, false);
}

/** 401：需要登录 Shotpad 账号（页面据此显示登录引导，而不是报错闪白）。 */
export function needsCloudLogin(error) {
    return !!(error && error.status === 401 && error.cloud === true);
}

export function ago(value) {
    const stamp = Number(value) || 0;
    if (!stamp) return '';
    const ms = stamp < 1e12 ? stamp * 1000 : stamp;
    const diff = Math.max(0, Date.now() - ms);
    const mins = Math.round(diff / 60000);
    if (mins < 1) return '刚刚';
    if (mins < 60) return mins + ' 分钟前';
    const hours = Math.round(mins / 60);
    if (hours < 24) return hours + ' 小时前';
    const days = Math.round(hours / 24);
    if (days < 30) return days + ' 天前';
    const months = Math.round(days / 30);
    if (months < 12) return months + ' 个月前';
    return Math.round(months / 12) + ' 年前';
}

export function fmtSize(bytes) {
    const size = Number(bytes) || 0;
    if (!size) return '—';
    if (size < 1024) return size + ' B';
    if (size < 1024 * 1024) return (size / 1024).toFixed(1) + ' KB';
    return (size / 1024 / 1024).toFixed(1) + ' MB';
}

export function fmtCount(value) {
    const num = Number(value) || 0;
    if (num < 1000) return String(num);
    if (num < 10000) return (num / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
    return (num / 10000).toFixed(1).replace(/\.0$/, '') + 'w';
}

/** 作品封面地址：云端走带令牌的封面代理，局域网走本机缓存；作者离线时不会闪白。 */
export function coverUrl(item) {
    const id = item && item.id;
    if (!id) return '';
    const stamp = Number((item && item.package_updated_at) || (item && item.updated_at) || 0);
    if (!item.cover) return '';
    const cloudItem = item.cloud === true || (item.cloud === undefined && isCloudCommunity());
    if (cloudItem) {
        return '/api/cloud/community/items/' + encodeURIComponent(id) + '/cover?v=' + stamp;
    }
    return '/api/community/cover/' + encodeURIComponent(id) + '?v=' + stamp;
}

/** 详情快照里的媒体地址已经是本机代理地址，这里只给 <img>/<video> 用。 */
export function mediaUrl(url) {
    const text = String(url || '');
    if (!text) return '';
    if (/^(https?:|data:|blob:|\/)/.test(text)) return text;
    return '/' + text.replace(/^\/+/, '');
}

export function authorInitial(author) {
    const nickname = String((author && author.nickname) || '').trim();
    if (!nickname) return '友';
    return [...nickname][0].toUpperCase();
}

export function avatarImage(author) {
    const avatar = String((author && author.avatar) || '');
    return avatar.startsWith('data:') ? avatar : '';
}

export function avatarText(author) {
    const avatar = String((author && author.avatar) || '');
    if (!avatar || avatar.startsWith('data:')) return '';
    return [...avatar].slice(0, 2).join('');
}

/** 克隆结果 → 一句提示（画布还可以直接打开新画布）。 */
export function describeCloneResult(body) {
    const result = body || {};
    if (result.kind === 'canvas' || (!result.kind && result.target_id)) {
        const failed = Number(result.failed) || 0;
        return {
            text: '已克隆到我的画布' + (failed ? '（' + failed + ' 个素材没取到，已标注）' : ''),
            canvasUrl: '/static/canvas.html?id=' + encodeURIComponent(result.target_id || '') + '&project=default',
        };
    }
    if (result.kind === 'skill') return { text: result.message || '技能已导入，默认停用，去设置里确认后启用' };
    if (result.kind === 'prompt') return { text: '提示词已加进「社区」分组' };
    return { text: '已完成' };
}
