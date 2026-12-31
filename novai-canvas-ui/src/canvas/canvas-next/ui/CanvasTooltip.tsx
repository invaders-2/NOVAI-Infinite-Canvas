import { useId, useLayoutEffect, useRef } from "react";
import "./float-menu.css";

const selector = "[data-fm-label], .cn-fm-btn, [data-tip], [title]";
const clamp = (x: number, min: number, max: number) => Math.max(min, Math.min(x, max));

/** 每张画布只挂一个提示层。捕获事件也能覆盖浮层、动态节点和会阻止冒泡的控件。 */
export function CanvasTooltip() {
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const tip = ref.current!;
    const root = tip.parentElement!;
    const text = tip.querySelector("span")!;
    let active: HTMLElement | null = null;
    let frame = 0;
    let lastBounds = "";
    // 指针移走时还原浏览器提示，避免出现两层文案。
    let native: { el: HTMLElement; text: string } | null = null;
    const restore = () => {
      // 只还原自己暂时置空的 title，避免覆盖 React 刚写入的新文案。
      if (native && native.el.getAttribute("title") === "") native.el.title = native.text;
      native = null;
    };
    const dismiss = () => {
      cancelAnimationFrame(frame);
      if (active?.getAttribute("aria-describedby") === id) active.removeAttribute("aria-describedby");
      active = null;
      tip.hidden = true;
    };
    const leave = () => { dismiss(); restore(); };
    const place = () => {
      const el = active;
      if (!el || !el.isConnected || !el.getClientRects().length || el.closest("[inert]")) return leave();
      const r = el.getBoundingClientRect();
      const bounds = root.getBoundingClientRect();
      const w = tip.offsetWidth, h = tip.offsetHeight;
      const key = [r.left, r.top, r.width, r.height, bounds.left, bounds.top, bounds.width, bounds.height, w, h].join(",");
      if (lastBounds === key) { frame = requestAnimationFrame(place); return; }
      lastBounds = key;
      const cx = r.left - bounds.left + r.width / 2, cy = r.top - bounds.top + r.height / 2;
      const right = r.right - bounds.left + 17, left = r.left - bounds.left - w - 17;
      const above = r.top - bounds.top - h - 18, below = r.bottom - bounds.top + 18;
      let x = clamp(cx - w / 2, 6, bounds.width - w - 6);
      let y = clamp(cy - h / 2, 6, bounds.height - h - 6);
      let side: string;
      if (el.classList.contains("tipR") && right + w <= bounds.width - 6) {
        side = "right"; x = right;
      } else if (el.classList.contains("tipL") && left >= 6) {
        side = "left"; x = left;
      } else {
        const down = above < 6 || (el.classList.contains("tipB") && below + h <= bounds.height - 6);
        side = down ? "bottom" : "top";
        y = clamp(down ? below : above, 6, bounds.height - h - 6);
      }
      if (tip.dataset.side !== side) tip.dataset.side = side;
      tip.style.left = x + "px";
      tip.style.top = y + "px";
      tip.style.setProperty("--arrow-x", clamp(cx - x, 13, w - 13) + "px");
      tip.style.setProperty("--arrow-y", clamp(cy - y, 13, h - 13) + "px");
      frame = requestAnimationFrame(place);
    };
    const show = (target: EventTarget | null) => {
      const el = target instanceof Element ? target.closest<HTMLElement>(selector) : null;
      if (!(el instanceof HTMLElement) || !root.contains(el) || el.matches('[data-tip]:disabled, [aria-disabled="true"], [aria-expanded="true"]') || el.closest("[inert], .lightbox.commenting, #orb.has-tip, .cn-fm button:disabled")) return leave();
      if (active === el) return;
      leave();
      const label = el.dataset.fmLabel || el.dataset.tip || el.title || el.getAttribute("aria-label");
      if (!label?.trim()) return;
      if (el.title) { native = { el, text: el.title }; el.title = ""; }
      active = el;
      lastBounds = "";
      text.textContent = label;
      if (!el.hasAttribute("aria-describedby") && el.getAttribute("aria-label") !== label) {
        el.setAttribute("aria-describedby", id);
      }
      tip.toggleAttribute("data-stack", !!el.closest(".stack-tools"));
      tip.hidden = false;
      place();
    };
    const over = (e: PointerEvent) => {
      if (!e.buttons && e.pointerType !== "touch") show(e.target);
    };
    const focus = (e: FocusEvent) => {
      if (e.target instanceof HTMLElement && e.target.matches(":focus-visible")) show(e.target);
    };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") dismiss(); };
    const events = new AbortController();
    const opts = { capture: true, signal: events.signal };
    root.addEventListener("pointerover", over, opts);
    root.addEventListener("pointerdown", dismiss, opts);
    root.addEventListener("pointerleave", leave, { signal: events.signal });
    root.addEventListener("pointercancel", leave, opts);
    root.addEventListener("focusin", focus, opts);
    root.addEventListener("focusout", leave, opts);
    document.addEventListener("keydown", key, opts);
    window.addEventListener("blur", leave, opts);
    return () => { events.abort(); leave(); };
  }, [id]);
  return <div className="cn-fm-tip" role="tooltip" id={id} ref={ref} hidden><span /></div>;
}
