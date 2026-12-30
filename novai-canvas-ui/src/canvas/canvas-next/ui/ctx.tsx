import { createContext, useContext } from "react";
import type { CanvasNode } from "../../react-canvas/reactCanvasStore";
import { bounds, clamp } from "../model";
import { useStore, type CanvasState, type CanvasStore } from "../store";

/** 宿主能力：桌面版由 CanvasHost 注入，独立页 / 测试为空 */
export type HostActions = {
  backToList?: () => void;
  openModelSettings?: () => void;
  /** 打开宿主的 MCP 工具中心 */
  openMcpCenter?: () => void;
  openShare?: () => void;
  /** 打开外壳里的组织治理等扩展窗口 */
  openApp?: (appId: string) => void;
  openCanvas?: (id: string) => void;
  /** 新建一张空白经典画布并跳过去；宿主没提供时菜单里不显示这一项 */
  createCanvas?: () => void | Promise<void>;
  listCanvases?: () => Promise<Array<{ id: string; name: string; nodes?: number }>>;
  user?: { name: string; initial: string; role?: string };
  badge?: string;
  features?: { collab?: boolean; share?: boolean; organization?: boolean; desktopInputs?: boolean; elements?: boolean; teamAssets?: boolean };
};

export class Ctl {
  vp: HTMLDivElement | null = null;
  /** 多人协作中心（加载完成后挂上；局域网会话也挂在它上面） */
  collab: import("../collab").CollabHub | null = null;
  /** 宿主注入：把一段话预填进右侧助手输入框（默认不自动发送） */
  agentDraft?: (text: string, opts?: { skill?: string; autoSend?: boolean }) => void;
  constructor(public store: CanvasStore, public host: HostActions) {}
  /** 画布可用区域。画布底板（#vp）会延伸到助手面板下面（面板四周和磨砂背后透出画布），
   *  但居中 / 适配 / 新建落点仍按面板左缘截断：可用宽度取 #stage 的右边界（= 面板那一列的起点） */
  private _rectCache: DOMRect | null = null; private _rectQueued = false;
  rect() {
    if (this._rectCache) return this._rectCache;
    let r = this.vp?.getBoundingClientRect() || new DOMRect(0, 0, innerWidth, innerHeight);
    const stage = typeof document !== "undefined" ? document.getElementById("stage")?.getBoundingClientRect() : null;
    if (stage && stage.right > r.left && stage.right < r.right - 1) r = new DOMRect(r.left, r.top, stage.right - r.left, r.height);
    // 同一个 JS task 内只读一次几何：拖拽一步会 toWorld/toScreen 几百次，每次都 getBoundingClientRect 会强制同步布局
    // （trace: 20 步 8278 次 GBR + ForcedStyleAndLayout 185ms）。微任务后自动失效，不会跨帧 stale。
    this._rectCache = r;
    if (!this._rectQueued) { this._rectQueued = true; queueMicrotask(() => { this._rectCache = null; this._rectQueued = false; }); }
    return r;
  }
  toWorld = (sx: number, sy: number) => { const r = this.rect(); const v = this.store.state.view; return { x: (sx - r.left - v.x) / v.k, y: (sy - r.top - v.y) / v.k }; };
  toScreen = (x: number, y: number) => { const r = this.rect(); const v = this.store.state.view; return { x: r.left + x * v.k + v.x, y: r.top + y * v.k + v.y }; };
  center() { const r = this.rect(); return this.toWorld(r.left + r.width / 2, r.top + r.height / 2); }
  zoomAt(k: number, sx: number, sy: number) {
    const r = this.rect(); const v = this.store.state.view; k = clamp(k, .15, 2);
    const px = sx - r.left, py = sy - r.top;
    this.store.setView({ k, x: px - ((px - v.x) * k) / v.k, y: py - ((py - v.y) * k) / v.k });
  }
  fitTo(nodes: CanvasNode[], pad = 80, maxK = 1, anim = true) {
    const bb = bounds(nodes); if (!bb) return;
    const r = this.rect(); let width = r.width, height = r.height;
    // DOMRect 的 height 只读：半屏 / 轻剪时可用高度要减掉面板，不能用赋值改 rect（严格模式下会抛 TypeError，适配就不生效）
    if ((this.store.state.ui.timelinePanel?.mode === "dock" || this.store.state.ui.timelinePanel?.mode === "quick")) {
      const dock = this.vp?.closest(".cn-root")?.querySelector("[data-timeline-dock]");
      if (dock) {
        height = Math.max(1, dock.getBoundingClientRect().top - r.top);
        pad = Math.min(pad, height * 0.16);
      }
    }
    // 轻剪浮窗时还要避开左侧浮动工具栏：可用区域从工具栏右缘开始，避免节点被工具栏压住
    let leftInset = 0;
    if (this.store.state.ui.timelinePanel?.mode === "quick") {
      const lb = document.getElementById("lb")?.getBoundingClientRect();
      if (lb && lb.width > 0 && lb.right < r.left + width * 0.35) leftInset = Math.max(0, lb.right - r.left + 12);
    }
    const availW = Math.max(1, width - leftInset);
    const k = clamp(Math.min((availW - pad * 2) / bb.w, (height - pad * 2) / bb.h), .15, maxK);
    const target = { k, x: leftInset + availW / 2 - (bb.x + bb.w / 2) * k, y: height / 2 - (bb.y + bb.h / 2) * k };
    if (!anim || matchMedia("(prefers-reduced-motion: reduce)").matches) { this.store.setView(target); return; }
    const from = { ...this.store.state.view }; const t0 = performance.now();
    const step = (t: number) => { const p = Math.min(1, (t - t0) / 300); const e = 1 - Math.pow(1 - p, 3); this.store.setView({ k: from.k + (target.k - from.k) * e, x: from.x + (target.x - from.x) * e, y: from.y + (target.y - from.y) * e }); if (p < 1) requestAnimationFrame(step); };
    requestAnimationFrame(step);
  }
  focusNode(id: string) { const n = this.store.node(id); if (!n) return; this.store.setUI({ sel: new Set([id]), edge: null }); this.fitTo([n], 160, 1); }
  focusPrompt() { setTimeout(() => { const el = document.getElementById("gpPrompt") as HTMLElement | null; if (!el) return; el.focus(); if (el.isContentEditable) { const r = document.createRange(); r.selectNodeContents(el); r.collapse(false); const s = getSelection(); s?.removeAllRanges(); s?.addRange(r); } }, 40); }
}

export const CtlCtx = createContext<Ctl | null>(null);
export function useCtl(): Ctl { const c = useContext(CtlCtx); if (!c) throw new Error("CtlCtx missing"); return c; }
export function useS<T>(sel: (s: CanvasState) => T): T { const c = useCtl(); return useStore(c.store, sel); }
