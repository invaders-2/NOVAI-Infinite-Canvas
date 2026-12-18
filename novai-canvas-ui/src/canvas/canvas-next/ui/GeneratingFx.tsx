/**
 * 节点生成中的统一视觉层：随包 novai-generating（RGB 点阵流光）。
 *
 * · 所有节点类型都从这里挂载，不再各写一份扫光 / 骨架屏。
 * · 尺寸读内容区自身（ResizeObserver + 每次渲染重量），radius = 内容区圆角 px / 短边；
 *   为零时先不挂组件，等到有尺寸再画。
 * · 组件只在模块加载时注册一次；共享上下文 / 离屏停绘 / 减少动态效果由组件自己做。
 * · WebGL 2 不可用或共享渲染器失败（初始化 / 上下文丢失 / 绘制抛错）时，统一切到随包视频；
 *   深浅主题两条视频都常驻同一个 video 元素上切主题时只转移 currentTime，不 key 重挂，进度连续。
 *   prefers-reduced-motion、离屏、后台页面：视频暂停并显示对应主题的静态画面。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentType, type CSSProperties, type RefObject } from "react";
import { useS } from "./ctx";
// 副作用导入：自定义元素只在客户端注册一次（模块只执行一次；组件内也有 customElements.get 保护）。
import "./novai-generating.js";

export type GeneratingTheme = "dark" | "light";
const THEMES: GeneratingTheme[] = ["dark", "light"];

/** novai-generating.js 是随包纯 JS 自定义元素；这里只声明我们传的两个属性。 */
type GeneratingElementProps = { theme?: GeneratingTheme; radius?: string; style?: CSSProperties };
const GeneratingElement = "novai-generating" as unknown as ComponentType<GeneratingElementProps>;

/** 随包视频 / 静态帧（headless / 无 WebGL 2 环境的降级显示）。由 Vite public 原样拷进 static/novai-canvas/。 */
const FALLBACK_VIDEO: Record<GeneratingTheme, string> = {
  dark: "/static/novai-canvas/novai-generating/Novai-Dark.mp4",
  light: "/static/novai-canvas/novai-generating/Novai-Light.mp4",
};
const FALLBACK_STILL: Record<GeneratingTheme, string> = {
  dark: "/static/novai-canvas/novai-generating/Novai-Dark-still.jpg",
  light: "/static/novai-canvas/novai-generating/Novai-Light-still.jpg",
};

/**
 * 共享 WebGL 渲染器在运行中失败（getContext 失败 / 着色器编译 / 上下文丢失 / 绘制抛错）会派发
 * `novai-generating-unavailable`；一旦失败，全部生成中图层统一切视频降级（不再反复重试 WebGL、避免黑屏）。
 */
let webglDead = false;
const webglDeadSubs = new Set<() => void>();
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("novai-generating-unavailable", () => {
    if (webglDead) return;
    webglDead = true;
    for (const fn of [...webglDeadSubs]) fn();
  });
}
function subscribeWebglDead(cb: () => void): () => void {
  webglDeadSubs.add(cb);
  return () => { webglDeadSubs.delete(cb); };
}
function getWebglDead(): boolean { return webglDead; }

type Box = { w: number; h: number; radius: number };

/** 媒体查询 + 变更订阅（prefers-reduced-motion 在运行中切换也要生效）。 */
function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => typeof matchMedia === "function" && matchMedia(query).matches);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const mq = matchMedia(query);
    const onChange = () => setMatches(mq.matches);
    onChange();
    if (mq.addEventListener) mq.addEventListener("change", onChange); else mq.addListener(onChange);
    return () => { if (mq.removeEventListener) mq.removeEventListener("change", onChange); else mq.removeListener(onChange); };
  }, [query]);
  return matches;
}

function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => (typeof document === "undefined" ? true : document.visibilityState !== "hidden"));
  useEffect(() => {
    const on = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", on);
    on();
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  return visible;
}

/** 离屏节点停播：IntersectionObserver 只有在元素进入视口时才允许视频播放。 */
function useInView(ref: RefObject<HTMLElement | null>): boolean {
  const [inView, setInView] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) setInView(e.isIntersecting);
    });
    io.observe(el);
    return () => io.disconnect();
  }, [ref]);
  return inView;
}

/**
 * 无 WebGL 2 的降级层：同一个 <video> 实例跨主题/尺寸变化复用；深浅两条视频都预载，
 * 切主题时只把 currentTime 交给新主题的视频，再切显示层，不重新 load 也不从头播。
 * 视频还没出帧 / 解码失败时，下面始终垫着对应主题的静态帧（object-fit:cover），不会黑屏白屏。
 */
function GeneratingFallbackVideo({ theme }: { theme: GeneratingTheme }) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const videos = useRef<Partial<Record<GeneratingTheme, HTMLVideoElement | null>>>({});
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const pageVisible = usePageVisible();
  const inView = useInView(rootRef);
  const [ready, setReady] = useState<Record<GeneratingTheme, boolean>>({ dark: false, light: false });
  const [failed, setFailed] = useState<Record<GeneratingTheme, boolean>>({ dark: false, light: false });
  const lastTheme = useRef<GeneratingTheme | null>(null);
  const canPlay = pageVisible && inView && !reduced;

  useLayoutEffect(() => {
    const prev = lastTheme.current;
    const next = videos.current[theme];
    if (prev && prev !== theme) {
      const old = videos.current[prev];
      if (next && old) {
        const t = old.currentTime;
        // 深色 ↔ 浅色：只把播放进度交给另一条视频（圆点轨迹 / 5s 循环完全一致），不停表不重载。
        if (Number.isFinite(t) && Math.abs(next.currentTime - t) > 0.03) {
          try { next.currentTime = t; } catch { /* readyState 0 时可能拒绝，等 canplay 后再说 */ }
        }
      }
    }
    lastTheme.current = theme;
    for (const t of THEMES) {
      const v = videos.current[t];
      if (!v) continue;
      if (t === theme && canPlay && !failed[t]) {
        const playing = v.play();
        if (playing && typeof playing.catch === "function") playing.catch(() => { /* 自动播放被策略拦截时保持静态帧 */ });
      } else {
        v.pause();
      }
    }
  }, [theme, canPlay, failed]);

  return (
    <div ref={rootRef} className="genfx-fallback" data-theme={theme} data-inview={inView ? "1" : "0"}>
      {THEMES.map((t) => (
        <div key={t} className={"genfx-fallback-layer" + (t === theme ? " on" : "")} aria-hidden="true">
          <img className="genfx-still" src={FALLBACK_STILL[t]} alt="" draggable={false} />
          {!failed[t] ? (
            <video
              ref={(el) => { videos.current[t] = el; }}
              className={"genfx-video" + (ready[t] ? " is-ready" : "")}
              src={FALLBACK_VIDEO[t]}
              muted
              loop
              playsInline
              preload="auto"
              tabIndex={-1}
              onLoadedData={() => setReady((p) => (p[t] ? p : { ...p, [t]: true }))}
              onError={() => setFailed((p) => (p[t] ? p : { ...p, [t]: true }))}
            />
          ) : null}
        </div>
      ))}
    </div>
  );
}

/** 只在“当前元素”里画：绝对铺满内容区，不接指针事件，圆角随内容区（border-radius: inherit）。 */
export function GeneratingFx({ theme = "dark" }: { theme?: GeneratingTheme }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState<Box | null>(null);
  const webglDead = useSyncExternalStore(subscribeWebglDead, getWebglDead, getWebglDead);

  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.clientWidth;
    const h = el.clientHeight;
    // 0 尺寸不画（组件还没挂过就先等）；挂过之后保持元素，组件自己的 ResizeObserver 会跳过 0 尺寸帧。
    if (!w || !h) return;
    const radiusPx = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
    const radius = Math.max(0, Math.min(0.5, radiusPx / Math.min(w, h)));
    setBox((prev) => (prev && prev.w === w && prev.h === h && Math.abs(prev.radius - radius) < 0.0005 ? prev : { w, h, radius }));
  }, []);

  // 每次渲染都量一次：尺寸变化通常也伴随节点 / 内容重渲（零尺寸 → 有尺寸时有些浏览器不补发
  // ResizeObserver 回调）；RO 再兜住纯布局变化（父容器变化等）。两种都走同一个 measure。
  useLayoutEffect(() => { measure(); });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [measure]);

  return (
    <div ref={ref} className="genfx" aria-hidden="true" style={{ position: "absolute", inset: 0, zIndex: 1, overflow: "hidden", borderRadius: "inherit", pointerEvents: "none" }}>
      {box ? (
        webglDead ? (
          <GeneratingFallbackVideo theme={theme} />
        ) : (
          <GeneratingElement theme={theme} radius={box.radius.toFixed(4)} style={{ position: "absolute", inset: 0, width: "100%", height: "100%", aspectRatio: "auto", borderRadius: "inherit" }} />
        )
      ) : null}
    </div>
  );
}

/** canvas-next 里统一用这个：主题跟着画布 store，切主题只换配色和组件属性。 */
export function CanvasGeneratingFx() {
  const theme = useS((s) => s.ui.theme);
  return <GeneratingFx theme={theme} />;
}
