/**
 * 浮动编辑器定位（文本 / 图片 / 视频 / 脚本输入 / 批量图片与视频共用）：始终在当前选中节点正下方、水平居中。
 * 宽度按可用舞台收窄；面板高度按安全底边限制，内容区内部滚动；只有可用高度低于最小可读高度时，
 * 才以最小幅度平移视口（只改 view.x / view.y，不改节点坐标、不改缩放）。纯函数，便于单测。
 */
export type PanelLayoutInput = {
  stage: { width: number; height: number };
  /** 当前节点（含标题）在舞台坐标系里的矩形 */
  node: { left: number; top: number; right: number; bottom: number };
  /** 舞台内的安全区（顶部工具栏、底部控件、左侧栏、助手侧栏之后剩下的区域） */
  safe: { top: number; bottom: number; left: number; right: number };
  naturalWidth?: number;
  minWidth?: number;
  minReadable?: number;
  gap?: number;
  /** 节点与面板之间额外插入的条（片段重拍胶片条）高度 */
  stripH?: number;
  /** 拖动期间只跟随节点、不平移视口（拖动结束再按最终位置最小平移） */
  noShift?: boolean;
};

export type PanelLayoutResult = {
  mode: 'below';
  left: number;
  top: number;
  width: number;
  maxHeight: number;
  /** 需要平移视口的位移（px）；不需要时为 0 */
  shiftX: number;
  shiftY: number;
  gap: number;
};

export const PANEL_NATURAL_WIDTH = 640;
export const PANEL_MIN_WIDTH = 240;
export const PANEL_MIN_READABLE = 210;
export const PANEL_GAP = 14;

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(Math.max(v, lo), Math.max(lo, hi));
}

export function layoutPanelBelow(input: PanelLayoutInput): PanelLayoutResult {
  const stageW = Math.max(1, input.stage.width);
  const stageH = Math.max(1, input.stage.height);
  const safeTop = clamp(input.safe.top, 0, stageH);
  const safeBottom = clamp(input.safe.bottom, 0, stageH);
  const safeLeft = clamp(input.safe.left, 0, stageW);
  const safeRight = clamp(input.safe.right, 0, stageW);
  const gap = clamp(Number.isFinite(input.gap) ? Number(input.gap) : PANEL_GAP, 12, 16);
  const stripH = Math.max(0, Number(input.stripH) || 0);
  const naturalWidth = Math.max(120, Number(input.naturalWidth) || PANEL_NATURAL_WIDTH);
  const minWidth = Math.max(120, Number(input.minWidth) || PANEL_MIN_WIDTH);
  const minReadable = Math.max(160, Number(input.minReadable) || PANEL_MIN_READABLE);

  const node = input.node;
  const nodeCx = (node.left + node.right) / 2;

  // 宽度：默认 640，窄屏按安全区收窄；绝不因为某一侧没空间把面板挤窄
  const safeW = Math.max(120, stageW - safeLeft - safeRight);
  let width = Math.min(naturalWidth, safeW);
  if (width < minWidth) width = Math.min(minWidth, safeW);
  width = Math.max(120, width);

  // 水平：面板现在节点正下方居中；放不进安全区时，用最小视口平移让它重新完整可见
  const rightLimit = stageW - safeRight;
  const panelLeft = nodeCx - width / 2;
  const panelRight = panelLeft + width;
  const panelLower = safeLeft - panelLeft;
  const panelUpper = rightLimit - panelRight;
  let shiftX = clamp(0, panelLower, panelUpper);
  // 节点本身也尽量完整在安全区里；只有不挤走面板时才追加位移
  const nodeLower = safeLeft - node.left;
  const nodeUpper = rightLimit - node.right;
  const lower = Math.max(panelLower, nodeLower);
  const upper = Math.min(panelUpper, nodeUpper);
  if (lower <= upper) shiftX = clamp(0, lower, upper);
  const left = clamp(panelLeft + shiftX, safeLeft, Math.max(safeLeft, rightLimit - width));

  // 垂直：面板紧贴节点下缘（+间距+附加条）；空间不足先限高，低于最小可读高度才最小上移
  const panelTop0 = node.bottom + gap + stripH;
  const lowerY = safeTop - node.top;
  const upperY = Math.min(safeBottom - node.bottom, safeBottom - minReadable - panelTop0);
  let shiftY: number;
  if (lowerY <= upperY) shiftY = clamp(0, lowerY, upperY);
  else shiftY = lowerY; // 极端：节点本身高于安全区，优先保住节点顶部与可读高度
  // 无论多极端，面板始终在节点正下方（gap+stripH），且底边不越过安全底边
  const minH = Math.min(minReadable, Math.max(120, safeBottom - safeTop));
  const floorTop = safeBottom - minH;
  if (panelTop0 + shiftY > floorTop) shiftY = floorTop - panelTop0;
  const top = panelTop0 + shiftY;
  if (input.noShift) {
    // 拖动期间：面板始终在节点正下方居中，不主动平移视口/不越界修正，松手后再按最终位置重算
    const rawTop = panelTop0;
    const rawLeft = panelLeft;
    const rawMaxH = Math.max(120, safeBottom - rawTop);
    return { mode: 'below', left: rawLeft, top: rawTop, width, maxHeight: rawMaxH, shiftX: 0, shiftY: 0, gap };
  }
  const maxHeight = Math.max(120, safeBottom - top);

  return { mode: 'below', left, top, width, maxHeight, shiftX, shiftY, gap };
}

/** 节点与面板之间的间距（真实 DOM 量出来时用于断言/调试） */
export function panelGapOf(panelTop: number, nodeBottom: number): number {
  return Math.round((panelTop - nodeBottom) * 100) / 100;
}
