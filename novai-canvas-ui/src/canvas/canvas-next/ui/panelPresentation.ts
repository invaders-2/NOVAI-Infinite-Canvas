/** 浮动编辑器展示状态（完整 / 紧凑摘要 / 隐藏）由 SelectionUI 统一决策，各面板通过 context 读取。 */
import { createContext, useContext } from "react";

export type PanelPresentation = {
  /** 是否有 SelectionUI 托管；独立复用的 GenPanel（时间线重拍）为 false，保持本地原有交互 */
  controlled: boolean;
  /** 当前展示：full=完整，compact=节点下方紧凑摘要，hidden=浮层移除仅留节点自身恢复入口 */
  mode: 'full' | 'compact' | 'hidden';
  visible: boolean;
  compact: boolean;
  /** 展开态是否覆盖了邻近节点的可见交互区域（用户主动展开时为 true，需要露出「收起看画布」） */
  collision: boolean;
  /** 连紧凑摘要都会冲突，只能隐藏浮层 */
  summaryCollision: boolean;
  toggleCompact: () => void;
  expandFull: () => void;
  collapseToCompact: () => void;
};

export const PANEL_PRESENTATION_DEFAULT: PanelPresentation = {
  controlled: false, mode: 'full', visible: true, compact: false, collision: false, summaryCollision: false,
  toggleCompact: () => undefined, expandFull: () => undefined, collapseToCompact: () => undefined,
};

export const PanelPresentationCtx = createContext<PanelPresentation>(PANEL_PRESENTATION_DEFAULT);
export function usePanelPresentation(): PanelPresentation { return useContext(PanelPresentationCtx); }
