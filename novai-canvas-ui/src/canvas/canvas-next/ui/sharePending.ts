/**
 * 分享「旧链接待撤销」记录：只做纯数据与本机存储，不 import React，方便 node 直接单测。
 *
 * 为什么要客户端记：云端重新生成会换令牌，而 /api/cloud/share/by-canvas 只返回当前一条
 * （server/cloud/share.py:394 / 411-420）；网关又用同一个 404 表示「不存在 / 不是本人」
 * （novai-gateway shares.py:279-283）。所以旧令牌必须按「账号 + 画布」存在本机，
 * 且只有明确收到撤销成功（2xx）才能清除；404 一律当作「无法确认」保留。
 *
 * 上限规则：最多 20 条。满额时拒绝新增并由面板提示「先处理已有记录」；读旧数据不截断，
 * 避免无声丢掉仍可能有效的旧链接。
 *
 * 创建核对标记：创建前记下 before_token。结果未知时它必须保留；只有 by-canvas 出现不同令牌
 * 才算这次创建被证实。by-canvas 仍停在旧映射时不能当「未创建」证据——网关侧可能已经生效，
 * 那需要网关按 request_id 补查（本批只做客户端安全保留）。
 */

export type PendingShareRevoke = {
    token: string;
    url: string;
    /** 第一次记录的时间，用于稳定排序 / 显示 */
    recorded_at: number;
    /** 最近一次撤销结果：0 = 网络失败/未确认，404 = 无法确认，其余为 HTTP 状态码 */
    last_status: number;
    last_detail: string;
};

export type PendingStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** 一次「结果未知」的创建尝试：before_token 是创建前本机显示的分享令牌（首次创建为空）。 */
export type PendingCreateAttempt = {
    before_token: string;
    started_at: number;
};

export type RevokeOutcome =
    | { kind: "revoked"; status: number }
    | { kind: "kept"; status: number; detail: string };

const STORAGE_PREFIX = "novai:share-pending:v1";
const CREATE_STORAGE_PREFIX = "novai:share-create-attempt:v1";
const STORAGE_VERSION = 1;
/** 待撤销上限：满了之后不再接受新记录，由面板提示先处理已有链接（不静默丢弃旧记录）。 */
export const MAX_PENDING_REVOKES = 20;
const MAX_URL = 2048;
const MAX_DETAIL = 300;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
    return typeof value === "string" ? value.trim() : typeof value === "number" && Number.isFinite(value) ? String(value) : "";
}

/** /api/cloud/me → 稳定的账号标识。邮箱优先：离线时 /me 没有 user.id，只有本机保存的邮箱。 */
export function accountKeyOf(me: unknown): string {
    if (!isRecord(me) || me.logged_in !== true) return "";
    const email = text(me.email).toLowerCase();
    if (email) return "email:" + email;
    const user = isRecord(me.user) ? me.user : {};
    const id = text(user.id);
    return id ? "id:" + id : "";
}

export function pendingStorageKey(accountKey: string, canvasId: string): string {
    const account = text(accountKey);
    const canvas = text(canvasId);
    if (!account || !canvas) return "";
    return STORAGE_PREFIX + ":" + encodeURIComponent(account) + ":" + encodeURIComponent(canvas);
}

export function createAttemptStorageKey(accountKey: string, canvasId: string): string {
    const account = text(accountKey);
    const canvas = text(canvasId);
    if (!account || !canvas) return "";
    return CREATE_STORAGE_PREFIX + ":" + encodeURIComponent(account) + ":" + encodeURIComponent(canvas);
}

/** 只有 by-canvas 看到了「不同于创建前」的有效令牌，才算这次创建已被证实。 */
export function createAttemptResolved(attempt: PendingCreateAttempt, currentToken: string): boolean {
    const token = text(currentToken);
    if (!TOKEN_RE.test(token)) return false;
    return !attempt.before_token || token !== attempt.before_token;
}

function parseCreateAttempt(value: unknown): PendingCreateAttempt | null {
    if (!isRecord(value)) return null;
    const before = typeof value.before_token === "string" ? value.before_token.trim() : "";
    if (before && !TOKEN_RE.test(before)) return null;
    const startedAt = typeof value.started_at === "number" && Number.isFinite(value.started_at) ? value.started_at : 0;
    if (!startedAt) return null;
    return { before_token: before, started_at: startedAt };
}

export function readPendingCreateAttempt(storage: PendingStorage | null, accountKey: string, canvasId: string): PendingCreateAttempt | null {
    const key = createAttemptStorageKey(accountKey, canvasId);
    if (!storage || !key) return null;
    try {
        const raw = storage.getItem(key);
        if (!raw) return null;
        return parseCreateAttempt(JSON.parse(raw));
    } catch {
        return null;
    }
}

/** 写/清创建核对标记；返回 false 表示本机没有可恢复依据，调用方必须停止创建。 */
export function writePendingCreateAttempt(storage: PendingStorage | null, accountKey: string, canvasId: string, attempt: PendingCreateAttempt | null): boolean {
    const key = createAttemptStorageKey(accountKey, canvasId);
    if (!storage || !key) return false;
    try {
        if (!attempt) {
            storage.removeItem(key);
            return true;
        }
        storage.setItem(key, JSON.stringify({ v: 1, before_token: attempt.before_token, started_at: attempt.started_at }));
        return true;
    } catch {
        return false;
    }
}

function parsePending(value: unknown): PendingShareRevoke | null {
    if (!isRecord(value)) return null;
    const token = typeof value.token === "string" ? value.token.trim() : "";
    const url = typeof value.url === "string" ? value.url.trim() : "";
    if (!TOKEN_RE.test(token) || !url || url.length > MAX_URL) return null;
    const recordedAt = typeof value.recorded_at === "number" && Number.isFinite(value.recorded_at) ? value.recorded_at : 0;
    const status = typeof value.last_status === "number" && Number.isFinite(value.last_status) ? Math.trunc(value.last_status) : 0;
    return {
        token,
        url,
        recorded_at: recordedAt > 0 ? recordedAt : Date.now(),
        last_status: status,
        last_detail: typeof value.last_detail === "string" ? value.last_detail.slice(0, MAX_DETAIL) : "",
    };
}

function dedupe(items: PendingShareRevoke[]): PendingShareRevoke[] {
    const seen = new Set<string>();
    const out: PendingShareRevoke[] = [];
    for (const item of items) {
        if (seen.has(item.token)) continue;
        seen.add(item.token);
        out.push(item);
    }
    return out;
}

/** 已有令牌可以更新；新令牌只有在未满上限时才允许记录。 */
export function pendingHasRoom(items: PendingShareRevoke[], token = ""): boolean {
    return items.some((item) => item.token === token) || items.length < MAX_PENDING_REVOKES;
}

export function readPendingRevokes(storage: PendingStorage | null, accountKey: string, canvasId: string): PendingShareRevoke[] {
    const key = pendingStorageKey(accountKey, canvasId);
    if (!storage || !key) return [];
    try {
        const raw = storage.getItem(key);
        if (!raw) return [];
        const parsed: unknown = JSON.parse(raw);
        const list: unknown[] = Array.isArray(parsed)
            ? parsed
            : isRecord(parsed) && Array.isArray(parsed.items)
                ? parsed.items
                : [];
        const items: PendingShareRevoke[] = [];
        for (const entry of list) {
            const item = parsePending(entry);
            if (item) items.push(item);
        }
        return dedupe(items);
    } catch {
        return [];
    }
}

/** 返回 false 表示本机存储写入失败（隐私模式/配额/账号标识缺失），调用方不得假装已持久化。 */
export function writePendingRevokes(storage: PendingStorage | null, accountKey: string, canvasId: string, items: PendingShareRevoke[]): boolean {
    const key = pendingStorageKey(accountKey, canvasId);
    if (!storage || !key) return false;
    try {
        const clean = dedupe(items);
        if (!clean.length) {
            storage.removeItem(key);
            return true;
        }
        storage.setItem(key, JSON.stringify({ v: STORAGE_VERSION, items: clean }));
        return true;
    } catch {
        return false;
    }
}

/** 服务端错误体里的 detail：只取字符串，别把对象塞进中文提示。 */
export function responseDetail(value: unknown): string {
    return isRecord(value) ? text(value.detail).slice(0, MAX_DETAIL) : "";
}

export function pendingEntryOf(share: { token: string; url: string }, status = 0, detail = "", now = Date.now()): PendingShareRevoke {
    return {
        token: text(share.token),
        url: text(share.url).slice(0, MAX_URL),
        recorded_at: now,
        last_status: Math.trunc(status),
        last_detail: text(detail).slice(0, MAX_DETAIL),
    };
}

/** 记录一条待撤销旧链接：同一个令牌只保留一条，且保留第一次记录的时间。 */
export function recordPendingRevoke(items: PendingShareRevoke[], entry: PendingShareRevoke): PendingShareRevoke[] {
    if (!entry.token || !pendingHasRoom(items, entry.token)) return items;
    const existing = items.find((item) => item.token === entry.token);
    const merged = existing ? { ...entry, recorded_at: existing.recorded_at } : entry;
    return dedupe([merged, ...items]);
}

/**
 * 只有这些状态能证明服务端在「创建分享」之前就失败了：参数/鉴权/权限/冲突/包体/限流。
 * 5xx（含代理 502/504）、408、425、其它未知状态都可能发生在网关已建记录之后，必须按结果未知处理。
 */
const DEFINITE_CREATE_FAILURES = new Set([400, 401, 403, 404, 409, 413, 422, 429]);

export function isDefiniteCreateFailure(status: number): boolean {
    return DEFINITE_CREATE_FAILURES.has(Math.trunc(status));
}

/** 只有 ok（明确 2xx）才算撤销成功；404/403/网络错误都不能清除待撤销状态。 */
export function revokeOutcome(ok: boolean, status: number, detail?: string): RevokeOutcome {
    return ok
        ? { kind: "revoked", status }
        : { kind: "kept", status, detail: text(detail).slice(0, MAX_DETAIL) };
}

export function applyRevokeOutcome(items: PendingShareRevoke[], token: string, outcome: RevokeOutcome): PendingShareRevoke[] {
    if (outcome.kind === "revoked") return items.filter((item) => item.token !== token);
    return items.map((item) => item.token === token
        ? { ...item, last_status: outcome.status, last_detail: outcome.detail }
        : item);
}

export function revokeFailureText(status: number, detail?: string): string {
    const reason = text(detail);
    if (status === 0) return "连不上 Shotpad 服务，无法确认撤销结果";
    if (status === 401) return reason || "登录状态已过期，重新登录后再试";
    if (status === 403) return "当前账号不是这条分享的作者，无法撤销" + (reason ? "：" + reason : "");
    if (status === 404) return "服务端查不到这条分享，无法确认是否已撤销（可能已撤销，也可能当前账号无权访问）";
    if (status >= 500) return reason || "服务器暂时出了点问题，稍后重试";
    return reason || "请求没有被接受，检查后重试";
}

export function pendingStatusLabel(status: number): string {
    if (status === 404) return "无法确认";
    if (status === 403) return "无权撤销";
    if (status === 401) return "登录过期";
    if (status === 0) return "未确认";
    return "撤销失败";
}
