/**
 * 节点生成中的统一视觉层：随包 novai-generating（RGB 点阵流光）。
 *
 * · 所有节点类型都从这里挂载，不再各写一份扫光 / 骨架屏。
 * · 尺寸读内容区自身（ResizeObserver），radius = 内容区圆角 px / 短边；
 *   为零时先不挂组件，等到有尺寸再画。
 * · 组件只在模块加载时注册一次；WebGL 2 与共享上下文 / 离屏停绘 / 减少动态效果
 *   都由组件自己做。WebGL 2 不可用时退到随包视频（等比覆盖、按主题选片）。
 */
import { useCallback, useLayoutEffect, useRef, useState, type ComponentType, type CSSProperties } from "react";
import { useS } from "./ctx";
// 副作用导入：自定义元素只在客户端注册一次（模块只执行一次；组件内也有 customElements.get 保护）。
import "./novai-generating.js";

export type GeneratingTheme = "dark" | "light";

/** novai-generating.js 是随包纯 JS 自定义元素；这里只声明我们传的两个属性。 */
type GeneratingElementProps = { theme?: GeneratingTheme; radius?: string; style?: CSSProperties };
const GeneratingElement = "novai-generating" as unknown as ComponentType<GeneratingElementProps>;

/** 随包视频（headless / 无 WebGL 2 环境的降级显示）。由 Vite public 原样拷进 static/novai-canvas/。 */
const FALLBACK_VIDEO: Record<GeneratingTheme, string> = {
  dark: "/static/novai-canvas/novai-generating/Novai-Dark.mp4",
  light: "/static/novai-canvas/novai-generating/Novai-Light.mp4",
};

let webgl2: boolean | null = null;
function hasWebGL2(): boolean {
  if (webgl2 !== null) return webgl2;
  try {
    const probe = document.createElement("canvas");
    const gl = probe.getContext("webgl2");
    webgl2 = !!gl;
    // 探测用的上下文立刻放掉，别占浏览器有限的 WebGL context 名额。
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
  } catch {
    webgl2 = false;
  }
  return webgl2;
}

type Box = { w: number; h: number; radius: number };

/** 只在“当前元素”里画：绝对铺满内容区，不接指针事件，圆角随内容区（border-radius: inherit）。 */
export function GeneratingFx({ theme = "dark" }: { theme?: GeneratingTheme }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState<Box | null>(null);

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
        hasWebGL2() ? (
          <GeneratingElement theme={theme} radius={box.radius.toFixed(4)} style={{ position: "absolute", inset: 0, width: "100%", height: "100%", aspectRatio: "auto", borderRadius: "inherit" }} />
        ) : (
          // 无 WebGL 2：随包视频是 1:1，object-fit: cover 等比铺满并裁切；切主题只换片，不动进度。
          <video key={theme} className="genfx-video" src={FALLBACK_VIDEO[theme]} autoPlay muted loop playsInline preload="auto" style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover", display: "block", pointerEvents: "none" }} />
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
