/**
 * 节点编辑器展开弹层：GenPanel 在 expanded 时把同一份 UI 经 portal 挂到这里，
 * 顶部 / 底部固定、中间滚动；点空白遮罩、右上角收起、Esc（仅在二级浮层都没开时）关闭。
 * 不占用 overlay 的全局唯一弹窗槽位 —— 那样会被预设提示词 / 模型目录弹窗顶掉。
 */
import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { modalOpen, popOpen } from "./overlay";
import "./prompt-preview.css";

export type PromptExpandShellProps = {
  children: ReactNode;
  video?: boolean;
  camOpen?: boolean;
  styleOpen?: boolean;
  onClose: () => void;
};

function caretToEnd(el: HTMLElement) {
  const r = document.createRange(); r.selectNodeContents(el); r.collapse(false);
  const tail = el.lastChild as HTMLElement | null;
  if (tail && tail.dataset && tail.dataset.tail) r.setStartBefore(tail);
  const s = getSelection(); if (!s) return;
  s.removeAllRanges(); s.addRange(r);
}

export function PromptExpandShell({ children, video = false, camOpen = false, styleOpen = false, onClose }: PromptExpandShellProps) {
  const bgRef = useRef<HTMLDivElement>(null);
  /** 按下遮罩那一刻二级浮层还开着：click 时哪怕 overlay 已把它关掉，也不连展开层一起收 */
  const skipClickRef = useRef(false);
  const latest = useRef({ camOpen, styleOpen, onClose });
  latest.current = { camOpen, styleOpen, onClose };

  const layerOpen = () => {
    const s = latest.current;
    return popOpen() || modalOpen() || !!s.camOpen || !!s.styleOpen
      || !!document.querySelector(".cn-root .pm-menu") || !!document.querySelector(".cn-root .pm-prev.open");
  };
  const tryEscape = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    if (layerOpen()) return;
    e.preventDefault(); e.stopPropagation();
    latest.current.onClose();
  };

  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      const el = document.getElementById("gpPrompt");
      if (!el) return;
      el.focus({ preventScroll: true });
      caretToEnd(el);
    });
    return () => cancelAnimationFrame(raf);
  }, []);

  useEffect(() => {
    // 必须挂载时就登记（早于之后打开的 popover 自己的 capture 监听），才能拿到『按下前』的开启状态
    const onDown = (e: PointerEvent) => {
      if (e.target !== bgRef.current) { skipClickRef.current = false; return; }
      skipClickRef.current = layerOpen();
    };
    // 焦点离开编辑区（例如点了面板空白处）后 Esc 仍要能收起；二级浮层在 capture 阶段已 stopPropagation 的不会走到这里
    const onKey = (e: KeyboardEvent) => {
      if (bgRef.current && e.target instanceof Node && bgRef.current.contains(e.target)) return;
      tryEscape(e);
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("pointerdown", onDown, true); document.removeEventListener("keydown", onKey); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    if (layerOpen()) return;
    e.preventDefault(); e.stopPropagation();
    onClose();
  };

  const onClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (skipClickRef.current) { skipClickRef.current = false; return; }
    if (layerOpen()) return;
    onClose();
  };

  return <div ref={bgRef} className="gp-exp-bg" data-gp-expanded="1" onKeyDown={onKeyDown} onClick={onClick}>
    <div className={"gp-exp-panel" + (video ? " gp-video" : "")} role="dialog" aria-modal="true" aria-label="展开节点编辑器">
      {children}
    </div>
  </div>;
}
