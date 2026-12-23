/**
 * 画布内好友聊天的云端数据层（登录 Shotpad 云账号时用）。
 * 全部走本机代理 /api/cloud/friends/*；未登录时 LanChat 继续用 /api/lan/*。
 *
 * 与局域网版的字段对齐：
 * - 好友 id：云端是 user_id（数字）→ 统一转字符串，和本地 id 同一个字段用；
 * - 消息 id：云端是数字（since_id 增量），转字符串做 UI key，游标单独用数字；
 * - 云端没有 pending / 补发，消息状态统一 sent；
 * - kind：网关只有 text / share，share 有 share_url（画布卡片）或 media_url。
 */
import type { LanFriend, LanFriendRequest, LanFriendRequestPeer, LanMe, LanMessage, LanMessageKind } from "./lanDoc";

export type CloudResult<T> = { ok: boolean; status: number; data: T | null; error: string };

export type CloudMedia = {
  id: string;
  name: string;
  size: number;
  content_type: string;
  url: string;
};

export const CLOUD_MEDIA_MAX_BYTES = 1024 * 1024 * 1024;
export const CLOUD_IMAGE_COMPRESS_BYTES = 2 * 1024 * 1024;
export type UploadProgress = (percent: number) => void;
const MEDIA_ALLOWED_EXACT = ["video/mp4", "video/webm", "application/pdf", "text/plain", "application/zip"];
const MEDIA_ALLOWED_PREFIX = ["image/", "audio/"];

export type CloudSession = {
  loggedIn: boolean;
  userId: string;
  me: LanMe | null;
};

const EMPTY_SESSION: CloudSession = { loggedIn: false, userId: "", me: null };
let session: CloudSession = EMPTY_SESSION;
let checkedAt = 0;
let profileCheckedAt = 0;
let inflight: Promise<CloudSession> | null = null;
/** 登录态：60 秒最多查一次 /api/cloud/me（原来 4 秒一次，还是每个画布各查一份） */
const SESSION_TTL = 60000;
/** 昵称 / 头像 / 好友码变化没那么频繁：60s 再拉一次，避免 5s 轮询每次多打两个接口 */
const PROFILE_TTL = 60000;

// 外壳登录 / 退出会 broadcast novai:cloud-updated：立刻作废缓存，下一轮马上切模式
if (typeof window !== "undefined") {
  window.addEventListener("message", (event: MessageEvent) => {
    const data = event.data as { type?: string } | null;
    if (!data) return;
    if (data.type === "novai:cloud-updated" || data.type === "novai-cloud-updated") {
      checkedAt = 0;
      profileCheckedAt = 0;
    }
  });
}

function cloudError(status: number, detail?: string): string {
  const text = String(detail || "").trim();
  if (status === 0) return "连不上本机的 Shotpad 服务，确认后端还在运行。";
  if (status === 401) return text || "登录已过期，请重新登录 Shotpad 账号。";
  if (text) return text;
  if (status === 403) return "你们还不是好友，先加好友再聊天。";
  if (status === 404) return "好友不存在，可能已经被删除。";
  if (status === 429) return "操作太频繁，请稍后再试。";
  if (status >= 500) return "云端服务暂时不可用，请稍后再试。";
  return "操作失败，请稍后再试。";
}

async function call<T>(path: string, init?: RequestInit): Promise<CloudResult<T>> {
  try {
    const response = await fetch(path, {
      ...init,
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "application/json", ...(init?.headers || {}) },
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      return { ok: false, status: response.status, data: null, error: cloudError(response.status, data?.detail) };
    }
    return { ok: true, status: response.status, data: data as T, error: "" };
  } catch {
    return { ok: false, status: 0, data: null, error: cloudError(0) };
  }
}

function text(value: unknown): string { return String(value ?? ""); }
function num(value: unknown): number { const n = Number(value); return Number.isFinite(n) ? n : 0; }

export function getCloudSession(): CloudSession { return session; }
export function isCloudChat(): boolean { return session.loggedIn; }

/** 是否处于云模式：每 60 秒最多查一次 /api/cloud/me；登录/退出会立刻清缓存，下一轮生效。 */
export async function refreshCloudSession(force = false): Promise<CloudSession> {
  if (!force && Date.now() - checkedAt < SESSION_TTL) return session;
  if (inflight) return inflight;
  inflight = (async () => {
    const meResult = await call<any>("/api/cloud/me");
    if (!meResult.ok) {
      // 网络抖动不切模式，保持当前状态，避免聊天页突然跳回局域网
      checkedAt = Date.now();
      return session;
    }
    if (!meResult.data?.logged_in) {
      session = EMPTY_SESSION;
      profileCheckedAt = 0;
      checkedAt = Date.now();
      return session;
    }
    const userId = text(meResult.data?.user?.id ?? meResult.data?.user_id);
    if (!force && session.loggedIn && session.userId === userId && session.me
        && Date.now() - profileCheckedAt < PROFILE_TTL) {
      checkedAt = Date.now();
      return session;
    }
    const [profile, code] = await Promise.all([
      call<any>("/api/cloud/profile"),
      call<any>("/api/cloud/friends/code"),
    ]);
    const profileData = profile.ok && profile.data?.profile ? profile.data.profile : {};
    const friendCode = code.ok ? text(code.data?.friend_code) : "";
    const nickname = text(profileData.nickname) || text(meResult.data?.email) || "Shotpad 用户";
    const avatar = text(profileData.avatar);
    session = {
      loggedIn: true,
      userId,
      me: {
        id: userId,
        nickname,
        avatar,
        code: "",
        friend_code: friendCode,
        direct_code: "",
        lan_ip: "",
        port: "",
        version: "",
      },
    };
    profileCheckedAt = Date.now();
    checkedAt = Date.now();
    return session;
  })();
  try { return await inflight; } finally { inflight = null; }
}

export function normalizeCloudFriend(raw: any): LanFriend {
  const id = text(raw?.id ?? raw?.user_id);
  return {
    id,
    code: text(raw?.friend_code ?? raw?.code),
    nickname: text(raw?.nickname) || "Shotpad 用户",
    avatar: text(raw?.avatar),
    base_url: "",
    online: !!raw?.online,
    last_seen: 0,
    unread: Math.max(0, num(raw?.unread ?? raw?.unread_last)),
    added_by: "cloud",
  };
}

function normalizePeer(raw: any): LanFriendRequestPeer {
  return {
    id: text(raw?.id ?? raw?.user_id),
    nickname: text(raw?.nickname) || "Shotpad 用户",
    avatar: text(raw?.avatar),
    base_url: "",
    code: text(raw?.friend_code ?? raw?.code),
  };
}

function normalizeRequest(raw: any): LanFriendRequest {
  const created = num(raw?.created_at);
  const ts = num(raw?.ts) || (created && created < 100000000000 ? created * 1000 : created);
  return {
    id: text(raw?.id),
    ts,
    status: (text(raw?.status) || "pending") as LanFriendRequest["status"],
    from: raw?.from ? normalizePeer(raw.from) : undefined,
    to: raw?.to ? normalizePeer(raw.to) : undefined,
  };
}

function normalizeMessage(raw: any): LanMessage {
  const from = text(raw?.from);
  const rawKind = text(raw?.kind) || "text";
  const mediaName = text(raw?.media_name);
  const mediaUrl = mediaUrlForCanvas(text(raw?.media_url));
  let kind: LanMessageKind = "text";
  if (rawKind === "share") {
    kind = mediaUrl ? cloudMediaKind({ name: mediaName, content_type: "" }) : "canvas";
  } else if (rawKind === "canvas" || rawKind === "image" || rawKind === "video" || rawKind === "file" || rawKind === "collab_invite") {
    // collab_invite 必须原样放行：吞成 text 就只剩一段没人能点的文字
    kind = rawKind;
  }
  const created = num(raw?.created_at);
  const ts = created && created < 100000000000 ? created * 1000 : created;
  return {
    id: text(raw?.id),
    kind,
    text: text(raw?.text),
    share_url: text(raw?.share_url),
    canvas_title: text(raw?.canvas_title),
    invite_code: text(raw?.invite_code ?? raw?.code),
    invite_role: text(raw?.invite_role ?? raw?.role),
    room_id: text(raw?.room_id ?? raw?.roomId),
    media_url: mediaUrl,
    media_name: mediaName,
    media_size: num(raw?.media_size),
    ts,
    dir: session.userId && from === session.userId ? "out" : "in",
    status: "sent",
    read: !!raw?.read,
  };
}

export async function listCloudFriends(): Promise<CloudResult<{ friends: LanFriend[] }>> {
  const result = await call<any>("/api/cloud/friends");
  if (!result.ok) return { ...result, data: null };
  const friends = Array.isArray(result.data?.friends) ? result.data.friends.map(normalizeCloudFriend) : [];
  return { ok: true, status: result.status, data: { friends }, error: "" };
}

export async function listCloudRequests(): Promise<CloudResult<{ incoming: LanFriendRequest[]; outgoing: LanFriendRequest[] }>> {
  const result = await call<any>("/api/cloud/friends/requests");
  if (!result.ok) return { ...result, data: null };
  return {
    ok: true,
    status: result.status,
    data: {
      incoming: Array.isArray(result.data?.incoming) ? result.data.incoming.map(normalizeRequest) : [],
      outgoing: Array.isArray(result.data?.outgoing) ? result.data.outgoing.map(normalizeRequest) : [],
    },
    error: "",
  };
}

export async function listCloudMessages(friendId: string, sinceId = 0): Promise<CloudResult<{ messages: LanMessage[] }>> {
  const result = await call<any>("/api/cloud/friends/" + encodeURIComponent(friendId) + "/messages?since_id=" + Math.max(0, Math.floor(sinceId || 0)));
  if (!result.ok) return { ...result, data: null };
  const messages = Array.isArray(result.data?.messages) ? result.data.messages.map(normalizeMessage) : [];
  return { ok: true, status: result.status, data: { messages }, error: "" };
}

function guessMediaType(name: string, declared: string): string {
  const text = String(declared || "").split(";")[0].trim().toLowerCase();
  if (text && (MEDIA_ALLOWED_EXACT.includes(text) || MEDIA_ALLOWED_PREFIX.some((prefix) => text.startsWith(prefix)))) {
    return text;
  }
  const ext = String(name || "").split(".").pop()?.toLowerCase() || "";
  const byExt: Record<string, string> = {
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp",
    gif: "image/gif", bmp: "image/bmp", avif: "image/avif",
    mp4: "video/mp4", webm: "video/webm",
    mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg",
    pdf: "application/pdf", txt: "text/plain", log: "text/plain", md: "text/plain",
    zip: "application/zip",
  };
  return byExt[ext] || text;
}

export function cloudMediaKind(media: { name?: string; content_type?: string } | null | undefined): "image" | "video" | "file" {
  const type = String(media?.content_type || guessMediaType(String(media?.name || ""), "")).toLowerCase();
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("video/")) return "video";
  return "file";
}

function mediaUrlForCanvas(url: string): string {
  const text = String(url || "");
  if (text.startsWith("/v1/friends/media/")) return "/api/cloud/friends/media/" + text.slice("/v1/friends/media/".length);
  return text;
}

function canvasBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), type, quality));
}

/** 普通聊天图片超过 2MB 时先压到 2MB 内；转 JPEG、自动缩尺寸，透明底补白。 */
export async function compressCloudImage(file: File): Promise<File> {
  if (!file || !file.type.startsWith("image/") || file.size <= CLOUD_IMAGE_COMPRESS_BYTES) return file;
  let source: ImageBitmap | HTMLImageElement | null = null;
  let objectUrl = "";
  let width = 0;
  let height = 0;
  try {
    if (typeof createImageBitmap === "function") {
      source = await createImageBitmap(file);
      width = source.width;
      height = source.height;
    } else {
      objectUrl = URL.createObjectURL(file);
      source = await new Promise<HTMLImageElement>((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error("image_decode_failed"));
        image.src = objectUrl;
      });
      width = source.naturalWidth;
      height = source.naturalHeight;
    }
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) return file;
    const maxSide = 4096;
    if (Math.max(width, height) > maxSide) {
      const ratio = maxSide / Math.max(width, height);
      width = Math.max(1, Math.round(width * ratio));
      height = Math.max(1, Math.round(height * ratio));
    }
    let quality = 0.9;
    let blob: Blob | null = null;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      canvas.width = width;
      canvas.height = height;
      context.fillStyle = "#fff";
      context.fillRect(0, 0, width, height);
      context.drawImage(source as CanvasImageSource, 0, 0, width, height);
      blob = await canvasBlob(canvas, "image/jpeg", quality);
      if (blob && blob.size <= CLOUD_IMAGE_COMPRESS_BYTES) {
        const base = file.name.replace(/\.[^.]+$/, "") || "image";
        return new File([blob], base + ".jpg", { type: "image/jpeg", lastModified: file.lastModified });
      }
      if (quality > 0.55) {
        quality -= 0.1;
      } else {
        width = Math.max(1, Math.round(width * 0.78));
        height = Math.max(1, Math.round(height * 0.78));
        quality = 0.85;
      }
    }
    if (blob) {
      const base = file.name.replace(/\.[^.]+$/, "") || "image";
      return new File([blob], base + ".jpg", { type: "image/jpeg", lastModified: file.lastModified });
    }
    return file;
  } catch {
    return file;
  } finally {
    if (source && "close" in source) {
      try { source.close(); } catch { /* 部分浏览器没有 close */ }
    }
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}

export async function uploadCloudMedia(file: File, onProgress?: UploadProgress): Promise<CloudResult<{ media: CloudMedia }>> {
  if (!file || !file.size) return { ok: false, status: 0, data: null, error: "文件是空的，换一个再发" };
  if (file.size > CLOUD_MEDIA_MAX_BYTES) {
    return { ok: false, status: 413, data: null, error: "文件超过 1GB 上限，无法发送" };
  }
  const contentType = guessMediaType(file.name, file.type);
  if (!contentType || (!MEDIA_ALLOWED_EXACT.includes(contentType) && !MEDIA_ALLOWED_PREFIX.some((prefix) => contentType.startsWith(prefix)))) {
    return { ok: false, status: 400, data: null, error: "文件类型不支持（仅图片 / 视频 / 音频 / PDF / 文本 / zip）" };
  }
  const form = new FormData();
  const blob = file.type === contentType ? file : new Blob([file], { type: contentType });
  form.append("file", blob, file.name);
  return new Promise<CloudResult<{ media: CloudMedia }>>((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/cloud/friends/media", true);
    xhr.withCredentials = true;
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress?.(Math.min(1, event.loaded / event.total));
    };
    const parse = () => {
      let data: any = null;
      try { data = JSON.parse(xhr.responseText || "{}"); } catch { data = null; }
      return data;
    };
    xhr.onload = () => {
      const data = parse();
      if (xhr.status < 200 || xhr.status >= 300) {
        resolve({ ok: false, status: xhr.status, data: null, error: cloudError(xhr.status, data?.detail) });
        return;
      }
      const raw = data?.media || {};
      const id = text(raw.id);
      if (!id) {
        resolve({ ok: false, status: 502, data: null, error: "云端没有返回附件编号，请重试" });
        return;
      }
      onProgress?.(1);
      resolve({
        ok: true,
        status: xhr.status,
        data: {
          media: {
            id,
            name: text(raw.name) || file.name,
            size: num(raw.size) || file.size,
            content_type: text(raw.content_type) || contentType,
            url: text(raw.url) || "/api/cloud/friends/media/" + id,
          },
        },
        error: "",
      });
    };
    xhr.onerror = () => resolve({ ok: false, status: 0, data: null, error: cloudError(0) });
    xhr.onabort = () => resolve({ ok: false, status: 0, data: null, error: "上传已取消" });
    xhr.send(form);
  });
}

export async function sendCloudMessage(friendId: string, input: {
  text?: string;
  kind?: LanMessageKind;
  share_url?: string;
  canvas_title?: string;
  media_id?: string;
  media_url?: string;
  media_name?: string;
  media_size?: number;
}): Promise<CloudResult<{ message: LanMessage }>> {
  const hasMedia = !!input.media_id;
  const isMediaKind = input.kind === "image" || input.kind === "video" || input.kind === "file";
  if (input.kind && !["text", "canvas", "image", "video", "file"].includes(input.kind)) {
    return { ok: false, status: 0, data: null, error: "消息类型不支持" };
  }
  if (isMediaKind && !hasMedia) {
    return { ok: false, status: 0, data: null, error: "附件还没上传完成，请重试" };
  }
  const body: Record<string, unknown> = {
    kind: (!input.kind || input.kind === "text") ? "text" : "share",
    text: input.text || "",
    share_url: input.share_url || "",
    canvas_title: input.canvas_title || "",
  };
  if (hasMedia) {
    body.media_id = input.media_id;
    body.media_url = input.media_url || "";
    body.media_name = input.media_name || "";
    body.media_size = input.media_size || 0;
  }
  const result = await call<any>("/api/cloud/friends/" + encodeURIComponent(friendId) + "/send", {
    method: "POST", body: JSON.stringify(body),
  });
  if (!result.ok) return { ...result, data: null };
  const message = normalizeMessage(result.data?.message);
  return { ok: true, status: result.status, data: { message }, error: "" };
}

export async function markCloudRead(friendId: string): Promise<CloudResult<any>> {
  return call<any>("/api/cloud/friends/" + encodeURIComponent(friendId) + "/read", { method: "POST", body: "{}" });
}

export async function addCloudFriend(code: string): Promise<CloudResult<any>> {
  const result = await call<any>("/api/cloud/friends", { method: "POST", body: JSON.stringify({ code }) });
  if (!result.ok) return result;
  const data = result.data || {};
  return {
    ok: true,
    status: result.status,
    data: {
      friend: data.friend ? normalizeCloudFriend(data.friend) : undefined,
      pending: !!data.pending,
      request: data.request ? normalizeRequest(data.request) : undefined,
    },
    error: "",
  };
}

export async function respondCloudRequest(requestId: string, accept: boolean): Promise<CloudResult<any>> {
  return call<any>(
    "/api/cloud/friends/requests/" + encodeURIComponent(requestId) + (accept ? "/accept" : "/reject"),
    { method: "POST", body: "{}" },
  );
}

export async function removeCloudFriend(friendId: string): Promise<CloudResult<any>> {
  return call<any>("/api/cloud/friends/" + encodeURIComponent(friendId), { method: "DELETE" });
}

export async function saveCloudProfile(nickname: string, avatar: string): Promise<CloudResult<any>> {
  const result = await call<any>("/api/cloud/profile", {
    method: "PUT", body: JSON.stringify({ nickname, avatar }),
  });
  if (result.ok && session.me) {
    session = { ...session, me: { ...session.me, nickname, avatar } };
  }
  return result;
}

export async function cloudHeartbeat(): Promise<void> {
  if (!session.loggedIn) return;
  await call<any>("/api/cloud/presence/heartbeat", { method: "POST", body: "{}" });
}
