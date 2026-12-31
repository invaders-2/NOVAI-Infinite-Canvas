/**
 * 选中单个节点时：节点上方工具条 + 节点下方生成面板。
 * 生成面板：输入（可拖动排序）→ 提示词（@ 引用上游分段）→ 提示 → 全屏预览 → 底栏（模型 / 参数 / 张数 / 发送）。
 * 上游连着多维表格时，面板中间出现「生成输入」逐行列表与批量设置。
 */
import { hostRoot } from "../../../novaiBridgeRoot";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CanvasNode } from "../../react-canvas/reactCanvasStore";
import { addMention, afterInputsChanged, connect, title } from "../actions";
import { mentionable, mentionedIds, parseMentions, plainPrompt, remapMention, unmentionedInputs } from "../mentions";
import { PromptEditor, type PromptEditorHandle } from "./PromptEditor";
import { regenAsNew, requestForNode, rolesFor, ROLE_LABEL, runNode, selfInputRole, stopNode, webpageRoleMode, type RunOpts } from "../engine";
import { stopGate } from "../restore";
import { mjDraftAllowed, mjHdAllowed, mjRawAllowed, mjSummary, mjThinkingAllowed, MJ_SPEED_LABEL, type MjParams } from "../model";
import { bgColor, CAMERAS, cameraSummary, clamp, clampParams, connJudgeOf, connectBlock, DEFAULT_CAMERA, draftActive, draftExpiresDays, draftFinalResolutions, draftResolution, draftSupported, formatClock, genOf, imageTierNote, expandGroupInputs, isAutoRatioValue, withGen, gifFrameCountFor, gifFrameDurationFor, gifFrameSpec, GIF_FRAME_FALLBACK, isQualityDefault, MJ_VIDEO_MOTION_LABEL, mjVideoBatch, mjVideoBatchNote, mjVideoBatchOptions, mjVideoMotion, mjVideoTier, mjVideoType, NODE_BG, NODE_DEFAULT_SIZE, NODE_TAG, newNode, placeholderSpec, promptOnlyModel, qualityChoices, qualityLabel, qualityLevelsFor, tagColor, thinkLevelLabel, thinkLevelsFor, thinkingAvailable, inputsOf, isGenKind, outOf, outputFormatForRequest, outputFormatOptions, outputFormatShortLabel, refsIn, sectionsOf, srcOf, textOf, TYPE_ICON, TYPE_LABEL, uid, videoDurationTagLabel, videoDurLabel, videoRatioLabel, videoRefHint, videoRatioFollowsFirstFrame, videoRatioOptions, videoResChoices, videoResLabel, videoTimesLabel, VMODES, type AudioParams, type CameraParams, type GenKind, type ImageParams, type InputRef, type ModelSpec, type TextParams, type VideoParams, type VideoMode } from "../model";
import { batchInputWarnings, batchOf, batchRows, emptyTable, fillCandidates, fillTargetOf, OUTPUT_MODES, ownRefCount, planRow, previewThumbUrl, rowsToRun, tableOf, withBatch, withTable, type BatchSettings } from "../table";
import { downstreamGens, isStoryboardTable, resultSourcesOf, taskPlanOf, upstreamTablesOf } from "../tableWorkflow";
import { batchActionsOf, batchPhaseBadge, deriveBatchView, type BatchRowInput, type BatchRowView } from "../batchState";
import { ImageViewer, type ViewItem } from "./ImageViewer";
import { createDownstreamGen, openTaskPanel } from "./tableActions";
import { isScriptNode, scriptOf } from "../scriptGenerator";
import { openScriptConfigure, ScriptInputPanel } from "./ScriptNode";
import { exportScriptCsv } from "./scriptActions";
import { ScriptBatchPanel } from "./ScriptBatchPanel";
import { storyboardPipeline } from "../tableFlow";
import type { DepthModelStatus } from "../backend/types";
import { useCtl, useS, type Ctl } from "./ctx";
import { connSnapTarget } from "../connTarget";
import { isSplitNode } from "./SplitNode";
import { keyHint } from "./shortcuts";
import { ratioDisplayLabel, sourceBoxForNode, sourceSizeForTier, type RatioParams, type SourceBox } from "../originalRatio";
import { fitSourceBox, isAdaptiveRatio } from "../mediaFit";
import { FloatMenuBar, FloatMenuButton, FloatMenuConfirmButton } from "./FloatMenu";
import { Icon, type IconName } from "./Icon";
import { AnimatedSendIcon } from "./AnimatedSendIcon";
import { ITEMS, download, type AddNodeType } from "./menus";
import { makeScriptNode } from "./scriptActions";
import { saveNodeToLibrary } from "./Library";
import { ModalHead, openModal, openPop, closePop } from "./overlay";
import { PromptCollapseIcon, PromptFullscreenIcon } from "./PromptPreviewIcon";
import { togglePromptPresets } from "./PromptPresets";
import { AiContentGeneratorIcon } from "./HugeAnimatedIcons";
import { ThumbImg } from "./thumb";
import { InputChipFace, InputPeek } from "./InputPeek";
import { displaySrc } from "../stack";
import { layerMetaOf, splitPlaceholderOf } from "../layerGroup";
import { OptCards, normRatio, ratioShape } from "./OptCards";
import { OptimizeButton } from "./OptimizeButton";
import { cloudGenerationBlockReason, getCloudAccount, refreshCloudAccount, useCloudAccount } from "../cloudState";
import { AudioDurationSlider, DurationSlider } from "./DurationSlider";
import { EffortSlider } from "./EffortSlider";
import { AudioSunoPanel } from "./AudioSunoPanel";
import { useEditorState } from "./editors/registry";
import { startAutoSplit } from "./editors/autoSplit";
import { openSplitFirstRun } from "./SplitFirstRun";
import { shouldShowSplitFirstRun, splitFirstRunSeen } from "../splitFirstRun";
import { assetPathOf, convertLayerImageToText, layerTextMixed, splitAvailable, splitPriceLabel, splitReason, splitTitle, useLayerTextBusy, useSplitQuote } from "../splitCloud";
import { draftToFinal, draftToFinalTask, smartClip, trimToNode } from "../videoTools";
import { videoAiMenu } from "./VideoTools";
import { sourceVideoOf } from "./TableViews";
import { getParseSettings, parseMedia, parseMediaFrame, PARSE_TEMPLATES, setParseSettings, type ParseTemplate } from "./parseMedia";
import { createSegRetake, replaceSourceWithTake, segRetakeOf, segRetakeReady, SegRetakeStrip, SEG_RETAKE_PH } from "./SegRetake";
import type { CanvasStore } from "../store";
import { openModelMenu } from "./ModelMenu";
import { NodePanel, NodePanelTop, NodePanelPortal, PresetAction, SendAction } from "./NodePanel";
import { layoutPanelBelow, PANEL_NATURAL_WIDTH } from "./panelLayout";
import { collectPanelCollisions, describeCollisions, compactWidthFor, COMPACT_PANEL_ESTIMATE_PX } from "./panelAdaptive";
import { PanelPresentationCtx, usePanelPresentation, type PanelPresentation } from "./panelPresentation";
import "./panel-fixed.css";

/**
 * 停止窗口（10 秒）是按时间走的：生成中每秒重算一次按钮状态。
 * 不能只靠进度事件刷新——任务卡在上游、没有进度回调时，按钮会一直停在「可点」。
 */
function useStopClock(active: boolean) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [active]);
}

/** 能作为「源」的节点：分组 / 堆叠、多维表格、生成类（拆分窗口除外）；分组 / 堆叠的成员由引擎展开 */
function canSource(n: CanvasNode) { return n.kind === "group" || n.kind === "table" || (isGenKind(n.kind) && !isSplitNode(n)); }

/** 浮层的初始位置：先放在屏幕外，真实位置由 applyPos 命令式写入（不经过 React state） */
const OFFSCREEN: React.CSSProperties = { left: -9999, top: -9999 };
/** 只写真的变了的样式，避免每帧都触发一次样式重算 */
function setBox(el: HTMLElement | null, box: { left: number; top: number; width?: number } | null) {
  if (!el) return;
  const left = (box ? box.left : -9999) + "px", top = (box ? box.top : -9999) + "px";
  if (el.style.left !== left) el.style.left = left;
  if (el.style.top !== top) el.style.top = top;
  const width = box && box.width != null ? box.width + "px" : "";
  if (el.style.width !== width) el.style.width = width;
}

export function SelectionUI() {
  const ctl = useCtl(); const store = ctl.store;
  // 只订阅这一层真正用到的 ui 字段；view 一律不订阅（定位走下面的命令式写入）。
  // runtime 也只订阅「当前选中节点」那一条：别的节点吐字 / 批量进度不该带动工具条与生成面板。
  const sel = useS((s) => s.ui.sel); const dragging = useS((s) => s.ui.dragging); const marquee = useS((s) => s.ui.marquee);
  const doc = useS((s) => s.doc);
  const editing = useEditorState();
  // 半屏模式下选择节点是为了加入时间线，避免生成浮层遮住剩余画布。
  const panel = useS((s) => s.ui.timelinePanel);
  const pickingClips = (panel?.mode === "dock" || panel?.mode === "quick") && doc.nodes.some((n) => n.id === panel?.id);
  // 选中态（选中描边 / 工具条 / 生成面板 / 加号 / 多选条）同一时刻出现：框选 / 选片期间不出；拖动节点期间编辑器仍跟随节点
  const chromeOn = !editing && !marquee && !pickingClips;
  const id = chromeOn && sel.size === 1 ? [...sel][0] : null;
  const node = id ? doc.nodes.find((n) => n.id === id) : undefined;
  const run = useS((s) => (id ? s.runtime[id] : undefined));
  const tbRef = useRef<HTMLDivElement>(null); const gpRef = useRef<HTMLDivElement>(null);
  /** 片段重拍节点：节点和生成面板之间多一条胶片条（选片段） */
  const srRef = useRef<HTMLDivElement>(null);
  const recoverRef = useRef<HTMLButtonElement>(null);
  const [enterKey, setEnterKey] = useState(id);
  useEffect(() => { if (id !== enterKey) setEnterKey(id); }, [id, enterKey]);
  /**
   * 定位：照 Viewport 的 viewBridge，直接在 layout effect / store 订阅里量尺寸并写 DOM（不 setState）。
   * 统一接收窗口、画布容器、侧栏、编辑器内容尺寸与选中节点变化；同帧合并、读取最新状态、卸载清理。
   */
  type PanelMode = 'full' | 'compact' | 'hidden';
  type PanelViewState = { mode: PanelMode; collision: boolean; summaryCollision: boolean };
  const [panelView, setPanelViewState] = useState<PanelViewState>({ mode: 'full', collision: false, summaryCollision: false });
  const panelViewRef = useRef(panelView); panelViewRef.current = panelView;
  const updatePanelView = (next: PanelViewState) => {
    const cur = panelViewRef.current;
    if (cur.mode === next.mode && cur.collision === next.collision && cur.summaryCollision === next.summaryCollision) return;
    panelViewRef.current = next;
    setPanelViewState(next);
  };
  const panelNodeRef = useRef<string | null>(null);
  const panelChoiceRef = useRef<'auto' | 'expanded' | 'collapsed'>('auto');
  const lastFullHRef = useRef(0);
  const lastCompactHRef = useRef(0);
  const applyRef = useRef<() => void>(() => undefined);
  const scheduleRef = useRef<() => void>(() => undefined);
  const microRef = useRef(false);
  scheduleRef.current = () => {
    if (microRef.current) return;
    microRef.current = true;
    queueMicrotask(() => { microRef.current = false; applyRef.current(); });
  };
  /**
   * 统一浮动编辑器定位：始终在当前选中节点正下方、水平居中，保留既有公共规则。
   * 相邻节点的可见交互区域与完整面板冲突时，默认收为下方紧凑摘要；摘要仍冲突则隐藏浮层并只保留节点自身恢复入口；
   * 用户主动展开时允许临时覆盖，但始终露出「收起看画布」；选择 / 布局变化时手动展开状态不自动改回。
   */
  applyRef.current = () => {
    const tbEl = tbRef.current, gpEl = gpRef.current, srEl = srRef.current, recEl = recoverRef.current;
    if (!node) {
      if (panelNodeRef.current !== null) { panelNodeRef.current = null; panelChoiceRef.current = 'auto'; lastFullHRef.current = 0; lastCompactHRef.current = 0; updatePanelView({ mode: 'full', collision: false, summaryCollision: false }); }
      setBox(tbEl, null); setBox(gpEl, null); setBox(srEl, null); setBox(recEl, null);
      return;
    }
    if (panelNodeRef.current !== node.id) {
      const prev = panelViewRef.current;
      panelNodeRef.current = node.id; panelChoiceRef.current = 'auto'; lastFullHRef.current = 0; lastCompactHRef.current = 0;
      if (gpEl) gpEl.style.display = '';
      if (prev.mode !== 'full' || prev.collision || prev.summaryCollision) {
        updatePanelView({ mode: 'full', collision: false, summaryCollision: false });
        return; // 状态同步改回完整面板后再量一次，避免用旧紧凑 DOM 误判
      }
    }
    const sr = ctl.rect();
    const root = ((tbEl || gpEl || recEl)?.closest(".cn-root") as HTMLElement | null) || (document.querySelector(".cn-root") as HTMLElement | null);
    const rectIn = (sel: string) => { const el = root?.querySelector(sel) as HTMLElement | null; if (!el) return null; const cs = getComputedStyle(el); if (cs.display === "none" || cs.visibility === "hidden") return null; const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1 ? r : null; };
    // 安全区：顶部工具栏、底部缩放/提示/助手按钮/时间线停靠、左侧竖排工具栏；助手侧栏已由 ctl.rect 扣除
    let topSafe = 8;
    for (const sel of ["#tl", "#tr"]) { const r = rectIn(sel); if (r) topSafe = Math.max(topSafe, r.bottom - sr.top + 10); }
    let bottomEdge = sr.height - (root?.classList.contains("in-win") ? 76 : 16);
    for (const sel of ["#zb", "#hint", "#orb", "[data-timeline-dock]"]) { const r = rectIn(sel); if (!r) continue; if (r.top > sr.top + sr.height * 0.5) bottomEdge = Math.min(bottomEdge, r.top - sr.top - 12); }
    bottomEdge = Math.max(topSafe + 120, bottomEdge);
    let leftSafe = 8;
    const lb = root?.querySelector("#lb")?.getBoundingClientRect();
    if (lb && lb.width > 1 && lb.height > 1 && lb.left >= sr.left - 1 && lb.left - sr.left < 80) leftSafe = Math.max(8, lb.right - sr.left + 8);
    // 平时以 store 的节点坐标 + 当前 view 换算屏幕矩形（与状态同源，避免视口平移时 DOM 变换尚未落地造成重复偏移）；
    // 拖动期间节点用内联 transform 跟随指针、尚未写回文档，这时改读真实 DOM 节点矩形让面板与工具条一起跟随。
    const safeId = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(node.id) : node.id;
    const nodeEl = root?.querySelector(`.node[data-id="${safeId}"]`) as HTMLElement | null;
    const dn = (dragging || document.documentElement.dataset.cnDragging === "1") ? nodeEl?.getBoundingClientRect() : null;
    const a = ctl.toScreen(node.x, node.y), b = ctl.toScreen(node.x + node.w, node.y + 24 + node.h);
    const nodeRect = dn && dn.width > 1 && dn.height > 1
      ? { left: dn.left - sr.left, top: dn.top - sr.top, right: dn.right - sr.left, bottom: dn.bottom - sr.top }
      : { left: a.x - sr.left, top: a.y - sr.top, right: b.x - sr.left, bottom: b.y - sr.top };
    const cx = (nodeRect.left + nodeRect.right) / 2;
    const srH = srEl ? srEl.offsetHeight : 0;
    // 节点工具条跟随节点（不是浮动编辑器，不参与下方布局）
    let tbBox: { left: number; top: number } | null = null;
    if (tbEl) {
      const tw = Number(tbEl.dataset.fmBaseW) || tbEl.offsetWidth, th = tbEl.offsetHeight;
      const ty = nodeRect.top - 60;
      tbBox = ty > sr.height - 60 || nodeRect.bottom < 0
        ? { left: -9999, top: -9999 }
        : { left: clamp(cx - tw / 2, leftSafe, Math.max(leftSafe, sr.width - tw - 8)), top: Math.max(8, ty) };
    }
    let gpBox: { left: number; top: number; width?: number } | null = null;
    let stripBox: { left: number; top: number; width?: number } | null = null;
    const gpHasContent = !!gpEl && !!gpEl.firstElementChild;
    if (gpEl) {
      if (!gpHasContent) {
        gpEl.style.maxHeight = ""; gpEl.style.width = "";
        delete gpEl.dataset.panelMode; delete gpEl.dataset.panelGap;
        gpEl.classList.remove("gp-fixed");
      } else {
        gpEl.classList.add("gp-fixed");
        const curView = panelViewRef.current;
        const mode = curView.mode;
        const isCompact = mode !== 'full';
        const batchExpanded = !!gpEl.querySelector(".bp:not(.collapsed)");
        const naturalW = Math.min(PANEL_NATURAL_WIDTH, Math.max(200, sr.width - leftSafe - 8));
        // 紧凑摘要在节点中心正下方，按左右邻近节点净空收窄，优先保留摘要而不是直接隐藏
        const compactW = isCompact
          ? compactWidthFor(root, node.id, sr.top + nodeRect.bottom + 14, sr.top + nodeRect.bottom + 14 + COMPACT_PANEL_ESTIMATE_PX + 16, sr.left + cx, naturalW)
          : naturalW;
        // 紧凑摘要只需要很小高度，不因展开态的最小可读高度把视口提前平移
        const out = layoutPanelBelow({
          stage: { width: sr.width, height: sr.height },
          node: nodeRect,
          safe: { top: topSafe, bottom: bottomEdge, left: leftSafe, right: 8 },
          naturalWidth: compactW,
          minWidth: isCompact ? Math.min(120, compactW) : undefined,
          minReadable: isCompact ? Math.max(COMPACT_PANEL_ESTIMATE_PX, lastCompactHRef.current) : batchExpanded ? 340 : undefined,
          gap: 14,
          stripH: srH,
          noShift: dragging,
        });
        const rawLeft = out.left - out.shiftX, rawTop = out.top - out.shiftY;
        const wpx = out.width + "px"; if (gpEl.style.width !== wpx) gpEl.style.width = wpx;
        const mhpx = out.maxHeight + "px"; if (gpEl.style.maxHeight !== mhpx) gpEl.style.maxHeight = mhpx;
        // 实测当前（或紧凑摘要上次实测）高度；隐藏时元素 display:none 量不到，用紧凑摘要上次实测高度判断摘要是否冲突，避免估算偏差造成 compact↔hidden 抖动
        const compactEstH = lastCompactHRef.current > 0 ? lastCompactHRef.current : COMPACT_PANEL_ESTIMATE_PX;
        const measuredH = mode === 'hidden' ? Math.min(compactEstH, Math.max(120, bottomEdge - rawTop)) : Math.min(out.maxHeight, gpEl.offsetHeight || 0);
        if (mode === 'compact') lastCompactHRef.current = measuredH;
        const sx = sr.left, sy = sr.top;
        const curRect = { left: sx + rawLeft, top: sy + rawTop, right: sx + rawLeft + out.width, bottom: sy + rawTop + measuredH };
        // 完整面板的碰撞几何必须与完整模式的真实布局一致：之前用 bottomEdge - rawTop（未计视口平移后的 top）会把高度算小，
        // 导致 full 判碰撞→compact、compact 又判 full 不碰撞→full，反复切换触发 React 更新风暴。
        const fullW = naturalW;
        const fullLayout = layoutPanelBelow({
          stage: { width: sr.width, height: sr.height },
          node: nodeRect,
          safe: { top: topSafe, bottom: bottomEdge, left: leftSafe, right: 8 },
          naturalWidth: fullW,
          minReadable: batchExpanded ? 340 : undefined,
          gap: 14,
          stripH: srH,
          noShift: dragging,
        });
        const fullH = lastFullHRef.current > 0 ? Math.min(lastFullHRef.current, fullLayout.maxHeight) : Math.min(420, fullLayout.maxHeight);
        const fullLeft = sx + (fullLayout.left - fullLayout.shiftX);
        const fullTop = sy + (fullLayout.top - fullLayout.shiftY);
        const fullRect = { left: fullLeft, top: fullTop, right: fullLeft + fullW, bottom: fullTop + fullH };
        const cols = collectPanelCollisions(root, node.id, curRect);
        const fullCols = mode === 'full' ? cols : collectPanelCollisions(root, node.id, fullRect);
        let nextMode: PanelMode = mode;
        const choice = panelChoiceRef.current;
        if (choice === 'auto') {
          if (mode === 'full') {
            lastFullHRef.current = measuredH;
            if (cols.length) nextMode = 'compact';
          } else if (mode === 'compact') {
            if (cols.length) nextMode = 'hidden';
            else if (!fullCols.length && lastFullHRef.current > 0) nextMode = 'full';
          } else if (mode === 'hidden') {
            if (!cols.length) nextMode = 'compact';
          }
        } else if (choice === 'expanded') {
          if (mode !== 'full') nextMode = 'full';
          if (mode === 'full') lastFullHRef.current = measuredH;
        } else {
          if (mode === 'full') nextMode = 'compact';
          else if (mode === 'compact' && cols.length) nextMode = 'hidden';
          else if (mode === 'hidden' && !cols.length) nextMode = 'compact';
        }
        const fullCollides = fullCols.length > 0 || (nextMode === 'full' && cols.length > 0) || (nextMode === 'hidden' && mode === 'hidden' && cols.length > 0);
        updatePanelView({ mode: nextMode, collision: fullCollides, summaryCollision: nextMode === 'hidden' });
        const activeCols = mode === 'hidden' ? cols : (mode === 'full' ? cols : fullCols.length ? fullCols : cols);
        gpEl.dataset.panelPresentation = nextMode;
        gpEl.dataset.panelCollision = fullCollides ? '1' : '0';
        gpEl.dataset.panelBlocked = describeCollisions(activeCols);
        if (nextMode === 'hidden') {
          // 隐藏浮层：display:none 彻底移除命中区域，但保留组件挂载（草稿 / 滚动 / 任务状态不丢）
          gpEl.style.display = 'none';
          delete gpEl.dataset.panelMode; gpEl.dataset.panelGap = '';
          gpEl.style.maxHeight = ''; gpEl.style.width = '';
          // 节点自身恢复入口：叠在选中节点标题栏右侧（只占当前节点自己的区域，不压邻近节点控件），夹在安全区内
          if (recEl) {
            const rw = Math.max(96, recEl.offsetWidth || 110);
            const rx = clamp(sr.left + nodeRect.right - rw - 4, sr.left + leftSafe, sr.left + Math.max(leftSafe, sr.width - rw - 8));
            const ry = clamp(sr.top + Math.max(nodeRect.top + 2, topSafe), sr.top + topSafe, sr.top + Math.max(topSafe, bottomEdge - 36));
            setBox(recEl, { left: rx, top: ry });
          }
        } else {
          gpEl.style.display = '';
          // 浮点残差（如 4.5e-13 px）绝对不能再触发 setView：会让订阅微任务无限重跑并把视口漂移；小于 0.05px 的位移视为已对齐。
          const applyShift = !dragging && nextMode === mode && (Math.abs(out.shiftX) > 0.05 || Math.abs(out.shiftY) > 0.05);
          if (applyShift) {
            const v = store.state.view;
            const nx = v.x + out.shiftX, ny = v.y + out.shiftY;
            if (nx !== v.x || ny !== v.y) store.setView({ ...v, x: nx, y: ny });
            gpBox = { left: out.left, top: out.top, width: out.width };
            if (srEl) stripBox = { left: out.left, top: out.top - out.gap - srH, width: out.width };
          } else {
            const rawMaxH = Math.max(120, bottomEdge - rawTop);
            const useH = dragging ? out.maxHeight : Math.min(out.maxHeight, rawMaxH);
            if (nextMode !== mode) { const nh = useH + 'px'; if (gpEl.style.maxHeight !== nh) gpEl.style.maxHeight = nh; }
            gpBox = { left: rawLeft, top: rawTop, width: out.width };
            if (srEl) stripBox = { left: rawLeft, top: rawTop - out.gap - srH, width: out.width };
          }
          gpEl.dataset.panelMode = out.mode;
          gpEl.dataset.panelGap = String(out.gap);
        }
      }
    }
    setBox(tbEl, tbBox);
    if (gpEl && gpEl.style.display !== 'none') { setBox(gpEl, gpBox); setBox(srEl, stripBox); setBox(recEl, null); }
    else { setBox(gpEl, null); setBox(srEl, null); }
  };
  useLayoutEffect(() => { applyRef.current(); });
  useLayoutEffect(() => {
    const off = store.subscribe(() => scheduleRef.current());
    return () => { off(); };
  }, [store]);
  // 统一监听：窗口 / 画布容器 / 侧栏 / 编辑器内容尺寸 / 字体 / 媒体加载 / 拖动过程；合并同帧更新、卸载清理、过期回调失效
  useEffect(() => {
    let alive = true;
    const kick = () => { if (alive) scheduleRef.current(); };
    const kickSync = () => { if (alive) applyRef.current(); };
    const gp = gpRef.current;
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(kick) : null;
    const root = gp?.closest(".cn-root") as HTMLElement | null;
    const targets: Array<Element | null> = [gp, root, ctl.vp, document.getElementById("stage"), document.getElementById("agent"), document.getElementById("lb"), document.getElementById("tl"), document.getElementById("tr"), document.getElementById("zb"), document.getElementById("hint"), document.getElementById("orb"), document.querySelector("[data-timeline-dock]")];
    for (const t of targets) if (t && ro) ro.observe(t);
    window.addEventListener("resize", kick);
    window.visualViewport?.addEventListener("resize", kick);
    document.addEventListener("cn:drag-start", kick);
    document.addEventListener("cn:drag-end", kickSync);
    const onMove = () => { if (store.state.ui.dragging || document.documentElement.dataset.cnDragging === "1") kick(); };
    window.addEventListener("pointermove", onMove, true);
    const onMedia = () => kick();
    if (gp) {
      gp.addEventListener("load", onMedia, true);
      gp.addEventListener("loadedmetadata", onMedia, true);
      gp.addEventListener("error", onMedia, true);
      gp.addEventListener("transitionend", onMedia, true);
    }
    const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
    const onFonts = () => kick();
    fonts?.addEventListener?.("loadingdone", onFonts);
    if (fonts && fonts.ready) void fonts.ready.then(() => { if (alive) kick(); });
    return () => {
      alive = false;
      ro?.disconnect();
      window.removeEventListener("resize", kick);
      window.visualViewport?.removeEventListener("resize", kick);
      document.removeEventListener("cn:drag-start", kick);
      document.removeEventListener("cn:drag-end", kickSync);
      window.removeEventListener("pointermove", onMove, true);
      if (gp) {
        gp.removeEventListener("load", onMedia, true);
        gp.removeEventListener("loadedmetadata", onMedia, true);
        gp.removeEventListener("error", onMedia, true);
        gp.removeEventListener("transitionend", onMedia, true);
      }
      fonts?.removeEventListener?.("loadingdone", onFonts);
      microRef.current = false;
    };
  }, [node?.id, store, ctl]);
  const isPanelNode = !!node && (isScriptNode(node) || (isGenKind(node.kind) && !isSplitNode(node)));
  const isBatchPanel = !!node && !isScriptNode(node) && isGenKind(node.kind) && inputsOf(doc, node.id).some((x) => x.node.kind === "table");
  const setPanelChoice = (choice: 'auto' | 'expanded' | 'collapsed', mode?: PanelMode) => {
    panelChoiceRef.current = choice;
    if (mode) updatePanelView({ ...panelViewRef.current, mode });
    scheduleRef.current();
  };
  const presentation: PanelPresentation = {
    controlled: true, mode: panelView.mode, visible: panelView.mode !== 'hidden', compact: panelView.mode !== 'full',
    collision: panelView.collision, summaryCollision: panelView.summaryCollision,
    toggleCompact: () => setPanelChoice(panelViewRef.current.mode === 'full' ? 'collapsed' : 'expanded', panelViewRef.current.mode === 'full' ? 'compact' : 'full'),
    expandFull: () => setPanelChoice('expanded', 'full'),
    collapseToCompact: () => setPanelChoice('collapsed', 'compact'),
  };
  // 选区级加号：只在多选（框选 / ⇧ 多选）时出现，位置是选中节点包围盒（含标题 24px）的右边 +64px、垂直居中。
  // 单选走原工程那套单击选中态（描边 + 工具条 + 面板），右侧不再挂这颗加号。
  const selNodes = chromeOn ? [...sel].map((x) => doc.nodes.find((n) => n.id === x)).filter((n): n is CanvasNode => !!n) : [];
  // 分组 / 堆叠 / 多维表格 / 生成类都能当源（拆分窗口除外）；选区里有不能当源的节点时整颗加号不出
  const targets = selNodes.filter(canSource);
  const plus = targets.length >= 2 && targets.length === selNodes.length;
  const plusEl = plus ? <AddInput key={"a" + targets.map((n) => n.id).join(",")} nodes={targets} /> : null;
  if (!node) return plusEl;
  const gpClass = "float enter" + (isScriptNode(node) ? " sn-gp" : node.kind === "video" ? " gp-video" : "") + (panelView.mode === "compact" ? (isBatchPanel ? " gp-compact-batch" : " gp-compact-simple") : "");
  return <PanelPresentationCtx.Provider value={presentation}>
    <Toolbar key={"t" + node.id} refEl={tbRef} node={node} running={!!run} progress={run?.progress || 0} style={OFFSCREEN} />
    {segRetakeOf(node) ? <div className="segr-strip float enter" key={"r" + node.id} ref={srRef} style={OFFSCREEN} onPointerDown={(e) => e.stopPropagation()}><SegRetakeStrip node={node} /></div> : null}
    {isPanelNode ? (isScriptNode(node) ? <div id="gp" key={"g" + node.id} ref={gpRef} className={gpClass} style={OFFSCREEN} onPointerDown={(e) => e.stopPropagation()}><ScriptInputPanel node={node} /></div> : <div id="gp" key={"g" + node.id} ref={gpRef} className={gpClass} style={OFFSCREEN} onPointerDown={(e) => e.stopPropagation()}><GenPanel node={node} /></div>) : null}
    {isPanelNode && panelView.mode === "hidden" ? <button ref={recoverRef} type="button" className="panel-recover float enter" data-panel-recover style={OFFSCREEN} onClick={presentation.expandFull}><Icon name="expand" size="xs" />{isBatchPanel ? "展开结果" : "展开编辑器"}</button> : null}
    {plusEl}
  </PanelPresentationCtx.Provider>;
}

/**
 * 多选选区右侧的「+」：拖出去在落点新建一个空图片节点，接在**每个**选中节点的下游（选中节点 -> 新节点）；
 * 点一下打开和 portMenu(out) 同一套「继续生成」菜单：新建文本 / 图片 / 视频 / 音频 / 多维表格节点，五个都接在选区下游。
 * 预览线复用 ui.conn（Edges 的临时路径），松手前不往文档里写任何东西。
 */
function AddInput({ nodes }: { nodes: CanvasNode[] }) {
  const ctl = useCtl(); const store = ctl.store;
  const [live, setLive] = useState(false);
  /** 拖动中的镜像状态：磁吸监听要在每帧同步判断，不能等 React state 重渲染 */
  const liveRef = useRef(false);
  const addRef = useRef<HTMLButtonElement>(null);
  /** 拖到一半选中态被别处改掉（加号卸载）时也要收尾，别在松手那一刻凭空建节点 */
  const abort = useRef<(() => void) | null>(null);
  useEffect(() => () => abort.current?.(), []);
  const ids = nodes.map((n) => n.id);
  /**
   * 有效源：组内成员如果也被一起选中，不再单独当源（分组展开时引擎已经包含它，重复连会让素材算两次）。
   * 对每个选中的分组 / 堆叠，把它的后代 id 收进来，再从源列表里剔除（分组本身保留）。
   */
  const effIds = (() => {
    const nested = new Set<string>();
    const collect = (id: string) => {
      const n = store.node(id);
      for (const child of n?.children || []) {
        if (nested.has(child)) continue;
        nested.add(child);
        collect(child);
      }
    };
    nodes.filter((n) => n.kind === "group").forEach((g) => collect(g.id));
    return ids.filter((id) => !nested.has(id));
  })();
  const hasGroup = nodes.some((n) => n.kind === "group");
  // 分组只能连到生成节点：有分组源时隐藏「多维表格」
  const menuItems = ITEMS.filter(([t]) => !(hasGroup && (t === "table" || t === "script")));
  // 加号位置是 #layer 相对坐标；ctl.toWorld 要的是 client 坐标（内部会再减 rect.left/top），嵌在带标题栏的窗口里 rect 不为 0
  const sr = ctl.rect();
  /**
   * 位置命令式写 DOM：平移 / 缩放都只换 view，加号该跟着走，但不必让这层重渲染。
   * atRef 同时是锚点来源：菜单 / 预览线 / 磁吸都读它。
   */
  const atRef = useRef<{ left: number; top: number } | null>(null);
  const atOf = () => {
    const box = nodes.reduce((a, n) => ({ x1: Math.min(a.x1, n.x), x2: Math.max(a.x2, n.x + n.w), y1: Math.min(a.y1, n.y + 24), y2: Math.max(a.y2, n.y + 24 + n.h) }), { x1: Infinity, x2: -Infinity, y1: Infinity, y2: -Infinity });
    const a = ctl.toScreen(box.x1, box.y1), b = ctl.toScreen(box.x2, box.y2);
    const r = ctl.rect();
    return { left: clamp(b.x - r.left + 12, 8, Math.max(8, r.width - 28)), top: clamp((a.y + b.y) / 2 - r.top - 10, 8, Math.max(8, r.height - 28)) };
  };
  if (!atRef.current) atRef.current = atOf();
  const placeRef = useRef(() => undefined);
  placeRef.current = () => {
    const el = addRef.current; if (!el) return;
    const next = atOf(); atRef.current = next;
    const left = next.left + "px", top = next.top + "px";
    if (el.style.left !== left) el.style.left = left;
    if (el.style.top !== top) el.style.top = top;
  };
  useLayoutEffect(() => { placeRef.current(); });
  useLayoutEffect(() => {
    let raf = 0;
    const off = store.subscribe(() => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; placeRef.current(); }); });
    return () => { off(); if (raf) cancelAnimationFrame(raf); };
  }, [store]);
  // 磁吸：指针进入加号中心 60px 内，加号朝指针方向轻微偏移（最多 4px，按 20px 的尺寸收小）。
  // 直接写 el.style.translate，不走 React state；触屏、拖动中、prefers-reduced-motion 都不做。
  useEffect(() => {
    const el = addRef.current; if (!el) return;
    if (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const R = 60, MAX = 4;
    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== "mouse" || liveRef.current) return;
      const r = ctl.rect(); const at = atRef.current!;
      const dx = e.clientX - (r.left + at.left + 10), dy = e.clientY - (r.top + at.top + 10);
      const d = Math.hypot(dx, dy);
      if (d > R || d < 0.5) { el.style.removeProperty("translate"); return; }
      const k = (MAX * (1 - d / R)) / d;
      el.style.setProperty("translate", (dx * k).toFixed(1) + "px " + (dy * k).toFixed(1) + "px");
    };
    window.addEventListener("pointermove", onMove, { passive: true });
    return () => { window.removeEventListener("pointermove", onMove); el.style.removeProperty("translate"); };
  }, [ctl]);
  /** 新节点接在这批选中节点的下游（选中节点 -> 新节点），然后选中它 */
  const attach = (newId: string) => {
    effIds.forEach((id) => connect(store, id, newId, { quiet: true, select: false }));
    store.setUI({ sel: new Set([newId]), edge: null });
  };
  /**
   * 菜单：点按加号 = 现有「继续生成」（在加号附近建下游）；
   * 拖到空白处松手 = 和出线端口一样的「添加节点 · 自动连到选中的 N 个节点」（在落点附近建下游）。
   */
  const openMenu = (screenX: number, screenY: number, dropAt?: { x: number; y: number }) => {
    const at = atRef.current!;
    const anchor = dropAt || ctl.toWorld(sr.left + at.left + 10, sr.top + at.top + 10);
    openPop({ x: screenX + 14, y: screenY - 20 }, (close) => <>
      <div className="mh">{dropAt ? `添加节点 · 自动连到选中的 ${effIds.length} 个节点` : `用选中的 ${effIds.length} 个节点继续生成`}</div>
      {menuItems.map(([t, label, desc]) => <button key={t} className="mi" data-t={t} onClick={() => { close(); createTarget(t, anchor); }}>
        <span className="ic"><Icon name={t === "table" ? "grid" : t === "script" ? "list" : TYPE_ICON[t]} size="s" /></span>
        <span>新建{label}节点<span className="d">{desc}</span></span>
      </button>)}
    </>);
  };
  /** 在 center 附近建一个类型节点（避开已有节点），接在每个选中节点的下游并选中它 */
  const createTarget = (t: AddNodeType, center: { x: number; y: number }) => {
    const size = t === "table" ? { w: 420, h: 220 } : t === "script" ? { w: 350, h: 320 } : NODE_DEFAULT_SIZE[t];
    let x = Math.round(center.x + 40), y = Math.round(center.y - size.h / 2);
    const hit = (xx: number, yy: number) => store.state.doc.nodes.some((o) => o.kind !== "group" && xx < o.x + o.w + 16 && xx + size.w + 16 > o.x && yy < o.y + o.h + 40 && yy + size.h + 40 > o.y);
    for (let i = 0; i < 24 && hit(x, y); i++) y += 48;
    const fresh = t === "script" ? makeScriptNode({ x: x + size.w / 2, y: y + 40 }) : t === "table"
      ? withTable({ id: uid("t"), kind: "table", x, y, w: size.w, h: size.h, text: "多维表格" }, emptyTable())
      : store.newNode(t, x, y);
    store.addNodes([fresh], [], { select: false });
    attach(fresh.id);
  };
  const onPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    const el = e.currentTarget; const pid = e.pointerId;
    liveRef.current = true;
    el.style.removeProperty("translate");
    const sx = e.clientX, sy = e.clientY;
    // 预览线从加号自己出发（多选没有单一节点可当起点）
    const at = atRef.current!;
    const anchor = ctl.toWorld(sr.left + at.left + 10, sr.top + at.top + 10);
    let moved = false;
    try { el.setPointerCapture(pid); } catch { /* 指针已经没了 */ }
    const stop = () => {
      removeEventListener("pointermove", move); removeEventListener("pointerup", up);
      removeEventListener("pointercancel", cancel); removeEventListener("keydown", esc, true);
      try { el.releasePointerCapture(pid); } catch { /* 已经释放 */ }
      abort.current = null;
      liveRef.current = false;
      setLive(false);
    };
    const cancel = () => { stop(); store.setUI({ conn: null }); };
    abort.current = cancel;
    const esc = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault(); ev.stopPropagation(); cancel();
    };
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== pid) return;
      if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 5) return;
      if (!moved) { moved = true; setLive(true); }
      // 和出线端口一致：指针下的节点，只要能成为每个选中节点的下游，就当落点（节点出 .drop 高亮）
      const nodeEl = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.(".node") as HTMLElement | null;
      const hit = nodeEl?.dataset.id;
      const doc = store.state.doc;
      // 一次手势算一份判定器（同方向 + 同有效源集合），每个候选节点只查集合，不再逐源遍历全图
      const judge = connJudgeOf(doc, { rev: false, ids: effIds });
      let over = hit && !ids.includes(hit) && !judge(hit) ? hit : null;
      // 和单端口一样：没直接命中节点时，屏幕 24px 吸附带里找最近的合法目标
      if (!over && !hit) { const w = ctl.toWorld(ev.clientX, ev.clientY); over = connSnapTarget(doc, judge, store.state.view.k, w.x, w.y, new Set(effIds)); }
      // 预览线仍只从加号拖到指针；压暗按有效源算
      store.setUI({ conn: { id: effIds[0], rev: false, a: anchor, p: ctl.toWorld(ev.clientX, ev.clientY), sx, sy, over, sources: effIds } });
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== pid) return;
      const c = store.state.ui.conn;
      const over = c?.over || null;
      stop(); store.setUI({ conn: null });
      if (!moved) { openMenu(sx, sy); return; }
      if (over) {
        // 拖到节点上松手：和出线端口一样直接连，不新建节点；目标选中、源不再选中
        const target = store.node(over); if (!target) return;
        effIds.forEach((id) => connect(store, id, over, { quiet: true, select: false }));
        store.setUI({ sel: new Set([over]), edge: null });
        if (effIds.length > 1) store.toast(`已把 ${effIds.length} 个节点连成「${title(target)}」的输入`);
        else { const src = store.node(effIds[0]); if (src) store.toast(`已连接：「${title(src)}」作为「${title(target)}」的第 ${inputsOf(store.state.doc, over).length} 个输入`); }
        return;
      }
      // 空白处松手：和出线端口一样先弹「添加节点 · 自动连到…」，选完类型再在落点附近建下游节点
      openMenu(ev.clientX, ev.clientY, ctl.toWorld(ev.clientX, ev.clientY));
    };
    addEventListener("pointermove", move); addEventListener("pointerup", up);
    addEventListener("pointercancel", cancel); addEventListener("keydown", esc, true);
  };
  return <button ref={addRef} type="button" className={"cn-add float" + (live ? " drag" : "")} title="拖出：拖到节点上连接 / 拖到空白处新建下游 / 点击：选择生成类型" aria-label="拖动连线或新建下游节点"
    style={{ left: atRef.current!.left, top: atRef.current!.top, scale: 1 }} onPointerDown={onPointerDown}><Icon name="plus" animateOnHover={false} /></button>;
}

/** 第一次拆分：只有未登录用户先看一次说明卡；已登录直接开拆（积分不够交给工具条置灰 + 报价原因） */
async function splitWithFirstRun(store: CanvasStore, id: string, run: () => void) {
  const account = getCloudAccount();
  const loggedIn = account.loaded ? account.loggedIn : !!(await refreshCloudAccount().catch(() => null))?.loggedIn;
  if (shouldShowSplitFirstRun(loggedIn, splitFirstRunSeen())) { openSplitFirstRun(); return; }
  run();
}

function Toolbar({ node, running, progress, style, refEl }: { node: CanvasNode; running: boolean; progress: number; style: React.CSSProperties; refEl: React.RefObject<HTMLDivElement | null> }) {
  const ctl = useCtl(); const store = ctl.store; const out = isGenKind(node.kind) ? outOf(node) : null; const g = isGenKind(node.kind) ? genOf(node) : null;
  const pres = usePanelPresentation();
  const isBatchNode = isGenKind(node.kind) && store.state.doc.edges.some((e) => e.to === node.id && store.node(e.from)?.kind === 'table');
  const expandLabel = isBatchNode ? '展开结果' : '展开编辑器';
  const panelToggleData = (kind: 'recover' | 'expand' | 'collapse'): Record<string, string> => {
    if (kind === 'collapse') return { 'data-tb': 'panel-collapse', 'data-panel-collapse': '', 'data-tip': '收起看画布' };
    return { 'data-tb': 'panel-recover', 'data-panel-recover': '', 'data-tip': expandLabel };
  };
  const panelToggleItem = pres.controlled
    ? (pres.mode === 'hidden' || pres.compact
        ? <FloatMenuButton key="panel-recover" icon="expand" label={expandLabel} title={expandLabel} data={panelToggleData('recover')} onClick={() => pres.expandFull()} />
        : pres.collision ? <FloatMenuButton key="panel-collapse" icon="up" label="收起看画布" title="收起编辑器，露出画布与相邻节点按钮" data={panelToggleData('collapse')} onClick={() => pres.collapseToCompact()} /> : null)
    : null;
  // 云端的报价：图片节点的「拆分图层」只按它判可用性（余额不足置灰、悬停说原因），不再显示价格
  const splitQuote = useSplitQuote(node.kind === "image" ? { ...(assetPathOf(outOf(node)?.url || "") ? { assetRef: assetPathOf(outOf(node)?.url || "") } : {}), mode: "auto", text: true } : null);
  const splitOK = splitAvailable(splitQuote);
  // 这一层「转成文字」的进行中态（按 nodeId 锁，按钮禁用 + 文案「识别中…」）
  const layerTextBusy = useLayerTextBusy(node.id);
  // 这张源图正在拆：占位节点在右边跑，工具条上只留「拆分中」+ 停止（运行中不显示积分；选中留在源图上，不用跳过去）
  const splitRunKey = useS((s) => {
    const ph = s.doc.nodes.find((n) => splitPlaceholderOf(n)?.sourceId === node.id);
    return ph && s.runtime[ph.id] ? ph.id + "\u0000" + (s.runtime[ph.id]?.label || "") : "";
  });
  // 工具条上的停止键和面板里同一个判定（10 秒内 + 未提交上游才可点）；生成中每秒重算一次
  useStopClock(running);
  const stop = stopGate(store.state.runtime[node.id]);
  // 拆分结果节点自己就是编辑器：不挂普通图片工具条（关闭键在节点标题栏里）
  if (isSplitNode(node)) return null;
  // 这张源图正在拆：只留「拆分中」+ 停止；停止 = abort 请求（拿到 jobId 时再通知后端取消云端任务）
  if (splitRunKey) {
    const [pid, label] = splitRunKey.split("\u0000");
    return <FloatMenuBar id="ntb" ref={refEl} show compensate className="float enter" style={{ ...style, scale: 1 }} onPointerDown={(e) => e.stopPropagation()}>
      <span className="est" data-running="1">{label || "拆分中"}</span>
      <FloatMenuButton icon="x" label="停止" title="停止这次拆分（同时取消云端任务）" data={{ "data-tb": "stop", "data-tip": "停止这次拆分" }} onClick={() => stopNode(store, pid)} />
    </FloatMenuBar>;
  }
  // 拆分占位节点：运行中只留一颗「停止」（abort 请求，拿到 jobId 时通知后端取消云端任务）；
  // 失败态用节点遮罩上的「重试 / 关闭」，不挂上传 / 生成 / 编辑这些普通入口
  if (splitPlaceholderOf(node)) {
    if (!running) return null;
    return <FloatMenuBar id="ntb" ref={refEl} show compensate className="float enter" style={{ ...style, scale: 1 }} onPointerDown={(e) => e.stopPropagation()}>
      <FloatMenuButton icon="x" label="停止" title="停止这次拆分（同时取消云端任务）" data={{ "data-tb": "stop", "data-tip": "停止这次拆分" }} onClick={() => stopNode(store, node.id)} />
    </FloatMenuBar>;
  }
  // 空状态（还没结果、也没在生成）的文本 / 音频节点不挂这条工具条：这时条上只剩背景色、标记这类零碎入口，
  // 却一直压在节点上方（右键菜单里都有）。生成中要能停止、有结果要能编辑，都不受影响。空图片 / 空视频节点见下面单独的分支。
  if (isGenKind(node.kind) && !out && !running && node.kind !== "image" && node.kind !== "video") {
    if (!panelToggleItem) return null;
    return <FloatMenuBar id="ntb" ref={refEl} show compensate className="float enter" style={{ ...style, scale: 1 }} onPointerDown={(e) => e.stopPropagation()}>{panelToggleItem}</FloatMenuBar>;
  }
  // 空图片 / 空视频节点只有一颗「上传」：同一套 dock 容器里的单颗按钮（常显图标 + 文字）。
  // 不走 FloatMenuBar —— 那套「按指针所在那颗长标签」是给一排按钮用的，单颗按钮用它会像一条空条子。
  // 空视频只收视频、空图片只收图片：detail 里带 kind + accept，CanvasApp 打开文件选择前用它收窄类型
  // （拖拽 / 粘贴等别的入口选错类型，仍由 addFiles 的类型守卫挡住并说明原因）。
  // 片段重拍节点还没出片：正文在播来源视频，不给「上传」（上传会把它变成普通视频节点）
  if (segRetakeOf(node) && !out && !running) return null;
  if (isGenKind(node.kind) && !out && !running) {
    const video = node.kind === "video";
    const what = video ? "上传视频" : "上传图片";
    return <div id="ntb" ref={refEl} className="float enter ntb-empty-upload" style={style} onPointerDown={(e) => e.stopPropagation()}>
      <button className="ib tipT lab" data-tb="upload" data-tip={what} aria-label={what} onClick={() => window.dispatchEvent(new CustomEvent("cn:upload", { detail: { target: node.id, at: { x: node.x + 120, y: node.y + 120 }, ...(video ? { kind: "video", accept: "video/*" } : { kind: "image", accept: "image/*" }) } }))}><Icon name="upload" />上传</button>
      {panelToggleItem ? <FloatMenuButton key="panel-recover" icon="expand" label={expandLabel} title={expandLabel} data={panelToggleData('recover')} onClick={() => pres.expandFull()} /> : null}
    </div>;
  }
  /** 展开态用的短标签（提示文字仍是原来的 tip，data-tb / data-tip 逐字保留给 e2e 与功能） */
  const LABEL: Record<string, string> = { mask: "局部", adjust: "调色", lossless: "无损", more: "更多", bg: "背景色", pin: "标记", lib: "素材库", dl: "下载", full: "全屏", frame: "截帧", stop: "停止", upload: "上传", copy: "复制", trim: "修剪", smartclip: "切分", final: "出成片" };
  const B = (act: string, ic: IconName, tip: string, lab = "", on?: (el: HTMLElement) => void) => <FloatMenuButton key={act} icon={ic} label={lab || LABEL[act] || tip} title={tip} data={{ "data-tb": act, "data-tip": tip }} onClick={(e) => on ? on(e.currentTarget) : edit(act, e.currentTarget)} />;
  const hasModel = !!out && !!(g?.params as { model?: string } | undefined)?.model;
  const rerunLabel = node.kind === "video" ? "再来一条" : "再来一张";
  const rerunTip = node.kind === "video" ? "用同样的提示词、参考素材和参数再生成一条，新结果放在右边" : "用同样的提示词、参考图和参数再生成一张，新结果放在右边";
  const rerun = () => {
    // fresh：新节点不再和这个结果节点连箭头（那只表示来源），改为复制来源节点自己的输入作为参考；
    // 模型生成的上一版结果不再自动当参考图（见 mentions.autoSelfUrl / buildRequest 的来源剔除）
    const fresh = regenAsNew(store, node, undefined, { linkSelf: false, fresh: true });
    if (node.kind !== "text" && mentionedIds(genOf(fresh).prompt).has(node.id)) {
      // 提示词里 @ 了本节点：「再来一张」要的是同一张参考图。以前把 @ 改写成新节点自己——新节点还没有结果，
      // 这张参考图就悄悄丢了。现在把原节点连成新节点的上游，@ 原样指向原节点（面板里显示成上游胶囊）。
      store.addNodes([], [{ id: uid("e"), from: node.id, to: fresh.id }], { history: false });
      // 原来只 @ 了自己时其它已连接的上游照旧全部发送：去掉引用模式，免得现在 @ 了上游反而把别的输入挡掉（同 runNode）
      const others = mentionedIds(genOf(fresh).prompt); others.delete(node.id);
      if (!others.size && genOf(fresh).refMode) store.patchGen(fresh.id, { refMode: undefined }, { history: false });
    } else {
      const prompt = remapMention(genOf(fresh).prompt, node.id, fresh.id);
      if (prompt !== genOf(fresh).prompt) store.patchGen(fresh.id, { prompt });
    }
    if (!store.modelOf(fresh)) {
      const wanted = String((genOf(fresh).params as { model?: string }).model || "");
      store.toast(`原模型「${wanted}」已不可用，请在新的节点里重新选模型`);
      return;
    }
    void runNode(store, fresh.id);
  };
  const rerunBtn = hasModel ? <FloatMenuConfirmButton key="rerun" icon="redo" label={rerunLabel} confirmLabel="确认生成" title={rerunTip}
    data={{ "data-tb": "rerun", "data-tip": rerunTip }} onClick={rerun} /> : null;
  /** TapNow「背景颜色」：无色 + 7 种低饱和色，竖排弹出 */
  const bgBtn = () => <FloatMenuButton key="bg" icon="palette" label="背景色" title="背景颜色" data={{ "data-tb": "bg", "data-tip": "背景颜色" }}
    adornment={<i className="bgdot" style={{ background: bgColor(g!.bg) || "var(--fg)" }} />}
    onClick={(e) => openPop(e.currentTarget, (close) => <div className="swatches v">
    <button className={"sw none" + (!g!.bg ? " on" : "")} aria-label="无" onClick={() => { close(); store.patchGen(node.id, { bg: undefined }, { history: true }); }} />
    {NODE_BG.map(([k, c]) => <button key={k} className={"sw" + (g!.bg === k ? " on" : "")} style={{ background: c }} aria-label={k} onClick={() => { close(); store.patchGen(node.id, { bg: k }, { history: true }); }} />)}
  </div>, "down", "left", "pop-sw")} />;
  /** TapNow「Pin」：6 种亮色标签，再点同色取消 */
  const tagBtn = () => <FloatMenuButton key="pin" icon="tag" label="标记" title={g!.tag ? "颜色标记" : "标记"} data={{ "data-tb": "pin", "data-tip": g!.tag ? "颜色标记" : "标记" }}
    adornment={g!.tag ? <i className="tagmini" style={{ background: tagColor(g!.tag)! }} /> : null}
    onClick={(e) => openPop(e.currentTarget, (close) => <div className="swatches h">
    <button className={"sw none" + (!g!.tag ? " on" : "")} aria-label="无" data-tag="none" onClick={() => { close(); store.patchGen(node.id, { tag: undefined, pinned: false }, { history: true }); }} />
    {NODE_TAG.map(([k, c]) => <button key={k} className={"sw" + (g!.tag === k ? " on" : "")} style={{ background: c }} aria-label={k} onClick={() => { close(); store.patchGen(node.id, g!.tag === k ? { tag: undefined, pinned: false } : { tag: k, pinned: true }, { history: true }); }} />)}
  </div>, "up", "left", "pop-sw")} />;
  /** 存进桌面资产库（与右键「存入资产库」同一条路径）；没有桌面后端时只能在本画布收藏，提示里如实说明 */
  const saveToLibrary = (el: HTMLElement) => {
    if (store.backend.kind !== "bridge") { store.patchGen(node.id, { fav: true }); store.toast(`「${g!.title}」已收藏到本画布（资产库只在桌面版里可用）`); return; }
    const r = el.getBoundingClientRect(); void saveNodeToLibrary(ctl, node, { x: r.left, y: r.bottom + 6 });
  };
  const edit = (k: string, el: Element) => window.dispatchEvent(new CustomEvent("cn:editor", { detail: { kind: k, id: node.id, anchor: el } }));
  // 草稿两段式：只有 caps 声明 draft 的模型才有入口；草稿任务 id 来自返回体，出成片时只发它 + 目标档位
  const draftModel = node.kind === "video" ? store.modelOf(node) : undefined;
  const draftTaskId = node.kind === "video" ? String(out?.draftTaskId || "").trim() : "";
  const draftFinals = draftFinalResolutions(draftModel);
  const finalRunning = running && !!(g?.params as VideoParams | undefined)?.draftTaskId;
  let items: React.ReactElement[] = [];
  /** 停止键：超出 10 秒 / 已提交上游时置灰（data-stop-locked），仍可点——点了用 toast 说明为什么不退款 */
  const stopTip = stop.allowed ? "停止生成" : stop.reason;
  const stopBtn = <FloatMenuButton key="stop" icon="x" label="停止" title={stopTip} data={{ "data-tb": "stop", "data-tip": stopTip, ...(stop.allowed ? {} : { "data-stop-locked": "1", "aria-disabled": "true" }) }} onClick={() => stopNode(store, node.id)} />;
  // 拆分出来的图片层：有 ocrText 可直接转文字；没有的也放按钮，点了先单独识别一次（识别失败会 toast）
  const layerTextMeta = node.kind === "image" ? layerMetaOf(node) : null;
  const layerTextIsMixed = layerTextMixed(layerTextMeta);
  const layerTextTip = layerTextMeta && layerTextMeta.type === "image"
    ? (layerTextMeta.ocrText
      ? (layerTextIsMixed ? "转成文字：会去掉这一层的底色块" : "转成文字：把这一层变成可双击改字的文字层")
      : "转成文字：对这一层单独识别一次文字（只按这一次 chat 计费）")
    : "";
  const layerTextBtn = layerTextMeta && layerTextMeta.type === "image"
    ? <FloatMenuButton key="layertotext" icon="text" label={layerTextBusy ? "识别中…" : "转成文字"} title={layerTextBusy ? "正在识别这一层的文字…" : layerTextTip} disabled={layerTextBusy} data={{ "data-tb": "layertotext", "data-tip": layerTextTip, ...(layerTextBusy ? { "data-busy": "1" } : {}) }} onClick={() => { if (!layerTextBusy) void convertLayerImageToText(store, node.id); }} />
    : null;
  // 生成中：视频节点参数条全禁用，工具条里只有「截帧」还能用（对齐 TapNow）；其它类型保持只有「停止」
  if (running) items = node.kind === "video"
    ? [B("frame", "frame", "截帧（快捷键 1）", "截帧"), <span key="e" className="est" data-running="1" {...(finalRunning ? { "data-final": "1" } : {})}>{finalRunning ? "成片生成中" : "生成中"}</span>, stopBtn]
    : [<span key="e" className="est" data-running="1">{finalRunning ? "成片生成中" : "生成中"}</span>, stopBtn];
  // 图片工具条：局部重绘 / 调色 / 无损改图 / 拆分图层 + 更多；裁剪 / 旋转、涂鸦（文字 / 马赛克）、多角度、重打光、白膜、
  // 快速切分、扩图 / 擦除 / 标注 / 抠图 / 旋转 / 增强 / 调整像素都在「更多」里（registry.tsx MoreMenu，
  // 和条上按钮走同一套 openEditor / setEd 路由；2.0.08 收窄时漏过裁剪、涂鸦，已补回）。
  // 拆分图层提到第一层：点了直接自动拆（startAutoSplit）；「更多」里只剩「自定义拆分」，自动拆分不再有第二个入口。
  else if (node.kind === "image") items = [B("mask", "brush", "局部重绘"), B("adjust", "palette", "调色"), B("lossless", "edit", "无损改图"),
    // 「拆分图层」：积分模式显示「拆分 · 约 N 积分」，自带 Key 只显示「拆分」；quote 不可用时置灰、悬停说原因
    <FloatMenuButton key="layersplit" icon="layers" label={splitPriceLabel(splitQuote)} title={splitOK ? splitTitle(splitQuote, "拆分图层") : splitReason(splitQuote)}
      disabled={!splitOK} data={{ "data-tb": "layersplit", "data-tip": splitOK ? splitTitle(splitQuote, "拆分图层") : splitReason(splitQuote), "data-price": splitPriceLabel(splitQuote) }}
      onClick={() => { if (!splitOK) return; void splitWithFirstRun(store, node.id, () => startAutoSplit(store, node.id)); }} />,
    ...(layerTextBtn ? [layerTextBtn] : []),
    B("more", "more", "更多"), B("parse", "wand", "解析：反推画面的提示词，自动生成一个文本节点", "解析", () => void parseMedia(ctl, node)), <span key="s" className="vsep" />, tagBtn(), B("lib", "libadd", "保存到素材库", "", (el) => saveToLibrary(el)), B("dl", "download", "下载", "", () => void download(node, store)), ...(rerunBtn ? [rerunBtn] : []), B("full", "expand", "全屏查看", "", () => window.dispatchEvent(new CustomEvent("cn:lightbox", { detail: node.id })))];
  else if (node.kind === "text") items = [bgBtn(), tagBtn(), <span key="s" className="vsep" />, B("copy", "copy", "复制全部", "", async () => { try { await navigator.clipboard.writeText(textOf(node)); store.toast("已复制全部内容"); } catch { store.toast("剪贴板不可用"); } }), B("lib", "libadd", "保存到素材库", "", (el) => { const r = el.getBoundingClientRect(); void saveNodeToLibrary(ctl, node, { x: r.left, y: r.bottom + 6 }); }), B("full", "expand", "全屏编辑", "", () => window.dispatchEvent(new CustomEvent("cn:textdoc", { detail: node.id })))];
  else if (node.kind === "video" && out) items = [
    // TapNow 视频工具栏：修剪 / 智能切镜 / AI 编辑（替换·移除·续写·重拍）/ 截帧 / 更多 ┃ 标签 ┃ 保存素材库 / 下载 / 全屏
    // 草稿模式出的低清版本最前面多一个「出成片」
    ...(segRetakeOf(node) ? [B("segreplace", "upload", "用这一版替换原视频：原节点多一个版本（可切回），用到它的剪辑时间线跟着换", "替换原视频", () => replaceSourceWithTake(store, node.id))] : []),
    ...(out.draft ? [B("final", "sparkle", draftTaskId && draftFinals.length
      ? `草稿出成片：只发草稿任务 id + 目标档位（${draftFinals.join(" / ")}）；草稿 3 天内有效，可多次出`
      : "按最高清晰度重新生成成片", "出成片", (el) => openDraftFinal(store, node, el, draftTaskId, draftFinals))] : []),
    B("trim", "scissors", "修剪：把使用区间裁成新视频节点", "", () => void trimToNode(store, node)),
    B("smartclip", "split", "智能切镜：按镜头拆成多个节点", "", () => void smartClip(store, node)),
    B("segretake", "camera", "片段重拍：截出要改的片段重新生成，结果放在右边的新节点", "片段重拍", () => { createSegRetake(ctl, node); }),
    <FloatMenuButton key="vai" icon="wand" label="AI 编辑" title="AI 编辑：替换 / 移除 / 续写 / 重拍" data={{ "data-tb": "vai", "data-tip": "AI 编辑：替换 / 移除 / 续写 / 重拍" }} onClick={(e) => videoAiMenu(store, node, e.currentTarget)} />,
    B("frame", "frame", "截帧（快捷键 1）", "截帧"),
    B("parse", "wand", "解析：把视频拆成分镜表（每镜首帧、景别、运镜…），放在右边并连线", "解析", () => void parseMedia(ctl, node)),
    <FloatMenuButton key="vmore" icon="more" label="更多" title="更多" data={{ "data-tb": "vmore", "data-tip": "更多" }} onClick={(e) => videoMore(ctl, node, e.currentTarget)} />,
    <span key="s1" className="vsep" />, tagBtn(), <span key="s2" className="vsep" />,
    B("lib", "libadd", "保存到素材库", "", (el) => saveToLibrary(el)),
    B("dl", "download", "下载", "", () => void download(node, store)),
    ...(rerunBtn ? [rerunBtn] : []),
    B("full", "expand", "全屏播放", "", () => window.dispatchEvent(new CustomEvent("cn:lightbox", { detail: node.id }))),
  ];
  // TapNow 音频结果：颜色标记 ┃ 保存素材库 / 下载
  else if (node.kind === "audio" && out) items = [tagBtn(), <span key="s" className="vsep" />, B("lib", "libadd", "保存到素材库", "", (el) => saveToLibrary(el)), B("dl", "download", "下载", "", () => void download(node, store))];
  // 多维表格：文件类操作（复制 / 导入 / 全屏）放顶部浮条，表内编辑（加行加列 / 分镜出片）留在节点底部 .tfoot。
  // 复制与导入走自定义事件交回 TableNodeBody，那里才有 CsvImportDialog 和 csvFromTable。
  else if (node.kind === "table" && isScriptNode(node)) {
    const script = scriptOf(node); const filled = script.shots.length > 0;
    // 空态只保留节点里的三个入口；出图 / 配置视频 / 导出等无内容可用的动作不出现
    items = filled ? [
      <FloatMenuButton key="script-edit" icon="expand" label="编辑脚本" title="打开全屏脚本编辑器（确认镜头 → 准备资产 → 合成提示词）" data={{ "data-tb": "script-edit", "data-tip": "编辑脚本" }} onClick={() => window.dispatchEvent(new CustomEvent("cn:scriptdoc", { detail: { id: node.id } }))} />,
      <FloatMenuButton key="script-regen" icon="redo" label="重新生成" title="打开输入面板重新生成分镜（旧稿先预览差异再确认替换；可选手写保留草稿）" data={{ "data-tb": "script-regen", "data-tip": "重新生成" }} onClick={() => { store.setUI({ sel: new Set([node.id]) }); window.setTimeout(() => window.dispatchEvent(new CustomEvent("cn:script-focus", { detail: { id: node.id, entry: script.entry === "character" ? "character" : "script" } })), 40); }} />,
      <FloatMenuButton key="script-image" icon="image" label="配置分镜图" title="选择镜头并连接 / 复用图片节点，先看任务预览；不提交模型请求" data={{ "data-tb": "script-image", "data-tip": "配置分镜图" }} onClick={() => openScriptConfigure(ctl, node.id, "image", script.shots.map((s) => s.id))} />,
      <FloatMenuButton key="script-video" icon="video" label="配置视频" title="选择镜头并连接 / 复用视频节点，核对首帧、动态词、时长与比例" data={{ "data-tb": "script-video", "data-tip": "配置视频" }} onClick={() => openScriptConfigure(ctl, node.id, "video", script.shots.map((s) => s.id))} />,
      <FloatMenuButton key="script-export" icon="download" label="导出脚本" title="导出为 CSV（复用现有 CSV 规则，保留中文、多行与引号）" data={{ "data-tb": "script-export", "data-tip": "导出脚本" }} onClick={() => exportScriptCsv(store, node.id)} />,
    ] : [];
  }
  else if (node.kind === "table") {
    const gens = downstreamGens(store.state.doc, node.id);
    const imgs = gens.filter((g) => g.kind === "image");
    const vids = gens.filter((g) => g.kind === "video");
    const taskLabel = imgs.length ? (imgs.length === 1 ? "查看图片任务" : "查看任务") : vids.length ? "查看视频任务" : "连接生成节点";
    const srcNode = tableOf(node).sourceId ? store.state.doc.nodes.find((n) => n.id === tableOf(node).sourceId) : undefined;
    const sb = isStoryboardTable(store.state.doc, node);
    const taskMenu = (anchor: Element) => openPop(anchor, (close) => <>
      <div className="mh">{gens.length ? "生成节点" : "连接生成节点"}</div>
      {gens.map((g) => <button key={g.id} className="mi" data-open-task={g.id} onClick={() => { close(); openTaskPanel(ctl, g.id); }}><Icon name={g.kind === "image" ? "image" : "video"} size="s" /><span>{g.kind === "image" ? "查看图片任务" : "查看视频任务"}<span className="d">{genOf(g).title}</span></span></button>)}
      {!imgs.length ? <button className="mi" data-connect-gen="image" onClick={() => { close(); createDownstreamGen(ctl, node.id, "image"); }}><Icon name="image" size="s" /><span>连接图片节点<span className="d">新建图片节点并连到这张表，可撤销</span></span></button> : null}
      {!vids.length ? <button className="mi" data-connect-gen="video" onClick={() => { close(); createDownstreamGen(ctl, node.id, "video"); }}><Icon name="video" size="s" /><span>连接视频节点<span className="d">新建视频节点并连到这张表，可撤销</span></span></button> : null}
    </>, "down", "left");
    const moreMenu = (anchor: Element) => openPop(anchor, (close) => <>
      <div className="mh">表格更多</div>
      <button className="mi" data-act="table-csv-copy" onClick={() => { close(); window.dispatchEvent(new CustomEvent("cn:tablecsv", { detail: { id: node.id, action: "copy" } })); }}><Icon name="copy" size="s" /><span>复制 CSV<span className="d">不含输入通道列，第一行是列名</span></span></button>
      <button className="mi" data-act="table-csv-import" onClick={() => { close(); window.dispatchEvent(new CustomEvent("cn:tablecsv", { detail: { id: node.id, action: "import" } })); }}><Icon name="upload" size="s" /><span>导入 CSV / TSV<span className="d">替换整张表，保留标题、通道模式和列用途</span></span></button>
      {!sb ? <button className="mi" data-act="storyboard-flow" onClick={() => { close(); storyboardPipeline(store, node.id); }}><Icon name="video" size="s" /><span>分镜出片<span className="d">会补首帧 / 尾帧列并接出首帧图、分镜视频节点</span></span></button> : null}
      {srcNode ? <button className="mi" data-act="table-locate-source" onClick={() => { close(); ctl.focusNode(srcNode.id); }}><Icon name="pin" size="s" /><span>定位来源<span className="d">{genOf(srcNode).title}</span></span></button> : null}
    </>, "down", "left");
    items = [
      <FloatMenuButton key="table-task" icon={imgs.length ? "image" : vids.length ? "video" : "link"} label={taskLabel} title={`${taskLabel}：已有下游直达原有批量设置；没有下游时再选择新建并连线`} data={{ "data-tb": "table-task", "data-tip": taskLabel }} onClick={(e) => taskMenu(e.currentTarget)} />,
      <FloatMenuButton key="table-review" icon="fit" label="审查" title="审查这张表：通道 / 模式 / 行数 / 输入编号 / 空行 / 下游模型参考图上限 / 批量失败行（只读检查，不发请求）" data={{ "data-tb": "table-review", "data-tip": "审查这张表" }} onClick={() => window.dispatchEvent(new CustomEvent("cn:tablereview", { detail: node.id }))} />,
      ...(sb ? [<FloatMenuButton key="storyboard-flow" icon="video" label="分镜出片" title="接出「首帧图」和「分镜视频」两个节点：先逐行出首帧并填回表格，再逐行出视频" data={{ "data-tb": "storyboard-flow", "data-tip": "分镜出片" }} onClick={() => storyboardPipeline(store, node.id)} />] : []),
      <FloatMenuButton key="table-more" icon="more" label="更多" title="更多：CSV 复制 / 导入、分镜出片、定位来源" data={{ "data-tb": "table-more", "data-tip": "更多" }} onClick={(e) => moreMenu(e.currentTarget)} />,
      // 解析出来的分镜表（连着原视频）：再多两颗「重新解析」「定位原视频」
      ...(() => {
        const src = sourceVideoOf(store, node.id);
        return src ? [<span key="s2" className="vsep" />,
          B("reparse", "redo", "重新解析：按当前解析设置再解析一次原视频，生成一张新表", "重新解析", () => void parseMedia(ctl, src)),
          B("locate-src", "link", "定位原视频", "定位原视频", () => ctl.focusNode(src.id))] : [];
      })(),
    ];
  }
  if (panelToggleItem && pres.mode !== 'hidden' && pres.compact) items.push(panelToggleItem);
  else if (panelToggleItem && pres.mode === 'hidden') items.push(panelToggleItem);
  else if (panelToggleItem) items.push(panelToggleItem);
  if (!items.length) return null;
  // 位置仍由 SelectionUI 用屏幕坐标算（pos.tb），这里只换外观/动效；
  // #ntb 在 .cn-root 层、不在画布 world 缩放下，所以显式 scale:1（别被 --zinv 放大）
  return <FloatMenuBar id="ntb" ref={refEl} show compensate className="float enter" style={{ ...style, scale: 1 }} onPointerDown={(e) => e.stopPropagation()}>{items}</FloatMenuBar>;
}

/**
 * 「出成片」入口：草稿任务完成后列 caps 声明的成片档（1080p / 4k），选中就新建一个成片节点，
 * 请求只发草稿任务 id + 目标档位；原草稿与它的结果保留，同一草稿可反复出片（各自独立计费）。
 */
function openDraftFinal(store: CanvasStore, node: CanvasNode, anchor: Element, draftTaskId: string, finals: string[]) {
  const m = store.modelOf(node);
  if (!draftSupported(m)) { void draftToFinal(store, node); return; }
  if (!draftTaskId || !finals.length) {
    store.toast(draftTaskId ? "该模型没有声明成片档位，暂时出不了成片（以服务端能力为准）" : "这个草稿没拿到草稿任务 id（旧版草稿）：只能按最高清晰度重新生成", 5600);
    void draftToFinal(store, node);
    return;
  }
  const days = draftExpiresDays(m);
  openPop(anchor, (close) => <>
    <div className="mh">出成片 · {m?.name || "草稿"}</div>
    {finals.map((res) => <button key={res} className="mi" data-draft-final={res} onClick={() => { close(); void draftToFinalTask(store, node, draftTaskId, res); }}>
      <span className="ic"><Icon name="sparkle" size="s" /></span>
      <span>{res}<span className="d">{res === "4k" ? "4K 通道需已开通；不支持时改用 1080p 重试" : "默认成片档"}</span></span>
      <span className="k">{res}</span>
    </button>)}
    <div className="mh">{days ? "草稿 " + days + " 天内有效" : "草稿在有效期内"} · 每次出成片是独立任务、分别计费，可重复出</div>
  </>, "down", "left");
}

/* ---------------- 生成面板 ---------------- */
/** 生成面板：选中生成节点时浮在节点下方；剪辑时间线的「片段重拍」也直接复用它（同一个编辑器） */
export function GenPanel({ node, runOpts, beforeSend }: { node: CanvasNode; /** 剪辑时间线「重拍」：图片 / 音频片段要在来源节点上原地出新版本（inPlace），不能分流到旁边的结果节点 */ runOpts?: RunOpts; /** 点生成前的检查：返回 false 就不发（时间线片段重拍：截了片段却没写改法） */ beforeSend?: () => boolean }) {
  // 拆分占位节点没有生成入口：不渲染提示词条 / 发送键，只留节点上的重试 / 关闭
  if (splitPlaceholderOf(node)) return null;
  const ctl = useCtl(); const store = ctl.store;
  const presentation = usePanelPresentation();
  const doc = useS((s) => s.doc); const run = useS((s) => s.runtime[node.id]); const pick = useS((s) => s.ui.pick); useS((s) => s.models);
  /** 停止能不能点（10 秒内 + 未提交上游）：三处入口共用同一份判定，置灰时 hover / 点击都给原因 */
  const stop = stopGate(run);
  useStopClock(!!run);
  const kind = node.kind as GenKind; const g = genOf(node); const m = store.modelOf(node); const p = g.params;
  const allIns = inputsOf(doc, node.id); const unm = unmentionedInputs(node, allIns);
  const ins = allIns.filter((x) => x.node.kind !== "table"); const tables = allIns.filter((x) => x.node.kind === "table");
  const { roles, ignored } = rolesFor(kind, p, m, ins);
  /**
   * 分组 / 堆叠真正发送前会被 expandGroupInputs 展开成成员；顶层 rolesFor 只认图片等 kind，
   * 会把它一律算 ignored。显示上按展开后的成员重算：只要还有一个成员能发，
   * 已 @ 的分组 / 堆叠缩略图就不能被画暗（.ignored 的 opacity 在深浅色主题下一样）。
   */
  const groupedIgnored = (() => {
    if (!ins.some((x) => x.node.kind === "group")) return null;
    const exp = expandGroupInputs(doc, ins);
    const expIgnored = rolesFor(kind, p, m, exp).ignored;
    const byEdge = new Map<string, boolean>();
    for (const x of ins) if (x.node.kind === "group") {
      const ids = exp.filter((e) => e.edge.id.startsWith(x.edge.id + ":")).map((e) => e.edge.id);
      byEdge.set(x.edge.id, ids.length === 0 || ids.every((id) => expIgnored.has(id)));
    }
    return byEdge;
  })();
  const displayIgnored = (x: InputRef) => (x.node.kind === "group" && groupedIgnored ? groupedIgnored.get(x.edge.id) === true : ignored.has(x.edge.id));
  const imgIns = ins.filter((x) => x.node.kind === "image");
  const originalSource = useSourceBox(node, kind);
  // 原图比例：量到源图尺寸就记进 params.sourceSize（图片是请求要发的显式 WxH，视频只当比例备忘），
  // 节点摆正由 store 的比例不变量处理；比例没变不会重摆，用户拖过的尺寸不会被弹回去
  const ratioMemo = p as RatioParams;
  const originalMemo = ratioMemo.sourceSize || "";
  useEffect(() => {
    if (kind !== "image" && kind !== "video") return;
    if (!isAdaptiveRatio(ratioMemo.ratio)) return;
    const size = sourceSizeForTier(originalSource, kind === "image" ? (p as ImageParams).size : "1K");
    if (size && size !== originalMemo) store.patchGen(node.id, (gg) => ({ params: { ...gg.params, sourceSize: size } }));
  }, [kind, node.id, p, originalSource, ratioMemo.ratio, originalMemo]);
  const optsRef = useRef<HTMLDivElement>(null); const [fit, setFit] = useState(true);
  useLayoutEffect(() => { const o = optsRef.current; if (o) setFit(o.scrollWidth <= o.clientWidth + 1); });
  const [draft, setDraft] = useState(g.prompt); const lastId = useRef(node.id);
  /** 节点编辑器展开：同一份 UI 经 portal 进 .cn-root 的 PromptExpandShell，原 #gp 不再渲染表单 */
  const [expanded, setExpanded] = useState(false);
  /** 批量任务结算后，空白的整批提示词区默认收起为一行入口（草稿不丢，点击可展开） */
  const [promptOpen, setPromptOpen] = useState(false);
  useEffect(() => { setPromptOpen(false); }, [node.id]);
  const batchJournal = batchOf(node).journal;
  const batchSettled = !run && !!tables.length && !!batchJournal && (batchJournal.rows.length === 0 || batchJournal.rows.every((r) => r.status === "completed" || r.status === "failed"));
  const promptCollapsed = batchSettled && !draft.trim() && !promptOpen;
  const collapsedPromptRow = <div className="gp-prompt-collapsed" data-prompt-collapsed><button type="button" className="linkbtn" data-prompt-expand onClick={() => setPromptOpen(true)}><Icon name="pencil" size="xs" />添加提示词</button><span>本次任务已按镜头 / 行内提示词生成，此处可追加整批补充说明</span></div>;
  const expandBtnRef = useRef<HTMLButtonElement>(null);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const copiedTimer = useRef(0);
  /** 缩略图直接操作提示词里的引用胶囊 */
  const edRef = useRef<PromptEditorHandle>(null);
  /** 视频顶栏缩略图条：超过 10 张只露 10 张全图 + 第 11 张半张，其余靠横向滑动 */
  const stripRef = useRef<HTMLDivElement>(null);
  const [stripFade, setStripFade] = useState({ left: false, right: false });
  const syncStripFade = () => {
    const el = stripRef.current; if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollWidth - el.clientWidth - el.scrollLeft > 1;
    setStripFade((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  };
  useLayoutEffect(() => { syncStripFade(); });
  useEffect(() => {
    const el = stripRef.current; if (!el) return;
    const ro = new ResizeObserver(syncStripFade); ro.observe(el);
    // 鼠标纵向滚轮也换算成横向滑动（触控板左右滑走原生滚动）
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY) || el.scrollWidth <= el.clientWidth) return;
      if (!e.deltaY) return;
      e.preventDefault(); el.scrollLeft += e.deltaY;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => { ro.disconnect(); el.removeEventListener("wheel", onWheel); };
  }, [kind, expanded]); // 展开态换 portal 后缩略图条会重建，滚动监听 / RO 要跟着挂到新元素上
  /** 每个上游在 draft 里被整节点 @ 了几次（@{id#段落} 不算）；只用于提示文案，不参与插入判断 */
  const refCounts = useMemo(() => {
    const map = new Map<string, number>();
    parseMentions(draft).forEach((m) => { if (!m.section) map.set(m.id, (map.get(m.id) || 0) + 1); });
    return map;
  }, [draft]);
  /** 鼠标停在哪个输入缩略图上：上方浮出它的完整预览（分组 / 堆叠列出全部成员）；按下拖动时收起 */
  const [peek, setPeek] = useState<{ id: string; el: HTMLElement } | null>(null);
  const peekTimer = useRef(0);
  const peekOn = (id: string, el: HTMLElement) => { window.clearTimeout(peekTimer.current); peekTimer.current = window.setTimeout(() => setPeek({ id, el }), 220); };
  const peekOff = () => { window.clearTimeout(peekTimer.current); setPeek(null); };
  useEffect(() => () => window.clearTimeout(peekTimer.current), []);
  const peekNode = peek && peek.el.isConnected ? doc.nodes.find((n) => n.id === peek.id) : undefined;
  const peekView = peekNode && peek ? <InputPeek node={peekNode} nodes={doc.nodes} anchor={peek.el} /> : null;
  /** 风格 / 摄影机：自己管浮层（不进全局 popover 栈），这样 enter/exit 150ms 能按 SPEC 走完整；锚点取自 chip */
  const [camOpen, setCamOpen] = useState(false); const camRef = useRef<HTMLButtonElement>(null);
  const [styleOpen, setStyleOpen] = useState(false); const styleRef = useRef<HTMLButtonElement>(null);
  const openCamera = () => {
    const cam = (genOf(store.node(node.id)!).params as ImageParams).camera;
    if (!cam || !cam.on) store.patchGen(node.id, (gg) => ({ params: { ...gg.params, camera: { ...DEFAULT_CAMERA, on: true } } }));
    setCamOpen(true);
  };
  const clearCamera = () => store.patchGen(node.id, (gg) => ({ params: { ...gg.params, camera: { ...DEFAULT_CAMERA, on: false } } }));

  useEffect(() => { if (lastId.current !== node.id || document.activeElement?.id !== "gpPrompt") { setDraft(g.prompt); lastId.current = node.id; } }, [g.prompt, node.id]);
  // 视频结果快捷键（对齐 TapNow）：1 截帧 / 2 首帧 / 3 尾帧；正在输入时不抢键
  useEffect(() => {
    if (kind !== "video") return;
    const on = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const tag = (target?.tagName || "").toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || target?.isContentEditable) return;
      if (e.key !== "1" && e.key !== "2" && e.key !== "3") return;
      const live = store.node(node.id);
      if (!live || !outOf(live)) return;
      e.preventDefault();
      window.dispatchEvent(new CustomEvent("cn:editor", { detail: { kind: e.key === "1" ? "frame" : e.key === "2" ? "firstframe" : "lastframe", id: node.id } }));
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, [kind, node.id, store]);
  const commitPrompt = (v: string) => { const live = store.node(node.id); if (!live) return; if (v !== genOf(live).prompt) store.patchGen(node.id, { prompt: v }); };
  /** 编辑器每次改动：插入 @ 引用时立刻写回并切到引用模式（其余改动失焦时写回） */
  const onPrompt = (v: string, o?: { mention?: boolean }) => { setDraft(v); if (o?.mention) store.patchGen(node.id, { prompt: v, refMode: "mention" }); };
  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);
  /** 展开态右上角「复制」：把 @ 引用还原成可读的 @节点名再写剪贴板，1.5s 内切勾 */
  const copyPrompt = async () => {
    if (!draft.trim()) { store.toast("提示词为空，暂无可复制内容"); return; }
    try {
      await navigator.clipboard.writeText(plainPrompt(draft, doc));
      store.toast("已复制提示词");
      setCopiedPrompt(true);
      window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopiedPrompt(false), 1500);
    } catch { store.toast("剪贴板不可用"); }
  };
  /** 收起展开弹层：写回草稿、关掉二级浮层、回到原面板，并把焦点还给展开按钮 */
  const closeExpanded = () => {
    commitPrompt(draft);
    closePop();
    setCamOpen(false);
    setStyleOpen(false);
    setExpanded(false);
    requestAnimationFrame(() => {
      const btn = expandBtnRef.current;
      if (btn && btn.isConnected) btn.focus({ preventScroll: true });
    });
  };
  // 切换选中节点 / 节点被删除：自动退出展开态（不抢焦点）
  useEffect(() => { setExpanded(false); }, [node.id]);
  useEffect(() => {
    if (!expanded || doc.nodes.some((n) => n.id === node.id)) return;
    setExpanded(false);
  }, [doc, expanded, node.id]);
  /** 展开态把同一份 UI 经独立 portal 挂进 .cn-root；未展开留在原 #gp 里 */
  const wrapPanel = (ui: React.ReactNode, video: boolean) => (
    <NodePanelPortal expanded={expanded} video={video} camOpen={camOpen} styleOpen={styleOpen} onClose={closeExpanded}>{ui}</NodePanelPortal>
  );

  const warns: string[] = [];
  if (!m) warns.push(`还没有可用的${TYPE_LABEL[kind]}模型，请在 设置 › 模型 里添加。`);
  if (m && kind === "image" && imgIns.length && !m.i2i) warns.push(`${m.name} 不支持参考图，${imgIns.length} 张图片输入不会发送。`);
  else if (m && kind === "image" && imgIns.length > (m.maxRefs || 0)) warns.push(m.refsInferred
    ? `${m.name} 的参考图上限服务商没有声明（按名字估 ${m.maxRefs} 张）：本次按最保守的 ${m.maxRefs} 张发送，超出部分不会带。`
    : `${m.name} 最多接收 ${m.maxRefs} 张参考图，按连线顺序只发送前 ${m.maxRefs} 张。`);
  if (m && kind === "text" && imgIns.length && m.vision === false) warns.push(`${m.name} 不读图片，${imgIns.length} 张图片输入会被忽略。`);
  if (kind === "video") { const vp = p as VideoParams; if (["视频编辑", "视频延长", "参考视频生视频"].includes(vp.mode) && !ins.some((x) => x.node.kind === "video") && !tables.length && !(m && mentionedIds(g.prompt).has(node.id) && selfInputRole(kind, p, m, imgIns.length))) warns.push(`「${vp.mode}」需要连入一段视频。`); if (imgIns.length && vp.mode === "文生视频") warns.push("当前是文生视频，图片输入不会发送。切到「首帧」可以用上第 1 张图。"); if (m?.mjVideo && !imgIns.length) warns.push("Midjourney 图生视频需要一张首帧图：把一张图片连到「首帧」（文档不支持文生视频）。"); }
  // 音频节点的输入现在会带一条「来源」连线（媒体节点再生成时自己也是输入），但音频模型还不收音频 / 图片参考
  if (kind === "audio" && ins.some((x) => x.node.kind !== "text" && x.node.kind !== "table")) warns.push("音频模型还不支持把音频 / 图片输入当参考：这条连线只表示来源，不会随请求发送。");
  // 视频参考图上限：只认 caps 的 ref_max；没声明时给保守值并明确说「未声明」，不能把按名字猜的 2 张说成已验证
  if (kind === "video" && m) {
    const vpRef = p as VideoParams;
    const refCap = Math.floor(Number(m.imageRefMax ?? m.maxRefs ?? 0)) || 0;
    if (vpRef.mode === "参考生视频" && imgIns.length > refCap && refCap > 0) {
      warns.push(m.refsInferred
        ? `${m.name} 没有声明参考图上限（按保守值 ${refCap} 张）：当前方式最多接收 ${refCap} 张，超出的 ${imgIns.length - refCap} 张不会发送。`
        : `当前方式最多接收 ${refCap} 张参考图，超出的 ${imgIns.length - refCap} 张不会发送。`);
    } else if (vpRef.mode === "参考生视频" && m.refsInferred && imgIns.length) {
      warns.push(`参考图上限未校验（服务商未声明），面板按保守值 ${refCap} 张发送；实际以服务端为准。`);
    } else if (vpRef.mode === "首帧" && imgIns.length > 1) {
      warns.push("「首帧」方式只用第 1 张图，其余参考图不会发送；要发多张请切到「参考生视频」。");
    } else if (vpRef.mode === "首尾帧" && imgIns.length > 2) {
      warns.push("「首尾帧」方式只用前 2 张图，其余参考图不会发送。");
    }
  }
  // openai-video-proxy：后端只转提示词 + 画幅 + 参考图，其它参数一律被忽略，面板据此隐藏
  if (kind === "image" && m?.imageRequestMode === "openai-video-proxy") warns.push("当前平台生图走 openai-video-proxy 代理：只发送提示词 + 画幅 + 参考图（≤6 张），质量 / 背景 / 输出格式 / 风格 / 摄影机 / 联网 / 张数会被后端忽略，这些入口已隐藏。");
  // 提示词里 @ 了本节点，但当前模型 / 生成方式不收自己这条结果：说清楚，别让人以为发了
  if (m && (kind === "image" || kind === "video") && mentionedIds(g.prompt).has(node.id)) {
    const live = ins.filter((x) => !ignored.has(x.edge.id));
    if (!selfInputRole(kind, p, m, live.filter((x) => x.node.kind === "image").length)) {
      warns.push(kind === "video"
        ? `当前生成方式「${(p as VideoParams).mode}」不接受视频输入：@ 的本节点当前视频不会发送，切到「参考视频生视频」或「视频编辑」才行。`
        : `${m.name} 不支持参考图：提示词里 @ 的本节点当前结果不会发送。`);
    }
  }
  refsIn(g.prompt, ins).missing.forEach((r) => warns.push(`找不到引用「@${r}」：确认上游节点里有这一段。`));
  // 长图 webpage 模式的参考图必须走 image_with_roles，后端一律 400：这里先把话说清楚，别等扣费失败
  if (kind === "image" && String((p as ImageParams).skill || "").toLowerCase() === "webpage" && imgIns.length) {
    warns.push(`webpage（网页长图）暂不支持参考图，后端会直接报错：改成「电商长图」或去掉 ${imgIns.length} 张参考图。`);
  }

  const { account: cloudAccount } = useCloudAccount();
  const cloudBlockReason = cloudGenerationBlockReason(cloudAccount);
  const set = (patch: Partial<typeof p>) => store.patchGen(node.id, (gg) => ({ params: { ...gg.params, ...patch } as typeof p }));
  const send = (extra?: RunOpts) => {
    // 视频只连图、没有提示词：后端 422，前端先说清楚（表格批量有自己的行提示词，不拦）
    if (kind === "video" && !draft.trim() && !tables.length && !promptOnlyModel(m)) { store.toast("视频需要一句提示词"); return; }
    if (cloudBlockReason) { store.toast(cloudBlockReason); return; }
    // 同一节点的同一批任务正在跑：面板与底栏共用这一份拦截，不重复提交
    if (store.state.runtime[node.id]) { store.toast("这组任务正在生成，请等它结束或先停止", 3000); return; }
    commitPrompt(draft);
    if (beforeSend && !beforeSend()) return;
    if (segRetakeOf(node) && !segRetakeReady(store, node.id)) return;
    if (expanded && (!extra || (!extra.onlyKeys && !extra.allowFullRerun))) closeExpanded();
    runNode(store, node.id, { ...(runOpts || {}), ...(extra || {}) }).catch((err) => { console.error(err); store.toast("生成出错：" + (err instanceof Error ? err.message : String(err))); });
  };

  // 输入芯片拖动排序
  const chipDrag = useRef<{ moved: boolean } | null>(null);
  const onChipDown = (e: React.PointerEvent, edgeId: string, nodeId: string) => {
    if ((e.target as HTMLElement).closest("[data-rm]")) return;
    e.stopPropagation();
    const chip = e.currentTarget as HTMLElement;
    // 每次都把上一次挂在 DOM 上的拖动 / 松手回调清掉：右键的 pointerup 不能复用左键留下的回调
    chip.onpointerup = null; chip.onpointermove = null; chipDrag.current = null;
    if (e.button !== 0) return; // 右键交给 onContextMenu
    e.preventDefault(); // 不抢编辑器焦点：单击要按当前光标位置插入
    const box = chip.parentElement!; const chips = [...box.querySelectorAll<HTMLElement>(".chip-in")];
    const from = chips.indexOf(chip); const rects = chips.map((c) => c.getBoundingClientRect()); const step = rects.length > 1 ? rects[1].left - rects[0].left : 46;
    let moved = false, to = from; const sx = e.clientX; chip.setPointerCapture(e.pointerId); chipDrag.current = { moved: false };
    chip.onpointermove = (ev) => { const dx = ev.clientX - sx; if (!moved && Math.abs(dx) < 4) return; if (!moved) { moved = true; chipDrag.current!.moved = true; chip.classList.add("dragging"); chips.forEach((c) => c !== chip && c.classList.add("shift")); } chip.style.transform = `translateX(${dx}px) scale(1.06)`; to = clamp(Math.round(from + dx / step), 0, chips.length - 1); chips.forEach((c, i) => { if (c === chip) return; let off = 0; if (from < to && i > from && i <= to) off = -step; if (from > to && i < from && i >= to) off = step; c.style.transform = off ? `translateX(${off}px)` : ""; }); };
    chip.onpointerup = () => { chip.onpointerup = null; chip.onpointermove = null; chips.forEach((c) => { c.style.transform = ""; c.classList.remove("shift", "dragging"); }); if (!moved) { chipDrag.current = null; edRef.current?.insertMention(nodeId); return; } setTimeout(() => (chipDrag.current = null), 50); if (to !== from) { const list = allIns.map((x) => x.edge.id); const [it] = list.splice(from, 1); list.splice(to, 0, it); store.reorderInputs(node.id, list); afterInputsChanged(store, node.id); store.toast(`「${title(store.node(allIns[from].node.id)!)}」移到第 ${to + 1} 位`); } };
  };
  const chipMenu = (edgeId: string, anchor: Element) => {
    const x = allIns.find((y) => y.edge.id === edgeId)!; const i = allIns.indexOf(x); const src = x.node;
    const move = (d: number) => { const list = allIns.map((y) => y.edge.id); [list[i], list[i + d]] = [list[i + d], list[i]]; store.reorderInputs(node.id, list); afterInputsChanged(store, node.id); };
    openPop(anchor, (close) => <>
      <div className="mh">输入 {i + 1} · {title(src)}</div>
      <button className="mi" disabled={i === 0} onClick={() => { close(); move(-1); }}><Icon name="up" size="s" />前移一位</button>
      <button className="mi" disabled={i === allIns.length - 1} onClick={() => { close(); move(1); }}><Icon name="down" size="s" />后移一位</button>
      {mentionable(src) ? <button className="mi" data-k="mention" onClick={() => { close(); edRef.current?.insertMention(src.id); }}><Icon name="link" size="s" />在提示词里 @ 引用</button> : null}
      <button className="mi" onClick={() => { close(); if (expanded) closeExpanded(); ctl.focusNode(src.id); }}><Icon name="search" size="s" />在画布中定位</button>
      <button className="mi danger" onClick={() => { close(); store.removeEdge(edgeId); afterInputsChanged(store, node.id); }}><Icon name="x" size="s" />移除这个输入</button>
    </>);
  };
  /** 图片提示词里输入 /：快捷指令（TapNow Prompt shortcuts），↑↓ 选、↵ / Tab 确定、Esc 关 */
  const slashMenu = (ta: HTMLElement, current = draft, apply?: (v: string) => void) => {
    if (kind !== "image") return;
    const hasRef = ins.some((x) => x.node.kind === "image");
    const put = (sc: PromptShortcut) => {
      // 面板里直接改草稿；全屏弹窗里由它自己承接文本（apply），两边都写回节点
      const v = current.replace(/\/\s*$/, "") + sc.prompt; if (apply) apply(v); else { setDraft(v); commitPrompt(v); }
      if (sc.ratio && (!m?.ratios?.length || m.ratios.includes(sc.ratio))) set({ ratio: sc.ratio } as Partial<ImageParams>);
      if (sc.needRef && !hasRef) store.toast("这个指令要先连一张参考图");
      setTimeout(() => ta.focus(), 0);
    };
    openPop(ta, (close) => <SlashList onPick={(sc) => { close(); put(sc); }} onClose={() => { close(); ta.focus(); }} />);
  };
  const ph = segRetakeOf(node) ? SEG_RETAKE_PH : kind === "text" ? (g.manual ? "这是手写文本节点。写一条指令可以让模型改写它，或双击节点直接编辑" : (p as TextParams).output === "table" ? "描述要拆成哪些行、每行包含什么，上游文字和素材会一起发送" : (p as TextParams).output === "storyboard" ? "描述这条片子的内容，会拆成逐镜头的分镜表" : "写给模型的指令，输入 @ 引用上游节点") : kind === "video" ? "描述镜头运动、主体动作和氛围，输入 @ 引用上游节点" : kind === "audio" ? "描述想要的音乐或声音，输入 @ 引用上游节点" : "描述任何你想要生成的内容，输入 @ 引用上游节点";
  /** 有批量表的面板由批量摘要自己承担紧凑展示；普通文本 / 图片 / 视频 / 音频用一行摘要 + 展开入口 */
  const compactSimple = presentation.compact && !expanded && !tables.length;
  const commitAndExpand = () => { commitPrompt(draft); presentation.expandFull(); };
  const compactBar = compactSimple ? <div className="gp-compact-summary" data-panel-compact data-panel-kind={kind}>
    <Icon name={TYPE_ICON[kind] || "sparkle"} size="s" />
    <span className="gp-compact-title">{g.title || TYPE_LABEL[kind]}</span>
    <span className="gp-compact-meta" data-panel-compact-meta>{run ? `生成中${typeof run.progress === "number" ? " " + Math.round(run.progress * 100) + "%" : ""}` : g.err ? `失败：${String(g.err).replace(/\s+/g, " ").slice(0, 36)}` : outOf(node) ? "已有结果" : "待生成"}{draft.trim() ? ` · ${draft.trim().replace(/\s+/g, " ").slice(0, 28)}` : ""}</span>
    {run ? <span className="bp-mini-progress" aria-hidden="true"><i style={{ width: `${Math.round((run.progress || 0) * 100)}%` }} /></span> : null}
    <span className="sp" />
    <button type="button" className="linkbtn gp-compact-expand" data-panel-expand title="展开编辑器" onClick={commitAndExpand}><Icon name="expand" size="xs" />展开编辑器</button>
  </div> : null;

  // 视频编辑器：TapNow 排法 —— 顶部参考缩略图（首帧/尾帧）+ 交换 + 「+」，下面提示词；
  // 底部一行左边「模型 · 生成方式 · 比例 · 清晰度 · 时长」文字值，右边 次数 + 圆形发送；音频收成行首图标。
  if (kind === "video") {
    const vp = p as VideoParams; const busy = !!run;
    /** 只出提示词的模型（Context-IR）：不给视频参数，改成一行说明 */
    const promptOnly = promptOnlyModel(m);
    const imgs = ins.filter((x) => x.node.kind === "image");
    // MJ 图生视频：上游只有 image_to_video，但 caps 声明 supports_end_frame 时也给尾帧入口
    // （第 2 张图按 last_frame 发 end_url，后端自动升级 start_end_* 档位）
    const mjVideo = m?.mjVideo || null;
    const hasLast = (m?.modes || []).includes("首尾帧") || mjVideo?.supportsEndFrame === true;
    // 比例 / 时长 / 次数：caps 没声明对应档位就不渲染那一项（不显示假值，也不发空字段）
    const vRatioOptions = videoRatioOptions(m, vp.mode);
    const hasDurationTiers = (m?.durs || []).length > 0;
    const timesChoices = (m?.times || []).map(Number).filter((n) => Number.isFinite(n) && n > 1);
    // 首/尾帧只放模式真正指定成帧的图片（rolesFor 按生成方式给角色）；其它连进来的图片和视频
    // 都当作普通输入，在首尾帧旁边以缩略图列出，不再顶替帧位。
    const first = imgs.find((x) => roles.get(x.edge.id) === "first_frame");
    const last = imgs.find((x) => roles.get(x.edge.id) === "last_frame");
    const frameIds = new Set([first?.edge.id, last?.edge.id].filter(Boolean) as string[]);
    const others = ins.filter((x) => !frameIds.has(x.edge.id));
    const dropRef = (x: typeof imgs[number]) => { store.removeEdge(x.edge.id); afterInputsChanged(store, node.id); store.toast(`已移除「${title(x.node)}」`); };
    /** 视频「其它输入」：左键点缩略图 = 插入 / 重复插入 @ 引用，原来的定位 / 移除改到右键菜单 */
    const inputMenu = (x: InputRef, anchor: Element) => openPop(anchor, (close) => <>
      <div className="mh">{title(x.node)}</div>
      <button className="mi" onClick={() => { close(); if (expanded) closeExpanded(); ctl.focusNode(x.node.id); }}><Icon name="search" size="s" />在画布中定位</button>
      <button className="mi danger" onClick={() => { close(); store.removeEdge(x.edge.id); afterInputsChanged(store, node.id); store.toast(`已移除输入「${title(x.node)}」`); }}><Icon name="x" size="s" />移除这个输入</button>
    </>, "down", "left");
    const addMenu = (anchor: Element) => openPop(anchor, (close) => <>
      <button className="mi" onClick={() => { close(); if (expanded) closeExpanded(); store.setUI({ pick: node.id }); store.toast("点画布上的节点，把它连成这个节点的输入；Esc 结束"); }}><Icon name="cursor" size="s" />从画布选择</button>
      <button className="mi" onClick={() => { close(); window.dispatchEvent(new CustomEvent("cn:upload", { detail: { at: { x: node.x - 360, y: node.y + 120 }, linkTo: node.id } })); }}><Icon name="upload" size="s" />上传图片</button>
      <button className="mi" onClick={() => { close(); if (expanded) closeExpanded(); store.setUI({ drawer: "assets" }); window.dispatchEvent(new CustomEvent("cn:lib-link", { detail: node.id })); }}><Icon name="folder" size="s" />从素材库选择</button>
    </>, "down", "left");
    const slot = (key: "first" | "last", label: string, x?: (typeof imgs)[number]) => (
      <button key={key} className={"vp-thumb" + (x ? " has" : "")} data-fram={key} data-empty={x ? undefined : "1"} disabled={busy}
        title={x ? title(x.node) : `从画布选一张图作为${label}`}
        onClick={(e) => {
          if (busy) return;
          if (!x) { if (expanded) closeExpanded(); store.setUI({ pick: node.id }); store.toast(`点画布上的图片节点，把它连成「${label}」`); return; }
          openPop(e.currentTarget, (close) => <>
            <div className="mh">{label} · {title(x.node)}</div>
            <button className="mi" onClick={() => { close(); if (expanded) closeExpanded(); ctl.focusNode(x.node.id); }}><Icon name="search" size="s" />在画布中定位</button>
            <button className="mi" data-k="mention" onClick={() => { close(); edRef.current?.insertMention(x.node.id); }}><Icon name="link" size="s" />在提示词里 @ 引用</button>
            <button className="mi" onClick={() => { close(); if (expanded) closeExpanded(); store.setUI({ drawer: "assets" }); window.dispatchEvent(new CustomEvent("cn:lib-link", { detail: node.id })); }}><Icon name="folder" size="s" />从素材库换一张</button>
            <button className="mi danger" onClick={() => { close(); dropRef(x); }}><Icon name="x" size="s" />移除这张</button>
          </>, "down", "left");
        }}>
        {x ? <ChipImg src={srcOf(x.node)} /> : <Icon name="image" size="s" />}
        <span className="fl">{label}</span>
      </button>
    );
    const swap = () => {
      if (!first || !last || first === last) return;
      const order = ins.map((x) => x.edge.id);
      const a = order.indexOf(first.edge.id), b = order.indexOf(last.edge.id);
      if (a < 0 || b < 0) return;
      [order[a], order[b]] = [order[b], order[a]];
      store.reorderInputs(node.id, order);
      afterInputsChanged(store, node.id);
      store.toast("已交换首帧 / 尾帧");
    };
    const videoPanelUi = wrapPanel(<>
      <div className="vp-top">
        <button className={"vp-pick tipB" + (pick === node.id ? " on" : "")} data-p="vpick" data-tip="从画布选择输入" onClick={() => { const on = pick !== node.id; if (expanded) closeExpanded(); store.setUI({ pick: on ? node.id : null }); if (on) store.toast("点画布上的节点，把它连成这个节点的输入；Esc 结束"); }}><Icon name="cursor" size="s" /></button>
        <div className={"vp-strip" + (hasLast ? " has-swap" : "") + (stripFade.left ? " is-fade-left" : "") + (stripFade.right ? " is-fade-right" : "")} ref={stripRef} onScroll={syncStripFade} role="group" aria-label="输入缩略图，可横向滑动查看更多">
          {slot("first", "首帧", first)}
          {hasLast ? <><button className="vp-swap tipB" data-p="vswap" data-fram-swap data-tip="交换首尾帧" disabled={busy || !first || !last} onClick={swap}><Icon name="branch" size="xs" /></button>{slot("last", "尾帧", last)}</> : null}
          {/* 连进来的图片 / 视频：在首尾帧旁边以缩略图列出（视频带播放角标）。左键点一下插入 / 重复插入 @ 引用，定位和移除在右键菜单 */}
          {others.map((x) => { const src = srcOf(x.node); const dropped = displayIgnored(x); const cnt = refCounts.get(x.node.id) || 0; return (
            <button key={x.edge.id} className={"vp-thumb has vp-in" + (dropped ? " ignored" : "")} data-in={x.edge.id} data-dropped={dropped ? "1" : undefined}
              aria-label={(dropped ? "超出当前方式的参考上限，这次不会发送；" : "") + (cnt ? `已引用 ${cnt} 次，点一下再插入一个：` : "点一下，在提示词里 @ 引用（可重复）：") + title(x.node)}
              title={cnt ? "已引用 " + cnt + " 次 · 再点插入一个" : "点一下，在提示词里 @ 引用（可重复）" + (dropped ? " · 这次不会发送" : "")} disabled={busy}
              onPointerDown={(e) => { if (e.button !== 0) { e.stopPropagation(); return; } e.preventDefault(); }}
              onPointerUp={(e) => { if (e.button !== 0 || (e.target as HTMLElement).closest("[data-rm]")) return; e.stopPropagation(); peekOff(); if (mentionable(x.node)) edRef.current?.insertMention(x.node.id); }}
              onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); peekOff(); inputMenu(x, e.currentTarget); }}
              onPointerEnter={(e) => peekOn(x.node.id, e.currentTarget)} onPointerLeave={peekOff}>
              {x.node.kind === "group" || x.node.kind === "video" ? <InputChipFace node={x.node} nodes={doc.nodes} /> : src ? <ChipImg src={src} /> : <Icon name={x.node.kind === "table" ? "grid" : TYPE_ICON[x.node.kind as GenKind] || "layers"} size="s" />}
              <span className="x" data-rm onPointerDown={(e) => { e.stopPropagation(); store.removeEdge(x.edge.id); afterInputsChanged(store, node.id); store.toast(`已移除输入「${title(x.node)}」`); }}><Icon name="x" size="xs" /></span>
            </button>); })}
        </div>
        <button className="vp-add tipB" data-p="addin" data-tip="添加参考图" onClick={(e) => addMenu(e.currentTarget)}><Icon name="plus" size="s" /></button>
        {promptCollapsed ? <div className="gp-prompt-inline">{collapsedPromptRow}</div> : null}
        {m?.modes?.includes("视频编辑") ? <button className="vp-object" data-p="object-replace" disabled={busy} onClick={() => { set({ mode: "视频编辑" }); const next = draft.trim() || "替换源视频中的目标对象，保持其他人物、背景、光照、镜头运动和场景连续性不变"; setDraft(next); commitPrompt(next); }}><Icon name="wand" size="xs" />对象替换</button> : null}
        {peekView}
        {expanded ? (
          <div className="gp-exp-tools">
            <button className="pv-open tipB" data-p="copy-prompt" data-tip="复制提示词" aria-label="复制提示词" onClick={() => void copyPrompt()}>{copiedPrompt ? <Icon name="check" size="s" /> : <Icon name="copy" size="s" />}</button>
            <button ref={expandBtnRef} className="pv-open tipB" data-p="preview" data-tip="收起节点编辑器" title="收起节点编辑器" aria-label="收起节点编辑器" onClick={closeExpanded}><PromptCollapseIcon size={16} /></button>
          </div>
        ) : (
          <button ref={expandBtnRef} className="pv-open tipB" data-p="preview" data-tip="展开节点编辑器" title="展开节点编辑器" aria-label="展开节点编辑器" onClick={() => setExpanded(true)}><PromptFullscreenIcon size={16} /></button>
        )}
        {presentation.collision && !presentation.compact && !tables.length ? <button type="button" className="pv-watch" data-panel-collapse title="收起编辑器，露出画布与相邻节点按钮" onClick={presentation.collapseToCompact}><Icon name="up" size="xs" />收起看画布</button> : null}
      </div>
      <div className="gp-mid">
        {promptCollapsed ? null : <PromptEditor ref={edRef} node={node} className="vp-prompt" placeholder={ph} value={draft} onChange={onPrompt} onCommit={commitPrompt} onSend={() => send()} onEscape={expanded ? closeExpanded : () => store.setUI({ sel: new Set(), pick: null })} onLocate={expanded ? (id) => { closeExpanded(); ctl.focusNode(id); } : undefined} />}
        {promptOnly ? <div className="gp-note" data-prompt-only role="note"><Icon name="brain" size="s" /><span>该模型只返回提示词，不产视频：需再把结果喂给 MiniMax-H3 生成视频。</span></div> : null}
        {mjVideo ? <div className="gp-note" data-mj-video-note role="note"><Icon name="image" size="s" /><span>{[
          "Midjourney 图生视频：首帧图必填（不支持文生视频），只收 1 张",
          mjVideo.supportsEndFrame ? "连一张「尾帧」会自动切到首尾帧模式（视频规格升到首尾帧档）" : "",
          mjVideo.durationFixed ? "时长固定约 " + (Number(mjVideo.durationSeconds) || 5) + " 秒" : "",
          "复用 MJ 出图任务图（task_id + 第 0–3 张）待后续：现在只支持直接传首帧图",
        ].filter(Boolean).join("；")}</span></div> : null}
        {!promptOnly && vp.draftTaskId ? <div className="gp-note" data-draft-final-note role="note"><Icon name="video" size="s" /><span>成片步：只发草稿任务 id + {videoResLabel(vp.res)}；提示词 / 参考素材 / 时长 / 比例 / seed 都沿用草稿，不会重发</span></div> : null}
        {tables.length ? (tables.some((x) => isScriptNode(x.node)) ? <ScriptBatchPanel node={node} onRun={(extra) => send(extra)} /> : <BatchPanel node={node} onRun={(extra) => send(extra)} />) : null}
        {draftActive(vp, m) ? <div className="gp-note" data-draft-note role="note"><Icon name="video" size="s" /><span>{["草稿 " + draftResolution(m) + " · 成片可选 " + (draftFinalResolutions(m).join(" 或 ") || "（未声明）") + (draftExpiresDays(m) ? " · 草稿 " + draftExpiresDays(m) + " 天有效" : " · 草稿有效期以服务端为准") + "；草稿出片后在节点上点「出成片」选档位", "其它分辨率已禁用（草稿阶段固定该档）"].join("；")}</span></div> : null}
        {unm.size ? <UnrefWarn node={node} ids={[...unm]} onAdd={() => commitPrompt(draft)} /> : null}
        {cloudBlockReason ? <div className="gp-warn cloud-block" role="alert"><Icon name="alert" size="s" /><span>{cloudBlockReason}</span></div> : null}
        {warns.map((w) => <div key={w} className="gp-warn"><Icon name="alert" size="s" /><span>{w}</span></div>)}
      </div>
      <div className="vp-foot">
        <button className="vp-model" data-p="model" onClick={(e) => paramPop(ctl, node, "model", e.currentTarget)} title={m?.name || (store.modelsOf(kind).length ? "选择模型" : "未配置模型")}>{m?.name || (store.modelsOf(kind).length ? "选择模型" : "未配置模型")}</button>
        <span className="vp-between" />
        {promptOnly
          ? (vRatioOptions.length ? <button className="vp-vals" data-p="vratio" disabled={busy} title="比例：点开调整（该模型只返回提示词）" onClick={(e) => paramPop(ctl, node, "vratio", e.currentTarget)}><span data-vval="ratio">{videoRatioLabel(vp.ratio)}</span></button> : null)
          : <button className="vp-vals" data-p="vset" disabled={busy} title={m ? `${m.name} 的参数：点开调整` : "还没有可用的视频模型"} onClick={(e) => paramPop(ctl, node, "vset", e.currentTarget)}>
          <span data-vval="mode">{vp.mode}</span>
          {vRatioOptions.length ? <><i>·</i><span data-vval="ratio">{videoRatioLabel(vp.ratio)}</span></> : null}
          <i>·</i>
          <span data-vval="res">{draftActive(vp, m) ? `草稿 ${draftResolution(m)}` : videoResLabel(vp.res)}</span>
          <i>·</i>
          <span data-vval="dur">{hasDurationTiers ? videoDurLabel(vp.dur) : "自动"}</span>
        </button>}
        <span className="grow" />
        {promptOnly ? null : <button className={"vp-audio tipT" + (vp.sound ? " on" : "")} data-p="vaudio" data-tip={vp.sound ? "音频：开" : "音频：关"} disabled={busy || !m?.audio} onClick={() => set({ sound: !vp.sound })}><Icon name="audio" size="s" /></button>}
        <button className="vp-audio" data-p="presets" data-tip="预设提示词" title="预设提示词" aria-label="预设提示词" onClick={(e) => { commitPrompt(draft); togglePromptPresets(ctl, node.id, e.currentTarget); }}><AiContentGeneratorIcon size={expanded ? 16 : 14} /></button>
        <OptimizeButton node={node} draft={draft} setDraft={setDraft} className="vp-audio opt" />
        {!promptOnly && timesChoices.length ? <button className="vp-times tnum" data-p="vtimes" title={`一次生成 ${videoTimesLabel(vp.times)}：按次数循环发请求，每条约 ${m?.secs || 0}s`} disabled={busy} onClick={(e) => paramPop(ctl, node, "vtimes", e.currentTarget)}>{videoTimesLabel(vp.times)}</button> : null}
        {run
          ? <button className={"vp-send busy" + (stop.allowed ? "" : " locked")} data-p="stop" title={stop.allowed ? "停止生成" : stop.reason} data-stop-locked={stop.allowed ? undefined : "1"} aria-disabled={stop.allowed ? undefined : "true"} onClick={() => stopNode(store, node.id)}><span className="sqr" /></button>
          : <button className="vp-send" data-p="send" disabled={Boolean(cloudBlockReason)} title={cloudBlockReason || ("生成 " + keyHint("promptSend"))} onClick={() => send()}><AnimatedSendIcon size={expanded ? 17 : 16} /></button>}
      </div>
    </>, true);
    return compactSimple ? <>{compactBar}{videoPanelUi}</> : videoPanelUi;
  }
  const pill = (k: string, content: React.ReactNode, on = false, extraCls = "") => <button key={"p-" + k} className={"pill" + (on ? " on" : "") + (extraCls ? " " + extraCls : "")} data-p={k} onClick={(e) => paramPop(ctl, node, k, e.currentTarget)}>{content}</button>;
  const vline = (k: string) => <span key={k} className="vline" />;
  const foot: React.ReactNode[] = [];
  if (kind === "audio") {
    const ap = p as AudioParams;
    const voices = m?.voices || [];
    const durs = m?.adurs || [];
    foot.push(pill("model", <><Icon name="sparkle" size="s" />{m?.name || (store.modelsOf(kind).length ? "选择模型" : "未配置模型")}<Icon name="down" size="xs" /></>));
    // 类型 / 时长 / 音色都只渲染 caps 真的声明过的项（没有就不留死控件）
    if ((m?.kinds || []).length) foot.push(vline("v1"), pill("akind", <><Icon name="audio" size="s" />{ap.kind || (m!.kinds![0])}</>));
    // 歌词模式入口（Suno）：自适应 / 自定义 / 纯音乐；只在 suno_controls 模型出现
    if (m?.sunoControls) foot.push(vline("v1b"), pill("alyric", <>{ap.lyricMode === "custom" ? "自定义歌词" : ap.lyricMode === "instrumental" ? "纯音乐" : "自适应歌词"}</>));
    // 时长只渲染 caps 声明过的档位；没声明就交给模型决定（不显示一个 5s 之类的假值）
    if (durs.length) foot.push(vline("v2"), pill("adur", <>{ap.dur ? ap.dur + "s" : "时长"}</>));
    // 音色只渲染 caps 声明的 voices（TTS 不再写死 alloy）
    if (voices.length) foot.push(vline("v3"), pill("avoice", <><Icon name="audio" size="s" />{ap.voice || voices[0]}</>));
    // 音乐版本只渲染 caps 声明的 versions（老后端没有这个字段就不显示）
    const aversions = m?.aversions || [];
    if (aversions.length) foot.push(vline("v4"), pill("aversion", <><Icon name="sparkle" size="s" />{ap.version || aversions[0]}</>));
    if (m?.sunoControls) foot.push(vline("v5"), pill("asunoset", <><Icon name="settings" size="s" />Suno 参数</>));
  }
  // 图片 / 文本：TapNow 式单行文本（模型 ｜ 比例 · 尺寸 · 次数 · 风格 · 摄影机），点哪段开哪段弹层，能力不丢
  // 没模型时节段灰显（仍可点开看有哪些档位，弹层里的控件是禁用的）
  const seg = (k: string, label: React.ReactNode, on = false, muted = !m, disabled = false) => <button key={"seg-" + k} className={"gp-seg" + (on ? " on" : "") + (muted ? " muted" : "")} data-p={k} data-seg={k} disabled={disabled} title={muted ? "还没有可用的模型，添加后可调" : disabled ? "系列模式开启中，张数由系列张数决定" : undefined} onClick={(e) => paramPop(ctl, node, k, e.currentTarget)}>{label}</button>;
  const gdot = (k: string) => <i key={"gd-" + k} className="gp-dot">·</i>;
  const gline: React.ReactNode[] = [<button key="seg-model" className="gp-seg model" data-p="model" data-seg="model" onClick={(e) => paramPop(ctl, node, "model", e.currentTarget)}>{m?.name || (store.modelsOf(kind).length ? "选择模型" : "未配置模型")}</button>];
  if (kind === "image") {
    const ip = p as ImageParams;
    // openai-video-proxy：后端只转提示词 + 画幅 + 参考图，质量 / 背景 / 输出格式 / 风格 / 摄影机 / 联网 / 张数都被忽略
    const proxy = m?.imageRequestMode === "openai-video-proxy";
    const svgOn = outputFormatForRequest(ip.outputFormat) === "svg";
    const formats = outputFormatOptions(m);
    // 质量档 / 先思考：只看后端 caps（qualities > 1 档才有质量档；thinking_mode 为真才有开关）
    if (!proxy && qualityLevelsFor(m).length > 1) gline.push(gdot("cqual"), <button key="seg-quality" className={"gp-seg" + (isQualityDefault(ip.quality) ? "" : " on")} data-p="quality" data-seg="quality"
      aria-label={"质量：" + (isQualityDefault(ip.quality) ? "默认" : qualityLabel(ip.quality))}
      title={"质量（" + (m?.name || "") + "）：" + (isQualityDefault(ip.quality) ? "默认（跟随上游）" : qualityLabel(ip.quality))}
      onClick={(e) => paramPop(ctl, node, "quality", e.currentTarget)}>质量{isQualityDefault(ip.quality) ? "" : " " + qualityLabel(ip.quality)}</button>);
    if (!proxy && thinkingAvailable(m)) gline.push(gdot("cthinking"), <button key="seg-thinking" className={"gp-seg" + (ip.thinking === true || ip.thinking === false ? " on" : "")} data-p="thinking" data-seg="thinking"
      aria-label={"先思考：" + (ip.thinking === true ? "开" : ip.thinking === false ? "关" : "默认")}
      title={"先思考（" + (m?.name || "") + "）：" + (ip.thinking === true ? "开：先想再画" : ip.thinking === false ? "关：直接出图" : "默认（模型决定）")}
      onClick={(e) => paramPop(ctl, node, "thinking", e.currentTarget)}>先思考{ip.thinking === true ? " 开" : ip.thinking === false ? " 关" : " 默认"}</button>);
    // 透明背景的入口在「比例 · 尺寸」弹层里（RatioPop），底栏只保留一个「 · 透明」状态摘要
    const bgOn = ip.background === "transparent";
    const gifOn = outputFormatForRequest(ip.outputFormat) === "gif";
    const skills = (m?.skill || []).map((value) => String(value).toLowerCase());
    const skill = skills.length ? (skills.includes(String(ip.skill || "").toLowerCase()) ? String(ip.skill).toLowerCase() : skills[0]) : "";
    const lengths = (m?.length || []).map((value) => String(value).toLowerCase());
    const length = lengths.includes(String(ip.length || "").toLowerCase()) ? String(ip.length).toLowerCase() : (lengths.includes("medium") ? "medium" : lengths[0] || "");
    const seriesOption = seriesCounts(m);
    const seriesCount = Math.floor(Number(ip.seriesImages)) || 0;
    const seriesOn = seriesOption.includes(seriesCount);
    gline.push(<span key="gp-bar1" className="gp-bar" />);
    // send_size=false 的模型（kling-v4-long-image）：后端不收 size / aspect_ratio，面板不为它渲染比例 / 尺寸
    if (m?.sendSize !== false) {
      gline.push(seg("ratio", <>{/^(auto|adaptive|自适应)$/i.test(ip.ratio) ? "原图比例" : ip.ratio}{proxy ? " · 代理" : " · " + (ip.size || ip.resolution || "")}{!proxy && !bgOn && formats.length ? " · " + outputFormatShortLabel(ip.outputFormat) : ""}{!proxy && bgOn ? " · 透明" : ""}</>), gdot("c1"));
    }
    // SVG 上游强制 n=1；代理模式一次只回一张：不渲染张数控件，避免面板显示的数字和实际请求不一致
    if (!proxy && !svgOn) gline.push(seg("count", <>{ip.count}×</>, false, !m, seriesOn));
    if (skills.length) gline.push(gdot("cskill"), seg("skill", <>用途 {LONG_SKILL_LABEL[skill] || skill}</>, true));
    if (lengths.length && skill === "ecommerce") gline.push(gdot("clength"), seg("length", <>{LONG_LENGTH_LABEL[length] || "篇幅"}</>));
    // webpage 模式：参考图只能当角色图（1 风格 + 1 主体），入口在底栏这一颗
    if (webpageRoleMode(m, ip)) {
      const pickedRoles = ip.refRoles || {};
      const roleCount = (pickedRoles.style ? 1 : 0) + (pickedRoles.subject ? 1 : 0);
      gline.push(gdot("croles"), seg("refroles", <>角色图{roleCount ? " " + roleCount + "/2" : ""}</>, roleCount > 0));
    }
    if (seriesOption.length) gline.push(gdot("cseries"), seg("series", <>{seriesOn ? `系列 ${seriesCount} 张` : "系列模式"}</>, seriesOn));
    if (gifOn) gline.push(gdot("cgif"), seg("gifframes", <>{gifFrameCountFor(ip.frameCount, m)} 帧 · {gifFrameDurationFor(ip.frameDuration, m)}ms</>));
    if (m?.mj) gline.push(gdot("cmj"), seg("mj", <>{mjSummary(ip.mj)}</>, !!(ip.mj && (ip.mj.version || ip.mj.hd || ip.mj.thinking || ip.mj.draft || ip.mj.raw || typeof ip.mj.stylize === "number" || typeof ip.mj.quality === "number" || (ip.mj.speed && ip.mj.speed !== "fast")))));
    // 风格 / 摄影机按「模型真的会转发」才渲染（没有能力就不给入口，不置灰）
    if (!proxy && m?.style) gline.push(gdot("c2"), <button key="chip-style" ref={styleRef} type="button" data-p="style" data-chip="style"
      className={"gp-chip style" + (ip.style !== "无" ? " on" : "")} title="风格仅基于图片生效" onClick={() => setStyleOpen(true)}>
      <span className="ic"><StyleGlyph /></span><span className="lbl">{ip.style === "无" ? "风格" : ip.style}</span>
    </button>);
    if (!proxy && m?.camera) gline.push(gdot("c3"), <button key="chip-camera" ref={camRef} type="button" data-p="camera" data-chip="camera"
      className={"gp-chip cam" + (ip.camera.on ? " on" : "")} title={ip.camera.on ? cameraSummary(ip.camera) : "摄影机控制"} onClick={openCamera}>
      <span className="ic"><CamGlyph kind="chip" /></span><span className="lbl">{ip.camera.on ? CAMERAS.body[Math.max(0, Math.min(CAMERAS.body.length - 1, ip.camera.body))] : "摄影机控制"}</span>
      {ip.camera.on ? <span className="x" data-rm-camera role="button" aria-label="清空摄影机组合" onClick={(e) => { e.stopPropagation(); clearCamera(); }}><Icon name="x" size="xs" /></span> : null}
    </button>);
    if (!proxy && ip.search) gline.push(gdot("c4"), <span key="gp-net" className="gp-seg on" data-seg="search">联网</span>);
  }
  if (kind === "text") {
    const tp = p as TextParams;
    // 模型强度：档位来自后端 /api/config 的 model_caps[model].think；多于 1 档才给入口（不支持 = 不显示）
    if (thinkLevelsFor(m).length > 1) gline.push(gdot("cthink"), <button key="seg-think" className={"gp-seg" + (tp.think ? " on" : "")} data-p="think" data-seg="think"
      aria-label={"模型强度：" + (tp.think ? thinkLevelLabel(tp.think) : "默认")}
      title={"模型强度（" + (m?.name || "") + "）：" + (tp.think ? thinkLevelLabel(tp.think) : "默认（不指定）")}
      onClick={(e) => paramPop(ctl, node, "think", e.currentTarget)}>模型强度{tp.think ? " " + thinkLevelLabel(tp.think) : ""}</button>);
    gline.push(<span key="gp-bar1" className="gp-bar" />, seg("output", OUTPUT_MODES.find((o) => o[0] === (tp.output || "text"))![1], tp.output === "table" || tp.output === "storyboard"));
    if (!m || m.search) gline.push(gdot("c2"), <button key="gp-net" className={"gp-seg" + (tp.search ? " on" : "") + (!m ? " muted" : "")} data-seg="tsearch" disabled={!m} onClick={() => set({ search: !tp.search })}>联网{tp.search ? " 开" : ""}</button>);
  }
  const mainPanelUi = wrapPanel(
    <NodePanel
      top={<NodePanelTop
        pick={{ active: pick === node.id, onClick: () => { const on = pick !== node.id; if (expanded) closeExpanded(); store.setUI({ pick: on ? node.id : null }); if (on) store.toast("点画布上的节点，把它连成这个节点的输入；Esc 结束"); }, tip: "从画布选择输入" }}
        strip={<>
        {ins.map((x) => { const src = srcOf(x.node); const cnt = refCounts.get(x.node.id) || 0; const runTip = unm.has(x.edge.id) ? " · 这次不会发送" : ""; return (
          <button key={x.edge.id} className={"sq chip-in" + " tipT" + (src || (x.node.kind === "group" && displaySrc(doc.nodes, x.node)) ? "" : " txt") + (displayIgnored(x) || unm.has(x.edge.id) ? " ignored" : "") + (unm.has(x.edge.id) ? " unref" : "")} data-chip={x.edge.id}
            data-tip={cnt ? `已引用 ${cnt} 次 · 再点插入一个` : "点一下，在提示词里 @ 引用（可重复）" + runTip} aria-label={unm.has(x.edge.id) ? `「${title(x.node)}」没有在提示词里 @ 引用，这次不会发送` : title(x.node)} draggable={false}
            onPointerDown={(e) => { peekOff(); onChipDown(e, x.edge.id, x.node.id); }} onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); peekOff(); chipMenu(x.edge.id, e.currentTarget); }} onPointerEnter={(e) => { store.setUI({ hlEdge: x.edge.id, hlNode: x.node.id }); peekOn(x.node.id, e.currentTarget); }} onPointerLeave={() => { store.setUI({ hlEdge: null, hlNode: null }); peekOff(); }}>
            {x.node.kind === "group" || x.node.kind === "video" ? <InputChipFace node={x.node} nodes={doc.nodes} /> : src ? <ChipImg src={src} /> : <Icon name={x.node.kind === "table" ? "grid" : TYPE_ICON[x.node.kind as GenKind] || "layers"} size="s" />}
            <span className="ord">{x.order + 1}</span>
            <span className="x" data-rm={x.edge.id} onPointerDown={(e) => { e.stopPropagation(); store.removeEdge(x.edge.id); afterInputsChanged(store, node.id); store.toast(`已移除输入「${title(x.node)}」`); }}><Icon name="x" size="xs" /></span>
          </button>); })}
        </>}
        stripRef={stripRef}
        stripClass={(stripFade.left ? " is-fade-left" : "") + (stripFade.right ? " is-fade-right" : "")}
        onStripScroll={syncStripFade}
        add={{ tip: "添加输入", onClick: (e) => openPop(e.currentTarget, (close) => <>
          <button className="mi" onClick={() => { close(); if (expanded) closeExpanded(); store.setUI({ pick: node.id }); store.toast("点画布上的节点，把它连成这个节点的输入；Esc 结束"); }}><Icon name="cursor" size="s" />从画布选择</button>
          <button className="mi" onClick={() => { close(); window.dispatchEvent(new CustomEvent("cn:upload", { detail: { at: { x: node.x - 360, y: node.y + 120 }, linkTo: node.id } })); }}><Icon name="upload" size="s" />上传图片</button>
          <button className="mi" onClick={() => { close(); if (expanded) closeExpanded(); store.setUI({ drawer: "assets" }); window.dispatchEvent(new CustomEvent("cn:lib-link", { detail: node.id })); }}><Icon name="folder" size="s" />从素材库选择</button>
        </>) }}
        expanded={expanded}
        expandBtnRef={expandBtnRef}
        onExpand={() => setExpanded(true)}
        onCollapse={closeExpanded}
        onCopy={() => void copyPrompt()}
        copied={copiedPrompt}
        extra={promptCollapsed ? <div className="gp-prompt-inline">{collapsedPromptRow}</div> : undefined}
        collapseWatch={presentation.collision && !presentation.compact && !tables.length}
        onCollapseWatch={presentation.collapseToCompact}
        peekView={peekView}
      />}
      mid={<>
        {promptCollapsed ? null : <PromptEditor ref={edRef} node={node} placeholder={ph} value={draft} onChange={onPrompt} onCommit={commitPrompt} onSend={() => send()} onEscape={expanded ? closeExpanded : () => store.setUI({ sel: new Set(), pick: null })} onSlash={kind === "image" ? (el) => slashMenu(el) : undefined} onLocate={expanded ? (id) => { closeExpanded(); ctl.focusNode(id); } : undefined} />}
      {tables.length ? (tables.some((x) => isScriptNode(x.node)) ? <ScriptBatchPanel node={node} onRun={(extra) => send(extra)} /> : <BatchPanel node={node} onRun={(extra) => send(extra)} />) : null}
      {unm.size ? <UnrefWarn node={node} ids={[...unm]} onAdd={() => commitPrompt(draft)} /> : null}
      {cloudBlockReason ? <div className="gp-warn cloud-block" role="alert"><Icon name="alert" size="s" /><span>{cloudBlockReason}</span></div> : null}
      {warns.map((w) => <div key={w} className="gp-warn"><Icon name="alert" size="s" /><span>{w}</span></div>)}
      </>}
      line={kind === "image" || kind === "text" ? gline : undefined}
      opts={foot.length ? foot : undefined}
      optsRef={optsRef}
      optsFit={fit}
      act={<>
        <PresetAction expanded={expanded} onClick={(e) => { commitPrompt(draft); togglePromptPresets(ctl, node.id, e.currentTarget); }} />
        <OptimizeButton node={node} draft={draft} setDraft={setDraft} className="mic opt" />
        {run ? <button className={"send busy" + (stop.allowed ? "" : " locked")} data-p="stop" title={stop.allowed ? "停止生成" : stop.reason} data-stop-locked={stop.allowed ? undefined : "1"} aria-disabled={stop.allowed ? undefined : "true"} onClick={() => stopNode(store, node.id)}><i className="ring"><svg viewBox="0 0 24 24"><path d="M12 3a9 9 0 1 0 9 9" /></svg></i><span className="sqr" /></button>
          : <SendAction onClick={() => send()} disabled={Boolean(cloudBlockReason)} title={cloudBlockReason || ("生成 " + keyHint("promptSend"))} expanded={expanded} />}
      </>}
      extra={<>
    {kind === "image" && camOpen ? <CamLayer node={node} anchor={camRef.current} onClose={() => setCamOpen(false)} /> : null}
    {kind === "image" && styleOpen ? <StyleLayer node={node} onClose={() => setStyleOpen(false)} /> : null}
      </>}
    />,
    false,
  );
  return compactSimple ? <>{compactBar}{mainPanelUi}</> : mainPanelUi;
}

/**
 * 深度动作捕捉：本机逐帧把这段视频转成灰度深度视频（越近越亮、不带原片外观），
 * 结果作为新视频节点接在源视频右边，再连到视频生成节点当参考视频用。
 */
async function runDepthCapture(store: CanvasStore, n: CanvasNode) {
  const src = outOf(n)?.url;
  if (!src) { store.toast("这段视频还没有画面，先上传或生成一段再提取"); return; }
  const be = store.backend;
  if (!be.depthCapture) { store.toast("当前后端没有深度动作捕捉，更新到最新安装包再试"); return; }
  // 安装包按需下载模型（不打进包里）：先查本机状态 —— 没下就弹「本地深度模型」，下完自动接着提取
  if (be.depthModelStatus && be.depthModelDownload) {
    const st = await be.depthModelStatus().catch(() => undefined);
    if (st && st.runtime_ready === false) { store.toast("缺少推理组件 onnxruntime，请更新到最新安装包"); return; }
    if (st && !st.downloaded) {
      openModal((close) => <DepthModelModal store={store} initial={st} close={close}
        onReady={() => { void runDepthCapture(store, n); }} />, "mm");
      return;
    }
  }
  const started = Date.now();
  const abort = new AbortController();
  store.setRun(n.id, { status: "running", progress: .02, abort, startedAt: started });
  try {
    const out = await be.depthCapture(src);
    store.setRun(n.id, null);
    // 接口没有中止参数：点停止只是丢掉结果，后端那趟仍会跑完
    if (abort.signal.aborted) return;
    // 深度视频和源视频可能不是同一个画幅（竖版源片被塞进横框就是这样）：按深度视频的真实像素定框，别沿用源节点尺寸
    const box = out.w && out.h ? fitSourceBox(out.w, out.h) : null;
    const w = box?.w || n.w, h = box?.h || n.h;
    const made = newNode("video", n.x + n.w + 120, n.y, {
      title: (n.text || "视频") + " · 深度动作捕捉",
      hist: [{ url: out.url, w, h, dur: out.dur, meta: { model: "深度动作捕捉", at: Date.now() } }],
      w, h,
    });
    store.addNodes([made], [{ id: uid("e"), from: n.id, to: made.id }], { select: true });
    const secs = out.seconds ? Math.round(out.seconds) : Math.round((Date.now() - started) / 1000);
    store.toast(`深度视频已生成，用了 ${secs} 秒；连到视频节点当参考用`);
  } catch (err) {
    store.setRun(n.id, null);
    store.toast(err instanceof Error ? err.message : "深度动作捕捉失败");
  }
}

/** 「剩余多久」：和抠图弹窗同一套说法 */
const depthEtaText = (sec: number) => {
  if (!(sec > 0)) return "";
  return sec < 60 ? `剩余约 ${Math.round(sec)} 秒` : `剩余约 ${Math.ceil(sec / 60)} 分钟`;
};

/**
 * 「本地深度模型」下载弹窗：照抠图那套（.mm-* 磨砂弹窗、零边框），进度 / 已下载 MB / 速度 / ETA /
 * 断点续传提示 / 重试 / 取消都在；下载完自动接着跑深度提取，不让用户再点一次。
 */
function DepthModelModal({ store, initial, close, onReady }: { store: CanvasStore; initial: DepthModelStatus; close: () => void; onReady: () => void }) {
  const [st, setSt] = useState<DepthModelStatus>(initial);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const alive = useRef(true); const polling = useRef(false);
  useEffect(() => {
    alive.current = true;
    if (initial.downloading) void poll();
    return () => { alive.current = false; };
  }, []);
  const sizeMb = Math.round(Number(st.model_size_mb || st.total_mb) || 26);
  const gotMb = Math.round(Number(st.downloaded_mb) || 0);
  const pct = Math.max(0, Math.min(100, Math.round(Number(st.progress) || 0)));
  const resume = gotMb > 1 && gotMb < sizeMb;
  const downloading = !!st.downloading || !!st.verifying;
  const beginExtract = () => { close(); store.toast("本地深度模型已就绪，开始提取深度"); onReady(); };
  /** 下载中每秒轮询一次：进度 / 速度 / 剩余时间；完成就自动接着提取，中断则留在弹窗里说原因 */
  async function poll() {
    if (polling.current) return;
    polling.current = true;
    while (alive.current) {
      await new Promise<void>((r) => setTimeout(r, 1000));
      if (!alive.current) break;
      const next = await store.backend.depthModelStatus!().catch(() => null);
      if (!alive.current) break;
      if (!next) continue;
      setSt(next);
      if (next.downloaded) { polling.current = false; beginExtract(); return; }
      if (!next.downloading && !next.verifying) {
        setErr(next.cancelled ? "" : next.error || "下载中断，已下载的部分会保留，点重试接着下");
        polling.current = false;
        return;
      }
    }
    polling.current = false;
  }
  const start = async () => {
    setBusy(true); setErr("");
    try {
      const r = await store.backend.depthModelDownload!();
      if (!r.ok) { setErr(r.error || "下载启动失败，稍后重试"); return; }
      if (r.downloaded) { beginExtract(); return; }
      setSt((s) => ({ ...s, downloading: true, progress: Number(s.progress) || 0 }));
      void poll();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "下载启动失败，稍后重试");
    } finally { setBusy(false); }
  };
  const stop = async () => {
    if (!st.verifying) { await store.backend.depthModelCancel?.().catch(() => undefined); store.toast("已取消下载，下次会接着下"); }
    close();
  };
  return <><ModalHead title="本地深度模型" /><div className="mbd">
    {downloading ? <>
      <div className="mm-bar"><i style={{ width: pct + "%" }} /></div>
      <div className="mm-meta">
        <span>{st.verifying ? "正在校验文件…" : `${pct}% · 已下载 ${gotMb} / ${sizeMb} MB`}</span>
        <span>{st.verifying ? "" : [st.speed_mbps ? `${Number(st.speed_mbps).toFixed(1)} MB/s` : "", depthEtaText(Number(st.eta_seconds) || 0)].filter(Boolean).join(" · ")}</span>
      </div>
      {st.retrying && st.hint ? <p className="mm-hint">{st.hint}（第 {Number(st.attempt) || 1} 次尝试）</p> : null}
      <div className="mm-acts"><button className="btn" onClick={() => void stop()}>{st.verifying ? "后台继续" : "取消下载"}</button></div>
    </> : <>
      <p className="mm-text">本地深度模型 约 {sizeMb} MB，只下这一次；下完离线可用，深度动作捕捉不再报「缺少文件」。</p>
      {resume ? <p className="mm-text">上次已下载 {gotMb} MB，这次会接着下。</p> : null}
      {st.load_error ? <p className="mm-err"><Icon name="alert" size="s" />{st.load_error}</p> : null}
      {err ? <p className="mm-err"><Icon name="alert" size="s" />{err}</p> : null}
      <div className="mm-acts">
        <button className="btn" onClick={close}>取消</button>
        <button className="btn solid" disabled={busy} data-k="depth-download" onClick={() => void start()}><Icon name="download" size="s" />{busy ? "正在开始…" : err ? "重试下载" : resume ? "继续下载并提取" : "下载并提取"}</button>
      </div>
    </>}
  </div></>;
}

/**
 * 套用原声：生成侧不复刻声音（模型输出无音轨），这里把来源视频的音轨本机贴到成片上。
 * 结果作为这个节点的一条新历史，不新建节点——下游连线不用重接，旧版本还在历史里可回退。
 */
async function applyAudio(ctl: Ctl, node: CanvasNode, source: CanvasNode) {
  const store = ctl.store;
  const video = outOf(node)?.url;
  const audio = outOf(source)?.url;
  if (!video) { store.toast("这个节点还没有成片，先出片再套原声"); return; }
  if (!audio) { store.toast("选中的参考视频没有画面，读不到声音"); return; }
  const be = store.backend;
  if (!be.muxAudio) { store.toast("当前后端没有本机音频处理，更新到最新安装包再试"); return; }
  const started = Date.now();
  store.setRun(node.id, { status: "running", progress: .05, abort: new AbortController(), startedAt: started });
  try {
    const out = await be.muxAudio(video, audio, {});
    store.setRun(node.id, null);
    store.updateNode(node.id, (n) => {
      const g = genOf(n);
      const hist = [...(g.hist || []), { url: out.url, dur: out.dur, meta: { model: "套用原声", at: Date.now() } }];
      return withGen(n, { hist, hi: hist.length - 1 });
    }, { history: true });
    store.toast("已套用「" + (genOf(source).title || "参考视频") + "」的声音，用了 " + Math.max(1, Math.round((Date.now() - started) / 1000)) + " 秒");
  } catch (err) {
    store.setRun(node.id, null);
    store.toast(err instanceof Error ? err.message : "套用原声失败");
  }
}

/** 「更多 › 解析设置」：选分镜模板（本机记住），「保存并解析」直接按新模板跑一次工具条上的「解析」 */
function parseSettingsPop(ctl: Ctl, node: CanvasNode, anchor: Element) {
  openPop(anchor, (close) => <ParseSettingsPanel onDone={(go) => { close(); if (go) void parseMedia(ctl, node); }} />);
}
function ParseSettingsPanel({ onDone }: { onDone: (go: boolean) => void }) {
  const [tpl, setTpl] = useState<ParseTemplate>(() => getParseSettings().template);
  const save = (go: boolean) => { setParseSettings({ template: tpl }); onDone(go); };
  return <div data-parse-settings style={{ width: 300 }}>
    <div className="mh">分镜模板</div>
    {PARSE_TEMPLATES.map((t) => <button key={t.id} className={"mi" + (tpl === t.id ? " on" : "")} data-tpl={t.id} onClick={() => setTpl(t.id)}>
      <Icon name="grid" size="s" /><span style={{ flex: 1, display: "flex", flexDirection: "column" }}>{t.label}<span className="d">{t.desc}</span></span>
    </button>)}
    <div className="msep" />
    <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", padding: "6px 6px 2px" }}>
      <button className="btn" data-parse-save onClick={() => save(false)}>保存</button>
      <button className="btn solid" data-parse-go onClick={() => save(true)}>保存并解析</button>
    </div>
  </div>;
}

/** 视频结果动作的「更多」：首帧/尾帧截帧、设为视频封面、应用到画布、下载、全屏（对齐 TapNow） */
function videoMore(ctl: Ctl, node: CanvasNode, anchor: Element) {
  const store = ctl.store;
  openPop(anchor, (close) => {
    const fire = (kind: string) => () => { close(); window.dispatchEvent(new CustomEvent("cn:editor", { detail: { kind, id: node.id } })); };
    return <>
      <div className="mh">截帧</div>
      <button className="mi" data-tbk="firstframe" onClick={fire("firstframe")}><Icon name="frame" size="s" /><span style={{ flex: 1 }}>首帧</span><span className="k">2</span></button>
      <button className="mi" data-tbk="lastframe" onClick={fire("lastframe")}><Icon name="frame" size="s" /><span style={{ flex: 1 }}>尾帧</span><span className="k">3</span></button>
      <button className="mi" data-tbk="parseframe" onClick={() => { close(); void parseMediaFrame(ctl, node); }}><Icon name="wand" size="s" /><span style={{ flex: 1 }}>解析当前帧</span><span className="k">反推提示词</span></button>
      <button className="mi" data-tbk="parsesettings" onClick={() => { close(); parseSettingsPop(ctl, node, anchor); }}><Icon name="grid" size="s" /><span style={{ flex: 1 }}>解析设置</span><span className="k">{PARSE_TEMPLATES.find((t) => t.id === getParseSettings().template)?.label}</span></button>
      <div className="msep" />
      <button className="mi" data-tbk="setcover" onClick={fire("setcover")}><Icon name="star" size="s" />设为视频封面</button>
      <button className="mi" data-tbk="applycanvas" onClick={fire("applycanvas")}><Icon name="libadd" size="s" />应用到画布</button>
      <div className="msep" />
      <div className="mh">参考视频</div>
      <button className="mi" data-tbk="depthcapture" onClick={() => { close(); void runDepthCapture(store, node); }}><Icon name="layers" size="s" /><span style={{ flex: 1 }}>深度动作捕捉</span><span className="k">本机</span></button>
      <div className="msep" />
      <div className="mh">声音</div>
      <button className="mi" data-tbk="audio" onClick={(e) => openPop(e.currentTarget, (close2) => {
        const doc = store.state.doc;
        const upstream = (doc.edges || []).filter((edge) => edge.to === node.id).map((edge) => store.node(edge.from));
        const others = doc.nodes.filter((n) => n.kind === "video" && n.id !== node.id);
        const seen = new Set<string>();
        const picked = [...upstream, ...others].filter((n): n is CanvasNode => !!n && !!outOf(n)?.url && !seen.has(n.id) && (seen.add(n.id), true)).slice(0, 6);
        return <>
          <div className="mh">套用哪个视频的原声<span className="d"> · 本机贴音轨，画质不动</span></div>
          {picked.length ? picked.map((src) => (
            <button key={src.id} className="mi" data-audio-from={src.id} onClick={() => { close2(); close(); void applyAudio(ctl, node, src); }}>
              <Icon name="audio" size="s" /><span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{genOf(src).title || "视频"}</span>
            </button>
          )) : <div className="mh" style={{ whiteSpace: "normal", lineHeight: 1.5 }}>画布上还没有带画面的参考视频</div>}
          <div className="mh" style={{ whiteSpace: "normal", lineHeight: 1.5 }}>整段音乐按成片长度裁；原片说话的话口型对不上，慎用</div>
        </>;
      }, "up")}><Icon name="audio" size="s" /><span style={{ flex: 1 }}>套用原声</span><span className="k">本机</span></button>
      <div className="msep" />
      <div className="mh">编辑当前帧</div>
      <button className="mi" data-tbk="cropframe" onClick={fire("cropframe")}><Icon name="crop" size="s" />裁剪画面<span className="k">先截帧</span></button>
      <button className="mi" data-tbk="eraseframe" onClick={fire("eraseframe")}><Icon name="eraser" size="s" />擦除画面<span className="k">先截帧</span></button>
    </>;
  }, "up");
}


/** 引用模式下：已连接但没被 @ 的上游不会发送，给一行提示和「全部引用」 */
function UnrefWarn({ node, ids, onAdd }: { node: CanvasNode; ids: string[]; onAdd: () => void }) {
  const ctl = useCtl(); const store = ctl.store; const doc = useS((s) => s.doc);
  const names = ids.map((e) => doc.edges.find((x) => x.id === e)).map((e) => e && store.node(e.from)).filter((n): n is CanvasNode => !!n);
  if (!names.length) return null;
  return <div className="gp-warn unref" data-warn="unref"><Icon name="link" size="s" /><span>{names.slice(0, 2).map((n) => `「${title(n)}」`).join("")}{names.length > 2 ? ` 等 ${names.length} 个` : ""}已连接但没有 @ 引用，这次不会发送</span>
    <button className="linkbtn" data-act="ref-all" onClick={() => { onAdd(); names.forEach((n) => addMention(store, node.id, n.id)); ctl.focusPrompt(); }}>全部引用</button></div>;
}

// 输入/风格胶囊里的 28px 小图：只值一张缩略图
function ChipImg({ src }: { src: string }) { return <ThumbImg src={src} width={28} fallback={<Icon name="image" size="s" />} />; }

/* ---------------- 批量（上游连着多维表格） ---------------- */
function BatchPanel({ node, onRun }: { node: CanvasNode; onRun?: (extra?: RunOpts) => void }) {
  const ctl = useCtl(); const store = ctl.store; const doc = useS((s) => s.doc);
  const presentation = usePanelPresentation();
  const runtime = useS((s) => s.runtime[node.id]);
  const { settings: s, journal } = batchOf(node); const fill = fillTargetOf(doc, node.id, s);
  const rows = batchRows(doc, node.id, fill); const todo = new Set(rowsToRun(rows, s).map((r) => r.row));
  const m = store.modelOf(node); const g = genOf(node); const kind = node.kind as GenKind;
  const tableId = upstreamTablesOf(doc, node.id)[0]?.id;
  const source = tableId ? resultSourcesOf(doc, tableId).find((x) => x.genId === node.id) : undefined;
  const plan = taskPlanOf(doc, node.id, { running: !!runtime, model: m || undefined });
  const reservedRefs = ownRefCount(doc, node.id, kind);
  const fillName = fill ? `${tableOf(store.node(fill.table)!).columns[fill.col]}` : "";
  const setS = (patch: Partial<BatchSettings>) => store.updateNode(node.id, (n) => withBatch(n, { settings: patch }));
  const first = rows.filter((r) => todo.has(r.row)).slice(0, s.concurrency).map((r) => r.row);
  const inputWarns = batchInputWarnings(doc, node.id);
  const refWarns = [...new Set(rows.filter((r) => todo.has(r.row)).flatMap((r) => planRow(kind, g.params, m, r, reservedRefs).warnings).filter((w) => w.includes("参考图超过") || w.includes("不支持参考图") || w.includes("参考图名额已被")))];
  // 相邻节点碰撞时由 SelectionUI 统一收成紧凑摘要；独立复用时保留本地折叠状态
  const [localCollapsed, setLocalCollapsed] = useState(false);
  const collapsed = presentation.controlled ? presentation.compact : localCollapsed;
  const listScrollRef = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  const toggleCollapsed = () => {
    if (!collapsed && listRef.current) listScrollRef.current = listRef.current.scrollTop;
    if (presentation.controlled) presentation.toggleCompact();
    else setLocalCollapsed((v) => !v);
  };
  const [view, setView] = useState<{ items: ViewItem[]; start: number } | null>(null);
  const [videoView, setVideoView] = useState<{ src: string; poster?: string; title: string } | null>(null);
  const [openDetails, setOpenDetails] = useState(false);
  /** 未参与本次生成的行默认折叠；查看全部时做中性展示，不显示无关警告与重跑入口 */
  const [showAllRows, setShowAllRows] = useState(false);
  useEffect(() => { setShowAllRows(false); listScrollRef.current = 0; }, [node.id]);
  useLayoutEffect(() => { if (!collapsed && listRef.current) listRef.current.scrollTop = listScrollRef.current; }, [collapsed]);
  const keyOfRow = (r: { rowId?: string; row: number }) => r.rowId || ("row:" + r.row);
  const journalByRow = new Map((journal?.rows || []).map((r) => [r.row, r]));
  const inputs: BatchRowInput[] = rows.map((r) => {
    const jr = journalByRow.get(r.row);
    const rr = source?.rows.get(r.row);
    const urls = rr?.urls || [];
    return {
      key: keyOfRow(r), order: r.row, rowNumber: r.row, label: r.label || `第 ${r.row} 行`, title: r.text,
      inScope: todo.has(r.row), hasContent: r.media.length > 0 || !!r.text.trim(),
      ...(jr ? { journalStatus: jr.status, ...(jr.error ? { journalError: jr.error } : {}) } : {}),
      hasHistory: urls.length > 0, historyStale: !!rr?.stale, resultUrls: urls,
      ...(rr?.nodeId || jr?.nodeId ? { resultNodeId: rr?.nodeId || jr?.nodeId } : {}),
      liveRunning: !!runtime && jr?.status === "running",
    };
  });
  const panel = deriveBatchView({
    kind: kind === "video" ? "video" : "image", scope: "table", rows: inputs, total: rows.length,
    selected: inputs.filter((r) => r.inScope).length,
    plannedImages: plan?.plannedImages ?? null, perRowCandidates: plan?.perRowCandidates ?? null,
    candidatesUniform: plan?.candidatesUniform, candidatesKnown: plan?.candidatesKnown, running: !!runtime,
  });
  const viewByKey = new Map(panel.rows.map((r) => [r.key, r]));
  const rowNoByKey = new Map(rows.map((r) => [keyOfRow(r), r.row]));
  // 本次运行范围：有 journal 以真实跑过的行为准，否则用当前选择范围
  const keyByNo = new Map(rows.map((r) => [r.row, keyOfRow(r)]));
  const journalKeys = new Set((journal?.rows || []).map((jr) => keyByNo.get(jr.row)).filter((k): k is string => !!k));
  const runScope = journalKeys.size ? journalKeys : new Set(rows.filter((r) => todo.has(r.row)).map(keyOfRow));
  const foldedCount = Math.max(0, rows.length - runScope.size);
  const showAllRowsNow = showAllRows || runScope.size === 0;
  const stop = stopGate(runtime);
  const actions = batchActionsOf(panel, { running: !!runtime, canStop: stop.allowed });
  const donePhase = panel.phase === "done" || panel.phase === "stale" || panel.phase === "partial";
  const labelsOf = (keys: string[]) => keys.map((k) => rowNoByKey.get(k)).filter((n): n is number => n != null).sort((a, b) => a - b).map((n) => `第 ${n} 行`).join("、");
  const runWithKeys = async (keys: string[], opts: { message?: string; allowFullRerun?: boolean } = {}) => {
    if (!keys.length) return;
    if (opts.message) { const ok = await store.confirmAction(opts.message); if (!ok) return; }
    onRun?.({ onlyKeys: keys, ...(opts.allowFullRerun ? { allowFullRerun: true } : {}) });
  };
  const handleAction = async (id: string) => {
    if (id === "send") { onRun?.(); return; }
    if (id === "stop") { stopNode(store, node.id); return; }
    if (id === "retry-failed") { await runWithKeys(panel.rows.filter((r) => r.status === "failed" && r.inRun).map((r) => r.key)); return; }
    if (id === "resume-unexecuted") { await runWithKeys(panel.rows.filter((r) => r.status === "pending" && r.inRun).map((r) => r.key)); return; }
    if (id === "run-changed") {
      const keys = panel.rows.filter((r) => r.status === "stale" && r.inRun).map((r) => r.key);
      await runWithKeys(keys, { message: `以下行的输入已变更：${labelsOf(keys)}（共 ${keys.length} 行${panel.plannedImages != null ? ` · 计划 ${panel.plannedImages} 张` : ""}）。\n只重新生成这些行；其余行结果保留，旧结果保留在画布结果节点的历史版本里。`, allowFullRerun: true });
      return;
    }
    if (id === "rerun-all") {
      const keys = panel.rows.filter((r) => r.inRun).map((r) => r.key);
      await runWithKeys(keys, { message: `重新生成 ${labelsOf(keys)}（共 ${keys.length} 行${panel.plannedImages != null ? ` · 计划 ${panel.plannedImages} 张` : ""}）？\n已有 ${panel.resultCount} 个结果保留在画布结果节点历史版本里，当前结果会更新为新结果。`, allowFullRerun: true });
    }
  };
  const retryOne = async (v: BatchRowView, plannedOne: number | null) => {
    if (v.status === "failed") { await runWithKeys([v.key]); return; }
    await runWithKeys([v.key], { message: `重新生成${v.label}（共 1 行${plannedOne != null ? ` · 计划 ${plannedOne} 张` : ""}）？\n已有 ${v.resultUrls.length} 个结果保留在画布结果节点历史版本里，当前结果会更新为新结果。`, allowFullRerun: true });
  };
  const openViewer = (rowNo: number, urls: string[], start: number, video: boolean) => {
    const items: ViewItem[] = urls.map((u, k) => ({ src: u, title: `第 ${rowNo} 行 · ${video ? "视频" : "候选"} ${k + 1}` }));
    if (items.length) setView({ items, start: Math.max(0, Math.min(items.length - 1, start)) });
  };
  const resetJournal = () => store.updateNode(node.id, (n) => withBatch(n, { journal: null }));
  return <div className={`gp-batch bp${collapsed ? " collapsed" : ""}`} data-batch-state={panel.phase} data-batch-collapsed={collapsed ? "1" : undefined}>
    <div className="bp-planwrap" data-batch-plan>
      <div className="bp-head bh">
        <Icon name="grid" size="s" /><b>生成输入</b>
        <span className="bp-summary">{panel.summary}</span>
        {batchPhaseBadge(panel) ? <span className={`bp-state ${panel.phase}`} data-batch-state-label>{batchPhaseBadge(panel)}</span> : null}
        <span className="sp" />
        {collapsed && panel.phase === "running" ? <span className="bp-mini-progress" aria-hidden="true"><i style={{ width: `${panel.runTotal ? Math.round((panel.completed / panel.runTotal) * 100) : 0}%` }} /></span> : null}
        {journal ? <button className="linkbtn" data-batch-reset onClick={resetJournal} title="清除上次运行记录，下次从头生成">重置记录</button> : null}
        <button type="button" className="bp-collapse bp-toggle" data-batch-collapse aria-expanded={!collapsed} aria-label={collapsed ? "展开结果" : "收起看画布"} title={collapsed ? "展开结果" : "收起看画布"} onClick={toggleCollapsed}><Icon name={collapsed ? "down" : "up"} size="xs" /><span>{collapsed ? "展开结果" : "收起看画布"}</span></button>
      </div>
      {plan && panel.phase !== "done" && panel.phase !== "stale" && !collapsed ? <div className="gp-plan">
        <span className="gp-plan-row" data-plan-kind data-plan-tasks>任务 {plan.taskCount} 行{plan.skippedEmpty ? `（已剔除 ${plan.skippedEmpty} 个空行）` : ""}</span>
        <span className="gp-plan-row" data-plan-candidates>每行 {kind === "image" ? (!plan.candidatesKnown ? "张数待定" : plan.candidatesUniform ? `${plan.perRowCandidates} 张` : "按行不同") : "1 条"}</span>
        <span className="gp-plan-row" data-run-scope data-plan-configured>配置范围 {plan.runCount} 行{plan.runRows.length ? `（原行号 ${plan.runRows.join("、")}）` : ""}</span>
        <span className="gp-plan-row" data-plan-visible>当前可见 {plan.visibleTaskCount} 行{plan.visibleEmpty ? "（筛选零命中）" : ""}</span>
        {journal ? <span className="gp-plan-row" data-plan-pending>待续跑 {plan.pendingResumeRows.length} 行{plan.pendingResumeRows.length ? `（原行号 ${plan.pendingResumeRows.join("、")}）` : ""}</span> : null}
        {plan.pendingReconcileRows.length ? <span className="gp-plan-row" data-plan-reconcile>待对账 {plan.pendingReconcileRows.length} 行（原行号 {plan.pendingReconcileRows.join("、")}；先对账，不承诺新发请求或扣费）</span> : null}
        {journal ? <span className="gp-plan-row" data-plan-completed>已完成 {plan.completedRows.length} 行</span> : null}
        {plan.unfinishedOutsideRows.length ? <span className="gp-plan-row" data-plan-outside>上次未完成 {plan.unfinishedOutsideRows.length} 行（原行号 {plan.unfinishedOutsideRows.join("、")}）不在当前配置范围</span> : null}
        {plan.willConfirmFullRerun ? <span className="gp-plan-row" data-plan-confirm>上次已完成；再次生成前会确认，确认后会重新消耗对应积分</span> : null}
      </div> : null}
    </div>
    {collapsed ? null : <>
      <div className="bp-body" ref={listRef}>
        {inputWarns.map((w) => <div className="gp-warn" data-warn="table-input" key={w}><Icon name="alert" size="s" /><span>{w}</span></div>)}
        {refWarns.map((w) => <div className="gp-warn" data-warn="ref-limit" key={w}><Icon name="alert" size="s" /><span>{w}</span></div>)}
        <div className="blist">
          {rows.map((r) => {
            const v = viewByKey.get(keyOfRow(r))!;
            const inThisRun = runScope.has(keyOfRow(r));
            if (!showAllRowsNow && !inThisRun) return null;
            const j = journalByRow.get(r.row);
            const sel = s.manual ? s.selected.includes(r.row) : first.includes(r.row);
            const rr = source?.rows.get(r.row);
            const urls = v.resultUrls;
            const pl = planRow(kind, g.params, m, r, reservedRefs);
            const pp = pl.params as { mode?: string; dur?: number; ratio?: string };
            const tags = [r.label, kind === "video" && pp.mode !== (g.params as { mode?: string }).mode ? pp.mode : null, r.dur != null && kind === "video" ? pp.dur + "s" : null, r.ratio ? pp.ratio : null].filter(Boolean);
            const statusLabel = !inThisRun ? "未参与本次" : v.status === "running" ? "生成中" : v.status === "completed" ? "已完成" : v.status === "failed" ? "失败" : v.status === "stale" ? "输入已变更" : (runtime && j ? "排队" : (journal ? "待生成" : ""));
            const toggleSel = () => { if (!s.manual || runtime) return; const selected = s.selected.includes(r.row) ? s.selected.filter((x) => x !== r.row) : [...s.selected, r.row].sort((a, b) => a - b); setS({ selected, selectedRowIds: undefined, selectedTableId: undefined }); };
            const plannedOne = plan && plan.candidatesKnown ? (plan.rows.find((x) => x.originalRow === r.row)?.candidates ?? 1) : null;
            return <div key={r.row} data-original-row={r.row} data-run-row={todo.has(r.row) ? "1" : "0"} data-row-status={v.status} role="button" tabIndex={0}
              title={r.text ? r.text.slice(0, 600) : "这一行没有提示内容"}
              className={"brow" + (sel ? " sel" : "") + (todo.has(r.row) ? "" : " skip") + (s.manual ? "" : " dim") + (urls.length || v.status === "failed" || donePhase ? " wide" : "")}
              onClick={toggleSel}
              onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggleSel(); } }}>
              <span className="n tnum">{r.row}</span>
              <span className="md">{r.media.slice(0, 3).map((md) => <RowThumb key={md.nodeId} src={md.src} kind={md.kind} />)}</span>
              <p>{tags.length ? <b className="btag">{tags.join(" · ")}</b> : null}{tags.length && r.text ? " · " : null}{r.text || (r.media.length ? "仅媒体输入" : "")}{inThisRun && pl.warnings.length ? <i className="bwarn" title={pl.warnings.join("\n")}> · {pl.warnings[0]}</i> : inThisRun && j?.warn ? <i className="bwarn" title={j.warn}> · {j.warn}</i> : null}</p>
              <span className={"st" + (v.status === "completed" ? " ok" : v.status === "failed" ? " bad" : v.status === "running" ? " run" : "")}>{statusLabel}</span>
              {urls.length ? <div className="brow-results">{urls.slice(0, 6).map((u, k) => kind === "video"
                ? <button key={u + k} type="button" className="bp-thumb video" data-row-result-video={k + 1} aria-label={`播放 第 ${r.row} 行 视频 ${k + 1}`} title="播放视频" onClick={(e) => { e.stopPropagation(); setVideoView({ src: u, poster: rr?.posters?.[k], title: `第 ${r.row} 行 · 视频 ${k + 1}` }); }}>
                  {rr?.posters?.[k] ? <img src={previewThumbUrl(rr.posters[k], 320)} alt={`第 ${r.row} 行 视频 ${k + 1} 封面`} loading="lazy" /> : <video src={u} preload="metadata" muted playsInline />}
                  <span className="bp-video-play" aria-hidden="true"><Icon name="play" size="xs" /></span>
                  <span className="bp-video-lab">播放视频</span>
                </button>
                : <button key={u + k} type="button" className="bp-thumb" data-row-result={k + 1} aria-label={`放大 第 ${r.row} 行 候选 ${k + 1}`} title="查看大图" onClick={(e) => { e.stopPropagation(); openViewer(r.row, urls, k, false); }}><img src={previewThumbUrl(u, 384)} alt={`第 ${r.row} 行 候选 ${k + 1}`} loading="lazy" /><span className="bp-thumb-lab" aria-hidden="true">查看大图</span></button>)}</div> : null}
              {inThisRun && v.status === "failed" && v.journalError ? <div className="brow-err">{v.journalError}</div> : null}
              {(donePhase || (v.inRun && !runtime)) ? <div className="brow-actions">
                {v.inRun && inThisRun && !runtime && (v.status === "failed" || v.status === "completed" || v.status === "stale") && (v.status === "failed" || panel.runTotal > 1) ? <button type="button" className="linkbtn" data-row-retry={r.row} onClick={(e) => { e.stopPropagation(); void retryOne(v, plannedOne); }}><Icon name={v.status === "failed" ? "refresh" : "redo"} size="xs" />{v.status === "failed" ? "重试此行" : "重跑此行"}</button> : null}
                {v.resultNodeId && store.node(v.resultNodeId) ? <button type="button" className="linkbtn" data-row-locate={r.row} onClick={(e) => { e.stopPropagation(); ctl.focusNode(v.resultNodeId!); }}><Icon name="search" size="xs" />定位节点</button> : null}
                {urls.length && kind === "image" ? <button type="button" className="linkbtn" data-row-view-result={r.row} onClick={(e) => { e.stopPropagation(); openViewer(r.row, urls, 0, false); }}><Icon name="zoomin" size="xs" />查看大图</button> : null}
                {urls.length && kind === "video" ? <button type="button" className="linkbtn" data-row-play-result={r.row} onClick={(e) => { e.stopPropagation(); setVideoView({ src: urls[0], poster: rr?.posters?.[0], title: `第 ${r.row} 行 · 视频 1` }); }}><Icon name="play" size="xs" />播放视频</button> : null}
                <span className="sp" />
                {donePhase ? <button type="button" className="linkbtn" data-row-details aria-expanded={openDetails} onClick={(e) => { e.stopPropagation(); setOpenDetails((x) => !x); }}><Icon name={openDetails ? "up" : "down"} size="xs" />{openDetails ? "收起" : "提示词与参数"}</button> : null}
              </div> : null}
              {donePhase && openDetails ? <div className="brow-details">{r.text || "（无提示词）"}{pl.warnings.length ? "\n" + pl.warnings.join("\n") : ""}</div> : null}
            </div>;
          })}
          {runScope.size > 0 && foldedCount > 0 ? <div className="bp-scope-out" data-batch-scope-toggle>
            <button type="button" className="linkbtn" data-batch-show-all={showAllRows ? "0" : "1"} aria-expanded={showAllRows} onClick={(e) => { e.stopPropagation(); setShowAllRows((x) => !x); }}><Icon name={showAllRows ? "up" : "down"} size="xs" />{showAllRows ? `只看本次生成（${runScope.size} 行）` : `查看全部（${rows.length} 行 · 另有 ${foldedCount} 行未参与本次）`}</button>
          </div> : null}
          {!rows.length ? <div className="row" style={{ color: "var(--fg3)", fontSize: 12 }}><span>上游表格还没有行</span></div> : null}
        </div>
      </div>
      <div className="bp-foot">
        <div className="bctl">
          <label title="同时生成几行（1–8）">并发数<input type="number" min={1} max={8} value={s.concurrency} onChange={(e) => setS({ concurrency: clamp(+e.target.value || 1, 1, 8) })} onKeyDown={(e) => e.stopPropagation()} /></label>
          {!s.manual ? <label title="从第几行开始">起始行<input type="number" min={1} max={Math.max(1, rows.length)} value={s.startRow} onChange={(e) => setS({ startRow: clamp(+e.target.value || 1, 1, Math.max(1, rows.length)) })} onKeyDown={(e) => e.stopPropagation()} /><span style={{ color: "var(--fg3)" }}>/ {rows.length}</span></label> : null}
          <button className={"tg" + (s.manual ? " on" : "")} onClick={() => setS({ manual: !s.manual })}>独立运行</button>
          <button className="tg" title="某一行失败后的处理" onClick={() => setS({ failure: s.failure === "stop" ? "continue" : "stop" })}>{s.failure === "stop" ? "遇错停止" : "遇错继续"}</button>
          {kind === "video" ? <button className={"tg" + (s.chain ? " on" : "")} data-act="chain" title="镜头串联：上一行视频的最后一帧作为下一行的首帧（这一行自己有首帧时不替换），按顺序逐行生成" onClick={() => setS({ chain: !s.chain })}>镜头串联</button> : null}
          {kind === "image" && !fillCandidates(doc, node.id).length ? <span className="tg muted" data-fill-none title="表内没有图片列，结果只保留在画布的结果节点">结果在画布查看</span> : null}
          {kind === "image" && fillCandidates(doc, node.id).length ? <button className={"tg" + (fill ? " on" : "")} data-act="fill" title="出图后把每行的结果填回表格的图片列，下游视频节点就能按行读到首帧" onClick={(e) => openPop(e.currentTarget, (close) => <>
            <div className="mh">结果填回表格</div>
            <button className={"mi" + (s.fill === undefined ? " on" : "")} onClick={() => { close(); setS({ fill: undefined }); }}><span>自动<span className="d">有空着的「首帧」列就填回去</span></span></button>
            {fillCandidates(doc, node.id).map((c) => <button key={c.table + c.col} className={"mi" + (s.fill && s.fill.table === c.table && s.fill.col === c.col ? " on" : "")} onClick={() => { close(); setS({ fill: { table: c.table, col: c.col } }); }}><span>填回「{c.name}」列</span></button>)}
            <button className={"mi" + (s.fill === null ? " on" : "")} onClick={() => { close(); setS({ fill: null }); }}><span>不回填<span className="d">表格里的图都当参考图</span></span></button>
          </>, "up")}>{fill ? `填回「${fillName}」` : "不回填"}</button> : null}
        </div>
        <div className="bp-actions">
          {panel.phase === "running" && !stop.allowed ? <span className="bp-note" data-batch-stop-note title={stop.reason}>{stop.reason || "已提交上游，当前不支持停止"}</span> : null}
          {panel.phase === "stale" ? <button type="button" className="linkbtn" data-batch-view-changes onClick={() => { setOpenDetails(true); const el = listRef.current?.querySelector('[data-row-status="stale"]') as HTMLElement | null; el?.scrollIntoView({ block: "nearest" }); }}><Icon name="search" size="xs" />查看变化</button> : null}
          <span className="sp" />
          {actions.map((a) => <button key={a.id} type="button" className={`btn thin${a.id === "send" || a.id === "rerun-all" || a.id === "run-changed" || a.id === "retry-failed" ? " solid" : ""}`} data-batch-action={a.id} disabled={!!runtime} onClick={() => void handleAction(a.id)}>{a.label}</button>)}
        </div>
      </div>
    </>}
    {view ? <ImageViewer items={view.items} start={view.start} onClose={() => setView(null)} /> : null}
    {videoView ? <ImageViewer items={[{ src: videoView.src, poster: videoView.poster, title: videoView.title, kind: "video" }]} start={0} onClose={() => setVideoView(null)} /> : null}
  </div>;
}


function RowThumb({ src, kind }: { src: string; kind: string }) { return <ThumbImg src={src} width={28} fallback={<i><Icon name={kind === "video" ? "video" : kind === "audio" ? "audio" : "image"} size="xs" /></i>} />; }

/** 长图用途 / 篇幅的界面文案（取值来自 caps：ecommerce/webpage、short/medium/long） */
const LONG_SKILL_LABEL: Record<string, string> = { ecommerce: "电商长图", webpage: "网页长图" };
const LONG_LENGTH_LABEL: Record<string, string> = { short: "短篇", medium: "中篇", long: "长篇" };
/** 系列模式的张数候选：caps.series 的 min–max（kling-v4-image 2–4） */
function seriesCounts(m?: ModelSpec): number[] {
  if (!m?.series) return [];
  const out: number[] = [];
  for (let n = Math.max(1, m.series.min); n <= m.series.max; n++) out.push(n);
  return out;
}

/* ---------------- 参数弹层 ---------------- */
function paramPop(ctl: ReturnType<typeof useCtl>, node: CanvasNode, k: string, anchor: Element) {
  const store = ctl.store; const kind = node.kind as GenKind;
  const cur = () => { const n = store.node(node.id)!; return { g: genOf(n), m: store.modelOf(n) as ModelSpec | undefined }; };
  const set = (patch: Record<string, unknown>) => store.patchGen(node.id, (gg) => ({ params: { ...gg.params, ...patch } as typeof gg.params }));
  if (k === "model") {
    openModelMenu({
      ctl, kind, anchor,
      getCurrentId: () => { const live = store.node(node.id); return live ? store.modelOf(live)?.id : undefined; },
      onCurrentRemoved: () => {
        const live = store.node(node.id);
        if (live && !store.modelOf(live)) {
          const fallback = store.defaultModel(kind);
          if (fallback) store.patchGen(node.id, (gg) => ({ params: clampParams(kind, gg.params, fallback) }));
        }
      },
      onPick: (spec) => {
        store.patchGen(node.id, (gg) => ({ params: clampParams(kind, gg.params, spec) }));
        if (kind === "video") afterInputsChanged(store, node.id);
      },
    });
    return;
  }
  const { m } = cur();
  // 没配置模型：仍把同一套控件渲染出来（灰显），顶部保留引导 + 「打开模型设置」；有模型时行为不变。
  const dis = !m;
  const mm = m || placeholderSpec(kind);
  // 参数弹层统一挂 param-pop：走「小弹层加厚底」那套磨砂玻璃（和模型菜单 / 生成态浮层一致），
  // 不挂的话会退回大面积用的 70% 薄玻璃，画布内容透上来深浅不匀
  const pop = (render: (close: () => void) => React.ReactNode, cls?: string, capHeight?: number) => openPop(anchor, (close) => <>
    {dis ? <>
      <div className="mh">{TYPE_LABEL[kind]}参数</div>
      <div className="gp-nomodel" data-nomodel><Icon name="alert" size="s" /><span>还没有可用的{TYPE_LABEL[kind]}模型：下面是可调档位（灰显），添加模型后即可修改。</span></div>
      {ctl.host.openModelSettings ? <button className="mi" data-k="open-models" onClick={() => { close(); ctl.host.openModelSettings?.(); }}><Icon name="settings" size="s" />打开模型设置</button> : null}
      <div className="msep" />
    </> : null}
    {!dis && mm.capsUnverified ? <div className="gp-nomodel" data-caps-unverified><Icon name="alert" size="s" /><span>能力未校验：能力表（/api/model-caps）这次没拿到，下面的参数是按模型名兜底的；后台拿到真数据后会自动重载。</span></div> : null}
    {render(close)}
  </>, "up", "left", cls ? "param-pop " + cls : "param-pop", capHeight);
  if (k === "think") return pop((close) => {
    const levels = thinkLevelsFor(store.modelOf(node));
    const curThink = String((cur().g.params as TextParams).think || "");
    return <>
      <div className="mh">模型强度 · {mm.name}</div>
      {levels.map((lv) => <button key={lv} className={"mi" + (curThink === lv ? " on" : "")} data-think={lv} aria-pressed={curThink === lv} onClick={() => { close(); set({ think: lv }); }}>
        <span className="ic"><Icon name="gauge" size="s" /></span>
        <span>{thinkLevelLabel(lv)}<span className="d">{lv.toUpperCase()} · 越强越慢，推理更深</span></span>
        {curThink === lv ? <span className="k"><Icon name="check" size="s" /></span> : null}
      </button>)}
      <div className="msep" />
      <button className={"mi" + (curThink ? "" : " on")} data-think="default" aria-pressed={!curThink} onClick={() => { close(); set({ think: undefined }); }}>
        <span className="ic"><Icon name="gauge" size="s" /></span>
        <span>默认<span className="d">不指定强度，交给模型自己决定</span></span>
        {curThink ? null : <span className="k"><Icon name="check" size="s" /></span>}
      </button>
    </>;
  });
  if (k === "quality") return pop(() => {
    // 质量档来自 caps：auto 和「默认」都不发字段，合并成第一档（caps 没有 auto 时第一档叫「默认」）
    const choices = qualityChoices(store.modelOf(node));
    const labels = Object.fromEntries(choices.map((choice) => [choice.value, choice.label]));
    const curQuality = String((cur().g.params as ImageParams).quality || "");
    return <EffortSlider
      levels={choices.map((choice) => choice.value)}
      labels={labels}
      label="质量"
      hint="档位越高，画质越精细，耗时越长"
      leftLabel="更低"
      rightLabel="更高"
      recommended={null}
      showRestore={false}
      value={isQualityDefault(curQuality) ? choices[0].value : curQuality}
      onChange={(level) => set({ quality: !level || level.toLowerCase() === "auto" ? undefined : level })}
    />;
  }, "quality-pop");
  if (k === "thinking") return pop((close) => {
    const curThinking = (cur().g.params as ImageParams).thinking;
    const rows: Array<{ key: string; label: string; desc: string; value: boolean | undefined }> = [
      { key: "default", label: "默认", desc: "由模型决定，不发这个参数", value: undefined },
      { key: "on", label: "开", desc: "先想一遍再画，细节更准、更慢", value: true },
      { key: "off", label: "关", desc: "跳过思考直接出图，更快", value: false },
    ];
    return <>
      <div className="mh">先思考 · {mm.name}</div>
      {rows.map(({ key, label, desc, value }) => {
        const picked = key === "default" ? curThinking !== true && curThinking !== false : curThinking === value;
        return <button key={key} className={"mi" + (picked ? " on" : "")} data-thinking={key} aria-pressed={picked} onClick={() => { close(); set({ thinking: value }); }}>
          <span className="ic"><Icon name="brain" size="s" /></span>
          <span>{label}<span className="d">{desc}</span></span>
          {picked ? <span className="k"><Icon name="check" size="s" /></span> : null}
        </button>;
      })}
    </>;
  });
  if (k === "skill") return pop((close) => {
    const skills = (mm.skill || []).map((value) => String(value).toLowerCase());
    const currentSkill = String((cur().g.params as ImageParams).skill || "").toLowerCase();
    const picked = skills.includes(currentSkill) ? currentSkill : skills[0];
    return <>
      <div className="mh">用途 · {mm.name}</div>
      {skills.map((value) => <button key={value} className={"mi" + (picked === value ? " on" : "")} data-skill={value} aria-pressed={picked === value} onClick={() => { close(); set(value === "webpage" ? { skill: value, length: undefined } : { skill: value }); }}>
        <span className="ic"><Icon name="layout" size="s" /></span>
        <span>{LONG_SKILL_LABEL[value] || value}<span className="d">{value === "webpage" ? "网页长图：参考图按角色给（1 张风格图 + 1 张主体图）" : "电商长图：可用参考图（≤" + (mm.maxRefs || 3) + " 张）"}</span></span>
        {picked === value ? <span className="k"><Icon name="check" size="s" /></span> : null}
      </button>)}
    </>;
  });
  if (k === "length") return pop((close) => {
    const lengths = (mm.length || []).map((value) => String(value).toLowerCase());
    const currentLength = String((cur().g.params as ImageParams).length || "").toLowerCase();
    const picked = lengths.includes(currentLength) ? currentLength : (lengths.includes("medium") ? "medium" : lengths[0]);
    return <>
      <div className="mh">篇幅 · 电商长图</div>
      {lengths.map((value) => <button key={value} className={"mi" + (picked === value ? " on" : "")} data-length={value} aria-pressed={picked === value} onClick={() => { close(); set({ length: value }); }}>
        <span className="ic"><Icon name="list" size="s" /></span>
        <span>{LONG_LENGTH_LABEL[value] || value}{value === "medium" ? <span className="d">默认</span> : null}</span>
        {picked === value ? <span className="k"><Icon name="check" size="s" /></span> : null}
      </button>)}
    </>;
  });
  if (k === "series") return pop((close) => {
    const counts = seriesCounts(mm);
    const currentSeries = Math.floor(Number((cur().g.params as ImageParams).seriesImages)) || 0;
    if (!counts.length) return null;
    return <>
      <div className="mh">系列模式 · {counts[0]}–{counts[counts.length - 1]} 张同一组</div>
      {counts.map((count) => <button key={count} className={"mi" + (currentSeries === count ? " on" : "")} data-series={count} aria-pressed={currentSeries === count} onClick={() => { close(); set({ seriesImages: count }); }}>
        <span className="ic"><Icon name="layers" size="s" /></span>
        <span>{count} 张<span className="d">同一个系列连着出，不按张数拆任务</span></span>
        {currentSeries === count ? <span className="k"><Icon name="check" size="s" /></span> : null}
      </button>)}
      <div className="msep" />
      <button className={"mi" + (currentSeries ? "" : " on")} data-series="off" aria-pressed={!currentSeries} onClick={() => { close(); set({ seriesImages: undefined }); }}>
        <span className="ic"><Icon name="x" size="s" /></span>
        <span>关闭系列模式<span className="d">按张数一次出</span></span>
        {currentSeries ? null : <span className="k"><Icon name="check" size="s" /></span>}
      </button>
    </>;
  });
  if (k === "refroles") return pop((close) => {
    // webpage 模式的参考图按角色发（上游 image_with_roles）：风格图 / 主体图各 ≤1，其余输入不发
    const picked = (cur().g.params as ImageParams).refRoles || {};
    const images = inputsOf(store.state.doc, node.id).filter((x) => x.node.kind === "image");
    const choose = (role: "style" | "subject", id: string) => {
      const other = role === "style" ? "subject" : "style";
      set({ refRoles: { ...picked, [role]: id || undefined, ...(picked[other] === id ? { [other]: undefined } : {}) } });
      afterInputsChanged(store, node.id);
    };
    const rows: Array<["style" | "subject", string, string]> = [
      ["style", "风格图", "定画风与配色，最多 1 张"],
      ["subject", "主体图", "定画面主体（产品/人物），最多 1 张"],
    ];
    return <>
      <div className="mh">角色图 · 网页长图</div>
      <div className="gp-note" data-role-note><Icon name="help" size="s" /><span>网页长图的参考图按角色下发：风格图、主体图各最多 1 张，没指定角色的输入不会发送。</span></div>
      {rows.map(([role, label, desc]) => <div key={role} data-role-group={role}>
        <div className="mh">{label}</div>
        {images.length ? images.map((x) => <button key={role + ":" + x.node.id} className={"mi" + (picked[role] === x.node.id ? " on" : "")} data-role={role} data-node={x.node.id} aria-pressed={picked[role] === x.node.id} onClick={() => { close(); choose(role, x.node.id); }}>
          <span className="ic"><Icon name="image" size="s" /></span>
          <span>{title(x.node)}<span className="d">{desc}</span></span>
          {picked[role] === x.node.id ? <span className="k"><Icon name="check" size="s" /></span> : null}
        </button>) : <div className="row"><span style={{ color: "var(--fg3)", fontSize: 12 }}>先连一张图片进来</span></div>}
        <button className={"mi" + (picked[role] ? "" : " on")} data-role-off={role} aria-pressed={!picked[role]} onClick={() => { close(); choose(role, ""); }}>
          <span className="ic"><Icon name="x" size="s" /></span>
          <span>不用{label}</span>
          {picked[role] ? null : <span className="k"><Icon name="check" size="s" /></span>}
        </button>
      </div>)}
    </>;
  });
  if (k === "ratio") return pop(() => <RatioPop node={node} model={mm} disabled={dis} />);
  if (k === "mj") return pop(() => <MjPop node={node} model={mm} disabled={dis} />);
  if (k === "gifframes") return pop(() => <GifFramePop node={node} model={mm} disabled={dis} />, "gif-frame-pop");
  if (k === "count") return pop((close) => {
    // 张数选项按 caps 的 n_max 展开（modelCaps.ts 的 ui.batch），从多到少排；上限未知时只给 1
    const options = mm.batchUnknown ? [1] : [...(mm.batch?.length ? mm.batch : [1])].sort((a, b) => b - a);
    // SVG 上游强制 n=1；openai-video-proxy 一次只回一张：面板不能还让选 2 / 4
    const oneOnly = outputFormatForRequest((cur().g.params as ImageParams).outputFormat) === "svg" || mm.imageRequestMode === "openai-video-proxy";
    return <><div className="mh">一次生成几张</div>{options.map((c) => <button key={c} className={"mi" + ((cur().g.params as ImageParams).count === c ? " on" : "")} disabled={dis || !mm.batch?.includes(c) || (oneOnly && c > 1)} onClick={() => { close(); set({ count: c }); }}>{c}×<span className="k">{!dis && mm.batch?.includes(c) ? (oneOnly && c > 1 ? "SVG / 代理模式固定 1 张" : c > 1 ? (store.state.ui.batchMode === "stack" ? "堆叠在本节点" : "铺开成新节点") : "") : "该模型不支持"}</span></button>)}
      {/* MJ 上游一次就回 4 张单图、只扣一次费：这里选的只是「取几张进画布」，不是发几次任务 */}
      {mm.mj ? <div className="mh">上游一次出 4 张候选 + 1 张四宫格，这里决定入画布几张；四宫格免费附带</div> : null}
      {seriesCounts(mm).includes(Math.floor(Number((cur().g.params as ImageParams).seriesImages)) || 0) ? <div className="mh">系列模式开启中：张数由「系列模式」决定，这里选的张数不会下发</div> : null}
    </>;
  });
  if (k === "vtimes") return pop((close) => {
    // 只列 caps 声明的次数档（没有 times 的模型面板根本不渲染这个入口）
    const choices = [...new Set((mm.times || []).map(Number).filter((n) => Number.isFinite(n) && n >= 1))].sort((a, b) => b - a);
    return <><div className="mh">一次生成几条</div>{choices.map((c) => <button key={c} className={"mi" + (((cur().g.params as VideoParams).times || 1) === c ? " on" : "")} disabled={dis} onClick={() => { close(); set({ times: c }); }}>{c}×<span className="k">{c > 1 ? `按次数循环发 ${c} 次请求` : "只发一次"}</span></button>)}</>;
  });
  // 生成方式只列这个模型真支持的：caps.modes 里没有的（如 magi-2 的视频编辑 / 延长）不渲染，更不下发
  if (k === "mode") return pop((close) => <><div className="mh">生成方式 · 会按输入自动选择</div>{((Object.keys(VMODES) as Array<keyof typeof VMODES>).filter((x) => (mm.modes || []).includes(x))).map((x) => <button key={x} className={"mi" + ((cur().g.params as VideoParams).mode === x ? " on" : "")} disabled={dis} onClick={() => { close(); set({ mode: x }); }}><span style={{ flex: 1 }}>{x}<span className="d">{x === "参考生视频" ? "最多 " + mm.maxRefs + " 张参考图" : VMODES[x].need}</span></span><span className="k tnum">{VMODES[x].api}</span></button>)}</>);
  if (k === "vratio") return pop(() => <VRatioPop node={node} m={mm} disabled={dis} />);
  // 视频参数是最高的一层（方式 / 分辨率 / 草稿 / 比例 / 时长 / 音频），单独放宽高度上限，别被 420 截掉
  if (k === "vset") return pop(() => <VideoSetPop node={node} m={mm} disabled={dis} />, "vset-pop");
  if (k === "vres") { const vp0 = cur().g.params as VideoParams; const list = mm.res || []; const draftOn = draftActive(vp0, mm); const fixed = draftResolution(mm); return pop((close) => <>
    <div className="mh">分辨率{draftOn ? "（草稿阶段固定 " + fixed + "）" : ""}</div>
    <OptCards cols={list.length} items={list.map((r) => ({ key: r, label: r, on: draftOn ? r === fixed : vp0.res === r, disabled: dis || (draftOn && r !== fixed), pick: () => { close(); set(String(r).toLowerCase() === "4k" ? { res: r } : { res: r, dynamicRange: undefined }); } }))} />
    {draftSupported(mm) ? <DraftRow on={draftOn} disabled={dis} res={fixed} finals={draftFinalResolutions(mm)} expiresDays={draftExpiresDays(mm)} onToggle={() => { close(); set({ draft: !vp0.draft }); }} /> : null}
  </>); }
  if (k === "dur") return pop(() => <DurPop node={node} m={mm} disabled={dis} />);
  if (k === "vgenmode") return pop((close) => <><div className="mh">生成模式</div><div className="seg wrap">{(mm.genModes || []).map((x) => <button key={x} className={(cur().g.params as VideoParams).genMode === x ? "on" : ""} disabled={dis} onClick={() => { close(); set({ genMode: x }); }}>{x}</button>)}</div></>);
  if (k === "vturbo") return pop((close) => <><div className="mh">加速（极速模式）</div><div className="seg"><button className={(cur().g.params as VideoParams).turbo ? "on" : ""} disabled={dis} onClick={() => { close(); set({ turbo: true }); }}>开</button><button className={!(cur().g.params as VideoParams).turbo ? "on" : ""} disabled={dis} onClick={() => { close(); set({ turbo: false }); }}>关</button></div></>);
  if (k === "vaudio") return pop((close) => <><div className="mh">音频</div><div className="seg"><button className={(cur().g.params as VideoParams).sound ? "on" : ""} disabled={dis} onClick={() => { close(); set({ sound: true }); }}>开</button><button className={!(cur().g.params as VideoParams).sound ? "on" : ""} disabled={dis} onClick={() => { close(); set({ sound: false }); }}>关</button></div></>);
  if (k === "akind") return pop((close) => <><div className="mh">类型</div>{(mm.kinds || []).map((x) => <button key={x} className={"mi" + ((cur().g.params as AudioParams).kind === x ? " on" : "")} disabled={dis} onClick={() => { close(); set({ kind: x }); }}>{x}</button>)}</>);
  if (k === "adur") return pop(() => <AudioDurationSlider node={node} model={mm} disabled={dis} />, "adur-pop");
  if (k === "avoice") return pop((close) => <><div className="mh">音色</div>{(mm.voices || []).map((x) => <button key={x} className={"mi" + (((cur().g.params as AudioParams).voice || (mm.voices || [])[0]) === x ? " on" : "")} disabled={dis} onClick={() => { close(); set({ voice: x }); }}>{x}</button>)}</>);
  if (k === "aversion") return pop((close) => <><div className="mh">版本</div>{(mm.aversions || []).map((x) => <button key={x} className={"mi" + (((cur().g.params as AudioParams).version || (mm.aversions || [])[0]) === x ? " on" : "")} disabled={dis} onClick={() => { close(); set({ version: x }); }}>{x}</button>)}</>);
  if (k === "asunoset") return pop(() => <AudioSunoPanel node={node} model={mm} disabled={dis} />, "suno-pop",
    Math.max(240, (anchor instanceof Element ? anchor.getBoundingClientRect().top : innerHeight) - 72));
  if (k === "alyric") return pop((close) => <>
    <div className="mh">歌词</div>
    {([[ "auto", "自适应", "描述灵感，由模型写歌词" ], [ "custom", "自定义", "prompt 当歌词使用" ], [ "instrumental", "纯音乐", "不要歌词" ]] as Array<[AudioParams["lyricMode"], string, string]>).map(([value, label, desc]) =>
      <button key={value} className={"mi" + (String((cur().g.params as AudioParams).lyricMode || "auto") === value ? " on" : "")} disabled={dis} data-lyric-mode={value}
        onClick={() => { close(); set({ lyricMode: value }); }}><span style={{ flex: 1 }}>{label}<span className="d">{desc}</span></span></button>)}
  </>);
  if (k === "output") return pop((close) => <><div className="mh">输出</div>{OUTPUT_MODES.map(([v, l, d]) => <button key={v} className={"mi" + (((cur().g.params as TextParams).output || "text") === v ? " on" : "")} disabled={dis} onClick={() => { close(); set({ output: v }); }}><span className="ic"><Icon name={v === "text" ? "text" : "grid"} size="s" /></span><span>{l}<span className="d">{d}</span></span></button>)}</>);
}

function useNodeParams<T>(node: CanvasNode) { const n = useS((s) => s.doc.nodes.find((x) => x.id === node.id)) || node; return genOf(n).params as T; }
function useSourceBox(node: CanvasNode, kind: GenKind): SourceBox | null {
  const store = useCtl().store;
  const candidate = sourceBoxForNode(store, node, kind);
  const [measured, setMeasured] = useState<SourceBox | null>(null);
  useEffect(() => {
    if (!candidate || (candidate.w > 0 && candidate.h > 0)) { setMeasured(null); return; }
    let alive = true;
    const img = new Image();
    img.onload = () => { if (alive && img.naturalWidth > 0 && img.naturalHeight > 0) setMeasured({ url: candidate.url, w: img.naturalWidth, h: img.naturalHeight }); };
    img.onerror = () => { if (alive) setMeasured(null); };
    img.src = candidate.url;
    return () => { alive = false; img.onload = null; img.onerror = null; };
  }, [candidate?.url, candidate?.w, candidate?.h]);
  if (!candidate) return null;
  if (candidate.w > 0 && candidate.h > 0) return candidate;
  return measured && measured.url === candidate.url ? measured : null;
}

/**
 * 视频草稿模式：分辨率下面一行（不是分辨率选项，所以不占卡片位）。
 * 右侧用画布统一的胶囊开关（`.sw`：36×20 胶囊 + 16px 圆钮，开态走 --solid），
 * 和「记忆开关 / 技能启用 / 广角镜头 / 锁定比例」是同一个控件；行本身也可以点。
 */
function DraftRow({ on, disabled = false, res, finals, expiresDays, onToggle }: { on: boolean; disabled?: boolean; res: string; finals: string[]; expiresDays: number | null; onToggle: () => void }) {
  const caption = finals.length
    ? `草稿 ${res} · 成片可选 ${finals.join(" 或 ")}${expiresDays ? ` · 草稿 ${expiresDays} 天有效` : " · 草稿有效期以服务端为准"}`
    : `草稿 ${res}（该模型没有声明成片档位）`;
  const locked = disabled || !res || !finals.length;
  return <div className="draft-mode" data-p="vdraft" data-vopt="draft" data-on={on ? "" : undefined}
    data-draft-res={res} data-draft-finals={finals.join(",")} data-locked={locked ? "" : undefined} title={caption} onClick={() => { if (!locked) onToggle(); }}>
    <span className="tx">
      <span className="t">草稿模式</span>
      <span className="d">{caption}</span>
    </span>
    <button type="button" className={"sw" + (on ? " on" : "")} role="switch" aria-checked={on}
      aria-label="草稿模式" disabled={locked}
      onClick={(event) => { event.stopPropagation(); onToggle(); }} />
  </div>;
}

const OUTPUT_FORMAT_TIP: Record<string, string> = { "": "PNG / JPG 单张图片", gif: "GIF 循环动画", svg: "SVG 矢量图，可任意放大" };
/** 数字输入：编辑过程只存本地草稿（不夹取、不写回），失焦 / Enter 才 clamp 写回，Esc 回退，上下箭头按 step 立即写回 */
function GifNumberRow({ dataP, label, value, min, max, step, unit, disabled, normalize, onCommit }: {
  dataP: string; label: string; value: number; min: number; max: number; step: number; unit: string; disabled?: boolean;
  normalize: (raw: unknown) => number; onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = (raw: string | null) => {
    setDraft(null);
    const parsed = Number(String(raw ?? "").trim());
    if (!Number.isFinite(parsed) || parsed <= 0) return;
    onCommit(normalize(parsed));
  };
  const nudge = (delta: number) => {
    const parsed = Number(String(draft ?? value).trim());
    const base = Number.isFinite(parsed) && parsed > 0 ? parsed : value;
    setDraft(null);
    onCommit(normalize(base + delta * step));
  };
  return <div className="gif-row" data-p={dataP}>
    <span className="lbl">{label}</span>
    <span className="val">
      <input type="number" min={min} max={max} step={step} value={draft ?? String(value)} disabled={disabled} aria-label={"GIF " + label}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => commit(draft)}
        onKeyDown={(e) => {
          if (e.key === "Enter") { e.preventDefault(); commit(draft); }
          else if (e.key === "Escape") { e.preventDefault(); setDraft(null); }
          else if (e.key === "ArrowUp") { e.preventDefault(); nudge(1); }
          else if (e.key === "ArrowDown") { e.preventDefault(); nudge(-1); }
        }} />
      <span className="unit">{unit}</span>
    </span>
  </div>;
}
/** GIF 帧参数（只有输出格式选到 GIF 时才渲染）：帧数 2–16、每帧时长 20–2000 步进 10 */
function GifFrameRows({ model, params, disabled, onPatch }: { model?: ModelSpec; params: ImageParams; disabled?: boolean; onPatch: (patch: Partial<ImageParams>) => void }) {
  const spec = gifFrameSpec(model);
  return <>
    <div className="mh">GIF 帧</div>
    <GifNumberRow dataP="gif-frame-count" label="帧数" value={gifFrameCountFor(params.frameCount, model)} min={spec.min} max={spec.max} step={1} unit={spec.min + "–" + spec.max + " 帧"} disabled={disabled}
      normalize={(raw) => gifFrameCountFor(raw, model)} onCommit={(next) => onPatch({ frameCount: next })} />
    <GifNumberRow dataP="gif-frame-duration" label="每帧时长" value={gifFrameDurationFor(params.frameDuration, model)}
      min={GIF_FRAME_FALLBACK.durationMin} max={GIF_FRAME_FALLBACK.durationMax} step={GIF_FRAME_FALLBACK.durationStep}
      unit={"ms · " + GIF_FRAME_FALLBACK.durationMin + "–" + GIF_FRAME_FALLBACK.durationMax} disabled={disabled}
      normalize={(raw) => gifFrameDurationFor(raw, model)} onCommit={(next) => onPatch({ frameDuration: next })} />
  </>;
}
/** GIF 帧参数弹层（底栏「N 帧 · Nms」打开）：参数弹层太长要滚动，帧控件单独一屏 */
function GifFramePop({ node, model, disabled }: { node: CanvasNode; model?: ModelSpec; disabled?: boolean }) {
  const store = useCtl().store; const p = useNodeParams<ImageParams>(node);
  const set = (patch: Partial<ImageParams>) => store.patchGen(node.id, (g) => ({ params: { ...(g.params as ImageParams), ...patch } }));
  return <GifFrameRows model={model} params={p} disabled={disabled} onPatch={set} />;
}
function RatioPop({ node, model, disabled = false }: { node: CanvasNode; model?: ModelSpec; disabled?: boolean }) {
  const ctl = useCtl(); const store = ctl.store; const p = useNodeParams<ImageParams>(node); const m = model || store.modelOf(node)!;
  const source = useSourceBox(node, "image");
  const hasSource = !!source;
  const set = (patch: Partial<ImageParams>) => store.patchGen(node.id, (g) => ({ params: { ...(g.params as ImageParams), ...patch } }));
  const shape = (r: string) => ratioShape(r, 20);
  const chooseRatio = (raw: string) => {
    // 原样保存 caps 的取值（auto / adaptive / 自适应 不再统一改写），请求按 caps 原值下发
    const ratio = String(raw || "").trim();
    if (isAutoRatioValue(ratio) && !hasSource) return;
    set({ ratio, sourceSize: isAutoRatioValue(ratio) ? sourceSizeForTier(source, p.size || p.resolution || "1K") : "" });
  };
  const chooseSize = (size: string) => set({ size, resolution: size, ...(isAutoRatioValue(p.ratio) && source ? { sourceSize: sourceSizeForTier(source, size) } : {}) });
  const ratios = [...new Set((m.ratios || []).map((r) => String(r || "").trim()).filter(Boolean))];
  const formats = outputFormatOptions(m);
  const format = outputFormatForRequest(p.outputFormat);
  // 透明背景和 GIF / SVG 互斥（透明只能出 PNG）：区块照常露出并置灰，免得用户以为选了却被打回静态图
  const transparent = p.background === "transparent";
  const animatedFormats = formats.filter((f) => f.value === "gif" || f.value === "svg");
  // openai-video-proxy：后端只按 size 反推 aspect_ratio，分辨率档位 / 背景 / 输出格式 / 联网都不会生效
  const proxy = m.imageRequestMode === "openai-video-proxy";
  const tierNote = imageTierNote(m, p.size || p.resolution);
  return <>
    {proxy ? <div className="gp-note" data-proxy-note><Icon name="help" size="s" /><span>当前平台生图走 openai-video-proxy 代理：只发送提示词 + 画幅 + 参考图，分辨率档位 / 背景 / 输出格式 / 联网 / 张数都会被后端忽略，这里只保留比例。</span></div> : <>
      <div className="mh">分辨率</div>
      <OptCards cols={(m.sizes || []).length} items={(m.sizes || []).map((s) => ({ key: s, label: s, on: (p.size || p.resolution) === s, disabled, pick: () => chooseSize(s) }))} />
      {tierNote ? <div className="gp-note" data-tier-note><Icon name="alert" size="s" /><span>{tierNote}（服务端按能力收敛）</span></div> : null}
    </>}
    {!proxy && (m.exactSizePair || m.minSide || m.sizeStep) ? <div className="gp-note" data-mai-size><Icon name="help" size="s" /><span>精确像素：宽高各自 ≥{m.minSide || 768}、{m.sizeStep || 32} 的倍数向下取（1000 → 992），总像素 ≤4194304；请求里按宽高成对下发，档位算出的尺寸会自动收进范围。</span></div> : null}
    {!proxy && (m.backgroundAllowed || []).length ? <>
      <div className="mh">背景</div>
      <div className="seg" data-p="background-model">
        {(m.backgroundAllowed || []).map((value) => {
          const key = String(value).toLowerCase();
          const on = key === "auto" ? !p.background || String(p.background).toLowerCase() === "auto" : String(p.background || "").toLowerCase() === key;
          return <button key={key} className={on ? "on" : ""} data-background={key} disabled={disabled} onClick={() => set({ background: key === "auto" ? undefined : (key as ImageParams["background"]) })}>{key === "auto" ? "自动" : key === "opaque" ? "不透明" : key}</button>;
        })}
      </div>
    </> : null}
    {!proxy && m.nativeBackground ? <>
      <div className="mh">背景</div>
      <div className="seg" data-p="background">
        <button className={transparent ? "" : "on"} data-background="default" disabled={disabled} onClick={() => set({ background: undefined })}>默认</button>
        <button className={transparent ? "on" : ""} data-background="transparent" disabled={disabled} onClick={() => set({ background: "transparent", outputFormat: undefined })}>透明背景</button>
      </div>
    </> : null}
    <div className="mh">比例</div>
    <OptCards cols={4} items={ratios.map((r) => {
      const needSource = isAutoRatioValue(r) && !hasSource;
      return { key: r, label: ratioDisplayLabel(r), shape: shape(r), on: sameVideoRatio(p.ratio, r), disabled: disabled || needSource, title: needSource ? "需要有参考图或节点已有图" : undefined, pick: () => chooseRatio(r) };
    })} />
    {!proxy && m.search ? <><div className="mh">联网搜索</div><div className="seg"><button className={p.search ? "on" : ""} disabled={disabled} onClick={() => set({ search: true })}>开</button><button className={!p.search ? "on" : ""} disabled={disabled} onClick={() => set({ search: false })}>关</button></div></> : null}
    {!proxy && m.nsfw ? <div className="draft-mode" data-p="insfw" data-nsfw data-on={p.nsfw ? "" : undefined} onClick={() => { if (!disabled) set({ nsfw: p.nsfw !== true }); }}>
      <span className="tx">
        <span className="t">内容审核</span>
        <span className="d">{p.nsfw ? "会先做内容审核，稍慢/可能有审核成本" : "默认关：不请求审核，不产生审核延迟与成本"}</span>
      </span>
      <button type="button" className={"sw" + (p.nsfw ? " on" : "")} role="switch" aria-checked={p.nsfw === true} aria-label="内容审核" disabled={disabled}
        onClick={(event) => { event.stopPropagation(); set({ nsfw: p.nsfw !== true }); }} />
    </div> : null}
    {!proxy && formats.length && (!transparent || animatedFormats.length) ? <>
      <div className="mh">输出格式</div>
      <div className="seg" data-p="output-format">
        {formats.map((f) => <button key={f.value || "static"} className={format === f.value ? "on" : ""} disabled={disabled || transparent} title={OUTPUT_FORMAT_TIP[f.value]} onClick={() => f.value ? set({ outputFormat: f.value, background: undefined, ...(f.value === "svg" ? { count: 1 } : {}) }) : set({ outputFormat: undefined })}>{f.label}</button>)}
      </div>
      {transparent && animatedFormats.length ? <div className="gp-note" data-output-format-transparent><Icon name="alert" size="s" /><span>透明背景只输出 PNG，GIF / SVG 需切回默认背景</span></div> : null}
    </> : null}
    {format === "gif" ? <GifFrameRows model={m} params={p} disabled={disabled} onPatch={set} /> : null}
  </>;
}
/** Midjourney 参数：版本 / 速度 / HD / 风格化（只列服务商规格声明的取值） */
const MJ_STYLIZE = [100, 250, 500, 750, 1000];
function MjPop({ node, model, disabled = false }: { node: CanvasNode; model?: ModelSpec; disabled?: boolean }) {
  const store = useCtl().store; const p = useNodeParams<ImageParams>(node); const m = model || store.modelOf(node)!;
  const spec = m.mj; const cur: MjParams = p.mj || {};
  const set = (patch: Partial<MjParams>) => store.patchGen(node.id, (g) => {
    const prev = (g.params as ImageParams).mj || {}; const next: MjParams = { ...prev, ...patch };
    if (next.hd && !mjHdAllowed(spec, next.version)) next.hd = false; // 换到不支持 HD 的版本就自动关掉
    if (next.draft && !mjDraftAllowed(spec, next.version)) next.draft = false;
    // HD 与 draft 互斥：开一个自动关另一个（后端本地也会 400，这里先挡在 UI 上）
    if (next.hd && next.draft) { if (patch.draft) next.hd = false; else next.draft = false; }
    // raw 是可选开关：只清掉不支持版本上的脏值，切版本不自动打开
    if (next.raw && !mjRawAllowed(spec, next.version)) next.raw = false;
    // 思考模式 thinking（v9 专属）：切到非支持版本自动关掉
    if (next.thinking && !mjThinkingAllowed(spec, next.version)) next.thinking = false;
    // V9 仅支持 fast 速度、不支持 quality：切到 v9 自动收敛
    if (next.version === "9") {
      if (next.speed === "relax") next.speed = "fast";
      delete next.quality;
    }
    return { params: { ...(g.params as ImageParams), mj: next } };
  });
  if (!spec) return null;
  const isV9 = cur.version === "9";
  const hdOk = mjHdAllowed(spec, cur.version);
  const draftOk = mjDraftAllowed(spec, cur.version);
  const rawOk = mjRawAllowed(spec, cur.version);
  const thinkingOk = mjThinkingAllowed(spec, cur.version);
  const draftVersions = spec.draft || [];
  const rawVersions = spec.rawVersions || [];
  const thinkingVersions = spec.thinking || [];
  const qualities = spec.qualities || [];
  const qualityDisallowed = isV9 || /^niji\s*8$/i.test(String(cur.version || ""));
  const draftTitle = !draftOk ? "当前版本不支持 draft" : cur.hd ? "与 HD 互斥：先关掉 HD" : "先出低清草稿，满意后再出成片";
  return <div className="mjpop" data-mjpop>
    {spec.versions.length ? <><div className="mh">版本</div><div className="seg wrap">
      <button className={!cur.version ? "on" : ""} disabled={disabled} onClick={() => set({ version: undefined })}>默认</button>
      {spec.versions.map((v) => <button key={v} data-mjv={v} className={cur.version === v ? "on" : ""} disabled={disabled} onClick={() => set({ version: v })}>{/^niji/i.test(v) ? v.replace(/^niji\s*/i, "Niji ") : "v" + v}</button>)}
    </div></> : null}
    {spec.speeds.length ? <><div className="mh">速度</div><div className="seg">{spec.speeds.map((v) => {
      const relaxBlocked = isV9 && v === "relax";
      return <button key={v} data-mjs={v} className={(cur.speed || "fast") === v ? "on" : ""} disabled={disabled || relaxBlocked} title={relaxBlocked ? "v9 仅支持快速通道，不支持慢速" : undefined} onClick={() => set({ speed: v })}>{MJ_SPEED_LABEL[v] || v}</button>;
    })}</div></> : null}
    {spec.hd.length ? <><div className="mh">高清 HD</div><div className="seg">
      <button data-mjhd="on" className={cur.hd ? "on" : ""} disabled={disabled || !hdOk || !!cur.draft} title={!hdOk ? "当前版本不支持 HD" : cur.draft ? "与 draft 互斥：先关掉 draft" : undefined} onClick={() => set({ hd: true, draft: false })}>开</button>
      <button className={!cur.hd ? "on" : ""} disabled={disabled} onClick={() => set({ hd: false })}>关</button>
    </div></> : null}
    {thinkingVersions.length ? <><div className="mh">思考模式 thinking</div><div className="seg">
      <button data-mjthinking="on" className={cur.thinking ? "on" : ""} disabled={disabled || !thinkingOk} title={thinkingOk ? "适合复杂提示词，可与 HD 同开（额外计费）" : "思考模式仅支持 v9"} onClick={() => set({ thinking: true })}>开</button>
      <button data-mjthinking="off" className={!cur.thinking ? "on" : ""} disabled={disabled} onClick={() => set({ thinking: false })}>关</button>
    </div></> : null}
    {draftVersions.length ? <><div className="mh">草稿 draft</div><div className="seg">
      <button data-mjdraft="on" className={cur.draft ? "on" : ""} disabled={disabled || !draftOk || !!cur.hd} title={draftTitle} onClick={() => set({ draft: true, hd: false })}>开</button>
      <button data-mjdraft="off" className={!cur.draft ? "on" : ""} disabled={disabled} onClick={() => set({ draft: false })}>关</button>
    </div></> : null}
    {spec.hd.length && draftVersions.length ? <div className="mj-note" data-mj-mutex>HD 与 draft 互斥：开一个自动关另一个；切到不支持的版本会自动关闭。</div> : null}
    <div className="mh">风格化</div><div className="seg wrap">
      <button className={typeof cur.stylize !== "number" ? "on" : ""} disabled={disabled} onClick={() => set({ stylize: undefined })}>默认</button>
      {MJ_STYLIZE.map((v) => <button key={v} className={cur.stylize === v ? "on" : ""} disabled={disabled} onClick={() => set({ stylize: v })}>{v}</button>)}
    </div>
    {qualities.length ? <><div className="mh">质量 quality</div><div className="seg wrap">
      <button className={typeof cur.quality !== "number" ? "on" : ""} disabled={disabled || qualityDisallowed} title={qualityDisallowed ? "当前版本不支持 quality" : undefined} onClick={() => set({ quality: undefined })}>默认</button>
      {qualities.map((v) => <button key={v} data-mjq={v} className={cur.quality === v ? "on" : ""} disabled={disabled || qualityDisallowed} title={qualityDisallowed ? "当前版本不支持 quality" : undefined} onClick={() => set({ quality: v })}>{v}</button>)}
    </div></> : null}
    {rawVersions.length ? <><div className="mh">raw</div><div className="seg">
      <button data-mjraw="on" className={cur.raw ? "on" : ""} disabled={disabled || !rawOk} title={rawOk ? "原始风格：更贴近提示词，少自动美化" : "当前版本不支持 raw（仅 v8.2）"} onClick={() => set({ raw: true })}>开</button>
      <button data-mjraw="off" className={!cur.raw ? "on" : ""} disabled={disabled} title={cur.raw ? "关闭后按上游默认风格出图" : undefined} onClick={() => set({ raw: false })}>关</button>
    </div>
    <div className="mj-note" data-mj-raw-note>{rawOk ? "raw 默认关闭：开启后按原始风格出图（不自动美化）" : "raw 只在 v8.2 生效，其它版本不发这个字段"}</div></> : null}
  </div>;
}
function SegPop({ node, groups }: { node: CanvasNode; groups: Array<[string, "ratio" | "res", string[]]> }) {
  const store = useCtl().store; const p = useNodeParams<VideoParams>(node);
  return <>{groups.map(([label, key, list]) => <div key={key}><div className="mh">{label}</div><div className="seg">{list.map((v) => <button key={v} className={p[key] === v ? "on" : ""} onClick={() => store.patchGen(node.id, (g) => ({ params: { ...(g.params as VideoParams), [key]: v } }))}>{v}</button>)}</div></div>)}</>;
}
/**
 * 视频参数合并浮层（TapNow 同款分组）：只列当前模型真正支持的取值 —— 换模型后这里的选项跟着变，
 * 不支持的项不出现（比如只有 8 秒的模型就只剩 8s，不能出声的模型没有「生成音频」）。
 */
function VideoSetPop({ node, m, disabled = false }: { node: CanvasNode; m: ModelSpec; disabled?: boolean }) {
  const store = useCtl().store; const p = useNodeParams<VideoParams>(node);
  const set = (patch: Partial<VideoParams>) => store.patchGen(node.id, (g) => ({ params: { ...(g.params as VideoParams), ...patch } }));
  const shape = (r: string) => ratioShape(r, 16);
  const modes = ((m.modes || []) as VideoMode[]).filter((x) => x in VMODES);
  // 草稿入口只看 caps.draft；草稿步固定档位，其它分辨率禁用（不是静默忽略）
  const draftOn = draftActive(p, m);
  const fixedDraftRes = draftResolution(m);
  // 只有一档画质的模型（magi-2 固定 1080p）不给一个只有一项的分辨率下拉，底栏已经写明这档
  const resChoices = videoResChoices(m);
  const refHint = videoRefHint(m);
  const followsFirstFrame = videoRatioFollowsFirstFrame(m, p.mode);
  const ratios = videoRatioOptions(m, p.mode);
  return <div className="vset" data-vset={m.id}>
    <div className="vset-model"><span className="n">{m.name}</span>{m.specSource === "guess" ? <span className="d">参数按名字推断</span> : <span className="d">这个模型支持的参数</span>}</div>
    {modes.length ? <><div className="mh">生成方式</div><div className="seg wrap">{modes.map((x) => <button key={x} data-vopt={"mode:" + x} className={p.mode === x ? "on" : ""} disabled={disabled} title={VMODES[x].need} onClick={() => set({ mode: x })}>{x}</button>)}</div></> : null}
    {refHint ? <div className="vset-note" data-vset-refs={[m.imageRefMax, m.videoRefMax, m.audioRefMax].map((n) => Number(n) || 0).join("/")}>{refHint}</div> : null}
    {m.refsInferred ? <div className="vset-note" data-vset-refs-unverified>参考图上限服务商没有声明：按保守值 {m.maxRefs} 张发送（实际以服务端为准，超出部分不会发送）</div> : null}
    {(m.res || []).length ? <>
      {resChoices.length ? <>
        <div className="mh">{(m.mjVideo ? "视频规格" : "分辨率") + (draftOn ? "（草稿阶段固定 " + fixedDraftRes + "）" : "")}</div>
        <OptCards cols={resChoices.length} items={resChoices.map((r) => ({ key: r, label: r, on: draftOn ? r === fixedDraftRes : p.res === r, disabled: disabled || (draftOn && r !== fixedDraftRes), attrs: { "data-vopt": "res:" + r }, pick: () => set(String(r).toLowerCase() === "4k" ? { res: r } : { res: r, dynamicRange: undefined }) }))} />
      </> : null}
      {draftSupported(m) ? <DraftRow on={draftOn} disabled={disabled} res={fixedDraftRes} finals={draftFinalResolutions(m)} expiresDays={draftExpiresDays(m)} onToggle={() => set({ draft: !p.draft })} /> : null}
    </> : null}
    {ratios.length ? <>
      <div className="mh">比例</div>
      <OptCards cols={4} items={videoRatioChoices(ratios).map(({ value, label }) => ({ key: value, label, shape: shape(value), on: sameVideoRatio(p.ratio, value), disabled, attrs: { "data-vopt": "ratio:" + value }, pick: () => set({ ratio: value }) }))} />
      {followsFirstFrame ? <div className="vset-note" data-vset-follows>首帧方式画幅跟随首帧：不单独发比例字段，「原图比例」= 用首帧图的画幅</div> : null}
    </> : null}
    <div className="vset-dur" data-vset-dur>
      <DurationSlider node={node} model={m} disabled={disabled} />
    </div>
    {m.mjVideo ? <MjVideoRows node={node} m={m} p={p} disabled={disabled} /> : null}
    {m.audio ? <><div className="mh">生成音频</div><div className="seg"><button data-vopt="sound:on" className={p.sound ? "on" : ""} disabled={disabled} onClick={() => set({ sound: true })}>开启</button><button data-vopt="sound:off" className={!p.sound ? "on" : ""} disabled={disabled} onClick={() => set({ sound: false })}>关闭</button></div></> : null}
    {/* 动态范围：只有 caps.dynamic_range 的模型才出现；hdr 必须配 4K（其它档禁用） */}
    {m.dynamicRange?.length ? <><div className="mh">动态范围</div><div className="seg">
      <button data-vopt="dyn:sdr" className={p.dynamicRange !== "hdr" ? "on" : ""} disabled={disabled} onClick={() => set({ dynamicRange: undefined })}>标准</button>
      <button data-vopt="dyn:hdr" className={p.dynamicRange === "hdr" ? "on" : ""} disabled={disabled || String(p.res || "").toLowerCase() !== "4k"} title={String(p.res || "").toLowerCase() === "4k" ? "4K 高动态范围（HDR）" : "HDR 需要把分辨率选为 4K"} onClick={() => set({ dynamicRange: "hdr" })}>HDR</button>
    </div></> : null}
    {/* 生成档位：只有 caps.gen_modes 的模型才出现（如 flux-3.1-video：quality / fast） */}
    {m.genModes && m.genModes.length > 1 ? <><div className="mh">生成档位</div><div className="seg">
      {m.genModes.map((gm) => <button key={gm} data-vopt={"gmode:" + gm} className={(p.genMode || m.genModes![0]) === gm ? "on" : ""} disabled={disabled} onClick={() => set({ genMode: gm === m.genModes![0] ? undefined : gm })}>{qualityLabel(gm)}</button>)}
    </div></> : null}
    {/* 固定种子：只有 caps.seed 的模型才出现；留空 = 自动种子（客户端随机发，只改比例 / 时长会沿用上一版） */}
    {m.seed ? <div className="draft-mode vseed" data-p="vseed" data-seed={p.seed ?? ""}>
      <span className="tx">
        <span className="t">固定种子</span>
        <span className="d">留空 = 自动：只改比例或时长会沿用上一版的种子，参数不变再生成会换新。相同种子只是更接近，不保证一致</span>
      </span>
      <input className="vseed-in" type="number" min={0} max={2147483647} step={1} inputMode="numeric" placeholder="随机" aria-label="固定种子"
        value={p.seed === undefined || p.seed === null ? "" : String(p.seed)} disabled={disabled}
        onChange={(e) => { const raw = e.target.value.trim(); if (!raw) { set({ seed: undefined }); return; } const n = Math.floor(Number(raw)); if (Number.isFinite(n) && n >= 0 && n <= 2147483647) set({ seed: n }); }}
        onKeyDown={(e) => e.stopPropagation()} />
    </div> : null}
    {/* 水印：只有 caps.watermark 的模型才出现；发送 true / false 明确开关 */}
    {m.watermark ? <div className="draft-mode" data-p="vwatermark" data-watermark data-on={p.watermark ? "" : undefined} onClick={() => { if (!disabled) set({ watermark: p.watermark !== true }); }}>
      <span className="tx">
        <span className="t">水印</span>
        <span className="d">{p.watermark ? "会在成片上加水印" : "默认关：成片不带水印"}</span>
      </span>
      <button type="button" className={"sw" + (p.watermark ? " on" : "")} role="switch" aria-checked={p.watermark === true} aria-label="水印" disabled={disabled}
        onClick={(event) => { event.stopPropagation(); set({ watermark: p.watermark !== true }); }} />
    </div> : null}
    {/* 内容审核开关：只有 caps 带这个布尔位的模型才出现（默认关，只有打开时才随请求发 nsfw_check） */}
    {m.nsfw ? <div className="draft-mode" data-p="vnsfw" data-nsfw data-on={p.nsfw ? "" : undefined} onClick={() => { if (!disabled) set({ nsfw: p.nsfw !== true }); }}>
      <span className="tx">
        <span className="t">内容审核</span>
        <span className="d">{p.nsfw ? "会先做内容审核，稍慢/可能有审核成本" : "默认关：不请求审核，不产生审核延迟与成本"}</span>
      </span>
      <button type="button" className={"sw" + (p.nsfw ? " on" : "")} role="switch" aria-checked={p.nsfw === true} aria-label="内容审核" disabled={disabled}
        onClick={(event) => { event.stopPropagation(); set({ nsfw: p.nsfw !== true }); }} />
    </div> : null}
  </div>;
}
/**
 * Midjourney 图生视频的专属参数（只有 caps.mj_video 的模型渲染）：
 * 视频规格 → video_type（480p/720p，有尾帧自动换 start_end_* 档）、运动幅度 low/high、
 * 批次 1/2/4（费用 ×N）、动效模式（auto 必须复用 MJ 任务，当前固定手动）。
 * 时长上游固定约 5 秒（DurationSlider 只读）、比例跟随首帧（ratios 为空），所以这里都不给。
 */
function MjVideoRows({ node, m, p, disabled = false }: { node: CanvasNode; m: ModelSpec; p: VideoParams; disabled?: boolean }) {
  const store = useCtl().store;
  const set = (patch: Partial<VideoParams>) => store.patchGen(node.id, (g) => ({ params: { ...(g.params as VideoParams), ...patch } }));
  const spec = m.mjVideo;
  if (!spec) return null;
  const motions = spec.motions || [];
  const batches = mjVideoBatchOptions(m);
  const motion = mjVideoMotion(m, p.motion);
  const batch = mjVideoBatch(m, p.mjBatch);
  const { roles } = rolesFor("video", p, m, inputsOf(store.state.doc, node.id));
  const hasEndFrame = [...roles.values()].includes("last_frame");
  // 面板显示的就是真正会发出去的档位：1080p/4k 这类残留值先按最近档收（480p/720p）
  const tier = mjVideoTier(m, p.res);
  const videoType = mjVideoType(m, tier, hasEndFrame);
  const tierLabel = (tier || "按档位") + (hasEndFrame ? " · 首尾帧" : "") + (videoType ? " · " + videoType : " · 后端按档位推导");
  const taskId = String(p.mjTaskId || "").trim();
  const animate = taskId && String(p.animateMode || "").trim() === "auto" ? "auto" : "manual";
  return <>
    <div className="mh">视频类型</div>
    <div className="vset-note" data-mj-video-type={videoType || tier}>{tierLabel}</div>
    {motions.length ? <>
      <div className="mh">运动幅度</div>
      <div className="seg" data-mj-motion={motions.join(",")}>
        {motions.map((value) => <button key={value} className={motion === value ? "on" : ""} data-mj-motion-opt={value} disabled={disabled} onClick={() => set({ motion: value })}>{MJ_VIDEO_MOTION_LABEL[value] || value}</button>)}
      </div>
    </> : null}
    {batches.length ? <>
      <div className="mh">批次</div>
      <div className="seg" data-mj-batch={batches.join(",")}>
        {batches.map((value) => <button key={value} className={batch === value ? "on" : ""} data-mj-batch-opt={value} disabled={disabled} onClick={() => set({ mjBatch: value })}>{value}×</button>)}
      </div>
      <div className="vset-note" data-mj-batch-note>{mjVideoBatchNote(m, batch, tier)}</div>
    </> : null}
    <div className="mh">动效模式</div>
    <div className="seg" data-mj-animate={taskId ? "auto" : "manual"}>
      <button data-mj-animate-opt="manual" className={animate === "manual" ? "on" : ""} disabled={disabled || !!taskId} title="没有复用 MJ 任务时固定手动">手动</button>
      <button data-mj-animate-opt="auto" className={animate === "auto" ? "on" : ""} disabled={disabled || !taskId} title="自动模式必须复用 MJ 任务并指明第 0–3 张候选">自动</button>
    </div>
    <div className="vset-note" data-mj-reuse-note>复用 MJ 出图任务图（task_id + 第 0–3 张）待后续：当前只能直接传首帧图</div>
  </>;
}
function DurPop({ node, m, disabled = false }: { node: CanvasNode; m: ModelSpec; disabled?: boolean }) {
  return <DurationSlider node={node} model={m} disabled={disabled} />;
}

/**
 * 视频比例：取值原样保留 caps 的字面值（auto 就存 auto、adaptive 就存 adaptive）。
 * 以前统一归一成 adaptive，caps 只认 auto 的模型（grok-imagine-1-5-video / flux-3-video）会把 auto 当未知值、发成 1:1。
 */
function videoRatioValue(value: unknown): string { return String(value ?? "").trim(); }
/** 选项按「语义」去重：auto / adaptive / 自适应 只出现一次，但保留 caps 里的原始取值 */
function videoRatioChoices(list: string[]): Array<{ value: string; label: string }> {
  const out: Array<{ value: string; label: string }> = [];
  let autoSeen = false;
  for (const raw of list) {
    const value = videoRatioValue(raw);
    if (!value) continue;
    if (isAutoRatioValue(value)) { if (autoSeen) continue; autoSeen = true; }
    else if (out.some((x) => x.value === value)) continue;
    out.push({ value, label: ratioDisplayLabel(value) });
  }
  return out;
}
/** auto / adaptive / 自适应 视为同一档；其它按字面值比较 */
function sameVideoRatio(a: unknown, b: unknown): boolean { return isAutoRatioValue(a) ? isAutoRatioValue(b) : videoRatioValue(a) === videoRatioValue(b); }

function VRatioPop({ node, m, disabled = false }: { node: CanvasNode; m: ModelSpec; disabled?: boolean }) {
  const store = useCtl().store; const p = useNodeParams<VideoParams>(node);
  const set = (ratio: string) => store.patchGen(node.id, (g) => ({ params: { ...(g.params as VideoParams), ratio: videoRatioValue(ratio) } }));
  const shape = (r: string) => ratioShape(r, 16);
  return <>
    <div className="mh">比例</div>
    <OptCards cols={4} items={videoRatioChoices(videoRatioOptions(m, p.mode)).map(({ value, label }) => ({ key: value, label, shape: shape(value), on: sameVideoRatio(p.ratio, value), disabled, pick: () => set(value) }))} />
    {videoRatioFollowsFirstFrame(m, p.mode) ? <div className="vset-note" data-vset-follows>首帧方式画幅跟随首帧：不单独发比例字段，「原图比例」= 用首帧图的画幅</div> : null}
  </>;
}



/* ---------------- 风格 / 摄影机（对齐 TapNow：4 轮盘浮层 + 风格资产模态） ---------------- */
type CamKey = "body" | "lens" | "focal" | "aperture";

/** 轮盘封面映射（集中一处，换图只改这里）：名称 → public/camera-tiles/<file>.webp；没有映射或加载失败回退下面 CamGlyph 的线条图形 */
const CAM_TILES: { body: Record<string, string>; lens: Record<string, string>; aperture: Record<string, string> } = {
  body: {
    "Sony Venice": "body-sony-venice",
    "Arri Alexa 35": "body-arri-alexa-35",
    "Arri Alexa 65": "body-arri-alexa-65",
    "Red V-Raptor": "body-red-v-raptor",
    "Panavision DXL2": "body-panavision-dxl2",
    "Arricam LT": "body-arricam-lt",
    "ArriFlex 435": "body-arriflex-435",
    "IMAX Keighley": "body-imax-keighley",
    "IMAX Film Camera": "body-imax-film-camera",
  },
  lens: {
    "Zeiss Ultra Prime": "lens-zeiss-ultra-prime",
    "Arri Signature Prime": "lens-arri-signature-prime",
    "Canon K-35": "lens-canon-k-35",
    "Cooke S4": "lens-cooke-s4",
    "Cooke Panchro": "lens-cooke-panchro",
    "Cooke SF 1.8x": "lens-cooke-sf-1-8x",
    "Helios": "lens-helios",
    "Panavision C-series": "lens-panavision-c-series",
    "Panavision Primo": "lens-panavision-primo",
    "Hawk Class X": "lens-hawk-class-x",
  },
  aperture: { "ƒ/1.4": "aperture-f1_4", "ƒ/4": "aperture-f4", "ƒ/11": "aperture-f11" },
};

/** 轮盘小图：成品小图优先；没有映射或图片加载失败时回退单色线条（回退路径保留） */
function CamArt({ kind, name }: { kind: "body" | "lens" | "aperture"; name: string }) {
  const file = CAM_TILES[kind][name] || "";
  const [bad, setBad] = useState(false);
  if (!file || bad) return <CamGlyph kind={kind} />;
  return <img className="gl" src={"./camera-tiles/" + file + ".webp"} alt="" draggable={false} onError={() => setBad(true)} />;
}

/** 单色图形（currentColor 描边）：机身 / 镜头 / 光圈叶片。图片缺失时作为回退，不用 emoji、不做彩色渐变。 */
function CamGlyph({ kind }: { kind: "body" | "lens" | "aperture" | "chip" }) {
  if (kind === "chip") return <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><rect x="2.5" y="7" width="12" height="10" rx="2" /><circle cx="18" cy="12" r="3.2" /><path d="M6.5 7V4.8h4V7" /></svg>;
  if (kind === "lens") return <svg viewBox="0 0 64 64" width="100%" height="100%" aria-hidden="true"><circle cx="32" cy="32" r="21" /><circle cx="32" cy="32" r="13" /><circle cx="32" cy="32" r="5.5" /><path d="M11 27H8v10h3M53 27h3v10h-3" /></svg>;
  if (kind === "aperture") return <svg viewBox="0 0 64 64" width="100%" height="100%" aria-hidden="true"><circle cx="32" cy="32" r="22" /><path d="M32 10l8.5 15.5M54 32l-17 8.5M46 52l-8.5-17M10 32l17-8.5M18 52l8.5-17M46 12l-8.5 17" /><circle cx="32" cy="32" r="4" /></svg>;
  return <svg viewBox="0 0 64 64" width="100%" height="100%" aria-hidden="true"><rect x="5" y="20" width="30" height="22" rx="3" /><circle cx="46" cy="31" r="11" /><circle cx="46" cy="31" r="6" /><path d="M12 20v-5h8v5M5 13h6M38 20l7-5" /></svg>;
}
function StyleGlyph() {
  return <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M11 3.5l1.6 4.4 4.4 1.6-4.4 1.6L11 15.5 9.4 11.1 5 9.5l4.4-1.6z" /><path d="M18 14.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z" /></svg>;
}

/** 摄影机控制浮层：602×272、4 列轮盘、标题 + 保存（保存只关闭）；enter/exit 150ms linear */
function CamLayer({ node, anchor, onClose }: { node: CanvasNode; anchor: HTMLElement | null; onClose: () => void }) {
  const store = useCtl().store;
  const cardRef = useRef<HTMLDivElement>(null);
  const [closing, setClosing] = useState(false);
  const done = useRef(false);
  const close = () => { if (done.current) return; done.current = true; setClosing(true); window.setTimeout(onClose, 150); };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key !== "Escape") return; e.preventDefault(); e.stopPropagation(); close(); };
    const onDown = (e: PointerEvent) => { const t = e.target as Node | null; if (!t || cardRef.current?.contains(t)) return; if (anchor && anchor.contains(t)) return; close(); };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onDown, true);
    return () => { window.removeEventListener("keydown", onKey, true); document.removeEventListener("pointerdown", onDown, true); };
  });
  const live = store.node(node.id) || node;
  const cam = (genOf(live).params as ImageParams).camera;
  const W = 602, H = 272;
  const r = anchor ? anchor.getBoundingClientRect() : null;
  const left = r ? Math.max(8, Math.min(r.left, window.innerWidth - W - 8)) : 8;
  const top = r ? Math.max(8, r.top - H - 8) : 8;
  const set = (patch: Partial<CameraParams>) => store.patchGen(node.id, (gg) => ({ params: { ...gg.params, camera: { ...(gg.params as ImageParams).camera, ...patch } } }));
  const idx = (k: CamKey) => Math.max(0, Math.min(CAMERAS[k].length - 1, cam[k]));
  const cols: Array<{ key: CamKey; items: ReadonlyArray<string | number> }> = [
    { key: "body", items: CAMERAS.body }, { key: "lens", items: CAMERAS.lens }, { key: "focal", items: CAMERAS.focal }, { key: "aperture", items: CAMERAS.aperture },
  ];
  const label = (k: CamKey) => (k === "focal" ? CAMERAS.focal[idx(k)] + "mm" : String(CAMERAS[k][idx(k)]));
  const host = document.querySelector(".cn-root");
  if (!host) return null;
  return createPortal(<div className={"campop" + (closing ? " closing" : "")} style={{ left, top }} data-campop role="dialog" aria-label="摄影机控制"
    data-cam-body={cam.body} data-cam-lens={cam.lens} data-cam-focal={cam.focal} data-cam-aperture={cam.aperture}>
    <div className="cam-card" ref={cardRef}>
      <div className="cam-hd"><b>摄影机控制</b><button type="button" className="cam-save" data-cam-save title="关闭（改轮盘即时生效，不用保存）" onClick={close}>保存</button></div>
      <div className="cam-wheels">
        {cols.map((col) => {
          const i = idx(col.key);
          return <div key={col.key} className="cam-col" data-cam-col={col.key} data-count={col.items.length}>
            <div className="cam-win">
              <div className="cam-track" style={{ transform: "translateY(" + (42 - 80 * i) + "px)" }}>
                {col.items.map((name, k) => <button key={String(name)} type="button" data-cam-item={col.key + ":" + k} data-cam-name={String(name)} data-on={k === i ? "1" : "0"} aria-label={String(name)}
                  className={"cam-item" + (k === i ? " on" : "") + (col.key === "focal" ? " num" : "")} onClick={() => set({ [col.key]: k } as Partial<CameraParams>)}>
                  {col.key === "focal" ? <span className="n">{name}mm</span> : <span className="g"><CamArt kind={col.key} name={String(name)} /></span>}
                  {col.key === "body" && k === i ? <i className="badge">DIGITAL</i> : null}
                </button>)}
              </div>
            </div>
            <div className="cam-label" data-cam-label={col.key} title={label(col.key)}>{label(col.key)}</div>
          </div>;
        })}
      </div>
    </div>
  </div>, host);
}

type AssetLib = { id: string; name: string; visibility?: string; access?: string };
type AssetItem = { id: string; title?: string; kind?: string; mediaKind?: string; media?: { kind?: string }; coverRef?: string; resourceRef?: string; previewUrl?: string; url?: string; prompt?: string };
type AssetCmd = (r: Record<string, unknown>) => Promise<Record<string, unknown>>;
const assetCmd = (): AssetCmd | null => { const c = hostRoot<{ canvas?: { command?: AssetCmd } }>()?.canvas?.command; return typeof c === "function" ? c : null; };
const assetRefOf = (it: AssetItem) => it.resourceRef || it.coverRef || it.url || it.previewUrl || "";
const isPersonalLib = (l: AssetLib) => l.access === "owner" && String(l.visibility || "").toUpperCase() === "PRIVATE";
/** 资产没有文件夹字段：按 kind / 标题归类（归不进就是 Others，不编造） */
const folderOfAsset = (it: AssetItem): string => {
  const k = String(it.kind || it.mediaKind || it.media?.kind || "").toLowerCase();
  const t = String(it.title || "").toLowerCase();
  if (/style|风格/.test(k) || /风格/.test(t)) return "style";
  if (/character|role|角色/.test(k) || /角色/.test(t)) return "character";
  if (/scene|场景/.test(k) || /场景/.test(t)) return "scene";
  if (/prop|道具/.test(k) || /道具/.test(t)) return "prop";
  if (/audio|sound|音效/.test(k) || /音效/.test(t)) return "audio";
  return "others";
};
const STYLE_FOLDERS: Array<{ id: string; name: string; me: boolean; team: boolean }> = [
  { id: "fav", name: "收藏", me: true, team: false },
  { id: "character", name: "角色", me: true, team: true },
  { id: "scene", name: "场景", me: true, team: true },
  { id: "prop", name: "道具", me: true, team: true },
  { id: "style", name: "风格", me: true, team: true },
  { id: "audio", name: "音效", me: true, team: true },
  { id: "others", name: "Others", me: true, team: true },
];

/** 风格缩略图位：有真实资产就显示该资产图，没有就用色块；24×24 圆角 6 + 1px 描边（选中 2px 主色） */
function StyleDot({ src }: { src?: string }) {
  if (!src) return <span className="dot" />;
  // 24px 圆点：缩略图 256 档足够，没必要为一行风格色块解码原图
  return <span className="dot"><ThumbImg src={src} width={24} fallback={null} /></span>;
}

function StylePeek({ src, name, top }: { src: string; name: string; top: number }) {
  // 悬停预览显示 160×160：给 160 档（缩略图 512），够清晰又不用拉原图
  return <div className="style-peek" data-style-peek={name} style={{ top }} aria-hidden="true"><ThumbImg src={src} width={160} fallback={<span />} /><span>{name}</span></div>;
}

/** 选择风格图片：360×528 居中模态（TapNow 无进出动效，这里照做）；个人/团队 + 搜索 + 可折叠文件夹 + 取消/确认 */
function StyleLayer({ node, onClose }: { node: CanvasNode; onClose: () => void }) {
  const ctl = useCtl(); const store = ctl.store;
  const [tab, setTab] = useState<"me" | "team">("me");
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<string[]>([]);
  const [libs, setLibs] = useState<AssetLib[] | null>(null);
  const [assets, setAssets] = useState<AssetItem[]>([]);
  const [err, setErr] = useState("");
  const [pickAsset, setPickAsset] = useState<AssetItem | null>(null);
  /** 悬停大图：在弹窗右侧和这一行对齐显示 160×160 预览（没有图就不显示） */
  const [peek, setPeek] = useState<{ src: string; name: string; top: number } | null>(null);
  const dlgRef = useRef<HTMLDivElement>(null);
  const peekAt = (row: HTMLElement, src: string, name: string) => {
    const box = dlgRef.current?.getBoundingClientRect();
    if (!src || !box) { setPeek(null); return; }
    const r = row.getBoundingClientRect();
    setPeek({ src, name, top: Math.max(0, Math.min(box.height - 196, r.top - box.top + r.height / 2 - 98)) });
  };
  const cmd = assetCmd();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key !== "Escape") return; e.preventDefault(); e.stopPropagation(); onClose(); };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  useEffect(() => {
    if (!cmd) { setLibs([]); return; }
    void cmd({ type: "canvas/assetLibrary/list" }).then((r) => setLibs(r && r.ok ? ((r.libraries as AssetLib[]) || []) : [])).catch(() => { setLibs([]); setErr("读取资产库失败"); });
  }, [cmd]);
  const pool = (libs || []).filter((l) => (tab === "team" ? !isPersonalLib(l) : isPersonalLib(l)));
  useEffect(() => {
    if (!cmd || !pool.length) { setAssets([]); return; }
    let dead = false;
    void (async () => {
      const all: AssetItem[] = [];
      for (const lib of pool) {
        const r = await cmd({ type: "canvas/assetLibrary/get", libraryId: lib.id }).catch(() => null);
        if (r && r.ok && Array.isArray(r.items)) all.push(...(r.items as AssetItem[]));
      }
      if (!dead) setAssets(all);
    })();
    return () => { dead = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cmd, tab, libs]);
  const kw = q.trim().toLowerCase();
  const rowsOf = (folder: string): AssetItem[] => assets.filter((it) => folderOfAsset(it) === folder && (!kw || [it.title, it.prompt].join(" ").toLowerCase().includes(kw)));
  const toggle = (id: string) => setOpen((list) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]));
  const confirm = () => {
    if (pickAsset) {
      const ref = assetRefOf(pickAsset);
      const live = store.node(node.id);
      if (!ref || !live) { store.toast("这个素材没有可引用的地址，没法作为参考图发送"); onClose(); return; }
      const made = store.newNode("image", live.x - 320, live.y + 40, { title: pickAsset.title || "风格参考", uploaded: true, hist: [{ url: ref }], w: 220, h: 220 });
      store.addNodes([made], [{ id: uid("e"), from: made.id, to: live.id }], { select: false });
      const prompt = genOf(store.node(node.id)!).prompt;
      if (!/参考所给图片的画面风格/.test(prompt)) store.patchGen(node.id, { prompt: (prompt ? prompt + "\n\n" : "") + "参考所给图片的画面风格" });
      store.toast("已把这张图作为风格参考输入：请求会带上它");
      onClose();
      return;
    }
    onClose();
  };
  const host = document.querySelector(".cn-root");
  if (!host) return null;
  return createPortal(<div className="style-mask" data-style-mask onPointerDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="style-dlg" ref={dlgRef} data-style-dlg role="dialog" aria-modal="true" aria-label="选择风格图片">
      {peek ? <StylePeek src={peek.src} name={peek.name} top={peek.top} /> : null}
      <div className="style-hd"><StyleGlyph /><b>选择风格图片</b><span className="sp" /><button type="button" className="style-x" data-style-x aria-label="关闭" onClick={onClose}><Icon name="x" size="s" /></button></div>
      <div className="style-tabs">
        <div className="style-tabwrap" role="tablist">
          <span className="style-slider" style={{ transform: tab === "team" ? "translateX(156px)" : "none" }} />
          <button type="button" role="tab" aria-selected={tab === "me"} className={"style-tab" + (tab === "me" ? " on" : "")} data-style-tab="me" onClick={() => setTab("me")}>个人</button>
          <button type="button" role="tab" aria-selected={tab === "team"} className={"style-tab" + (tab === "team" ? " on" : "")} data-style-tab="team" onClick={() => setTab("team")}>团队</button>
        </div>
      </div>
      <div className="style-search"><Icon name="search" size="s" /><input data-style-search aria-label="搜索风格图片" placeholder="搜索风格图片" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.stopPropagation()} /></div>
      <div className="style-list" data-style-list>
        {STYLE_FOLDERS.filter((f) => (tab === "team" ? f.team : f.me)).map((f) => {
          const opened = open.includes(f.id);
          const kids = rowsOf(f.id);
          return <div key={f.id} className="style-group">
            <button type="button" className={"style-folder" + (opened ? " on" : "")} data-style-folder={f.id} data-open={opened ? "1" : "0"} onClick={() => toggle(f.id)}>
              <span className="style-arrow"><Icon name="down" size="s" /></span>
              <span className="fi"><Icon name="folder" size="s" /></span>
              <span className="fn">{f.name}</span>
            </button>
            {opened ? (kids.length ? <div className="style-kids">{kids.map((it) => <button key={it.id} type="button" className={"style-item" + (pickAsset?.id === it.id ? " on" : "")} data-style-asset={it.id}
                title={it.title || ""} onClick={() => setPickAsset(it)} onPointerEnter={(e) => peekAt(e.currentTarget, assetRefOf(it), it.title || "未命名素材")} onPointerLeave={() => setPeek(null)}><StyleDot src={assetRefOf(it)} /><span className="t">{it.title || "未命名素材"}</span></button>)}</div>
                : <div className="style-empty" data-style-empty>该文件夹暂无素材</div>) : null}
          </div>;
        })}
        {!cmd ? <div className="style-empty" style={{ paddingLeft: 4 }}>素材库只在桌面版可用</div> : null}
        {err ? <div className="style-empty" style={{ paddingLeft: 4 }}>{err}</div> : null}
      </div>
      <div className="style-ft">
        <button type="button" className="style-btn" data-style-cancel onClick={onClose}>取消</button>
        <button type="button" className="style-btn primary" data-style-ok onClick={confirm}>确认</button>
      </div>
    </div>
  </div>, host);
}

/* ---------------- 图片提示词快捷指令（输入 /） ---------------- */
export type PromptShortcut = { id: string; name: string; desc: string; prompt: string; ratio?: string; needRef?: boolean };
export const PROMPT_SHORTCUTS: PromptShortcut[] = [
  { id: "angles9", name: "多角度九宫格", desc: "用连着的参考图出 3×3 九个机位，可再「快速切分」成 9 张", ratio: "1:1", needRef: true,
    prompt: "以参考图中的主体为准，生成一张 3×3 九宫格联系表：九格分别是正面、左前 45°、右前 45°、左侧、右侧、背面、俯拍、仰拍、面部 / 局部特写。九格里主体的外观、服装、材质、颜色和光线完全一致，背景统一，格与格之间用细白线分隔，不加文字。" },
  { id: "story4", name: "四格分镜", desc: "2×2 四个连续镜头，适合先看节奏", ratio: "16:9",
    prompt: "生成一张 2×2 四格分镜图，按从左到右、从上到下的顺序讲一个连续的小情节：建立镜头 → 中景动作 → 特写反应 → 收尾镜头。四格人物和场景保持一致，电影感构图，格与格之间用细白线分隔，不加文字。" },
  { id: "turnaround", name: "角色三视图", desc: "正 / 侧 / 背三视图，白底", ratio: "16:9", needRef: true,
    prompt: "以参考图中的角色为准，生成一张角色设定三视图：从左到右依次是正面、侧面、背面全身站姿，三张比例和高度一致，纯白背景，平光，不加文字和标注。" },
  { id: "product", name: "白底产品图", desc: "电商主图：纯白底、柔光、居中", ratio: "1:1", needRef: true,
    prompt: "以参考图中的产品为准，生成电商白底主图：产品居中，纯白背景，柔和的棚拍光，轻微落地阴影，产品外观、颜色和细节与参考图完全一致，不加文字。" },
];

function SlashList({ onPick, onClose }: { onPick: (s: PromptShortcut) => void; onClose: () => void }) {
  const [hi, setHi] = useState(0);
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); e.stopPropagation(); setHi((h) => (h + (e.key === "ArrowDown" ? 1 : -1) + PROMPT_SHORTCUTS.length) % PROMPT_SHORTCUTS.length); }
      else if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); e.stopPropagation(); setHi((h) => { onPick(PROMPT_SHORTCUTS[h]); return h; }); }
      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); }
    };
    document.addEventListener("keydown", on, true); return () => document.removeEventListener("keydown", on, true);
  }, [onPick, onClose]);
  return <div className="slash-list" data-slash>
    <div className="mh">快捷指令 · ↑↓ 选择，↵ 确定</div>
    {PROMPT_SHORTCUTS.map((sc, i) => <button key={sc.id} className={"mi" + (i === hi ? " hi" : "")} data-sc={sc.id} onMouseMove={() => setHi(i)} onClick={() => onPick(sc)}>
      <Icon name={sc.id === "angles9" ? "grid" : sc.id === "story4" ? "layout" : sc.id === "turnaround" ? "cube" : "image"} size="s" />
      <span className="sl-m"><b>{sc.name}</b><small>{sc.desc}</small></span>{sc.ratio ? <span className="k">{sc.ratio}</span> : null}
    </button>)}
  </div>;
}
