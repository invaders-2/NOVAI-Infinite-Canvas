/**
 * 自动拆分（不弹编辑器）：点「更多 → 拆分图层 ▸ → 自动拆分」，直接 POST /api/canvas/split，
 * 结果落成源图右边的图层组（createLayerGroup 统一说 toast）。
 *
 * 后端是一次性 POST、没有流式进度，所以进度用定时器推进：四段文案每 1.1s 走一档，最多到 92% 停住等响应；
 * 进度行贴在源图下方、绝对定位（不占布局，不挤动其它节点），失败时原地显示可读原因、几秒后自己消失。
 */
import { useSyncExternalStore } from "react";
import { isAssetRef } from "../../../canvasAssetRefs";
import { outOf } from "../../model";
import type { CanvasStore } from "../../store";
import { createLayerGroup, type SplitResult } from "../../layerGroup";
import { useS } from "../ctx";
import { Icon } from "../Icon";
import { assetPathOf, ensureSplitDeps } from "./SplitEditor";
import { toDataUrl } from "./sourceToDataUrl";

/** 四段阶段文案（后端三步 + 补全，一次 POST 里跑完） */
export const AUTO_STAGES = ["识别图层和文字", "抠出主体", "提取文字", "补全背景"];
/** 每档间隔 / 最高百分比：到 92% 就停住等响应 */
const STEP_MS = 1100;
const MAX_PERCENT = 92;
/** 失败原因留几秒再自动消失 */
const ERROR_MS = 4200;

type AutoSplit = { id: string; step: number; percent: number; error: string } | null;
let auto: AutoSplit = null;
const subs = new Set<() => void>();
const setAuto = (v: AutoSplit) => { auto = v; subs.forEach((fn) => fn()); };
const useAutoSplitState = () => useSyncExternalStore(
  (listener) => { subs.add(listener); return () => { subs.delete(listener); }; },
  () => auto,
);

const percentOf = (step: number) => Math.min(MAX_PERCENT, 12 + Math.min(AUTO_STAGES.length - 1, step) * 27);

/** 后端的失败原因（body.error.message）；网络层失败说成「连不上后端」 */
function reasonOf(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err || "");
  if (!msg) return "拆分失败";
  if (/failed to fetch|networkerror|load failed|fetch|network/i.test(msg)) return "连不上后端";
  return msg;
}
function serverErrorOf(payload: unknown): string {
  const err = (payload as { error?: { message?: unknown } } | null)?.error;
  return typeof err?.message === "string" ? err.message : "";
}

/** 工具条入口：检查大依赖 → 直接开拆（请求期间再点直接忽略） */
export function startAutoSplit(store: CanvasStore, id: string) {
  if (auto && !auto.error) return;
  setAuto({ id, step: 0, percent: percentOf(0), error: "" });
  // 收起选中：节点选中时正下方压着提示词输入条（.gp-in），会把进度行盖住；拆完 createLayerGroup 会自己选中新组
  store.setUI({ sel: new Set(), edge: null });
  // 用户在依赖弹窗上取消：把这行进度撤掉，下次点还能重新开始
  ensureSplitDeps(() => { void runAutoSplit(store, id); }, () => setAuto(null));
}

async function runAutoSplit(store: CanvasStore, id: string) {
  const timer = window.setInterval(() => {
    const cur = auto;
    if (!cur || cur.id !== id || cur.error) return;
    const step = Math.min(AUTO_STAGES.length - 1, cur.step + 1);
    if (step === cur.step) return;
    setAuto({ ...cur, step, percent: percentOf(step) });
  }, STEP_MS);
  try {
    const node = store.node(id);
    if (!node) throw new Error("源图已经不在了");
    const raw = outOf(node)?.url || "";
    if (!raw) throw new Error("源图还没有图片");
    // 能拿到画布素材路径就把 assetRef 交给后端读原图；拿不到（素材引用 / 外链）才退 dataURL
    const url = isAssetRef(raw) ? (await store.backend.resolveAsset(raw)) || "" : raw;
    if (!url) throw new Error("源图地址解析失败");
    const assetRef = assetPathOf(url) || assetPathOf(raw);
    const body: Record<string, unknown> = { mode: "auto", text: true, fill: "auto" };
    if (assetRef) body.assetRef = assetRef;
    else body.image = (await toDataUrl(url, null)).image;
    const res = await fetch("/api/canvas/split", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const payload = (await res.json().catch(() => null)) as { ok?: boolean; error?: { message?: string }; layers?: unknown } | null;
    if (!res.ok || !payload || payload.ok === false) throw new Error(serverErrorOf(payload));
    const gid = createLayerGroup(store, id, payload as unknown as SplitResult, "auto");
    if (!gid) throw new Error("后端没有返回可用的图层");
    setAuto(null);
  } catch (err) {
    setAuto({ id, step: AUTO_STAGES.length - 1, percent: MAX_PERCENT, error: reasonOf(err) });
    window.setTimeout(() => {
      if (auto && auto.id === id && auto.error) setAuto(null);
    }, ERROR_MS);
  } finally {
    window.clearInterval(timer);
  }
}

/**
 * 源图下方的一行进度（绝对定位在画布上，不参与节点布局）。
 * 文案跟着阶段走 + 2px 圆角进度条（--hi）；失败换成一行原因，几秒后自己消失。
 */
export function AutoSplitLayer() {
  const st = useAutoSplitState();
  const doc = useS((s) => s.doc);
  // 跟着平移 / 缩放重算位置（行是屏幕坐标，不随 #world 缩放）
  const view = useS((s) => s.view);
  if (!st) return null;
  const node = doc.nodes.find((n) => n.id === st.id);
  if (!node) return null;
  const stage = AUTO_STAGES[Math.min(AUTO_STAGES.length - 1, st.step)];
  const left = Math.round(node.x * view.k + view.x);
  const top = Math.round((node.y + 24 + node.h) * view.k + view.y + 8);
  return (
    <div className="as-row" data-auto-split={st.id} role="status" aria-live="polite" style={{ left, top }}>
      {st.error ? (
        <div className="as-text as-err"><Icon name="alert" size="s" /><span>{st.error}</span></div>
      ) : (
        <>
          <div className="as-text"><span>{stage}…</span><span className="as-pct tnum">{st.percent}%</span></div>
          <div className="as-bar" role="progressbar" aria-valuenow={st.percent} aria-valuemin={0} aria-valuemax={100}><i style={{ width: st.percent + "%" }} /></div>
        </>
      )}
    </div>
  );
}