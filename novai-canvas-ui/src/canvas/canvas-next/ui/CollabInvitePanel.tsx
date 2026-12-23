/**
 * 云端协作邀请面板（分享菜单第一项）：邀请好友、复制邀请链接、查看成员、结束 / 退出。
 * 连接与在线状态由 transport 写进 store.state.collab，这里只读；请求走本机 /api/cloud/collab 代理。
 * 文字为主：好友和成员都是普通行，分隔靠留白，不画线框。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { openShellLogin } from "../cloudState";
import { collabMemberLabel } from "../collabNames";
import { missingMediaNotice, rescueRoomMedia, residualCollabMediaIds } from "../collabRescue";
import { useCtl, useS, type Ctl } from "./ctx";
import { Icon } from "./Icon";
import "./share-panel.css";

export type CollabRole = "owner" | "editor" | "viewer";
export type CollabMember = {
  userId: string;
  name: string;
  avatarUrl: string;
  color: string;
  role: CollabRole;
  online: boolean;
  self: boolean;
};
export type CollabView = {
  status: string;
  role: CollabRole;
  roomId: string;
  roomName: string;
  members: CollabMember[];
  closedReason: string;
  missingAssets: unknown[];
};
type Friend = { id: string; nickname: string; avatar: string; online: boolean };
type RoomInfo = { id: string; name: string; role: CollabRole };
type LinkInfo = { code: string; url: string; expiresAt: number };
type Api<T> = { ok: true; data: T } | { ok: false; status: number; code: string; error: string };

const ROLE_ORDER: CollabRole[] = ["editor", "viewer"];

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : value == null ? "" : String(value).trim();
}

export function collabRoleOf(value: unknown, fallback: CollabRole = "editor"): CollabRole {
  const raw = text(value).toLowerCase();
  if (!raw) return fallback;
  if (raw === "owner" || raw === "host" || raw === "admin") return "owner";
  if (raw === "viewer" || raw === "view" || raw === "read" || raw === "readonly") return "viewer";
  if (raw === "editor" || raw === "edit" || raw === "write") return "editor";
  return fallback;
}

export function collabRoleLabel(role: unknown): string {
  const value = collabRoleOf(role);
  return value === "owner" ? "房主" : value === "viewer" ? "只读" : "可编辑";
}

function normalizeMember(value: unknown, index = 0): CollabMember {
  const raw = asRecord(value);
  // `??` 遇到空串会停下：gateway 没昵称时 nickname 是 ""，要接着看 username / 其它别名。
  const name = text(raw.name) || text(raw.nickname) || text(raw.username);
  const avatarUrl = text(raw.avatarUrl) || text(raw.avatar_url) || text(raw.avatar);
  return {
    userId: text(raw.userId ?? raw.user_id ?? raw.id),
    name: collabMemberLabel(name, index),
    avatarUrl,
    color: text(raw.color),
    role: collabRoleOf(raw.role, "editor"),
    online: raw.online === true,
    self: raw.self === true || raw.is_self === true,
  };
}

/** store.state.collab 只在 transport 落地后才带这些字段，这里做一次宽松读取，UI 不依赖它的类型。 */
export function collabViewOf(value: unknown): CollabView {
  const raw = asRecord(value);
  const members = Array.isArray(raw.members) ? raw.members.map(normalizeMember) : [];
  return {
    status: text(raw.status),
    role: collabRoleOf(raw.role, "editor"),
    roomId: text(raw.roomId ?? raw.room_id),
    roomName: text(raw.roomName ?? raw.room_name ?? raw.canvas_title),
    members,
    closedReason: text(raw.closedReason ?? raw.closed_reason),
    missingAssets: Array.isArray(raw.missingAssets) ? raw.missingAssets : [],
  };
}

const CODE_TEXT: Record<string, string> = {
  invite_expired: "邀请已过期或被撤销",
  invite_revoked: "邀请已过期或被撤销",
  invite_invalid: "邀请已过期或被撤销",
  invalid_code: "邀请已过期或被撤销",
  room_not_found: "协作已结束",
  room_closed: "对方已结束协作",
  not_member: "你已被移出协作",
  member_removed: "你已被移出协作",
  removed: "你已被移出协作",
  forbidden: "你已被移出协作",
  read_only: "你是只读成员，不能做这个操作",
  owner_only: "只有房主可以这样做",
  already_member: "你已经在协作里了",
  rate_limited: "操作太频繁，请稍后再试",
  too_many_rooms: "最多同时开 5 个协作房间，先结束一个再试",
  not_owner: "只有房主可以这样做",
  owner_cannot_leave: "房主不能退出，请结束协作",
  member_not_found: "这个成员已经不在协作里",
  canvas_forbidden: "你在这张画布上没有管理权限",
  canvas_not_found: "这张画布已经不在了",
};

export function collabErrorText(status: number, data: unknown, fallback = "操作失败，请稍后重试"): string {
  if (!status) return "网络断开，正在重连";
  const raw = asRecord(data);
  const code = text(raw.code).toLowerCase();
  const detail = text(raw.detail) || text(raw.message);
  if (CODE_TEXT[code]) return CODE_TEXT[code];
  if (status === 401) return "请先登录 Shotpad 账号";
  // 后端 detail 是面向用户的中文；有它就先用，别把具体原因盖成通用状态文案
  if (detail && /[\u4e00-\u9fff]/.test(detail)) return detail;
  if (status === 403) return "你已被移出协作";
  if (status === 404 || status === 410) return "邀请已过期或被撤销";
  if (status === 409) return "对方已结束协作";
  if (status === 429) return "操作太频繁，请稍后再试";
  if (status >= 500) return "Shotpad 服务暂时不可用，稍后再试";
  return detail || fallback;
}

async function collabApi<T>(path: string, init?: RequestInit): Promise<Api<T>> {
  try {
    const response = await fetch("/api/cloud/collab" + path, {
      cache: "no-store",
      ...init,
      headers: {
        Accept: "application/json",
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...(init?.headers || {}),
      },
    });
    const data: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      return { ok: false, status: response.status, code: text(asRecord(data).code), error: collabErrorText(response.status, data) };
    }
    return { ok: true, data: data as T };
  } catch {
    return { ok: false, status: 0, code: "", error: "网络断开，正在重连" };
  }
}

/** 邀请码是 10 位易读字符；也接受整条 novai://collab/<code> 链接。 */
export function normalizeInviteCode(value: unknown): string {
  const raw = text(value);
  if (!raw) return "";
  const deep = /novai:(?:\/\/)?collab\/([0-9A-Za-z]{10})/i.exec(raw);
  if (deep) return deep[1].toUpperCase();
  if (/^[0-9A-Za-z]{10}$/.test(raw)) return raw.toUpperCase();
  const loose = /(?:^|[^0-9A-Za-z])([0-9A-Za-z]{10})(?:[^0-9A-Za-z]|$)/.exec(raw);
  return loose ? loose[1].toUpperCase() : "";
}

export type JoinResult = { ok: boolean; canvasId: string; error: string };

/** 好友消息里的邀请：优先走 room_id 的成员加入（好友邀请场景），否则用邀请码。 */
export async function joinCollabInvite(code: string, roomId = ""): Promise<JoinResult> {
  const id = text(roomId);
  if (id) {
    const result = await collabApi<{ canvas_id?: unknown; canvasId?: unknown }>("/rooms/" + encodeURIComponent(id) + "/join", {
      method: "POST",
      body: JSON.stringify({}),
    });
    if (result.ok) return { ok: true, canvasId: text(result.data.canvas_id ?? result.data.canvasId), error: "" };
    // room 已被结束 / 成员关系丢了：退回邀请码加入，让后端给出真实原因
    if (result.status !== 404 && result.status !== 409 && result.status !== 403) return { ok: false, canvasId: "", error: result.error };
  }
  const normalized = normalizeInviteCode(code);
  if (!normalized) return { ok: false, canvasId: "", error: "邀请码格式不对，请粘贴完整的邀请码" };
  const result = await collabApi<{ canvas_id?: unknown; canvasId?: unknown }>("/join", {
    method: "POST",
    body: JSON.stringify({ code: normalized }),
  });
  if (!result.ok) return { ok: false, canvasId: "", error: result.error };
  return { ok: true, canvasId: text(result.data.canvas_id ?? result.data.canvasId), error: "" };
}

function roomInfoOf(room: unknown, roleHint?: unknown): RoomInfo {
  const raw = asRecord(room);
  return {
    id: text(raw.id ?? raw.room_id ?? raw.roomId),
    name: text(raw.name ?? raw.title ?? raw.room_name ?? raw.canvas_title),
    role: collabRoleOf(raw.role ?? raw.my_role ?? roleHint, "editor"),
  };
}

function announceRoom(room: RoomInfo): { handled: boolean } {
  const detail = { roomId: room.id, roomName: room.name, role: room.role, handled: false };
  if (!room.id) return detail;
  try {
    window.dispatchEvent(new CustomEvent("novai:collab-room", { detail }));
  } catch { /* 没有 transport 监听时只影响连接时机 */ }
  return detail;
}

function Avatar({ member, size = 26 }: { member: { name: string; avatarUrl?: string; color?: string; online?: boolean }; size?: number }) {
  const initial = Array.from(member.name || "协")[0] || "协";
  return (
    <span className="nshare-av" style={{ width: size, height: size, background: member.color || undefined }} aria-hidden="true">
      {initial}
      {member.avatarUrl ? <img src={member.avatarUrl} alt="" onError={(event) => { event.currentTarget.style.display = "none"; }} /> : null}
    </span>
  );
}

export function CollabInvitePanel({ ctl, close, back }: { ctl: Ctl; close: () => void; back: () => void }) {
  const canvasId = useS((s) => s.canvasId);
  const canvasName = useS((s) => s.name);
  const collabRaw = useS((s) => s.collab);
  const live = useMemo(() => collabViewOf(collabRaw), [collabRaw]);
  const [logged, setLogged] = useState<boolean | null>(null);
  const [meUserId, setMeUserId] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [room, setRoom] = useState<RoomInfo | null>(null);
  const [members, setMembers] = useState<CollabMember[]>([]);
  const [friends, setFriends] = useState<Friend[]>([]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [roles, setRoles] = useState<Record<string, CollabRole>>({});
  const [linkRole, setLinkRole] = useState<CollabRole>("editor");
  const [linkDays, setLinkDays] = useState(7);
  const [link, setLink] = useState<LinkInfo | null>(null);
  const [copied, setCopied] = useState(false);
  const [ending, setEnding] = useState(false);
  const [ended, setEnded] = useState(false);
  const [left, setLeft] = useState(false);
  const attachRef = useRef<{ handled: boolean } | null>(null);
  const [pendingAttach, setPendingAttach] = useState(false);

  const roomId = room?.id || live.roomId;
  const role = room?.role || live.role;
  const roomName = room?.name || live.roomName || canvasName;
  const isOwner = role === "owner";
  // 邀请 / 移除 / 结束只有房主能做（后端 invite-friends 也是 403 not_owner）
  const canInvite = isOwner;
  const selfMember = members.find((m) => m.self) || null;
  // members 不一定带 self：用 /api/cloud/me 的 user id 兜底，房主则认 owner 那行
  const selfUserId = selfMember?.userId || meUserId || (isOwner ? (members.find((m) => m.role === "owner")?.userId || "") : "");
  const isMine = (member: CollabMember) => member.self || (!!selfUserId && member.userId === selfUserId);

  const loadFriends = async () => {
    try {
      const response = await fetch("/api/cloud/friends", { headers: { Accept: "application/json" }, cache: "no-store" });
      const data: unknown = response.ok ? await response.json() : null;
      const list = Array.isArray(asRecord(data).friends) ? (asRecord(data).friends as unknown[]) : [];
      setFriends(list.map((item) => {
        const raw = asRecord(item);
        return {
          id: text(raw.id ?? raw.user_id),
          nickname: text(raw.nickname ?? raw.name) || "Shotpad 用户",
          avatar: text(raw.avatar ?? raw.avatar_url),
          online: raw.online === true,
        };
      }).filter((item) => item.id));
    } catch { /* 好友列表读不到时保留空列表，不影响成员和链接 */ }
  };

  const loadRoom = async (id: string, roleHint: CollabRole, quiet = false): Promise<boolean> => {
    const result = await collabApi<{ room?: unknown; members?: unknown; role?: unknown }>("/rooms/" + encodeURIComponent(id));
    if (!result.ok) {
      // 房间没了 = 房主结束或自己已被移出：画布已经在本机，如实说明
      if (result.status === 404 || result.status === 410) setEnded(true);
      if (!quiet) setError(result.status === 404 || result.status === 410 ? "协作已结束，这份画布已保存在本机" : result.error);
      return false;
    }
    const room = asRecord(result.data.room);
    if (text(room.status) === "closed") {
      setEnded(true);
      if (!quiet) setError("协作已结束，这份画布已保存在本机");
      return false;
    }
    const roomMembers = room.members;
    const list = Array.isArray(result.data.members) ? (result.data.members as unknown[]) : Array.isArray(roomMembers) ? (roomMembers as unknown[]) : [];
    const normalized = list.map(normalizeMember);
    const self = normalized.find((item) => item.self);
    const info = roomInfoOf(result.data.room, result.data.role ?? self?.role ?? roleHint);
    setRoom(info.id ? info : { id, name: "", role: roleHint });
    setMembers(normalized);
    return true;
  };

  /** 建房事件没人接（transport 还没监听）时，画面不会自动开始同步；需要一个明确的重新连接动作 */
  const needsReconnect = (id: string): boolean => {
    const announced = attachRef.current;
    if (announced?.handled) return false;
    const current = collabViewOf(ctl.store.state.collab);
    return !(current.roomId === id && current.status && current.status !== "idle");
  };

  const boot = async () => {
    setLoading(true);
    setError("");
    let me: Record<string, unknown> = {};
    try {
      me = asRecord(await fetch("/api/cloud/me", { headers: { Accept: "application/json" }, cache: "no-store" }).then((r) => (r.ok ? r.json() : null)));
    } catch { me = {}; }
    const isLogged = me.logged_in === true;
    setLogged(isLogged);
    setMeUserId(text(asRecord(me.user).id ?? me.user_id ?? me.id));
    if (!isLogged) { setLoading(false); return; }

    let id = live.roomId;
    let roleHint = live.role;
    let name = live.roomName;
    if (!id) {
      // 房间可能先写进了画布记录（transport 还没挂上）：先读记录，避免重复建房。
      // 读不到记录时绝不自动建房，否则一次网络抖动就可能把已有房间当成没有房间。
      let record: Record<string, unknown> | null = null;
      try {
        const response = await fetch("/api/canvases/" + encodeURIComponent(canvasId), { headers: { Accept: "application/json" }, cache: "no-store" });
        if (response.ok) record = asRecord(await response.json());
      } catch { record = null; }
      if (!record) {
        setError("读取这张画布的协作状态失败，请稍后重试");
        setLoading(false);
        return;
      }
      const collab = asRecord(asRecord(record.canvas).collab);
      if (text(collab.status) === "closed") {
        setEnded(true);
        setLoading(false);
        return;
      }
      id = text(collab.room_id ?? collab.roomId);
      roleHint = collabRoleOf(collab.role, roleHint);
      name = text(collab.name ?? collab.room_name ?? collab.canvas_title) || name;
    }

    if (id) {
      const ok = await loadRoom(id, roleHint);
      await loadFriends();
      if (ok && name) setRoom((cur) => (cur ? { ...cur, name: cur.name || name } : cur));
      setLoading(false);
      return;
    }

    setBusy("create");
    const created = await collabApi<{ room?: unknown; role?: unknown }>("/rooms", {
      method: "POST",
      body: JSON.stringify({ canvas_id: canvasId }),
    });
    setBusy("");
    if (!created.ok) {
      setError(created.error);
      setLoading(false);
      return;
    }
    const info = roomInfoOf(created.data.room, created.data.role);
    if (info.id) {
      setRoom(info);
      const announced = announceRoom(info);
      attachRef.current = announced;
      await loadRoom(info.id, info.role, true);
      window.setTimeout(() => {
        if (announced.handled) return;
        const current = collabViewOf(ctl.store.state.collab);
        if (current.roomId === info.id && current.status && current.status !== "idle") announced.handled = true;
        else setPendingAttach(true);
      }, 1500);
    } else {
      setError("协作房间创建成功，但服务没有返回房间号，请重试");
    }
    await loadFriends();
    setLoading(false);
  };

  useEffect(() => {
    void boot();
    // 只在打开面板时跑一次：之后房间号从本地 state / store 里读
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!roomId || ended || left) return;
    const timer = window.setInterval(() => { void loadRoom(roomId, role, true); }, 8000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomId, ended, left]);

  const togglePick = (id: string) => {
    setPicked((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else {
        next.add(id);
        setRoles((prev) => (prev[id] ? prev : { ...prev, [id]: "editor" }));
      }
      return next;
    });
  };

  const cycleRole = (id: string) => {
    setRoles((cur) => {
      const current = cur[id] || "editor";
      const next = ROLE_ORDER[(ROLE_ORDER.indexOf(current) + 1) % ROLE_ORDER.length];
      return { ...cur, [id]: next };
    });
  };

  const inviteFriends = async () => {
    if (!roomId || !picked.size || busy) return;
    if (picked.size > 50) { setError("一次最多邀请 50 位好友，请分批发送"); return; }
    setBusy("invite");
    setError("");
    const groups = new Map<CollabRole, string[]>();
    for (const id of picked) {
      const want = roles[id] || "editor";
      groups.set(want, [...(groups.get(want) || []), id]);
    }
    let invited = 0;
    let skipped = 0;
    for (const [want, ids] of groups) {
      const result = await collabApi<{ invited?: unknown; skipped?: unknown }>("/rooms/" + encodeURIComponent(roomId) + "/invite-friends", {
        method: "POST",
        body: JSON.stringify({ user_ids: ids.map((id) => (/^\d+$/.test(id) ? Number(id) : id)), role: want }),
      });
      if (!result.ok) {
        setError(result.error);
        setBusy("");
        return;
      }
      const invitedList = Array.isArray(result.data.invited) ? result.data.invited : null;
      invited += invitedList ? invitedList.length : ids.length;
      skipped += Array.isArray(result.data.skipped) ? result.data.skipped.length : Math.max(0, Number(result.data.skipped) || 0);
    }
    setPicked(new Set());
    setBusy("");
    ctl.store.toast(skipped ? "已邀请 " + invited + " 位好友，" + skipped + " 位已经在协作里" : "已邀请 " + invited + " 位好友");
    if (needsReconnect(roomId)) {
      ctl.store.toast("协作已开启，正在重新连接画布…");
      window.setTimeout(() => location.reload(), 900);
    }
  };

  const copyText = async (value: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      return false;
    }
  };

  const createLink = async () => {
    if (!roomId || busy) return;
    setBusy("link");
    setError("");
    const result = await collabApi<{ code?: unknown; url?: unknown; expires_at?: unknown }>("/rooms/" + encodeURIComponent(roomId) + "/invite-link", {
      method: "POST",
      body: JSON.stringify({ role: linkRole, expires_in_days: linkDays }),
    });
    setBusy("");
    if (!result.ok) { setError(result.error); return; }
    const code = text(result.data.code);
    const serverUrl = text(result.data.url);
    const url = code ? ("novai://collab/" + code) : serverUrl;
    const expiresAt = Number(result.data.expires_at) || 0;
    if (!code && !url) { setError("生成邀请链接失败：服务没有返回邀请码，请重试"); return; }
    setLink({ code, url, expiresAt });
    const copiedOk = await copyText(url);
    setCopied(copiedOk);
    ctl.store.toast(copiedOk ? "邀请链接已复制" : "邀请链接已生成，选中后手动复制");
  };

  const copyLink = async () => {
    if (!link) return;
    const ok = await copyText(link.url);
    setCopied(ok);
    ctl.store.toast(ok ? "邀请链接已复制" : "复制失败，请手动选中复制");
  };

  const removeMember = async (member: CollabMember) => {
    if (!roomId || !member.userId || busy) return;
    setBusy("remove");
    setError("");
    const result = await collabApi("/rooms/" + encodeURIComponent(roomId) + "/members/" + encodeURIComponent(member.userId), { method: "DELETE" });
    setBusy("");
    if (!result.ok) {
      setError(collabErrorText(result.status, { code: result.code }, "移除失败，请稍后再试"));
      return;
    }
    setMembers((cur) => cur.filter((item) => item.userId !== member.userId));
    ctl.store.toast("已移除 " + member.name);
  };

  /** 结束 / 退出前把还缺的素材再拉一次：close / DELETE 之后就不是成员，想补也补不了了 */
  const rescueMissingBeforeEnd = async (): Promise<number> => {
    if (!roomId) return 0;
    const current = ctl.store.state.collab;
    const ids = (Array.isArray(current.missingAssets) ? current.missingAssets : []).map((item) => String(item && item.mediaId || "")).filter(Boolean);
    try {
      const outcome = await rescueRoomMedia({ store: ctl.store, collab: ctl.collab }, roomId, { ids });
      return outcome.missing.length;
    } catch {
      return new Set([...ids, ...residualCollabMediaIds(ctl.store.state.doc)]).size;
    }
  };

  const endCollab = async () => {
    if (!roomId || busy) return;
    setBusy("end");
    setError("");
    const stillMissing = await rescueMissingBeforeEnd();
    const result = await collabApi("/rooms/" + encodeURIComponent(roomId) + "/close", { method: "POST", body: JSON.stringify({}) });
    setBusy("");
    if (!result.ok) { setError(result.error); return; }
    setEnded(true);
    setEnding(false);
    ctl.store.toast("已结束协作，画布已保存在本机");
    if (stillMissing > 0) ctl.store.toast(missingMediaNotice(stillMissing), 4200);
    try { window.dispatchEvent(new CustomEvent("novai:collab-closed", { detail: { roomId } })); } catch { /* ignore */ }
  };

  const leaveCollab = async () => {
    if (!roomId || busy) return;
    const selfId = selfUserId;
    if (!selfId) { setError("还在同步成员，稍后再试"); return; }
    setBusy("leave");
    setError("");
    const stillMissing = await rescueMissingBeforeEnd();
    const result = await collabApi("/rooms/" + encodeURIComponent(roomId) + "/members/" + encodeURIComponent(selfId), { method: "DELETE" });
    setBusy("");
    if (!result.ok) { setError(result.error); return; }
    setLeft(true);
    ctl.store.toast("已退出协作，这份画布留在本机");
    if (stillMissing > 0) ctl.store.toast(missingMediaNotice(stillMissing), 4200);
    try { window.dispatchEvent(new CustomEvent("novai:collab-left", { detail: { roomId } })); } catch { /* ignore */ }
  };

  const head = (
    <div className="mh" style={{ display: "flex", alignItems: "center", gap: 6 }}>
      <button className="ib" style={{ width: 22, height: 22 }} aria-label="返回" onClick={back}><Icon name="back" size="s" /></button>
      邀请协作
    </div>
  );

  if (logged === false) {
    return <div className="nshare nshare-collab" data-collab-panel data-collab-state="login">
      {head}
      <div className="nshare-hint">邀请好友一起编辑这张画布，要先登录 Shotpad 账号。</div>
      <div className="nshare-foot">
        <button className="nshare-btn pri" data-collab-login onClick={() => openShellLogin()}>登录 Shotpad 账号</button>
      </div>
    </div>;
  }

  const missingNotice = live.missingAssets.length ? missingMediaNotice(live.missingAssets.length) : "";

  if (left) {
    return <div className="nshare nshare-collab" data-collab-panel data-collab-state="left">
      {head}
      <div className="nshare-hint">已退出协作，这份画布留在本机，可以照常编辑。</div>
      {missingNotice ? <div className="nshare-hint" data-collab-missing>{missingNotice}</div> : null}
      <div className="nshare-foot"><button className="nshare-btn" onClick={close}>关闭</button></div>
    </div>;
  }

  if (ended || live.status === "closed" || live.closedReason) {
    return <div className="nshare nshare-collab" data-collab-panel data-collab-state="closed">
      {head}
      <div className="nshare-hint">{live.closedReason ? live.closedReason + "，这份画布已保存在本机。" : "协作已结束，这份画布已保存在本机。"}</div>
      {missingNotice ? <div className="nshare-hint" data-collab-missing>{missingNotice}</div> : null}
      <div className="nshare-foot"><button className="nshare-btn" onClick={close}>关闭</button></div>
    </div>;
  }

  if (loading) {
    return <div className="nshare nshare-collab" data-collab-panel data-collab-state="loading">
      {head}
      <div className="nshare-hint">{busy === "create" ? "正在创建协作房间…" : "正在准备协作房间…"}</div>
    </div>;
  }

  if (!roomId) {
    return <div className="nshare nshare-collab" data-collab-panel data-collab-state="error">
      {head}
      <div className="nshare-err" role="alert">{error || "协作房间还没准备好"}</div>
      <div className="nshare-foot">
        <button className="nshare-btn" onClick={close}>关闭</button>
        <button className="nshare-btn pri" data-collab-retry onClick={() => void boot()}>{busy === "create" ? "创建中…" : "重试"}</button>
      </div>
    </div>;
  }

  return <div className="nshare nshare-collab" data-collab-panel data-collab-state={isOwner ? "ready" : role === "viewer" ? "readonly" : "member"} data-collab-room-id={roomId}>
    {head}
    <div className="nshare-hint" data-collab-room>
      {roomName || "这张画布"} · {members.length ? members.length + " 位成员" : "正在同步成员"} · {isOwner ? "你是房主" : collabRoleLabel(role)}
    </div>
    {pendingAttach ? <div className="nshare-hint" data-collab-pending>房间已建好，画面同步还没连上。<button type="button" className="nshare-inline" data-collab-reconnect onClick={() => location.reload()}>立即连接</button></div> : null}
    {error ? <div className="nshare-err" role="alert">{error}</div> : null}

    {!canInvite ? <div className="nshare-hint" data-collab-readonly>{role === "viewer" ? "你是只读成员，可以查看画布，不能邀请或移除成员。" : "只有房主可以邀请或移除成员，你可以继续编辑这张画布。"}</div> : <>
      <div className="nshare-sec">
        <div className="nshare-sechead">邀请好友</div>
        {friends.length ? <div className="nshare-friends">
          {friends.map((friend) => {
            const on = picked.has(friend.id);
            const want = roles[friend.id] || "editor";
            return <div className={"nshare-friend" + (on ? " on" : "")} key={friend.id} data-collab-friend={friend.id}>
              <button type="button" className="nshare-friend-main" aria-pressed={on} onClick={() => togglePick(friend.id)} data-collab-friend-pick>
                <Avatar member={{ name: friend.nickname, avatarUrl: friend.avatar }} />
                <span className="nm">{friend.nickname}<i className={"nshare-dot" + (friend.online ? "" : " off")} /></span>
                <span className={"nshare-ck" + (on ? " on" : "")}>{on ? <Icon name="check" size="xs" /> : null}</span>
              </button>
              <button type="button" className="nshare-rolebtn" data-collab-friend-role={want} onClick={() => cycleRole(friend.id)}>{collabRoleLabel(want)}</button>
            </div>;
          })}
        </div> : <div className="nshare-hint">还没有好友，先在「好友与聊天」里加好友。</div>}
        <div className="nshare-foot nshare-invite-foot">
          <span className="nshare-count">{picked.size ? "已选 " + picked.size + " 位" : "勾选好友后发送邀请"}</span>
          <button className="nshare-btn pri" data-collab-invite disabled={!picked.size || !!busy} aria-disabled={!picked.size || !!busy || undefined} onClick={() => void inviteFriends()}>{busy === "invite" ? "发送中…" : "发送邀请"}</button>
        </div>
      </div>

      <div className="nshare-sec">
        <div className="nshare-sechead">邀请链接</div>
        <div className="nshare-row"><span>权限</span><div className="seg">
          <button className={linkRole === "editor" ? "on" : ""} data-collab-link-role="editor" onClick={() => setLinkRole("editor")}>可编辑</button>
          <button className={linkRole === "viewer" ? "on" : ""} data-collab-link-role="viewer" onClick={() => setLinkRole("viewer")}>只读</button>
        </div></div>
        <div className="nshare-row"><span>有效期</span><div className="seg">
          <button className={linkDays === 1 ? "on" : ""} data-collab-link-days="1" onClick={() => setLinkDays(1)}>1 天</button>
          <button className={linkDays === 7 ? "on" : ""} data-collab-link-days="7" onClick={() => setLinkDays(7)}>7 天</button>
        </div></div>
        {link ? <div className="nshare-linkline" data-collab-link>
          <span className="url">{link.url}</span>
          <button className="nshare-btn" data-collab-link-copy onClick={() => void copyLink()}>{copied ? "已复制" : "复制"}</button>
        </div> : <div className="nshare-foot">
          <button className="nshare-btn pri" data-collab-link-create disabled={!!busy} aria-disabled={!!busy || undefined} onClick={() => void createLink()}>{busy === "link" ? "生成中…" : "复制邀请链接"}</button>
        </div>}
        {link ? <div className="nshare-hint">{link.expiresAt ? "有效期至 " + new Date(link.expiresAt < 1e12 ? link.expiresAt * 1000 : link.expiresAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : linkDays + " 天后失效"} · {collabRoleLabel(linkRole)}</div> : null}
      </div>
    </>}

    <div className="nshare-sec">
      <div className="nshare-sechead">在线成员</div>
      <div className="nshare-members" data-collab-members-panel>
        {members.length ? members.map((member) => <div className="nshare-member" key={member.userId || member.name} data-collab-member={member.userId || undefined}>
          <Avatar member={member} />
          <span className="nm">{member.name}{isMine(member) ? <i className="nshare-tag">你</i> : null}{!member.online ? <i className="nshare-tag">离线</i> : null}</span>
          <span className="nshare-tag role">{collabRoleLabel(member.role)}</span>
          {isOwner && !isMine(member) ? <button className="nshare-rm" data-collab-member-remove onClick={() => void removeMember(member)} disabled={!!busy}>移除</button> : null}
        </div>) : <div className="nshare-hint">正在同步成员…</div>}
      </div>
    </div>

    {isOwner ? (ending ? <div className="nshare-foot">
      <button className="nshare-btn" onClick={() => setEnding(false)}>取消</button>
      <button className="nshare-btn danger" data-collab-end-ok disabled={!!busy} onClick={() => void endCollab()}>{busy === "end" ? "结束中…" : "确认结束"}</button>
    </div> : <div className="nshare-foot">
      <button className="nshare-btn danger" data-collab-end onClick={() => setEnding(true)}>结束协作</button>
    </div>) : <div className="nshare-foot">
      <button className="nshare-btn danger" data-collab-leave disabled={!!busy} onClick={() => void leaveCollab()}>{busy === "leave" ? "退出中…" : "退出协作"}</button>
    </div>}
  </div>;
}
