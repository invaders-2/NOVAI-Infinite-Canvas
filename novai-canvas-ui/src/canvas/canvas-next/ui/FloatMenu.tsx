import { forwardRef, useEffect, useRef, useState, type CSSProperties, type MouseEventHandler, type ReactNode } from "react";
import { Icon, type IconName } from "./Icon";
import "./float-menu.css";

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
};

export const FloatMenuBar = forwardRef<HTMLDivElement, FloatMenuBarProps>(function FloatMenuBar({ show = true, className, style, id, children, data, onPointerDown, onDoubleClick }, ref) {
  return (
    <div
      ref={ref}
      id={id}
      className={"cn-fm" + (show ? " on" : "") + (className ? " " + className : "")}
      style={style}
      inert={!show}
      {...data}
      onPointerDown={(e) => { e.stopPropagation(); onPointerDown?.(e); }}
      onDoubleClick={(e) => { e.stopPropagation(); onDoubleClick?.(e); }}
    >
      {children}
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

/**
 * 「再来一张 / 再来一条」两步确认：第一次点进入确认态（不建节点、不发请求），
 * 300ms 内忽略点击，第二次点才走原来的 onClick；3 秒 / 指针离开整条 / Esc / 换选中节点就恢复原样。
 * 首次点按后在原位置显示确认文字，不改变相邻按钮的位置。
 */
export type FloatMenuConfirmButtonProps = {
  icon: IconName;
  label: string;
  confirmLabel?: string;
  title?: string;
  disabled?: boolean;
  onClick?: (e: React.MouseEvent<HTMLButtonElement>) => void;
  data?: Record<string, string>;
};

export const FloatMenuConfirmButton = forwardRef<HTMLButtonElement, FloatMenuConfirmButtonProps>(function FloatMenuConfirmButton({ icon, label, confirmLabel = "确认生成", title, disabled, onClick, data }, ref) {
  const [armed, setArmed] = useState(false);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const armedAtRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const lockedRef = useRef(false);

  const setRefs = (el: HTMLButtonElement | null) => {
    btnRef.current = el;
    if (typeof ref === "function") ref(el);
    else if (ref) (ref as { current: HTMLButtonElement | null }).current = el;
  };
  const clearTimer = () => { if (timerRef.current !== null) { clearTimeout(timerRef.current); timerRef.current = null; } };
  const disarm = () => { clearTimer(); setArmed(false); };

  useEffect(() => () => clearTimer(), []);
  useEffect(() => {
    if (!armed) return;
    const menu = btnRef.current?.closest<HTMLElement>(".cn-fm");
    const onLeave = (ev: PointerEvent) => { if (ev.pointerType !== "touch") disarm(); };
    const onKey = (ev: KeyboardEvent) => { if (ev.key === "Escape") disarm(); };
    menu?.addEventListener("pointerleave", onLeave);
    window.addEventListener("keydown", onKey, true);
    return () => { menu?.removeEventListener("pointerleave", onLeave); window.removeEventListener("keydown", onKey, true); };
  }, [armed]);

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (disabled || lockedRef.current) return;
    const now = performance.now();
    if (!armed) {
      setArmed(true);
      armedAtRef.current = now;
      clearTimer();
      timerRef.current = window.setTimeout(() => { timerRef.current = null; setArmed(false); }, 3000);
      return;
    }
    if (now - armedAtRef.current < 300) return; // 双击不能直接生成
    lockedRef.current = true;
    clearTimer();
    onClick?.(e);
  };

  return (
    <button ref={setRefs} type="button" className="cn-fm-btn" data-confirm={armed ? "1" : "0"} aria-label={armed ? confirmLabel : label} data-fm-label={armed ? confirmLabel : label} aria-description={title} disabled={disabled} onClick={handleClick} {...(data || {})}>
      {armed ? <span>确认</span> : <Icon name={icon} />}
    </button>
  );
});

/** 工具条按钮：图标固定，名称在悬停或键盘聚焦时显示 */
export const FloatMenuButton = forwardRef<HTMLButtonElement, FloatMenuButtonProps>(function FloatMenuButton({ icon, label, title, disabled, primary, danger, onClick, data, adornment }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      className="cn-fm-btn"
      aria-label={label}
      aria-description={title !== label ? title : undefined}
      data-fm-label={label}
      disabled={disabled}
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
