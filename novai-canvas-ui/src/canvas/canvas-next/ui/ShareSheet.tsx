/**
 * 画布分享（T49 + 社区 M2）：右上角分享按钮的子菜单。
 * - 分享链接：局域网链接 + 三档权限（仅查看 / 可克隆 / 可存模板）+ 有效期 + 撤销；
 * - 打开分享链接：粘贴链接后在当前画布只读预览，可克隆节点到当前画布；
 * - 发布到社区：局域网里的人能在社区看到并克隆这张画布；已发布时变成「已发布到社区 · vN」+ 管理子面板。
 * 面板走通用 openPop；发布弹窗由外壳（Vue）承担，这里只通过 postMessage 通知父窗口。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CanvasDoc } from "../../react-canvas/reactCanvasStore";
import { cloneWorkflowForImport } from "../personalTemplates";
import { uid } from "../model";
import { useCtl, useS, type Ctl } from "./ctx";
import { Icon } from "./Icon";
import { openPop } from "./overlay";
import { parseShareLink, permissionLabel, shareRequestError, type ShareLinkPayload, type SharePermission } from "./shareDoc";
import {
  MAX_PENDING_REVOKES, accountKeyOf, applyRevokeOutcome, createAttemptResolved,
  isDefiniteCreateFailure, pendingEntryOf, pendingHasRoom, pendingStatusLabel, readPendingCreateAttempt,
  readPendingRevokes, recordPendingRevoke, responseDetail, revokeFailureText, revokeOutcome,
  writePendingCreateAttempt, writePendingRevokes,
  type PendingCreateAttempt, type PendingShareRevoke,
} from "./sharePending";
import { mediaStatsText, type MediaStats } from "./shareMedia";
import { ShareView } from "./ShareView";
import { CollabInvitePanel } from "./CollabInvitePanel";
import { openShellLogin } from "../cloudState";
import "./share-panel.css";

const EXPIRES: Array<{ value: number; label: string }> = [
  { value: 7, label: "7 天" },
  { value: 1, label: "1 天" },
  { value: 30, label: "30 天" },
  { value: 0, label: "永久" },
];

type CommunityItem = {
  id: string;
  version: number;
  title: string;
  status: string;
  has_changes?: boolean;
  changed_nodes?: number;
  cover?: string;
  package_updated_at?: number;
  updated_at?: number;
  stats?: { likes?: number; clones?: number; views?: number };
};

function ago(value?: number): string {
  const stamp = Number(value) || 0;
  if (!stamp) return "";
  const diff = Math.max(0, Date.now() - stamp);
  const mins = Math.round(diff / 60000);
  if (mins < 1) return "刚刚";
  if (mins < 60) return mins + " 分钟前";
  const hours = Math.round(mins / 60);
  if (hours < 24) return hours + " 小时前";
  const days = Math.round(hours / 24);
  if (days < 30) return days + " 天前";
  return Math.round(days / 30) + " 个月前";
}

/** 本机存储：隐私模式 / 配额满时返回 null，撤销流程照常走，只是关窗后不能恢复。 */
function localStore(): Storage | null {
  try { return typeof window === "undefined" ? null : window.localStorage; } catch { return null; }
}

/** /api/cloud/share/create 的返回：只信 token + url 都在的分享对象，别把坏响应当链接。 */
function isShareLinkPayload(value: unknown): value is ShareLinkPayload {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.token === "string" && record.token.length >= 16
    && typeof record.url === "string" && record.url.length > 0;
}

type ShareRead = { known: true; share: ShareLinkPayload | null } | { known: false };

/** 服务端分享响应：明确 null = 当前没有分享；结构不对 = 读不出来，不能当成已撤销。 */
function readShareState(data: unknown): ShareRead {
  if (!data || typeof data !== "object" || !("share" in data)) return { known: false };
  if (data.share === null) return { known: true, share: null };
  return isShareLinkPayload(data.share) ? { known: true, share: data.share } : { known: false };
}

/** 画布 → 外壳：发布要弹窗、在社区查看要切页，画布自己是 iframe，做不了。 */
function tellHost(payload: Record<string, unknown>): boolean {
  try {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(payload, location.origin);
      return true;
    }
  } catch {
    /* 跨域父窗：当作没有外壳 */
  }
  return false;
}

function usePublished(canvasId: string) {
  const [item, setItem] = useState<CommunityItem | null>(null);
  const [loading, setLoading] = useState(true);
  const load = useCallback(() => {
    if (!canvasId) { setLoading(false); return; }
    setLoading(true);
    fetch("/api/community/mine?source_id=" + encodeURIComponent(canvasId), { headers: { Accept: "application/json" } })
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => setItem((data && data.item) || null))
      .catch(() => setItem(null))
      .finally(() => setLoading(false));
  }, [canvasId]);
  useEffect(() => { load(); }, [load]);
  // 外壳发布成功后会广播一次，重新读一下发布状态
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin && event.origin !== location.origin) return;
      const data = event.data;
      if (data && data.type === "novai:community-updated") load();
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [load]);
  return { item, loading, reload: load };
}

/** 分享菜单打开时查一次登录态：未登录时第一项显示「登录后邀请协作」。 */
function useCloudLogin(): boolean | null {
  const [logged, setLogged] = useState<boolean | null>(null);
  useEffect(() => {
    let alive = true;
    fetch("/api/cloud/me", { headers: { Accept: "application/json" }, cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => { if (alive) setLogged(!!data && data.logged_in === true); })
      .catch(() => { if (alive) setLogged(false); });
    return () => { alive = false; };
  }, []);
  return logged;
}

export function shareMenu(ctl: Ctl, anchor: Element, initialView: "menu" | "collab" = "menu") {
  openPop(anchor, (close) => <ShareMenuBody ctl={ctl} close={close} initialView={initialView} />, "down", "right");
}

function ShareMenuBody({ ctl, close, initialView = "menu" }: { ctl: Ctl; close: () => void; initialView?: "menu" | "collab" }) {
  const [view, setView] = useState<"menu" | "share" | "open" | "published" | "collab">(initialView);
  const canvasId = useS((s) => s.canvasId);
  const canvasName = useS((s) => s.name);
  const published = usePublished(canvasId);
  const logged = useCloudLogin();

  const openPublish = (itemId?: string) => {
    const sent = tellHost({
      type: "novai:community-publish",
      kind: "canvas",
      sourceId: canvasId,
      itemId: itemId || "",
      title: canvasName || "",
    });
    if (!sent) {
      ctl.store.toast("发布要在 Shotpad 主界面里操作");
      return;
    }
    close();
  };
  const openCommunity = () => {
    tellHost({ type: "novai:community-open", itemId: published.item ? published.item.id : "" });
    close();
  };

  if (view === "published") {
    return (
      <PublishedPanel
        ctl={ctl}
        item={published.item}
        loading={published.loading}
        reload={published.reload}
        back={() => setView("menu")}
        onEdit={() => openPublish(published.item ? published.item.id : "")}
        onOpenCommunity={openCommunity}
      />
    );
  }
  if (view === "open") return <OpenByLink ctl={ctl} close={close} back={() => setView("menu")} />;
  if (view === "share") return <ShareSettings ctl={ctl} close={close} back={() => setView("menu")} />;
  if (view === "collab") return <CollabInvitePanel ctl={ctl} close={close} back={() => setView("menu")} />;

  const item = published.item;
  const openCollab = () => {
    if (logged === false) {
      ctl.store.toast("请先登录 Shotpad 账号");
      openShellLogin();
      return;
    }
    setView("collab");
  };
  return <>
    <div className="mh">分享这张画布</div>
    <button className="mi" data-collab-entry data-share-entry="collab" data-collab-entry-state={logged === false ? "logged-out" : "ready"} onClick={openCollab}>
      <span className="ic"><Icon name="users" size="s" /></span>
      <span>{logged === false ? "登录后邀请协作" : "邀请协作"}<span className="d">和朋友一起编辑这张画布</span></span>
    </button>
    <button className="mi" data-share-entry="link" onClick={() => setView("share")}>
      <span className="ic"><Icon name="link" size="s" /></span>
      <span>分享链接<span className="d">生成链接，发给好友或用另一台设备打开</span></span>
    </button>
    <button className="mi" data-share-entry="open" onClick={() => setView("open")}>
      <span className="ic"><Icon name="folder" size="s" /></span>
      <span>打开分享链接<span className="d">粘贴别人给的链接，只读预览并可克隆到当前画布</span></span>
    </button>
    <div className="nshare-gap" />
    <button className="mi" data-share-entry="community" data-community-state={item ? "published" : "draft"}
      onClick={() => { if (item) setView("published"); else openPublish(); }}>
      <span className="ic"><Icon name="users" size="s" /></span>
      <span>
        {item ? <>已发布到社区 <span className="nshare-ver mono">V{item.version}</span></> : "发布到社区"}
        <span className="d">
          {published.loading ? "读取发布状态…"
            : item ? (item.has_changes ? "画布有新改动，可以更新到社区" : "「" + (item.title || canvasName) + "」正在社区里")
              : "局域网里的人能在社区看到，并克隆这张画布"}
        </span>
      </span>
      {item && item.has_changes
        ? <span className="nshare-upd" role="button" tabIndex={0} onClick={(event) => { event.stopPropagation(); setView("published"); }}>更新</span>
        : <Icon name="right" size="s" className="nshare-go" />}
    </button>
  </>;
}

function PublishedPanel({ ctl, item, loading, reload, back, onEdit, onOpenCommunity }: {
  ctl: Ctl;
  item: CommunityItem | null;
  loading: boolean;
  reload: () => void;
  back: () => void;
  onEdit: () => void;
  onOpenCommunity: () => void;
}) {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  if (!item) {
    return <div className="nshare" data-share-published>
      <div className="mh" style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <button className="ib" style={{ width: 22, height: 22 }} aria-label="返回" onClick={back}><Icon name="back" size="s" /></button>
        社区
      </div>
      <div className="nshare-hint">{loading ? "读取中…" : "这张画布还没有发布到社区"}</div>
    </div>;
  }
  const stats = item.stats || {};
  const unlisted = item.status === "unlisted";
  const call = async (path: string, body?: unknown) => {
    const response = await fetch(path, {
      method: "POST",
      headers: body ? { "Content-Type": "application/json", Accept: "application/json" } : { Accept: "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(String(data?.detail || "操作失败"));
    return data;
  };
  const update = async () => {
    if (busy) return;
    setBusy("update"); setError("");
    try {
      const response = await fetch("/api/community/mine/" + encodeURIComponent(item.id), {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ republish: true }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(String(data?.detail || "更新失败"));
      ctl.store.toast("已更新到社区 v" + ((data.item && data.item.version) || item.version + 1));
      reload();
    } catch (err) {
      setError((err as Error).message || "更新失败");
    } finally { setBusy(""); }
  };
  const toggleUnlist = async () => {
    if (busy) return;
    setBusy("unlist"); setError("");
    try {
      await call("/api/community/mine/" + encodeURIComponent(item.id) + (unlisted ? "/relist" : "/unlist"));
      ctl.store.toast(unlisted ? "已重新上架到社区" : "已从社区下架");
      reload();
    } catch (err) {
      setError((err as Error).message || "操作失败");
    } finally { setBusy(""); }
  };
  const cover = item.cover ? "/api/community/cover/" + encodeURIComponent(item.id) + "?v=" + (item.package_updated_at || 0) : "";
  return <div className="nshare nshare-pub" data-share-published>
    <div className="mh" style={{ display: "flex", alignItems: "center", gap: 6 }}>
      <button className="ib" style={{ width: 22, height: 22 }} aria-label="返回" onClick={back}><Icon name="back" size="s" /></button>
      已发布到社区
    </div>
    <div className="nshare-pubcard">
      {cover ? <img src={cover} alt="" /> : <span className="ph"><Icon name="grid" size="s" /></span>}
      <div>
        <b>{item.title}</b>
        <small>画布 · <span className="mono">v{item.version}</span> · {ago(item.package_updated_at || item.updated_at)}{unlisted ? " · 已下架" : ""}</small>
      </div>
    </div>
    <div className="nshare-pubstats">
      <span><Icon name="heart" size="xs" /><span className="mono">{stats.likes || 0}</span></span>
      <span><Icon name="copy" size="xs" /><span className="mono">{stats.clones || 0}</span> 次克隆</span>
      <span><Icon name="eye" size="xs" /><span className="mono">{stats.views || 0}</span></span>
    </div>
    {item.has_changes && !unlisted ? <div className="nshare-pubwarn">
      发布后画布又改了 {Math.max(1, Number(item.changed_nodes) || 1)} 个节点。更新后社区里显示 <span className="mono">v{item.version + 1}</span>，已经克隆走的副本不受影响。
    </div> : null}
    <button className="mi" data-share-pub-edit onClick={onEdit}>
      <span className="ic"><Icon name="edit" size="s" /></span>
      <span>编辑标题、封面和简介</span>
    </button>
    <button className="mi" data-share-pub-open onClick={onOpenCommunity}>
      <span className="ic"><Icon name="users" size="s" /></span>
      <span>在社区查看</span>
    </button>
    <button className="mi" data-share-pub-unlist onClick={() => void toggleUnlist()} disabled={!!busy}>
      <span className="ic"><Icon name={unlisted ? "up" : "eyeoff"} size="s" /></span>
      <span>{unlisted ? "重新上架到社区" : "从社区下架"}</span>
    </button>
    {error ? <div className="nshare-err" role="alert">{error}</div> : null}
    {!unlisted ? <div className="nshare-foot">
      <button className="nshare-btn pri" data-share-pub-update disabled={!!busy || !item.has_changes} onClick={() => void update()}>
        <Icon name="upload" size="xs" />{busy === "update" ? "更新中…" : "更新到社区"}
      </button>
    </div> : <div className="nshare-foot">
      <button className="nshare-btn" disabled={!!busy} onClick={() => void toggleUnlist()}>{busy === "unlist" ? "处理中…" : "重新上架"}</button>
    </div>}
  </div>;
}

function ShareSettings({ ctl, close, back }: { ctl: Ctl; close: () => void; back: () => void }) {
  const canvasId = useS((s) => s.canvasId);
  const canvasName = useS((s) => s.name);
  const [share, setShare] = useState<ShareLinkPayload | null>(null);
  const [cloud, setCloud] = useState(false);
  const [permission, setPermission] = useState<SharePermission>("view");
  const [days, setDays] = useState(7);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [error, setError] = useState("");
  // 旧链接按「账号 + 画布」落本机：by-canvas 只返回当前一条，关窗重开后靠它恢复待撤销记录
  const [accountKey, setAccountKey] = useState("");
  const [pending, setPending] = useState<PendingShareRevoke[]>([]);
  // 创建结果未知 / 当前分享读取失败：先重新核对服务器，再允许任何后续操作
  const [reconcileNeeded, setReconcileNeeded] = useState(false);
  // 本次创建的操作记录：by-canvas 仍停在旧令牌时只保留，不能据此判定「没创建」
  const [createAttempt, setCreateAttempt] = useState<PendingCreateAttempt | null>(null);
  // 双击/重复提交的硬锁：state 更新要等一次渲染，事件连发时靠 ref 兜住
  const busyRef = useRef(false);
  const createRef = useRef<HTMLButtonElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const retryRef = useRef<HTMLButtonElement | null>(null);
  const updateRef = useRef<HTMLButtonElement | null>(null);
  const reconcileRef = useRef<HTMLButtonElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const focusCreateRef = useRef(false);
  const focusPendingRef = useRef(false);
  const focusReconcileRef = useRef(false);
  const focusUrlRef = useRef(false);
  // 进入「确认撤销」时焦点落在取消上：确认是删除操作，默认焦点别停在它上面
  useEffect(() => { if (revoking) cancelRef.current?.focus(); }, [revoking]);
  // 结果未知 / 读取失败时，焦点直接给「重新核对」，避免用户继续点别的操作
  useEffect(() => { if (reconcileNeeded) reconcileRef.current?.focus(); }, [reconcileNeeded]);
  // 撤销成功后确认按钮消失：有旧链接待撤销就落到重试，否则落到「生成分享链接」
  useEffect(() => {
    if (share || loading || revoking || reconcileNeeded || !focusCreateRef.current) return;
    focusCreateRef.current = false;
    (pending.length ? retryRef.current : createRef.current)?.focus();
  }, [share, loading, revoking, reconcileNeeded, pending.length]);
  // 核对成功后按钮消失，焦点落到下一步该处理的按钮
  useEffect(() => {
    if (reconcileNeeded || !focusReconcileRef.current) return;
    focusReconcileRef.current = false;
    (pending.length ? retryRef.current : share ? updateRef.current : createRef.current)?.focus();
  }, [reconcileNeeded, pending.length, share]);
  // 重试全部成功：待撤销块消失，焦点回到当前动作按钮，不掉到 body
  useEffect(() => {
    if (pending.length || !focusPendingRef.current) return;
    focusPendingRef.current = false;
    (share ? updateRef.current : createRef.current)?.focus();
  }, [pending, share]);
  // 首次生成成功后把焦点交给链接输入框（自动全选），键盘用户可以直接复制
  useEffect(() => {
    if (!share || !focusUrlRef.current) return;
    focusUrlRef.current = false;
    urlInputRef.current?.focus();
  }, [share]);

  const persistPending = (items: PendingShareRevoke[]) => {
    setPending(items);
    writePendingRevokes(localStore(), accountKey, canvasId, items);
  };

  useEffect(() => {
    let alive = true;
    const load = async () => {
      let isCloud = false;
      let key = "";
      try {
        const me: unknown = await fetch("/api/cloud/me", { headers: { Accept: "application/json" } }).then((r) => r.ok ? r.json() : null);
        isCloud = !!me && typeof me === "object" && "logged_in" in me && me.logged_in === true;
        key = accountKeyOf(me);
      } catch { isCloud = false; }
      if (!alive) return;
      setCloud(isCloud);
      setAccountKey(key);
      if (isCloud) setPermission("link");
      // 先读本机待撤销记录：即使下面 by-canvas 失败，关窗留下的旧链接也要能显示出来
      const stored = isCloud ? readPendingRevokes(localStore(), key, canvasId) : [];
      const attempt = isCloud ? readPendingCreateAttempt(localStore(), key, canvasId) : null;
      const endpoint = isCloud
        ? "/api/cloud/share/by-canvas/" + encodeURIComponent(canvasId)
        : "/api/canvas-share/by-canvas/" + encodeURIComponent(canvasId);
      try {
        const response = await fetch(endpoint, { headers: { Accept: "application/json" } });
        const data: unknown = response.ok ? await response.json() : null;
        if (!alive) return;
        const state = readShareState(response.ok ? data : null);
        if (!state.known) {
          // 读不出服务器当前分享：保留本机待撤销记录，先核对再操作
          setPending(stored);
          setCreateAttempt(attempt);
          setReconcileNeeded(true);
          setError("读取分享设置失败，旧链接记录已保留；先重新核对服务器当前分享");
          return;
        }
        const current = state.share;
        setShare(current);
        if (current) {
          setPermission(current.permission);
          if (current.expires_at) {
            const left = Math.max(1, Math.round((current.expires_at - Date.now()) / 86400000));
            setDays([1, 7, 30].includes(left) ? left : 7);
          } else setDays(isCloud ? 30 : 0);
        }
        if (attempt) {
          if (!createAttemptResolved(attempt, current?.token || "")) {
            // by-canvas 仍是创建前那条（或读不到）：不能据此判定「没创建」，继续保留待核对
            setCreateAttempt(attempt);
            setPending(stored);
            setReconcileNeeded(true);
            setError("本机仍停留在创建前的分享状态，无法确认这次创建是否已经生成新链接；待核对记录已保留，先重新核对服务器当前分享。");
            return;
          }
          writePendingCreateAttempt(localStore(), key, canvasId, null);
          setCreateAttempt(null);
        }
        setReconcileNeeded(false);
        // by-canvas 只返回当前一条：和它同令牌的待撤销记录已经不算旧链接
        const kept = stored.filter((item) => item.token !== (current?.token || ""));
        writePendingRevokes(localStore(), key, canvasId, kept);
        setPending(kept);
      } catch {
        if (alive) {
          setPending(stored);
          setCreateAttempt(attempt);
          setReconcileNeeded(true);
          setError("读取分享设置失败，旧链接记录已保留；先重新核对服务器当前分享");
        }
      } finally {
        if (alive) setLoading(false);
      }
    };
    void load();
    return () => { alive = false; };
  }, [canvasId]);

  // 只有明确 2xx 才算撤销成功：网关的 404 同时可能表示「不存在 / 不是本人」，不能当已撤销
  const revokeCloudToken = async (token: string): Promise<{ ok: boolean; status: number; detail: string }> => {
    try {
      const response = await fetch("/api/cloud/share/" + encodeURIComponent(token), { method: "DELETE" });
      if (response.ok) return { ok: true, status: response.status, detail: "" };
      const data: unknown = await response.json().catch(() => null);
      return { ok: false, status: response.status, detail: responseDetail(data) };
    } catch {
      return { ok: false, status: 0, detail: "" };
    }
  };

  const revokeLanShare = async (): Promise<{ ok: boolean; status: number; detail: string }> => {
    try {
      const response = await fetch("/api/canvas-share/by-canvas/" + encodeURIComponent(canvasId), { method: "DELETE" });
      const data: unknown = response.ok ? null : await response.json().catch(() => null);
      return { ok: response.ok, status: response.status, detail: responseDetail(data) };
    } catch {
      return { ok: false, status: 0, detail: "" };
    }
  };

  // 一条条重试：只有明确成功才从待撤销里移除，404/403/断网都保留并更新原因
  const revokeMany = async (items: PendingShareRevoke[]): Promise<PendingShareRevoke[]> => {
    let next = items;
    for (const item of items) {
      const result = await revokeCloudToken(item.token);
      next = applyRevokeOutcome(next, item.token, revokeOutcome(result.ok, result.status, result.detail));
    }
    return next;
  };

  const pendingSummary = (items: PendingShareRevoke[]): string => {
    const first = items[0];
    if (!first) return "";
    const subject = items.length > 1 ? "还有 " + items.length + " 条旧链接" : "旧链接";
    return subject + "没能确认撤销：" + revokeFailureText(first.last_status, first.last_detail);
  };

  // 重新读服务器当前生效的分享：结果未知 / 读取失败都靠它收口，再决定哪条旧链接可重试
  const reconcile = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true); setError("");
    try {
      const endpoint = cloud
        ? "/api/cloud/share/by-canvas/" + encodeURIComponent(canvasId)
        : "/api/canvas-share/by-canvas/" + encodeURIComponent(canvasId);
      const response = await fetch(endpoint, { headers: { Accept: "application/json" } });
      if (!response.ok) {
        const data: unknown = await response.json().catch(() => null);
        setError("核对失败：" + shareRequestError(response.status, responseDetail(data)) + "，旧链接记录仍保留，稍后重试");
        return;
      }
      const data: unknown = await response.json().catch(() => null);
      const state = readShareState(data);
      if (!state.known) {
        setError("核对失败：服务没有返回可识别的分享状态，旧链接记录仍保留，稍后重试");
        return;
      }
      const current = state.share;
      setShare(current);
      if (current) {
        setPermission(current.permission);
        if (current.expires_at) {
          const left = Math.max(1, Math.round((current.expires_at - Date.now()) / 86400000));
          setDays([1, 7, 30].includes(left) ? left : 7);
        } else setDays(cloud ? 30 : 0);
      }
      if (createAttempt && !createAttemptResolved(createAttempt, current?.token || "")) {
        // by-canvas 仍停留在创建前令牌：不能把它当成「没创建」的证据，继续保留待核对
        setReconcileNeeded(true);
        setError("本机仍停留在创建前的分享状态，无法确认这次是否生成了新链接；待核对记录继续保留，稍后再试。");
        ctl.store.toast("仍无法确认，已保留待核对记录", 4200);
        return;
      }
      if (createAttempt) {
        writePendingCreateAttempt(localStore(), accountKey, canvasId, null);
        setCreateAttempt(null);
      }
      // 服务器当前就是这条令牌 → 它不是旧链接；否则继续保留待撤销
      const kept = pending.filter((item) => item.token !== (current?.token || ""));
      persistPending(kept);
      setReconcileNeeded(false);
      setRevoking(false);
      focusReconcileRef.current = true;
      ctl.store.toast(current ? "已核对：当前分享链接已同步" : "已核对：当前没有生效的分享");
    } catch {
      setError("核对失败：连不上 Shotpad 服务，旧链接记录仍保留，稍后重试");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const createOrUpdate = async () => {
    if (busyRef.current) return;
    if (reconcileNeeded) {
      setError("先重新核对服务器当前分享，再继续操作");
      reconcileRef.current?.focus();
      return;
    }
    const previous = share;
    const pendingBefore = pending;
    // 上限：新链接需要先给旧令牌留记录，满了就先处理已有记录，绝不静默丢最旧的一条
    if (cloud && previous?.token && !pendingHasRoom(pendingBefore, previous.token)) {
      setError("待撤销链接已有 " + MAX_PENDING_REVOKES + " 条，先处理完再重新生成（否则旧链接会失去记录）");
      ctl.store.toast("待撤销链接已满，先处理已有记录", 4200);
      retryRef.current?.focus();
      return;
    }
    // 先落盘「这次创建」的核对标记：关窗/崩溃后还能知道有一次结果未知的创建
    const attempt: PendingCreateAttempt | null = cloud
      ? { before_token: previous?.token || "", started_at: Date.now() }
      : null;
    if (attempt) {
      const saved = writePendingCreateAttempt(localStore(), accountKey, canvasId, attempt);
      const restored = readPendingCreateAttempt(localStore(), accountKey, canvasId);
      if (!saved || !restored || restored.before_token !== attempt.before_token || restored.started_at !== attempt.started_at) {
        writePendingCreateAttempt(localStore(), accountKey, canvasId, null);
        setError("无法在本机保存创建核对标记，已停止生成" + (previous ? "；原链接仍然可用（检查隐私模式或存储权限）" : "（检查隐私模式或存储权限）"));
        return;
      }
    }
    // 先落盘再创建：创建成功但请求途中关窗/崩溃，重开后仍能看到旧链接待撤销
    const pendingForCrash = cloud && previous?.token
      ? recordPendingRevoke(pendingBefore, pendingEntryOf(previous))
      : pendingBefore;
    if (pendingForCrash !== pendingBefore) writePendingRevokes(localStore(), accountKey, canvasId, pendingForCrash);
    if (cloud && previous?.token) {
      // 没有持久化的待撤销记录就不发创建：重开后丢了旧链接，比不生成更糟
      const persisted = readPendingRevokes(localStore(), accountKey, canvasId).some((item) => item.token === previous.token);
      if (!persisted) {
        if (attempt) writePendingCreateAttempt(localStore(), accountKey, canvasId, null);
        setError("无法在本机保存待撤销记录，已停止重新生成；原链接仍然可用（检查隐私模式或存储权限）");
        return;
      }
    }
    // 预检全部通过后才上锁：上面的早退不能让确认撤销/后续生成一直卡住
    busyRef.current = true;
    setCreateAttempt(attempt);
    setBusy(true); setError("");
    try {
      const response = await fetch(cloud ? "/api/cloud/share/create" : "/api/canvas-share", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(cloud
          ? { canvas_id: canvasId, permission, expires_in_days: days }
          : { canvas_id: canvasId, permission, expires_in_days: days, owner_name: ctl.host.user?.name || "本机用户" }),
      });
      let data: unknown = null;
      try { data = await response.json(); } catch { data = null; }
      if (!response.ok) {
        if (isDefiniteCreateFailure(response.status)) {
          // 服务端明确证明「没创建」：撤回这次预写与核对标记，原链接继续有效
          if (attempt) writePendingCreateAttempt(localStore(), accountKey, canvasId, null);
          setCreateAttempt(null);
          if (pendingForCrash !== pendingBefore) writePendingRevokes(localStore(), accountKey, canvasId, pendingBefore);
          setError("生成分享链接失败：" + shareRequestError(response.status, responseDetail(data)) + (previous ? "；当前链接仍然可用" : ""));
          return;
        }
        // 代理 502/504、5xx、408 等：可能已创建，按结果未知保留预写与核对标记
        setCreateAttempt(attempt);
        setPending(pendingForCrash);
        setReconcileNeeded(true);
        setError("生成请求结果未知（HTTP " + response.status + "）：" + (previous
          ? "新链接可能已经创建，旧链接记录已保留。先重新核对服务器当前分享。"
          : "新链接可能已经创建。先重新核对服务器当前分享。"));
        return;
      }
      const state = readShareState(data);
      if (!state.known || !state.share) {
        // 2xx 但读不出新链接：结果未知，旧链接记录必须留着等核对
        setCreateAttempt(attempt);
        setPending(pendingForCrash);
        setReconcileNeeded(true);
        setError(previous
          ? "生成请求结果未知：新链接可能已经创建，旧链接记录已保留。先重新核对服务器当前分享。"
          : "生成请求结果未知：新链接可能已经创建。先重新核对服务器当前分享。");
        return;
      }
      const next = state.share;
      if (attempt) writePendingCreateAttempt(localStore(), accountKey, canvasId, null);
      setCreateAttempt(null);
      if (!previous) focusUrlRef.current = true;
      setShare(next);
      // 云端每次生成都是新令牌：必须等新链接拿到之后再撤销旧的。
      // 旧链接撤不掉（含 404 无法确认）时它可能还在生效，要保留记录并明说。
      if (cloud) {
        const kept = await revokeMany(pendingForCrash.filter((item) => item.token !== next.token));
        persistPending(kept);
        if (kept.length) {
          setError("新链接已生成，但" + pendingSummary(kept) + "，旧链接可能仍然有效，可以重试");
          ctl.store.toast("新链接已生成，旧链接可能仍然有效", 4200);
          return;
        }
      }
      ctl.store.toast(cloud ? "云端分享链接已就绪" : "分享链接已就绪");
    } catch {
      // 断网 / 请求被中断：结果未知，预写记录与核对标记都保留，等重新核对再决定
      setCreateAttempt(attempt);
      setPending(pendingForCrash);
      setReconcileNeeded(true);
      setError(previous
        ? "生成请求结果未知：新链接可能已经创建，旧链接记录已保留。先重新核对服务器当前分享。"
        : "生成请求结果未知：新链接可能已经创建。先重新核对服务器当前分享。");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const copyValue = async (value: string, label: string, selector: string) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      ctl.store.toast(label + "已复制");
    } catch {
      const input = document.querySelector<HTMLInputElement>(selector);
      if (input) { input.focus(); input.select(); try { document.execCommand("copy"); ctl.store.toast(label + "已复制"); } catch { ctl.store.toast("复制失败，请手动选中复制"); } }
    }
  };
  const copy = () => void copyValue(share?.url || "", "分享链接", "[data-share-url]");

  const revoke = async () => {
    if (busyRef.current || !share) return;
    if (reconcileNeeded) { setError("先重新核对服务器当前分享，再撤销"); reconcileRef.current?.focus(); return; }
    busyRef.current = true;
    const currentShare = share;
    setBusy(true); setError("");
    try {
      const current = cloud ? await revokeCloudToken(currentShare.token) : await revokeLanShare();
      if (!current.ok) {
        // 撤销没明确成功（含 404 无法确认）：链接还可能在，保留分享与撤销入口
        setError("撤销分享失败：" + revokeFailureText(current.status, current.detail) + "，链接可能仍然有效，可以再试一次");
        return;
      }
      // 当前链接已明确撤销，顺带清之前换下的旧链接；清不掉就明说，不报「之前的链接立即失效」
      const kept = cloud ? await revokeMany(pending.filter((item) => item.token !== currentShare.token)) : [];
      persistPending(kept);
      focusCreateRef.current = true;
      setShare(null); setRevoking(false);
      if (kept.length) {
        setError("当前链接已撤销，但" + pendingSummary(kept) + "，旧链接可能仍然有效，可以重试");
        ctl.store.toast("当前链接已撤销，旧链接可能仍然有效", 4200);
      } else {
        ctl.store.toast("已撤销分享，之前的链接立即失效");
      }
    } catch {
      setError("撤销分享失败：连不上 Shotpad 服务，链接可能仍然有效，可以再试一次");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  // 重试所有待撤销旧链接：只有全部明确成功才清空记录和警告
  const retryPending = async () => {
    if (busyRef.current || !pending.length) return;
    if (reconcileNeeded) { setError("先重新核对服务器当前分享，再重试旧链接"); reconcileRef.current?.focus(); return; }
    busyRef.current = true;
    setBusy(true); setError("");
    try {
      const kept = await revokeMany(pending);
      persistPending(kept);
      if (kept.length) {
        const first = kept[0];
        setError("旧链接没能确认撤销：" + revokeFailureText(first.last_status, first.last_detail) + "，旧链接可能仍然有效，可以再试一次");
        return;
      }
      focusPendingRef.current = true;
      ctl.store.toast("旧链接已撤销");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return <div className="nshare" data-share-panel>
    <div className="mh" style={{ display: "flex", alignItems: "center", gap: 6 }}>
      <button className="ib" style={{ width: 22, height: 22 }} aria-label="返回" onClick={back}><Icon name="back" size="s" /></button>
      分享链接 · {cloud ? "云端" : "局域网"}
    </div>
    <div className="nshare-hint" style={{ paddingTop: 2 }}>{canvasName || "这张画布"} · {cloud ? "生成云端只读分享，登录 Shotpad 的用户可打开" : "同一局域网内可直接打开，不上公网"}</div>
    <div className="nshare-row">
      <span>权限</span>
      <div className="seg">
        {cloud ? <>
          <button className={permission === "link" ? "on" : ""} data-share-perm="link" onClick={() => setPermission("link")}>所有登录用户</button>
          <button className={permission === "friends" ? "on" : ""} data-share-perm="friends" onClick={() => setPermission("friends")}>仅好友</button>
        </> : <>
          <button className={permission === "view" ? "on" : ""} data-share-perm="view" onClick={() => setPermission("view")}>仅查看</button>
          <button className={permission === "clone" ? "on" : ""} data-share-perm="clone" onClick={() => setPermission("clone")}>可克隆</button>
          <button className={permission === "template" ? "on" : ""} data-share-perm="template" onClick={() => setPermission("template")}>可存模板</button>
        </>}
      </div>
    </div>
    <div className="nshare-row">
      <span>有效期</span>
      <div className="seg">
        {EXPIRES.filter((entry) => !cloud || entry.value > 0).map((entry) => <button key={entry.value} className={days === entry.value ? "on" : ""} data-share-days={entry.value} onClick={() => setDays(entry.value)}>{entry.label}</button>)}
      </div>
    </div>
    {error ? <div className="nshare-err" role="alert">{error}</div> : null}
    {reconcileNeeded ? <div className="nshare-recheck">
      <button ref={reconcileRef} className="nshare-btn pri" data-share-reconcile aria-disabled={busy || undefined} onClick={() => void reconcile()}>{busy ? "核对中…" : "重新核对"}</button>
      <span className="nshare-recheck-hint">先同步服务器当前生效的分享，再继续。</span>
    </div> : null}
    {pending.length ? <div className="nshare-pending" data-share-pending>
      <div className="nshare-pending-title"><Icon name="history" size="xs" /> 旧链接待撤销 <span className="mono">{pending.length}</span></div>
      <div className="nshare-pending-hint">重新生成后没能确认旧链接已撤销；旧链接可能仍然有效，确认成功前不要把它们当成已失效。最多保留 {MAX_PENDING_REVOKES} 条；要再换新链接时，满了会先要求处理已有记录。</div>
      <div className="nshare-pending-list">
        {pending.map((item) => <div className="nshare-pending-row" key={item.token}>
          <span className="nshare-pending-url" title={item.url} data-share-pending-url>{item.url}</span>
          <span className="nshare-pending-tag" data-share-pending-tag>{pendingStatusLabel(item.last_status)}</span>
        </div>)}
      </div>
      <div className="nshare-pending-foot">
        <button ref={retryRef} className="nshare-btn" data-share-retry-old aria-disabled={busy || reconcileNeeded || undefined} onClick={() => void retryPending()}>{busy ? "处理中…" : "重试撤销"}</button>
      </div>
    </div> : null}
    {loading ? <div className="nshare-hint">读取中…</div> : null}
    {!loading && !share ? <div className="nshare-foot">
      <button ref={createRef} className="nshare-btn pri" data-share-create aria-disabled={busy || reconcileNeeded || undefined} onClick={() => void createOrUpdate()}>{busy ? "生成中…" : "生成分享链接"}</button>
    </div> : null}
    {share ? <>
      <div className="nshare-link">
        <input ref={urlInputRef} data-share-url readOnly value={share.url} onFocus={(e) => e.currentTarget.select()} aria-label={cloud ? "网页分享链接" : "分享链接"} />
        <button className="nshare-btn" data-share-copy onClick={() => void copy()}><Icon name="copy" size="xs" />{cloud ? "复制网页" : "复制"}</button>
      </div>
      {cloud ? <div className="nshare-link">
        <input data-share-deep-link readOnly value={share.deep_link || ("novai://share/" + share.token)} onFocus={(e) => e.currentTarget.select()} aria-label="客户端深链" />
        <button className="nshare-btn" data-share-copy-deep onClick={() => void copyValue(share.deep_link || ("novai://share/" + share.token), "客户端深链", "[data-share-deep-link]")}><Icon name="copy" size="xs" />复制深链</button>
      </div> : null}
      <div className="nshare-hint">{permissionLabel(share.permission)} · {share.expires_at ? "到期自动失效" : "永久有效"} · {cloud ? "也可以发给好友在客户端里打开" : "打开后可直接只读浏览"}</div>
      {cloud ? <div className="nshare-hint">分享包上限 1GB · 默认 7 天后自动失效</div> : null}
      <div className="msep" />
      {revoking ? <div className="nshare-foot">
        <button ref={cancelRef} className="nshare-btn" onClick={() => setRevoking(false)}>取消</button>
        <button className="nshare-btn danger" data-share-revoke-ok aria-disabled={busy || reconcileNeeded || undefined} onClick={() => void revoke()}>{busy ? "撤销中…" : "确认撤销"}</button>
      </div> : <div className="nshare-foot">
        <button ref={updateRef} className="nshare-btn" data-share-update aria-disabled={busy || reconcileNeeded || undefined} onClick={() => void createOrUpdate()}>{busy ? "更新中…" : cloud ? "重新生成" : "更新设置"}</button>
        <button className="nshare-btn danger" data-share-revoke disabled={busy || reconcileNeeded} onClick={() => setRevoking(true)}>撤销分享</button>
      </div>}
    </> : null}
  </div>;
}

function OpenByLink({ ctl, close, back }: { ctl: Ctl; close: () => void; back: () => void }) {
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  const open = () => {
    const parsed = parseShareLink(value);
    if (parsed.error) { setError(parsed.error); return; }
    close();
    // 裸 token / 本机链接 → 原同源路径；远端链接带上完整 URL，预览时由本机后端代取
    window.dispatchEvent(new CustomEvent("novai:share-preview", { detail: { token: parsed.token, url: parsed.url, cloud: parsed.cloud } }));
  };
  return <div className="nshare" data-share-open>
    <div className="mh" style={{ display: "flex", alignItems: "center", gap: 6 }}>
      <button className="ib" style={{ width: 22, height: 22 }} aria-label="返回" onClick={back}><Icon name="back" size="s" /></button>
      打开分享链接
    </div>
    <input className="nshare-input" data-share-input autoFocus value={value} placeholder="粘贴分享链接，例如 https://api.shotpad.cn/s/… 或 novai://share/…" onChange={(e) => { setValue(e.target.value); setError(""); }} onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Enter") open(); }} />
    {error ? <div className="nshare-err" role="alert">{error}</div> : null}
    <div className="nshare-hint">只读预览，不会改动对方的画布；有克隆权限时可把节点放进当前画布。</div>
    <div className="nshare-foot">
      <button className="nshare-btn pri" data-share-open-go disabled={!value.trim()} onClick={open}>打开预览</button>
    </div>
  </div>;
}

/** 挂在 Chrome 上：接收「打开分享链接」事件，在当前画布之上渲染只读预览层。 */
export function ShareLinkHost() {
  const ctl = useCtl();
  const theme = useS((s) => s.ui.theme);
  const [target, setTarget] = useState<{ token: string; url: string; cloud: boolean } | null>(null);
  useEffect(() => {
    const on = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (typeof detail === "string") { if (detail) setTarget({ token: detail, url: "", cloud: /^[0-9a-f]{32}$/.test(detail) }); return; }
      const token = typeof detail?.token === "string" ? detail.token : "";
      const url = typeof detail?.url === "string" ? detail.url : "";
      const cloud = !!detail?.cloud || /^[0-9a-f]{32}$/.test(token);
      if (token) setTarget({ token, url, cloud });
    };
    window.addEventListener("novai:share-preview", on);
    return () => window.removeEventListener("novai:share-preview", on);
  }, []);
  if (!target) return null;
  const close = () => setTarget(null);
  const cloneToCanvas = (doc: CanvasDoc, stats: MediaStats) => {
    try {
      const made = cloneWorkflowForImport(doc, ctl.center(), uid);
      if (!made.nodes.length) return null;
      ctl.store.addNodes(made.nodes, made.edges, { select: true, history: true });
      ctl.fitTo(made.nodes, 120, 1);
      const media = mediaStatsText(stats);
      ctl.store.toast("已克隆 " + made.nodes.length + " 个节点、" + made.edges.length + " 条连线到当前画布" + (media ? "，" + media : ""));
      return { nodes: made.nodes.length, edges: made.edges.length };
    } catch {
      return null;
    }
  };
  return createPortal(
    <div className="cn-root" data-theme={theme} style={{ position: "fixed", inset: 0, zIndex: 80 }}>
      <ShareView token={target.token} shareUrl={target.url} cloud={target.cloud} mode="embed" onClose={close} onCloneDoc={cloneToCanvas} />
    </div>,
    document.body,
  );
}
