/**
 * 画布云端协作通道：本机 Python 后端代理到网关（WS / HTTP 同源）。
 *
 * 可靠性口径（网关 docs/collab-api.md）：
 *   · clientId 按画布存本机，刷新 / 重连不变；opId 自增且持久化（网关按 clientId + opId 去重，归零会吞新操作）；
 *   · 发出去没收到 ack 的 op 留在 pending，重连后按原 opId 重发；收到 ack 才移除；
 *   · 重连退避 1s、2s、4s…最多 30s；连上先 hello{since_seq:lastSeq}，网关回 need_snapshot 就拉 HTTP 快照，
 *     交给上层用 store.rebase / mergeDocByNode 把本地未发改动合上去，再继续补；
 *   · 15 秒心跳、cursor 80ms 节流；只读成员 sendOp 直接丢弃。
 *
 * 素材：出站先把本机地址换成 collab-media:<id>，入站先换回 /media/{id}/fetch 给的本机地址再 apply（避免 404）。
 * 助手隔离见 collabScope.ts（op / 快照两个方向都过 scrub）。
 */
import { emptyDoc, sanitizeDoc, sanitizeOp, type CanvasDoc, type CanvasOp } from "./reactCanvasStore";
import { serverDocToDoc } from "./persistence";
import type { Collab, CollabHandlers, PeerCursor } from "./reactCanvasCollab";
import { scrubDocForSync, scrubOpForSync } from "../canvas-next/collabScope";
import {
  collabMediaId,
  collabMediaIdsOfOp,
  collabMediaUrl,
  isLocalMediaUrl,
  mapDocMediaUrls,
  mapNodeMediaUrls,
  mapOpMediaUrls,
  mediaPatchBetween,
  mediaUrlsOfNode,
  mediaUrlsOfOp,
  nodeIdsWithCollabMedia,
  remoteMediaUrlsOfOp,
} from "../canvas-next/collabAssets";

export type CollabStatus = "idle" | "connecting" | "online" | "reconnecting" | "offline" | "closed";
export type CollabRole = "owner" | "editor" | "viewer";
export type CollabMember = {
  userId: number;
  clientId: string;
  name: string;
  avatarUrl: string;
  color: string;
  role: CollabRole;
  online: boolean;
  self: boolean;
};
export type CollabMissingAsset = { mediaId: string; nodeId?: string; name?: string };

export type CloudCollabStatePatch = {
  status?: CollabStatus;
  role?: CollabRole;
  roomId?: string;
  roomName?: string;
  members?: CollabMember[];
  closedReason?: string | null;
  missingAssets?: CollabMissingAsset[];
};

export type CloudMediaAdapter = {
  upload(url: string): Promise<{ media_id: string }>;
  fetch(mediaId: string): Promise<{ url: string }>;
  request(mediaId: string): Promise<void>;
  importRemote?(url: string): Promise<{ url: string }>;
  /** 已知道的本机地址（localStorage 缓存），素材重传请求用它 */
  cached?(mediaId: string): string | null;
  resend?(mediaId: string): Promise<{ media_id: string } | null>;
};

export type CloudStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
};

export type CloudResponse = { ok: boolean; status: number; json: () => Promise<unknown> };
export type CloudFetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<CloudResponse>;

export type CloudSocketEvent = { data?: unknown; code?: number; reason?: string };
export type CloudSocket = {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event?: unknown) => void) | null;
  onmessage: ((event: CloudSocketEvent) => void) | null;
  onclose: ((event?: CloudSocketEvent) => void) | null;
  onerror: ((event?: unknown) => void) | null;
};
export type CloudSocketCtor = new (url: string) => CloudSocket;

export type CloudTimers = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
};

export type CloudCollabOptions = {
  canvasId: string;
  roomId: string;
  roomName?: string;
  role?: CollabRole;
  handlers: CollabHandlers;
  /**
   * need_snapshot 拉到 HTTP 快照后怎么并进本机：上层用 store.rebase / mergeDocByNode 合并本地未发改动。
   * 不传则退回 handlers.onSnapshot（只在本机空白时采用对方快照）。
   */
  mergeSnapshot?: (remote: CanvasDoc, seq: number) => void;
  onState?: (patch: CloudCollabStatePatch) => void;
  onError?: (message: string) => void;
  /** 覆盖默认同源地址（测试 / 独立页） */
  httpBase?: string;
  wsUrl?: string;
  media?: CloudMediaAdapter;
  fetchImpl?: CloudFetch;
  WebSocketImpl?: CloudSocketCtor;
  storage?: CloudStorage;
  timers?: CloudTimers;
  now?: () => number;
  /** 测试注入：固定 clientId；默认按画布存 localStorage */
  clientId?: string;
  retryBaseMs?: number;
  retryMaxMs?: number;
  heartbeatMs?: number;
  snapshotIntervalMs?: number;
  snapshotOpThreshold?: number;
  cursorThrottleMs?: number;
  snapshotRetryMs?: number;
};

export type CloudRoomRecord = { roomId: string; role: CollabRole; roomName: string; owner: boolean; status: string };

export const CLOUD_COLLAB_BASE = "/api/cloud/collab";
const CLIENT_KEY_PREFIX = "novai-cloud-collab:client:";
const OPID_KEY_PREFIX = "novai-cloud-collab:opid:";
const MEDIA_CACHE_KEY = "novai-cloud-collab:media";
const MEDIA_CACHE_MAX = 2000;
const CLOUD_QUEUE_MAX = 5000;
const DEFAULTS = {
  retryBaseMs: 1000,
  retryMaxMs: 30000,
  heartbeatMs: 15000,
  snapshotIntervalMs: 30000,
  snapshotOpThreshold: 200,
  cursorThrottleMs: 80,
  snapshotRetryMs: 3000,
};
const CLOSE_UNAUTHORIZED = 4401;
const CLOSE_FORBIDDEN = 4403;
const CLOSE_TIMEOUT = 4408;
const CLOSE_ROOM_FULL = 4409;

type Row = Record<string, unknown>;
const isRow = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);

/**
 * 快照可能是本机画布 JSON（nodes + edges），也可能是后端建房的旧口径（nodes + connections）。
 * 网关还没有快照时本机后端返回 {doc: {}, seq: 0}，按空文档处理。
 */
function parseSnapshotDoc(raw: unknown): CanvasDoc | null {
  if (raw === undefined || raw === null) return emptyDoc();
  if (!isRow(raw)) return null;
  if (!Array.isArray(raw.nodes)) return Object.keys(raw).length ? null : emptyDoc();
  if (Array.isArray(raw.edges)) return sanitizeDoc(raw);
  const converted = serverDocToDoc(raw);
  return converted.doc;
}

function normalizeRole(raw: unknown): CollabRole | null {
  return raw === "owner" || raw === "editor" || raw === "viewer" ? raw : null;
}

function parseCursor(raw: unknown): PeerCursor | null {
  if (!isRow(raw)) return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function randomId(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

function memoryStorage(): CloudStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => (map.has(key) ? map.get(key)! : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
  };
}

function defaultStorage(): CloudStorage {
  try {
    const storage = (globalThis as unknown as { localStorage?: CloudStorage }).localStorage;
    if (storage && typeof storage.getItem === "function") return storage;
  } catch { /* 隐私模式 / 非浏览器 */ }
  return memoryStorage();
}

function defaultTimers(): CloudTimers {
  return {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
  };
}

function defaultFetch(): CloudFetch {
  const impl = (globalThis as unknown as { fetch?: (url: string, init?: unknown) => Promise<CloudResponse> }).fetch;
  if (!impl) return async () => { throw new Error("NO_FETCH"); };
  return (url, init) => impl(url, init);
}

function defaultSocketCtor(): CloudSocketCtor {
  const ctor = (globalThis as unknown as { WebSocket?: CloudSocketCtor }).WebSocket;
  if (!ctor) throw new Error("NO_WEBSOCKET");
  return ctor;
}

function sameOriginWs(path: string): string {
  const location = (globalThis as unknown as { location?: { protocol?: string; host?: string } }).location;
  const host = location && location.host ? location.host : "127.0.0.1";
  const secure = !!location && location.protocol === "https:";
  return (secure ? "wss://" : "ws://") + host + path;
}

function storageRead(storage: CloudStorage, key: string): string {
  try { return String(storage.getItem(key) || ""); } catch { return ""; }
}

function storageWrite(storage: CloudStorage, key: string, value: string): void {
  try { storage.setItem(key, value); } catch { /* 存储被禁用：本次会话内仍然有效 */ }
}

/** 按画布固定 clientId：刷新 / 重连不变（网关按 clientId + opId 去重） */
export function readCloudClientId(storage: CloudStorage, canvasId: string, injected?: string): string {
  if (injected) return injected;
  const key = CLIENT_KEY_PREFIX + canvasId;
  const existing = storageRead(storage, key).trim();
  if (/^[A-Za-z0-9_-]{4,80}$/.test(existing)) return existing;
  const created = "cc_" + randomId();
  storageWrite(storage, key, created);
  return created;
}

/** opId 持久化：绝不能在刷新后归零，否则网关把新操作当成重复吞掉 */
export function readCloudOpId(storage: CloudStorage, canvasId: string): number {
  const raw = Number(storageRead(storage, OPID_KEY_PREFIX + canvasId));
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

function writeCloudOpId(storage: CloudStorage, canvasId: string, value: number): void {
  storageWrite(storage, OPID_KEY_PREFIX + canvasId, String(value));
}

function readMediaCache(storage: CloudStorage): Map<string, string> {
  const cache = new Map<string, string>();
  const raw = storageRead(storage, MEDIA_CACHE_KEY);
  if (!raw) return cache;
  try {
    const parsed = JSON.parse(raw);
    if (!isRow(parsed)) return cache;
    for (const [id, url] of Object.entries(parsed)) if (id && typeof url === "string" && url) cache.set(id, url);
  } catch { /* 坏数据忽略 */ }
  return cache;
}

function writeMediaCache(storage: CloudStorage, cache: Map<string, string>): void {
  const row: Row = {};
  let count = 0;
  for (const [id, url] of cache) {
    if (count >= MEDIA_CACHE_MAX) break;
    row[id] = url;
    count += 1;
  }
  storageWrite(storage, MEDIA_CACHE_KEY, JSON.stringify(row));
}

async function requestJson(fetchImpl: CloudFetch, method: string, url: string, body?: unknown): Promise<unknown> {
  const init: { method: string; headers: Record<string, string>; body?: string } = { method, headers: { Accept: "application/json" } };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await fetchImpl(url, init);
  if (!response || response.ok !== true) {
    const error = new Error("HTTP_" + String(response && response.status ? response.status : 0));
    (error as { status?: number }).status = response && typeof response.status === "number" ? response.status : 0;
    throw error;
  }
  return response.json();
}

function defaultMediaAdapter(collabBase: string, roomBase: string, fetchImpl: CloudFetch, storage: CloudStorage): CloudMediaAdapter {
  const cache = readMediaCache(storage);
  const remember = (mediaId: string, url: string) => {
    cache.set(mediaId, url);
    writeMediaCache(storage, cache);
  };
  return {
    cached(mediaId) { return cache.get(mediaId) || null; },
    async upload(url) {
      const data = await requestJson(fetchImpl, "POST", roomBase + "/media/upload", { url });
      const row = isRow(data) ? data : {};
      const mediaId = String(row.media_id || "").trim();
      if (!mediaId) throw new Error("MEDIA_UPLOAD_EMPTY");
      remember(mediaId, url);
      return { media_id: mediaId };
    },
    async fetch(mediaId) {
      const data = await requestJson(fetchImpl, "POST", roomBase + "/media/" + encodeURIComponent(mediaId) + "/fetch", {});
      const row = isRow(data) ? data : {};
      const url = String(row.url || "").trim();
      if (!url) throw new Error("MEDIA_FETCH_EMPTY");
      remember(mediaId, url);
      return { url };
    },
    async request(mediaId) {
      await requestJson(fetchImpl, "POST", roomBase + "/media/" + encodeURIComponent(mediaId) + "/request", {});
    },
    async importRemote(url) {
      const data = await requestJson(fetchImpl, "POST", collabBase + "/media/import", { url });
      const row = isRow(data) ? data : {};
      const local = String(row.url || "").trim();
      if (!local) throw new Error("MEDIA_IMPORT_EMPTY");
      return { url: local };
    },
    async resend(mediaId) {
      const local = cache.get(mediaId);
      if (!local) return null;
      const data = await requestJson(fetchImpl, "POST", roomBase + "/media/upload", { url: local });
      const row = isRow(data) ? data : {};
      const next = String(row.media_id || "").trim();
      if (!next) return null;
      remember(next, local);
      return { media_id: next };
    },
  };
}

/** 本机画布记录里的协作信息（后端 canvas_record 的 collab） */
export async function readCloudRoomRecord(canvasId: string, fetchImpl: CloudFetch = defaultFetch()): Promise<CloudRoomRecord | null> {
  try {
    const response = await fetchImpl("/api/canvases/" + encodeURIComponent(canvasId), { method: "GET", headers: { Accept: "application/json" } });
    if (!response || response.ok !== true) return null;
    const data = await response.json();
    const canvas = isRow(data) && isRow(data.canvas) ? data.canvas : null;
    const info = canvas && isRow(canvas.collab) ? canvas.collab : null;
    if (!info) return null;
    const roomId = String(info.room_id || info.roomId || "").trim();
    if (!roomId) return null;
    const owner = info.owner === true || normalizeRole(info.role) === "owner";
    const role = normalizeRole(info.role) || (owner ? "owner" : "editor");
    return {
      roomId,
      role,
      owner,
      status: String(info.status || "open"),
      roomName: String(info.canvas_title || info.name || info.room_name || (canvas ? canvas.title : "") || ""),
    };
  } catch {
    return null;
  }
}

/**
 * 云端协作通道（实现 reactCanvasCollab 的 Collab 接口，transport = "cloud"）。
 * WebSocket / fetch / 定时器 / localStorage 都可注入，测试里换成假的就能跑重连、去重、只读这些状态机。
 */
export function createCloudCollab(options: CloudCollabOptions): Collab {
  const handlers = options.handlers;
  const canvasId = options.canvasId;
  const roomId = options.roomId;
  const storage = options.storage || defaultStorage();
  const timers = options.timers || defaultTimers();
  const fetchImpl = options.fetchImpl || defaultFetch();
  const now = options.now || (() => Date.now());
  const wsImpl = options.WebSocketImpl || defaultSocketCtor();
  const collabBase = CLOUD_COLLAB_BASE;
  const roomBase = options.httpBase || collabBase + "/rooms/" + encodeURIComponent(roomId);
  const media = options.media || defaultMediaAdapter(collabBase, roomBase, fetchImpl, storage);
  const clientId = readCloudClientId(storage, canvasId, options.clientId);
  const retryBaseMs = Math.max(1, Number(options.retryBaseMs) || DEFAULTS.retryBaseMs);
  const retryMaxMs = Math.max(retryBaseMs, Number(options.retryMaxMs) || DEFAULTS.retryMaxMs);
  const heartbeatMs = Math.max(20, Number(options.heartbeatMs) || DEFAULTS.heartbeatMs);
  const snapshotIntervalMs = Math.max(50, Number(options.snapshotIntervalMs) || DEFAULTS.snapshotIntervalMs);
  const snapshotOpThreshold = Math.max(1, Number(options.snapshotOpThreshold) || DEFAULTS.snapshotOpThreshold);
  const cursorThrottleMs = Math.max(0, Number(options.cursorThrottleMs ?? DEFAULTS.cursorThrottleMs));
  const snapshotRetryMs = Math.max(50, Number(options.snapshotRetryMs) || DEFAULTS.snapshotRetryMs);

  let socket: CloudSocket | null = null;
  let joined = false;
  let closed = false;
  let everOnline = false;
  let attempt = 0;
  let retryTimer: unknown = null;
  let heartbeatTimer: unknown = null;
  let snapshotTimer: unknown = null;
  let cursorTimer: unknown = null;
  let snapshotRetryTimer: unknown = null;
  let lastPongAt = 0;
  let lastSeq = 0;
  let appliedSnapshotSeq = 0;
  let opCounter = readCloudOpId(storage, canvasId);
  // op = 已换成 collab-media 的线上格式（重发用）；local = 本机格式（补齐重放后重新压回本地，防远端旧 op 覆盖未确认编辑）
  const pending: Array<{ opId: number; op: CanvasOp; local: CanvasOp }> = [];
  const outbox: CanvasOp[] = [];
  let sending = false;
  let applyChain: Promise<void> = Promise.resolve();
  let waitingSnapshot = false;
  let catchingUp = false;
  let snapshotRequested = false;
  let snapshotFailures = 0;
  // 同一连接上 snapshot_stale 的 need_snapshot 只允许拉一次快照；再次收到就停手，等用户重连
  let staleSnapshotAttempts = 0;
  let staleBlocked = false;
  const incomingBuffer: Array<{ seq: number; op: CanvasOp }> = [];
  let status: CollabStatus = "idle";
  let role: CollabRole = normalizeRole(options.role) || "editor";
  let roomName = options.roomName || "";
  let members: CollabMember[] = [];
  let selfClient = "";
  let selfUserId = 0;
  let lastCursor: PeerCursor | null = null;
  let lastCursorSentAt = 0;
  let opsSinceSnapshot = 0;
  let uploadedSeq = -1;
  let lastErrorCode = "";
  let lastErrorMessage = "";
  const peerCursors = new Map<string, PeerCursor | null>();
  const missing = new Map<string, Set<string>>();
  const importedRemotes = new Map<string, string>();

  const emit = (patch: CloudCollabStatePatch) => {
    if (patch.status) status = patch.status;
    try { options.onState?.(patch); } catch { /* 上报失败不影响同步 */ }
  };
  const setStatus = (next: CollabStatus) => { if (status !== next) emit({ status: next }); };
  const setRole = (next: CollabRole) => {
    if (role === next) return;
    role = next;
    emit({ role });
  };
  const readOnly = () => role === "viewer";
  const send = (frame: Row): boolean => {
    if (!socket || socket.readyState !== 1) return false;
    try { socket.send(JSON.stringify(frame)); return true; } catch { return false; }
  };
  const emitMissing = () => {
    emit({ missingAssets: [...missing.entries()].map(([mediaId, nodeIds]) => ({ mediaId, nodeId: [...nodeIds][0] })) });
  };
  const rememberMissing = (mediaId: string, nodeId?: string) => {
    if (!mediaId) return;
    const set = missing.get(mediaId) || new Set<string>();
    if (nodeId) set.add(nodeId);
    missing.set(mediaId, set);
    emitMissing();
  };

  const stopRetry = () => { if (retryTimer !== null) { timers.clearTimeout(retryTimer); retryTimer = null; } };
  const stopLoopTimers = () => {
    if (heartbeatTimer !== null) { timers.clearInterval(heartbeatTimer); heartbeatTimer = null; }
    if (snapshotTimer !== null) { timers.clearInterval(snapshotTimer); snapshotTimer = null; }
  };
  const stopCursorTimer = () => { if (cursorTimer !== null) { timers.clearTimeout(cursorTimer); cursorTimer = null; } };
  const stopSnapshotRetry = () => { if (snapshotRetryTimer !== null) { timers.clearTimeout(snapshotRetryTimer); snapshotRetryTimer = null; } };

  const scheduleRetry = () => {
    if (closed || retryTimer !== null) return;
    // 第一次失败等 1s，之后 2s、4s…最多 30s（attempt 在断线时已经 +1）
    const delay = Math.min(retryMaxMs, retryBaseMs * Math.pow(2, Math.min(Math.max(0, attempt - 1), 8)));
    retryTimer = timers.setTimeout(() => { retryTimer = null; connect(); }, delay);
  };

  const finish = (reason: string) => {
    if (closed) return;
    closed = true;
    joined = false;
    stopRetry();
    stopLoopTimers();
    stopCursorTimer();
    stopSnapshotRetry();
    emit({ status: "closed", closedReason: reason });
    try { socket?.close(); } catch { /* ignore */ }
    socket = null;
  };

  const closeReasonFor = (event?: CloudSocketEvent): string => {
    const code = Number(event && event.code) || 0;
    const reason = lastErrorCode || String((event && event.reason) || "");
    if (reason === "removed") return "你已被移出协作";
    if (reason === "room_closed") return "对方已结束协作";
    if (reason === "not_member" || reason === "room_not_found") return "你已不在这个协作房间";
    if (reason === "unauthorized") return "登录状态已过期，请重新登录";
    if (reason === "room_full") return "房间已满（最多 10 人）";
    if (reason === "host_only") return "云端协作只在本机可用";
    if (code === CLOSE_UNAUTHORIZED) return "登录状态已过期，请重新登录";
    if (code === CLOSE_ROOM_FULL) return "房间已满（最多 10 人）";
    if (code === CLOSE_FORBIDDEN) return lastErrorMessage || "你已不在这个协作房间";
    return "";
  };

  const updateMembers = (users: unknown[]) => {
    const list: CollabMember[] = [];
    for (const item of users) {
      if (!isRow(item)) continue;
      const userId = Number(item.user_id) || 0;
      const cid = String(item.client_id || item.clientId || "");
      const self = (!!cid && cid === selfClient) || (!!selfUserId && userId === selfUserId);
      list.push({
        userId,
        clientId: cid,
        name: String(item.nickname || item.name || ""),
        avatarUrl: String(item.avatar || item.avatar_url || ""),
        color: String(item.color || ""),
        role: normalizeRole(item.role) || "viewer",
        online: true,
        self,
      });
    }
    members = list;
    emit({ members: list });
    for (const member of list) {
      if (member.self || !member.clientId) continue;
      handlers.onJoin?.(member.clientId, member.name || undefined);
      handlers.onPresence(member.clientId, peerCursors.get(member.clientId) ?? null, member.name || undefined);
    }
  };
  const refreshPeers = () => {
    for (const member of members) {
      if (member.self || !member.clientId) continue;
      handlers.onPresence(member.clientId, peerCursors.get(member.clientId) ?? null, member.name || undefined);
    }
  };

  const applyPresence = (message: Row) => {
    const action = String(message.action || "");
    if (Array.isArray(message.users)) updateMembers(message.users as unknown[]);
    else if (isRow(message.user)) {
      const one = [message.user];
      const known = new Map(members.map((m) => [m.clientId, m]));
      for (const item of one) {
        if (!isRow(item)) continue;
        const cid = String(item.client_id || item.clientId || "");
        const current = known.get(cid);
        known.set(cid, {
          userId: Number(item.user_id) || 0,
          clientId: cid,
          name: String(item.nickname || item.name || ""),
          avatarUrl: String(item.avatar || item.avatar_url || ""),
          color: String(item.color || ""),
          role: normalizeRole(item.role) || "viewer",
          online: action !== "leave",
          self: cid === selfClient || (!!selfUserId && Number(item.user_id) === selfUserId),
        });
      }
      updateMembers([...known.values()]);
    }
    const user = isRow(message.user) ? message.user : null;
    const cid = user ? String(user.client_id || user.clientId || "") : "";
    if (action === "join" && cid && cid !== selfClient) peerCursors.set(cid, null);
    if (action === "leave" && cid) peerCursors.delete(cid);
  };

  const resolveMediaId = async (mediaId: string, nodeId?: string): Promise<string> => {
    if (!mediaId) return "";
    const cached = media.cached?.(mediaId);
    if (cached) {
      missing.delete(mediaId);
      emitMissing();
      return cached;
    }
    try {
      const got = await media.fetch(mediaId);
      if (got && got.url) {
        missing.delete(mediaId);
        emitMissing();
        return got.url;
      }
    } catch { /* 24h 已删 / 暂时取不到 */ }
    rememberMissing(mediaId, nodeId);
    void media.request(mediaId).catch(() => undefined);
    return "";
  };

  const resolveMediaMap = async (ids: string[], nodeIdOf: (mediaId: string) => string | undefined): Promise<Map<string, string>> => {
    const map = new Map<string, string>();
    for (const id of ids) {
      if (map.has(id)) continue;
      const local = await resolveMediaId(id, nodeIdOf(id));
      if (local) map.set(collabMediaUrl(id), local);
    }
    return map;
  };

  const importRemoteUrls = async (urls: string[]): Promise<Map<string, string>> => {
    const map = new Map<string, string>();
    if (!media.importRemote || !urls.length) return map;
    for (const url of urls) {
      if (map.has(url)) continue;
      const known = importedRemotes.get(url);
      if (known) { map.set(url, known); continue; }
      try {
        const got = await media.importRemote(url);
        if (got && got.url && got.url !== url) {
          importedRemotes.set(url, got.url);
          map.set(url, got.url);
        }
      } catch { /* 落不了本机就保留直链 */ }
    }
    return map;
  };

  const resolveOpMedia = async (op: CanvasOp): Promise<CanvasOp> => {
    let next = op;
    const nodeId = op.type === "add-node" ? op.node.id : op.type === "update-node" ? op.id : undefined;
    const ids = collabMediaIdsOfOp(op);
    if (ids.length) {
      const map = await resolveMediaMap(ids, () => nodeId);
      if (map.size) next = mapOpMediaUrls(next, (url) => map.get(url) ?? null);
    }
    const remotes = remoteMediaUrlsOfOp(next);
    if (remotes.length) {
      const map = await importRemoteUrls(remotes);
      if (map.size) next = mapOpMediaUrls(next, (url) => map.get(url) ?? null);
    }
    return next;
  };

  const resolveDocMedia = async (doc: CanvasDoc): Promise<CanvasDoc> => {
    let next = doc;
    const ids = [...new Set(nodeIdsWithCollabMedia(doc).map((item) => item.mediaId))];
    if (ids.length) {
      const nodeOf = new Map<string, string>();
      for (const item of nodeIdsWithCollabMedia(doc)) if (!nodeOf.has(item.mediaId)) nodeOf.set(item.mediaId, item.nodeId);
      const map = await resolveMediaMap(ids, (mediaId) => nodeOf.get(mediaId));
      if (map.size) next = mapDocMediaUrls(next, (url) => map.get(url) ?? null);
    }
    const remotes = [...new Set(mediaUrlsOfOp({ type: "replace", doc: next }).filter((url) => /^https?:\/\//i.test(url)))];
    if (remotes.length) {
      const map = await importRemoteUrls(remotes);
      if (map.size) next = mapDocMediaUrls(next, (url) => map.get(url) ?? null);
    }
    return next;
  };

  const prepareOutgoing = async (op: CanvasOp): Promise<CanvasOp> => {
    const urls = [...new Set(mediaUrlsOfOp(op).filter((url) => isLocalMediaUrl(url)))];
    if (!urls.length) return op;
    const map = new Map<string, string>();
    for (const url of urls) {
      if (map.has(url)) continue;
      try {
        const uploaded = await media.upload(url);
        if (uploaded && uploaded.media_id) map.set(url, collabMediaUrl(uploaded.media_id));
      } catch {
        options.onError?.("有本机素材没传到云端，对方可能看不到这张图");
      }
    }
    return map.size ? mapOpMediaUrls(op, (url) => map.get(url) ?? null) : op;
  };

  const nextOpId = (): number => {
    opCounter += 1;
    writeCloudOpId(storage, canvasId, opCounter);
    return opCounter;
  };

  const flushPending = () => {
    if (staleBlocked) return;
    for (const item of pending) send({ type: "op", clientId, opId: item.opId, op: item.op });
  };

  const maybeUploadSnapshot = async () => {
    if (closed || !joined || waitingSnapshot || staleBlocked || readOnly()) return;
    const seq = lastSeq;
    if (seq <= 0 || seq === uploadedSeq) return;
    let doc: CanvasDoc;
    try { doc = scrubDocForSync(handlers.getDoc()); } catch { return; }
    // 同时给 edges / connections：本机后端建房首份快照用 connections，加入方两种都能落本机画布
    const snapshot = {
      title: roomName || "协作画布",
      nodes: doc.nodes,
      connections: doc.edges,
      edges: doc.edges,
      comments: doc.comments,
      ...(doc.settings ? { settings: doc.settings } : {}),
    };
    try {
      const response = await fetchImpl(roomBase + "/snapshot?seq=" + seq, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(snapshot),
      });
      if (response && (response.ok === true || response.status === 409)) uploadedSeq = seq;
    } catch { /* 下个周期再试 */ }
  };

  const pump = async () => {
    if (sending) return;
    sending = true;
    try {
      while (!closed && joined && !waitingSnapshot && !staleBlocked && outbox.length) {
        const op = outbox.shift()!;
        let wire = op;
        try { wire = await prepareOutgoing(op); } catch { wire = op; }
        const opId = nextOpId();
        pending.push({ opId, op: wire, local: op });
        if (pending.length > CLOUD_QUEUE_MAX) pending.splice(0, pending.length - CLOUD_QUEUE_MAX);
        if (!send({ type: "op", clientId, opId, op: wire })) return;
        opsSinceSnapshot += 1;
        if (opsSinceSnapshot >= snapshotOpThreshold) { opsSinceSnapshot = 0; void maybeUploadSnapshot(); }
      }
    } finally {
      sending = false;
    }
    if (!closed && joined && !waitingSnapshot && !staleBlocked && outbox.length) void pump();
  };

  const noteIncomingOp = () => {
    opsSinceSnapshot += 1;
    if (opsSinceSnapshot >= snapshotOpThreshold) { opsSinceSnapshot = 0; void maybeUploadSnapshot(); }
  };

  const enqueueApply = (fn: () => Promise<void>) => {
    applyChain = applyChain.then(fn).catch(() => undefined);
  };

  const applyRemoteOp = async (seq: number, op: CanvasOp) => {
    if (closed) return;
    try {
      const clean = scrubOpForSync(op);
      const resolved = await resolveOpMedia(clean);
      handlers.onOp(resolved);
    } catch {
      options.onError?.("应用远端改动失败，已跳过这一条");
    }
  };

  const sendHello = () => { if (staleBlocked) return; send({ type: "hello", since_seq: lastSeq }); };

  const adoptSnapshot = async () => {
    if (closed || !joined || waitingSnapshot || staleBlocked) return;
    waitingSnapshot = true;
    stopSnapshotRetry();
    try {
      const raw = await requestJson(fetchImpl, "GET", roomBase + "/snapshot");
      const row = isRow(raw) ? raw : {};
      const seq = Number(row.seq) || 0;
      const doc = parseSnapshotDoc(row.doc);
      if (!doc) throw new Error("SNAPSHOT_INVALID");
      const resolved = await resolveDocMedia(scrubDocForSync(doc));
      waitingSnapshot = false;
      if (staleBlocked) return;
      snapshotFailures = 0;
      appliedSnapshotSeq = seq;
      // 快照覆盖 seq 及以前的全部 op：从快照 seq 起 hello，历史里还有的按序补，补齐后不进 lastSeq 的坑
      lastSeq = seq;
      const buffered = incomingBuffer.splice(0).filter((item) => item.seq > seq);
      if (options.mergeSnapshot) options.mergeSnapshot(resolved, seq);
      else handlers.onSnapshot(resolved);
      catchingUp = true;
      sendHello();
      if (!buffered.length) return;
      incomingBuffer.push(...buffered);
    } catch {
      waitingSnapshot = false;
      if (staleBlocked) return;
      snapshotFailures += 1;
      // 后端还没建过快照（新房间）时别死等：先 hello，让网关按历史补 / 回 need_snapshot
      if (snapshotFailures === 1 && lastSeq === 0) sendHello();
      if (snapshotFailures >= 4) {
        options.onError?.("协作快照暂时不可用，断线后会自动重试");
        return;
      }
      options.onError?.("拉取协作快照失败，正在重试");
      snapshotRetryTimer = timers.setTimeout(() => { snapshotRetryTimer = null; void adoptSnapshot(); }, snapshotRetryMs);
    }
  };

  const healMissing = async (oldMediaId: string, newMediaId: string) => {
    const nodeIds = missing.get(oldMediaId);
    if (!oldMediaId || !newMediaId || !nodeIds || !nodeIds.size) return;
    let local = "";
    try { local = (await media.fetch(newMediaId)).url; } catch { return; }
    if (!local) return;
    const token = collabMediaUrl(oldMediaId);
    const doc = handlers.getDoc();
    for (const nodeId of [...nodeIds]) {
      const node = doc.nodes.find((item) => item.id === nodeId);
      if (!node) continue;
      const next = mapNodeMediaUrls(node, (url) => (url === token ? local : null));
      const patch = mediaPatchBetween(node, next);
      if (patch) handlers.onOp({ type: "update-node", id: nodeId, patch });
    }
    missing.delete(oldMediaId);
    emitMissing();
  };

  /**
   * 网关通知「有人缺这份素材」：在本机找还在用这个本机地址的节点，重新发一次 update-node。
   * 出站管线会把本机地址重新上传成新的 collab-media:<id>，缺素材的人收到后会自动 fetch 落地。
   */
  const resendMediaToPeer = async (mediaId: string) => {
    if (!mediaId) return;
    const local = media.cached?.(mediaId) || "";
    const nodes = local ? handlers.getDoc().nodes.filter((node) => mediaUrlsOfNode(node).includes(local)) : [];
    if (!nodes.length) {
      try { if (media.resend) await media.resend(mediaId); } catch { /* 不在本机：交给别的持有者 */ }
      return;
    }
    for (const node of nodes) {
      const patch: Record<string, unknown> = {};
      // 只带真正含这份本机地址的字段：recovery 尽量别把对方在 data 里的新编辑冲掉
      for (const key of ["url", "originalUrl", "refUrl", "thumbUrl", "variants", "clips", "scene", "data"]) {
        const value = (node as Record<string, unknown>)[key];
        if (value === undefined) continue;
        const probe = { id: node.id, kind: node.kind, x: 0, y: 0, w: 1, h: 1, text: "", [key]: value } as unknown as typeof node;
        if (mediaUrlsOfNode(probe).includes(local)) patch[key] = value;
      }
      if (Object.keys(patch).length) sendOp({ type: "update-node", id: node.id, patch } as CanvasOp);
    }
  };

  const handleMessage = (message: Row) => {
    const type = String(message.type || "");
    switch (type) {
      case "welcome": {
        joined = true;
        attempt = 0;
        everOnline = true;
        // 新连接（含用户点重连后的新 socket）：snapshot_stale 计数清零，允许再试一次
        staleSnapshotAttempts = 0;
        staleBlocked = false;
        lastErrorCode = "";
        lastErrorMessage = "";
        const self = isRow(message.self) ? message.self : null;
        selfClient = self ? String(self.client_id || self.clientId || "") : "";
        selfUserId = self ? Number(self.user_id) || 0 : 0;
        const nextRole = self ? normalizeRole(self.role) : null;
        if (nextRole) role = nextRole;
        const room = isRow(message.room) ? message.room : null;
        if (room) roomName = String(room.canvas_title || room.title || roomName || "");
        updateMembers(Array.isArray(message.users) ? (message.users as unknown[]) : []);
        emit({ status: "online", role, roomId, roomName, closedReason: null });
        lastPongAt = now();
        startTimers();
        send({ type: "ping" });
        if (snapshotRequested) {
          snapshotRequested = false;
          void adoptSnapshot();
        } else {
          sendHello();
        }
        break;
      }
      case "hello_ack": {
        const seq = Number(message.seq) || 0;
        if (seq > lastSeq) lastSeq = seq;
        if (waitingSnapshot) break;
        if (catchingUp) {
          catchingUp = false;
          const rest = incomingBuffer.splice(0).sort((a, b) => a.seq - b.seq);
          for (const item of rest) {
            if (item.seq <= lastSeq) continue;
            lastSeq = item.seq;
            enqueueApply(() => applyRemoteOp(item.seq, item.op));
          }
        }
        // 历史重放可能是相对本地未确认编辑的旧值：等重放按序应用完，再按 opId 顺序把还没 ack 的本地编辑
        // 重新压回去，随后按原 opId 重发；服务端会把它排在那些历史 op 之后（与本地结果一致）。
        enqueueApply(async () => { for (const item of pending) handlers.onOp(item.local); });
        flushPending();
        void pump();
        break;
      }
      case "need_snapshot": {
        const stale = message.snapshot_stale === true;
        if (stale) {
          if (staleBlocked) break;
          if (staleSnapshotAttempts >= 1) {
            // 同一连接已经为 stale 快照试过一次：再拉也是同样的旧快照，停手等用户重连（新连接会清零计数）
            staleBlocked = true;
            waitingSnapshot = false;
            catchingUp = false;
            stopSnapshotRetry();
            setStatus("offline");
            options.onError?.("协作历史太旧，请让在线成员更新快照后重连");
            break;
          }
          staleSnapshotAttempts += 1;
        }
        void adoptSnapshot();
        break;
      }
      case "op": {
        const seq = Number(message.seq) || 0;
        if (seq <= 0) return;
        const from = isRow(message.from) ? message.from : null;
        // 自己的 op 网关不会再广播；快照补齐时历史里会带回来，跳过（本机早已应用）
        if (from && String(from.clientId || "") === clientId) return;
        if (seq <= lastSeq) return;
        const op = sanitizeOp(message.op);
        if (!op) return;
        if (waitingSnapshot) {
          incomingBuffer.push({ seq, op });
          return;
        }
        if (catchingUp) {
          // 补齐期间收到的实时 op 先在缓冲区里等：重放按序到达，用重放的顺序应用
          const buffered = incomingBuffer.findIndex((item) => item.seq === seq);
          const chosen = buffered >= 0 ? incomingBuffer.splice(buffered, 1)[0].op : op;
          lastSeq = seq;
          noteIncomingOp();
          enqueueApply(() => applyRemoteOp(seq, chosen));
          return;
        }
        lastSeq = seq;
        noteIncomingOp();
        enqueueApply(() => applyRemoteOp(seq, op));
        break;
      }
      case "ack": {
        const opId = Number(message.opId) || 0;
        const seq = Number(message.seq) || 0;
        const at = pending.findIndex((item) => item.opId === opId);
        if (at >= 0) pending.splice(at, 1);
        if (seq > lastSeq) lastSeq = seq;
        if (joined) void pump();
        break;
      }
      case "cursor": {
        const cid = String(message.client_id || message.clientId || message.cid || "");
        const cursor = parseCursor(message);
        if (!cid || cid === selfClient || !cursor) return;
        peerCursors.set(cid, cursor);
        const member = members.find((item) => item.clientId === cid);
        if (!member) handlers.onJoin?.(cid);
        handlers.onPresence(cid, cursor, member?.name || undefined);
        break;
      }
      case "presence": {
        applyPresence(message);
        break;
      }
      case "pong": {
        lastPongAt = now();
        break;
      }
      case "error": {
        lastErrorCode = String(message.code || "");
        lastErrorMessage = String(message.message || "");
        if (lastErrorCode === "read_only") setRole("viewer");
        else if (lastErrorCode === "rate_limited") options.onError?.("操作太频繁，稍后再试");
        break;
      }
      case "media_request": {
        void resendMediaToPeer(String(message.media_id || ""));
        break;
      }
      case "media_ready":
      case "media":
      case "media_available": {
        const oldId = String(message.old_media_id || message.media_id || "");
        const newId = String(message.media_id || message.new_media_id || "");
        if (oldId && newId && oldId !== newId) void healMissing(oldId, newId);
        break;
      }
      default:
        break;
    }
  };

  function startTimers() {
    stopLoopTimers();
    lastPongAt = now();
    heartbeatTimer = timers.setInterval(() => {
      if (closed || !joined) return;
      if (now() - lastPongAt > heartbeatMs * 3) {
        try { socket?.close(); } catch { /* ignore */ }
        return;
      }
      send({ type: "ping" });
      refreshPeers();
    }, heartbeatMs);
    snapshotTimer = timers.setInterval(() => { void maybeUploadSnapshot(); }, snapshotIntervalMs);
  }

  function connect() {
    if (closed || socket) return;
    stopRetry();
    setStatus(everOnline ? (attempt > 2 ? "offline" : "reconnecting") : "connecting");
    let next: CloudSocket;
    try {
      next = new wsImpl(options.wsUrl || sameOriginWs(roomBase + "/ws"));
    } catch {
      attempt += 1;
      setStatus("offline");
      scheduleRetry();
      return;
    }
    socket = next;
    next.onopen = () => { lastErrorCode = ""; lastErrorMessage = ""; /* 等 welcome 再算在线 */ };
    next.onmessage = (event) => {
      let parsed: unknown;
      try { parsed = JSON.parse(String(event && event.data)); } catch { return; }
      if (isRow(parsed)) handleMessage(parsed);
    };
    next.onclose = (event) => {
      if (socket !== next) return;
      socket = null;
      const wasJoined = joined;
      joined = false;
      stopLoopTimers();
      stopCursorTimer();
      if (closed) return;
      const reason = closeReasonFor(event);
      if (reason) { finish(reason); return; }
      attempt += 1;
      setStatus(attempt > 3 ? "offline" : "reconnecting");
      scheduleRetry();
    };
    next.onerror = () => { try { next.close(); } catch { /* ignore */ } };
  }

  const sendCursorNow = () => {
    if (closed || !joined || !lastCursor) return;
    lastCursorSentAt = now();
    send({ type: "cursor", x: lastCursor.x, y: lastCursor.y });
  };

  const sendPresence = (cursor: PeerCursor | null) => {
    if (closed) return;
    lastCursor = cursor;
    if (!cursor || !joined) return;
    const gap = cursorThrottleMs - (now() - lastCursorSentAt);
    if (gap <= 0) { sendCursorNow(); return; }
    if (cursorTimer === null) {
      cursorTimer = timers.setTimeout(() => { cursorTimer = null; sendCursorNow(); }, gap);
    }
  };

  const sendOp = (op: CanvasOp) => {
    if (closed || readOnly()) return;
    outbox.push(op);
    void pump();
  };

  emit({ status: "connecting", role, roomId, roomName });
  setStatus("connecting");
  connect();

  return {
    clientId,
    transport: "cloud",
    sendOp,
    sendPresence,
    requestSnapshot() {
      if (closed) return;
      if (!joined) { snapshotRequested = true; return; }
      void adoptSnapshot();
    },
    reconnect() {
      if (closed) return;
      if (socket) {
        try { socket.close(); } catch { /* ignore */ }
        return;
      }
      stopRetry();
      connect();
    },
    close() {
      if (closed) return;
      closed = true;
      joined = false;
      stopRetry();
      stopLoopTimers();
      stopCursorTimer();
      stopSnapshotRetry();
      emit({ status: "closed" });
      try { socket?.close(1000, "closed"); } catch { /* ignore */ }
      socket = null;
    },
  };
}
