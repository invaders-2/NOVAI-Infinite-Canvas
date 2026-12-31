import { useEffect, useRef, useState } from "react";
import { colorFilter, OVERLAP_TRANS, rateOf, TRANS_LABEL, type Clip, type TransKind } from "../timelineModel";
import { composeFrame } from "../timelinePlayer";
import { Icon } from "./Icon";
import { useAssetUrl } from "./useAsset";

// Shotpad 官网首页「蓝与橙」的白色镜框和阶梯裙摆，使用随包静音小样。
const examples = ["/static/images/timeline/glasses.mp4", "/static/images/timeline/runway.mp4"];
const colors = [
  ["原色", 100, 100, 100], ["清透", 110, 105, 108], ["柔和", 106, 90, 90],
  ["浓郁", 98, 115, 125], ["胶片", 95, 115, 75], ["黑白", 100, 110, 0],
] as const;
const kinds = Object.keys(TRANS_LABEL) as TransKind[];
const duration = 0.9;
const sample = (order: number): Clip => ({
  id: String(order), order, mediaKind: "video", url: "", sourceNodeId: "", inPoint: 0, outPoint: 3,
});

// 所有卡片共用两路静音媒体，取上一段结尾与当前段开头，不操作主播放器。
function useSource(clip: Clip | null, index: number, active: boolean) {
  const url = useAssetUrl(active ? clip?.url || "" : "");
  const [failed, setFailed] = useState("");
  const source = clip && url && failed !== url ? url : "";
  const image = !!source && clip?.mediaKind === "image";
  const start = source && clip ? clip.inPoint : 0;
  const end = source && clip ? clip.outPoint : 3;
  const speed = source && clip ? rateOf(clip) : 1;
  const [frame, setFrame] = useState<HTMLVideoElement | HTMLImageElement | null>(null);
  useEffect(() => {
    if (!active) return;
    const el = image ? new Image() : document.createElement("video");
    const src = source || examples[index];
    el.onerror = () => { if (source) setFailed(source); };
    if (el instanceof HTMLVideoElement) {
      el.muted = true;
      el.playsInline = true;
      el.preload = "auto";
      el.onloadedmetadata = () => {
        const stop = Math.min(el.duration, end);
        const from = index === 0 ? Math.max(start, stop - 2.4 * speed) : start;
        if (!(stop > from)) { if (source) setFailed(source); return; }
        el.playbackRate = speed;
        el.loop = from === 0 && stop === el.duration && stop <= 2.45 * speed;
        el.currentTime = from;
        el.dataset.from = String(from);
        el.dataset.until = String(Math.min(stop, from + 2.4 * speed));
        el.onended = () => { el.currentTime = from; if (el.dataset.running) void el.play().catch(() => {}); };
      };
      const ready = () => { if (!el.seeking && el.readyState >= 2 && el.dataset.until) setFrame(el); };
      el.onloadeddata = el.onseeked = ready;
    } else el.onload = () => setFrame(el);
    el.src = src;
    return () => {
      setFrame(null);
      el.onerror = el.onload = null;
      if (el instanceof HTMLVideoElement) {
        el.onloadedmetadata = el.onloadeddata = el.onseeked = el.onended = null;
        el.pause(); el.removeAttribute("src"); el.load();
      } else el.removeAttribute("src");
    };
  }, [active, source, image, start, end, speed, index]);
  return frame;
}

type Props = {
  transition: boolean; clip: Clip | null; previous: Clip | null; available: boolean;
  apply: (patch: Partial<Clip>) => void;
};

export function TimelinePresets({ transition, clip, previous, available, apply }: Props) {
  const grid = useRef<HTMLDivElement>(null);
  const before = useSource(previous, 0, transition);
  const after = useSource(clip, 1, true);
  const [paused, setPaused] = useState(() => matchMedia("(prefers-reduced-motion: reduce)").matches);
  const height = clip ? 162 : 288;
  const moving = transition || after instanceof HTMLVideoElement;
  useEffect(() => {
    if (!grid.current || !after || (transition && !before)) return;
    const cards = Array.from(grid.current.querySelectorAll("canvas"), (canvas, i) => {
      const trans = transition ? kinds[i] : "none";
      const clips = [sample(0), { ...sample(1), trans, transMs: duration * 1000 }];
      return { canvas, ctx: canvas.getContext("2d")!, clips, at: 3 - (OVERLAP_TRANS.includes(trans) ? duration : 0) };
    });
    const visibleSet = new Set<HTMLCanvasElement>(cards.slice(0, 8).map((c) => c.canvas));
    const io = typeof IntersectionObserver === "function" ? new IntersectionObserver((entries) => {
      let added = false;
      for (const e of entries) {
        const cv = e.target as HTMLCanvasElement;
        if (e.isIntersecting) { if (!visibleSet.has(cv)) { visibleSet.add(cv); added = true; } }
        else visibleSet.delete(cv);
      }
      if (added) dirty = true;
    }, { root: grid.current.closest("[data-tl-side]") || null, rootMargin: "120px" }) : null;
    if (io) cards.forEach((c) => io.observe(c.canvas));
    const videos = [before, after].filter((v): v is HTMLVideoElement => v instanceof HTMLVideoElement);
    // 大视频只在解码出新帧时缩小一次，六张卡片共用缓存。跳转期间保留上帧。
    let dirty = true;
    const buffers = [before, after].map(el => {
      if (!el) return null;
      const canvas = document.createElement("canvas");
      canvas.width = 288; canvas.height = height;
      const ctx = canvas.getContext("2d")!;
      const video = el instanceof HTMLVideoElement ? el : null;
      let pending = true, callback = 0;
      const mark = () => {
        pending = dirty = true;
        if (video?.requestVideoFrameCallback) callback = video.requestVideoFrameCallback(mark);
      };
      mark();
      return {
        canvas,
        update() {
          if (!pending) return;
          if (video && (video.seeking || video.readyState < 2)) return;
          const w = video ? video.videoWidth : el.width;
          const h = video ? video.videoHeight : el.height;
          if (!w || !h) return;
          const scale = Math.max(canvas.width / w, height / h);
          ctx.drawImage(el, (canvas.width - w * scale) / 2, (height - h * scale) / 2, w * scale, h * scale);
          pending = !!video && !video.requestVideoFrameCallback;
        },
        dispose() { if (callback) video?.cancelVideoFrameCallback(callback); },
      };
    });
    const source = (c: Clip) => buffers[c.order]?.canvas;
    const fallback = videos.some(v => !v.requestVideoFrameCallback);
    let raf = 0, start = performance.now(), previousPhase = -1;
    const paint = (now: number) => {
      if (!paused && moving) raf = requestAnimationFrame(paint);
      for (const v of videos) {
        if (!v.loop && !v.seeking && v.currentTime >= Number(v.dataset.until)) v.currentTime = Number(v.dataset.from);
      }
      // 在转场期间按屏幕刷新率插值，前后停留阶段只响应新视频帧。
      const phase = transition ? (paused ? duration / 2 : Math.max(-0.01, Math.min(duration, ((now - start) / 1000) % 2.4 - 0.65))) : 0;
      if (phase === previousPhase && !dirty && !fallback) return;
      previousPhase = phase;
      dirty = false;
      for (const buffer of buffers) buffer?.update();
      for (const { canvas, ctx, clips, at } of cards) {
        if (io && !visibleSet.has(canvas)) continue;
        composeFrame(ctx, ctx.canvas.width, ctx.canvas.height, at + phase, clips, source, "cover");
      }
    };
    const sync = () => {
      cancelAnimationFrame(raf);
      for (const v of videos) {
        if (paused || document.hidden) { delete v.dataset.running; v.pause(); }
        else { v.dataset.running = "1"; void v.play().catch(() => {}); }
      }
      if (!document.hidden) { start = performance.now(); dirty = true; paint(start); }
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      io?.disconnect();
      document.removeEventListener("visibilitychange", sync);
      for (const buffer of buffers) buffer?.dispose();
      cancelAnimationFrame(raf);
      for (const v of videos) { delete v.dataset.running; v.pause(); }
    };
  }, [before, after, transition, paused, moving, height]);

  return <>
    <div className="tle-panel-heading">{transition ? "进场转场" : "画面调色"}
      {moving && <button className="ib tle-demo-toggle" aria-label={paused ? "播放效果预览" : "暂停效果预览"} onClick={() => setPaused(!paused)}>
        <Icon name={paused ? "play" : "pause"} size="s" /></button>}
    </div>
    <p className="tle-note">{!available ? (transition ? "请选择未锁定的主画面片段" : "请选择未锁定的画面片段")
      : transition && !previous ? "示例视频代替上一段。首段应用叠化、擦除、推入或放大时会从黑场淡入。" : clip?.title || "已选画面"}</p>
    <div className="tle-lib-grid" data-examples={!clip || undefined} ref={grid}>
      {transition ? kinds.map(kind => <button className="tle-preset" key={kind} disabled={!available}
        aria-pressed={available && (clip?.trans || "none") === kind}
        onClick={() => apply({ trans: kind, transMs: clip?.transMs || 500 })}>
        <i data-transition={kind}><canvas width={288} height={height} aria-hidden="true" /></i>{TRANS_LABEL[kind]}</button>) :
        colors.map(([name, b, c, s]) => <button className="tle-preset" disabled={!available} key={name}
          aria-pressed={available && (clip?.color?.b ?? 100) === b && (clip?.color?.c ?? 100) === c && (clip?.color?.s ?? 100) === s}
          onClick={() => apply({ color: name === "原色" ? undefined : { b, c, s } })}>
          <i><canvas width={288} height={height} aria-hidden="true" style={{ filter: colorFilter({ ...sample(1), color: { b, c, s } }) }} /></i>{name}</button>)}
    </div>
  </>;
}
