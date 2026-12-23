// 好友前端公共件：登录 Shotpad 云账号走云端 /api/cloud/friends，未登录保持局域网 /api/lan。
// 返回结构向局域网版对齐，MePage 与后续画布聊天窗口共用同一套字段。
import { cloud, loadCloud } from './cloud.js';

export async function ensureCloudState() {
    if (!cloud.loaded && (!cloud.error || cloud.loading)) {
        try { await loadCloud(); } catch (e) { /* 读不到按未登录处理 */ }
    }
    return !!cloud.loggedIn;
}

export function isCloudFriends() { return !!cloud.loggedIn; }

async function call(url, options = {}) {
    const opts = { credentials: 'same-origin', headers: { Accept: 'application/json' }, ...options };
    if (opts.body && typeof opts.body !== 'string' && !(opts.body instanceof FormData)) {
        opts.headers = { ...opts.headers, 'Content-Type': 'application/json' };
        opts.body = JSON.stringify(opts.body);
    }
    if (opts.method) opts.method = String(opts.method).toUpperCase();
    const response = await fetch(url, opts);
    let body = null;
    try { body = await response.json(); } catch (e) { body = null; }
    if (!response.ok) {
        if (response.status === 401 && String(url).startsWith('/api/cloud/')) {
            try { await loadCloud({ force: true }); } catch (e) { /* 保持现有登录态 */ }
        }
        const detail = (body && body.detail) || ('请求失败（' + response.status + '）');
        const error = new Error(typeof detail === 'string' ? detail : '请求失败');
        error.status = response.status;
        error.body = body;
        error.code = (body && body.code) || '';
        throw error;
    }
    return body || {};
}

function segment(value) { return encodeURIComponent(String(value == null ? '' : value)); }

/** 我的好友码：云端 Shotpad-xxxxxx，局域网沿用 /api/lan/me。 */
export async function loadFriendCode() {
    if (await ensureCloudState()) {
        const data = await call('/api/cloud/friends/code');
        return String(data.friend_code || '');
    }
    const data = await call('/api/lan/me');
    const me = data && data.me ? data.me : {};
    return String(me.friend_code || '');
}

export async function listFriends() {
    if (await ensureCloudState()) {
        const data = await call('/api/cloud/friends');
        return {
            friends: Array.isArray(data.friends) ? data.friends : [],
            unreadTotal: Number(data.unread_total) || 0,
        };
    }
    const data = await call('/api/lan/friends');
    return { friends: Array.isArray(data.friends) ? data.friends : [], unreadTotal: 0 };
}

/** 加好友：直接成为好友返回 {friend}；需要对方同意返回 {pending:true, request}。 */
export async function addFriend(code) {
    const body = { code: String(code || '').trim() };
    const data = await call((await ensureCloudState()) ? '/api/cloud/friends' : '/api/lan/friends', {
        method: 'POST', body,
    });
    return data || {};
}

export async function listFriendRequests() {
    const data = await call((await ensureCloudState())
        ? '/api/cloud/friends/requests'
        : '/api/lan/friend-requests');
    return {
        incoming: Array.isArray(data.incoming) ? data.incoming : [],
        outgoing: Array.isArray(data.outgoing) ? data.outgoing : [],
    };
}

export async function acceptFriendRequest(requestId) {
    const cloudMode = await ensureCloudState();
    const base = cloudMode ? '/api/cloud/friends/requests/' : '/api/lan/friend-requests/';
    return call(base + segment(requestId) + '/accept', { method: 'POST', body: {} });
}

export async function rejectFriendRequest(requestId) {
    const cloudMode = await ensureCloudState();
    const base = cloudMode ? '/api/cloud/friends/requests/' : '/api/lan/friend-requests/';
    return call(base + segment(requestId) + '/reject', { method: 'POST', body: {} });
}

export async function removeFriend(friendId) {
    const cloudMode = await ensureCloudState();
    const base = cloudMode ? '/api/cloud/friends/' : '/api/lan/friends/';
    return call(base + segment(friendId), { method: 'DELETE' });
}

export async function sendFriendMessage(friendId, body) {
    const cloudMode = await ensureCloudState();
    const base = cloudMode ? '/api/cloud/friends/' : '/api/lan/friends/';
    return call(base + segment(friendId) + '/send', { method: 'POST', body: body || {} });
}

export async function loadFriendMessages(friendId, sinceId = 0) {
    const cloudMode = await ensureCloudState();
    const base = cloudMode ? '/api/cloud/friends/' : '/api/lan/friends/';
    const query = '?since_id=' + (Math.max(0, Number(sinceId) || 0));
    return call(base + segment(friendId) + '/messages' + query);
}

export async function markFriendRead(friendId) {
    const cloudMode = await ensureCloudState();
    const base = cloudMode ? '/api/cloud/friends/' : '/api/lan/friends/';
    return call(base + segment(friendId) + '/read', { method: 'POST', body: {} });
}

/** 在线心跳：只有云账号登录时才发；未登录返回 null。 */
export async function sendPresenceHeartbeat() {
    if (!(await ensureCloudState())) return null;
    return call('/api/cloud/presence/heartbeat', { method: 'POST', body: {} });
}
