/**
 * 协作素材补救：关房 / 退出前把还缺的素材再拉一次；已结束的协作画布重新打开时，
 * 扫描文档里残留的 collab-media:<id> 自动补下（网关关房后 24h 内仍允许原成员下载）。
 * 纯函数 + 可注入 fetch，node 测试直接跑。
 */
import { applyOp, type CanvasDoc, type CanvasNode } from "../react-canvas/reactCanvasStore";
import type { CollabHandlers } from "../react-canvas/reactCanvasCollab";
import { collabMediaUrl, mapDocMediaUrls, mediaPatchBetween, nodeIdsWithCollabMedia } from "./collabAssets";
import type { CanvasStore } from "./store";

export type CollabMediaFetchResponse = { ok: boolean; status?: number; json?: () => Promise<unknown> };
export type CollabMediaFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<CollabMediaFetchResponse>;

export function collabMediaFetchUrl(roomId: string, mediaId: string): string {
  return "/api/cloud/collab/rooms/" + encodeURIComponent(roomId) + "/media/" + encodeURIComponent(mediaId) + "/fetch";
}

export function defaultCollabMediaFetch(): CollabMediaFetch {
  const impl = (globalThis as unknown as { fetch?: CollabMediaFetch }).fetch;
  if (!impl) return async () => ({ ok: false, status: 0 });
  return (url, init) => impl(url, init);
}

/** 文档里残留的 collab-media:<id>（去重，按首次出现顺序） */
export function residualCollabMediaIds(doc: CanvasDoc): string[] {
  return [...new Set(nodeIdsWithCollabMedia(doc).map((item) => item.mediaId))];
}

/** 走本机 /api/cloud/collab/.../fetch 拉一份素材回本机，返回本机地址；取不到就抛错 */
export async function fetchCollabMedia(roomId: string, mediaId: string, fetchImpl: CollabMediaFetch = defaultCollabMediaFetch()): Promise<string> {
  const response = await fetchImpl(collabMediaFetchUrl(roomId, mediaId), {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: "{}",
  });
  if (!response || response.ok !== true) {
    const error = new Error("MEDIA_FETCH_HTTP_" + String(response && response.status ? response.status : 0)) as Error & { status?: number };
    error.status = response && typeof response.status === "number" ? response.status : 0;
    throw error;
  }
  const data = typeof response.json === "function" ? await response.json().catch(() => null) : null;
  const row = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
  const local = typeof row.url === "string" ? row.url.trim() : "";
  if (!local) throw new Error("MEDIA_FETCH_EMPTY");
  return local;
}

export type CollabMediaRescueResult = { doc: CanvasDoc; healed: string[]; missing: string[] };

/**
 * ids（缺省 = 文档里残留的 collab-media）逐个再拉一次；拉到的立刻回写成节点里的本机地址。
 * 仍缺的留在 missing 里（数量给 UI 提示「N 个素材没同步到」）。
 */
export async function rescueCollabMedia(doc: CanvasDoc, roomId: string, opts: { ids?: string[]; fetchImpl?: CollabMediaFetch } = {}): Promise<CollabMediaRescueResult> {
  const fetchImpl = opts.fetchImpl || defaultCollabMediaFetch();
  const ids = [...new Set([...(opts.ids || []), ...residualCollabMediaIds(doc)].map((id) => String(id || "").trim()).filter(Boolean))];
  if (!ids.length) return { doc, healed: [], missing: [] };
  if (!roomId) return { doc, healed: [], missing: ids };
  let next = doc;
  const healed: string[] = [];
  const missing: string[] = [];
  for (const id of ids) {
    let local = "";
    try { local = await fetchCollabMedia(roomId, id, fetchImpl); } catch { missing.push(id); continue; }
    const token = collabMediaUrl(id);
    next = mapDocMediaUrls(next, (url) => (url === token ? local : null));
    healed.push(id);
  }
  return { doc: next, healed, missing };
}

export function missingMediaNotice(count: number): string {
  const n = Math.max(0, Number(count) || 0);
  return n ? n + " 个素材没同步到" : "";
}

export type CollabRescueTarget = {
  store: CanvasStore;
  collab?: { handlers: () => CollabHandlers } | null;
};

export type CollabRescueOutcome = { healed: string[]; missing: string[] };

/**
 * 把补救结果写回 store：有 collab hub 就走它的 onOp（和 healMissing 一样，改的是本机文档，
 * 不会把本机地址当成新改动回发给别人）；没有就按普通本机修改落盘。
 */
export async function rescueRoomMedia(target: CollabRescueTarget, roomId: string, opts: { ids?: string[]; fetchImpl?: CollabMediaFetch } = {}): Promise<CollabRescueOutcome> {
  const store = target.store;
  if (!roomId) return { healed: [], missing: [...new Set((opts.ids || []).map(String).filter(Boolean))] };
  const before = store.state.doc;
  const result = await rescueCollabMedia(before, roomId, opts);
  if (store.disposed) return { healed: result.healed, missing: result.missing };
  if (result.doc !== before) {
    const beforeById = new Map(before.nodes.map((node) => [node.id, node]));
    const patches: Array<{ id: string; patch: Partial<CanvasNode> }> = [];
    for (const node of result.doc.nodes) {
      const prev = beforeById.get(node.id);
      if (!prev || prev === node) continue;
      const patch = mediaPatchBetween(prev, node);
      if (patch) patches.push({ id: node.id, patch });
    }
    const handlers = target.collab?.handlers();
    if (handlers) {
      for (const item of patches) handlers.onOp({ type: "update-node", id: item.id, patch: item.patch });
    } else if (patches.length) {
      store.mutate((doc) => {
        let next = doc;
        for (const item of patches) next = applyOp(next, { type: "update-node", id: item.id, patch: item.patch });
        return next;
      }, { history: false });
    }
    await store.saveNow();
  }
  const prior = Array.isArray(store.state.collab.missingAssets) ? store.state.collab.missingAssets : [];
  const byId = new Map(prior.map((item) => [item.mediaId, item]));
  store.setCollab({ missingAssets: result.missing.map((mediaId) => byId.get(mediaId) || { mediaId }) });
  return { healed: result.healed, missing: result.missing };
}
