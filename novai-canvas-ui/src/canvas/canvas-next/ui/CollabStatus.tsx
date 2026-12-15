/**
 * 顶部协作状态行：跟在保存状态后面，用一行字说明当前连接、在线人数和只读。
 * 只读 store.state.collab；transport 内部有重连方法时优先用，没有就刷新页面。
 */
import { useMemo } from "react";
import { useS } from "./ctx";
import { collabRoleLabel, collabViewOf } from "./CollabInvitePanel";
import { missingMediaNotice } from "../collabRescue";

function reconnectNow() {
  const host = window as unknown as { __novaiCollabReconnect__?: () => void; __novaiCollabReconnect?: () => void };
  const hook = host.__novaiCollabReconnect__ || host.__novaiCollabReconnect;
  if (typeof hook === "function") {
    try { hook(); return; } catch { /* 钩子失败就退回刷新 */ }
  }
  location.reload();
}

export function CollabStatus() {
  const collabRaw = useS((s) => s.collab);
  const view = useMemo(() => collabViewOf(collabRaw), [collabRaw]);
  if (!view.roomId && !view.status) return null;

  const online = view.members.filter((m) => m.online).length;
  const viewer = view.role === "viewer";
  const count = online || view.members.length;
  const missing = view.missingAssets.length;

  if (view.status === "closed" || view.closedReason) {
    const ended = view.closedReason || "协作已结束";
    const line = ended.includes("本机") ? ended : ended + "，这份已保存在本机";
    return <span className="savest collab closed" data-collab-status="closed" data-collab-missing={missing || undefined}>{missing ? line + " · " + missingMediaNotice(missing) : line}</span>;
  }
  if (view.status === "offline") {
    return <button type="button" className="savest collab offline" data-collab-status="offline" title="网络断开，点击重新连接" onClick={reconnectNow}>已断开，点此重连</button>;
  }
  if (view.status === "connecting" || view.status === "reconnecting") {
    return <span className="savest collab waiting" data-collab-status="reconnecting"><i className="dot" />{viewer ? "只读 · " : ""}重连中…</span>;
  }
  if (view.status === "idle" && !view.roomId) return null;

  const label = view.status === "online" || count
    ? "云端协作中" + (count ? " · " + count + " 人在线" : "") + (viewer ? " · 只读" : "") + (missing ? " · " + missing + " 个素材待同步" : "")
    : "正在连接协作…";
  if (viewer && !count) return <span className="savest collab waiting" data-collab-status="readonly" title="你是只读成员">只读</span>;
  return <span className={"savest collab" + (viewer ? " readonly" : "")} data-collab-status={view.status || "idle"} title={viewer ? "你是只读成员，不能修改这张画布" : collabRoleLabel(view.role)} data-collab-role={view.role}>{label}</span>;
}
