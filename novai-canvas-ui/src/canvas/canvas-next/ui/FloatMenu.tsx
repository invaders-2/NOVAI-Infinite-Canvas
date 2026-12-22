/**
 * 浮动工具条（Floating Dock / Native）：
 *   · 按钮永远固定方块（36×36；手机 32×32）。悬停只换滑块，不撑宽、不挪位。
 *   · 一条工具栏只有一个气泡（.cn-fm-bubble，挂在 .cn-root 下、position: fixed，不受裁剪）：
 *     首次进入 120ms 后出现；已显示时换到旁边按钮，立即换字并 160ms 滑过去；
 *     停留 600ms 才补第二行说明；置灰按钮直接给原因；离开整条 90ms 后淡出。
 *   · 刚出现时指针已经压在条上：指针移动 >6px 或满 500ms 前忽略鼠标点击（防双击穿透）。
 */
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type CSSProperties, type FocusEvent, type MouseEventHandler, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon, type IconName } from "./Icon";
import "./float-menu.css";

/** 首次进入工具条，延迟 120ms 才出气泡（扫过时不要一闪） */
const SHOW_DELAY = 120;
/** 气泡停在同一颗按钮 600ms 后，再补第二行说明 */
const DESC_DELAY = 600;
/** 指针离开整条 90ms 后才淡出（穿过按钮缝隙时不闪） */
const LEAVE_DELAY = 90;
/** 气泡和按钮之间的缝 */
const BUBBLE_GAP = 8;
/** 气泡离画布边缘至少留这么多 */
const BUBBLE_MARGIN = 8;
/** 刚出现时防穿透：指针移动不超过 6px、且不超 500ms 之前，忽略鼠标点击 */
const GUARD_DISTANCE = 6;
const GUARD_MS = 500;
/** 「再来一张」两步确认：第一次点后的 300ms 内忽略点击（双击不能直接生成） */
const CONFIRM_QUIET_MS = 300;
/** 两步确认的等待窗口：3 秒没点就恢复原样 */
const CONFIRM_TIMEOUT_MS = 3000;

/* ---------- 全局最近指针位置：条出现的那一刻用它判「指针是不是已经压在条上」 ---------- */
type PointerMark = { x: number; y: number; type: string };
let lastPointer: PointerMark | null = null;
let pointerTracked = false;
function trackPointer() {
  if (pointerTracked || typeof window === "undefined") return;
  pointerTracked = true;
  const mark = (e: PointerEvent) => { lastPointer = { x: e.clientX, y: e.clientY, type: e.pointerType || "mouse" }; };
  window.addEventListener("pointermove", mark, { capture: true, passive: true });
  window.addEventListener("pointerdown", mark, { capture: true, passive: true });
}
trackPointer();

const inBox = (r: DOMRect, x: number, y: number) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
const buttonDisabled = (btn: HTMLButtonElement) => btn.disabled || btn.getAttribute("aria-disabled") === "true";
const buttonLabel = (btn: HTMLElement) => (btn.dataset.fmLabel || btn.getAttribute("aria-label") || btn.textContent || "").trim();
const buttonTip = (btn: HTMLElement) => (btn.dataset.fmTip || "").trim();
/** 取工具栏里直接挂的按钮（多选条里的计数、运行中文字这类 span 不算） */
const buttonsOf = (menu: HTMLElement) => Array.from(menu.querySelectorAll<HTMLButtonElement>(":scope > .cn-fm-btn"));

export type FloatMenuBarProps = {
  /** 是否显示整条（不传 = 一直显示；显隐交给外面，条自己不猜） */
  show?: boolean;
  className?: string;
  style?: CSSProperties;
  id?: string;
  children: ReactNode;
  /** 透传给容器的 data-* 标记（好选中、好测） */
  data?: Record<string, string>;
  onPointerDown?: MouseEventHandler<HTMLDivElement>;
  onDoubleClick?: MouseEventHandler<HTMLDivElement>;
  /** 指针离开整条（给「再来一张」这类两步确认复位用） */
  onPointerLeave?: () => void;
};

type BubbleContent = { label: string; desc: string };

/** 只管视觉 / 动效 / 交互，**不带定位**：给已经有自己定位方案的调用方（节点工具条 #ntb）复用 */
export const FloatMenuBar = forwardRef<HTMLDivElement, FloatMenuBarProps>(function FloatMenuBar({ show = true, className, style, id, children, data, onPointerDown, onDoubleClick, onPointerLeave }, ref) {
  const menuRef = useRef<HTMLDivElement>(null);
  const hlRef = useRef<HTMLSpanElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);

  /** 指针在不在整条里（pointerenter / leave 维护）；换颗看 hitRef */
  const insideRef = useRef(false);
  const hitRef = useRef<HTMLButtonElement | null>(null);
  const hoveredRef = useRef<HTMLButtonElement | null>(null);
  const bubbleBtnRef = useRef<HTMLButtonElement | null>(null);
  const bubbleOnRef = useRef(false);
  const freshBubbleRef = useRef(false);
  const showTimerRef = useRef<number | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const descTimerRef = useRef<number | null>(null);

  /** 防穿透：条刚出现且指针已压在条上时，记下指针位置；移动 >6px 或满 500ms 解禁 */
  const guardRef = useRef<{ x: number; y: number } | null>(null);
  const guardTimerRef = useRef<number | null>(null);

  const [bubble, setBubble] = useState<BubbleContent | null>(null);
  const [bubbleOn, setBubbleOn] = useState(false);
  const [portalHost, setPortalHost] = useState<HTMLElement | null>(null);

  useImperativeHandle(ref, () => menuRef.current as HTMLDivElement, []);

  const setHighlightOpacity = (value: string) => { const hl = hlRef.current; if (hl) hl.style.opacity = value; };

  const clearTimer = (slot: typeof showTimerRef) => {
    if (slot.current !== null) { clearTimeout(slot.current); slot.current = null; }
  };

  const clearGuard = () => {
    guardRef.current = null;
    if (menuRef.current) delete menuRef.current.dataset.guard;
    if (guardTimerRef.current !== null) { clearTimeout(guardTimerRef.current); guardTimerRef.current = null; }
  };

  /** 滑块只跟 36×36 的方块走：按按钮当前矩形摆，宽度就是方块本身的宽（不再有展开增量） */
  const placeHighlight = (btn: HTMLButtonElement) => {
    const menu = menuRef.current, hl = hlRef.current;
    if (!menu || !hl) return;
    const menuRect = menu.getBoundingClientRect();
    const btnRect = btn.getBoundingClientRect();
    const scale = menu.offsetWidth ? menuRect.width / menu.offsetWidth : 1;
    const k = scale > 0 ? scale : 1;
    const PAD = 7;
    const width = Math.max(0, btnRect.width / k);
    const maxW = menu.clientWidth;
    const left = Math.min(Math.max((btnRect.left - menuRect.left) / k, PAD), Math.max(PAD, maxW - PAD - width));
    const height = Math.min(36, Math.max(0, menu.clientHeight - PAD * 2));
    const top = Math.min(Math.max((menu.clientHeight - height) / 2, PAD), Math.max(PAD, menu.clientHeight - PAD - height));
    hl.style.left = left + "px";
    hl.style.top = top + "px";
    hl.style.width = width + "px";
    hl.style.height = height + "px";
    hl.style.opacity = "1";
  };

  const clearBubbleTimers = () => {
    clearTimer(showTimerRef);
    clearTimer(descTimerRef);
  };

  const hideBubble = () => {
    clearBubbleTimers();
    bubbleOnRef.current = false;
    bubbleBtnRef.current = null;
    hoveredRef.current = null;
    hitRef.current = null;
    setBubbleOn(false);
    setHighlightOpacity("0");
  };

  /** 给这一颗显示（或立即换字）气泡；首次出现和已显示时换颗都走这里 */
  const showBubbleFor = (btn: HTMLButtonElement) => {
    const label = buttonLabel(btn);
    const tip = buttonTip(btn);
    const desc = tip && tip !== label ? tip : "";
    const disabled = buttonDisabled(btn);
    const wasOn = bubbleOnRef.current;
    clearTimer(descTimerRef);
    bubbleBtnRef.current = btn;
    bubbleOnRef.current = true;
    freshBubbleRef.current = !wasOn;
    setBubble({ label, desc: disabled ? desc : "" });
    setBubbleOn(true);
    // 置灰按钮直接显示原因；正常的先只显示短标签，600ms 后还停在这一颗才补说明
    if (desc && !disabled) {
      descTimerRef.current = window.setTimeout(() => {
        descTimerRef.current = null;
        if (bubbleBtnRef.current === btn) setBubble((prev) => (prev ? { ...prev, desc } : prev));
      }, DESC_DELAY);
    }
  };

  const syncAt = (clientX: number, clientY: number) => {
    const menu = menuRef.current;
    if (!menu || !insideRef.current) return;
    const hit = buttonsOf(menu).find((btn) => inBox(btn.getBoundingClientRect(), clientX, clientY)) || null;
    if (hit === hitRef.current) return;
    hitRef.current = hit;
    if (!hit) { hoveredRef.current = null; setHighlightOpacity("0"); return; }
    if (buttonDisabled(hit)) { hoveredRef.current = null; setHighlightOpacity("0"); }
    else { hoveredRef.current = hit; placeHighlight(hit); }
    if (bubbleOnRef.current) {
      // 已显示：立即换字 + 滑过去；不重新淡入
      showBubbleFor(hit);
    } else if (showTimerRef.current === null) {
      // 首次进入整条：等 120ms 才出现（期间移到哪颗就显示哪颗）
      showTimerRef.current = window.setTimeout(() => {
        showTimerRef.current = null;
        if (insideRef.current && hitRef.current) showBubbleFor(hitRef.current);
      }, SHOW_DELAY);
    }
  };

  /** 气泡挂到 .cn-root 下：fixed 定位，不吃 #stage 的 overflow: hidden，也不受工具栏 scale 影响 */
  useLayoutEffect(() => {
    if (!portalHost) {
      const host = (menuRef.current?.closest(".cn-root") as HTMLElement | null) || document.body;
      setPortalHost(host);
    }
  }, [portalHost]);

  /** 摆气泡：居中在所指按钮上方 8px；上面放不下就翻到下方；左右钳在画布内 */
  useLayoutEffect(() => {
    if (!bubbleOn) return;
    const el = bubbleRef.current, btn = bubbleBtnRef.current;
    if (!el || !btn) return;
    const br = btn.getBoundingClientRect();
    const w = el.offsetWidth, h = el.offsetHeight;
    const stage = document.getElementById("stage")?.getBoundingClientRect();
    const sl = stage ? stage.left : 0;
    const sr = stage ? stage.right : window.innerWidth;
    const st = stage ? stage.top : 0;
    const sb = stage ? stage.bottom : window.innerHeight;
    const cx = br.left + br.width / 2;
    const x = Math.max(sl + BUBBLE_MARGIN, Math.min(cx - w / 2, sr - BUBBLE_MARGIN - w));
    const above = br.top - BUBBLE_GAP - h >= st + BUBBLE_MARGIN;
    let y = above ? br.top - BUBBLE_GAP - h : br.bottom + BUBBLE_GAP;
    if (!above) y = Math.min(y, Math.max(st + BUBBLE_MARGIN, sb - BUBBLE_MARGIN - h)); // 下方也放不下就钳住，别被裁
    const transform = "translate3d(" + Math.round(x) + "px, " + Math.round(y) + "px, 0)";
    if (freshBubbleRef.current) {
      // 首次出现直接到位（淡入），不能从 (0,0) 滑过来
      el.style.transition = "none";
      el.style.transform = transform;
      void el.offsetWidth;
      el.style.transition = "";
      freshBubbleRef.current = false;
    } else {
      el.style.transform = transform;
    }
    el.dataset.side = above ? "top" : "bottom";
  }, [bubbleOn, bubble]);

  /**
   * 新出现（挂载 / show=true）时，若指针已压在条上：开防穿透。
   * 必须用 useEffect 而不是 useLayoutEffect：父层 SelectionUI 的 layout effect 才把 #ntb 从 OFFSCREEN 挪到
   * 正确位置（React 的 layout effect 先子后父），在这里量才能量到真正盖住指针的那条。
   */
  useEffect(() => {
    if (!show) return;
    const menu = menuRef.current;
    if (!menu) return;
    const rect = menu.getBoundingClientRect();
    const lp = lastPointer;
    const onPoint = !!lp && lp.type !== "touch" && inBox(rect, lp.x, lp.y);
    let hovering = false;
    try { hovering = menu.matches(":hover"); } catch { /* 老浏览器没有 :hover 匹配也靠 lastPointer */ }
    if (!onPoint && !hovering) return;
    guardRef.current = { x: lp ? lp.x : rect.left + rect.width / 2, y: lp ? lp.y : rect.top + rect.height / 2 };
    menu.dataset.guard = "1";
    if (guardTimerRef.current !== null) clearTimeout(guardTimerRef.current);
    guardTimerRef.current = window.setTimeout(() => { clearGuard(); }, GUARD_MS);
  }, [show]);

  /** 防穿透解禁：指针动了超过 6px */
  useEffect(() => {
    if (!show) return;
    const onMove = (e: PointerEvent) => {
      const g = guardRef.current;
      if (g && Math.hypot(e.clientX - g.x, e.clientY - g.y) > GUARD_DISTANCE) clearGuard();
    };
    window.addEventListener("pointermove", onMove, { capture: true, passive: true });
    return () => window.removeEventListener("pointermove", onMove, true);
  }, [show]);

  /** show 变 false（取消选中 / 开始拖动）立刻收起，别等指针事件 */
  useEffect(() => {
    if (show) return;
    insideRef.current = false;
    clearTimer(showTimerRef);
    clearTimer(hideTimerRef);
    hideBubble();
  }, [show]);

  useEffect(() => () => { clearTimer(showTimerRef); clearTimer(descTimerRef); clearTimer(hideTimerRef); clearGuard(); }, []);

  const onEnter = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "touch") return; // 触屏不出气泡
    insideRef.current = true;
    clearTimer(hideTimerRef);
    syncAt(e.clientX, e.clientY);
  };

  const onLeave = () => {
    insideRef.current = false;
    hitRef.current = null;
    hoveredRef.current = null;
    clearTimer(showTimerRef);
    setHighlightOpacity("0");
    clearTimer(hideTimerRef);
    hideTimerRef.current = window.setTimeout(() => { hideTimerRef.current = null; hideBubble(); }, LEAVE_DELAY);
    onPointerLeave?.();
  };

  /** 键盘 :focus-visible 也出气泡（不撑宽） */
  const onFocus = (e: FocusEvent<HTMLDivElement>) => {
    const btn = (e.target as HTMLElement).closest?.(".cn-fm-btn") as HTMLButtonElement | null;
    if (!btn || !menuRef.current?.contains(btn)) return;
    let visible = false;
    try { visible = btn.matches(":focus-visible"); } catch { visible = true; }
    if (!visible) return;
    insideRef.current = true;
    hitRef.current = btn;
    clearTimer(hideTimerRef);
    if (buttonDisabled(btn)) setHighlightOpacity("0");
    else { hoveredRef.current = btn; placeHighlight(btn); }
    showBubbleFor(btn);
  };

  const onBlur = (e: FocusEvent<HTMLDivElement>) => {
    const next = e.relatedTarget as Node | null;
    if (next && menuRef.current?.contains(next)) return;
    if (hitRef.current) hitRef.current = null;
    if (bubbleOnRef.current) {
      insideRef.current = false;
      clearTimer(hideTimerRef);
      hideTimerRef.current = window.setTimeout(() => { hideTimerRef.current = null; hideBubble(); }, LEAVE_DELAY);
    }
  };

  const block = (e: React.SyntheticEvent) => e.stopPropagation();

  const host = portalHost || (typeof document !== "undefined" ? document.body : null);

  return (
    <div
      ref={menuRef}
      id={id}
      className={"cn-fm" + (show ? " on" : "") + (className ? " " + className : "")}
      style={style}
      {...(data || {})}
      onPointerEnter={onEnter}
      onPointerLeave={onLeave}
      onPointerOver={(e) => syncAt(e.clientX, e.clientY)}
      onPointerMove={(e) => syncAt(e.clientX, e.clientY)}
      onFocus={onFocus}
      onBlur={onBlur}
      onClickCapture={(e) => {
        // 键盘触发的 click（detail = 0）一律不拦；只拦「条刚出现时指针已经压在上面」的鼠标点击
        if (guardRef.current && e.detail > 0) { e.preventDefault(); e.stopPropagation(); }
      }}
      onPointerDown={(e) => { block(e); onPointerDown?.(e); }}
      onDoubleClick={(e) => { block(e); onDoubleClick?.(e); }}
    >
      {/* 高亮单独放在裁剪层里：条本身不能 overflow:hidden（会裁掉气泡的定位层） */}
      <span className="cn-fm-clip" aria-hidden="true"><span ref={hlRef} className="cn-fm-hl" /></span>
      {children}
      {host && bubble ? createPortal(
        <div ref={bubbleRef} className="cn-fm-bubble" data-on={bubbleOn ? "1" : "0"} data-side="top" role="tooltip" aria-hidden={bubbleOn ? undefined : "true"}>
          <span className="cn-fm-bubble-label">{bubble.label}</span>
          {bubble.desc ? <span className="cn-fm-bubble-desc">{bubble.desc}</span> : null}
        </div>,
        host,
      ) : null}
    </div>
  );
});

export type FloatMenuProps = FloatMenuBarProps;

/** 自带定位的一版（分组工具栏 / 多选条）：浮在节点正上方、居中、按 --zui 反向缩放 */
export const FloatMenu = forwardRef<HTMLDivElement, FloatMenuProps>(function FloatMenu({ className, style, ...rest }, ref) {
  return <FloatMenuBar ref={ref} {...rest} className={"cn-fm-anchored" + (className ? " " + className : "")} style={style} />;
});

/** 贴顶时把节点上方的工具条翻到下方；两边都放不下就把回拉量写进 --dock-shift（本地 px）。 */
export function dockFloatingToolbar(host: HTMLElement | null, k: number) {
  const node = host?.closest(".node") as HTMLElement | null;
  const stage = document.getElementById("stage");
  const bar = host ? (host.classList.contains("cn-fm") ? host : host.querySelector<HTMLElement>(".cn-fm")) : null;
  if (!host || !node || !stage || !bar) return;
  const sr = stage.getBoundingClientRect();
  const nr = node.getBoundingClientRect();
  if (nr.bottom < sr.top || nr.top > sr.bottom) return;
  const margin = 8;
  host.removeAttribute("data-dock");
  host.style.removeProperty("--dock-shift");
  const above = bar.getBoundingClientRect();
  if ((!above.width && !above.height) || above.top >= sr.top + margin) return;
  host.dataset.dock = "below";
  const belowBottom = nr.bottom + 8 + above.height;
  if (belowBottom <= sr.bottom - margin) return;
  const shift = Math.max(0, (belowBottom - (sr.bottom - margin)) / Math.max(.001, k));
  if (shift > .5) host.style.setProperty("--dock-shift", shift.toFixed(2) + "px");
}

export type FloatMenuButtonProps = {
  icon: IconName;
  label: string;
  title?: string;
  disabled?: boolean;
  /** 主操作：常驻一层浅底 */
  primary?: boolean;
  danger?: boolean;
  onClick?: (e: React.MouseEvent<HTMLButtonElement>) => void;
  /** 透传给按钮的 data-* 标记 */
  data?: Record<string, string>;
  /** 图标旁的附加小标（如颜色标记的小圆点） */
  adornment?: ReactNode;
};

/** 工具条按钮：固定 36×36 方块。标签交给同一条工具栏唯一的 .cn-fm-bubble（不再撑宽按钮）。 */
export const FloatMenuButton = forwardRef<HTMLButtonElement, FloatMenuButtonProps>(function FloatMenuButton({ icon, label, title, disabled, primary, danger, onClick, data, adornment }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      className="cn-fm-btn"
      disabled={disabled}
      aria-label={title ?? label}
      data-fm-label={label}
      data-fm-tip={title ?? ""}
      onClick={onClick}
      {...(primary ? { "data-fm-primary": "1" } : {})}
      {...(danger ? { "data-fm-danger": "1" } : {})}
      {...(data || {})}
    >
      <Icon name={icon} />
      {adornment}
    </button>
  );
});

export type FloatMenuConfirmButtonProps = {
  icon: IconName;
  label: string;
  confirmLabel?: string;
  title?: string;
  disabled?: boolean;
  data?: Record<string, string>;
  onConfirm: () => void;
};

/**
 * 两步确认按钮（「再来一张 / 再来一条」）：
 *   · 常驻显示图标 + 文字；两种文字叠在同一个网格格子里，宽度取较宽的那个，切换时整条不动
 *   · 第一次点进入确认态、不调用 onConfirm；300ms 内的点击忽略（双击不能直接生成）
 *   · 3 秒没点、指针离开整条、按 Esc 都恢复原样；确认后立刻同步锁住，连点只新建一个
 */
export const FloatMenuConfirmButton = forwardRef<HTMLButtonElement, FloatMenuConfirmButtonProps>(function FloatMenuConfirmButton({ icon, label, confirmLabel = "确认生成", title, disabled, data, onConfirm }, ref) {
  const [armed, setArmed] = useState(false);
  const localRef = useRef<HTMLButtonElement | null>(null);
  const armedAtRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const lockedRef = useRef(false);

  // 把外面传进来的 ref 和本地 ref 合并（两步确认要拿按钮找整条工具栏）
  const setRefs = (el: HTMLButtonElement | null) => {
    localRef.current = el;
    if (typeof ref === "function") ref(el);
    else if (ref) (ref as React.MutableRefObject<HTMLButtonElement | null>).current = el;
  };

  const clearArmTimer = () => { if (timerRef.current !== null) { clearTimeout(timerRef.current); timerRef.current = null; } };
  const disarm = () => { clearArmTimer(); setArmed(false); };

  useEffect(() => () => clearArmTimer(), []);

  useEffect(() => {
    if (!armed) return;
    const btn = localRef.current;
    const menu = btn?.closest<HTMLElement>(".cn-fm");
    const onLeave = (ev: PointerEvent) => { if (ev.pointerType === "touch") return; disarm(); };
    const onKey = (ev: KeyboardEvent) => { if (ev.key === "Escape") disarm(); };
    menu?.addEventListener("pointerleave", onLeave);
    window.addEventListener("keydown", onKey, true);
    return () => { menu?.removeEventListener("pointerleave", onLeave); window.removeEventListener("keydown", onKey, true); };
  }, [armed]);

  const onClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (disabled || lockedRef.current) return;
    const now = performance.now();
    if (!armed) {
      setArmed(true);
      armedAtRef.current = now;
      clearArmTimer();
      timerRef.current = window.setTimeout(() => { timerRef.current = null; setArmed(false); }, CONFIRM_TIMEOUT_MS);
      return;
    }
    if (now - armedAtRef.current < CONFIRM_QUIET_MS) return;
    lockedRef.current = true;
    clearArmTimer();
    onConfirm();
  };

  return (
    <button
      ref={setRefs}
      type="button"
      className="cn-fm-btn cn-fm-confirm"
      disabled={disabled}
      data-confirm={armed ? "1" : "0"}
      aria-label={armed ? confirmLabel : (title ?? label)}
      data-fm-label={armed ? confirmLabel : label}
      data-fm-tip={title ?? ""}
      onClick={onClick}
      {...(data || {})}
    >
      <Icon name={icon} />
      <span className="cn-fm-confirm-text">
        <span className="cn-fm-confirm-label">{label}</span>
        <span className="cn-fm-confirm-armed">{confirmLabel}</span>
      </span>
    </button>
  );
});
