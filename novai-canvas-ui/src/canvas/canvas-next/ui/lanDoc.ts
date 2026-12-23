/**
 * 局域网好友 / 聊天的纯函数（T51）：好友码解析、消息合并、未读统计、时间与错误文案。
 * 单独成文件是为了能用 esbuild 直接单测（不 import React / CSS）。
 */

export type LanView = "list" | "chat" | "add" | "me";

export type LanMe = {
  id: string;
  nickname: string;
  avatar: string;
  /** 6 位数字好友 ID（如 483920），聊天/列表里的 "#CODE" 用它；旧版字母码仍可能出现在这里 */
  code: string;
  friend_code: string;
  direct_code?: string;
  lan_ip: string;
  port: string;
  version: string;
};

export type LanFriend = {
  id: string;
  code: string;
  nickname: string;
  avatar: string;
  base_url: string;
  online: boolean;
  last_seen: number;
  unread: number;
  added_by: string;
};

export type LanMessageKind = "text" | "canvas" | "image" | "video" | "file" | "collab_invite";
/** pending = 没送出去，已落库，等对方上线由后端自动补发 */
export type LanMessageStatus = "sent" | "failed" | "pending" | "received";
export type LanMessage = {
  id: string;
  kind: LanMessageKind;
  text: string;
  share_url: string;
  canvas_title: string;
  /** 协作邀请（kind=collab_invite）带：邀请码 / 权限 / 房间号；旧字段可能只出现在 share_url 里 */
  invite_code?: string;
  invite_role?: string;
  room_id?: string;
  /** 图片 / 视频消息才有：本机 /api/lan/media/<id> 的绝对地址 */
  media_id?: string;
  media_url?: string;
  media_name?: string;
  media_size?: number;
  ts: number;
  dir: "in" | "out" | "sys";
  status: LanMessageStatus;
  read: boolean;
};

export type LanFriendRequestStatus = "pending" | "accepted" | "rejected" | "failed";

/** 好友请求里对方那一半（incoming 是 from，outgoing 是 to） */
export type LanFriendRequestPeer = {
  id: string;
  nickname: string;
  avatar: string;
  base_url: string;
  code: string;
  /** outgoing 不带；incoming 里是请求方的局域网口令，回调时用 */
  token?: string;
};

export type LanFriendRequest = {
  id: string;
  ts: number;
  status: LanFriendRequestStatus;
  from?: LanFriendRequestPeer;
  to?: LanFriendRequestPeer;
  error?: string;
};

/** 协作邀请的 10 位易读邀请码（也接受整条 novai://collab/<code>）；读不到返回空串。 */
export function collabInviteCodeOf(message: { invite_code?: string; share_url?: string; text?: string }): string {
  const direct = String(message.invite_code || "").trim();
  if (/^[0-9A-Za-z]{10}$/.test(direct)) return direct.toUpperCase();
  const source = [message.share_url, message.text].map((item) => String(item || "")).join(" ");
  const deep = /novai:(?:\/\/)?collab\/([0-9A-Za-z]{10})/i.exec(source);
  if (deep) return deep[1].toUpperCase();
  return "";
}

export function collabInviteRoleLabel(role: unknown): string {
  const raw = String(role || "").toLowerCase();
  if (raw === "viewer" || raw === "view" || raw === "read" || raw === "readonly") return "只读";
  if (raw === "owner" || raw === "host") return "房主";
  return "可编辑";
}

/** 旧好友码：Shotpad-<局域网IP>:<端口>-<32+ 位口令>（与后端 parse_friend_code 同一套规则） */
const FRIEND_CODE = /^(?:Shotpad|NOVAI)-((?:\d{1,3}\.){3}\d{1,3}):(\d{1,5})-([A-Za-z0-9_-]{32,})$/;
/** 6 位数字短码（如 483920），也兼容旧版 6 位字母码；允许带 Shotpad- 前缀（用户可能从好友码里抄后半截） */
const SHORT_CODE = /^(?:Shotpad-|NOVAI-)?(\d{6}|[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6})$/i;

export type ParsedFriendCode = {
  /** 6 位数字短码（旧版字母码归一成大写）；旧格式没有，为空串 */
  code: string;
  /** 旧格式（ip:port-token）才有，短码为空 */
  ip: string;
  port: number;
  token: string;
  base_url: string;
};

export function parseFriendCode(input: unknown): ParsedFriendCode | null {
  const text = typeof input === "string" ? input.trim().replace(/\s+/g, "") : "";
  if (!text) return null;
  const short = SHORT_CODE.exec(text);
  if (short) return { code: short[1].toUpperCase(), ip: "", port: 0, token: "", base_url: "" };
  const match = FRIEND_CODE.exec(text);
  if (!match) return null;
  const port = Number(match[2]);
  if (!port || port < 1 || port > 65535) return null;
  return { code: "", ip: match[1], port, token: match[3], base_url: "http://" + match[1] + ":" + port };
}

/** 收到的消息并进本地列表：按 id 去重（同一 id 用后到的覆盖），再按时间排序 */
export function mergeLanMessages(current: LanMessage[], incoming: LanMessage[]): LanMessage[] {
  const byId = new Map<string, LanMessage>();
  for (const item of Array.isArray(current) ? current : []) if (item && item.id) byId.set(item.id, item);
  for (const item of Array.isArray(incoming) ? incoming : []) if (item && item.id) byId.set(item.id, item);
  const numericId = (id: string) => /^\d+$/.test(String(id || ""));
  return [...byId.values()].sort((a, b) => {
    const byTime = (Number(a.ts) || 0) - (Number(b.ts) || 0);
    if (byTime) return byTime;
    // 云端消息 id 是数字：同一秒内按数值排，不能按字符串（"10" < "9"）
    if (numericId(a.id) && numericId(b.id)) return Number(a.id) - Number(b.id);
    return String(a.id).localeCompare(String(b.id));
  });
}

/** 好友列表里所有未读之和（入口红点） */
export function unreadTotal(friends: LanFriend[] | null | undefined): number {
  return (Array.isArray(friends) ? friends : []).reduce((n, item) => n + Math.max(0, Number(item?.unread) || 0), 0);
}

/** 在线好友数 */
export function onlineCount(friends: LanFriend[] | null | undefined): number {
  return (Array.isArray(friends) ? friends : []).filter((item) => !!item?.online).length;
}

/** 头像兜底：emoji 直接用，data URL 走 <img>，其余用昵称首字 */
export function avatarText(friend: { nickname?: string; avatar?: string } | null | undefined): string {
  const avatar = String(friend?.avatar || "").trim();
  if (avatar && !avatar.startsWith("data:")) return avatar.slice(0, 8);
  return (String(friend?.nickname || "友").trim()[0] || "友").toUpperCase();
}

export function isDataAvatar(avatar: unknown): boolean {
  return typeof avatar === "string" && avatar.startsWith("data:image/");
}

/** 媒体消息的类型标签：图片 / 视频，其它 kind 返回空串 */
export function mediaKindLabel(kind: unknown): string {
  if (kind === "image") return "[图片]";
  if (kind === "video") return "[视频]";
  if (kind === "file") return "[文件]";
  return "";
}

/** 会话列表里的一行摘要 */
export function messagePreview(message: LanMessage | null | undefined): string {
  if (!message) return "还没有消息";
  if (message.kind === "canvas") return "画布 · " + (message.canvas_title || "未命名画布");
  const text = String(message.text || "").replace(/\s+/g, " ").trim();
  const media = mediaKindLabel(message.kind);
  if (media) return media + (text ? " " + text.slice(0, 36) : "");
  return text ? text.slice(0, 40) : "还没有消息";
}

/** 好友请求里「对方」是谁：incoming 看 from，outgoing 看 to */
export function requestPeer(request: LanFriendRequest | null | undefined): LanFriendRequestPeer | null {
  if (!request) return null;
  const peer = request.from || request.to;
  return peer && typeof peer === "object" ? peer : null;
}

/** 好友请求的一句话（列表顶部的请求行 / outgoing 提示都用它） */
export function requestPreview(request: LanFriendRequest | null | undefined): string {
  if (!request) return "";
  const name = String(requestPeer(request)?.nickname || "").trim() || "对方";
  if (request.status === "accepted") return "已和 " + name + " 成为好友";
  if (request.status === "rejected") return name + " 拒绝了你的好友请求";
  if (request.status === "failed") return "给 " + name + " 的好友请求没送到";
  if (request.from) return name + " 请求添加好友";
  return "已向 " + name + " 发送好友请求，等对方同意";
}

function pad2(value: number): string {
  return value < 10 ? "0" + value : String(value);
}

function dayStart(ts: number): number {
  const date = new Date(ts);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** 会话里每条消息的时间：今天 HH:MM / 昨天 HH:MM / 更早 M月D日 */
export function messageTimeLabel(ts: number, now: number = Date.now()): string {
  const value = Number(ts) || 0;
  if (!value) return "";
  const date = new Date(value);
  const today = dayStart(now);
  const hour = pad2(date.getHours()) + ":" + pad2(date.getMinutes());
  if (value >= today) return hour;
  if (value >= today - 86400000) return "昨天 " + hour;
  return (date.getMonth() + 1) + "月" + date.getDate() + "日 " + hour;
}

/** 需要插入「日期分隔」时返回标签，否则空串（同一天不重复插） */
export function daySeparator(ts: number, previousTs: number, now: number = Date.now()): string {
  if (!ts) return "";
  if (previousTs && dayStart(previousTs) === dayStart(ts)) return "";
  const date = new Date(ts);
  const today = dayStart(now);
  if (ts >= today) return "今天";
  if (ts >= today - 86400000) return "昨天";
  return (date.getMonth() + 1) + "月" + date.getDate() + "日";
}

/** 好友状态：在线 / 离线（几分钟前在线 / 从未连上） */
export function friendStatusLabel(friend: LanFriend | null | undefined, now: number = Date.now()): string {
  if (!friend) return "";
  const seen = Number(friend.last_seen) || 0;
  if (friend.online) return "在线";
  if (!seen) return "离线";
  const minutes = Math.max(1, Math.round((now - seen) / 60000));
  if (minutes < 60) return "离线 · " + minutes + " 分钟前在线";
  const hours = Math.round(minutes / 60);
  if (hours < 24) return "离线 · " + hours + " 小时前在线";
  return "离线";
}

/** 后端 / 网络错误 → 一句用户能懂的话（不静默、不吞错误） */
export function lanErrorMessage(status: number, detail?: string): string {
  const text = String(detail || "").trim();
  if (status === 0) return "连不上本机的 Shotpad 服务，确认后端还在运行。";
  if (status === 400) return text || "好友码不对，检查后重试。";
  if (status === 403) return "好友凭据无效：让对方删掉你之后重新用好友码加一次。";
  if (status === 404) return text || "好友不存在，可能已经被删除。";
  if (status === 410) return "这条分享已经失效，请对方重新发一张画布。";
  if (status === 502) return text || "对方暂时没响应，消息已保存，恢复后会自动补发。";
  if (status >= 500) return "对方那台 Shotpad 出了点问题，稍后再试。";
  return text || "操作失败，请稍后再试。";
}

/** 没送出去的消息在气泡下方补一句（空串 = 不用提示，正常消息不打扰） */
export function messageDeliveryLabel(status: unknown): string {
  if (status === "pending") return "未送达 · 对方上线后自动补发";
  return "";
}

/** 从分享链接里取 token（画布卡片只存链接，打开时复用 T49 的只读预览） */
export function shareTokenOf(url: unknown): string {
  const text = typeof url === "string" ? url.trim() : "";
  if (!text) return "";
  try {
    const parsed = new URL(text, "http://local");
    const cloud = /\/(?:s|v1\/share|api\/cloud\/share)\/([0-9a-f]{32})\/?$/i.exec(parsed.pathname || "");
    if (cloud) return cloud[1];
    const token = parsed.searchParams.get("share") || "";
    return /^[A-Za-z0-9_-]{16,}$/.test(token) ? token : "";
  } catch {
    const cloud = /\/(?:s|v1\/share|api\/cloud\/share)\/([0-9a-f]{32})\/?$/i.exec(text);
    if (cloud) return cloud[1];
    const match = /[?&]share=([^&#\s]+)/.exec(text);
    return match ? match[1] : "";
  }
}

/**
 * 画布快照里的相对路径（/output/…、/assets/…）在本机页面会指向自己，必须补上分享者的 origin；
 * 分享链接里带了对方的局域网口令时，数据面（/output、/assets、/apps）再拼一次 token，图片才打得开。
 * 纯函数，便于单测；不改快照里的非路径字段。
 */
const MEDIA_PATH = new RegExp("^/(?:output|assets|apps)/");

export function absolutizeSnapshot<T>(snapshot: T, shareUrl: unknown): T {
  const text = typeof shareUrl === "string" ? shareUrl.trim() : "";
  if (!snapshot || !text) return snapshot;
  let origin = "";
  let token = "";
  try {
    const parsed = new URL(text, "http://local");
    origin = parsed.origin === "http://local" ? "" : parsed.origin;
    token = parsed.searchParams.get("token") || "";
  } catch {
    return snapshot;
  }
  if (!origin) return snapshot;
  const fix = (value: string): string => {
    if (!value.startsWith("/") || value.startsWith("//")) return value;
    if (!token || !MEDIA_PATH.test(value)) return origin + value;
    return origin + value + (value.includes("?") ? "&" : "?") + "token=" + encodeURIComponent(token);
  };
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return fix(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = walk(item);
      return out;
    }
    return value;
  };
  return walk(snapshot) as T;
}

/** 本地消息 id：后端只收 [A-Za-z0-9_-]{6,64} */
export function newMessageId(): string {
  return "m_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
