// Shotpad 自定义协议：shotpad://share/<32 位 hex token>、shotpad://collab/<10 位邀请码>（兼容老链接 novai://）
//
// 主进程与脚本级测试共用的小模块（不依赖 electron），负责：
//   · 解析协议链接（合法/非法都不抛，非法返回 null）
//   · 从 process.argv / second-instance 的 argv 里挑出协议链接
//   · 保存「待打开的分享」并投递到渲染进程（主进程注入 send/showWindow）
'use strict';

const PROTOCOL = 'shotpad';
// 兼容老用户已收到的 novai:// 分享 / 协作邀请链接：两种 scheme 都认
const PROTOCOLS = ['shotpad', 'novai'];
const TOKEN_PATTERN = /^[0-9a-f]{32}$/i;
// 协作邀请码是 10 位易读字符（不带 0/O/1/I 这类易混字符，但解析时宽松接受再统一大写）
const COLLAB_CODE_PATTERN = /^[0-9A-Za-z]{10}$/;
const MAX_URL_LENGTH = 2048;

/** 解析 shotpad:// 或 novai:// 的 share/<32hex>、collab/<10 位邀请码>（也容忍 scheme:share/... 写法、末尾 / 和 query/hash）；非法返回 null。 */
function parseDeepLink(raw) {
    if (typeof raw !== 'string') return null;
    const value = raw.trim();
    if (!value || value.length > MAX_URL_LENGTH) return null;
    let parsed;
    try {
        parsed = new URL(value);
    } catch (_) {
        return null;
    }
    if (!PROTOCOLS.includes(parsed.protocol.replace(/:$/, '').toLowerCase())) return null;
    const host = String(parsed.hostname || '').toLowerCase();
    const segments = String(parsed.pathname || '').split('/').filter(Boolean);
    const kindOf = (target) => {
        if (host === target) return segments[0] || '';
        if (!host && segments.length >= 2 && segments[0].toLowerCase() === target) return segments[1] || '';
        return null;
    };
    const share = kindOf('share');
    if (share !== null) {
        if (!TOKEN_PATTERN.test(share)) return null;
        return { type: 'share', token: share.toLowerCase() };
    }
    const collab = kindOf('collab');
    if (collab !== null) {
        if (!COLLAB_CODE_PATTERN.test(collab)) return null;
        const code = collab.toUpperCase();
        // token 同时带上：控制器只用 token 做去重与日志，渲染端用 type + code
        return { type: 'collab', token: code, code: code };
    }
    return null;
}

/** 从 argv 里找第一个合法的 shotpad:// / novai:// 链接，返回原始字符串；没有返回空串。 */
function findDeepLinkArg(argv) {
    if (!Array.isArray(argv)) return '';
    for (const item of argv) {
        if (typeof item !== 'string') continue;
        const candidate = item.trim();
        if (!/^(?:shotpad|novai):/i.test(candidate)) continue;
        if (parseDeepLink(candidate)) return candidate;
    }
    return '';
}

/**
 * 主进程用的状态机：
 *   handle(url, meta) 解析并记住意图（同时调用 showWindow 聚焦/重建窗口）
 *   flush()           把当前意图发给渲染进程（返回是否发出）
 *   take()            渲染进程启动时主动取一次，避免事件早于监听注册（返回副本）
 * 非法链接不改变状态、不抛异常。
 */
function createDeepLinkController(options) {
    const opts = options || {};
    const send = typeof opts.send === 'function' ? opts.send : null;
    const showWindow = typeof opts.showWindow === 'function' ? opts.showWindow : null;
    let pending = null;
    let seq = 0;
    return {
        handle(raw, meta) {
            const intent = parseDeepLink(raw);
            if (!intent) return null;
            const source = meta && meta.source ? String(meta.source) : '';
            // mac 首启可能 open-url 与 argv 各来一次同一个链接：短时间内同 token 只保留一次，
            // 避免前端打开两个分享。不同 token 或间隔较久仍按新意图处理。
            const now = Date.now();
            if (pending && pending.token === intent.token && now - pending.at < 1500) {
                return Object.assign({}, pending);
            }
            pending = {
                id: ++seq,
                type: intent.type,
                token: intent.token,
                code: intent.code,
                at: Date.now(),
                source: source,
            };
            if (showWindow) {
                try { showWindow(); } catch (_) {}
            }
            return Object.assign({}, pending);
        },
        flush() {
            if (!pending || !send) return false;
            try {
                send('novai:deep-link', Object.assign({}, pending));
                return true;
            } catch (_) {
                return false;
            }
        },
        take() {
            return pending ? Object.assign({}, pending) : null;
        },
        clear() {
            pending = null;
        },
        peek() {
            return pending ? Object.assign({}, pending) : null;
        },
    };
}

module.exports = {
    PROTOCOL,
    PROTOCOLS,
    TOKEN_PATTERN,
    COLLAB_CODE_PATTERN,
    parseDeepLink,
    findDeepLinkArg,
    createDeepLinkController,
};
