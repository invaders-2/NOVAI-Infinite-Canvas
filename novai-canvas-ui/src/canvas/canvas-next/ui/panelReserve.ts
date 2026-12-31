/**
 * 新生成图片 / 视频结果首次自动放置：为来源节点下方展开的浮动编辑器预留空间。
 * 面板尺寸用 CSS px，换算成画布世界坐标时除以当前缩放 k；只影响首次创建的新结果，
 * 打开/缩窗/重试/刷新/复用已有结果时不重排。
 */
export const PANEL_RESERVED_PX = 460;
export const PANEL_RESERVE_MIN_PX = 120;
export const PANEL_RESERVE_GAP_PX = 14;
export const PANEL_RESERVE_MARGIN_PX = 20;
export const PANEL_RESERVE_WORLD_GAP = 24;

export type ReserveInput = {
  node: { x: number; y: number; w: number; h: number };
  view: { k: number; x: number; y: number };
  /** 画布舞台在屏幕中的顶边（通常是 0） */
  stageTop?: number;
  /** 安全底边（屏幕 y，已扣掉底部缩放条 / 提示 / 助手按钮 / 时间线停靠） */
  safeBottomPx: number;
  /** 不超过这个高度；默认 PANEL_RESERVED_PX */
  panelHeightPx?: number;
  gapPx?: number;
  marginPx?: number;
};

/** 纯函数：来源节点下方展开面板占用的底边（世界坐标 y）。节点含 24px 标题。 */
export function reserveBottomBelowPanel(input: ReserveInput): number {
  const node = input.node;
  const k = Math.max(0.05, Number(input.view.k) || 1);
  const gap = input.gapPx ?? PANEL_RESERVE_GAP_PX;
  const margin = input.marginPx ?? PANEL_RESERVE_MARGIN_PX;
  const cap = Math.max(80, input.panelHeightPx ?? PANEL_RESERVED_PX);
  const nodeBottomWorld = node.y + 24 + node.h;
  const stageTop = input.stageTop || 0;
  const nodeBottomPx = stageTop + input.view.y + nodeBottomWorld * k;
  const panelTopPx = nodeBottomPx + gap;
  const available = Math.max(0, input.safeBottomPx - panelTopPx);
  const panelH = Math.max(PANEL_RESERVE_MIN_PX, Math.min(cap, available));
  return nodeBottomWorld + (gap + panelH + margin) / k;
}

/**
 * 来源节点下方展开面板（以节点水平中心为锚点、默认 640 CSS px 宽）在画布世界坐标里的右边界 + 安全间距。
 * 新结果右侧列放在这条线之外，既不压住展开面板，也保持与来源节点同一行、按缩放换算世界坐标。
 */
export function panelFootprintRightWorld(input: { node: { x: number; y: number; w: number; h: number }; view: { k: number }; panelWidthPx?: number; gapPx?: number }): number {
  const k = Math.max(0.05, Number(input.view.k) || 1);
  const panelW = Math.max(200, input.panelWidthPx ?? 640);
  const gap = input.gapPx ?? PANEL_RESERVE_MARGIN_PX;
  const centerX = input.node.x + input.node.w / 2;
  return centerX + (panelW / 2 + gap) / k;
}

/** 与 SelectionUI 一致的面板宽度（默认 640，安全区不足时收窄） */
export function currentPanelWidthPx(root?: ParentNode | null): number {
  if (typeof window === 'undefined' || typeof document === 'undefined') return 640;
  const host = (root as HTMLElement | null) || document.querySelector('.cn-root') || document.body;
  const stage = document.getElementById('stage')?.getBoundingClientRect();
  const width = stage && stage.width > 1 ? stage.width : window.innerWidth;
  let leftSafe = 8;
  const lb = host?.querySelector('#lb')?.getBoundingClientRect();
  if (lb && lb.width > 1 && lb.height > 1 && lb.left < 80) leftSafe = Math.max(8, lb.right + 8);
  return Math.min(640, Math.max(200, width - leftSafe - 8));
}

/** 读取当前画布安全底边（与 SelectionUI 同一口径：顶部工具条、底部缩放/提示/助手按钮/时间线停靠） */
export function currentSafeBottomPx(root?: ParentNode | null): number {
  if (typeof window === 'undefined' || typeof document === 'undefined') return 720;
  const host = (root as HTMLElement | null) || document.querySelector('.cn-root') || document.body;
  if (!host) return window.innerHeight - 16;
  let topSafe = 8;
  for (const sel of ['#tl', '#tr']) {
    const el = host.querySelector(sel) as HTMLElement | null;
    if (!el) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    const r = el.getBoundingClientRect();
    if (r.width > 1 && r.height > 1) topSafe = Math.max(topSafe, r.bottom + 10);
  }
  let bottomEdge = window.innerHeight - ((host as HTMLElement).classList.contains('in-win') ? 76 : 16);
  for (const sel of ['#zb', '#hint', '#orb', '[data-timeline-dock]']) {
    const el = host.querySelector(sel) as HTMLElement | null;
    if (!el) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    const r = el.getBoundingClientRect();
    if (r.width > 1 && r.height > 1 && r.top > window.innerHeight * 0.5) bottomEdge = Math.min(bottomEdge, r.top - 12);
  }
  return Math.max(topSafe + 120, bottomEdge);
}
