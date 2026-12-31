/**
 * 剪辑时间线节点：预览窗 + 多轨时间线（画面 / 音频 / 字幕）+ 片段属性。
 *
 *   · 素材入轨有三条路：点上方按钮、把节点拖进来、从节点输出口连线到本节点——三条路都会在画布上留下来源连线
 *   · 拖片段：视频轨、音频轨调整先后（吸附，不留空），字幕轨自由挪；多选后整块挪
 *   · 拖片段两端：修剪入点 / 出点（不超过素材长度）
 *   · 点刻度尺或拖播放头定位；滚轮平移，⌘/Ctrl+滚轮缩放，Alt 拖动平移，播放时时间线跟着走
 *   · 快捷键：C 切开、Q / E 剪掉播放头左 / 右、D 复制、M 静音、Delete 删除、Esc 取消选中、空格播放、
 *     ← → 逐帧（⇧ 一秒）、, . 逐帧、I / O 设入出点、⌘A 全选、F 缩放到全部、Home / End 跳到首尾
 *   · 片段属性：音量、变速（0.25–4×）、声音淡入淡出、进场转场（黑场淡入 / 交叉溶解）、图片时长、字幕文字与起止时间
 *   · 轨道头可单独隐藏画面 / 静音音频 / 隐藏字幕；隐藏的轨道不进预览也不进导出
 *   · 片段里是胶片缩略图与真实音频波形（按需取帧 / 解码，都带缓存）；时间码按 30fps 的 MM:SS:FF 显示
 *   · 片段重拍（交互同 LibTV）：选中视频片段点「片段重拍」，新建「原名-片段重拍」节点（来源视频当参考视频），
 *     弹窗里大预览 + 胶片条，点胶片条截片段（最多 5 段），提示词自动写成「把 @视频 中 00:03–00:08：」；出片后换进时间线。
 *     图片片段的「重拍」直接打开来源节点的生成面板，在来源节点上原地出新版本（inPlace）。「版本」切的是来源节点的当前版本
 *   · 放大剪辑：工具条右上角「放大剪辑」或双击节点空白处打开弹窗（ie-dialog.tl，与调色弹窗同壳同尺寸，1280×800 上限），同一份数据；
 *     Esc 逐层退（菜单 → 重拍弹窗 → 全屏预览 → 取消选中片段 → 关弹窗）
 *   · 撤销 / 重做：工具条按钮或 ⌘Z / ⇧⌘Z（与画布共用一条历史）；播放头、拖动修剪都对齐到帧（30fps）
 *   · 画中画轨：视频 / 图片叠在主画面上，自由摆放；选中画面片段可调位置 / 缩放 / 不透明度 / 旋转，或在预览里直接拖动、滚轮缩放
 *   · 关键帧：在播放头处打关键帧（◆），各属性在关键帧之间缓入缓出；有关键帧时改数值会自动记到播放头那一帧
 *   · 用到画中画 / 变换 / 关键帧时，MP4 改由浏览器逐帧合成导出（Mediabunny），和预览完全一致
 *   · 修剪工具：选择（V）/ 滚动编辑（N，挪两段之间的剪辑点）/ 滑移（Y，换用素材里的另一段）/ 滑动（U，在前后两段之间挪）
 *   · 标记点：⇧M 或「标记」在播放头加标记，点标记跳过去、右键删除；拖动时会吸附到标记
 *   · 轨道锁定：锁住的轨道不能拖动 / 修剪 / 删除 / 切开
 *   · 调色（亮度 / 对比 / 饱和）、更多转场（擦除 / 推入 / 放大进场）、背景音乐自动压低（画面有声音时降低音乐）
 *   · AI 剪辑（工具条「AI 剪辑」）：拆镜头（按画面切换点）、去静音（剪掉停顿和空白，后面的片段自动补上）、
 *     自动字幕（整条时间线的声音转写成带时间的字幕，走「设置 → 通用 → 语音转写」）。三个动作都**不直接改片子**：
 *     算完先落成「建议」轨上的卡片（在画面轨上方），点 ✓ 才真的改、点 ✕ 只丢掉这条建议；两种都能 ⌘Z 回退
 *   · 画布助手改片也一样（后端 edit_timeline）：助手只把「应用后的片段」写成 kind=agent 的建议（不动 node.clips），
 *     同一张卡上点 ✓ 才整份替换、点 ✕ 不动；卡片区间取这次 ops 涉及的最早 / 最晚时间
 *   · 导出：MP4（Shotpad 后端 ffmpeg 渲染，或桌面版媒体服务）/ WebM（浏览器录制），或直接作为新视频节点放回画布
 *   · 布局：顶栏（添加素材 / AI 剪辑 / 画幅清晰度 / 导出）→ 左预览 + 右属性面板（选中片段的重拍、声音、转场、画面、调色；
 *     没选中时是使用说明和快捷键）→ 工具条 → 轨道。视频自带的声音单独显示在「原声」轨（跟着画面片段走）
 * 数据存在 node.clips（旧版 TimelineClip + 可选字段），画幅在 node.ratio，清晰度 / 字幕样式 / 吸附 / 轨道显隐在 node.data，
 * AI 建议在 node.data.tlSugs（可选字段：旧文档没有就当没有，照常打开）。
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CanvasNode } from "../../react-canvas/reactCanvasStore";
import { backendExportAvailable, exportPlanMp4, novaiTimelineAvailable, renderTimelineNovai } from "../../react-canvas/timelineExportBackend";
import { downloadTimelineBlob } from "../../react-canvas/timelineExport";
import { novaiName } from "./downloadName";
import { defaultParams, genOf, isGenKind, newNode, outOf, uid, type GenOutput, type VideoParams } from "../model";
import { GenPanel } from "./GenPanel";
import { freeSpotRight, preferSourceVideoMode, regenAsNew } from "../engine";
import { TimelineLibrary, TIMELINE_MIME, type LibraryItem } from "./TimelineLibrary";
import { TimelinePresets } from "./TimelinePresets";
import { TimelineColorPanel } from "./TimelineColorPanel";
import { buildClipsForAgentActions, TimelineAgentPanel, type TimelineAgentAction } from "./TimelineAgentPanel";
import type { ColorGrade } from "../timelineColor";
import { callTableLlm, quickLlmConfig, splitConfigId } from "../tableLlm";
import { SmartCut } from "./SmartCut";
import { mappedTime, spliceTake, type Span } from "../timelineSmart";
import { SegPicker, type SegRange } from "./SegRetake";
import { mentionToken } from "../mentions";
import { addFiles } from "../actions";
import { addToTimeline, clipable, clipFromNode, syncTimelineEdges } from "../playlist";
import { closePop, modalOpen, openModal, openPop, popOpen } from "./overlay";
import { autoRes, baseTf, EXPORT_PRESETS, type ExportPreset, FPS_OPTIONS, isFree, keyAt, keysOf, needsCompositor, nextOf, normalizeFps, parseRatio, prevOf, type ProjectFps, relinkAfterEdit, relinkAfterEditResult, rollEdit, slideEdit, slipEdit, TRANS_LABEL, tfAt, upsertKey, type Tf, duplicate, fadeOf, fmt, fmtTC, parseTimecode, frameSec, frameSize, IMAGE_LEN, lenOf, MIN_DATA_LEN, MIN_LEN, moveGroupTo, normalize, place, rateOf, rateSupported, RATIOS, renderPlan, RESES, setClipSpeed, shiftSub, snapPoints, snapTo, speedOf, SPEEDS, splitAt, tickStep, toSrt, totalOf, trackOf, transOf, trimEdge, volOf, withLinkOwner, type Clip, type ClipMedia, type MediaSize, type Placed, type Track, type TransKind } from "../timelineModel";
import { BILINGUAL_TARGETS, SUBTITLE_LANGS, SUBTITLE_PRESETS, TEXT_PRESETS, translateSubtitlesBatch, type SubCategory, type TextCategory } from "../timelineStyles";
import { grabThumb, recordWebM, TimelinePlayer, type SubStyle } from "../timelinePlayer";
import { exportMp4Browser } from "../timelineExportMp4";
import { exportProjectZip } from "../timelineInterchange";
import { detectScenes, detectSilence, mixToWav, transcribeSegments } from "../timelineAI";
import { useFilmstrip } from "../timelineFilmstrip";
import { peaksOf, usePeaks, WaveStrip, type Peaks } from "../timelineWave";
import { useCtl, useS } from "./ctx";
import { IS_MAC } from "./shortcuts";
import { Icon, type IconName } from "./Icon";
import { resolveMediaUrl, useAssetUrl } from "./useAsset";
import { useThumbBg } from "./thumb";

const stop = (e: React.SyntheticEvent) => e.stopPropagation();
/** 工具条只有按在控件上才拦（按钮 / 下拉 / 输入），按在条的空白处不算交互，交给画布拖节点 */
const stopOnControl = (e: React.PointerEvent) => {
  if ((e.target as HTMLElement).closest("button,input,select,textarea,label")) e.stopPropagation();
};
const LAB = 96;
/** 时间线缩放范围与默认适配：首次有素材时让实际内容占可用轨道宽度约 65%（60%–85% 区间内），短视频自动展开到可精细剪辑的级别 */
const PPS_MIN = 0.01; const PPS_MAX = 800; const FIT_FILL = 0.65; // 下限 0.01 以容纳 1 小时项目一键适配显示全时段
const autoFitPps = (total: number, viewWidth: number) => Math.max(PPS_MIN, Math.min(PPS_MAX, ((Math.max(160, viewWidth - LAB - 24)) * FIT_FILL) / Math.max(0.1, total))); // 轨道标签宽度（px）：轨型图标 + 显隐按钮 + 轨名 + 添加 + 锁定，片段从它右边开始
const MEDIA_LABEL: Record<ClipMedia, string> = { video: "视频", audio: "音频", image: "图片" };
const SHORT: Record<string, number> = { "720p": 720, "1080p": 1080, "2K": 1440, "4K": 2160 };
/** 与 main.py 的 _FFMPEG_MISSING_MESSAGE 同一句：/api/timeline/render 缺 ffmpeg 时回 503 + detail.code=FFMPEG_MISSING */
const FFMPEG_MISSING_MESSAGE = "这台机器上没找到可用的 ffmpeg，暂时没法在本地合成 MP4。可以先用浏览器录制导出 WebM，或装好 ffmpeg 后重启 Shotpad。";
/** 桥接层只把 message 带上来（拿不到 status），所以按 code 或原文案认「本机没 ffmpeg」 */
const isFfmpegMissing = (err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err || "");
  return msg.includes("FFMPEG_MISSING") || msg.includes(FFMPEG_MISSING_MESSAGE);
};
/** ffmpeg 组件按需下载（macOS/Linux 不随包）：确认 → 轮询进度 → 装完自动重试原来的导出。 */
function FfmpegDownload({ close, onWebm, onRetry }: { close: () => void; onWebm: () => void; onRetry: () => void }) {
  const [info, setInfo] = useState<{ total_mb?: number; sources_ready?: boolean } | null>(null);
  const [phase, setPhase] = useState<"ask" | "downloading" | "error">("ask");
  const [percent, setPercent] = useState(0);
  const [error, setError] = useState("");
  const timer = useRef<number | null>(null);
  useEffect(() => {
    let alive = true;
    fetch("/api/media/ffmpeg", { cache: "no-store" })
      .then((r) => r.json())
      .then((data) => { if (alive) setInfo(data); })
      .catch(() => { if (alive) setInfo({}); });
    return () => { alive = false; if (timer.current !== null) window.clearInterval(timer.current); };
  }, []);
  const start = async () => {
    setPhase("downloading");
    setError("");
    try {
      const res = await fetch("/api/media/ffmpeg/install", { method: "POST" });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body.ok === false) throw new Error(body.message || "下载失败");
    } catch (err) {
      setPhase("error");
      setError(err instanceof Error ? err.message : "下载失败");
      return;
    }
    timer.current = window.setInterval(async () => {
      try {
        const s = await (await fetch("/api/media/ffmpeg/status", { cache: "no-store" })).json();
        setPercent(Number(s.percent) || 0);
        if (s.state === "done") {
          if (timer.current !== null) { window.clearInterval(timer.current); timer.current = null; }
          close();
          onRetry();
        } else if (s.state === "error") {
          if (timer.current !== null) { window.clearInterval(timer.current); timer.current = null; }
          setPhase("error");
          setError(String(s.message || s.error || "下载失败"));
        }
      } catch { /* 轮询失败不影响状态，下一轮再试 */ }
    }, 800);
  };
  const size = Math.max(1, Math.round(Number(info?.total_mb) || 0));
  return (
    <>
      <p>{phase === "error" ? error : phase === "downloading" ? ("正在下载 ffmpeg 组件… " + percent + "%") : info ? ("安装包不再内置 ffmpeg：下载约 " + size + " MB 的组件后就能在本机合成 MP4（只下载一次）。") : "正在检查 ffmpeg 组件…"}</p>
      {phase === "downloading" ? <div className="sdep-bar" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}><i style={{ width: percent + "%" }} /></div> : null}
      {info && info.sources_ready === false ? <p className="sdep-err">当前安装包没有配置 ffmpeg 下载源，暂时不能下载。</p> : null}
      <div className="fd-foot">
        <button className="btn" data-ffmpeg-dismiss onClick={close}>稍后</button>
        <button className="btn" data-ffmpeg-webm onClick={() => { close(); onWebm(); }}>改用浏览器录制（WebM）</button>
        <button className="btn solid" data-ffmpeg-install disabled={phase === "downloading" || (info != null && info.sources_ready === false)} onClick={start}>{phase === "error" ? "重试下载" : "下载组件"}</button>
      </div>
    </>
  );
}
/** 本机没有 ffmpeg：弹窗询问是否下载组件（也可改用浏览器录制），装完自动重试 */
const ffmpegMissingModal = (onWebm: () => void, onRetry: () => void) => openModal((close) => (
  <div className="folder-dialog" data-ffmpeg-missing>
    <div className="fd-head"><b>本机缺少 ffmpeg</b><button className="ib" aria-label="关闭" onClick={close}><Icon name="x" size="s" /></button></div>
    <FfmpegDownload close={close} onWebm={onWebm} onRetry={onRetry} />
  </div>
), "folder-dialog-modal");
type Drag = { id: string; ids: Set<string>; mode: "move" | "l" | "r" | "roll" | "slip" | "slide"; dt: number; snap: number | null };
type Mark = { t: number };
/** AI 剪辑建议：AI 不给片子动手，只把「要改哪几秒、怎么改」落成一张卡；from / to 是时间线上的秒数（卡片按它定位） */
type Sug = {
  id: string; kind: "scenes" | "silence" | "subs" | "agent"; label: string;
  from: number; to: number; state: "pending" | "applied" | "dismissed";
  /** agent（画布助手 edit_timeline）：clips = 应用后的整份片段，prev = 应用前的整份片段，ops 只是给人看的操作摘要。
   *  画幅 / 清晰度这类不落在片段上的改动也在 payload 里，等点 ✓ 才一起落地。 */
  payload: { points?: number[]; ranges?: Array<[number, number]>; subs?: Array<{ start: number; end: number; text: string; text2?: string }>; clips?: Clip[]; prev?: Clip[]; ops?: Array<Record<string, unknown>>; ratio?: string; res?: string };
};
type Annot = { id: string; t: number; x: number; y: number; text: string; color?: string };
type TrackHeights = Partial<Record<Track | "vaudio", number>>;
type TlLinkOpts = { overlay?: boolean; audio?: boolean; text?: boolean; subtitle?: boolean; color?: boolean };
type MusicHistoryItem = { id: string; title: string; style: string; prompt: string; url: string; dur?: number; at: number };
type TlData = {
  tlRes?: string; tlFps?: ProjectFps; tlSub?: SubStyle; tlSnap?: boolean; tlFit?: "contain" | "cover"; tlTracks?: Partial<Record<Track | "vaudio", boolean>>; tlLock?: Partial<Record<Track, boolean>>; tlMarks?: Mark[]; tlPending?: Pending[]; tlSugs?: Sug[];
  tlMusicHistory?: MusicHistoryItem[];
  /** P0：主轨磁吸 / 自动吸附(沿用 tlSnap) / 主轨联动 三个独立开关 */
  tlMagnet?: boolean; tlLink?: boolean; tlLinkOpts?: TlLinkOpts;
  tlTrackH?: TrackHeights; tlTimelineH?: number; tlQuickH?: number; tlSideW?: number;
  /** 轨道自动收纳：默认空轨不占行；tlShowAll 展开全部；tlTrackShow 记住用户明确保留的空轨 */
  tlShowAll?: boolean; tlTrackShow?: Partial<Record<Track | "vaudio", boolean>>;
  tlVolume?: number; tlPanel?: string; tlZoom?: number; tlAnnote?: Annot[];
  /** 时间线缩放：tlPps 是用户主动调过的每像素秒数（用户意图）；tlZoomUser=true 时新增素材 / 切换视图都不重置 */
  tlPps?: number; tlZoomUser?: boolean;
  tlBg?: string; tlPreviewQ?: string; tlExportQ?: string;
};
/** 重拍中的片段：存在节点数据里，弹窗关了、退出全屏、刷新画布后出片也照样换进时间线 */
type Pending = { clipId: string; nodeId: string; base: number; seg?: boolean; ranges?: Span[]; source?: string };
type Tool = "select" | "roll" | "slip" | "slide";
const TOOLS: Array<{ id: Tool; label: string; key: string; tip: string; icon: IconName }> = [
  { id: "select", label: "选择", key: "V", icon: "cursor", tip: "选择：拖动换位置，拖两端修剪（V）" },
  { id: "roll", label: "滚动", key: "N", icon: "fit", tip: "滚动编辑：拖两段之间的剪辑点，左边变长右边等量变短，总时长不变（N）" },
  { id: "slip", label: "滑移", key: "Y", icon: "history", tip: "滑移：片段位置和长度不变，左右拖换用素材里的另一段（Y）" },
  { id: "slide", label: "滑动", key: "U", icon: "distribute", tip: "滑动：片段不变，在前后两段之间左右挪，前后两段跟着变长变短（U）" },
];
type IO = { a: number; b: number };
type Box = { x: number; y: number; w: number; h: number };

/** 波形是 canvas 画的，fillStyle 认不了 CSS 变量：换主题后按 .cn-root 上的 --wave 重新取色 */
function useWaveColor(): string {
  const theme = useS((s) => s.ui.theme);
  const [color, setColor] = useState("rgba(255,255,255,.55)");
  useLayoutEffect(() => {
    const root = document.querySelector(".cn-root");
    if (!root) return;
    const wave = getComputedStyle(root).getPropertyValue("--wave").trim();
    if (wave) setColor(wave);
  }, [theme]);
  return color;
}

/** 波形按片段峰值归一化：素材音量差很多，不归一会有的片段缩成一条线（只影响显示，不改数据） */
function fillPeaks(p: Peaks | null): Peaks | null {
  if (!p) return null;
  let max = 0;
  for (let i = 0; i < p.data.length; i++) { const v = Math.abs(p.data[i]); if (v > max) max = v; }
  if (max <= 0.001) return p;
  const data = new Float32Array(p.data.length);
  for (let i = 0; i < p.data.length; i++) data[i] = p.data[i] / max;
  return { dur: p.dur, step: p.step, data };
}

/** 建议卡上的区间文字：00:00:12–00:00:15（时:分:秒） */
const fmtHMS = (v: number) => {
  const s = Math.max(0, Math.round(v));
  return [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60].map((x) => String(x).padStart(2, "0")).join(":");
};
const SUG_ICON: Record<Sug["kind"], IconName> = { scenes: "scissors", silence: "mute", subs: "text", agent: "sparkle" };
const r3s = (v: number) => Math.round(v * 1000) / 1000;

/** 在时间点切开画面：只切画面 / 画中画轨上压着这一点的片段（和「拆镜头」原来只切选中那段是同一件事） */
function splitPictures(clips: Clip[], time: number): Clip[] {
  let next = clips;
  for (const tr of ["video", "overlay"] as const) {
    for (const p of place(next, tr)) {
      if (time <= p.start + MIN_DATA_LEN || time >= p.end - MIN_DATA_LEN) continue;
      next = splitAt(next, time, p.clip.id, () => uid("clip")).clips;
    }
  }
  return next;
}

/** 删掉时间线上的一段（去静音用）：两个边界切开 → 区间里的片段拿掉 → 吸附轨自动往前补，画中画 / 字幕跟着左移 */
function cutRange(clips: Clip[], from: number, to: number): Clip[] {
  const a = Math.max(0, r3s(from)); const b = r3s(to); const len = b - a;
  if (len < MIN_LEN) return clips;
  const inside = (s: number, e: number) => s >= a - 1e-3 && e <= b + 1e-3;
  let next = splitAt(clips, a).clips; next = splitAt(next, b).clips;
  const drop = new Set<string>();
  for (const tr of ["video", "audio"] as const) for (const p of place(next, tr)) if (inside(p.start, p.end)) drop.add(p.clip.id);
  next = next.flatMap((c) => {
    const t = trackOf(c);
    if (t === "subtitle") {
      const s = Number(c.start) || 0; const e = Number(c.end) || s + 1;
      if (inside(s, e)) return [];
      return s >= b - 1e-3 ? [{ ...c, start: r3s(s - len), end: r3s(e - len) }] : [c];
    }
    if (t === "overlay") {
      const s = Number(c.start) || 0; const e = s + lenOf(c);
      if (inside(s, e)) return [];
      return s >= b - 1e-3 ? [{ ...c, start: r3s(s - len) }] : [c];
    }
    return drop.has(c.id) ? [] : [c];
  });
  return normalize(next);
}

/** 点 ✓ 才跑：把一条建议变回时间线上的改动 */
function applySug(clips: Clip[], s: Sug): Clip[] {
  // 画布助手的建议：后端已经把「应用后」的整份片段算好了，这里不用懂 op 语义，整份换掉即可
  if (s.kind === "agent") return normalize(s.payload.clips || clips);
  if (s.kind === "scenes") {
    let next = clips;
    for (const p of [...(s.payload.points || [])].sort((a, b) => b - a)) next = splitPictures(next, p);
    return next;
  }
  if (s.kind === "silence") {
    let next = clips;
    for (const [a, b] of [...(s.payload.ranges || [])].sort((x, y) => y[0] - x[0])) next = cutRange(next, a, b);
    return next;
  }
  const subs = (s.payload.subs || []).filter((g) => g.end > g.start).map((g): Clip => ({ id: uid("sub"), sourceNodeId: "", url: "", mediaKind: "video", inPoint: 0, outPoint: 2, order: 9999, type: "subtitle", text: g.text, ...(g.text2 ? { text2: g.text2 } : {}), start: r3s(g.start), end: r3s(g.end) }));
  return normalize([...clips.filter((c) => c.type !== "subtitle"), ...subs]);
}

const PANELS = [
  ["media", "媒体资源", "folder"], ["caption", "字幕", "text"], ["sound", "音频", "audio"],
  ["transition", "转场", "distribute"], ["color", "智能调色", "palette"], ["text", "文本", "edit"],
  ["smart", "智能剪辑", "sparkle"], ["settings", "剪辑设置", "settings"], ["inspect", "属性", "layout"],
] as const;
type Panel = typeof PANELS[number][0];
type EditSession = { sel: Set<string>; t: number; pps: number; io: IO | null; loop: boolean; tool: Tool; left: number; vol?: number; panel?: Panel; heights?: Record<string, number>; tlH?: number; sideW?: number };

/** 主轨联动设置弹层：5 项独立多选（画中画 / 音频 / 文字 / 字幕 / 调色）+ 确定 / 取消 */
function LinkSettingsPopup({ initial, onApply, close }: { initial: Required<TlLinkOpts>; onApply: (v: TlLinkOpts) => void; close: () => void }) {
  const [d, setD] = useState({
    overlay: initial.overlay !== false,
    audio: initial.audio !== false,
    text: initial.text !== false,
    subtitle: initial.subtitle !== false,
    color: initial.color !== false,
  });
  const items: Array<[keyof typeof d, string, IconName]> = [
    ["overlay", "画中画", "layers"],
    ["audio", "音频", "audio"],
    ["text", "文字", "edit"],
    ["subtitle", "字幕", "text"],
    ["color", "调色", "palette"],
  ];
  return <div className="tle-menu tle-linkpop tle-linkmenu" data-tl-linkmenu>
    <div className="mh">主轨联动设置</div>
    <p className="tle-linkpop-desc">主轨片段移动或删除时，勾选的片段会随之一起移动或删除；锁定轨道始终不受影响。</p>
    <div className="tle-linkpop-grid">
      {items.map(([k, label, icon]) => <button key={k} type="button" className={"tle-linkpick" + (d[k] ? " on" : "")} data-linkopt={k} aria-pressed={!!d[k]} title={d[k] ? label + "：随主轨联动" : label + "：不联动"} onClick={() => setD((prev) => ({ ...prev, [k]: !prev[k] }))}>
        <span className="tle-linkpick-ic"><Icon name={icon} size="s" /></span><span>{label}</span></button>)}
    </div>
    <div className="tle-linkpop-foot">
      <button type="button" className="pill" data-linkopt-cancel onClick={close}>取消</button>
      <button type="button" className="pill strong" data-linkopt-ok onClick={() => { onApply({ ...d }); close(); }}>确定</button>
    </div>
  </div>;
}

export function TimelineEditor({ node, full, onFull, dock, onDock, session, quick, onQuick, inlineOnly }: { quick?: boolean; onQuick?: () => void; dock?: boolean; onDock?: () => void; session?: React.MutableRefObject<EditSession | null>; node: CanvasNode; full?: boolean; onFull?: (on: boolean) => void; inlineOnly?: boolean }) {
  const ctl = useCtl(); const store = ctl.store; const doc = useS((s) => s.doc);
  const saving = useS((s) => s.saving);
  const clips = useMemo(() => (node.clips || []) as Clip[], [node.clips]);
  const meta = ((node.data as TlData | undefined) || {}) as TlData;
  const rawRatio = String(node.ratio || "16:9");
  const ratio = /^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/.test(rawRatio) ? rawRatio : "16:9";
  const fps = normalizeFps(meta.tlFps);
  const explicitRes = (RESES as readonly string[]).includes(String(meta.tlRes)) ? String(meta.tlRes) : "";
  const subStyle: SubStyle = {
    size: "m", pos: "bottom", preset: "default", lang: "auto", bilingual: false, bilingualLang: "en",
    ...(meta.tlSub || {}),
  };
  const snapOn = meta.tlSnap !== false;
  const magnetOn = meta.tlMagnet !== false;
  const linkOn = meta.tlLink !== false;
  const linkOpts: Required<TlLinkOpts> = { overlay: true, audio: true, text: true, subtitle: true, color: true, ...(meta.tlLinkOpts || {}) };
  const fit = meta.tlFit === "cover" ? "cover" : "contain";
  const [lit, setLit] = useState<Record<string, number>>({});
  const hidden = useMemo(() => (meta.tlTracks || {}) as Partial<Record<Track | "vaudio", boolean>>, [meta.tlTracks]);
  const hideKey = (hidden.video ? 1 : 0) + (hidden.audio ? 2 : 0) + (hidden.subtitle ? 4 : 0) + (hidden.overlay ? 8 : 0) + (hidden.vaudio ? 16 : 0) + (hidden.text ? 32 : 0) + (hidden.color ? 64 : 0);
  const studio = full && !dock;
  const initial = useRef(session?.current).current;
  const initPanel = (PANELS.some(([k]) => k === (initial?.panel || meta.tlPanel)) ? (initial?.panel || meta.tlPanel) : "media") as Panel;
  const [panel, setPanel] = useState<Panel>(initPanel);
  /** 访问过的面板保持挂载（隐藏），切回来时搜索词 / 标签页 / 滚动位置都还在 */
  const [visited, setVisited] = useState<Set<Panel>>(() => new Set([initPanel]));
  const sideRef = useRef<HTMLElement>(null);
  const panelScroll = useRef<Record<string, number>>({});
  const packH = useRef<Record<string, number>>({});
  const [timelineH, setTimelineH] = useState(initial?.tlH ?? meta.tlTimelineH ?? 0);
  const [quickH, setQuickH] = useState(initial?.heights?.quick ?? meta.tlQuickH ?? 0);
  const [sideW, setSideW] = useState(initial?.sideW ?? meta.tlSideW ?? 0);
  const [vol, setVol] = useState(initial?.vol ?? meta.tlVolume ?? 1);
  const volRef = useRef(vol); volRef.current = vol;
  const [monZoom, setMonZoom] = useState(meta.tlZoom ?? 100);
  /** 预览容器内容区真实尺寸（扣除 padding）：画布显示尺寸由它和项目画幅共同决定，保证完整可见不裁切 */
  const [monSize, setMonSize] = useState({ w: 0, h: 0 });
  /** 轻量时间线浮窗的真实可用区域：避让左工具栏与右侧 Agent（展开/收起都重新测量） */
  const [quickInset, setQuickInset] = useState({ left: 72, right: 16, bottom: 12 });
  const [annotMode, setAnnotMode] = useState(false);
  const [annots, setAnnots] = useState<Annot[]>((meta.tlAnnote || []) as Annot[]);
  const [activeAnnot, setActiveAnnot] = useState<string | null>(null);
  const [audioTab, setAudioTab] = useState<"lib" | "music">("lib");
  const [musicSubTab, setMusicSubTab] = useState<"gen" | "history">("gen");
  const [musicScope, setMusicScope] = useState<"entire" | "selected">("entire");
  const [musicMood, setMusicMood] = useState("");
  const [musicStyle, setMusicStyle] = useState("电影史诗");
  const [agentOpen, setAgentOpen] = useState(false);
  const [subTab, setSubTab] = useState<"sub" | "style">("sub");
  const [subCat, setSubCat] = useState<SubCategory>("all");
  const [textTab, setTextTab] = useState<"preset" | "style">("preset");
  const [textCat, setTextCat] = useState<TextCategory>("all");
  const [customRatioOpen, setCustomRatioOpen] = useState(() => !(["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"].includes(ratio)));
  const [customW, setCustomW] = useState(() => String(parseRatio(ratio)[0]));
  const [customH, setCustomH] = useState(() => String(parseRatio(ratio)[1]));
  const [textPreset, setTextPreset] = useState("default");
  /** 属性面板分组（参考 LibTV）：视频 / 音频 / 色彩 / 变速 */
  const [propTab, setPropTab] = useState<"video" | "audio" | "color" | "speed">("video");
  const [tlClipboard, setTlClipboard] = useState<Clip[]>([]);
  const [resizeTrack, setResizeTrack] = useState<{ tr: Track | "vaudio"; h: number } | null>(null);
  const [resizing, setResizing] = useState<"timeline" | "quick" | "side" | "mon" | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const upload = () => fileInput.current?.click();
  const importFiles = async (files: File[]) => {
    const media = files.filter((f) => /^(video|image|audio)\//.test(f.type));
    if (!media.length) { store.toast("请选择视频、图片或音频"); return; }
    try {
      await addFiles(store, media, { x: node.x - 280, y: node.y + 100 }, { linkTo: node.id });
    } catch (e) { store.toast(e instanceof Error ? e.message : "素材上传失败"); }
  };
  const [sel, setSel] = useState<Set<string>>(() => new Set(initial?.sel ?? []));
  const visitedRef = useRef(visited); visitedRef.current = visited;
  const [t, setT] = useState(initial?.t ?? 0); const tRef = useRef(0); tRef.current = t;
  const [playing, setPlaying] = useState(false);
  /** 预览全屏走应用内浮层，不再调用浏览器原生 Fullscreen（macOS 会切到独立全屏空间/切屏） */
  const [previewFull, setPreviewFull] = useState(false); const previewFullRef = useRef(false); previewFullRef.current = previewFull;
  const fsScreen = useRef<HTMLCanvasElement>(null);
  const reviewScreen = useRef<HTMLCanvasElement>(null);
  const [pps, setPps] = useState(() => Number(initial?.pps ?? meta.tlPps ?? 36) || 36);
  /** 用户主动缩放过（按钮 / 滑杆 / 滚轮）后，加素材 / 改时长不再自动重置缩放 */
  const userZoomRef = useRef<boolean>(!!meta.tlZoomUser);
  const ppsRef = useRef(pps); ppsRef.current = pps;
  const wave = useWaveColor();
  const [drag, setDrag] = useState<Drag | null>(null);
  const [box, setBox] = useState<Box | null>(null);
  const [io, setIo] = useState<IO | null>(initial?.io ?? null);
  /** 「+N 更多」浮层的屏幕位置（null = 收起）；列表跟着 pending 建议实时变 */
  const [more, setMore] = useState<{ x: number; y: number } | null>(null);
  /** 预览区 + 建议轨一共能用的高度（CSS px）：建议轨行数按它和预览保底 240 算，节点尺寸变了会跟着更新 */
  const [availH, setAvailH] = useState(0);
  const [loop, setLoop] = useState(initial?.loop ?? false);
  const [busy, setBusy] = useState<string | null>(null);
  const [tool, setTool] = useState<Tool>(initial?.tool ?? "select");
  /** 轨道横向滚动量：滚到轨道头底下的播放头 / 标记线不画，免得在轨道头之间的缝里露出来 */
  const [lanesX, setLanesX] = useState(0);
  const locked = (meta.tlLock || {}) as Partial<Record<Track, boolean>>;
  const marks = useMemo(() => ((meta.tlMarks || []) as Mark[]).filter((m) => Number.isFinite(m.t)).sort((a, b) => a.t - b.t), [meta.tlMarks]);
  const sugs = useMemo(() => ((meta.tlSugs || []) as Sug[]), [meta.tlSugs]);
  // 只有 pending 的建议显示在「建议」轨上；采纳 / 忽略过的等 3 秒清掉
  const pend = useMemo(() => sugs.filter((s) => s.state === "pending"), [sugs]);
  const isLocked = (c: Clip) => !!locked[trackOf(c)];
  const screen = useRef<HTMLCanvasElement>(null); const player = useRef<TimelinePlayer | null>(null);
  /** 播放器里已加载素材的真实像素尺寸（按片段 id）：导出清晰度默认按它定档 */
  const [mediaSizes, setMediaSizes] = useState<Record<string, MediaSize>>({});
  const lanes = useRef<HTMLDivElement>(null); const root = useRef<HTMLDivElement>(null); const mon = useRef<HTMLDivElement>(null); const frameRef = useRef<HTMLDivElement>(null);
  const focus = () => root.current?.focus({ preventScroll: true });

  // 拖动中的临时片段表：修剪时实时重排，移动时只平移被拖的那段
  const shown = useMemo(() => {
    if (!drag || drag.mode === "move") return clips;
    if (drag.mode === "roll") return rollEdit(clips, drag.id, drag.dt);
    if (drag.mode === "slide") return slideEdit(clips, drag.id, drag.dt);
    if (drag.mode === "slip") return clips.map((c) => (c.id === drag.id ? slipEdit(c, drag.dt) : c));
    return clips.map((c) => (c.id === drag.id ? trimEdge(c, drag.mode as "l" | "r", drag.dt) : c));
  }, [clips, drag]);
  // 隐藏的轨道不进预览 / 导出，也不显示片段
  const visRaw = useMemo(() => shown.filter((c) => !hidden[trackOf(c)]), [shown, hideKey]);
  // 「原声」轨静音 = 画面里视频自带的声音都不出（预览 / 导出一致）；界面上的片段仍按原音量显示
  const visible = useMemo(() => (hidden.vaudio ? visRaw.map((c) => (c.mediaKind === "video" && (trackOf(c) === "video" || trackOf(c) === "overlay") ? { ...c, volume: 0 } : c)) : visRaw), [visRaw, hideKey]);
  // 参与导出的画面素材尺寸：优先播放器实测到的自然尺寸，素材没加载出来时退回源节点输出的 w/h
  const mediaList = useMemo(() => visible.flatMap((c): MediaSize[] => {
    if (c.type === "subtitle" || c.mediaKind === "audio" || !c.url) return [];
    const got = mediaSizes[c.id];
    if (got && got.w > 0 && got.h > 0) return [got];
    const src = c.sourceNodeId ? store.node(c.sourceNodeId) : null;
    const o = src ? outOf(src) : null;
    const w = Number(o?.w); const h = Number(o?.h);
    return w > 0 && h > 0 ? [{ w, h }] : [];
  }), [visible, mediaSizes, doc, store]);
  const res = explicitRes || autoRes(mediaList);
  const autoOut = useMemo(() => frameSize(ratio, autoRes(mediaList)), [ratio, mediaList]);
  const total = useMemo(() => totalOf(visible), [visible]);
  const tracks = useMemo(() => ({
    video: place(visRaw, "video"), audio: place(visRaw, "audio"),
    overlay: place(visRaw, "overlay"), text: place(visRaw, "text"), subtitle: place(visRaw, "subtitle"), color: place(visRaw, "color"),
  }), [visRaw]);
  const [viewWidth, setViewWidth] = useState(node.w);
  useLayoutEffect(() => {
    const el = lanes.current;
    if (!el) return;
    el.scrollLeft = session?.current?.left ?? initial?.left ?? 0;
    const resize = () => setViewWidth(el.clientWidth);
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [initial, quick]);
  useEffect(() => {
    if (!quick) return;
    const measure = () => {
      const lb = document.getElementById("lb");
      const ag = document.getElementById("agent");
      const lr = lb && getComputedStyle(lb).display !== "none" ? lb.getBoundingClientRect() : null;
      const ar = ag && getComputedStyle(ag).display !== "none" && ag.getBoundingClientRect().width > 0 ? ag.getBoundingClientRect() : null;
      const left = lr && lr.width > 0 && lr.right < window.innerWidth * 0.35 ? Math.round(lr.right + 12) : 16;
      const right = ar && ar.left < window.innerWidth - 40 ? Math.round(window.innerWidth - ar.left + 12) : 16;
      const next = { left, right, bottom: 12 };
      setQuickInset((p) => (p.left === next.left && p.right === next.right && p.bottom === next.bottom ? p : next));
    };
    measure();
    const ro = new ResizeObserver(measure); ro.observe(document.body);
    const lbEl = document.getElementById("lb"); const agEl = document.getElementById("agent"); if (lbEl) ro.observe(lbEl); if (agEl) ro.observe(agEl);
    const mo = new MutationObserver(measure); mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["style", "class", "hidden"] });
    window.addEventListener("resize", measure);
    return () => { ro.disconnect(); mo.disconnect(); window.removeEventListener("resize", measure); };
  }, [quick]);

  useLayoutEffect(() => {
    const el = mon.current; if (!el) return;
    const measure = () => {
      const cs = getComputedStyle(el);
      const pw = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      const ph = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
      const w0 = Math.max(0, el.clientWidth - pw); const h0 = Math.max(0, el.clientHeight - ph);
      setMonSize((old) => (Math.abs(old.w - w0) < 0.5 && Math.abs(old.h - h0) < 0.5 ? old : { w: w0, h: h0 }));
    };
    measure();
    const ro = new ResizeObserver(measure); ro.observe(el);
    const onWin = () => measure(); window.addEventListener("resize", onWin);
    return () => { ro.disconnect(); window.removeEventListener("resize", onWin); };
  }, [quick, full, dock, sideW, timelineH]);
  // 切换画布 / 全屏时组件会重新挂载，只保留当前会话，不写入项目历史。
  useLayoutEffect(() => {
    if (session) session.current = { sel, t, pps, io, loop, tool, left: lanes.current?.scrollLeft ?? 0, vol, panel, tlH: timelineH, sideW, heights: { quick: quickH } };
  }, [session, sel, t, pps, io, loop, tool, lanesX, vol, panel, timelineH, sideW, quickH]);
  /** 面板切换：记住每个面板的滚动位置，已访问过的面板保持挂载不丢输入状态 */
  const pickPanel = (key: Panel) => {
    if (sideRef.current) panelScroll.current[panel] = sideRef.current.scrollTop;
    setVisited((old) => (old.has(key) ? old : new Set([...old, key])));
    setPanel(key);
    store.updateNode(node.id, (n) => ({ ...n, data: { ...((n.data as object) || {}), tlPanel: key } }), { history: false });
  };
  useLayoutEffect(() => {
    if (sideRef.current) sideRef.current.scrollTop = panelScroll.current[panel] ?? 0;
  }, [panel]);
  useEffect(() => {
    if (drag || !io || io.b <= total) return;
    if (total - io.a >= 0.1) setIo({ ...io, b: total });
    else { setIo(null); setLoop(false); }
  }, [total, io, drag]);
  const selClips = useMemo(() => visRaw.filter((c) => sel.has(c.id)), [visRaw, sel]);
  const selOne = selClips.length === 1 ? selClips[0] : null;
  const selPlaced = selOne ? tracks[trackOf(selOne)].find((p) => p.clip.id === selOne.id) : undefined;
  const hasEditableSelection = selClips.some((c) => !isLocked(c));

  /** 主轨区间快照（id + 起止），用来判断本次编辑是否改动了主轨时间线 */
  const mainSig = (list: Clip[]) => place(list, "video").map((p) => p.clip.id + "@" + r3s(p.start) + "-" + r3s(p.end)).join("|");
  /**
   * 统一编辑事务：先规范化（唯一 ID），若主轨起止/顺序发生变化，再对附属片段做一次归属映射（移动 / 裁短 / 删除 / 随分割切开）。
   * 所有会改时间的操作都必须走这里，禁止在按钮处理里各自再加一次联动 delta。
   */
  const applyRelink = (next: Clip[], opts?: { relink?: boolean; split?: Array<{ oldId: string; newId: string; cut: number }>; skipIds?: Iterable<string>; protectHidden?: Partial<Record<Track | "vaudio", boolean>> }): { list: Clip[]; error: string | null } => {
    const old = clips; let list = normalize(next);
    if (opts?.relink !== false && mainSig(old) !== mainSig(list)) {
      const res = relinkAfterEditResult(old, list, { linkOn, linkOpts: activeLinkOpts, locked, protectHidden: opts?.protectHidden, split: opts?.split, skipIds: opts?.skipIds, mkId: () => uid("clip") });
      if (res.errors.length) return { list: old, error: res.errors[0] };
      list = normalize(res.clips);
    }
    return { list, error: null };
  };
  /** 自由轨（字幕 / 文字 / 音频 / 画中画）被手工挪动 / 修剪 / 切开后，按新区间重新明确归属：唯一主轨内写归属，跨段 / 重叠则清掉 */
  const reownFree = (next: Clip[], ids: Iterable<string>) => {
    const set = ids instanceof Set ? ids : new Set(ids);
    if (!set.size) return next;
    const mains = place(next, "video");
    return normalize(next.map((c) => (set.has(c.id) && trackOf(c) !== "video" && !c.independent && !isLocked(c) ? withLinkOwner(c, next, mains) : c)));
  };
  const commit = (next: Clip[], opts?: { relink?: boolean; split?: Array<{ oldId: string; newId: string; cut: number }>; skipIds?: Iterable<string>; protectHidden?: Partial<Record<Track | "vaudio", boolean>> }) => {
    const res = applyRelink(next, opts);
    if (res.error) { store.toast(res.error, 5000); return false; }
    store.snapshot(); store.updateNode(node.id, (n) => ({ ...n, clips: res.list }));
    return true;
  };
  const sugOf = () => (((store.node(node.id)?.data as TlData | undefined)?.tlSugs) || []) as Sug[];
  const setSugs = (list: Sug[]) => store.updateNode(node.id, (n) => ({ ...n, data: { ...((n.data as object) || {}), tlSugs: list.length ? list : undefined } }), { history: false });
  /** 采纳 / 忽略过的建议 3 秒后从数据里清掉（撤销快照里还留着那一份，⌘Z 照样回到 pending） */
  useEffect(() => {
    const done = ((meta.tlSugs || []) as Sug[]).filter((s) => s.state !== "pending");
    if (!done.length) return;
    const timers = done.map((s) => window.setTimeout(() => {
      const list = sugOf();
      if (!list.some((x) => x.id === s.id && x.state !== "pending")) return;
      setSugs(list.filter((x) => x.id !== s.id));
    }, 3000));
    return () => timers.forEach((x) => window.clearTimeout(x));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meta.tlSugs]);
  const setMeta = (p: { ratio?: string } & TlData) => {
    store.snapshot();
    store.updateNode(node.id, (n) => {
      const { ratio: r, ...rest } = p;
      return { ...n, ...(r ? { ratio: r } : {}), ...(Object.keys(rest).length ? { data: { ...((n.data as object) || {}), ...rest } } : {}) };
    });
  };
  /** 不压撤销快照的轻量设置（面板选择 / 音量 / 开关 / 高度） */
  const setMetaLive = (p: TlData) => store.updateNode(node.id, (n) => ({ ...n, data: { ...((n.data as object) || {}), ...p } }), { history: false });
  const setSelSafe = (next: Set<string>) => setSel(next);

  /* ---------- 来源同步：片段的来源节点 = 画布上的那条连线 ---------- */
  useEffect(() => {
    syncTimelineEdges(store, node.id);
    // 源节点重新生成出新版本时，片段跟着换素材（否则时间线里还是旧片子）；只补缺的，不记历史
    const patch = clips.flatMap((c) => {
      const src = c.sourceNodeId ? store.node(c.sourceNodeId) : null; if (!src) return [];
      const o = outOf(src); const url = o?.url || src.url || ""; if (!url || url === c.url) return [];
      const dur = Number(o?.dur) > 0 ? Number(o!.dur) : 0;
      return [{ id: c.id, url, ...(o?.frame && o.frame !== c.thumb ? { thumb: o.frame } : {}), ...(dur ? { srcDur: dur } : {}) }];
    });
    if (!patch.length) return;
    const by = new Map(patch.map((p) => [p.id, p]));
    store.updateNode(node.id, (n) => ({ ...n, clips: ((n.clips || []) as Clip[]).map((c) => (by.has(c.id) ? { ...c, ...by.get(c.id)! } : c)) }), { history: false });
  }, [clips, doc, node.id, store]);

  /* ---------- 播放引擎 ---------- */
  // 预览按节点的实际大小挑够用的清晰度档：760px 的节点没必要按 4K 逐帧画
  const previewRes = useMemo(() => {
    const need = Math.min(2160, Math.max(720, Math.round((full ? window.innerWidth * 0.62 : node.w) * 1.15)));
    return RESES.find((r) => (SHORT[r] || 720) >= need) || "4K";
  }, [node.w, full]);
  const fsSize = useMemo(() => frameSize(ratio, previewRes), [ratio, previewRes]);
  useEffect(() => {
    const fs = fsScreen.current, cv = screen.current;
    if (previewFull && fs && cv) fs.getContext("2d")?.drawImage(cv, 0, 0, fs.width, fs.height);
  }, [previewFull]);
  // 全屏预览浮层在 .cn-root 下（不在 .tle 里），Esc 用 window 捕获统一收；不触发任何原生 Fullscreen
  useEffect(() => {
    if (!previewFull) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault(); e.stopPropagation(); setPreviewFull(false);
    };
    window.addEventListener("keydown", onEsc, true);
    return () => window.removeEventListener("keydown", onEsc, true);
  }, [previewFull]);
  useEffect(() => {
    const cv = screen.current; if (!cv) return;
    const size = frameSize(ratio, previewRes);
    const p = new TimelinePlayer({ canvas: cv, ...size, subStyle, fit, resolve: (u) => resolveMediaUrl(store.backend, u), onTime: (v) => {
      setT(v);
      const mirror = reviewScreen.current;
      if (mirror) mirror.getContext("2d")?.drawImage(cv, 0, 0, mirror.width, mirror.height);
      const fs = fsScreen.current;
      if (fs) fs.getContext("2d")?.drawImage(cv, 0, 0, fs.width, fs.height);
    }, onEnd: () => setPlaying(false) });
    player.current = p;
    return () => { p.destroy(); player.current = null; setPlaying(false); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ratio, previewRes, store]);
  useEffect(() => { player.current?.setSubStyle(subStyle); }, [subStyle.size, subStyle.pos]);
  useEffect(() => {
    player.current?.setVolume(vol);
    const cur = (store.node(node.id)?.data as TlData | undefined)?.tlVolume;
    if (cur !== vol) store.updateNode(node.id, (n) => ({ ...n, data: { ...((n.data as object) || {}), tlVolume: vol } }), { history: false });
  }, [vol]);
  useEffect(() => { player.current?.setFit(fit); }, [fit]);
  useEffect(() => { player.current?.setRange(loop && io ? { start: io.a, end: io.b } : null, loop); }, [io, loop, ratio, previewRes, store]);
  useEffect(() => {
    const p = player.current; if (!p) return; let alive = true;
    void p.setClips(visible).then(() => {
      if (!alive) return;
      setMediaSizes(p.mediaSizes());
      if (!p.playing) void p.seek(Math.min(tRef.current, totalOf(visible)));
      // 素材真实时长补进片段（只补缺的 / 超出的，不记历史）
      const fix = p.durations(); const patch = visible.filter((c) => fix[c.id] && !c.pad && (!c.srcDur || c.outPoint > fix[c.id] + 0.05));
      if (patch.length) store.updateNode(node.id, (n) => ({ ...n, clips: ((n.clips || []) as Clip[]).map((c) => (fix[c.id] && patch.some((x) => x.id === c.id) ? { ...c, srcDur: fix[c.id], outPoint: Math.min(c.outPoint, fix[c.id]), inPoint: Math.min(c.inPoint, Math.max(0, fix[c.id] - 0.1)) } : c)) }));
    });
    return () => { alive = false; };
  }, [visible, ratio, previewRes, store, node.id]);
  // 播放和键盘跳转时让播放头保持在可视范围里
  useEffect(() => {
    const el = lanes.current; if (!el) return;
    const x = LAB + t * pps; const view = el.clientWidth;
    if (x > el.scrollLeft + view - 40) el.scrollLeft = x - LAB - 40;
    else if (x < el.scrollLeft + LAB) el.scrollLeft = Math.max(0, x - LAB - 40);
  }, [t]);

  /** 时间对齐到帧（30fps）：播放头、修剪、切开都落在帧边界上，导出时不会出现半帧 */
  const toFrame = (v: number) => Math.round(v / frameSec) * frameSec;
  const pause = () => { if (playing || player.current?.playing) { player.current?.pause(); setPlaying(false); } };
  const scrubTo = (v: number) => {
    const x = Math.max(0, Math.min(total, v >= total ? total : toFrame(v)));
    tRef.current = x; setT(x); player.current?.requestSeek(x);
  };
  const seekNow = (v: number) => { pause(); scrubTo(v); };
  const toggle = () => {
    const p = player.current; if (!p) return;
    if (playing || p.playing) { pause(); return; }
    setPlaying(true); void p.play(tRef.current).catch(() => setPlaying(false));
  };
  const cuts = useMemo(() => {
    const points = Object.values(tracks).flatMap((row) => row.flatMap((p) => [toFrame(p.start), toFrame(p.end)]));
    return [...new Set([0, ...points, total])].sort((a, b) => a - b);
  }, [tracks, total]);
  const jumpCut = (dir: 1 | -1) => {
    const at = tRef.current;
    const hit = (dir > 0 ? cuts : [...cuts].reverse()).find((v) => (v - at) * dir > frameSec / 2);
    seekNow(hit ?? (dir > 0 ? total : 0));
  };
  const [editingTime, setEditingTime] = useState(false);
  const submitTime = (el: HTMLInputElement) => {
    const value = parseTimecode(el.value);
    if (value == null) { store.toast("请输入秒数或 分:秒:帧，帧数为 00–29"); el.select(); return; }
    seekNow(value); setEditingTime(false); focus();
  };

  /* ---------- 选中 ---------- */
  const pick = (e: React.PointerEvent | React.MouseEvent, id: string): Set<string> => {
    const multi = e.shiftKey || e.metaKey || e.ctrlKey;
    if (multi) { const next = new Set(sel); if (next.has(id)) next.delete(id); else next.add(id); setSel(next); return next; }
    if (sel.has(id) && sel.size > 1) return sel; // 已选中的一段按下去：留着多选，方便整块拖
    const next = new Set([id]); setSel(next); return next;
  };

  /* ---------- 编辑操作 ---------- */
  const split = () => {
    // 选中片段压着播放头：只切它（视频则只切主轨，并由事务联动附属轨）；否则切所有未锁定未隐藏的主轨视频。
    // 所有切分都基于「完整时间轴」的 place(clips, 轨) 真实位置：绝不把单个片段抽出来传给 splitAt，
    // 否则非首段会丢失全局起点（场景 A/B 复现的根因）。
    const editable = (c: Clip) => !isLocked(c) && !hidden[trackOf(c)];
    const pickedPlaced = selOne ? place(clips, trackOf(selOne)).find((q) => q.clip.id === selOne.id) : undefined;
    const picked = pickedPlaced && t > pickedPlaced.start && t < pickedPlaced.end ? selOne!.id : undefined;
    if (picked && selOne && !editable(selOne)) { store.toast(isLocked(selOne) ? "选中的片段所在轨道已锁定" : "选中的片段所在轨道已隐藏"); return; }
    const mkId = () => uid("clip");
    if (picked) {
      const sc = clips.find((x) => x.id === picked)!; const tr = trackOf(sc);
      const r0 = splitAt(clips, t, picked, mkId);
      if (!r0.made.length) { store.toast("播放头要停在片段中间才能切开"); return; }
      const rightId = r0.made[0];
      const left = r0.clips.find((x) => x.id === picked);
      const right = r0.clips.find((x) => x.id === rightId);
      if (!left || !right) { store.toast("播放头要停在片段中间才能切开"); return; }
      const edited = clips.flatMap((x) => (x.id === picked ? [left, right] : [x]));
      if (tr === "video") commit(edited, { split: [{ oldId: picked, newId: rightId, cut: t }], protectHidden: { ...hidden } });
      else commit(reownFree(edited, [picked, rightId]), { relink: false }); // 字幕 / 文字 / 音频 / 画中画：只切这一段，不联动主轨
      setSel(new Set(r0.made));
      return;
    }
    // 用完整主轨布局判断播放头压着哪些可编辑片段（锁定 / 隐藏片段仍占真实时间位置）
    const crossing = place(clips, "video").filter((p) => editable(p.clip) && t > p.start + MIN_DATA_LEN && t < p.end - MIN_DATA_LEN).map((p) => p.clip.id);
    if (!crossing.length) { store.toast("播放头要停在片段中间才能切开"); return; }
    let next = clips; const splitMap: Array<{ oldId: string; newId: string; cut: number }> = [];
    for (const oldId of crossing) {
      const r = splitAt(next, t, oldId, mkId);
      if (!r.made.length) continue;
      next = r.clips;
      splitMap.push({ oldId, newId: r.made[0], cut: t });
    }
    if (!splitMap.length) { store.toast("播放头要停在片段中间才能切开"); return; }
    // 锁定 / 隐藏片段原样保留（id 过滤 + place 真实位置，不复制、不重复追加）
    commit(next, { split: splitMap, protectHidden: { ...hidden } });
    if (splitMap.length === 1) setSel(new Set([splitMap[0].newId]));
  };
  /** Q / E：把播放头所在片段的左边 / 右边剪掉（只改使用区间，源视频不动）；主轨长度变化后走统一事务联动附属片段 */
  const trimTo = (side: "l" | "r") => {
    const c0 = selOne; const tracks: Track[] = c0 && trackOf(c0) !== "subtitle" ? [trackOf(c0)] : ["video", "audio"];
    const p = tracks.filter((tr) => !hidden[tr]).flatMap((tr) => place(clips, tr)).find((q) => (!c0 || trackOf(c0) === "subtitle" || q.clip.id === c0.id) && t > q.start + 0.05 && t < q.end - 0.05);
    if (!p) { store.toast("播放头要停在片段中间"); return; }
    if (isLocked(p.clip) || hidden[trackOf(p.clip)]) { store.toast("当前轨道已锁定或隐藏"); return; }
    const next = trimEdge(p.clip, side, side === "l" ? t - p.start : t - p.end);
    commit(clips.map((x) => (x.id === p.clip.id ? next : x))); setSel(new Set([p.clip.id]));
    if (side === "l") seekNow(p.start);
  };
  const dup = (selection = selClips) => {
    const ids = selection.filter((c) => !isLocked(c)).map((c) => c.id);
    if (!ids.length) return;
    let next = clips; const made: string[] = [];
    for (const id of ids) { const nid = uid("clip"); next = duplicate(next, id, nid); if (next.some((x) => x.id === nid)) made.push(nid); }
    commit(reownFree(next, made)); setSel(new Set(made));
  };
  const toggleMute = (selection = selClips) => {
    const list = selection.filter((c) => !isLocked(c) && c.type !== "subtitle" && c.mediaKind !== "image");
    if (!list.length) return;
    const muted = list.every((c) => volOf(c) === 0);
    const ids = new Set(list.map((c) => c.id));
    commit(clips.map((x) => (ids.has(x.id) ? { ...x, volume: muted ? 1 : 0 } : x)));
  };
  const locate = (id: string) => { const c = clips.find((x) => x.id === id); const src = c?.sourceNodeId ? store.node(c.sourceNodeId) : null; if (!src) { store.toast("源节点已经不在画布上了"); return; } if (full && !dock) onDock?.();
    requestAnimationFrame(() => ctl.focusNode(src.id));
  };
  const clipMenu = (e: React.MouseEvent, id: string) => {
    e.preventDefault(); e.stopPropagation(); const ids = pick(e, id);
    const selection = visRaw.filter((x) => ids.has(x.id));
    const c = clips.find((x) => x.id === id); const many = ids.size > 1;
    openPop(e.currentTarget as HTMLElement, (close) => <>
      <button className="mi" data-clipmenu="dup" onClick={() => { close(); dup(selection); }}><span className="ic"><Icon name="copy" size="s" /></span>{many ? `复制 ${ids.size} 段` : "复制片段"}<span className="k">D</span></button>
      {c && c.type !== "subtitle" && c.mediaKind !== "image" ? <button className="mi" data-clipmenu="mute" onClick={() => { close(); toggleMute(selection); }}><span className="ic"><Icon name={volOf(c) === 0 ? "volume" : "mute"} size="s" /></span>{volOf(c) === 0 ? "取消静音" : "静音"}<span className="k">M</span></button> : null}
      {!many && c && (trackOf(c) === "video" || trackOf(c) === "overlay") ? <button className="mi" data-clipmenu="layer" onClick={() => { close(); toggleLayer(c); }}><span className="ic"><Icon name="layers" size="s" /></span>{trackOf(c) === "overlay" ? "移回主画面轨" : "移到画中画轨"}</button> : null}
      {!many && canRetake(c) ? <button className="mi" data-clipmenu="retake" onClick={() => { close(); if (c) openRetake(c); }}><span className="ic"><Icon name="camera" size="s" /></span>{c?.mediaKind === "video" ? "片段重拍" : "重拍"}</button> : null}
      {c?.type !== "subtitle" ? <button className="mi" data-clipmenu="locate" onClick={() => { close(); locate(id); }}><span className="ic"><Icon name="fit" size="s" /></span>定位源节点</button> : null}
      <button className="mi danger" data-clipmenu="remove" onClick={() => { close(); remove(selection); }}><span className="ic"><Icon name="trash" size="s" /></span>{many ? `移除 ${ids.size} 段` : "移除片段"}<span className="k">源节点保留</span></button>
    </>, "down");
  };
  const remove = (selection = selClips) => {
    const ids = new Set(selection.filter((c) => !isLocked(c)).map((c) => c.id));
    if (!ids.size) { if (selClips.length) store.toast("选中的片段所在轨道已锁定"); return; }
    const hadLocked = selection.some((c) => isLocked(c));
    // 删除主轨后由统一事务按归属重算：属于被删主轨的联动附属片段一起删，幸存主轨的附属片段随补位移动；锁定 / 跨镜头 / 独立素材不动
    commit(clips.filter((c) => !ids.has(c.id)));
    setSel(new Set());
    if (hadLocked) store.toast("锁定轨道的片段已保留，未参与本次删除");
  };
  // 片段选中后，Delete/Backspace 一律删片段：焦点在画布或右键菜单上（例如右键节点后再按 Delete）也能用。
  // 输入框/可编辑区不抢；画布上已选节点/连线时让画布自己处理（那时用户意图是删节点）。
  const selRef = useRef(sel); selRef.current = sel;
  const removeRef = useRef(remove); removeRef.current = remove;
  useEffect(() => {
    const onWinKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key !== "Delete" && e.key !== "Backspace") return;
      if (!selRef.current.size) return;
      if ((e.target as HTMLElement)?.closest?.(".tle-smart,.tle-rt")) return;
      if (store.state.ui.timelinePanel && !root.current?.contains(e.target as Node)) return;
      if (store.state.ui.sel.size || store.state.ui.edge) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      e.preventDefault(); e.stopPropagation();
      closePop();
      removeRef.current();
    };
    window.addEventListener("keydown", onWinKey, true);
    return () => window.removeEventListener("keydown", onWinKey, true);
  }, [store]);
  /** 批量改片段属性（多选时作用于全部选中） */
  const TIMING_KEYS = ["speed", "start", "end", "inPoint", "outPoint", "srcDur", "trans", "transMs"];
  const patchSel = (p: Partial<Clip>, history = false) => {
    // 只改当前选中的片段：调色是片段自身属性，不会顺带改动未选中的画中画或其它镜头
    const ids = new Set(selClips.filter((c) => !isLocked(c)).map((c) => c.id)); if (!ids.size) return;
    const speedChanged = Object.prototype.hasOwnProperty.call(p, "speed") && p.speed != null;
    // 超出 1/16–16× 的能力边界时明确阻止，不静默夹值或截断素材
    if (speedChanged && !rateSupported(Number(p.speed))) { store.toast("倍速超出 1/16–16× 支持范围，已阻止本次操作", 5000); return; }
    const rest: Partial<Clip> = speedChanged ? (() => { const { speed: _s, ...r } = p; return r; })() : p;
    // 变速时同步把片段自身关键帧按源时间重算（t' = t × 旧速度 / 新速度），保持同一源帧的画面
    let base = normalize(clips.map((c) => {
      if (!ids.has(c.id)) return c;
      const x = speedChanged ? setClipSpeed(c, Number(p.speed)) : c;
      return Object.keys(rest).length ? { ...x, ...rest } : x;
    }));
    const timing = Object.keys(p).some((k) => TIMING_KEYS.includes(k));
    const freeIds = [...ids].filter((id) => { const c = clips.find((x) => x.id === id); return c && trackOf(c) !== "video"; });
    if (timing && freeIds.length) base = reownFree(base, freeIds);
    const mainTouched = [...ids].some((id) => { const c = clips.find((x) => x.id === id); return c && trackOf(c) === "video"; });
    // 速度 / 入出点 / 转场（trans / transMs 会改变重叠进场的起点与主轨布局）统一走 applyRelink：
    // 主轨区间由 place 真实重算，转场面板与属性面板两个入口都调这里，得到同一条联动结果。
    // 本次同时被手工修改的附属片段（skipIds）不二次套用联动。
    let next = base;
    if (timing && mainTouched) {
      const res = applyRelink(base, { skipIds: freeIds });
      if (res.error) { store.toast(res.error, 5000); return; }
      next = res.list;
    }
    if (history) store.snapshot();
    store.updateNode(node.id, (n) => ({ ...n, clips: next }));
  };
  /* ── 片段重拍（和 LibTV 同一套交互）：
   *   视频片段 → 在来源节点右边新建「原名-片段重拍」节点（来源视频连成它的参考视频），弹窗里是大预览 + 胶片条：
   *   在胶片条上点一下截一段（最多 5 段），提示词自动写成「把 @视频 中 00:03–00:08：」，后面写要怎么改；
   *   不截片段 = 整段重来（沿用原提示词）。出片后换进时间线（片段改跟新节点走，入出点不变）。
   *   图片片段 → 直接打开来源节点的生成面板，出新版本自动替换。 ── */
  const [smart, setSmart] = useState<"rough" | "speech" | null>(null);
  const [retake, setRetake] = useState<{ clipId: string; nodeId: string; base: number; seg?: { src: string; orig: string } } | null>(null);
  const [ranges, setRanges] = useState<SegRange[]>([]);
  const segPrefix = useRef("");
  const retakeSrc = useS((s) => (retake ? s.doc.nodes.find((n) => n.id === retake.nodeId) : undefined));
  const retakeRun = useS((s) => (retake ? s.runtime[retake.nodeId] : undefined));
  const retakeClip = retake ? clips.find((c) => c.id === retake.clipId) : undefined;
  const canRetake = (c: Clip | null | undefined): CanvasNode | null => {
    if (!c || isLocked(c) || c.type === "subtitle" || !c.sourceNodeId) return null;
    const src = store.node(c.sourceNodeId);
    return src && isGenKind(src.kind) ? src : null;
  };
  const openRetake = (c: Clip) => {
    if (pendingOf().some((p) => p.clipId === c.id && store.state.runtime[p.nodeId])) { store.toast("该片段正在重拍"); return; }
    const src = canRetake(c);
    if (!src) { store.toast(c.sourceNodeId ? "来源节点已经不在画布上了，没法重拍" : "这个片段不是画布上生成的，没法重拍"); return; }
    setSel(new Set([c.id])); setRanges([]); segPrefix.current = "";
    if (c.mediaKind !== "video" || src.kind !== "video") { const base = genOf(src).hist.length; setRetake({ clipId: c.id, nodeId: src.id, base }); addPending({ clipId: c.id, nodeId: src.id, base }); return; }
    const g = genOf(src); const base = g.title.replace(/ · \d+$/, "").replace(/-片段重拍$/, "");
    const fresh = regenAsNew(store, src, undefined, { quiet: true });
    // 视频编辑只接收第一路源视频，优先使用当前成片而非其上游参考。
    const sourceEdge = store.state.doc.edges.find((e) => e.from === src.id && e.to === fresh.id);
    store.patchGen(fresh.id, (current) => ({ title: base + "-片段重拍",
      order: sourceEdge ? [sourceEdge.id, ...current.order.filter((id) => id !== sourceEdge.id)] : current.order }), { history: false });
    // 片段重拍要模型能吃参考视频（视频编辑 / 参考视频生视频）：当前模型不行就换一个能用的（优先 Seedance 2.5，和 LibTV 一样）
    const okModel = (m?: { modes?: string[] } | null) => !!m?.modes?.some((x) => x === "视频编辑" || x === "参考视频生视频");
    if (!okModel(store.modelOf(store.node(fresh.id)!))) {
      const ms = (store.state.models || []).filter((m) => m.kind === "video" && okModel(m));
      const pick = ms.find((m) => /seedance[_-]?v?2[._]5/i.test(m.id)) || ms.find((m) => m.modes?.includes("视频编辑")) || ms[0];
      if (pick) store.patchGen(fresh.id, { params: defaultParams("video", pick) as VideoParams }, { history: false });
    }
    preferSourceVideoMode(store, fresh.id);
    store.setUI({ sel: new Set(), edge: null });
    setRetake({ clipId: c.id, nodeId: fresh.id, base: 0, seg: { src: src.id, orig: g.prompt || "" } });
    addPending({ clipId: c.id, nodeId: fresh.id, base: 0, seg: true });
  };
  const pendingOf = () => (((store.node(node.id)?.data as TlData | undefined)?.tlPending) || []) as Pending[];
  const setPending = (list: Pending[]) => store.updateNode(node.id, (n) => ({ ...n, data: { ...((n.data as object) || {}), tlPending: list.length ? list : undefined } }), { history: false });
  const addPending = (p: Pending) => setPending([...pendingOf().filter((x) => x.clipId !== p.clipId), p]);
  /** 关掉弹窗：片段重拍新建的节点要是还没生成过、也没在跑，就当没开过，删掉不留垃圾 */
  const closeRetake = () => {
    const r = retake; setRetake(null); if (!r) return;
    const n = store.node(r.nodeId); const running = !!(n && store.state.runtime[n.id]);
    // 还在生成：继续盯着，出片后照样换进时间线；没生成过：不用盯了（片段重拍新建的空节点顺手删掉）
    if (running) return;
    const p = pendingOf().find((x) => x.nodeId === r.nodeId);
    if (n && p && genOf(n).hist.length > p.base) return;
    setPending(pendingOf().filter((x) => x.nodeId !== r.nodeId));
    if (r.seg && n && !genOf(n).hist.length) store.removeNodes([n.id]);
  };
  const fmtSec = (v: number) => {
    const ms = Math.round(v * 1000);
    return String(Math.floor(ms / 60000)).padStart(2, "0") + ":" + ((ms % 60000) / 1000).toFixed(3).padStart(6, "0");
  };
  /** 截的片段变了：把提示词开头那句「把 @视频 中 …：」跟着改，用户写在后面的话保留 */
  const setSegRanges = (next: SegRange[]) => {
    setRanges(next);
    if (!retake?.seg) return; const n = store.node(retake.nodeId); if (!n) return;
    const cur = genOf(n).prompt || ""; const old = segPrefix.current;
    const pre = next.length ? `把 ${mentionToken(retake.seg.src)} 中 ${next.map((r) => fmtSec(r.a) + "–" + fmtSec(r.b) + (r.note?.trim() ? "（" + r.note.trim() + "）" : "")).join("；")}：` : "";
    let rest = old && cur.startsWith(old) ? cur.slice(old.length) : cur;
    if (!old && next.length && rest === retake.seg.orig) rest = "";
    const np = !next.length && !rest.trim() ? retake.seg.orig : pre + rest;
    segPrefix.current = pre;
    if (np !== cur) store.patchGen(n.id, { prompt: np }, { history: false });
  };
  /** 片段重拍点生成前：截了片段但「把 @视频 中 …：」后面没写改法，就别发——模型只拿到原片当参考、没有要改的内容，
   *  出来的片子和原来几乎一样，看上去就像「重拍了但没有变化」 */
  const segReady = () => {
    if (!retake?.seg) return true;
    if (!ranges.length) {
      addPending({ clipId: retake.clipId, nodeId: retake.nodeId, base: retake.base, seg: true });
      return true;
    }
    const n = store.node(retake.nodeId); const cur = n ? genOf(n).prompt || "" : ""; const pre = segPrefix.current;
    const rest = pre && cur.startsWith(pre) ? cur.slice(pre.length) : cur;
    if (!retakeClip || isLocked(retakeClip)) { store.toast("片段不可编辑"); return false; }
    if (!pre || !cur.startsWith(pre)) { store.toast("请保留开头的选段时间码，重新调整选段后再生成"); return false; }
    if (!rest.trim() && ranges.some((r) => !r.note?.trim())) {
      store.toast("请填写每一段的改法，或在时间码后补充统一要求");
      return false;
    }
    const params = genOf(n!).params as VideoParams;
    if (!["视频编辑", "参考视频生视频"].includes(params.mode)) {
      store.toast("请选择支持视频编辑或参考视频生视频的模型"); return false;
    }
    if (params.dur > 0 && ranges.some((r) => r.b > params.dur + 0.01)) {
      store.toast("生成时长短于所选区间的结束时间，请延长生成时长或调整选段"); return false;
    }
    addPending({ clipId: retakeClip.id, nodeId: retake.nodeId, base: genOf(n!).hist.length, seg: true,
      ranges: ranges.map(({ a, b }) => ({ a, b })), source: retakeClip.url });
    return true;
  };
  /** 把来源节点的某个版本换进片段：时长尽量不变（新视频更短就用新视频的长度），这样后面的片段不会被挤动。
   *  seg（片段重拍）：新视频是整段重新生成的，入出点原样保留；片段改跟新节点走 */
  const applyTake = (clipId: string, o: GenOutput | undefined, seg?: { nodeId: string }) => {
    if (!o || !o.url) return;
    store.snapshot();
    store.updateNode(node.id, (n) => ({ ...n, clips: ((n.clips || []) as Clip[]).map((c) => {
      if (c.id !== clipId) return c;
      const isImg = c.mediaKind === "image";
      const next: Clip = { ...c, url: o.url!, thumb: o.frame || (isImg ? o.url : undefined), ...(seg ? { sourceNodeId: seg.nodeId } : {}) };
      if (isImg) return next;
      const dur = Number(o.dur) > 0 ? Number(o.dur) : 0;
      if (seg && (!dur || dur >= c.outPoint - 0.05)) return { ...next, ...(dur ? { srcDur: dur } : {}) };
      const len = Math.max(0.1, c.outPoint - c.inPoint);
      return { ...next, inPoint: 0, outPoint: dur ? Math.min(dur, len) : len, ...(dur ? { srcDur: dur } : {}) };
    }) }));
  };
  // 重拍出片 → 换进时间线。盯的是节点数据里的 tlPending，所以弹窗关掉、退出全屏、刷新画布后出片也一样自动换进来
  const pendKey = JSON.stringify(meta.tlPending || []);
  // 一些视频任务只返回 URL。先读取真实时长，再决定能否按源时间码回填。
  const [probes, setProbes] = useState<Map<string, number>>(() => new Map());
  const probing = useRef(new Set<string>());
  const probeTake = async (url: string) => {
    if (probing.current.has(url)) return;
    probing.current.add(url);
    const video = document.createElement("video");
    let duration = 0;
    try {
      const src = await resolveMediaUrl(store.backend, url);
      duration = await new Promise<number>((resolve) => {
        const timer = window.setTimeout(() => resolve(0), 12000);
        const done = () => { window.clearTimeout(timer); resolve(Number.isFinite(video.duration) ? video.duration : 0); };
        video.onloadedmetadata = done; video.onerror = done;
        video.preload = "metadata"; video.src = src;
      });
    } catch { /* 无法读取时长时保留原剪辑 */ }
    finally {
      video.removeAttribute("src"); video.load();
      probing.current.delete(url); setProbes((old) => new Map(old).set(url, duration));
    }
  };
  useEffect(() => {
    const list = (meta.tlPending || []) as Pending[]; if (!list.length) return;
    let changed = false; const next: Pending[] = [];
    for (const p of list) {
      const n = store.node(p.nodeId); const c = clips.find((x) => x.id === p.clipId);
      if (!n || !c) { changed = true; continue; }
      const g = genOf(n);
      if (g.hist.length > p.base) {
        const o = g.hist[g.hi];
        if (o?.url) {
          if (p.ranges?.length) {
            if (!(Number(o.dur) > 0) && !probes.has(o.url)) {
              void probeTake(o.url); next.push(p); continue;
            }
            const current = (store.node(node.id)?.clips || []) as Clip[];
            const nextClips = c.url === p.source && !isLocked(c) ? spliceTake(current, c.id, p.ranges,
              { url: o.url, nodeId: n.id, dur: Number(o.dur) || probes.get(o.url), thumb: o.frame }, () => uid("clip")) : null;
            if (nextClips) {
              // 先消费任务再保存历史，撤销回填时不能再次触发同一任务。
              setPending(pendingOf().filter((job) => job.nodeId !== p.nodeId));
              commit(nextClips, { relink: false }); // spliceTake 保持主轨总时长不变，只是把同一镜头拆成多段替换
              setSel(new Set(nextClips.filter((x) => x.sourceNodeId === n.id).map((x) => x.id)));
              store.toast(`已替换 ${p.ranges.length} 个区间，其他画面保留原片`);
            } else store.toast("素材、时长或轨道状态不匹配，已保留原剪辑。可在画布查看重拍结果", 6000);
            if (retake?.nodeId === n.id) setRetake(null);
            changed = true;
            continue;
          }
          applyTake(p.clipId, o, p.seg ? { nodeId: n.id } : undefined);
          store.toast(p.seg ? `片段重拍完成，已换进剪辑时间线（「${g.title}」节点留在画布上）` : "新版本已换进剪辑时间线，不满意可以再拍或在「版本」里切回去", 5000);
        }
        changed = true;
        // 弹窗还开着：接着盯下一次生成
        if (retake && retake.nodeId === p.nodeId) next.push({ ...p, base: g.hist.length });
        continue;
      }
      next.push(p);
    }
    if (changed) setPending(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, pendKey, probes]);
  useEffect(() => { if (retake && !clips.some((c) => c.id === retake.clipId)) setRetake(null); }, [retake, clips]);
  const retakeView = retake && retakeSrc ? createPortal(
    <div className="modal-bg tle-rt-bg" onPointerDown={(e) => { if (e.target === e.currentTarget) closeRetake(); }}>
      <div className={"modal tle-rt" + (retake.seg ? " seg" : "")} role="dialog" aria-label="片段重拍" onPointerDown={(e) => e.stopPropagation()}>
        <div className="mhd">
          <Icon name="camera" size="s" /><span>{retake.seg ? "片段重拍" : "重拍"}</span><span className="tle-rt-n">{genOf(retakeSrc).title}</span>
          {retakeRun ? <span className="tle-busy"><i className="tle-spin" />生成中，可以关掉窗口，出片后自动换进剪辑时间线</span> : null}
          <span className="sp" />
          <button className="ib" aria-label="关闭" onClick={closeRetake}><Icon name="x" size="s" /></button>
        </div>
        <div className="mbd">
          {retake.seg && retakeClip
            ? <SegPicker url={retakeClip.url} clip={retakeClip} ranges={ranges} onChange={setSegRanges} locked={!!retakeRun} />
            : <p className="tle-rt-tip">改提示词或参数后生成，新版本会自动替换这个片段</p>}
          {retake.seg && ranges.length > 0 && <div className="tle-take-notes">
            {ranges.map((r, i) => <label key={i}><span className="tnum">{fmtSec(r.a)} – {fmtSec(r.b)}</span>
              <input aria-label={`第${i + 1}段改法`} placeholder="单独描述这一段，或在下方统一填写" disabled={!!retakeRun} value={r.note || ""}
                onChange={(e) => setSegRanges(ranges.map((item, j) => i === j ? { ...item, note: e.target.value } : item))} />
            </label>)}
          </div>}
          <div id="gp" className={"tle-rt-gp" + (retakeSrc.kind === "video" ? " gp-video" : "")}><GenPanel node={retakeSrc} runOpts={retake.seg ? undefined : { inPlace: true }} beforeSend={retake.seg ? segReady : undefined} /></div>
          {retake.seg ? <p className="tle-note">{ranges.length ? "一次生成，按原视频时间码替换选段，区间外保留原素材。" : "没有截片段：整段重新生成（来源视频作为参考）。"}需要支持「参考视频生视频」或「视频编辑」的模型；新节点会留在画布上。</p> : null}
        </div>
      </div>
    </div>, (document.querySelector(".cn-root") as HTMLElement | null) || document.body) : null;

  /* ── AI 剪辑 ── */
  const aiTarget = (needAudio: boolean): { c: Clip; p: Placed } | null => {
    const c = selOne;
    if (!c || c.type === "subtitle" || !c.url || c.mediaKind === "image" || (!needAudio && c.mediaKind === "audio")) { store.toast(needAudio ? "先选中一段视频或音频" : "先选中一段视频"); return null; }
    if (isLocked(c)) { store.toast("这条轨道已锁定"); return null; }
    const p = place(clips, trackOf(c)).find((q) => q.clip.id === c.id); return p ? { c, p } : null;
  };
  /** 落一条建议：同一类只留最新的 pending（重复点不会堆一长串），返回新建议 */
  const addSugs = (list: Array<Omit<Sug, "id" | "state">>) => {
    if (!list.length) return [];
    const made = list.map((s) => ({ ...s, id: uid("sug"), state: "pending" as const }));
    const kinds = new Set(made.map((s) => s.kind));
    const next = [...sugOf().filter((x) => !(x.state === "pending" && kinds.has(x.kind))), ...made];
    setSugs(next);
    // 播放头只跳一次：跳到这一批（含已经挂着的建议）里 from 最小的那条，先让人看到要改的那几秒。
    // 已经在那个位置就不动——后面再生成别的建议不会把播放头从第一条拽走（正在播也不打断）。
    if (!playing) {
      const first = next.filter((x) => x.state === "pending").reduce((m, x) => Math.min(m, x.from), Infinity);
      if (Number.isFinite(first) && Math.abs(first - tRef.current) > 1e-3) seekNow(first);
    }
    store.toast(`已生成 ${made.length} 条建议 · 在建议轨确认`, 4000);
    return made;
  };
  const aiScenes = async () => {
    const tg = aiTarget(false); if (!tg) return;
    const { c, p } = tg; setBusy("正在找镜头切换点…");
    try {
      const cuts = await detectScenes(await resolveMediaUrl(store.backend, c.url), c.inPoint, c.outPoint);
      if (!cuts.length) { store.toast("这段里没找到明显的镜头切换"); return; }
      const k = rateOf(c);
      // 切点换算成时间线上的秒数：点 ✓ 采纳时直接按这些时间点切
      const points = [...cuts].sort((x, y) => x - y).map((cut) => r3s(p.start + (cut - c.inPoint) / k));
      addSugs([{ kind: "scenes", label: `拆镜头 · ${points.length} 个切点`, from: p.start, to: p.end, payload: { points } }]);
    } catch (e) { store.toast("拆镜头失败：" + (e instanceof Error ? e.message : "读不到视频")); }
    finally { setBusy(null); }
  };
  const aiSilence = async () => {
    const tg = aiTarget(true); if (!tg) return;
    const { c, p } = tg; setBusy("正在找静音段…");
    try {
      const gaps = await detectSilence(await resolveMediaUrl(store.backend, c.url), c.inPoint, c.outPoint);
      if (gaps == null) { store.toast("这段没有声音轨，没法去静音"); return; }
      if (!gaps.length) { store.toast("没找到超过 0.5 秒的静音"); return; }
      const k = rateOf(c);
      // 静音段换算成时间线上的区间：采纳时删掉这些区间，吸附轨上后面的片段自动往前补
      const ranges = gaps.map(([a, b]): [number, number] => [r3s(p.start + (a - c.inPoint) / k), r3s(p.start + (b - c.inPoint) / k)]).filter(([a, b]) => b - a >= 0.2);
      if (!ranges.length) { store.toast("没找到超过 0.5 秒的静音"); return; }
      if (ranges.reduce((sum, [a, b]) => sum + (b - a), 0) >= p.end - p.start - MIN_LEN) { store.toast("整段都是静音，没有动它"); return; }
      addSugs([{ kind: "silence", label: `去静音 · ${ranges.length} 处`, from: ranges[0][0], to: ranges[ranges.length - 1][1], payload: { ranges } }]);
    } catch (e) { store.toast("去静音失败：" + (e instanceof Error ? e.message : "读不到声音")); }
    finally { setBusy(null); }
  };
  const aiSubs = async () => {
    if (!total) return;
    setBusy("正在混合时间线的声音…");
    try {
      const audio = await mixToWav(visible, total, (u) => resolveMediaUrl(store.backend, u));
      if (!audio) { store.toast("时间线里没有声音，生成不了字幕"); return; }
      const langEntry = SUBTITLE_LANGS.find((l) => l.id === subStyle.lang) || SUBTITLE_LANGS[0];
      setBusy("正在转写成字幕…");
      const r = await transcribeSegments(audio, langEntry.asrCode || "zh");
      if (!r.ok || !r.segments.length) { store.toast(r.error || "没有转写出字幕", 6000); return; }
      // 模型给的时间偶尔太短（一两个字 0.3 秒）：每条至少按字数留够阅读时间，往后顺延但不压到下一条
      const segs = r.segments.map((g) => ({ ...g })).sort((a, b) => a.start - b.start);
      segs.forEach((g, i) => {
        const need = Math.max(0.7, g.text.length * 0.16); const next = segs[i + 1];
        if (g.end - g.start < need) g.end = Math.min(g.start + need, next ? Math.max(g.end, next.start) : total);
        if (next && next.start < g.end) next.start = g.end;
        g.start = Math.round(Math.min(g.start, total) * 100) / 100; g.end = Math.round(Math.min(Math.max(g.end, g.start + 0.3), total) * 100) / 100;
      });
      const subs: Array<{ start: number; end: number; text: string; text2?: string }> = segs.filter((g) => g.end > g.start).map((g) => ({ start: g.start, end: g.end, text: g.text }));
      if (!subs.length) { store.toast("没有转写出字幕", 6000); return; }
      if (subStyle.bilingual) {
        setBusy("正在翻译双语字幕…");
        try {
          const translated = await translateSubtitlesBatch(subs.map((x) => x.text), subStyle.bilingualLang || "en", store.state.models);
          subs.forEach((s, i) => { if (translated[i]) s.text2 = translated[i]; });
        } catch (err) {
          store.toast("双语翻译未完成，已保留原字幕：" + (err instanceof Error ? err.message : "未知错误"), 5000);
        }
      }
      addSugs([{ kind: "subs", label: `自动字幕 · ${subs.length} 条`, from: 0, to: total, payload: { subs } }]);
    } catch (e) { store.toast("自动字幕失败：" + (e instanceof Error ? e.message : "未知错误")); }
    finally { setBusy(null); }
  };
  const translateExistingSubs = async () => {
    const list = tracks.subtitle;
    if (!list.length) { store.toast("字幕轨还没有内容"); return; }
    if (locked.subtitle) { store.toast("请先解锁字幕轨"); return; }
    setBusy("正在生成双语译文…");
    try {
      const translated = await translateSubtitlesBatch(list.map((p) => String(p.clip.text || "")), subStyle.bilingualLang || "en", store.state.models);
      const map = new Map<string, string>();
      list.forEach((p, i) => { if (translated[i]) map.set(p.clip.id, translated[i]); });
      commit(clips.map((c) => (map.has(c.id) ? { ...c, text2: map.get(c.id) } : c)), { relink: false });
      setMeta({ tlSub: { ...subStyle, bilingual: true } });
      store.toast(`已完成 ${map.size} 条双语字幕翻译`);
    } catch (e) {
      store.toast("双语翻译失败：" + (e instanceof Error ? e.message : "未知错误"), 6000);
    } finally { setBusy(null); }
  };
  const openSmart = (mode: "rough" | "speech") => {
    if (meta.tlPending?.some((p) => store.state.runtime[p.nodeId])) { store.toast("请等待重拍完成"); return; }
    if (pend.length) { store.toast("请先处理建议轨上的待确认建议，避免时间码错位"); return; }
    if (clips.some((c) => hidden[trackOf(c)] || isLocked(c))) { store.toast("同步剪切需要所有含素材的轨道可见且未锁定"); return; }
    pause(); setSmart(mode);
  };
  const stopReview = () => {
    player.current?.pause(); setPlaying(false);
    player.current?.setRange(loop && io ? { start: io.a, end: io.b } : null, loop);
  };
  const previewHint = ({ a, b }: Span) => {
    const p = player.current; if (!p) return;
    p.pause();
    const start = Math.max(0, a - 0.55);
    p.setRange({ start, end: Math.min(total, b + 0.55) }, false);
    setPlaying(true);
    void p.play(start).catch(() => { stopReview(); store.toast("试听失败，请检查素材"); });
  };
  const applySmart = (next: Clip[], cuts: Span[]) => {
    if (clips.some((c) => hidden[trackOf(c)] || isLocked(c)) || pend.length || meta.tlPending?.some((p) => store.state.runtime[p.nodeId])) {
      store.toast("轨道被锁定、隐藏或仍有待处理任务，请处理后再应用"); return;
    }
    stopReview();
    const times = [...new Set(marks.map((m) => mappedTime(m.t, cuts)))];
    store.updateNode(node.id, (n) => ({ ...n, clips: next, data: { ...((n.data as TlData) || {}), tlMarks: times.map((t) => ({ t })) } }), { history: true });
    if (io) {
      const a = mappedTime(io.a, cuts), b = mappedTime(io.b, cuts);
      if (b - a >= MIN_LEN) setIo({ a, b });
      else { setIo(null); setLoop(false); }
    }
    setSel(new Set()); setSmart(null); seekNow(mappedTime(t, cuts)); focus();
    store.toast("剪辑已应用 · 撤销", 4000, () => store.undo());
  };
  const aiMenu = (e: React.MouseEvent) => openPop(e.currentTarget as HTMLElement, (close) => <div className="tle-menu" data-tl-ai>
    <div className="mh">智能剪辑 · 快捷工具（先给建议）</div>
    <button className="mi" data-ai="rough" disabled={!!busy || !total} onClick={() => { close(); openSmart("rough"); }}><span className="ic"><Icon name="scissors" size="s" /></span><span className="tle-mi-t">智能粗剪<span className="d">批量拆镜头、缩短停顿，逐条确认</span></span></button>
    <button className="mi" data-ai="speech" disabled={!!busy || !total} onClick={() => { close(); openSmart("speech"); }}><span className="ic"><Icon name="mic" size="s" /></span><span className="tle-mi-t">口播自动处理<span className="d">字幕、语气词、重复句和配乐压低</span></span></button>
    <button className="mi" data-ai="retake" disabled={!!busy || selOne?.mediaKind !== "video" || !canRetake(selOne)} onClick={() => { close(); if (selOne) openRetake(selOne); }}><span className="ic"><Icon name="camera" size="s" /></span><span className="tle-mi-t">多片段重拍<span className="d">选中一条视频，最多框选 5 段，分别描述改法</span></span></button>
    <button className="mi" data-ai="scenes" disabled={!!busy} onClick={() => { close(); void aiScenes(); }}><span className="ic"><Icon name="scissors" size="s" /></span><span className="tle-mi-t">拆镜头<span className="d">选中一段视频，按画面切换点先给一条建议</span></span></button>
    <button className="mi" data-ai="silence" disabled={!!busy} onClick={() => { close(); void aiSilence(); }}><span className="ic"><Icon name="mute" size="s" /></span><span className="tle-mi-t">去静音<span className="d">选中一段，剪掉停顿和空白，后面自动补上</span></span></button>
    <button className="mi" data-ai="subs" disabled={!!busy || !total} onClick={() => { close(); void aiSubs(); }}><span className="ic"><Icon name="text" size="s" /></span><span className="tle-mi-t">自动字幕<span className="d">整条时间线的人声转成带时间的字幕</span></span></button>
    <div className="tle-menu-foot">粗剪和口播先预览建议，重拍需手动提交生成。</div>
  </div>, "down");
  /** 底部工具栏「更多编辑操作」收纳：保留全部既有能力，不因分辨率隐藏 */
  const openMoreTools = (e: React.MouseEvent) => openPop(e.currentTarget as HTMLElement, (close) => <div className="tle-menu tle-moretools" data-tl-more>
    <div className="mh">编辑工具</div>
    {TOOLS.map((x) => <button key={x.id} className="mi" data-tl={"tool-" + x.id} onClick={() => { close(); setTool(x.id); }}><span className="ic"><Icon name={x.icon} size="s" /></span><span className="tle-mi-t">{x.label}<span className="d">{x.tip}</span></span>{tool === x.id ? <span className="k">当前</span> : null}</button>)}
    <div className="mh">片段与播放</div>
    <button className="mi" data-tl="copy" disabled={!hasEditableSelection} onClick={() => { close(); copySel(); }}><span className="ic"><Icon name="copy" size="s" /></span>复制片段<span className="k">{IS_MAC ? "⌘C" : "Ctrl+C"}</span></button>
    <button className="mi" data-tl="dup" disabled={!hasEditableSelection} onClick={() => { close(); dup(); }}><span className="ic"><Icon name="plus" size="s" /></span>原地复制<span className="k">D</span></button>
    <button className="mi danger" data-tl="delete" disabled={!hasEditableSelection} onClick={() => { close(); remove(); }}><span className="ic"><Icon name="trash" size="s" /></span>删除片段<span className="k">Delete</span></button>
    <button className="mi" data-tl="loop" aria-pressed={loop} disabled={!total} onClick={() => { close(); if (!io) setIo({ a: 0, b: total }); setLoop(!loop); }}><span className="ic"><Icon name="history" size="s" /></span>{loop ? "关闭循环播放" : io ? "循环播放选定区间" : "循环播放全片"}</button>
    <div className="mh">跳转与标记</div>
    <button className="mi" data-tl="home" disabled={!total} onClick={() => { close(); seekNow(0); }}><span className="ic"><Icon name="skipb" size="s" /></span>跳到开头</button>
    <button className="mi" data-tl="cut-left" disabled={!total} onClick={() => { close(); jumpCut(-1); }}><span className="ic"><Icon name="left" size="s" /></span>上一个剪辑点<span className="k">↑</span></button>
    <button className="mi" data-tl="cut-right" disabled={!total} onClick={() => { close(); jumpCut(1); }}><span className="ic"><Icon name="right" size="s" /></span>下一个剪辑点<span className="k">↓</span></button>
    <button className="mi" data-tl="end" disabled={!total} onClick={() => { close(); seekNow(total); }}><span className="ic"><Icon name="skipf" size="s" /></span>跳到结尾</button>
    <button className="mi" data-tl="mark" disabled={!total} onClick={() => { close(); addMark(); }}><span className="ic"><Icon name="tag" size="s" /></span>在播放头加标记<span className="k">⇧M</span></button>
    {marks.length ? <button className="mi" data-tl="mark-clear" onClick={() => { close(); setMeta({ tlMarks: [] }); }}><span className="ic"><Icon name="x" size="s" /></span>清除全部 {marks.length} 个标记</button> : null}
  </div>, "up");
  const musicHistory: MusicHistoryItem[] = useMemo(() => (Array.isArray(meta.tlMusicHistory) ? meta.tlMusicHistory : []), [meta.tlMusicHistory]);
  const addMusicClipToTrack = (item: MusicHistoryItem, scope: "entire" | "selected" = musicScope) => {
    if (locked.audio || hidden.audio) { store.toast("请先显示并解锁音频轨"); return; }
    keepTrack("audio");
    const targetSpan = scope === "selected" && selPlaced ? { start: selPlaced.start, dur: Math.max(1, selPlaced.end - selPlaced.start) } : { start: 0, dur: Math.max(5, total || item.dur || 30) };
    const dur = Math.max(1, Math.min(item.dur || targetSpan.dur, targetSpan.dur));
    const raw: Clip = {
      id: uid("bgm"), sourceNodeId: "", url: item.url, mediaKind: "audio",
      inPoint: 0, outPoint: r3s(dur), srcDur: item.dur || undefined,
      order: 9999, start: r3s(targetSpan.start), title: item.title || "智能配乐",
      volume: 0.75, duck: 0.25, independent: scope === "entire",
    };
    const c = scope === "entire" ? raw : withLinkOwner(raw, clips, place(clips, "video"));
    commit([...clips, c]);
    setSel(new Set([c.id]));
    store.toast(`已加入音频轨：${raw.title}（已开启人声自动压低）`);
  };
  const generateSmartMusic = async () => {
    if (busy) return;
    if (!total) { store.toast("请先在时间线添加视频或图片素材"); return; }
    const targetDur = musicScope === "selected" && selPlaced ? Math.max(10, Math.round(selPlaced.end - selPlaced.start)) : Math.max(10, Math.min(180, Math.round(total)));
    setBusy("正在分析视频内容与节奏…");
    try {
      const titles = tracks.video.map((p, i) => `镜头${i + 1}(${(p.end - p.start).toFixed(1)}s): ${p.clip.title || "画面"}`).slice(0, 12).join("；");
      const subText = tracks.subtitle.map((p) => p.clip.text || "").filter(Boolean).slice(0, 10).join(" / ");
      let musicPrompt = [musicStyle, musicMood.trim()].filter(Boolean).join("，") || "电影感纯音乐配乐，情绪递进，节奏清晰";
      try {
        const llmCfg = quickLlmConfig(store.state.models || [], "你是影视配乐总监，只输出简洁的纯音乐配乐提示词本身。");
        const drafted = (await callTableLlm(
          llmCfg,
          `请根据以下视频时间线内容，写一段 30-60 字的纯音乐配乐生成提示词（可直接用于 AI 音乐模型，包含风格、乐器、节奏与情绪，不要歌词）：\n风格偏好：${musicStyle}\n补充要求：${musicMood || "无"}\n视频时长：${targetDur}秒\n画面结构：${titles}\n字幕摘录：${subText || "无"}`,
          { maxTokens: 512, timeoutMs: 30000 },
        )).trim();
        if (drafted) musicPrompt = drafted;
      } catch { /* LLM 不可用时直接用风格描述 */ }

      setBusy("正在生成智能配乐…");
      const audioModels = (store.state.models || []).filter((m) => m.kind === "audio");
      const pickedSpec = audioModels.find((m) => /suno|flowmusic|ai-music|seed-audio/i.test(m.id)) || audioModels[0];
      const parsedAudio = splitConfigId(pickedSpec?.id || "suno");
      const audioModelName = parsedAudio.model || "suno";
      const audioProvider = parsedAudio.provider || "comfly";
      const isFlowMusic = /flowmusic/i.test(audioModelName);
      const title = `${node.text || "视频"} · ${musicStyle}配乐`;
      const res = await fetch("/api/canvas-audio", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider_id: audioProvider,
          model: audioModelName,
          prompt: musicPrompt,
          style: musicStyle,
          title,
          custom: true,
          instrumental: true,
          ...(isFlowMusic ? { length: targetDur } : { duration: targetDur }),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.detail || data?.error || `配乐生成失败（${res.status}）`);
      const urls: string[] = [
        ...(Array.isArray(data?.audios) ? data.audios : []),
        ...(Array.isArray(data?.urls) ? data.urls : []),
        ...(data?.canvas_meta?.media_url ? [data.canvas_meta.media_url] : []),
        ...(data?.url ? [data.url] : []),
        ...(Array.isArray(data?.items) ? data.items.map((x: { url?: string }) => x?.url).filter(Boolean) : []),
      ].map((u) => String(u || "").trim()).filter(Boolean);
      const audioUrl = urls[0] || "";
      if (!audioUrl) throw new Error("配乐接口未返回可用音频地址");
      const item: MusicHistoryItem = { id: uid("mus"), title, style: musicStyle, prompt: musicPrompt, url: audioUrl, dur: Number(data?.duration) || targetDur, at: Date.now() };
      setMeta({ tlMusicHistory: [item, ...musicHistory].slice(0, 30) });
      addMusicClipToTrack(item, musicScope);
      setMusicSubTab("history");
    } catch (err) {
      store.toast("智能配乐失败：" + (err instanceof Error ? err.message : "未知错误"), 6000);
    } finally { setBusy(null); }
  };

  type SepMode = "extract" | "stems" | "vocals" | "accompaniment";
  const canSeparateVideo = !!(selOne && selOne.mediaKind === "video" && selOne.url && !isLocked(selOne) && (trackOf(selOne) === "video" || trackOf(selOne) === "overlay"));
  const separateAudio = async (mode: SepMode = "extract") => {
    if (!selOne || !canSeparateVideo) { store.toast("请选择尚未锁定的视频片段"); return; }
    if (locked.audio) { store.toast("请先解锁音频轨"); return; }
    if (mode === "extract" && selOne.audioSeparated) { store.toast("该视频已分离原声，可在「高级选项」中拆分人声与伴奏"); return; }
    const p = tracks[trackOf(selOne)].find((x) => x.clip.id === selOne.id);
    if (!p) return;
    const modeLabel = { extract: "提取原声轨", stems: "分离人声与伴奏", vocals: "提取人声", accompaniment: "提取伴奏" }[mode];
    setBusy(`正在${modeLabel}…`);
    try {
      const res = await fetch("/api/timeline/separate-audio", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: selOne.url, mode, title: selOne.title || "视频" }),
      });
      const data = await res.json().catch(() => ({}));
      let outTracks: Array<{ role: string; label: string; url: string; duration?: number }> = [];
      if (res.ok && Array.isArray(data?.tracks) && data.tracks.length) {
        outTracks = data.tracks;
      } else if (res.status === 503 && mode === "extract") {
        // 本机缺 ffmpeg 时，提取原声仍可直接引用源音频流在浏览器无损分离
        outTracks = [{ role: "original", label: "原声", url: selOne.url, duration: selOne.srcDur }];
      } else {
        throw new Error(data?.detail?.message || data?.detail || data?.error || `声音分离失败（${res.status}）`);
      }
      keepTrack("audio");
      const newAudioClips: Clip[] = outTracks.map((tr) => {
        const raw: Clip = {
          id: uid("aud"), sourceNodeId: selOne.sourceNodeId, url: tr.url, mediaKind: "audio",
          inPoint: selOne.inPoint, outPoint: selOne.outPoint, srcDur: tr.duration || selOne.srcDur,
          speed: selOne.speed, volume: volOf(selOne) > 0 ? volOf(selOne) : 1,
          fadeIn: selOne.fadeIn, fadeOut: selOne.fadeOut,
          order: 9999, start: r3s(p.start),
          title: `${selOne.title || "视频"} · ${tr.label}`,
          linkOwnerId: trackOf(selOne) === "video" ? selOne.id : selOne.linkOwnerId,
        };
        return raw;
      });
      const next = [
        ...clips.map((c) => (c.id === selOne.id ? { ...c, volume: 0, audioSeparated: true } : c)),
        ...newAudioClips,
      ];
      commit(next, { relink: false });
      setSel(new Set(newAudioClips.map((c) => c.id)));
      store.toast(`已完成${modeLabel}：已新增 ${newAudioClips.length} 条独立音频并静音原视频 · 撤销`, 4500, () => store.undo());
    } catch (err) {
      store.toast(err instanceof Error ? err.message : "声音分离失败", 6000);
    } finally { setBusy(null); }
  };
  const openSoundSepMenu = (e: React.MouseEvent) => openPop(e.currentTarget as HTMLElement, (close) => <div className="tle-menu tle-sep-menu" data-tl-soundsep>
    <div className="mh">声音分离高级选项</div>
    <button className="mi" data-sep-mode="extract" disabled={!canSeparateVideo || !!busy} onClick={() => { close(); void separateAudio("extract"); }}>
      <span className="ic"><Icon name="audio" size="s" /></span>
      <span className="tle-mi-t">提取原声轨<span className="d">将视频自带音轨无损拆到独立音频轨并静音原画面</span></span>
    </button>
    <button className="mi" data-sep-mode="stems" disabled={!canSeparateVideo || !!busy} onClick={() => { close(); void separateAudio("stems"); }}>
      <span className="ic"><Icon name="split" size="s" /></span>
      <span className="tle-mi-t">分离人声与伴奏<span className="d">同时生成「人声轨」和「伴奏轨」两条独立音频</span></span>
    </button>
    <button className="mi" data-sep-mode="vocals" disabled={!canSeparateVideo || !!busy} onClick={() => { close(); void separateAudio("vocals"); }}>
      <span className="ic"><Icon name="mic" size="s" /></span>
      <span className="tle-mi-t">仅提取人声<span className="d">保留对白/旁白频段并降噪，剥离背景音</span></span>
    </button>
    <button className="mi" data-sep-mode="accompaniment" disabled={!canSeparateVideo || !!busy} onClick={() => { close(); void separateAudio("accompaniment"); }}>
      <span className="ic"><Icon name="volume" size="s" /></span>
      <span className="tle-mi-t">仅提取伴奏<span className="d">消除中置人声，保留背景音乐与环境音</span></span>
    </button>
  </div>, "up");

  const executeAgentActions = (actions: TimelineAgentAction[], mode: "auto" | "suggest", summary: string) => {
    const plan = buildClipsForAgentActions(clips, actions);
    const label = plan.labels.join(" · ") || summary || "智能剪辑";
    if (mode === "suggest") {
      addSugs([{
        kind: "agent", label, from: 0, to: Math.max(0.5, totalOf(plan.clips)),
        payload: { clips: plan.clips, prev: clips, ...(plan.ratio ? { ratio: plan.ratio } : {}) },
      }]);
      if (plan.subPreset || typeof plan.bilingual === "boolean") {
        setMeta({ tlSub: { ...subStyle, ...(plan.subPreset ? { preset: plan.subPreset } : {}), ...(typeof plan.bilingual === "boolean" ? { bilingual: plan.bilingual } : {}) } });
      }
      if (plan.fps) setMeta({ tlFps: normalizeFps(plan.fps) });
      return;
    }
    if (plan.clips.some((c) => c.type === "color")) keepTrack("color");
    if (plan.clips.some((c) => c.type === "text")) keepTrack("text");
    store.snapshot();
    store.updateNode(node.id, (n) => {
      const data = { ...((n.data as TlData | undefined) || {}) };
      if (plan.fps) data.tlFps = normalizeFps(plan.fps);
      if (plan.subPreset || typeof plan.bilingual === "boolean") {
        data.tlSub = { ...subStyle, ...(plan.subPreset ? { preset: plan.subPreset } : {}), ...(typeof plan.bilingual === "boolean" ? { bilingual: plan.bilingual } : {}) };
      }
      return { ...n, ...(plan.ratio ? { ratio: plan.ratio } : {}), clips: plan.clips, data };
    });
    store.toast(`已应用：${label} · 撤销`, 4500, () => store.undo());
  };
  /* ── 建议：采纳 / 忽略（卡片 120ms 收起，下面的片段按 160ms FLIP 补位） ── */
  const flipFrom = useRef<{ map: Map<string, number>; doc: unknown } | null>(null);
  const captureFlip = () => {
    const el = lanes.current; if (!el) return;
    const m = new Map<string, number>();
    el.querySelectorAll<HTMLElement>(".tle-clip,.tle-va").forEach((e) => { const k = e.dataset.clip || e.dataset.va; if (k) m.set(k, e.getBoundingClientRect().left); });
    flipFrom.current = { map: m, doc: store.state.doc };
  };
  useLayoutEffect(() => {
    const shot = flipFrom.current; if (!shot) return;
    // 压快照也会让界面重渲染一次（文档还没变）：等真正改动的那一帧再量，否则位移永远是 0
    if (shot.doc === store.state.doc) return;
    flipFrom.current = null;
    const before = shot.map;
    const el = lanes.current; if (!el) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    el.querySelectorAll<HTMLElement>(".tle-clip,.tle-va").forEach((e) => {
      const k = e.dataset.clip || e.dataset.va; if (!k) return;
      const now = e.getBoundingClientRect().left; const old = before.get(k);
      if (old == null) { e.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: "cubic-bezier(.2,0,0,1)" }); return; }
      if (Math.abs(old - now) > 0.5) e.animate([{ transform: `translateX(${old - now}px)` }, { transform: "translateX(0)" }], { duration: 160, easing: "cubic-bezier(.2,0,0,1)" });
    });
  });
  /** 一条建议正在落地时挡住重复点击：卡片动画有 120ms，双击会踩两次落地 */
  const sugBusy = useRef(false);
  /** 建议轨行数变化（1 行 ↔ 3 行）时，下方轨道整体平移 160ms 补位，别硬跳 */
  const trackTops = useRef<Map<string, number> | null>(null);
  useLayoutEffect(() => {
    const el = lanes.current; if (!el) return;
    const now = new Map<string, number>();
    el.querySelectorAll<HTMLElement>(".tle-track[data-track]").forEach((t) => {
      // 用 offsetTop（布局坐标）而不是 rect.top：rect 会被入场动画和正在飞的 FLIP 自身带偏，
      // 播放时每帧重渲染就会量到动画中间值，再起新动画越飞越远
      const k = t.dataset.track; if (k && k !== "sug") now.set(k, t.offsetTop);
    });
    const prev = trackTops.current; trackTops.current = now;
    if (!prev || !now.size) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    now.forEach((top, k) => {
      const before = prev.get(k); if (before == null) return;
      const dy = before - top;
      if (Math.abs(dy) < 0.5) return;
      const t = el.querySelector<HTMLElement>('.tle-track[data-track="' + k + '"]'); if (!t) return;
      // 上一条 FLIP 没跑完就换新的会叠加，先取消这条轨自己的（只作用该轨）
      t.getAnimations().forEach((a) => a.cancel());
      t.animate([{ transform: `translateY(${dy}px)` }, { transform: "translateY(0)" }], { duration: 160, easing: "cubic-bezier(.2,0,0,1)" });
    });
  });
  const resolveSug = async (s: Sug, accept: boolean) => {
    if (sugBusy.current) return;
    sugBusy.current = true;
    try {
      const card = lanes.current?.querySelector<HTMLElement>(`[data-sug="${s.id}"]`);
      if (card && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
        try { await card.animate([{ opacity: 1, transform: "translateY(0) scale(1)" }, { opacity: 0, transform: "translateY(-6px) scale(.96)" }], { duration: 120, easing: "cubic-bezier(.2,0,0,1)" }).finished; } catch { /* 动画被打断也照常落地 */ }
      }
      if (!sugOf().some((x) => x.id === s.id && x.state === "pending")) return;
      captureFlip();
      // 快照是整个文档：建议状态和片段改动都在里面，⌘Z / ⇧⌘Z 一起回退
      store.snapshot();
      store.updateNode(node.id, (n) => {
        const list = (((n.data as TlData | undefined)?.tlSugs || []) as Sug[]).map((x) => (x.id === s.id ? { ...x, state: (accept ? "applied" : "dismissed") as Sug["state"] } : x));
        const cur = (n.clips || []) as Clip[];
        // 画布助手的建议：片段整份换成 payload.clips；画幅 / 清晰度也一起落地（同一份快照，⌘Z 一起回退）
        const take = accept && s.kind === "agent" ? s.payload : null;
        const data = { ...((n.data as object) || {}), tlSugs: list, ...(take?.res ? { tlRes: take.res } : {}) };
        return { ...n, ...(take?.ratio ? { ratio: take.ratio } : {}), clips: accept ? applySug(cur, s) : cur, data };
      }, { history: false });
      store.toast(accept ? `已应用：${s.label} · 撤销` : "已忽略 · 撤销", 4200, () => store.undo());
    } finally { sugBusy.current = false; }
  };
  /**
   * 全部采纳 / 全部忽略：整批只压一次撤销快照（⌘Z 一次回到批量操作前），
   * 采纳时逐条走和单条 ✕/✓ 完全相同的 applySug 路径。
   */
  const resolveAll = async (accept: boolean) => {
    if (sugBusy.current) return;
    const list = sugOf().filter((s) => s.state === "pending");
    if (!list.length) return;
    sugBusy.current = true;
    try {
      const cards = [...(lanes.current?.querySelectorAll<HTMLElement>("[data-sug]") || [])];
      if (cards.length && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
        await Promise.all(cards.map((c) => c.animate([{ opacity: 1 }, { opacity: 0, transform: "translateY(-6px) scale(.96)" }], { duration: 120, easing: "cubic-bezier(.2,0,0,1)" }).finished.catch(() => undefined)));
      }
      const live = sugOf().filter((s) => s.state === "pending");
      if (!live.length) return;
      captureFlip();
      const ids = new Set(live.map((s) => s.id));
      store.snapshot();
      store.updateNode(node.id, (n) => {
        const cur = (n.clips || []) as Clip[];
        let next = cur; let ratio = n.ratio; let res: string | undefined;
        if (accept) for (const s of live) {
          next = applySug(next, s);
          if (s.kind === "agent") { if (s.payload.ratio) ratio = s.payload.ratio; if (s.payload.res) res = s.payload.res; }
        }
        const sugs = (((n.data as TlData | undefined)?.tlSugs || []) as Sug[]).map((x) => (ids.has(x.id) ? { ...x, state: (accept ? "applied" : "dismissed") as Sug["state"] } : x));
        return { ...n, ...(ratio ? { ratio } : {}), clips: next, data: { ...((n.data as object) || {}), tlSugs: sugs, ...(res ? { tlRes: res } : {}) } };
      }, { history: false });
      // 老数据里可能留着多条助手建议（上一版一条一张卡）：按创建顺序依次应用，说清楚是「按顺序」
      const agents = live.filter((s) => s.kind === "agent").length;
      const okText = !agents ? `已应用 ${live.length} 条建议 · 撤销`
        : (agents === live.length ? `已按顺序应用 ${agents} 条助手建议 · 撤销`
          : `已应用 ${live.length} 条建议（含 ${agents} 条助手建议）· 撤销`);
      store.toast(accept ? okText : `已忽略 ${live.length} 条建议 · 撤销`, 4200, () => store.undo());
    } finally { sugBusy.current = false; }
  };
  /** 「+N 更多」：贴聚合卡弹出磨砂浮层，逐条处理放不下的建议 */
  const toggleMore = (el: HTMLElement) => {
    if (more) { setMore(null); return; }
    const r = el.getBoundingClientRect();
    const w = 320; const h = Math.min(380, 64 + sugLayout.overflow.length * 48);
    setMore({ x: Math.max(12, Math.min(r.left, window.innerWidth - w - 12)), y: Math.max(12, Math.min(r.bottom + 8, window.innerHeight - h - 12)) });
  };
  // 点外面 / Esc 收起浮层；放不下的建议处理完也自动收起
  useEffect(() => {
    if (!more) return;
    const onDown = (e: PointerEvent) => { if (!(e.target as HTMLElement | null)?.closest?.(".tle-sug-more-pop,[data-sug-more]")) setMore(null); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMore(null); };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => { window.removeEventListener("pointerdown", onDown, true); window.removeEventListener("keydown", onKey, true); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!more]);
  /** 键盘 ←/→：在多条建议卡之间移动焦点（到头就停住，不绕回去） */
  const focusSug = (fromId: string, dir: 1 | -1) => {
    const el = lanes.current; if (!el) return;
    const list = [...el.querySelectorAll<HTMLElement>("[data-sug]")];
    if (!list.length) return;
    const i = Math.max(0, list.findIndex((e) => e.dataset.sug === fromId));
    list[Math.max(0, Math.min(list.length - 1, i + dir))]?.focus({ preventScroll: true });
  };

  // 指针捕获会把 dblclick 重定向到画布容器，导致真实鼠标双击节点打不开轻量时间线；这里按节点屏幕矩形兜底
  useEffect(() => {
    if (full || quick) return;
    const onDbl = (ev: MouseEvent) => {
      const el = root.current; if (!el) return;
      const t = ev.target as HTMLElement | null;
      if (t && el.contains(t)) return;
      if (t && t.closest && t.closest("button,input,select,textarea,.tle-clip,.tle-ruler,.tle-side,.tle-va")) return;
      const r = el.getBoundingClientRect();
      if (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom) return;
      ev.preventDefault(); ev.stopPropagation();
      if (onQuick) onQuick(); else onFull?.(true);
    };
    document.addEventListener("dblclick", onDbl, true);
    return () => document.removeEventListener("dblclick", onDbl, true);
  }, [full, quick, onQuick, onFull]);
  /* ── 标记点 / 轨道锁定 ── */
  const addMark = () => { const at = Math.round(t * 1000) / 1000; if (marks.some((m) => Math.abs(m.t - at) < frameSec)) return; setMeta({ tlMarks: [...marks, { t: at }] }); };
  const delMark = (at: number) => setMeta({ tlMarks: marks.filter((m) => Math.abs(m.t - at) >= 1e-3) });
  const jumpMark = (dir: 1 | -1) => { const hit = dir > 0 ? marks.find((m) => m.t > t + 1e-3) : [...marks].reverse().find((m) => m.t < t - 1e-3); if (hit) seekNow(hit.t); };
  const toggleLock = (tr: Track) => setMeta({ tlLock: { ...locked, [tr]: !locked[tr] } });

  /* ── P0：主轨磁吸 / 自动吸附 / 主轨联动 三个独立开关 ── */
  /** 主轨磁吸只作用于画面主轨：关闭时把主轨片段位置落到 start 允许留空隙；打开时清掉主轨 start 恢复首尾相接。
   *  音频轨始终独立定位（不因主轨磁吸切换丢失位置），锁定主轨时禁止改写。 */
  const toggleMagnet = () => {
    if (locked.video) { store.toast("画面主轨已锁定，请先解锁再切换主轨磁吸"); return; }
    const next = !magnetOn;
    let result: Clip[];
    if (next) {
      // 恢复磁吸：主轨按 order 重新首尾相接；每个附属片段按所属主轨片段的真实前后位置差补位（锁定/关闭联动/独立/跨镜头素材不动）
      const cleared = clips.map((c) => { if (trackOf(c) !== "video") return c; const { start: _drop, ...rest } = c; return rest as Clip; });
      result = normalize(relinkAfterEdit(clips, normalize(cleared), { linkOn, linkOpts: activeLinkOpts, locked }));
    } else {
      // 关闭磁吸：把当前主轨位置固化为 start，之后可自由留空隙
      const placed = place(clips, "video");
      result = normalize(clips.map((c) => {
        if (trackOf(c) !== "video") return c;
        const p = placed.find((q) => q.clip.id === c.id);
        return { ...c, start: r3s(p?.start ?? 0) };
      }));
    }
    store.snapshot();
    store.updateNode(node.id, (n) => ({ ...n, clips: result, data: { ...((n.data as object) || {}), tlMagnet: next } }));
    store.toast(next ? "主轨磁吸已打开：画面主轨首尾相接，联动的字幕与素材已同步补位" : "主轨磁吸已关闭：画面主轨可留空隙（音频位置不变）", 3000);
  };
  const toggleLink = () => setMetaLive({ tlLink: !linkOn });
  const setLinkOpt = (key: keyof TlLinkOpts, value: boolean) => setMetaLive({ tlLinkOpts: { ...linkOpts, [key]: value } });
  /** 当前主轨联动选项（调色没有独立轨道，暂不参与联动） */
  const activeLinkOpts = { overlay: linkOpts.overlay, audio: linkOpts.audio, text: linkOpts.text, subtitle: linkOpts.subtitle, color: linkOpts.color };

  /* ── 复制粘贴 / 智能分割 ── */
  const copySel = () => {
    const list = selClips.filter((c) => !isLocked(c));
    if (!list.length) return;
    setTlClipboard(list.map((c) => ({ ...c })));
    store.toast(`已复制 ${list.length} 个片段（⌘/Ctrl+V 粘贴）`, 2200);
  };
  const pasteSel = () => {
    if (!tlClipboard.length) return;
    store.snapshot();
    const made: string[] = [];
    const next = [...clips];
    for (const src of tlClipboard) {
      if (isLocked(src)) continue;
      const tr = trackOf(src);
      if (locked[tr] || hidden[tr]) continue;
      const id = uid("clip");
      if (isFree(tr)) {
        const start = r3s(Math.max(0, t));
        const base = tr === "subtitle" || tr === "text" ? { start, end: r3s(start + (Number(src.end) || 2) - (Number(src.start) || 0)) } : { start };
        const pasted: Clip = { ...src, id, ...base, order: 9999 };
        next.push(withLinkOwner(pasted, next, place(clips, "video")));
      } else if (!magnetOn) {
        next.push({ ...src, id, start: r3s(Math.max(0, t)), order: 9999 });
      } else {
        const same = next.filter((c) => trackOf(c) === tr);
        const maxOrder = same.reduce((m, c) => Math.max(m, c.order), -1);
        next.push({ ...src, id, order: maxOrder + 1, start: undefined, trans: "none", transMs: 0 });
      }
      made.push(id);
    }
    if (!made.length) { store.toast("没有可粘贴的片段"); return; }
    commit(next); setSel(new Set(made));
    store.toast(`已粘贴 ${made.length} 个片段`, 2000);
  };
  /** 智能分割：对选中的视频（没选就全部视频）做场景切换检测，直接在切点处切开；可撤销 */
  const smartSplit = async () => {
    if (!total) return;
    const targets = (selClips.length ? selClips : visRaw).filter((c) => (trackOf(c) === "video" || trackOf(c) === "overlay") && c.mediaKind === "video" && c.url && !isLocked(c) && !hidden[trackOf(c)]);
    if (!targets.length) { store.toast("先选中一段视频，或保证画面轨有可分割的视频"); return; }
    pause(); setBusy("正在智能分割…");
    try {
      const times: number[] = [];
      for (const c of targets) {
        const p = place(clips, trackOf(c)).find((q) => q.clip.id === c.id); if (!p) continue;
        try {
          const cuts = await detectScenes(await resolveMediaUrl(store.backend, c.url), c.inPoint, c.outPoint);
          const k = rateOf(c);
          for (const cut of cuts) times.push(r3s(p.start + (cut - c.inPoint) / k));
        } catch { /* 单个片段检测失败不拦截其他片段 */ }
      }
      const uniq = [...new Set(times.map((x) => toFrame(x)))].filter((x) => x > frameSec && x < total - frameSec).sort((a, b) => a - b);
      if (!uniq.length) { store.toast("没有找到明显的镜头切换点"); return; }
      let next = clips; let madeCount = 0;
      for (const at of uniq) {
        const before = next.length; next = splitPictures(next, at); madeCount += Math.max(0, next.length - before);
      }
      if (!madeCount) { store.toast("没有找到可分割的位置"); return; }
      commit(next, { relink: false }); // 只切开画面片段，主轨起止与总时长不变
      store.toast(`智能分割完成：新增 ${madeCount} 个片段 · 撤销`, 4000, () => store.undo());
    } finally { setBusy(null); }
  };

  /* ── 文字轨 ── */
  const TEXT_DEFAULT = { fontSize: 6, fontWeight: 600, textColor: "#ffffff", strokeColor: "#000000", strokeWidth: 0, bgColor: "#000000", bgAlpha: 0, bgRadius: 8, bgBlur: 0, letterSpacing: 0, lineHeight: 1.3, maxWidth: 80, opacity: 100, align: "center" as const, animIn: "none", animOut: "none", animLoop: "none" };
  const addText = (presetId?: string) => {
    if (locked.text || hidden.text) { store.toast("请先显示并解锁文字轨"); return; }
    keepTrack("text");
    const preset = presetId ? TEXT_PRESETS.find((p) => p.id === presetId) : undefined;
    const at = r3s(Math.min(t, Math.max(0, total - 0.2)));
    const raw: Clip = { id: uid("txt"), sourceNodeId: "", url: "", mediaKind: "video", inPoint: 0, outPoint: 3, order: 9999, type: "text", text: preset ? preset.sample : "双击编辑文字", start: at, end: r3s(at + 3), tf: { x: 0.5, y: 0.5, s: 1, o: 1, r: 0 }, ...TEXT_DEFAULT, ...(preset ? preset.patch : {}) };
    const c = withLinkOwner(raw, clips, place(clips, "video"));
    commit([...clips, c]); setSel(new Set([c.id]));
    if (preset) setTextPreset(preset.id);
  };
  const applyTextPreset = (presetId: string) => {
    const preset = TEXT_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    setTextPreset(preset.id);
    if (selOne?.type === "text" && !isLocked(selOne)) {
      patchSel(preset.patch, true);
    } else {
      addText(preset.id);
    }
  };

  const addColorClip = (name = "调色片段", grade: ColorGrade = {}) => {
    if (locked.color || hidden.color) { store.toast("请先显示并解锁调色轨"); return; }
    keepTrack("color");
    const mainAt = tracks.video.find((p) => t >= p.start && t < p.end) || tracks.video[0];
    const start = mainAt ? mainAt.start : r3s(Math.max(0, t));
    const end = mainAt ? mainAt.end : r3s(start + Math.max(3, total > 0 ? total - start : 3));
    const raw: Clip = {
      id: uid("col"), sourceNodeId: "", url: "", mediaKind: "video",
      inPoint: 0, outPoint: Math.max(0.5, end - start), order: 9999,
      type: "color", title: name, start: r3s(start), end: r3s(Math.max(start + 0.5, end)),
      color: { ...grade, presetName: name },
    };
    const c = withLinkOwner(raw, clips, place(clips, "video"));
    commit([...clips, c]); setSel(new Set([c.id]));
  };
  const saveAnnots = (next: Annot[]) => { setAnnots(next); setMetaLive({ tlAnnote: next.length ? next : undefined }); };
  const addAnnotAt = (x: number, y: number) => {
    const a: Annot = { id: uid("an"), t: r3s(t), x: Math.round(x * 1000) / 1000, y: Math.round(y * 1000) / 1000, text: "" };
    saveAnnots([...annots, a]); setActiveAnnot(a.id); setAnnotMode(false);
  };
  const patchAnnot = (id: string, p: Partial<Annot>) => saveAnnots(annots.map((a) => (a.id === id ? { ...a, ...p } : a)));
  const delAnnot = (id: string) => { saveAnnots(annots.filter((a) => a.id !== id)); if (activeAnnot === id) setActiveAnnot(null); };

  /* ── 轨道 / 时间线 / 侧栏 / 轻剪条 尺寸拖动 ── */
  const startTrackResize = (e: React.PointerEvent, tr: Track | "vaudio", h0: number) => {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    const y0 = e.clientY;
    const move = (ev: PointerEvent) => setResizeTrack({ tr, h: Math.max(26, Math.min(180, Math.round(h0 + ev.clientY - y0))) });
    const up = (ev: PointerEvent) => {
      removeEventListener("pointermove", move); removeEventListener("pointerup", up);
      const h = Math.max(26, Math.min(180, Math.round(h0 + ev.clientY - y0)));
      setResizeTrack(null);
      const current = (store.node(node.id)?.data as TlData | undefined)?.tlTrackH || {};
      store.updateNode(node.id, (n) => ({ ...n, data: { ...((n.data as object) || {}), tlTrackH: { ...current, [tr]: h } } }), { history: false });
    };
    addEventListener("pointermove", move); addEventListener("pointerup", up);
  };
  const startTimelineResize = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    const y0 = e.clientY; const el = root.current; if (!el) return;
    const base = timelineH || Math.round(el.querySelector<HTMLElement>(".tle-bottom")?.getBoundingClientRect().height || 260);
    setResizing("timeline");
    const move = (ev: PointerEvent) => setTimelineH(Math.max(150, Math.min(Math.round(window.innerHeight * 0.62), Math.round(base - (ev.clientY - y0)))));
    const up = (ev: PointerEvent) => {
      removeEventListener("pointermove", move); removeEventListener("pointerup", up); setResizing(null);
      const h = Math.max(150, Math.min(Math.round(window.innerHeight * 0.62), Math.round(base - (ev.clientY - y0))));
      setTimelineH(h); setMetaLive({ tlTimelineH: h });
    };
    addEventListener("pointermove", move); addEventListener("pointerup", up);
  };
  const startQuickResize = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    const y0 = e.clientY; const el = document.querySelector<HTMLElement>(".tle-float"); if (!el) return;
    const base = quickH || Math.round(el.getBoundingClientRect().height);
    setResizing("quick");
    const move = (ev: PointerEvent) => setQuickH(Math.max(150, Math.min(Math.round(window.innerHeight * 0.55), Math.round(base - (ev.clientY - y0)))));
    const up = (ev: PointerEvent) => {
      removeEventListener("pointermove", move); removeEventListener("pointerup", up); setResizing(null);
      const h = Math.max(150, Math.min(Math.round(window.innerHeight * 0.55), Math.round(base - (ev.clientY - y0))));
      setQuickH(h); setMetaLive({ tlQuickH: h });
    };
    addEventListener("pointermove", move); addEventListener("pointerup", up);
  };
  const startSideResize = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    const x0 = e.clientX; const el = sideRef.current; if (!el) return;
    const base = sideW || Math.round(el.getBoundingClientRect().width);
    setResizing("side");
    const move = (ev: PointerEvent) => setSideW(Math.max(220, Math.min(520, Math.round(base + ev.clientX - x0))));
    const up = (ev: PointerEvent) => {
      removeEventListener("pointermove", move); removeEventListener("pointerup", up); setResizing(null);
      const w = Math.max(220, Math.min(520, Math.round(base + ev.clientX - x0)));
      setSideW(w); setMetaLive({ tlSideW: w });
    };
    addEventListener("pointermove", move); addEventListener("pointerup", up);
  };

  /* ── 画面变换 / 关键帧 ── */
  const isVisual = (c: Clip | null | undefined): boolean => !!c && (trackOf(c) === "video" || trackOf(c) === "overlay");
  const placedOf = (c: Clip) => place(clips, trackOf(c)).find((q) => q.clip.id === c.id);
  /** 播放头在片段里的相对时间（不在片段里就夹到首尾） */
  const localT = (c: Clip) => { const p = placedOf(c); return p ? Math.max(0, Math.min(p.end - p.start, t - p.start)) : 0; };
  /** 改变换：有关键帧就记到播放头这一帧，没有就改静态值 */
  const patchTf = (c: Clip, patch: Partial<Tf>, history = false) => {
    if (history) store.snapshot();
    store.updateNode(node.id, (n) => ({ ...n, clips: ((n.clips || []) as Clip[]).map((x) => {
      if (x.id !== c.id) return x;
      if ((x.kf && x.kf.length) || (x.kfAnchors && x.kfAnchors.length)) return upsertKey(x, localT(x), patch);
      return { ...x, tf: { ...(x.tf || {}), ...patch } };
    }) }));
  };
  const addKey = (c: Clip) => { store.snapshot(); store.updateNode(node.id, (n) => ({ ...n, clips: ((n.clips || []) as Clip[]).map((x) => (x.id === c.id ? upsertKey(x, localT(x), {}) : x)) })); };
  const delKey = (c: Clip) => { const lt = localT(c); commit(clips.map((x) => (x.id === c.id ? { ...x, kf: (x.kf || []).filter((k) => Math.abs(k.t - lt) >= 1 / 60) } : x))); };
  const clearKeys = (c: Clip) => { const f = tfAt(c, localT(c)); commit(clips.map((x) => (x.id === c.id ? { ...x, kf: undefined, kfAnchors: undefined, tf: { ...f } } : x))); };
  const resetTf = (c: Clip) => commit(clips.map((x) => (x.id === c.id ? { ...x, tf: undefined, kf: undefined, kfAnchors: undefined } : x)));
  const jumpKey = (c: Clip, dir: 1 | -1) => {
    const p = placedOf(c); if (!p) return; const lt = t - p.start;
    const ks = (c.kf || []).map((k) => k.t).sort((a, b) => a - b);
    const hit = dir > 0 ? ks.find((k) => k > lt + 1e-3) : [...ks].reverse().find((k) => k < lt - 1e-3);
    if (hit != null) seekNow(p.start + hit);
  };
  const toggleLayer = (c: Clip) => {
    if (isLocked(c) || locked[trackOf(c) === "overlay" ? "video" : "overlay"]) { store.toast("轨道已锁定"); return; }
    const p = placedOf(c);
    if (trackOf(c) !== "overlay") keepTrack("overlay");
    commit(clips.map((x) => (x.id !== c.id ? x : trackOf(x) === "overlay" ? { ...x, layer: undefined, start: undefined, tf: undefined, kf: undefined, kfAnchors: undefined, linkOwnerId: undefined, order: 9999 } : { ...x, layer: "overlay", start: p ? p.start : t, trans: "none", transMs: 0 })));
  };
  /** 在预览里直接拖动选中的画面片段（改位置），滚轮缩放 */
  const monDown = (e: React.PointerEvent) => {
    if (annotMode) return;
    const c = selOne; if (!c || c.type === "subtitle" || isLocked(c)) return;
    if (!isVisual(c) && c.type !== "text") return;
    const p = placedOf(c); if (!p || t < p.start || t >= p.end) return;
    const cv = screen.current; if (!cv) return;
    e.stopPropagation(); e.preventDefault(); focus();
    const r = cv.getBoundingClientRect(); const f0 = tfAt(c, localT(c)); const x0 = e.clientX, y0 = e.clientY; let moved = false;
    const move = (ev: PointerEvent) => {
      if (!moved) { moved = true; store.snapshot(); }
      patchTf(c, { x: Math.round((f0.x + (ev.clientX - x0) / r.width) * 1000) / 1000, y: Math.round((f0.y + (ev.clientY - y0) / r.height) * 1000) / 1000 });
    };
    const up = () => { removeEventListener("pointermove", move); removeEventListener("pointerup", up); };
    addEventListener("pointermove", move); addEventListener("pointerup", up);
  };
  /** 标注模式：点预览画面任意位置落一个标注点，再在浮层里写文字 */
  const monAnnotDown = (e: React.PointerEvent) => {
    if (!annotMode) return;
    const cv = screen.current; if (!cv) return;
    e.stopPropagation(); e.preventDefault(); focus();
    const r = cv.getBoundingClientRect();
    addAnnotAt((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
  };
  /** 选中元素在画幅里的包围盒（百分比），用于画面内缩放手柄 / 旋转手柄 */
  const elementBox = (() => {
    if (!selOne || isLocked(selOne) || annotMode) return null;
    const tr = trackOf(selOne);
    if (tr !== "video" && tr !== "overlay" && tr !== "text") return null;
    if (!selPlaced || t < selPlaced.start || t >= selPlaced.end) return null;
    const f = tfAt(selOne, localT(selOne));
    let bw = 1; let bh = 1;
    if (tr === "text") {
      const txt = String(selOne.text || "文字");
      const lines = Math.max(1, txt.split("\n").length);
      const sizeF = (Math.max(1, Math.min(60, Number(selOne.fontSize) || 6)) / 100);
      bw = (Math.max(5, Math.min(100, Number(selOne.maxWidth) || 80)) / 100) * f.s;
      bh = Math.max(0.05, lines * sizeF * Math.max(0.8, Number(selOne.lineHeight) || 1.3) * f.s);
    } else {
      const [ratioW, ratioH] = ratio.split(":").map(Number);
      const ms = mediaSizes[selOne.id] || (() => {
        const src = selOne.sourceNodeId ? store.node(selOne.sourceNodeId) : null; const o = src ? outOf(src) : null;
        return o?.w && o?.h ? { w: Number(o.w), h: Number(o.h) } : { w: ratioW, h: ratioH };
      })();
      const asp = ms.w / Math.max(1, ms.h); const canvasAsp = ratioW / ratioH;
      let fw: number, fh: number;
      const cover = fit === "cover" && tr === "video";
      if (!cover) { if (asp > canvasAsp) { fw = 1; fh = canvasAsp / asp; } else { fh = 1; fw = asp / canvasAsp; } }
      else { if (asp > canvasAsp) { fh = 1; fw = asp / canvasAsp; } else { fw = 1; fh = canvasAsp / asp; } }
      bw = fw * f.s; bh = fh * f.s;
    }
    return { f, bw, bh };
  })();
  const dragHandle = (e: React.PointerEvent, kind: "scale" | "rotate") => {
    if (!selOne || !frameRef.current) return;
    e.stopPropagation(); e.preventDefault();
    const c = selOne; const rect = frameRef.current.getBoundingClientRect();
    const f0 = tfAt(c, localT(c));
    const cx = rect.left + f0.x * rect.width; const cy = rect.top + f0.y * rect.height;
    const x0 = e.clientX, y0 = e.clientY;
    const d0 = Math.max(8, Math.hypot(x0 - cx, y0 - cy));
    const a0 = Math.atan2(y0 - cy, x0 - cx) * 180 / Math.PI;
    let started = false;
    const move = (ev: PointerEvent) => {
      if (!started) { started = true; store.snapshot(); }
      if (kind === "scale") {
        const d = Math.hypot(ev.clientX - cx, ev.clientY - cy);
        patchTf(c, { s: Math.round(Math.max(0.05, Math.min(5, f0.s * d / d0)) * 1000) / 1000 });
      } else {
        const a = Math.atan2(ev.clientY - cy, ev.clientX - cx) * 180 / Math.PI;
        let r = f0.r + (a - a0); if (ev.shiftKey) r = Math.round(r / 15) * 15;
        patchTf(c, { r: Math.round(Math.max(-360, Math.min(360, r))) });
      }
    };
    const up = () => { removeEventListener("pointermove", move); removeEventListener("pointerup", up); };
    addEventListener("pointermove", move); addEventListener("pointerup", up);
  };
  const zoomMon = (v: number) => { const x = Math.max(50, Math.min(200, Math.round(v))); setMonZoom(x); setMetaLive({ tlZoom: x }); };
  const openLinkMenu = (e: React.MouseEvent) => openPop(e.currentTarget as HTMLElement, (close) => <LinkSettingsPopup initial={{ overlay: linkOpts.overlay !== false, audio: linkOpts.audio !== false, text: linkOpts.text !== false, subtitle: linkOpts.subtitle !== false, color: linkOpts.color !== false }} close={close} onApply={(next) => setMetaLive({ tlLinkOpts: next })} />, "up");
  // React 的 onWheel 挂在 passive 监听上，preventDefault 不生效还会刷警告；改由下面这条原生非 passive 监听负责阻止页面滚动
  useEffect(() => {
    const el = mon.current; if (!el) return;
    const block = (ev: WheelEvent) => ev.preventDefault();
    const lane = lanes.current;
    el.addEventListener("wheel", block, { passive: false });
    lane?.addEventListener("wheel", block, { passive: false });
    return () => { el.removeEventListener("wheel", block); lane?.removeEventListener("wheel", block); };
  }, [quick]);
  const monWheel = (e: React.WheelEvent) => {
    const c = selOne; if (!c || isLocked(c) || (!isVisual(c) && c.type !== "text")) return; const p = placedOf(c); if (!p || t < p.start || t >= p.end) return;
    e.stopPropagation();
    const f = tfAt(c, localT(c)); patchTf(c, { s: Math.max(0.05, Math.min(5, Math.round(f.s * (e.deltaY < 0 ? 1.06 : 1 / 1.06) * 1000) / 1000)) });
  };

  const addSource = (s: CanvasNode, overlay = false) => {
    const dest = overlay ? "overlay" : s.kind === "audio" ? "audio" : "video";
    if (locked[dest] || hidden[dest]) { store.toast("请先显示并解锁目标轨道"); return; }
    if (dest !== "video") keepTrack(dest);
    const c0 = clipFromNode(s);
    // 音频轨独立定位：新音频接在现有音频片段末尾（不覆盖已有配乐，也不受主轨磁吸影响）
    const audioStart = s.kind === "audio" && !overlay ? r3s(place(clips, "audio").reduce((m, q) => Math.max(m, q.end), 0)) : 0;
    const cRaw: Clip = overlay ? { ...c0, layer: "overlay", start: Math.round(t * 1000) / 1000 } : (s.kind === "audio" ? { ...c0, start: audioStart } : c0);
    const c = dest === "video" ? cRaw : withLinkOwner(cRaw, clips, place(clips, "video"));
    store.snapshot();
    // 资产库新来源、连线和片段共用一个快照，锁轨时也不会留下孤立节点。
    if (!store.node(s.id)) store.addNodes([s], [], { history: false });
    store.mutate((d) => {
      const linked = d.edges.some((e) => e.from === s.id && e.to === node.id);
      return {
        ...d,
        nodes: d.nodes.map((n) => (n.id === node.id ? { ...n, clips: normalize([...((n.clips || []) as Clip[]), c]) } : n)),
        ...(linked ? {} : { edges: [...d.edges, { id: uid("e"), from: s.id, to: node.id }] }),
      };
    });
    setSel(new Set([c.id]));
  };
  const addAsset = (asset: LibraryItem) => {
    const source = sources.find((n) => (outOf(n)?.url || n.url) === asset.url);
    if (source) { addSource(source); return; }
    const n = store.newNode(asset.kind, 0, 0, {
      title: asset.name, uploaded: true, hist: [{ url: asset.url, dur: asset.dur, w: asset.natural_w, h: asset.natural_h }],
      ...(asset.assetId ? { asset: { id: asset.assetId, name: asset.name } } : {}),
    });
    addSource({ ...n, ...freeSpotRight(doc, node, n.w, n.h) });
  };
  const addSub = () => {
    if (locked.subtitle || hidden.subtitle) { store.toast("请先显示并解锁字幕轨"); return; }
    keepTrack("subtitle");
    const at = Math.min(t, Math.max(0, total - 0.5)); const raw: Clip = { id: uid("sub"), sourceNodeId: "", url: "", mediaKind: "video", inPoint: 0, outPoint: 2, order: 9999, type: "subtitle", text: "新字幕", start: Math.round(at * 10) / 10, end: Math.round((at + 2) * 10) / 10 };
    const c = withLinkOwner(raw, clips, place(clips, "video"));
    commit([...clips, c]); setSel(new Set([c.id]));
  };
  const canvasSelection = useS((s) => s.ui.sel);
  const sources = doc.nodes.filter((n) => n.id !== node.id && clipable(n));
  const pickedSources = dock ? sources.filter((n) => canvasSelection.has(n.id)) : [];
  const ADD_KINDS: Array<{ k: ClipMedia | "overlay"; icon: "video" | "image" | "layers" | "audio"; label: string; d: string }> = [
    { k: "video", icon: "video", label: "视频", d: "接到画面轨末尾，自带的声音放进「原声」轨" },
    { k: "image", icon: "image", label: "图片", d: "默认 " + IMAGE_LEN + " 秒，可在右侧改时长" },
    { k: "overlay", icon: "layers", label: "画中画", d: "从播放头处叠在主画面上，可拖动缩放" },
    { k: "audio", icon: "audio", label: "音频", d: "配乐、配音放到音频轨" },
  ];
  /** 选素材：列出画布上能用的节点（统一 Shotpad 菜单样式：图标块 + 标题 + 说明） */
  const addMenu = (e: React.MouseEvent | { currentTarget: Element }, kind: ClipMedia | "overlay") => {
    const overlay = kind === "overlay";
    const list = sources.filter((s) => (overlay ? s.kind === "video" || s.kind === "image" : s.kind === kind));
    const meta0 = ADD_KINDS.find((x) => x.k === kind)!;
    openPop(e.currentTarget as HTMLElement, (close) => <div className="tle-menu" data-tl-src={kind}>
      <div className="mh">添加{meta0.label}{overlay ? " · 叠加到播放头 " + fmtTC(t) : ""}</div>
      {list.length ? list.map((s) => { const o = outOf(s); return <button key={s.id} className="mi" data-src={s.id} onClick={() => { close(); addSource(s, overlay); }}>
        <span className="ic"><Icon name={s.kind === "image" ? "image" : s.kind === "audio" ? "audio" : "video"} size="s" /></span>
        <span className="tle-mi-t">{genOf(s).title || MEDIA_LABEL[s.kind as ClipMedia]}</span>
        <span className="k tnum">{s.kind === "image" ? IMAGE_LEN + "s" : o?.dur ? fmt(Number(o.dur)) : ""}</span></button>; })
        : <div className="tle-menu-empty">画布上还没有{overlay ? "视频或图片" : kind === "image" ? "图片" : "生成好的" + MEDIA_LABEL[kind as ClipMedia]}节点。先在画布上生成或上传，再回来添加。</div>}
      <div className="tle-menu-foot">也可以直接把画布上的节点拖到时间线里</div>
    </div>, "down");
  };
  /** 「添加素材」入口：先选类型，再选画布上的节点 */
  const addRoot = (e: React.MouseEvent) => openPop(e.currentTarget as HTMLElement, (close) => <div className="tle-menu" data-tl-add>
    <div className="mh">添加到时间线</div>
    <button className="mi" data-add="local" onClick={() => { close(); upload(); }}><span className="ic"><Icon name="upload" size="s" /></span>上传本地素材</button>
    {ADD_KINDS.map((x) => <button key={x.k} className="mi" data-add={x.k} onClick={(ev) => addMenu({ currentTarget: ev.currentTarget }, x.k)}>
      <span className="ic"><Icon name={x.icon} size="s" /></span><span className="tle-mi-t">{x.label}<span className="d">{x.d}</span></span><Icon name="right" size="xs" className="tle-mi-go" /></button>)}
    <button className="mi" data-add="sub" onClick={() => { close(); addSub(); }}><span className="ic"><Icon name="text" size="s" /></span><span className="tle-mi-t">字幕<span className="d">在播放头处加一条，在属性里改文字；也可用「AI 剪辑 → 自动字幕」</span></span></button>
  </div>, "down");

  /* ---------- 拖动 ---------- */
  const scaleOf = () => { const el = lanes.current; if (!el) return 1; const r = el.getBoundingClientRect(); return r.width / Math.max(1, el.offsetWidth); };
  const timeAt = (clientX: number) => { const el = lanes.current!; const r = el.getBoundingClientRect(); return ((clientX - r.left) / scaleOf() + el.scrollLeft - LAB) / pps; };
  const fitPps = Math.max(0.001, autoFitPps(total, viewWidth));
  /** 滚轮连续缩放时按帧合并：一帧只更新一次缩放，避免每个 wheel 事件都让整条时间线重渲染 */
  const zoomFrame = useRef<number | null>(null);
  const zoomJob = useRef<{ pps: number; left: number } | null>(null);
  const [zoomBusy, setZoomBusy] = useState(false);
  /** 连续缩放开始时的基准 pps：缩放期间轨道只渲染 100 个左右的轻量色块，用一层 transform 缩放，停手后再恢复真实胶片 / 波形 */
  const [zoomBase, setZoomBase] = useState(0); const zoomBusyRef = useRef(false);
  const zoomBusyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const markZoomBusy = () => {
    if (!zoomBusyRef.current) { zoomBusyRef.current = true; setZoomBase(ppsRef.current || 36); }
    setZoomBusy(true);
    if (zoomBusyTimer.current) clearTimeout(zoomBusyTimer.current);
    zoomBusyTimer.current = setTimeout(() => {
      zoomBusyRef.current = false; setZoomBase(0); setZoomBusy(false);
      // 连续缩放停手后再把用户缩放意图写进节点数据（不在每个滚轮事件里写 store）
      setMetaLive({ tlZoomUser: userZoomRef.current, tlPps: userZoomRef.current ? Math.round(ppsRef.current * 1000) / 1000 : undefined });
    }, 180);
  };
  useEffect(() => () => { if (zoomFrame.current != null) cancelAnimationFrame(zoomFrame.current); if (zoomBusyTimer.current) clearTimeout(zoomBusyTimer.current); }, []);
  // 片段卡片用稳定的回调 + memo：拖动 / 选中变化时只重渲染真正变化的片段
  const dragRef = useRef<(e: React.PointerEvent, id: string, mode: Drag["mode"]) => void>(() => {});
  const menuRef = useRef<(e: React.MouseEvent, id: string) => void>(() => {});
  const onClipDown = useCallback((e: React.PointerEvent, id: string, mode: Drag["mode"]) => dragRef.current(e, id, mode), []);
  const onClipMenu = useCallback((e: React.MouseEvent, id: string) => menuRef.current(e, id), []);
  const enterUserZoom = () => { if (!userZoomRef.current) { userZoomRef.current = true; setMetaLive({ tlZoomUser: true }); } };
  const zoomTimeline = (factor: number, clientX?: number) => {
    const el = lanes.current; if (!el) return;
    enterUserZoom();
    markZoomBusy();
    const base = zoomJob.current?.pps ?? ppsRef.current;
    const lo = Math.min(fitPps, PPS_MIN);
    const next = Math.max(lo, Math.min(PPS_MAX, base * factor)); if (Math.abs(next - base) < 1e-6) return;
    const r = el.getBoundingClientRect();
    const head = LAB + t * base - el.scrollLeft;
    const offset = clientX == null
      ? (head >= LAB && head <= el.clientWidth ? head : (el.clientWidth + LAB) / 2)
      : Math.max(LAB, (clientX - r.left) / scaleOf());
    const anchorTime = (el.scrollLeft + offset - LAB) / base;
    const left = Math.max(0, LAB + anchorTime * next - offset);
    if (clientX == null) {
      // 按钮 / 滑杆：立即生效，点击后的读数与状态一致
      ppsRef.current = next; setPps(next); requestAnimationFrame(() => { el.scrollLeft = left; }); return;
    }
    zoomJob.current = { pps: next, left };
    // 连续滚轮 / 触控板：每个显示帧应用一次最新缩放（不再用 28ms 定时器压低响应频率），锚点保持鼠标位置或播放头
    if (zoomFrame.current == null) zoomFrame.current = requestAnimationFrame(() => {
      zoomFrame.current = null; const job = zoomJob.current; zoomJob.current = null; if (!job) return;
      ppsRef.current = job.pps; setPps(job.pps);
      requestAnimationFrame(() => { if (lanes.current) lanes.current.scrollLeft = job.left; });
    });
  };
  const zoomFit = () => {
    const el = lanes.current; if (!el) return;
    userZoomRef.current = false;
    setMetaLive({ tlZoomUser: false, tlPps: undefined });
    ppsRef.current = fitPps; setPps(fitPps); requestAnimationFrame(() => { if (lanes.current) lanes.current.scrollLeft = 0; });
  };
  // 自动适配：只在「第一次有内容」或切换视图（轻量 / 半屏 / 完整 / 尺寸变化）且用户尚未主动缩放时执行；分屏后用户缩放不被重置
  const lastZoomModeRef = useRef<string>(initial?.pps != null ? "session" : "");
  const lastZoomWRef = useRef<number>(0);
  const autoFitDoneRef = useRef<boolean>(!!meta.tlPps || !!meta.tlZoomUser || initial?.pps != null);
  useEffect(() => {
    if (userZoomRef.current) return;
    const modeKey = (quick ? "q" : "") + (full ? "f" : "") + (dock ? "d" : "");
    if (total <= 0) {
      autoFitDoneRef.current = false; lastZoomModeRef.current = "";
      if (Math.abs(ppsRef.current - 36) > 1e-3) { ppsRef.current = 36; setPps(36); }
      return;
    }
    if (!viewWidth || viewWidth < 160) return;
    if (autoFitDoneRef.current && lastZoomModeRef.current === modeKey && Math.abs(lastZoomWRef.current - viewWidth) < 2) return;
    const fit = autoFitPps(total, viewWidth);
    autoFitDoneRef.current = true; lastZoomModeRef.current = modeKey; lastZoomWRef.current = viewWidth;
    ppsRef.current = fit; setPps(fit);
    requestAnimationFrame(() => { if (lanes.current) lanes.current.scrollLeft = 0; });
  }, [total, viewWidth, quick, full, dock]);
  const startPan = (e: React.PointerEvent) => {
    const el = lanes.current; if (!el) return;
    e.stopPropagation(); e.preventDefault(); focus();
    const x0 = e.clientX; const left0 = el.scrollLeft; const k = scaleOf();
    const move = (ev: PointerEvent) => { el.scrollLeft = left0 - (ev.clientX - x0) / k; };
    const up = () => { removeEventListener("pointermove", move); removeEventListener("pointerup", up); };
    addEventListener("pointermove", move); addEventListener("pointerup", up);
  };
  const onLanesWheel = (e: React.WheelEvent) => {
    e.stopPropagation();
    if (e.ctrlKey || e.metaKey) zoomTimeline(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX);
    else if (lanes.current) {
      const el = lanes.current;
      if (!e.shiftKey && el.scrollHeight > el.clientHeight && Math.abs(e.deltaY) > Math.abs(e.deltaX)) el.scrollTop += e.deltaY;
      else el.scrollLeft += e.deltaX + e.deltaY;
    }
  };
  /** 拖动量吸附：移动吸首尾，修剪吸被拖的那条边（吸附轨的左边修剪不动位置，不吸） */
  const snapDt = (id: string, mode: Drag["mode"], dt: number, alt: boolean): { dt: number; hit: number | null } => {
    if (!snapOn || alt) return { dt, hit: null };
    const c = clips.find((x) => x.id === id); if (!c) return { dt, hit: null };
    const p = place(clips, trackOf(c)).find((q) => q.clip.id === id); if (!p) return { dt, hit: null };
    const pts = snapPoints(clips, id, tRef.current, marks.map((m) => m.t)); const tol = 8 / pps;
    const sub = isFree(trackOf(c));
    if (mode === "move") {
      // 主轨磁吸打开时主轨只换顺序（不按像素平移），磁吸关闭后和自由轨一样参与自动吸附
      if (!sub && magnetOn) return { dt, hit: null };
      const a = snapTo(p.start + dt, pts, tol), b = snapTo(p.end + dt, pts, tol);
      if (a.hit != null && (b.hit == null || Math.abs(a.v - (p.start + dt)) <= Math.abs(b.v - (p.end + dt)))) return { dt: a.v - p.start, hit: a.hit };
      if (b.hit != null) return { dt: b.v - p.end, hit: b.hit };
      return { dt, hit: null };
    }
    if (mode === "l" && !sub && magnetOn) return { dt, hit: null };
    const edge = mode === "l" ? p.start : p.end; const r = snapTo(edge + dt, pts, tol);
    return r.hit != null ? { dt: r.v - edge, hit: r.hit } : { dt, hit: null };
  };
  const startDrag = (e: React.PointerEvent, id: string, mode0: Drag["mode"]) => {
    e.stopPropagation(); if (e.button === 2) return; e.preventDefault();
    const c0 = clips.find((x) => x.id === id);
    if (studio && panel === "media") setPanel("inspect");
    // 锁住的轨道：只能选中，不能拖
    if (c0 && isLocked(c0)) { pick(e, id); focus(); return; }
    // 修剪工具只作用在吸附轨（画面 / 音频）上；自由轨（画中画 / 字幕）照常
    let mode: Drag["mode"] = mode0; let target = id;
    if (c0 && !isFree(trackOf(c0)) && tool !== "select") {
      if (tool === "roll") {
        if (mode0 === "r" && nextOf(clips, id)) mode = "roll";
        else if (mode0 === "l") { const pv = prevOf(clips, id); if (pv) { mode = "roll"; target = pv.id; } }
      } else if (tool === "slip" && mode0 === "move") mode = "slip";
      else if (tool === "slide" && mode0 === "move" && prevOf(clips, id) && nextOf(clips, id)) mode = "slide";
    }
    const ids = mode === "move" ? pick(e, id) : (() => { const next = new Set([id]); setSel(next); return next; })();
    // 锁定轨道的片段只允许选中，绝不参与拖动（即使之前多选时已被选进来）
    const moveIds = new Set([...ids].filter((xid) => { const x = clips.find((q) => q.id === xid); return !!x && !isLocked(x); }));
    if (mode === "move" && !moveIds.size) { focus(); return; }
    focus();
    if (mode === "roll" || mode === "slip" || mode === "slide") {
      const x0 = e.clientX; const k = scaleOf(); let moved = false; let last: Drag = { id: target, ids, mode, dt: 0, snap: null };
      const move = (ev: PointerEvent) => { const raw = (ev.clientX - x0) / k / pps; if (Math.abs(ev.clientX - x0) > 3) moved = true; if (!moved) return; last = { ...last, dt: toFrame(raw) }; setDrag(last); };
      const up = () => {
        removeEventListener("pointermove", move); removeEventListener("pointerup", up); setDrag(null);
        if (!moved || !last.dt) return;
        if (mode === "roll") commit(rollEdit(clips, target, last.dt));
        else if (mode === "slide") commit(slideEdit(clips, target, last.dt));
        else commit(clips.map((x) => (x.id === target ? slipEdit(x, last.dt) : x)));
      };
      addEventListener("pointermove", move); addEventListener("pointerup", up);
      return;
    }
    const x0 = e.clientX; const k = scaleOf(); let moved = false; let last: Drag = { id, ids, mode, dt: 0, snap: null };
    const move = (ev: PointerEvent) => {
      const raw = (ev.clientX - x0) / k / pps; if (Math.abs(ev.clientX - x0) > 3) moved = true; if (!moved) return;
      const s = snapDt(id, mode, raw, ev.altKey); last = { id, ids, mode, dt: s.hit != null ? s.dt : toFrame(s.dt), snap: s.hit }; setDrag(last);
    };
    const up = () => {
      removeEventListener("pointermove", move); removeEventListener("pointerup", up); setDrag(null);
      if (!moved) return;
      const c = clips.find((x) => x.id === id); if (!c) return;
      if (mode === "move") {
        const tr = trackOf(c);
        if (isFree(tr)) {
          // 音频 / 画中画 / 文字 / 字幕：自由平移；仅主轨（video）移动时联动附属轨
          const moved = clips.map((x) => (moveIds.has(x.id) && trackOf(x) === tr ? shiftSub(x, last.dt) : x));
          const movedIds = [...moveIds].filter((mid) => { const x = clips.find((q) => q.id === mid); return x && trackOf(x) === tr; });
          commit(reownFree(moved, movedIds));
        } else if (!magnetOn) {
          // 主轨磁吸关闭：画面主轨片段自由平移留空隙，附属片段按各自所属主轨片段位移联动
          const starts = new Map(place(clips, "video").map((q) => [q.clip.id, q.start]));
          const base = clips.map((x) => (moveIds.has(x.id) && trackOf(x) === "video" ? { ...x, start: r3s(Math.max(0, (starts.get(x.id) ?? 0) + last.dt)) } : x));
          commit(base);
        } else {
          const p = place(clips, "video").find((q) => q.clip.id === id)!;
          const next = moveGroupTo(clips, id, moveIds, (p.start + p.end) / 2 + last.dt);
          commit(next);
        }
      } else {
        const trimmed = clips.map((x) => (x.id === id ? trimEdge(x, mode as "l" | "r", last.dt) : x));
        commit(isFree(trackOf(c)) ? reownFree(trimmed, [id]) : trimmed); // 统一事务自动联动附属片段
      }
    };
    addEventListener("pointermove", move); addEventListener("pointerup", up);
  };
  dragRef.current = startDrag;
  menuRef.current = clipMenu;

  /** 刻度尺：只挪播放头 */
  const scrub = (e: React.PointerEvent) => {
    if (e.altKey || e.button === 1) { startPan(e); return; }
    e.stopPropagation(); e.preventDefault(); focus(); seekNow(timeAt(e.clientX));
    const move = (ev: PointerEvent) => scrubTo(timeAt(ev.clientX));
    const up = () => { removeEventListener("pointermove", move); removeEventListener("pointerup", up); };
    addEventListener("pointermove", move); addEventListener("pointerup", up);
  };
  /** 轨道空白处：单击挪播放头，拖出选择框 */
  const laneDown = (e: React.PointerEvent) => {
    if (e.altKey || e.button === 1) { startPan(e); return; }
    e.stopPropagation(); e.preventDefault(); focus();
    const el = lanes.current!; const r = el.getBoundingClientRect(); const x0 = e.clientX, y0 = e.clientY; const scale = scaleOf();
    const base = e.shiftKey || e.metaKey || e.ctrlKey ? new Set(sel) : new Set<string>();
    let moved = false;
    const move = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - x0) + Math.abs(ev.clientY - y0) < 5) return;
      moved = true;
      setBox({ x: (Math.min(ev.clientX, x0) - r.left) / scale + el.scrollLeft, y: (Math.min(ev.clientY, y0) - r.top) / scale + el.scrollTop, w: Math.abs(ev.clientX - x0) / scale, h: Math.abs(ev.clientY - y0) / scale });
    };
    const up = (ev: PointerEvent) => {
      removeEventListener("pointermove", move); removeEventListener("pointerup", up); setBox(null);
      if (!moved) { setSel(new Set()); seekNow(timeAt(ev.clientX)); return; }
      const x1 = Math.min(ev.clientX, x0), x2 = Math.max(ev.clientX, x0), y1 = Math.min(ev.clientY, y0), y2 = Math.max(ev.clientY, y0);
      const hit = [...(el.querySelectorAll<HTMLElement>(".tle-clip"))].filter((c) => { const b = c.getBoundingClientRect(); return b.left < x2 && b.right > x1 && b.top < y2 && b.bottom > y1; }).map((c) => c.dataset.clip!).filter(Boolean);
      setSel(new Set([...base, ...hit]));
    };
    addEventListener("pointermove", move); addEventListener("pointerup", up);
  };
  /** 设入 / 出点，第二次按就成区间 */
  const markIO = (edge: "in" | "out") => {
    const v = Math.max(0, Math.min(total, Math.round(t * 1000) / 1000));
    const next = edge === "in"
      ? { a: v, b: io && io.b > v ? io.b : total }
      : { a: io && io.a < v ? io.a : 0, b: v };
    if (next.b - next.a < 0.1) { store.toast("循环区间至少需要 0.1 秒"); return; }
    setIo(next);
    setLoop(true);
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (modalOpen()) return;   // 上层系统弹窗开着：焦点仍在 .tle 上时，React onKeyDown 这一层也要让路
    const target = e.target as HTMLElement;
    if (target.matches("input,textarea,select") || target.isContentEditable || e.nativeEvent?.isComposing) { e.stopPropagation(); return; }
    const k = e.key.toLowerCase();
    if ((e.metaKey || e.ctrlKey) && k === "a") { e.preventDefault(); e.stopPropagation(); setSel(new Set(visRaw.map((c) => c.id))); return; }
    if ((e.metaKey || e.ctrlKey) && k === "z") { e.preventDefault(); e.stopPropagation(); if (e.shiftKey) store.redo(); else store.undo(); return; }
    if ((e.metaKey || e.ctrlKey) && k === "y") { e.preventDefault(); e.stopPropagation(); store.redo(); return; }
    if ((e.metaKey || e.ctrlKey) && k === "c") { if (selRef.current.size) { e.preventDefault(); e.stopPropagation(); copySel(); } return; }
    if ((e.metaKey || e.ctrlKey) && k === "v") { if (tlClipboard.length) { e.preventDefault(); e.stopPropagation(); pasteSel(); } return; }
    if (e.metaKey || e.ctrlKey) return; // 其它组合键交给画布
    // Delete / Backspace 先于 stopPropagation 判断：时间线里没有选中片段时一概不拦（不 preventDefault、不
    // stopPropagation），事件冒泡给画布，画布才能删节点；选中了片段才按「删片段」处理。输入框里照旧让给输入框。
    if (e.key === "Delete" || e.key === "Backspace") {
      if (!sel.size && !full && !quick) return;
      e.preventDefault(); e.stopPropagation(); if (sel.size) remove(); return;
    }
    e.stopPropagation();
    if (e.key === "ArrowUp" || e.key === "ArrowDown") { e.preventDefault(); jumpCut(e.key === "ArrowUp" ? -1 : 1); return; }
    if (e.key === " ") { e.preventDefault(); toggle(); }
    else if (k === "s" || k === "c") { e.preventDefault(); split(); }
    else if (k === "q") { e.preventDefault(); trimTo("l"); }
    else if (k === "e") { e.preventDefault(); trimTo("r"); }
    else if (k === "d") { e.preventDefault(); dup(); }
    else if (k === "m" && e.shiftKey) { e.preventDefault(); addMark(); }
    else if (k === "m") { e.preventDefault(); toggleMute(); }
    else if (k === "v") { e.preventDefault(); setTool("select"); }
    else if (k === "n") { e.preventDefault(); setTool("roll"); }
    else if (k === "y") { e.preventDefault(); setTool("slip"); }
    else if (k === "u") { e.preventDefault(); setTool("slide"); }
    else if (k === "i") { e.preventDefault(); markIO("in"); }
    else if (k === "o") { e.preventDefault(); markIO("out"); }
    else if (k === "f") { e.preventDefault(); zoomFit(); }
    else if (e.key === "+" || e.key === "=") { e.preventDefault(); zoomTimeline(1.25); }
    else if (e.key === "-" || e.key === "_") { e.preventDefault(); zoomTimeline(1 / 1.25); }
    else if (e.key === "," ) { e.preventDefault(); seekNow(t - frameSec); }
    else if (e.key === ".") { e.preventDefault(); seekNow(t + frameSec); }
    else if (e.key === "Home") { e.preventDefault(); seekNow(0); }
    else if (e.key === "End") { e.preventDefault(); seekNow(total); }
    else if (e.key === "Escape") { if (previewFull) setPreviewFull(false); else if (sel.size || (!full && !quick)) setSel(new Set()); else onFull?.(false); }
    else if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); seekNow(tRef.current + (e.key === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? 1 : frameSec)); }
  };

  // 弹窗开着时焦点掉到 body（点完菜单 / 点弹窗空白）也把快捷键收住；Esc 逐层退：
  // 菜单 → 重拍弹窗 → 全屏预览 → 取消选中片段 → 关弹窗。
  const onKeyLive = useRef(onKey); onKeyLive.current = onKey;
  const busyLive = useRef(busy); busyLive.current = busy;
  const moreLive = useRef(more); moreLive.current = more;
  const retakeLive = useRef(retake); retakeLive.current = retake;
  const closeRetakeLive = useRef(closeRetake); closeRetakeLive.current = closeRetake;
  useEffect(() => {
    if (!full || dock) return;
    const isEditable = (tg: HTMLElement | null) => !!tg && !!tg.closest && !!tg.closest("input,textarea,select,[contenteditable='true']");
    const inMenu = (tg: HTMLElement | null) => !!tg && !!tg.closest && !!tg.closest("#pop");
    const onWinKey = (e: KeyboardEvent) => {
      const tg = e.target as HTMLElement | null;
      // 上层系统弹窗（#modal / .modal-bg，例如 ffmpeg 缺失）开着：window 捕获早于 modal 的 document 捕获，
      // 这里必须先让路，否则 Esc 会先关掉底下时间线、空格 / Delete / C 也会穿透到底下。
      if (modalOpen() || tg?.closest?.("#modal, .modal-bg")) return;
      if (e.key === "Escape") {
        if (popOpen() || inMenu(tg)) return;      // 菜单自己收（overlay 的 document 捕获阶段会先处理）
        if (moreLive.current) { e.preventDefault(); e.stopPropagation(); setMore(null); return; }
        if (retakeLive.current) { e.preventDefault(); e.stopPropagation(); closeRetakeLive.current(); return; }
        if (previewFullRef.current) { e.preventDefault(); e.stopPropagation(); setPreviewFull(false); return; }
        if (isEditable(tg)) return;               // 输入框里照常操作
        e.preventDefault(); e.stopPropagation();
        if (selRef.current.size) { setSel(new Set()); return; }
        if (busyLive.current) return;              // 导出 / AI 剪辑进行中：Esc 不关弹窗
        onFull?.(false); return;
      }
      if (modalOpen() || tg?.closest?.("#modal, .modal-bg")) return;
      if (isEditable(tg) || inMenu(tg) || (tg && tg.closest && tg.closest(".tle-rt-bg"))) return;
      if (tg && root.current && root.current.contains(tg)) return;  // .tle 自己的 onKey 会处理
      onKeyLive.current(e as unknown as React.KeyboardEvent);
    };
    window.addEventListener("keydown", onWinKey, true);
    return () => window.removeEventListener("keydown", onWinKey, true);
  }, [full, dock]);

  // 空轨不再固定 12 秒空白：按视口宽度只画当前可见的少量刻度；有素材时按实际时长与缩放自适应
  const viewSecs = Math.max(2, (viewWidth || 640) / pps);
  const span = total <= 0 ? Math.min(viewSecs, 8) : Math.max(total + 0.5, viewSecs);
  const width = span * pps; const step = tickStep(pps);
  // 放大到 1 秒 ≥ 120px 时显示真实帧刻度：每秒一个主刻度 + 10f / 20f 帧刻度（30fps）
  const frameMode = pps >= 120;
  const unit = frameMode ? 1 / 3 : step;
  const firstTick = Math.max(0, Math.floor(lanesX / (unit * pps)) - 1);
  const lastTick = Math.min(Math.ceil(span / unit), Math.ceil((lanesX + viewWidth) / (unit * pps)) + 1);
  const ticks = useMemo(() => Array.from({ length: lastTick - firstTick + 1 }, (_, n) => {
    const i = firstTick + n;
    const label = frameMode
      ? (i % 3 === 0 ? fmt(i / 3).replace(/\.0$/, "") : String((i % 3) * 10).padStart(2, "0") + "f")
      : fmt(i * unit).replace(/\.0$/, "");
    return <span key={i} className={"tle-tick" + (frameMode && i % 3 !== 0 ? " sub" : "")} style={{ left: LAB + i * unit * pps }}>{label}</span>;
  }), [firstTick, lastTick, unit, pps, frameMode]);
  const [w, h] = parseRatio(ratio); const out = frameSize(ratio, res);
  // 同时按容器宽、容器高与项目画幅算显示区域：画布完整放入预览框，不再只按宽度撑开导致上下被裁切
  const fitBox = (() => {
    if (!monSize.w || !monSize.h || !w || !h) return null;
    const ar = w / h; let dw = monSize.w; let dh = dw / ar;
    if (dh > monSize.h) { dh = monSize.h; dw = dh * ar; }
    return { width: Math.max(1, Math.floor(dw)), height: Math.max(1, Math.floor(dh)) };
  })();
  const visualCount = visible.filter((c) => c.type !== "subtitle").length;
  const mp4Available = novaiTimelineAvailable() || backendExportAvailable();

  /** Shotpad：后端渲染 MP4，返回成片地址 */
  const renderMp4 = async (label: string, size = out) => {
    const plan = renderPlan(visible);
    setBusy(label + "…");
    return renderTimelineNovai({ ...plan, srt: toSrt(visible), subStyle, ...size, filename: (node.text || "剪辑时间线") + ".mp4" });
  };
  /** 成片作为新视频节点放在时间线右边 */
  const placeResult = (url: string, size: { width: number; height: number }, dur: number) => {
    const vw = 320; const vh = Math.round((vw * size.height) / Math.max(1, size.width));
    const made = newNode("video", node.x + node.w + 120, node.y, { title: (node.text || "剪辑时间线") + " · 成片", hist: [{ url, dur, w: size.width, h: size.height, meta: { model: "剪辑时间线", at: Date.now() } }], uploaded: true, w: vw, h: vh });
    // 节点上的清晰度 / 比例标签按成片实际参数显示
    store.patchGen(made.id, (g) => ({ params: { ...g.params, res, ratio } as typeof g.params }));
    store.addNodes([made], [], { select: true }); ctl.focusNode(made.id);
  };
  /** 用到画中画 / 变换 / 关键帧 / 扩展转场 / 样式字幕 / 非 30fps 时：浏览器逐帧合成 MP4 */
  const composite = needsCompositor(visible, { subStyle, fps });
  const browserMp4 = async (label: string, size = out) => {
    setBusy(label + "…");
    return exportMp4Browser(visible, size, (u) => resolveMediaUrl(store.backend, u), { subStyle, fit, fps, onProgress: (f, step) => setBusy(`${label}：${step} ${Math.round(f * 100)}%`) });
  };
  /** 浏览器录 WebM 放回画布：MP4 这条路走不通时（本机没 ffmpeg）的退路，链路本身没改 */
  const recordCanvasWebM = async () => {
    setBusy("合成到画布…");
    try {
      const blob = await recordWebM(visible, out, (u) => resolveMediaUrl(store.backend, u), (f) => setBusy(`合成到画布… ${Math.round(f * 100)}%`), subStyle, fps);
      const file = new File([blob], (node.text || "剪辑时间线") + ".webm", { type: blob.type || "video/webm" });
      const had = new Set(store.state.doc.nodes.map((n) => n.id));
      await addFiles(store, [file], { x: node.x + node.w + 120 + 200, y: node.y + 160 });
      const made = store.state.doc.nodes.find((n) => !had.has(n.id) && n.kind === "video");
      if (made) { store.patchGen(made.id, { title: (node.text || "剪辑时间线") + " · 成片" }); ctl.focusNode(made.id); }
    } catch (err) { store.toast("导出失败：" + (err instanceof Error ? err.message : "未知错误"), 6000); }
    finally { setBusy(null); }
  };
  const exportToCanvas = async () => {
    player.current?.pause(); setPlaying(false);
    try {
      if (composite) {
        const blob = await browserMp4("合成成片");
        const file = new File([blob], (node.text || "剪辑时间线") + ".mp4", { type: "video/mp4" });
        const had = new Set(store.state.doc.nodes.map((n) => n.id));
        await addFiles(store, [file], { x: node.x + node.w + 120 + 200, y: node.y + 160 });
        const made = store.state.doc.nodes.find((n) => !had.has(n.id) && n.kind === "video");
        if (made) { store.patchGen(made.id, { title: (node.text || "剪辑时间线") + " · 成片" }); ctl.focusNode(made.id); }
        store.toast("成片已放到画布上");
        return;
      }
      if (novaiTimelineAvailable()) {
        const r = await renderMp4("合成成片");
        placeResult(r.url, { width: r.width, height: r.height }, r.duration);
        store.toast("成片已放到画布上" + (r.subtitlesDropped ? "（本机 ffmpeg 不支持字幕，字幕没有烧进去）" : ""), 5000);
        return;
      }
      await recordCanvasWebM();
    } catch (err) {
      if (isFfmpegMissing(err)) { ffmpegMissingModal(() => void recordCanvasWebM(), () => void exportToCanvas()); return; }
      store.toast("导出失败：" + (err instanceof Error ? err.message : "未知错误"), 6000);
    }
    finally { setBusy(null); }
  };
  const canBrowserMp4 = typeof VideoEncoder === "function";
  /** preset：按平台规格导出（不改工程本身的画幅）；画幅和工程不同时按预览的「留边 / 铺满」重新构图，走本机逐帧合成 */
  const exportIt = async (fmtKind: "mp4" | "webm", preset?: ExportPreset) => {
    player.current?.pause(); setPlaying(false);
    const size = preset ? frameSize(preset.ratio, preset.res) : out;
    const tag = preset ? "「" + preset.label + "」" : "";
    const reframe = !!preset && preset.ratio !== ratio;
    try {
      if (fmtKind === "mp4" && (composite || (reframe && canBrowserMp4) || (!mp4Available && canBrowserMp4))) {
        const blob = await browserMp4("导出 MP4" + tag, size);
        downloadTimelineBlob(blob, novaiName("mp4")); store.toast(`已导出${tag} MP4 · ${size.width}×${size.height}（本机逐帧合成，和预览一致）`);
      } else if (fmtKind === "mp4" && novaiTimelineAvailable()) {
        const r = await renderMp4("导出 MP4" + tag, size);
        const a = document.createElement("a"); a.href = r.url; a.download = novaiName("mp4"); document.body.appendChild(a); a.click(); a.remove();
        store.toast("已导出 MP4" + (r.subtitlesDropped ? "（本机 ffmpeg 不支持字幕，字幕没有烧进去）" : "") + "，文件也保存在输出目录里", 6000);
      } else if (fmtKind === "mp4") {
        setBusy("导出 MP4…");
        const plan = renderPlan(visible);
        const r = await exportPlanMp4({ ...plan, srt: toSrt(visible), ...size, canvasId: store.state.canvasId, onProgress: (v) => setBusy(`导出 MP4… ${Math.round(v)}%`) });
        store.toast("已导出 MP4：" + r.relativePath.split("/").pop() + (r.subtitlesDropped ? "（本机 ffmpeg 不支持字幕，字幕没有烧进去）" : "") + "，导出文件夹已在访达中打开", 6000);
      } else {
        setBusy("导出 WebM…");
        const blob = await recordWebM(visible, out, (u) => resolveMediaUrl(store.backend, u), (f) => setBusy(`导出 WebM… ${Math.round(f * 100)}%`), subStyle, fps);
        downloadTimelineBlob(blob, novaiName("webm")); store.toast("已导出 WebM");
      }
    } catch (err) {
      if (isFfmpegMissing(err)) { ffmpegMissingModal(() => void exportIt("webm"), () => void exportIt(fmtKind, preset)); return; }
      store.toast("导出失败：" + (err instanceof Error ? err.message : "未知错误"), 6000);
    }
    finally { setBusy(null); }
  };
  /** 剪辑工程包：Premiere / 达芬奇 xml + Final Cut fcpxml + OTIO + 字幕 + 素材 */
  const exportProject = async () => {
    player.current?.pause(); setPlaying(false);
    setBusy("打包剪辑工程…");
    try {
      const zipName = novaiName("zip"); const folder = zipName.replace(/\.zip$/, "");
      const blob = await exportProjectZip(visible, { name: node.text || "Shotpad 剪辑", folder, ...out, fit, resolve: (u) => resolveMediaUrl(store.backend, u), onProgress: (f, step) => setBusy(`${step} ${Math.round(f * 100)}%`) });
      downloadTimelineBlob(blob, zipName);
      store.toast("剪辑工程已导出：解压后用 Premiere / 达芬奇 / Final Cut 打开，详见包里的「说明.txt」", 7000);
    } catch (err) { store.toast("导出工程失败：" + (err instanceof Error ? err.message : "未知错误"), 6000); }
    finally { setBusy(null); }
  };
  const mp4Ok = mp4Available || composite || canBrowserMp4;
  const exportMenu = (e: React.MouseEvent) => openPop(e.currentTarget as HTMLElement, (close) => <div className="tle-menu tle-exmenu" data-tl-export>
    <div className="mh">导出位置</div>
    <button className="mi" data-exp="canvas" disabled={!total || !!busy} onClick={() => { close(); void exportToCanvas(); }}><span className="ic"><Icon name="upload" size="s" /></span><span className="tle-mi-t">导出到画布<span className="d">生成成片，自动回填为画布上的新视频节点</span></span></button>
    <div className="mh">按平台导出到本地（MP4）</div>
    {EXPORT_PRESETS.map((p) => <button key={p.id} className="mi" data-exp={p.id} disabled={!total || !!busy || !mp4Ok} onClick={() => { close(); void exportIt("mp4", p); }}>
      <span className="ic"><Icon name="video" size="s" /></span><span className="tle-mi-t">{p.label}<span className="d">{p.hint}{p.ratio !== ratio ? (fit === "cover" ? " · 铺满裁切" : " · 留边适配") : ""}</span></span>{p.ratio === ratio && p.res === res ? <span className="k">当前</span> : null}</button>)}
    <div className="mh">当前设置 · {ratio} · {out.width}×{out.height}</div>
    {mp4Ok ? <button className="mi" data-exp="mp4" disabled={!total || !!busy} onClick={() => { close(); void exportIt("mp4"); }}><span className="ic"><Icon name="download" size="s" /></span><span className="tle-mi-t">MP4<span className="d">通用格式，手机电脑都能播</span></span></button> : null}
    <button className="mi" data-exp="webm" disabled={!total || !!busy} onClick={() => { close(); void exportIt("webm"); }}><span className="ic"><Icon name="download" size="s" /></span><span className="tle-mi-t">WebM<span className="d">浏览器边播边录，体积小</span></span></button>
    <div className="mh">交给专业软件</div>
    <button className="mi" data-exp="project" disabled={!visualCount || !!busy} onClick={() => { close(); void exportProject(); }}><span className="ic"><Icon name="layers" size="s" /></span><span className="tle-mi-t">剪辑工程包<span className="d">Premiere / 达芬奇 / Final Cut 工程 + 字幕 + 素材</span></span></button>
  </div>, "down", "right");

  const trackHidden = (tr: Track | "vaudio") => !!hidden[tr];
  const toggleTrack = (tr: Track | "vaudio") => setMeta({ tlTracks: { ...hidden, [tr]: !hidden[tr] } });

  /* ---------- 右侧属性面板的小部件（不用滑块：标签按住左右拖就能调，也能直接输入） ---------- */
  const r3 = (v: number) => Math.round(v * 1000) / 1000;
  const scrubber = (value: number, onChange: (v: number) => void, o: { min: number; max: number; step: number }) => (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation(); store.snapshot();
    const x0 = e.clientX; const v0 = value;
    const move = (ev: PointerEvent) => { const per = o.step * (ev.shiftKey ? 10 : 1); onChange(Math.max(o.min, Math.min(o.max, r3(v0 + Math.round((ev.clientX - x0) / 4) * per)))); };
    const up = () => { removeEventListener("pointermove", move); removeEventListener("pointerup", up); document.documentElement.classList.remove("tle-scrubbing"); };
    document.documentElement.classList.add("tle-scrubbing");
    addEventListener("pointermove", move); addEventListener("pointerup", up);
  };
  type NumOpt = { min: number; max: number; step: number; unit?: string; key: string };
  const numBox = (value: number, onChange: (v: number) => void, o: NumOpt, tag?: string) => <span className="tle-numbox">
    {tag ? <span className="tle-scrub tag" title="按住左右拖动调整（按住 ⇧ 更快）" onPointerDown={scrubber(value, onChange, o)}>{tag}</span> : null}
    <input className="tle-num tnum" type="number" data-tl={o.key} min={o.min} max={o.max} step={o.step} value={Math.round(value * 100) / 100} onFocus={() => store.snapshot()}
      onChange={(e) => { const v = Number(e.target.value); if (Number.isFinite(v)) onChange(Math.max(o.min, Math.min(o.max, v))); }} />
    {o.unit ? <span className="tle-unit">{o.unit}</span> : null}
  </span>;
  /** 一行属性：左边标签（可按住拖动调值），右边控件 */
  const field = (label: string, value: number, onChange: (v: number) => void, o: NumOpt, extra?: React.ReactNode) => <div className="tle-row" key={o.key}>
    <span className="tle-rl tle-scrub" title="按住左右拖动调整（按住 ⇧ 更快）" onPointerDown={scrubber(value, onChange, o)}>{label}</span>
    <div className="tle-rc">{numBox(value, onChange, o)}{extra}</div>
  </div>;
  const row = (label: string, body: React.ReactNode, key?: string) => <div className="tle-row" key={key || label}><span className="tle-rl">{label}</span><div className="tle-rc">{body}</div></div>;
  const sec = (title: string, body: React.ReactNode, extra?: React.ReactNode, key?: string) => <section className="tle-sec" data-sec={key || title}>
    <div className="tle-sec-h"><span>{title}</span>{extra}</div>{body}
  </section>;
  function seg<T extends string>(val: T, opts: Array<[T, string]>, on: (v: T) => void, key: string) {
    return <span className="tle-seg" data-tl={key}>{opts.map(([v, l]) => <button key={v} className={val === v ? "on" : ""} onClick={() => on(v)}>{l}</button>)}</span>;
  }
  const subStyleRows = <>
    {row("字号", seg(subStyle.size || "m", [["s", "小"], ["m", "中"], ["l", "大"]], (k) => setMeta({ tlSub: { ...subStyle, size: k } }), "sub-size"))}
    {row("位置", seg(subStyle.pos || "bottom", [["top", "顶部"], ["middle", "居中"], ["bottom", "底部"]], (k) => setMeta({ tlSub: { ...subStyle, pos: k } }), "sub-pos"))}
  </>;
  const delBtn = <button className="pill danger" data-tl="delete-side" onClick={() => remove()}><Icon name="trash" size="xs" />删除</button>;

  const side = (() => {
    if (selOne && isLocked(selOne)) return <>
      <div className="tle-side-hd"><span className="tle-kind">轨道已锁定</span><b>{selOne.text || "已选片段"}</b></div>
      <button className="pill" onClick={() => toggleLock(trackOf(selOne))}><Icon name="shield" size="xs" />解锁轨道</button>
    </>;
    if (selClips.length > 1) return <>
      <div className="tle-side-hd"><span className="tle-kind">多选</span><b>{selClips.length} 段已选中</b><span className="tle-dim">拖其中任意一段可以整块挪动</span></div>
      {sec("批量调整", <>
        {row("声音", <button className="pill" data-tl="mute" onClick={() => toggleMute()}><Icon name="mute" size="xs" />静音 / 恢复</button>)}
        {row("变速", <select className="tle-sel" data-tl="speed" value="" onChange={(e) => { const v = Number(e.target.value); if (v) patchSel({ speed: v }, true); }}><option value="">选择倍速…</option>{SPEEDS.map((v) => <option key={v} value={String(v)}>{v}×</option>)}</select>)}
      </>)}
      <div className="tle-side-acts"><button className="pill" onClick={() => dup()}><Icon name="copy" size="xs" />复制</button>{delBtn}</div>
    </>;
    if (selOne && selOne.type === "subtitle") {
      const st = Number(selOne.start) || 0; const en = Number(selOne.end) || st + 1;
      return <>
        <div className="tle-side-hd"><span className="tle-kind">字幕</span><b>{(selOne.text || "字幕").slice(0, 24)}</b><span className="tle-dim tnum">{fmtTC(st, fps)} – {fmtTC(en, fps)}</span></div>
        {sec("文字", <>
          <textarea className="tle-ta" data-tl="subtext" rows={3} value={selOne.text || ""} placeholder="输入字幕文字" onFocus={() => store.snapshot()} onChange={(e) => patchSel({ text: e.target.value })} />
          {subStyle.bilingual ? <textarea className="tle-ta" data-tl="subtext2" rows={2} value={selOne.text2 || ""} placeholder="双语第二行译文" onFocus={() => store.snapshot()} onChange={(e) => patchSel({ text2: e.target.value })} /> : null}
        </>)}
        {sec("时间", <>
          {field("开始", Math.round(st * 10) / 10, (v) => patchSel({ start: v, end: Math.max(v + 0.1, en) }), { min: 0, max: 3600, step: 0.1, unit: "秒", key: "substart" })}
          {field("结束", Math.round(en * 10) / 10, (v) => patchSel({ end: Math.max(st + 0.1, v) }), { min: 0.1, max: 3600, step: 0.1, unit: "秒", key: "subend" })}
        </>)}
        {sec("字幕样式", subStyleRows)}
        <div className="tle-side-acts">{delBtn}</div>
      </>;
    }
    if (selOne && selOne.type === "color") {
      const st = Number(selOne.start) || 0; const en = Number(selOne.end) || st + 3;
      return <>
        <div className="tle-side-hd"><span className="tle-kind">调色片段</span><b>{selOne.title || selOne.color?.presetName || "调色"}</b><span className="tle-dim tnum">{fmtTC(st, fps)} – {fmtTC(en, fps)}</span></div>
        {sec("名称", <input className="tle-input" data-tl="color-title" value={selOne.title || ""} placeholder="调色片段" onFocus={() => store.snapshot()} onChange={(e) => patchSel({ title: e.target.value })} />)}
        {sec("时间", <>
          {field("开始", Math.round(st * 10) / 10, (v) => patchSel({ start: v, end: Math.max(v + 0.1, en) }), { min: 0, max: 3600, step: 0.1, unit: "秒", key: "colstart" })}
          {field("结束", Math.round(en * 10) / 10, (v) => patchSel({ end: Math.max(st + 0.1, v) }), { min: 0.1, max: 3600, step: 0.1, unit: "秒", key: "colend" })}
        </>)}
        <div className="tle-side-acts">
          <button className="pill strong" onClick={() => pickPanel("color")}><Icon name="palette" size="xs" />调整调色参数</button>
          {delBtn}
        </div>
      </>;
    }
    if (selOne && selOne.type === "text") {
      const c = selOne; const st = Number(c.start) || 0; const en = Number(c.end) || st + 3;
      const f = tfAt(c, localT(c));
      return <>
        <div className="tle-side-hd"><span className="tle-kind">文字</span><b>{(c.text || "文字").slice(0, 24)}</b><span className="tle-dim tnum">{fmtTC(st)} – {fmtTC(en)}</span></div>
        {sec("内容", <textarea className="tle-ta" data-tl="texttext" rows={3} value={c.text || ""} placeholder="输入文字" onFocus={() => store.snapshot()} onChange={(e) => patchSel({ text: e.target.value })} />)}
        {sec("时间", <>
          {field("开始", Math.round(st * 10) / 10, (v) => patchSel({ start: v, end: Math.max(v + 0.1, en) }), { min: 0, max: 3600, step: 0.1, unit: "秒", key: "txtstart" })}
          {field("结束", Math.round(en * 10) / 10, (v) => patchSel({ end: Math.max(st + 0.1, v) }), { min: 0.1, max: 3600, step: 0.1, unit: "秒", key: "txtend" })}
        </>)}
        {sec("样式", <>
          {field("字号", Math.round(Number(c.fontSize) || 6), (v) => patchSel({ fontSize: v }), { min: 1, max: 40, step: 0.5, unit: "%", key: "txt-size" })}
          {row("字重", <select className="tle-sel" data-tl="text-weight" value={String(c.fontWeight || 600)} onChange={(e) => patchSel({ fontWeight: Number(e.target.value) }, true)}>{[300, 400, 500, 600, 700, 800, 900].map((w) => <option key={w} value={String(w)}>{w}</option>)}</select>)}
          {row("颜色", <input type="color" className="tle-color" data-tl="text-color" value={c.textColor || "#ffffff"} onChange={(e) => patchSel({ textColor: e.target.value })} />)}
          {row("描边色", <input type="color" className="tle-color" data-tl="text-stroke-color" value={c.strokeColor || "#000000"} onChange={(e) => patchSel({ strokeColor: e.target.value })} />)}
          {field("描边宽", Number(c.strokeWidth) || 0, (v) => patchSel({ strokeWidth: v }), { min: 0, max: 20, step: 0.5, key: "txt-stroke" })}
          {row("背景色", <input type="color" className="tle-color" data-tl="text-bg-color" value={c.bgColor || "#000000"} onChange={(e) => patchSel({ bgColor: e.target.value })} />)}
          {field("背景透明", Number(c.bgAlpha) || 0, (v) => patchSel({ bgAlpha: v }), { min: 0, max: 100, step: 5, unit: "%", key: "txt-bga" })}
          {field("圆角", Number(c.bgRadius) || 0, (v) => patchSel({ bgRadius: v }), { min: 0, max: 200, step: 2, unit: "px", key: "txt-radius" })}
          {field("最大宽", Number(c.maxWidth) || 80, (v) => patchSel({ maxWidth: v }), { min: 10, max: 100, step: 5, unit: "%", key: "txt-maxw" })}
          {field("行高", Number(c.lineHeight) || 1.3, (v) => patchSel({ lineHeight: v }), { min: 0.8, max: 3, step: 0.1, key: "txt-lh" })}
        </>)}
        {sec("画面", <>
          <div className="tle-row"><span className="tle-rl">位置</span><div className="tle-rc">
            {numBox(Math.round(f.x * 100), (v) => patchTf(c, { x: v / 100 }), { min: -100, max: 200, step: 1, unit: "%", key: "tf-x" })}
            {numBox(Math.round(f.y * 100), (v) => patchTf(c, { y: v / 100 }), { min: -100, max: 200, step: 1, unit: "%", key: "tf-y" })}
          </div></div>
          {field("缩放", Math.round(f.s * 100), (v) => patchTf(c, { s: v / 100 }), { min: 5, max: 500, step: 1, unit: "%", key: "tf-s" })}
          {field("旋转", Math.round(f.r), (v) => patchTf(c, { r: v }), { min: -360, max: 360, step: 1, unit: "°", key: "tf-r" })}
          {field("不透明", Math.round(f.o * 100), (v) => patchTf(c, { o: v / 100 }), { min: 0, max: 100, step: 5, unit: "%", key: "tf-o" })}
        </>)}
        {sec("动画", <>
          {row("入场", <select className="tle-sel" data-tl="text-in" value={c.animIn || "none"} onChange={(e) => patchSel({ animIn: e.target.value }, true)}><option value="none">无</option><option value="fade">淡入</option><option value="rise">上浮淡入</option></select>)}
          {row("出场", <select className="tle-sel" data-tl="text-out" value={c.animOut || "none"} onChange={(e) => patchSel({ animOut: e.target.value }, true)}><option value="none">无</option><option value="fade">淡出</option><option value="sink">下沉淡出</option></select>)}
          {row("循环", <select className="tle-sel" data-tl="text-loop" value={c.animLoop || "none"} onChange={(e) => patchSel({ animLoop: e.target.value }, true)}><option value="none">无</option><option value="pulse">轻微呼吸</option></select>)}
        </>)}
        <div className="tle-side-acts">{delBtn}</div>
      </>;
    }
    if (selOne) {
      const c = selOne; const tr = trackOf(c); const vis = isVisual(c); const src = canRetake(c); const g = src ? genOf(src) : null;
      const takes = g ? g.hist.filter((x) => x.url).length : 0;
      const orphan = !!c.sourceNodeId && !store.node(c.sourceNodeId);
      const lt = vis ? localT(c) : 0; const f = vis ? tfAt(c, lt) : null; const nk = keysOf(c).length; const onKeyF = vis ? !!keyAt(c, lt) : false;
      const pct = (label: string, prop: keyof Tf, v: number, o: { min: number; max: number; step: number; mul?: number; unit?: string }, tag?: string) => {
        const mul = o.mul ?? 100; const val = Math.round(v * mul * 10) / 10; const set = (x: number) => patchTf(c, { [prop]: x / mul } as Partial<Tf>);
        return tag ? numBox(val, set, { min: o.min, max: o.max, step: o.step, unit: o.unit ?? "%", key: "tf-" + prop }, tag) : field(label, val, set, { min: o.min, max: o.max, step: o.step, unit: o.unit ?? "%", key: "tf-" + prop });
      };
      const kfBar = vis ? <span className="tle-kf">
        <button className="tle-mini" data-tl="kf-prev" aria-label="上一个关键帧" disabled={!nk} onClick={() => jumpKey(c, -1)}><Icon name="left" size="xs" /></button>
        <button className={"tle-dia" + (onKeyF ? " on" : "")} data-tl="kf" title={onKeyF ? "删除播放头处的关键帧" : "在播放头处打关键帧：之后改的数值会做成动画"} onClick={() => (onKeyF ? delKey(c) : addKey(c))}>◆</button>
        <button className="tle-mini" data-tl="kf-next" aria-label="下一个关键帧" disabled={!nk} onClick={() => jumpKey(c, 1)}><Icon name="right" size="xs" /></button>
        {nk ? <button className="tle-mini" data-tl="kf-clear" title={"清除全部 " + nk + " 个关键帧（保留当前画面）"} onClick={() => clearKeys(c)}><Icon name="x" size="xs" /></button> : null}
        {c.tf || nk ? <button className="tle-mini" data-tl="tf-reset" title="恢复默认位置和大小" onClick={() => resetTf(c)}><Icon name="undo" size="xs" /></button> : null}
      </span> : null;
      return <>
        {(() => { const kindLabel = tr === "overlay" ? "画中画" : MEDIA_LABEL[c.mediaKind]; const showTitle = !!c.title && c.title !== kindLabel; return <div className="tle-side-hd">
          <span className="tle-kind">{kindLabel}</span>
          {showTitle ? <b title={c.title}>{c.title}</b> : null}
          <span className="tle-dim tnum">{selPlaced ? fmtTC(selPlaced.start) + " 开始 · " : ""}时长 {lenOf(c).toFixed(1)} 秒</span>
        </div>; })()}
        {src ? <div className="tle-rt-acts">
          <button className="pill strong" data-tl="retake" title={c.mediaKind === "video" ? "在胶片条上截出要改的片段，写改法后重新生成，出片自动换进时间线" : "重新生成这张图，出新版本自动替换"} onClick={() => openRetake(c)}><Icon name="camera" size="xs" />{c.mediaKind === "video" ? "片段重拍" : "重拍"}</button>
          {takes > 1 ? <select className="tle-sel" data-tl="take" title="切换来源节点的版本" value={String(g!.hi)} onChange={(e) => { const i = Number(e.target.value); if (g!.hist[i]?.url) store.patchGen(src.id, { hi: i }, { history: true }); }}>{g!.hist.map((x, i) => (x.url ? <option key={i} value={String(i)}>第 {i + 1} 版</option> : null))}</select> : null}
        </div> : orphan ? <p className="tle-note">来源节点已删除：片段还能用，但不能重拍</p> : null}
        {(() => {
          const activeTab: "video" | "audio" | "color" | "speed" = propTab === "video" && tr === "audio" ? "audio" : propTab;
          const tabs: Array<["video" | "audio" | "color" | "speed", string]> = [["video", "视频"], ["audio", "音频"], ["color", "色彩"], ["speed", "变速"]];
          const dims = elementBox && f ? { w: Math.max(1, Math.round(elementBox.bw * out.width)), h: Math.max(1, Math.round(elementBox.bh * out.height)) } : null;
          const setDim = (axis: "w" | "h", v: number) => {
            if (!elementBox) return;
            const cur = axis === "w" ? elementBox.bw * out.width : elementBox.bh * out.height;
            if (!(cur > 0)) return;
            const s = elementBox.f.s * (v / cur);
            patchTf(c, { s: Math.max(0.05, Math.min(5, Math.round(s * 1000) / 1000)) });
          };
          const curK = rateOf(c);
          const extra = SPEEDS.some((v) => Math.abs(v - curK) < 1e-6) ? null : <option key="cur" value={String(curK)}>{r3s(curK)}×（联动变速）</option>;
          return <>
            <div className="tle-prop-tabs" data-tl="prop-tabs" role="tablist" aria-label="属性分组">
              {tabs.map(([k2, label]) => <button key={k2} role="tab" aria-selected={activeTab === k2} data-prop={k2} className={activeTab === k2 ? "on" : ""}
                onPointerDown={stopOnControl} onClick={() => setPropTab(k2)}>{label}</button>)}
            </div>
            {activeTab === "video" && tr !== "audio" ? <>
              {tr === "video" ? sec("转场", <>
                {row("进场", <select className="tle-sel" data-tl="trans" value={c.trans || "none"} onChange={(e) => patchSel({ trans: e.target.value as TransKind, transMs: c.transMs || 500 }, true)}>{Object.entries(TRANS_LABEL).map(([k2, v]) => <option key={k2} value={k2}>{v}</option>)}</select>)}
                {c.trans && c.trans !== "none" ? field("时长", c.transMs || 500, (v) => patchSel({ transMs: v }), { min: 100, max: 2000, step: 100, unit: "毫秒", key: "transms" }) : null}
              </>) : null}
              {vis && f ? sec("画面", <>
                <div className="tle-row"><span className="tle-rl">位置</span><div className="tle-rc">{pct("", "x", f.x, { min: -100, max: 200, step: 1 }, "X")}{pct("", "y", f.y, { min: -100, max: 200, step: 1 }, "Y")}</div></div>
                {pct("缩放", "s", f.s, { min: 5, max: 500, step: 1 })}
                {dims ? <div className="tle-row"><span className="tle-rl">尺寸</span><div className="tle-rc">{numBox(dims.w, (v) => setDim("w", v), { min: 8, max: 20000, step: 1, unit: "px", key: "tf-w" }, "W")}{numBox(dims.h, (v) => setDim("h", v), { min: 8, max: 20000, step: 1, unit: "px", key: "tf-h" }, "H")}</div></div> : null}
                {pct("不透明", "o", f.o, { min: 0, max: 100, step: 5 })}
                {pct("旋转", "r", f.r, { min: -360, max: 360, step: 1, mul: 1, unit: "°" })}
              </>, kfBar) : null}
            </> : null}
            {activeTab === "audio" && c.mediaKind !== "image" ? sec(tr === "audio" ? "声音" : "原声", <>
              {field("音量", Math.round(volOf(c) * 100), (v) => patchSel({ volume: v / 100 }), { min: 0, max: 200, step: 5, unit: "%", key: "volume" },
                <button className={"tle-mini" + (volOf(c) === 0 ? " on" : "")} data-tl="mute" title={volOf(c) === 0 ? "取消静音（M）" : "静音（M）"} onClick={() => toggleMute()}><Icon name={volOf(c) === 0 ? "mute" : "volume"} size="xs" /></button>)}
              {field("淡入", Math.round(fadeOf(c).in * 10) / 10, (v) => patchSel({ fadeIn: Math.round(v * 1000) }), { min: 0, max: 5, step: 0.1, unit: "秒", key: "fadein" })}
              {field("淡出", Math.round(fadeOf(c).out * 10) / 10, (v) => patchSel({ fadeOut: Math.round(v * 1000) }), { min: 0, max: 5, step: 0.1, unit: "秒", key: "fadeout" })}
              {tr === "audio" ? row("自动压低", <select className="tle-sel" data-tl="duck" title="画面里的视频有声音时，把这段（通常是背景音乐）自动降下去" value={String(c.duck && c.duck < 1 ? c.duck : 1)} onChange={(e) => { const v = Number(e.target.value); patchSel({ duck: v < 1 ? v : undefined }, true); }}><option value="1">关</option><option value="0.4">人声时降到 40%</option><option value="0.25">人声时降到 25%</option><option value="0.1">人声时降到 10%</option></select>) : null}
            </>) : null}
            {activeTab === "color" && vis ? sec("调色", <>
              {field("亮度", Number(c.color?.b ?? 100), (v) => patchSel({ color: { ...(c.color || {}), b: v } }), { min: 0, max: 200, step: 5, unit: "%", key: "col-b" })}
              {field("对比", Number(c.color?.c ?? 100), (v) => patchSel({ color: { ...(c.color || {}), c: v } }), { min: 0, max: 200, step: 5, unit: "%", key: "col-c" })}
              {field("饱和", Number(c.color?.s ?? 100), (v) => patchSel({ color: { ...(c.color || {}), s: v } }), { min: 0, max: 300, step: 5, unit: "%", key: "col-s" })}
            </>, c.color ? <button className="tle-mini" data-tl="col-reset" title="恢复原色" onClick={() => patchSel({ color: undefined }, true)}><Icon name="undo" size="xs" /></button> : null) : null}
            {activeTab === "speed" ? (c.mediaKind === "image"
              ? sec("变速", field("显示时长", Math.round(lenOf(c) * 10) / 10, (v) => patchSel({ inPoint: 0, outPoint: Math.max(0.1, v) }), { min: 0.1, max: 600, step: 0.5, unit: "秒", key: "imgdur" }))
              : sec("变速", row("变速", <select className="tle-sel" data-tl="speed" value={String(curK)} onChange={(e) => patchSel({ speed: Number(e.target.value) }, true)}>{extra}{SPEEDS.map((v) => <option key={v} value={String(v)}>{v === 1 ? "1×（原速）" : v + "×"}</option>)}</select>))) : null}
          </>;
        })()}
        <div className="tle-side-acts">
          {c.sourceNodeId && !orphan ? <button className="pill" data-tl="locate" onClick={() => locate(c.id)}><Icon name="fit" size="xs" />定位源节点</button> : null}
          {vis ? <button className="pill" data-tl="layer" onClick={() => toggleLayer(c)}><Icon name="layers" size="xs" />{tr === "overlay" ? "移回主画面" : "改成画中画"}</button> : null}
          {delBtn}
        </div>
      </>;
    }
    return <>
      <div className="tle-side-hd"><span className="tle-kind">项目</span><b>{node.text || "剪辑时间线"}</b><span className="tle-dim tnum">{visualCount} 段 · {fmtTC(total)} · {out.width}×{out.height}</span></div>
      {sec("预览与字幕", <>
        {row("预览", seg(fit, [["contain", "留黑边"], ["cover", "铺满裁切"]], (v) => setMeta({ tlFit: v }), "fit"))}
        {subStyleRows}
      </>)}
      {sec("怎么剪", <ol className="tle-guide">
        <li><b>添加素材</b>点左上角「添加素材」，或把画布上的节点直接拖到时间线里</li>
        <li><b>排顺序、修剪</b>拖动片段换位置；拖片段左右两端改长短</li>
        <li><b>切开</b>播放头停在要切的地方，按 C 或点下方剪刀</li>
        <li><b>调整片段</b>点一下片段，这里会出现重拍、音量、变速、转场、画面和调色</li>
        <li><b>导出</b>右上角「导出」按平台出片，或「导出到画布」</li>
      </ol>)}
      {sec("快捷键", <div className="tle-keys">{([["空格", "播放 / 暂停"], ["C", "切开"], ["D", "复制"], ["Delete", "删除"], ["Q / E", "剪掉左 / 右"], ["← →", "逐帧"], ["I / O", "入点 / 出点"], [IS_MAC ? "⌘Z" : "Ctrl+Z", "撤销"]] as Array<[string, string]>).map(([k, v]) => <span key={k}><kbd>{k}</kbd>{v}</span>)}</div>)}
    </>;
  })();

  /**
   * 建议轨按区间分行：from 升序依次找第一行放得下的位置（和那行已占区间不重叠），放不下就换行。
   * 行数上限按模式：节点内嵌 2 行、弹窗剪辑 3 行；再按「预览不得低于 240px」压低行数（最低 1 行）。
   * 轨道高 = 4 + 36 × 行数；放不下的收进最后一行的「+N 更多」聚合卡，点开逐条处理。
   */
  const ROW_H = 36; const PREVIEW_MIN = 240;
  const modeMax = full && !dock ? 3 : 2;
  // 预览(r) = availH - 4 - 36r ≥ 240 → r ≤ (availH - 244) / 36；还没量到就先按模式上限
  const MAX_ROWS = availH ? Math.max(1, Math.min(modeMax, Math.floor((availH - PREVIEW_MIN - 4) / ROW_H))) : modeMax;
  const sugLayout = useMemo(() => {
    const used: Array<Array<{ left: number; right: number }>> = [];
    const placed: Array<{ s: Sug; x: number; w: number; row: number }> = [];
    const overflow: Sug[] = [];
    for (const s of [...pend].sort((a, b) => a.from - b.from)) {
      // 宽度跟着区间走（最窄 132）：卡片比实际区间宽，视觉上就是在撒谎
      const w = Math.max(132, Math.max(0, s.to - s.from) * pps);
      const x = Math.max(0, s.from) * pps;
      let row = -1;
      for (let r = 0; r < MAX_ROWS; r += 1) {
        const list = used[r];
        if (!list || !list.some((o) => x < o.right - 0.5 && x + w > o.left + 0.5)) { row = r; break; }
      }
      if (row < 0) { overflow.push(s); continue; }
      (used[row] = used[row] || []).push({ left: x, right: x + w });
      placed.push({ s, x, w, row });
    }
    const rows = placed.reduce((m, c) => Math.max(m, c.row + 1), 0);
    let more: { n: number; x: number; row: number } | null = null;
    if (overflow.length) {
      const row = Math.max(0, rows - 1);
      const right = placed.filter((c) => c.row === row).reduce((m, c) => Math.max(m, c.x + c.w), 0);
      more = { n: overflow.length, x: right + 8, row };
    }
    return { placed, overflow, rows, more, h: placed.length ? 4 + ROW_H * rows : 0 };
  }, [pend, pps, MAX_ROWS]);
  // 量「预览 + 建议轨」的可用高度（建议轨长高的那部分是从预览里让出来的，这个和恒定）：
  // 行数上限靠它压，节点尺寸 / 全屏切换变了会跟着更新
  useLayoutEffect(() => {
    const m = mon.current; if (!m) return;
    const lane = lanes.current?.querySelector<HTMLElement>(".tle-track.k-sug");
    const base = m.offsetHeight + (lane ? lane.offsetHeight + 4 : 0);
    if (base > 0 && Math.abs(base - availH) > 0.5) setAvailH(base);
  });
  // 放不下的建议都处理完了：浮层自动收起
  useEffect(() => { if (more && !sugLayout.overflow.length) setMore(null); }, [more, sugLayout.overflow.length]);
  const moreView = more && typeof document !== "undefined" ? createPortal(
    <div className="tle-sug-more-pop" style={{ left: more.x, top: more.y }} role="dialog" aria-label="还有建议待处理" onPointerDown={(e) => e.stopPropagation()}>
      <div className="tle-sug-more-h">还有 {sugLayout.overflow.length} 条建议</div>
      {sugLayout.overflow.map((s) => (
        <div className="tle-sug-more-row" key={s.id}>
          <span className="tle-sug-i" aria-hidden="true"><Icon name={SUG_ICON[s.kind]} size="xs" /></span>
          <span className="tle-sug-more-t"><b>{s.label}</b><em className="tnum">{fmtHMS(s.from)}–{fmtHMS(s.to)}</em></span>
          <button className="tle-sug-a yes" aria-label="采纳建议" title="采纳建议" onClick={() => void resolveSug(s, true)}><Icon name="check" size="xs" /></button>
          <button className="tle-sug-a no" aria-label="忽略建议" title="忽略建议" onClick={() => void resolveSug(s, false)}><Icon name="x" size="xs" /></button>
        </div>
      ))}
    </div>,
    (document.querySelector(".cn-root") as HTMLElement | null) || document.body,
  ) : null;
  // 自动收纳：只有真正带声音的主轨视频才显示「原声」轨（用波形解码结果判断，glasses.mp4 这类无声视频不长期占一条空轨）
  // 探测全部不同的主轨视频 URL（不再只探测前 16 个）；每个 URL 独立重试，失败不会永久拉黑
  const mainVideoUrls = useMemo(() => Array.from(new Set(clips.filter((c) => trackOf(c) === "video" && c.mediaKind === "video" && c.url).map((c) => c.url as string))), [clips]);
  const mainVideoKey = mainVideoUrls.join("\n");
  const [audioInfo, setAudioInfo] = useState<Record<string, boolean>>({});
  const audioKnown = useRef<Record<string, boolean>>({});
  useEffect(() => {
    const urls = mainVideoKey ? mainVideoKey.split("\n") : [];
    let cancelled = false;
    const timers: number[] = [];
    // 单个 URL：失败按退避重试（最多 8 次，总等待约 5 秒）；只要组件还挂着且 URL 仍在列表中就会继续尝试。
    // 旧 effect 清理只会取消自己的定时器，不会把 URL 写进「已探测失败」黑名单；重新进入/刷新/快速切换都会重新探测。
    const probeOne = async (url: string, attempt: number): Promise<void> => {
      if (cancelled || audioKnown.current[url]) return;
      let ok = false;
      try {
        const u = await resolveMediaUrl(store.backend, url);
        const pk = await peaksOf(u || url);
        ok = !!pk;
      } catch { ok = false; }
      if (cancelled) return;
      if (ok) {
        audioKnown.current[url] = true;
        setAudioInfo((prev) => (prev[url] ? prev : { ...prev, [url]: true }));
        return;
      }
      if (attempt + 1 <= 8) {
        const tid = window.setTimeout(() => { void probeOne(url, attempt + 1); }, Math.min(2000, 150 * 2 ** attempt));
        timers.push(tid);
      }
    };
    // 最多 3 个 URL 并发探测，避免一次解码几十个视频把主线程/音频解码器打满
    let active = 0; let idx = 0;
    const pump = () => {
      while (!cancelled && active < 3 && idx < urls.length) {
        const url = urls[idx++];
        if (audioKnown.current[url]) continue;
        active += 1;
        void probeOne(url, 0).finally(() => { active -= 1; pump(); });
      }
    };
    pump();
    return () => { cancelled = true; timers.forEach((id) => window.clearTimeout(id)); };
  }, [mainVideoKey, store]);
  const hasRealAudio = clips.some((c) => trackOf(c) === "video" && c.mediaKind === "video" && c.url && audioInfo[c.url] === true);
  const hasVideoAudio = hidden.vaudio || hasRealAudio;
  const draggedClip = drag && clips.find((c) => c.id === drag.id);
  const rowH = (tr: Track | "vaudio", d: number) => {
    if (resizeTrack?.tr === tr) return resizeTrack.h;
    const got = Number(meta.tlTrackH?.[tr]);
    return Number.isFinite(got) && got > 0 ? got : d;
  };
  const showAllTracks = !!meta.tlShowAll; const keepTracks = meta.tlTrackShow || {};
  /** 空轨自动收纳：主轨始终显示；其余轨道有内容、用户明确保留或「展开全部轨道」时才占一行 */
  const hasTrack = (t: Track | "vaudio") => {
    if (t === "video") return true;
    if (t === "vaudio") return hasVideoAudio;
    return clips.some((c) => trackOf(c) === t);
  };
  const visibleTrack = (t: Track | "vaudio") => showAllTracks || !!keepTracks[t] || hasTrack(t);
  const keepTrack = (t: Track | "vaudio") => { if (!keepTracks[t]) setMetaLive({ tlTrackShow: { ...keepTracks, [t]: true } }); };
  const trackRows: Array<{ t: Track | "vaudio"; label: string; icon: IconName; h: number; addTip?: string }> = [
    { t: "video", label: "画面", icon: "video", h: rowH("video", quick ? 40 : full && !dock ? 58 : 46), addTip: "添加视频 / 图片" },
    ...(visibleTrack("vaudio") ? [{ t: "vaudio" as const, label: "原声", icon: "mic" as const, h: rowH("vaudio", quick ? 20 : 24) }] : []),
    ...(visibleTrack("overlay") ? [{ t: "overlay" as const, label: "画中画", icon: "layers" as const, h: rowH("overlay", quick ? 28 : full && !dock ? 40 : 34), addTip: "添加画中画" }] : []),
    ...(visibleTrack("audio") ? [{ t: "audio" as const, label: "音频", icon: "volume" as const, h: rowH("audio", quick ? 28 : full && !dock ? 40 : 34), addTip: "添加配乐 / 配音" }] : []),
    ...(visibleTrack("text") ? [{ t: "text" as const, label: "文字", icon: "edit" as const, h: rowH("text", quick ? 24 : full && !dock ? 30 : 28), addTip: "在播放头处添加文字" }] : []),
    ...(visibleTrack("subtitle") ? [{ t: "subtitle" as const, label: "字幕", icon: "text" as const, h: rowH("subtitle", quick ? 22 : full && !dock ? 28 : 26), addTip: "在播放头处加字幕" }] : []),
    ...(visibleTrack("color") ? [{ t: "color" as const, label: "调色", icon: "palette" as const, h: rowH("color", quick ? 22 : full && !dock ? 28 : 26), addTip: "在播放头处添加调色片段" }] : []),
  ];
  /** 底部工具栏「轨道显示」菜单：展开全部轨道 / 逐个保留空轨（用户明确保留的空轨写入数据，刷新后仍在） */
  const TRACK_MENU: Array<[Track | "vaudio", string]> = [["vaudio", "原声"], ["overlay", "画中画"], ["audio", "音频"], ["text", "文字"], ["subtitle", "字幕"], ["color", "调色"]];
  const tracksMenu = (e: React.MouseEvent) => openPop(e.currentTarget as HTMLElement, (close) => <div className="tle-menu tle-tracksmenu" data-tl-tracksmenu>
    <div className="mh">轨道显示</div>
    <button className="mi" data-trackopt="all" onClick={() => { close(); setMeta({ tlShowAll: !showAllTracks }); }}><span className="ic"><Icon name={showAllTracks ? "check" : "x"} size="s" /></span><span className="tle-mi-t">展开全部轨道<span className="d">同时显示画面 / 原声 / 画中画 / 音频 / 文字 / 字幕</span></span><span className="k">{showAllTracks ? "已展开" : "自动收纳"}</span></button>
    {TRACK_MENU.map(([tr, label]) => <button key={tr} className="mi" data-trackopt={tr} aria-pressed={!!keepTracks[tr]} onClick={() => { close(); setMeta({ tlShowAll: false, tlTrackShow: { ...keepTracks, [tr]: !keepTracks[tr] } }); }}><span className="ic"><Icon name={keepTracks[tr] ? "check" : "x"} size="s" /></span><span className="tle-mi-t">{label}轨{keepTracks[tr] ? "保留显示" : "自动收纳"}<span className="d">{keepTracks[tr] ? "没有素材也保留这一行" : "添加对应素材时自动出现"}</span></span></button>)}
    <div className="tle-menu-foot">空轨道默认收起；添加对应类型素材时自动出现，你手动保留的空轨会记住。</div>
  </div>, "up");
  const addTo = (tr: Track | "vaudio", el: HTMLElement) => {
    if (tr !== "video" && tr !== "vaudio" && !keepTracks[tr]) keepTrack(tr);
    if (tr === "subtitle") { addSub(); return; }
    if (tr === "text") { addText(); return; }
    if (tr === "color") { addColorClip("调色片段", {}); return; }
    if (tr === "video") { openPop(el, () => <div className="tle-menu"><div className="mh">添加到画面轨</div>
      {ADD_KINDS.filter((x) => x.k === "video" || x.k === "image").map((x) => <button key={x.k} className="mi" data-add={x.k} onClick={(ev) => addMenu({ currentTarget: ev.currentTarget }, x.k)}><span className="ic"><Icon name={x.icon} size="s" /></span><span className="tle-mi-t">{x.label}<span className="d">{x.d}</span></span></button>)}
    </div>, "down"); return; }
    if (tr === "overlay" || tr === "audio") addMenu({ currentTarget: el }, tr);
  };

  const used = useMemo(() => new Set(clips.map((c) => c.url)), [clips]);
  const libMem = useRef<Record<string, import("./TimelineLibrary").LibMem>>({});
  const sourcePanel = (audio: boolean) => {
    const key = audio ? "audio" : "media";
    return <TimelineLibrary key={key} sources={sources} used={used}
      audio={audio} onAdd={addSource} onAsset={addAsset} upload={upload}
      mem={libMem.current[key]} onMem={(s) => { libMem.current[key] = s; }} />;
  };
  const editableVisual = selOne && isVisual(selOne) && !isLocked(selOne);
  const inspector = () => {
    if (!studio) return side;
    if (panel === "media") return sourcePanel(false);
    if (panel === "inspect") return side;
    if (panel === "caption") {
      const filteredSubs = SUBTITLE_PRESETS.filter((p) => subCat === "all" || p.category === subCat);
      return <div className="tle-panel-stack" data-tl-caption-panel>
        <div className="tle-subtabs" role="tablist" aria-label="字幕分区">
          <button type="button" role="tab" aria-selected={subTab === "sub"} data-subtab="sub" className={subTab === "sub" ? "on" : ""} onClick={() => setSubTab("sub")}>字幕</button>
          <button type="button" role="tab" aria-selected={subTab === "style"} data-subtab="style" className={subTab === "style" ? "on" : ""} onClick={() => setSubTab("style")}>样式</button>
        </div>
        {subTab === "sub" ? <>
          <div className="tle-kv-row">
            <span>语言</span>
            <select className="tle-sel" data-tl="sub-lang" aria-label="字幕语言" value={subStyle.lang || "auto"} onChange={(e) => setMeta({ tlSub: { ...subStyle, lang: e.target.value } })}>
              {SUBTITLE_LANGS.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
            </select>
          </div>
          <div className="tle-kv-row">
            <span>双语字幕</span>
            <button type="button" role="switch" aria-checked={!!subStyle.bilingual} data-tl="sub-bilingual" className={"tle-switch" + (subStyle.bilingual ? " on" : "")}
              onClick={() => setMeta({ tlSub: { ...subStyle, bilingual: !subStyle.bilingual } })}><i /></button>
          </div>
          {subStyle.bilingual ? <div className="tle-kv-row">
            <span>译文语言</span>
            <select className="tle-sel" data-tl="sub-bilingual-lang" value={subStyle.bilingualLang || "en"} onChange={(e) => setMeta({ tlSub: { ...subStyle, bilingualLang: e.target.value } })}>
              {BILINGUAL_TARGETS.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
            </select>
          </div> : null}
          <div className="tle-cats" role="tablist" aria-label="字幕样式分类">
            {([["all", "全部"], ["basic", "基础"], ["film", "影视风格"], ["life", "生活种草"]] as Array<[SubCategory, string]>).map(([k2, lb]) =>
              <button key={k2} type="button" role="tab" aria-selected={subCat === k2} className={subCat === k2 ? "on" : ""} onClick={() => setSubCat(k2)}>{lb}</button>)}
          </div>
          <div className="tle-style-grid" data-tl="sub-presets">
            {filteredSubs.map((p) => {
              const active = (subStyle.preset || "default") === p.id;
              return <button key={p.id} type="button" className={"tle-style-card" + (active ? " on" : "")} data-sub-preset={p.id} aria-pressed={active}
                style={{ background: p.previewBg }}
                onClick={() => setMeta({ tlSub: { ...subStyle, preset: p.id, color: undefined, strokeColor: undefined, strokeWidth: undefined, bgColor: undefined, bgAlpha: undefined } })}>
                <span className="tle-style-sample" style={{
                  fontFamily: p.fontFamily, fontWeight: p.fontWeight, color: p.color,
                  fontStyle: p.italic ? "italic" : "normal",
                  letterSpacing: p.letterSpacing ? `${p.letterSpacing}em` : undefined,
                  background: p.bgColor ? p.bgColor : undefined,
                  padding: p.bgColor ? "2px 8px" : undefined,
                  borderRadius: p.bgColor ? "6px" : undefined,
                  textShadow: p.strokeColor ? `0 0 2px ${p.strokeColor}, 0 1px 4px rgba(0,0,0,.7)` : "0 1px 4px rgba(0,0,0,.75)",
                }}>{p.label}</span>
              </button>;
            })}
          </div>
          <div className="tle-side-acts">
            <button className="pill strong" data-tl="gen-sub" disabled={!total || !!busy || !!locked.subtitle} onClick={() => void aiSubs()}><Icon name="sparkle" size="xs" />生成字幕</button>
            <button className="pill" data-tl="add-sub" onClick={addSub}><Icon name="plus" size="xs" />添加字幕</button>
            {tracks.subtitle.length ? <button className="pill" data-tl="translate-subs" disabled={!!busy || !!locked.subtitle} onClick={() => void translateExistingSubs()}>翻译双语</button> : null}
          </div>
          {selOne?.type === "subtitle" ? side : null}
          {tracks.subtitle.map((p) => <button key={p.clip.id} className="tle-sub-row" onClick={() => { setSel(new Set([p.clip.id])); seekNow(p.start); }}>
            <time>{fmtTC(p.start, fps)}</time>{p.clip.text}{p.clip.text2 ? <span className="tle-sub-t2"> · {p.clip.text2}</span> : null}</button>)}
        </> : <>
          {sec("字幕样式（整轨生效）", <>
            {subStyleRows}
            {row("文字颜色", <input type="color" className="tle-color" data-tl="sub-color" value={subStyle.color || "#ffffff"} onChange={(e) => setMeta({ tlSub: { ...subStyle, color: e.target.value } })} />)}
            {row("描边颜色", <input type="color" className="tle-color" data-tl="sub-stroke-color" value={subStyle.strokeColor || "#000000"} onChange={(e) => setMeta({ tlSub: { ...subStyle, strokeColor: e.target.value } })} />)}
            {field("描边宽度", Number(subStyle.strokeWidth ?? 4), (v) => setMeta({ tlSub: { ...subStyle, strokeWidth: v } }), { min: 0, max: 16, step: 0.5, key: "sub-stroke-w" })}
            {row("底框颜色", <input type="color" className="tle-color" data-tl="sub-bg-color" value={subStyle.bgColor || "#000000"} onChange={(e) => setMeta({ tlSub: { ...subStyle, bgColor: e.target.value } })} />)}
            {field("底框透明", Number(subStyle.bgAlpha ?? 0), (v) => setMeta({ tlSub: { ...subStyle, bgAlpha: v } }), { min: 0, max: 100, step: 5, unit: "%", key: "sub-bg-a" })}
            <div className="tle-side-acts">
              <button className="pill" onClick={() => setMeta({ tlSub: { size: "m", pos: "bottom", preset: subStyle.preset || "default", lang: subStyle.lang, bilingual: subStyle.bilingual, bilingualLang: subStyle.bilingualLang } })}>恢复预设样式</button>
            </div>
          </>)}
          {selOne?.type === "subtitle" ? side : null}
        </>}
      </div>;
    }
    if (panel === "sound") return <>
      <div className="tle-subtabs tle-audio-tabs">
        <button type="button" className={audioTab === "lib" ? "on" : ""} aria-pressed={audioTab === "lib"} onClick={() => setAudioTab("lib")}>音频素材</button>
        <button type="button" className={audioTab === "music" ? "on" : ""} aria-pressed={audioTab === "music"} onClick={() => setAudioTab("music")}>智能配乐</button>
      </div>
      {audioTab === "lib" ? <>
        {selOne && selOne.type !== "text" && selOne.type !== "subtitle" && selOne.mediaKind !== "image" && !isLocked(selOne) &&
          sec("选中片段", <>
            {field("音量", Math.round(volOf(selOne) * 100), (v) => patchSel({ volume: v / 100 }), { min: 0, max: 200, step: 5, unit: "%", key: "lib-volume" })}
            {field("淡入", Math.round(fadeOf(selOne).in * 10) / 10, (v) => patchSel({ fadeIn: Math.round(v * 1000) }), { min: 0, max: 5, step: 0.1, unit: "秒", key: "lib-fadein" })}
            {field("淡出", Math.round(fadeOf(selOne).out * 10) / 10, (v) => patchSel({ fadeOut: Math.round(v * 1000) }), { min: 0, max: 5, step: 0.1, unit: "秒", key: "lib-fadeout" })}
          </>)}
        {sourcePanel(true)}
      </> : <div className="tle-panel-stack tle-music-panel" data-tl-music-panel>
        <div className="tle-seg tle-music-seg" role="tablist" aria-label="智能配乐分区">
          <button type="button" role="tab" aria-selected={musicSubTab === "gen"} className={musicSubTab === "gen" ? "on" : ""} onClick={() => setMusicSubTab("gen")}>生成配乐</button>
          <button type="button" role="tab" aria-selected={musicSubTab === "history"} className={musicSubTab === "history" ? "on" : ""} onClick={() => setMusicSubTab("history")}>生成历史{musicHistory.length ? ` (${musicHistory.length})` : ""}</button>
        </div>
        {musicSubTab === "gen" ? <>
          <div className="tle-music-hero">
            <span className="tle-music-ic"><Icon name="audio" size="s" /></span>
            <b>为视频配乐</b>
            <p className="tle-note">分析视频内容和节奏，自动生成合适配乐并开启人声自动压低</p>
          </div>
          <div className="tle-kv-row">
            <span>配乐对象</span>
            <select className="tle-sel" data-tl="music-scope" value={musicScope} onChange={(e) => setMusicScope(e.target.value as "entire" | "selected")}>
              <option value="entire">整个时间轴</option>
              <option value="selected" disabled={!selPlaced}>当前选中片段</option>
            </select>
          </div>
          <div className="tle-cats" role="group" aria-label="配乐风格">
            {["电影史诗", "轻快 Vlog", "悬疑紧张", "国风古韵", "电商节奏", "温暖抒情"].map((st) =>
              <button key={st} type="button" className={musicStyle === st ? "on" : ""} onClick={() => setMusicStyle(st)}>{st}</button>)}
          </div>
          <textarea className="tle-ta tle-music-ta" data-tl="music-mood" rows={3} value={musicMood} placeholder="补充配乐情绪或乐器要求（可选），例如：钢琴渐入，高潮弦乐推进"
            onChange={(e) => setMusicMood(e.target.value)} />
          <div className="tle-side-acts tle-music-acts">
            <button type="button" className="pill strong tle-music-cta" data-tl="gen-music" disabled={!total || !!busy} onClick={() => void generateSmartMusic()}>
              <Icon name="sparkle" size="xs" />开始分析并生成
            </button>
          </div>
        </> : <>
          {musicHistory.length ? <div className="tle-music-list">
            {musicHistory.map((item) => <div key={item.id} className="tle-music-item" data-music-item={item.id}>
              <div className="tle-music-item-hd">
                <b>{item.title}</b>
                <span className="tle-dim">{item.style}</span>
              </div>
              <p className="tle-music-prompt">{item.prompt}</p>
              <audio controls preload="none" src={item.url} className="tle-music-audio" />
              <div className="tle-side-acts">
                <button type="button" className="pill strong" onClick={() => addMusicClipToTrack(item, musicScope)}><Icon name="plus" size="xs" />加入音频轨</button>
                <button type="button" className="pill" onClick={() => setMeta({ tlMusicHistory: musicHistory.filter((x) => x.id !== item.id) })}>删除</button>
              </div>
            </div>)}
          </div> : <div className="tle-lib-empty"><Icon name="audio" /><span>暂无生成历史，切到「生成配乐」开始分析生成</span></div>}
        </>}
      </div>}
    </>;
    if (panel === "text") {
      const filteredTexts = TEXT_PRESETS.filter((p) => textCat === "all" || p.category === textCat);
      return <div className="tle-panel-stack" data-tl-text-panel>
        <div className="tle-subtabs" role="tablist" aria-label="文本分区">
          <button type="button" role="tab" aria-selected={textTab === "preset"} data-texttab="preset" className={textTab === "preset" ? "on" : ""} onClick={() => setTextTab("preset")}>文字预设</button>
          <button type="button" role="tab" aria-selected={textTab === "style"} data-texttab="style" className={textTab === "style" ? "on" : ""} disabled={selOne?.type !== "text"} onClick={() => setTextTab("style")}>样式</button>
        </div>
        {textTab === "preset" ? <>
          <div className="tle-cats" role="tablist" aria-label="文字预设分类">
            {([["all", "全部"], ["basic", "基础"], ["card", "影视字卡"]] as Array<[TextCategory, string]>).map(([k2, lb]) =>
              <button key={k2} type="button" role="tab" aria-selected={textCat === k2} className={textCat === k2 ? "on" : ""} onClick={() => setTextCat(k2)}>{lb}</button>)}
          </div>
          <div className="tle-style-grid" data-tl="text-presets">
            {filteredTexts.map((p) => {
              const active = (selOne?.type === "text" ? selOne.textPreset : textPreset) === p.id;
              return <button key={p.id} type="button" className={"tle-style-card" + (active ? " on" : "")} data-text-preset={p.id} aria-pressed={active}
                onClick={() => applyTextPreset(p.id)}>
                <span className="tle-style-sample" style={{
                  fontFamily: p.patch.fontFamily, fontWeight: p.patch.fontWeight, color: p.patch.textColor,
                  letterSpacing: p.patch.letterSpacing ? `${p.patch.letterSpacing}em` : undefined,
                  background: p.patch.bgAlpha ? p.patch.bgColor : undefined,
                  padding: p.patch.bgAlpha ? "2px 8px" : undefined,
                  borderRadius: p.patch.bgAlpha ? "6px" : undefined,
                  textShadow: p.patch.strokeWidth ? `0 0 2px ${p.patch.strokeColor || "#000"}` : "0 1px 4px rgba(0,0,0,.6)",
                }}>{p.label}</span>
              </button>;
            })}
          </div>
          <div className="tle-side-acts">
            <button className="pill strong" data-tl="add-text" onClick={() => addText()}><Icon name="plus" size="xs" />添加文字</button>
          </div>
          {selOne?.type === "text" ? side : null}
          {tracks.text.length ? tracks.text.map((p) => <button key={p.clip.id} className="tle-sub-row" data-text-row={p.clip.id} onClick={() => { setSel(new Set([p.clip.id])); seekNow(p.start); }}>
            <time>{fmtTC(p.start, fps)}</time>{p.clip.text}</button>) : <div className="tle-lib-empty"><Icon name="edit" /><span>点击上方预设卡片或「添加文字」在播放头处加入文字</span></div>}
        </> : (selOne?.type === "text" ? side : <div className="tle-lib-empty"><Icon name="edit" /><span>请先选中一条文字片段以调整样式</span></div>)}
      </div>;
    }
    if (panel === "settings") {
      const QUICK_RATIOS: Array<[string, number, number]> = [["21:9", 22, 10], ["16:9", 20, 12], ["4:3", 18, 14], ["1:1", 16, 16], ["3:4", 14, 18], ["9:16", 12, 20]];
      const isQuickRatio = QUICK_RATIOS.some(([r]) => r === ratio);
      const applyCustomRatio = (nw: string, nh: string) => {
        setCustomW(nw); setCustomH(nh);
        const a = Number(nw); const b = Number(nh);
        if (Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0 && a / b >= 0.1 && a / b <= 10) {
          setMeta({ ratio: `${Math.round(a * 100) / 100}:${Math.round(b * 100) / 100}` });
        }
      };
      return <>
        <div className="tle-panel-heading">全局设置</div>
        {sec("比例", <>
          <div className="tle-ratio-grid" data-tl="ratio-grid">
            {QUICK_RATIOS.map(([r, rw, rh]) => <button key={r} type="button" className={"tle-ratio-card" + (ratio === r && !customRatioOpen ? " on" : "")}
              data-ratio-card={r} aria-pressed={ratio === r && !customRatioOpen}
              onClick={() => { setCustomRatioOpen(false); setMeta({ ratio: r }); }}>
              <span className="tle-ratio-box" style={{ width: rw, height: rh }} aria-hidden="true" />
              <span>{r}</span>
            </button>)}
            <button type="button" className={"tle-ratio-card" + (customRatioOpen || !isQuickRatio ? " on" : "")}
              data-ratio-card="custom" aria-pressed={customRatioOpen || !isQuickRatio}
              onClick={() => { setCustomRatioOpen(true); const [a, b] = parseRatio(ratio); setCustomW(String(a)); setCustomH(String(b)); }}>
              <Icon name="settings" size="s" />
              <span>自定义</span>
            </button>
          </div>
          {(customRatioOpen || !isQuickRatio) ? <div className="tle-custom-ratio" data-tl="custom-ratio">
            <input type="number" className="tle-num tnum" data-tl="ratio-w" min={1} max={10000} step={1} aria-label="自定义宽比" value={customW} onChange={(e) => applyCustomRatio(e.target.value, customH)} />
            <span className="tle-dim">:</span>
            <input type="number" className="tle-num tnum" data-tl="ratio-h" min={1} max={10000} step={1} aria-label="自定义高比" value={customH} onChange={(e) => applyCustomRatio(customW, e.target.value)} />
            <select className="tle-sel" data-tl="ratio" aria-label="全部比例预设" value={(RATIOS as readonly string[]).includes(ratio) ? ratio : ""} onChange={(e) => { if (e.target.value) { setCustomRatioOpen(false); setMeta({ ratio: e.target.value }); } }}>
              <option value="">自定义（{ratio}）</option>
              {RATIOS.map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
          </div> : <select className="tle-sel tle-sr-ratio" data-tl="ratio" aria-label="全部画幅比例" value={ratio} onChange={(e) => setMeta({ ratio: e.target.value })}>
            {RATIOS.map((r) => <option key={r} value={r}>{r}</option>)}
          </select>}
        </>)}
        {sec("项目", <>
          {row("名称", <input className="tle-input" data-tl="project-name-input" value={node.text || ""} placeholder="剪辑预览"
            onFocus={() => store.snapshot()} onChange={(e) => store.updateNode(node.id, (n) => ({ ...n, text: e.target.value }))} />)}
          {row("分辨率", <select className="tle-sel" data-tl="res" value={explicitRes || "auto"} onChange={(e) => setMeta({ tlRes: e.target.value === "auto" ? undefined : e.target.value })}><option value="auto">跟随素材</option>{RESES.map((r) => <option key={r} value={r}>{r}</option>)}</select>)}
          {row("帧率", <select className="tle-sel" data-tl="fps" value={String(fps)} onChange={(e) => setMeta({ tlFps: normalizeFps(e.target.value) })}>{FPS_OPTIONS.map((f) => <option key={f} value={String(f)}>{f} fps</option>)}</select>)}
          {row("预览适配", seg(fit, [["contain", "留黑边"], ["cover", "铺满裁切"]], (v) => setMeta({ tlFit: v }), "fit"))}
        </>)}
        {sec("输出", <>
          <p className="tle-note">成片 {out.width}×{out.height} · {fps} fps{explicitRes ? "" : "（跟随素材）"} · 共 {visualCount} 段</p>
          <div className="tle-side-acts">
            <button className="pill strong" data-tl="settings-export" disabled={!total || !!busy} onClick={(e) => exportMenu(e)}><Icon name="download" size="xs" />导出成片</button>
            <button className="pill" data-tl="settings-canvas" disabled={!total || !!busy} onClick={() => void exportToCanvas()}><Icon name="upload" size="xs" />导出到画布</button>
          </div>
        </>)}
        {sec("保存", <p className="tle-note">{saving === "saving" ? "正在保存…" : saving === "error" ? "保存失败：检查网络后重试" : saving === "conflict" ? "版本冲突：请回画布合并保存" : "已保存到画布，所有编辑自动保存"}</p>)}
        {annots.length ? sec("画面标注", <div className="tle-annot-list">{annots.map((a, i) => <div key={a.id} className="tle-annot-row">
          <button className="tle-sub-row" onClick={() => seekNow(a.t)}><time>{fmtTC(a.t, fps)}</time>#{i + 1} {a.text || "（无文字）"}</button>
          <button className="tle-mini" aria-label="删除标注" onClick={() => delAnnot(a.id)}><Icon name="x" size="xs" /></button>
        </div>)}</div>) : null}
      </>;
    }
    if (panel === "smart") return <>
      <div className="tle-panel-actions">
        <button className="pill" data-tl="ai" onClick={aiMenu}><Icon name="sparkle" size="xs" />全部智能工具（拆镜头 / 去静音 / 自动字幕等）</button>
        {selOne ? <button className="pill" onClick={() => pickPanel("inspect")}><Icon name="layout" size="xs" />编辑选中片段属性</button> : null}
      </div>
      <button className="tle-feature" disabled={!total || !!busy} onClick={() => openSmart("rough")}><Icon name="scissors" />智能粗剪<small>识别切镜和停顿，试听后批量剪辑</small></button>
      <button className="tle-feature" disabled={!total || !!busy} onClick={() => openSmart("speech")}><Icon name="mic" />口播自动处理<small>转写字幕，筛选语气词和重复句</small></button>
      <button className="tle-feature" disabled={selOne?.mediaKind !== "video" || !canRetake(selOne)} onClick={() => selOne && openRetake(selOne)}><Icon name="camera" />多片段重拍<small>选中一条视频，分别描述最多五段改法</small></button>
    </>;
    if (panel === "color") {
      const colorEditable = !!(selOne && (isVisual(selOne) || selOne.type === "color") && !isLocked(selOne));
      return <TimelineColorPanel
        clip={selOne && (isVisual(selOne) || selOne.type === "color") ? selOne : null}
        available={colorEditable}
        canAddTrack={!locked.color && !hidden.color}
        onApply={(grade) => patchSel({ color: grade, ...(selOne?.type === "color" && grade?.presetName ? { title: grade.presetName } : {}) }, true)}
        onAddColorClip={(name, grade) => addColorClip(name, grade)}
        onToast={(msg) => store.toast(msg)}
      />;
    }
    const trans = panel === "transition";
    const available = editableVisual && (!trans || trackOf(selOne!) === "video");
    return <>
      <TimelinePresets transition={trans} available={!!available} clip={isVisual(selOne) ? selOne : null}
        previous={trans && selOne && trackOf(selOne) === "video" ? prevOf(clips, selOne.id) : null} apply={patch => patchSel(patch, true)} />
      {available && <button className="pill" onClick={() => pickPanel("inspect")}>调整详细参数<Icon name="right" size="xs" /></button>}
    </>;
  };
  const dropMedia = (e: React.DragEvent) => {
    e.preventDefault(); e.stopPropagation();
    const id = e.dataTransfer.getData(TIMELINE_MIME);
    const src = sources.find((n) => n.id === id);
    if (src) addSource(src, src.kind !== "audio" && !!(e.target as HTMLElement).closest('[data-track="overlay"]'));
    else if (e.dataTransfer.files.length) void importFiles(Array.from(e.dataTransfer.files));
  };

  /** 可视区域渲染：视野外（含 260px 缓冲）的片段不进 DOM，缩放时大量片段也不会整条重排 */
  // 连续缩放期间保持已挂载片段不增删（避免反复卸载/挂载缩略图与波形），停手后再按可视区域裁剪
  const inView = (p: Placed) => zoomBusy || (p.end * pps >= lanesX - 260 && p.start * pps <= lanesX + viewWidth + 260);
  const timelineLanes = <div className={"tle-lanes" + (!sugLayout.h && trackRows.length === 1 ? " tle-single" : "")} ref={lanes} data-tl="lanes" data-wheel="own" onWheel={onLanesWheel} onScroll={(e) => setLanesX(e.currentTarget.scrollLeft)} onPointerDown={(e) => { if (e.altKey || e.button === 1) startPan(e); }}>
      <div className="tle-inner" style={{ width: width + LAB }}>
        <div className="tle-ruler" data-tl="ruler" onPointerDown={scrub}>
          <span className="tle-ruler-lab tnum">{fps} FPS</span>
          {io ? <span className="tle-io" style={{ left: LAB + io.a * pps, width: Math.max(2, (io.b - io.a) * pps) }} /> : null}
          {marks.map((m) => <span key={m.t} className="tle-mark" data-mark={m.t} title={"标记 " + fmtTC(m.t) + "（点击跳到这里，右键删除）"} style={{ left: LAB + m.t * pps }} onPointerDown={(e) => { e.stopPropagation(); e.preventDefault(); seekNow(m.t); }} onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); delMark(m.t); }} />)}
          <span className="tle-minor" style={{ backgroundSize: (step * pps / 5) + "px 100%" }} />
          {ticks}
        </div>
        {sugLayout.h ? <div className="tle-track k-sug" data-track="sug" style={{ height: sugLayout.h }}>
          <span className="tle-lab">
            <span className="tle-lab-i" aria-hidden="true"><Icon name="sparkle" size="xs" /></span>
            <span className="tle-lab-n">建议</span>
            <span className="tle-lab-c tnum" data-tl="sug-count">{pend.length}</span>
            <span className="tle-sug-batch">
              <button className="tle-sb" data-tl="sug-accept-all" title={"全部采纳（" + pend.length + " 条）"} aria-label={"全部采纳 " + pend.length + " 条建议"}
                onPointerDown={stopOnControl} onClick={(e) => { e.stopPropagation(); void resolveAll(true); }}><Icon name="check" size="xs" /></button>
              <button className="tle-sb" data-tl="sug-ignore-all" title={"全部忽略（" + pend.length + " 条）"} aria-label={"全部忽略 " + pend.length + " 条建议"}
                onPointerDown={stopOnControl} onClick={(e) => { e.stopPropagation(); void resolveAll(false); }}><Icon name="x" size="xs" /></button>
            </span>
          </span>
          {sugLayout.placed.map(({ s, x, w, row }) => <SugCard key={s.id} s={s} left={LAB + x} top={2 + ROW_H * row} width={w}
            onAccept={() => void resolveSug(s, true)} onIgnore={() => void resolveSug(s, false)} onSeek={() => seekNow(s.from)} onMove={(d) => focusSug(s.id, d)} />)}
          {sugLayout.more ? <button type="button" className="tle-sug more" data-sug-more aria-label={"还有 " + sugLayout.more.n + " 条建议，展开逐条处理"} title={"还有 " + sugLayout.more.n + " 条建议"}
            style={{ left: LAB + sugLayout.more.x, top: 2 + ROW_H * sugLayout.more.row, width: 92 }}
            onPointerDown={stopOnControl} onClick={(e) => { e.stopPropagation(); toggleMore(e.currentTarget); }}>+{sugLayout.more.n} 更多</button> : null}
        </div> : null}
        {trackRows.map((tr) => {
          const real = tr.t !== "vaudio" ? (tr.t as Track) : null;
          const off = trackHidden(tr.t);
          return <div key={tr.t} className={"tle-track k-" + tr.t + (off ? " off" : "") + (real && locked[real] ? " locked" : "")} style={{ height: tr.h }} data-track={tr.t} onPointerDown={(e) => { if (e.target === e.currentTarget) laneDown(e); }}>
            <span className="tle-lab">
              <span className="tle-lab-i" aria-hidden="true"><Icon name={tr.icon} size="xs" /></span>
              <button className={"tle-tb" + (off ? " off" : "")} data-tl={"track-" + tr.t} title={tr.t === "audio" || tr.t === "vaudio" ? (off ? "取消静音这条轨" : "静音这条轨") : (off ? "显示这条轨" : "隐藏这条轨")} onPointerDown={stopOnControl} onClick={(e) => { e.stopPropagation(); toggleTrack(tr.t); }}>
                <Icon name={tr.t === "audio" || tr.t === "vaudio" ? (off ? "mute" : "volume") : (off ? "eyeoff" : "eye")} size="xs" />
              </button>
              <span className="tle-lab-n">{tr.label}</span>
              {tr.addTip ? <button className="tle-tb add" data-tl={"track-add-" + tr.t} title={tr.addTip} onPointerDown={stopOnControl} onClick={(e) => { e.stopPropagation(); addTo(tr.t, e.currentTarget); }}><Icon name="plus" size="xs" /></button> : null}
              {real ? <button className={"tle-tb lk" + (locked[real] ? " on" : "")} data-tl={"lock-" + tr.t} title={locked[real] ? "解锁这条轨" : "锁定这条轨（不能拖动 / 修剪 / 删除）"} onPointerDown={stopOnControl} onClick={(e) => { e.stopPropagation(); toggleLock(real); }}><Icon name="shield" size="xs" /></button> : null}
              <span className="tle-track-resize" data-tl={"trackh-" + tr.t} title="上下拖动调整这条轨道的高度" onPointerDown={(e) => startTrackResize(e, tr.t, tr.h)} />
            </span>
            {zoomBusy && zoomBase > 0
              ? <div className="tle-zlayer" style={{ left: LAB, width: Math.max(1, zoomBase * (width / Math.max(0.001, pps))), transform: `scaleX(${pps / zoomBase})`, transformOrigin: "0 0" }}>
                  {(tr.t === "vaudio" ? tracks.video.filter((p) => p.clip.mediaKind === "video" && p.clip.url) : (tracks[tr.t as Track] || [])).map((p) => <span key={p.clip.id} className={"tle-zbar k-" + tr.t + (sel.has(p.clip.id) ? " on" : "")} style={{ left: Math.max(0, p.start * zoomBase), width: Math.max(2, (p.end - p.start) * zoomBase) }} />)}
                </div>
              : tr.t === "vaudio"
              ? tracks.video.filter((p) => p.clip.mediaKind === "video" && p.clip.url && inView(p)).map((p) => <VoiceBlock key={p.clip.id} p={p} pps={pps} selected={sel.has(p.clip.id)} off={off} wave={wave}
                paused={zoomBusy || !!drag} onDown={(e) => { e.stopPropagation(); if (e.button === 2) return; e.preventDefault(); pick(e, p.clip.id); focus(); }} onMenu={clipMenu} />)
              : tracks[tr.t as Track].map((p, i, all) => ({ p, i, all })).filter(({ p }) => inView(p)).map(({ p, i, all }) => <ClipBlock key={p.clip.id} p={p} prev={all[i - 1]?.clip} pps={pps} selected={sel.has(p.clip.id)} wave={wave}
                paused={zoomBusy || !!drag}
                dx={drag && drag.ids.has(p.clip.id) && drag.mode === "move" && draggedClip && tr.t === trackOf(draggedClip) ? drag.dt * pps : 0} onDown={onClipDown} onMenu={onClipMenu} />)}
          </div>;
        })}
        {!clips.length && <div className="tle-lanes-empty"><button onPointerDown={stop} onClick={upload}><Icon name="video" size="s" />拖入素材，或点击上传</button></div>}
        {drag?.snap != null ? <span className="tle-snap" style={{ left: LAB + drag.snap * pps }} /> : null}
        {box ? <span className="tle-marq" style={{ left: box.x, top: box.y, width: box.w, height: box.h }} /> : null}
        {marks.filter((m) => m.t * pps >= lanesX).map((m) => <span key={"ml" + m.t} className="tle-markline" style={{ left: LAB + m.t * pps }} />)}
        {t * pps >= lanesX - 1 ? <span className="tle-head" style={{ left: LAB + t * pps }}>{(studio || quick) && <time className="tnum">{fmtTC(t)}</time>}</span> : null}
      </div>
    </div>;

  /* 不再整块吞掉 pointerdown：编辑器里各控件（片段、标尺、按钮、输入框）自己会 stopPropagation，
     其余空白处交给画布，按住就能拖整个节点——以前只有标题栏能拖 */
  const editing = !!full;
  const inlinePreview = !full;
  const annotVisible = annots.filter((a) => Math.abs(a.t - t) < 0.6 || a.id === activeAnnot);
  const clampZoom = monZoom !== 100;
  return <div className={"tle" + (quick ? " tle-canvas-preview" : "") + (!full && !quick ? " tle-inline-node tle-canvas-preview" : "") + (full ? " full" : "") + (studio ? " tle-studio" : "") + (w < h ? " tle-portrait" : "") + (!clips.length ? " tle-blank" : "") + (resizing ? " tle-resizing" : "") + (zoomBusy ? " tle-zooming" : "")} ref={root}
    onDragOver={(e) => { e.stopPropagation(); e.preventDefault(); e.dataTransfer.dropEffect = "copy"; }} onDrop={dropMedia} data-act="timeline" data-drag={full ? undefined : ""} tabIndex={0} onWheel={stop} onKeyDown={onKey}
    onDoubleClick={(e) => { stop(e); if (!full && !(e.target as HTMLElement).closest("button,input,select,textarea,.tle-clip,.tle-ruler,.tle-side,.tle-va,.tle-hint")) { if (onQuick && !quick) onQuick(); else onFull?.(true); } }}>
    <input type="file" hidden multiple ref={fileInput} accept="audio/*,video/*,image/*" onChange={(e) => {
      const files = Array.from(e.target.files || []); e.target.value = ""; if (files.length) void importFiles(files);
    }} />
    {full ? <div className="tle-top" onPointerDown={stopOnControl}>
      {!dock && <span className="tle-brand" aria-hidden="true"><Icon name="video" size="s" /></span>}
      {!dock ? <input className="tle-project-name" data-tl="project-name" aria-label="项目名称" value={node.text || ""} placeholder="剪辑预览"
          onFocus={() => store.snapshot()} onChange={(e) => store.updateNode(node.id, (n) => ({ ...n, text: e.target.value }))} />
        : <span className="tle-project-title">{node.text || "剪辑预览"}</span>}
      {!dock && <span className={"tle-save" + (saving === "saving" ? " busy" : "") + (saving === "error" || saving === "conflict" ? " bad" : "")} data-tl="save-status" role="status">{saving === "saving" ? "保存中…" : saving === "error" ? "保存失败" : saving === "conflict" ? "版本冲突" : "已保存"}</span>}
      {dock && selOne?.sourceNodeId && <button className="pill" data-tl="source" title="在上方画布定位当前片段的来源" onClick={() => locate(selOne.id)}><Icon name="search" size="xs" />定位源节点</button>}
      {dock && (pickedSources.length
        ? <button className="pill" data-tl="add-picked" onClick={() => addToTimeline(store, node.id, pickedSources.map((n) => n.id))}><Icon name="plus" size="xs" />加入选中素材（{pickedSources.length}）</button>
        : <span className="tle-dim tle-drop-tip">将画布上的视频、图片或音频拖到这里</span>)}
      <span className="grow" />
      {busy ? <span className="tle-busy" data-tl-busy><i className="tle-spin" />{busy}</span> : null}
      {pend.length ? <button className="pill tle-ai-badge-btn" data-tl="ai-badge" onClick={() => pickPanel("smart")} title="待确认智能建议"><Icon name="sparkle" size="xs" /><span className="tnum">{pend.length}</span> 条待确认建议</button> : null}
      <button className="pill strong tle-export-btn" data-tl="export" disabled={!total || !!busy} onClick={exportMenu}><Icon name="download" size="xs" />导出成片<Icon name="down" size="xs" className="tle-caret" /></button>
      {onDock && !dock ? <button className="ib tipB" data-tl="dock" aria-label="半屏剪辑" data-tip="半屏剪辑（保留上方画布）" title="半屏剪辑" onClick={onDock}><Icon name="panel" size="s" /></button> : null}
      {dock ? <button className="ib tipB" data-tl="undock" aria-label="全屏剪辑" data-tip="全屏剪辑" title="全屏剪辑" onClick={() => onFull?.(true)}><Icon name="expand" size="s" /></button> : null}
      {onFull ? <button className="ib tipB" data-tl="back-canvas" aria-label="返回画布" data-tip="返回画布（保留轻量时间线）" title="返回画布" onClick={() => { if (dock) onFull?.(false); else if (onQuick) onQuick(); else onFull?.(false); }}><Icon name="left" size="s" /></button> : null}
      {onFull ? <button className="ib tipB" data-tl="fullmode" aria-label="关闭编辑器" data-tip="关闭编辑器（Esc）" title="关闭编辑器" onClick={() => onFull(false)}><Icon name="x" size="s" /></button> : null}
    </div> : null}

    <div className="tle-main">
      {studio ? <nav className="tle-nav" aria-label="剪辑工具" onPointerDown={stop}
        onKeyDown={(e) => {
          if (e.key === " " || e.key === "Enter") { e.stopPropagation(); return; }
          if (e.altKey || e.ctrlKey || e.metaKey) return;
          const step = ["ArrowRight", "ArrowDown"].includes(e.key) ? 1 : ["ArrowLeft", "ArrowUp"].includes(e.key) ? -1 : 0;
          if (!step) return;
          e.preventDefault(); e.stopPropagation();
          const buttons = Array.from(e.currentTarget.querySelectorAll("button"));
          const next = buttons[(buttons.indexOf(e.target as HTMLButtonElement) + step + buttons.length) % buttons.length];
          next.focus(); next.click();
        }}>
        {PANELS.filter(([key]) => key !== "inspect" && key !== "settings").map(([key, name, icon]) => <button key={key} data-panel={key} aria-pressed={panel === key} onClick={() => pickPanel(key)}>
          <Icon name={icon} />{name}</button>)}
        <span className="tle-nav-sp" aria-hidden="true" />
        {(["inspect", "settings"] as const).map((key) => { const row = PANELS.find(([k]) => k === key)!; return <button key={key} data-panel={key} aria-pressed={panel === key} onClick={() => pickPanel(key)}>
          <Icon name={row[2]} />{row[1]}</button>; })}
      </nav> : null}
      {(studio || dock) ? <aside ref={sideRef} className="tle-side" data-tl-side data-wheel="scroll" onPointerDown={stopOnControl} onWheel={stop} style={sideW ? { width: sideW } : undefined}>{inspector()}</aside> : null}
      {studio ? <div className="tle-side-resizer" data-tl="side-resize" role="separator" aria-orientation="vertical" aria-label="调整面板宽度" title="左右拖动调整面板宽度" onPointerDown={startSideResize}><i /></div> : null}
      <div className="tle-stage">
        <div className={`tle-mon${fit === "cover" ? " cover" : ""}${(isVisual(selOne) || selOne?.type === "text") && !annotMode ? " editable" : ""}${annotMode ? " annotating" : ""}`} ref={mon} onWheel={monWheel}>
          <div className="tle-frame" ref={frameRef} style={{ ...(fitBox ? { width: fitBox.width, height: fitBox.height } : { maxWidth: "100%", maxHeight: "100%", aspectRatio: `${w} / ${h}` }), ...(clampZoom ? { transform: `scale(${monZoom / 100})` } : {}) }}>
            <canvas ref={screen} className="tle-screen" style={fitBox ? { width: "100%", height: "100%", maxWidth: "none", maxHeight: "none" } : { aspectRatio: `${w} / ${h}` }} onPointerDown={annotMode ? monAnnotDown : monDown} title={annotMode ? "点击画面添加标注" : (isVisual(selOne) || selOne?.type === "text") ? "拖动移动选中的画面，滚轮缩放，拖角点缩放 / 旋转" : undefined} />
            {editing && elementBox && !annotMode ? <div className={"tle-handles" + (selOne?.type === "text" ? " is-text" : "")} data-tl="handles"
              style={{ left: `${(elementBox.f.x - elementBox.bw / 2) * 100}%`, top: `${(elementBox.f.y - elementBox.bh / 2) * 100}%`, width: `${elementBox.bw * 100}%`, height: `${elementBox.bh * 100}%`, transform: `rotate(${elementBox.f.r}deg)` }}>
              {(["nw", "ne", "sw", "se"] as const).map((k) => <span key={k} className={"tle-hd " + k} data-handle={k} onPointerDown={(e) => dragHandle(e, "scale")} />)}
              {(["n", "e", "s", "w"] as const).map((k) => <span key={k} className={"tle-hd edge " + k} data-handle={k} onPointerDown={(e) => dragHandle(e, "scale")} />)}
              <span className="tle-hd rot" data-handle="rot" title="拖动旋转（按住 ⇧ 每 15°）" onPointerDown={(e) => dragHandle(e, "rotate")}><Icon name="refresh" size="xs" /></span>
            </div> : null}
            {annotVisible.map((a) => { const idx = annots.findIndex((x) => x.id === a.id) + 1; return <div key={a.id} className={"tle-pin" + (activeAnnot === a.id ? " on" : "")} style={{ left: `${a.x * 100}%`, top: `${a.y * 100}%` }} onPointerDown={(e) => e.stopPropagation()}>
              <button className="tle-pin-dot" aria-label={`标注 ${idx}`} title={a.text || "点击编辑标注"} onClick={() => setActiveAnnot(a.id)}>{idx}</button>
              {activeAnnot === a.id ? <div className="tle-pin-pop" onPointerDown={(e) => e.stopPropagation()}>
                <input autoFocus value={a.text} placeholder="写下这条标注…" onChange={(e) => patchAnnot(a.id, { text: e.target.value })}
                  onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Enter") setActiveAnnot(null); if (e.key === "Escape") setActiveAnnot(null); }} />
                <button className="tle-mini" aria-label="删除标注" onClick={() => delAnnot(a.id)}><Icon name="trash" size="xs" /></button>
              </div> : null}
            </div>; })}
          </div>
          {!visible.length ? <div className="tle-hint">{clips.length ? <>轨道都被隐藏了，点下方轨道名左边的眼睛恢复</> : <>
            <svg aria-hidden="true" width="42" height="42" viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round"><path d="M4 13h24v11q0 3-3 3H7q-3 0-3-3zM4 13 3 9q-.4-2 2-2.5l18-4q2-.4 2.5 1.6l1 4zM9 6l-1 6m8-8-1 6m7-7-1 6"/></svg>
            <span>连接或上传素材，开始剪辑</span>
            <span className="tle-hint-acts">
              <button className="pill strong" data-tl="hint-add" onPointerDown={stop} onClick={upload}><Icon name="plus" size="xs" />添加素材</button>

            </span>
          </>}</div> : null}
          {inlinePreview && !quick ? <button className="pill tle-open-inline" data-tl="quick" onPointerDown={stop} onClick={() => onQuick?.()} title="打开底部轻量时间线"><Icon name="layers" size="xs" />打开剪辑</button> : null}
        </div>
        {editing ? <div className="tle-ctl" onPointerDown={stopOnControl}>
          <div className="tle-ctl-group">
            <button className={"tle-cbtn tipT" + (annotMode ? " on" : "")} data-tl="annotate" aria-pressed={annotMode} data-tip={annotMode ? "标注模式：点击画面添加标注（再点关闭）" : "标注剪辑：点预览画面添加标注"} onClick={() => setAnnotMode(!annotMode)}><Icon name="annot" size="s" /><span>标注剪辑</span></button>
            {io ? <button className="pill tle-ctl-io" data-tl="io" aria-label={`清除区间 ${fmtTC(io.a)} – ${fmtTC(io.b)}`} onClick={() => { setIo(null); setLoop(false); }} title="清除入出点"><span className="tle-io-times">{fmtTC(io.a)} – {fmtTC(io.b)}</span><span className="tle-io-short">{fmtTC(io.b - io.a)}</span><span className="k">×</span></button> : null}
          </div>
          <div className="tle-ctl-group tle-ctl-mid">
            {annots.length ? <span className="tle-dim tnum">{annots.length} 条标注 · 点击画面落点</span> : null}
          </div>
          <div className="tle-ctl-group tle-ctl-end">
            <span className="tle-pzoom"><button className="ib" data-tl="preview-zoom-out" aria-label="缩小预览" onClick={() => zoomMon(monZoom - 10)}><Icon name="minus" size="s" /></button>
              <span className="tnum" data-tl-preview-zoom>{monZoom}%</span>
              <button className="ib" data-tl="preview-zoom-in" aria-label="放大预览" onClick={() => zoomMon(monZoom + 10)}><Icon name="plus" size="s" /></button></span>
            <button className={"tle-cbtn tipT" + (fit === "cover" ? " on" : "")} data-tl="fit" data-tip={fit === "cover" ? "预览：铺满裁切（点一下改回留黑边）" : "预览：留黑边（点一下改成铺满裁切）"} onClick={() => setMeta({ tlFit: fit === "cover" ? "contain" : "cover" })}><Icon name="monitor" size="s" /><span>{fit === "cover" ? "铺满" : "适应"}</span></button>
            <span className="tle-pvol"><button className="ib" data-tl="preview-mute" aria-label={vol === 0 ? "恢复预览音量" : "预览静音"} onClick={() => setVol(vol === 0 ? 1 : 0)}><Icon name={vol === 0 ? "mute" : "volume"} size="s" /></button>
              <input type="range" className="tle-vol" aria-label="预览音量" data-tl="preview-vol" min={0} max={100} value={Math.round(vol * 100)} onChange={(e) => setVol(Number(e.target.value) / 100)} /></span>
            <button className="ib tipT" data-tl="full" data-tip="全屏预览（Esc 退出）" onClick={() => setPreviewFull(true)}><Icon name="expand" size="s" /></button>
          </div>
        </div> : null}
      </div>
      {studio && agentOpen ? <TimelineAgentPanel
        projectName={node.text || "剪辑预览"}
        clips={clips}
        ratio={ratio}
        fps={fps}
        selectedClip={selOne}
        models={store.state.models}
        onClose={() => setAgentOpen(false)}
        onExecute={executeAgentActions}
        onOpenSmart={(m) => openSmart(m)}
        onOpenRetake={() => {
          const target = (selOne && canRetake(selOne) ? selOne : clips.find((c) => c.mediaKind === "video" && canRetake(c))) || null;
          if (target) openRetake(target);
          else store.toast("请先选中一条来源于画布的视频片段再重拍");
        }}
        onOpenMusic={() => { pickPanel("sound"); setAudioTab("music"); }}
        onRunSubs={() => void aiSubs()}
        onRunSmartSplit={() => void smartSplit()}
      /> : null}
    </div>

    {full ? <div className="tle-bottom" style={timelineH ? { height: timelineH } : undefined}>
      <div className="tle-tl-resizer" data-tl="tl-resize" role="separator" aria-orientation="horizontal" title="上下拖动调整时间线高度" onPointerDown={startTimelineResize}><i /></div>
      <div className="tle-tbar" onPointerDown={stopOnControl}>
        <div className="tle-tb-left">
          <button className="ib tipT" data-tl="undo" data-tip={"撤销（" + (IS_MAC ? "⌘Z" : "Ctrl+Z") + "）"} aria-label="撤销" title="撤销" onClick={() => store.undo()}><Icon name="undo" size="s" /></button>
          <button className="ib tipT" data-tl="redo" data-tip={"重做（" + (IS_MAC ? "⇧⌘Z" : "Ctrl+Y") + "）"} aria-label="重做" title="重做" onClick={() => store.redo()}><Icon name="redo" size="s" /></button>
          <span className="tle-sep" />
          <button className="ib tipT" data-tl="split" data-tip="在播放头处分割（C）" aria-label="在播放头处分割" title="在播放头处分割（C）" disabled={!clips.length} onClick={split}><Icon name="scissors" size="s" /></button>
          <button className="tle-tbtn tipT" data-tl="smart-split" data-tip="智能分割：按镜头切换点自动切开（选中片段 / 全部视频）" title="智能分割" disabled={!clips.length || !!busy} onClick={() => void smartSplit()}><Icon name="split" size="s" /><span>智能分割</span></button>
          <span className="tle-sep-group">
            <button className="tle-tbtn tipT" data-tl="sound-sep" data-tip={canSeparateVideo ? (selOne?.audioSeparated ? "已分离原声，可点右侧箭头拆分人声与伴奏" : "声音分离：提取视频原声为独立音频轨并静音原画面") : "请选择尚未锁定的真实视频片段"} title="声音分离" aria-label="声音分离" disabled={!canSeparateVideo || !!busy} onClick={() => void separateAudio("extract")}><Icon name="audio" size="s" /><span>声音分离</span></button>
            <button className="ib tle-sep-caret tipT" data-tl="sound-sep-opt" aria-label="声音分离高级选项" data-tip="声音分离高级选项（原声 / 人声与伴奏 / 仅人声 / 仅伴奏）" title="声音分离高级选项" disabled={!canSeparateVideo || !!busy} onClick={openSoundSepMenu}><Icon name="down" size="xs" /></button>
          </span>
          <button className="tle-tbtn tipT" data-tl="quickcut" data-tip="智能粗剪：识别切镜和停顿，先给建议再确认" title="智能粗剪" disabled={!total || !!busy} onClick={() => openSmart("rough")}><Icon name="sparkle" size="s" /><span>智能粗剪</span></button>
          <button className="ib tipT" data-tl="tb-more" aria-label="更多编辑操作" data-tip="更多编辑操作（工具 / 复制 / 删除 / 标记 / 跳转）" title="更多编辑操作" onClick={openMoreTools}><Icon name="more" size="s" /></button>
        </div>
        <div className="tle-tb-center">
          <span className="tnum tle-time" data-tl-time>
            {editingTime ? <input autoFocus className="tle-tc-input" aria-label="跳转到时间码" defaultValue={fmtTC(t)}
              onFocus={(e) => e.currentTarget.select()} onBlur={() => setEditingTime(false)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.nativeEvent?.isComposing) return;
                if (e.key === "Enter") { e.preventDefault(); submitTime(e.currentTarget); }
                if (e.key === "Escape") { setEditingTime(false); focus(); }
              }} /> : <button className="tle-tc" data-tl="timecode" title="点击输入秒数或 分:秒:帧（30 fps）" disabled={!total}
                onClick={() => { pause(); setEditingTime(true); }}>{fmtTC(t)}</button>}
          </span>
          <button className="ib tle-play" data-tl="play" aria-label={playing ? "暂停" : "播放"} title={playing ? "暂停（空格）" : "播放（空格）"} onClick={toggle} disabled={!total}><Icon name={playing ? "pause" : "play"} size="s" /></button>
          <span className="tnum tle-total" data-tl="total-time">{fmtTC(total)}</span>
        </div>
        <div className="tle-tb-right">
          <button className={"ib tle-sw-ic tipT" + (magnetOn ? " on" : "")} data-tl="magnet" aria-pressed={magnetOn} aria-label="主轨磁吸" data-tip={magnetOn ? "主轨磁吸：开（画面主轨首尾相接；关闭后可留空隙）" : "主轨磁吸：关（画面主轨可留空隙）"} title="主轨磁吸" onClick={toggleMagnet}><Icon name="magnet" size="s" /></button>
          <button className={"ib tle-sw-ic tipT" + (snapOn ? " on" : "")} data-tl="snap" aria-pressed={snapOn} aria-label="自动吸附" data-tip={snapOn ? "自动吸附：开（拖动时按住 " + (IS_MAC ? "⌥" : "Alt") + " 临时关闭）" : "自动吸附：关"} title="自动吸附" onClick={() => setMeta({ tlSnap: !snapOn })}><Icon name="link" size="s" /></button>
          <button className={"ib tle-sw-ic tipT" + (linkOn ? " on" : "")} data-tl="link" aria-pressed={linkOn} aria-label="主轨联动" data-tip={linkOn ? "主轨联动：开（主轨移动 / 删除时带动勾选的附属轨道）" : "主轨联动：关（附属轨道保持独立）"} title="主轨联动" onClick={toggleLink}><Icon name="plug" size="s" /></button>
          <button className="ib tipT" data-tl="tracks" aria-label="轨道显示" data-tip="轨道显示（空轨自动收纳 / 展开全部轨道）" title="轨道显示" onClick={tracksMenu}><Icon name="layers" size="s" /></button>
          <button className="ib tipT" data-tl="link-settings" aria-label="联动设置" data-tip="联动设置（画中画 / 音频 / 文字 / 字幕）" title="联动设置" onClick={openLinkMenu}><Icon name="settings" size="s" /></button>
          <span className="tle-sep" />
          <span className="tle-zoom tnum" data-tl-zoom title="时间线缩放（100% = 适配全部片段）">{Math.round((pps / Math.max(0.001, fitPps)) * 100)}%</span>
          <button className="ib tipT" data-tl="zoom-out" data-tip="缩小时间线" aria-label="缩小时间线" title="缩小时间线" onClick={() => zoomTimeline(1 / 1.4)}><Icon name="minus" size="s" /></button>
          <input className="tle-zoom-slider" type="range" aria-label="时间线缩放" title="时间线缩放" min={Math.log(Math.min(pps, PPS_MIN, fitPps))} max={Math.log(PPS_MAX)} step={0.01} value={Math.log(Math.max(Math.min(pps, PPS_MIN, fitPps), Math.min(PPS_MAX, pps)))} onChange={(e) => zoomTimeline(Math.exp(Number(e.target.value)) / pps)} />
          <button className="ib tipT" data-tl="zoom-in" data-tip="放大时间线" aria-label="放大时间线" title="放大时间线" onClick={() => zoomTimeline(1.4)}><Icon name="plus" size="s" /></button>
          <button className="ib tipT" data-tl="zoom-fit" data-tip="适配时间线（F）" aria-label="适配时间线" title="适配时间线" onClick={zoomFit} disabled={!total}><Icon name="fit" size="s" /></button>
        </div>
      </div>
      {timelineLanes}
      {studio && !agentOpen ? <button className="tle-assistant-fab tipT" data-tl="assistant" aria-label="告诉我你想怎么剪？" data-tip="打开剪辑创作助手" title="告诉我你想怎么剪？" onPointerDown={stopOnControl} onClick={() => setAgentOpen(true)}><span>告诉我你想怎么剪？</span><span className="tle-agent-orb sm" aria-hidden="true"><Icon name="sparkle" size="xs" /></span></button> : null}
    </div> : null}

    {quick ? createPortal(<div className={"tle tle-float" + (!clips.length ? " tle-blank" : "")} data-timeline-dock={node.id}
      style={{ left: quickInset.left, right: quickInset.right, bottom: quickInset.bottom, ...(quickH ? { height: quickH } : {}) }}
      role="region" aria-label="画布轻剪" onPointerDown={stop} onDoubleClick={stop} onContextMenu={stop}>
      <div className="tle-float-resize" data-tl="quick-resize" role="separator" aria-orientation="horizontal" title="上下拖动调整时间线高度" onPointerDown={startQuickResize}><i /></div>
      <div className="tle-float-controls">
        <div className="tle-float-left">
          <button className="tle-float-title" onClick={() => ctl.fitTo([node], 54, 1)} title="定位剪辑预览"><Icon name="video" size="s" />{node.text || "剪辑预览"}</button>
          <button data-tl="quick-undo" aria-label="撤销" title="撤销" onClick={() => store.undo()}><Icon name="undo" size="s" /></button>
          <button data-tl="quick-redo" aria-label="重做" title="重做" onClick={() => store.redo()}><Icon name="redo" size="s" /></button>
          <button data-tl="quick-split" aria-label="在播放头处分割" title="在播放头处分割（C）" disabled={!total} onClick={split}><Icon name="scissors" size="s" /></button>
          <button data-tl="quick-smart-split" aria-label="智能分割" title="智能分割：按镜头切换点自动切开" disabled={!total || !!busy} onClick={() => void smartSplit()}><Icon name="split" size="s" /><span className="tle-float-label">智能分割</span></button>
        </div>
        <div className="tle-float-center tnum">
          <button data-tl="quick-home" aria-label="跳到开头" disabled={!total} onClick={() => seekNow(0)}><Icon name="skipb" size="s" /></button>
          <button data-tl="quick-cut-left" aria-label="上一个剪辑点" disabled={!total} onClick={() => jumpCut(-1)}><Icon name="left" size="s" /></button>
          <button className="tle-float-play" data-tl="quick-play" aria-label={playing ? "暂停" : "播放"} disabled={!total} onClick={toggle}><Icon name={playing ? "pause" : "play"} size="s" /></button>
          <button data-tl="quick-cut-right" aria-label="下一个剪辑点" disabled={!total} onClick={() => jumpCut(1)}><Icon name="right" size="s" /></button>
          <span className="tle-time" data-tl-time>{editingTime ? <input autoFocus className="tle-tc-input" aria-label="跳转到时间码" defaultValue={fmtTC(t)} onFocus={(e) => e.currentTarget.select()} onBlur={() => setEditingTime(false)} onKeyDown={(e) => { e.stopPropagation(); if (e.nativeEvent?.isComposing) return; if (e.key === "Enter") { e.preventDefault(); submitTime(e.currentTarget); } if (e.key === "Escape") { setEditingTime(false); focus(); } }} /> : <button className="tle-tc" data-tl="quick-timecode" title="点击输入秒数或 分:秒:帧（30 fps）" disabled={!total} onClick={() => { pause(); setEditingTime(true); }}>{fmtTC(t)}</button>}<span className="tle-dim"> / {fmtTC(total)}</span></span>
          <button data-tl="quick-end" aria-label="跳到结尾" disabled={!total} onClick={() => seekNow(total)}><Icon name="skipf" size="s" /></button>
        </div>
        <div className="tle-float-right">
          <span className="tle-float-vol"><button data-tl="quick-mute" aria-label={vol === 0 ? "恢复音量" : "静音"} title={vol === 0 ? "恢复音量" : "静音"} onClick={() => setVol(vol === 0 ? 1 : 0)}><Icon name={vol === 0 ? "mute" : "volume"} size="s" /></button>
            <input type="range" aria-label="音量" data-tl="quick-vol" min={0} max={100} value={Math.round(vol * 100)} onChange={(e) => setVol(Number(e.target.value) / 100)} /></span>
          <button data-tl="quick-add" aria-label="添加素材" title="添加素材" onClick={addRoot}><Icon name="plus" size="s" /></button>
          <button data-tl="quick-more" onClick={() => onFull?.(true)} title="展开完整剪辑器"><Icon name="expand" size="s" /><span className="tle-float-label">更多剪辑功能</span></button>
          <button data-tl="quick-dock" aria-label="半屏剪辑" title="半屏剪辑" onClick={onDock}><Icon name="down" size="s" /></button>
          <button data-tl="quick-close" aria-label="关闭时间线" title="关闭时间线" onClick={() => onFull?.(false)}><Icon name="x" size="s" /></button>
        </div>
      </div>
      {timelineLanes}
    </div>, document.querySelector(".cn-root") || document.body) : null}
    {previewFull && createPortal(<div className="tle-fspreview" data-tl="full-preview" role="dialog" aria-label="全屏预览" onPointerDown={stop} onContextMenu={stop}>
      <canvas ref={fsScreen} className="tle-screen" width={fsSize.width} height={fsSize.height} style={{ aspectRatio: `${w} / ${h}` }} />
      <div className="tle-fsctl">
        <button aria-label={playing ? "暂停" : "播放"} onClick={toggle} disabled={!total}><Icon name={playing ? "pause" : "play"} size="s" /></button>
        <span className="tnum">{fmtTC(t)} / {fmtTC(total)}</span>
      </div>
      <button className="pill tle-fspreview-close" data-tl="full-exit" aria-label="退出全屏预览" title="退出全屏预览（Esc）" onClick={() => setPreviewFull(false)}><Icon name="x" size="s" />退出全屏</button>
    </div>, document.querySelector(".cn-root") || document.body)}
    {smart && <SmartCut mode={smart} clips={clips} selected={sel} muted={!!hidden.vaudio} onApply={applySmart} onClose={() => { stopReview(); setSmart(null); focus(); }}
      onPreview={previewHint} onStop={stopReview} playing={playing} preview={<canvas ref={reviewScreen} width={360} height={Math.round(360 * h / w)} />} />}
    {retakeView}
    {moreView}
  </div>;
}

/** 「原声」轨上的一段：跟着画面轨上的视频片段走（位置 / 长度 / 变速都一样），显示它自带声音的波形；点一下选中那段视频 */
function VoiceBlock({ p, pps, selected, off, wave, paused, onDown, onMenu }: { p: Placed; pps: number; selected: boolean; off: boolean; wave: string; paused?: boolean; onDown: (e: React.PointerEvent) => void; onMenu: (e: React.MouseEvent, id: string) => void }) {
  const c = p.clip; const width = Math.max(6, (p.end - p.start) * pps);
  const [st, setSt] = useState<{ peaks: Peaks | null; done: boolean }>({ peaks: null, done: false });
  const be = useCtl().store.backend;
  useEffect(() => {
    let alive = true; setSt({ peaks: null, done: false });
    void resolveMediaUrl(be, c.url).then((u) => peaksOf(u || c.url)).then((pk) => { if (alive) setSt({ peaks: pk, done: true }); }).catch(() => { if (alive) setSt({ peaks: null, done: true }); });
    return () => { alive = false; };
  }, [c.url, be]);
  const muted = volOf(c) === 0 || off;
  const none = st.done && !st.peaks;
  const wavePeaks = useMemo(() => fillPeaks(st.peaks), [st.peaks]);
  return <div className={"tle-va" + (selected ? " on" : "") + (muted ? " muted" : "") + (none ? " none" : "")} data-va={c.id} title={none ? "这段视频没有声音" : muted ? "已静音" : "视频自带的声音 · 音量 " + Math.round(volOf(c) * 100) + "%"}
    style={{ left: LAB + p.start * pps, width }} onPointerDown={onDown} onContextMenu={(e) => onMenu(e, c.id)}>
    {wavePeaks && !paused ? <WaveStrip peaks={wavePeaks} from={c.inPoint} to={c.outPoint} width={Math.round(Math.min(2400, width))} height={16} color={wave} dim={0} /> : <span className="tle-va-t">{none ? "无声音" : ""}</span>}
    {volOf(c) !== 1 && !none ? <span className="tle-badge tnum">{volOf(c) === 0 ? "静音" : Math.round(volOf(c) * 100) + "%"}</span> : null}
  </div>;
}

type ClipBlockProps = { p: Placed; prev?: Clip; pps: number; selected: boolean; dx: number; wave: string; paused?: boolean; onDown: (e: React.PointerEvent, id: string, mode: Drag["mode"]) => void; onMenu: (e: React.MouseEvent, id: string) => void };

const ClipBlock = memo(function ClipBlock({ p, prev, pps, selected, dx, wave, paused, onDown, onMenu }: ClipBlockProps) {
  const store = useCtl().store;
  const c = p.clip; const t = trackOf(c); const isImg = c.mediaKind === "image";
  const textTrack = t === "subtitle" || t === "text" || t === "color";
  // 时间线上一排小封面只有几十像素高：用缩略图，别为一条时间线拉几十张 4K 原图（失败自动退回原图）
  const cover = useThumbBg(useAssetUrl(t === "video" || t === "overlay" ? c.thumb || (isImg ? c.url : "") : ""), 160);
  // 没有封面就从视频入点处现取一帧
  const be = store.backend; const [grab, setGrab] = useState("");
  useEffect(() => { if ((t !== "video" && t !== "overlay") || isImg || c.thumb || !c.url) return; let alive = true; void resolveMediaUrl(be, c.url).then((u) => (u ? grabThumb(u, c.inPoint + 0.05) : "")).then((d) => { if (alive) setGrab(d); }); return () => { alive = false; }; }, [t, isImg, c.thumb, c.url, c.inPoint, be]);
  const thumb = cover || grab;
  const tr = t === "video" ? transOf(c, prev) : null; const vis = t === "video" || t === "overlay"; const k = rateOf(c); const fd = fadeOf(c);
  const width = Math.max(6, (p.end - p.start) * pps);
  const strip = !isImg && vis && !!c.url;
  const cells = useFilmstrip(strip ? c.url : "", c.inPoint, c.outPoint, width, paused);
  // 视频自带的声音画在下面单独的「原声」轨上；片段里只给音频 / 画中画画波形
  const peaks = usePeaks((t === "audio" || t === "overlay") && c.url ? c.url : "");
  const wavePeaks = useMemo(() => fillPeaks(peaks), [peaks]);
  const orphan = !!c.sourceNodeId && !store.node(c.sourceNodeId);
  const tip = `${fmt(p.start)} – ${fmt(p.end)} · ${lenOf(c).toFixed(1)}s${k !== 1 ? ` · ${k}×` : ""}${orphan ? " · 来源节点已删除" : ""}`;
  return <div className={"tle-clip k-" + t + (isImg ? " k-image" : "") + (selected ? " on" : "") + (dx ? " drag" : "") + (!textTrack && volOf(c) === 0 ? " muted" : "")} data-clip={c.id} title={tip}
    style={{ left: LAB + p.start * pps, width, transform: dx ? `translateX(${dx}px)` : undefined, backgroundImage: ((!strip || paused) && thumb) ? `url("${thumb}")` : undefined }}
    onPointerDown={(e) => { if (e.button === 2) { e.stopPropagation(); return; } onDown(e, c.id, "move"); }} onContextMenu={(e) => onMenu(e, c.id)}>
    {strip && cells.length && !paused ? <span className="tle-fs">{cells.map((src, i) => <i key={i} style={src ? { backgroundImage: `url("${src}")` } : undefined} />)}</span> : null}
    {wavePeaks && !textTrack && !paused ? <span className={"tle-wavewrap" + (t === "audio" ? " tall" : "")}><WaveStrip peaks={wavePeaks} from={c.inPoint} to={c.outPoint} width={Math.round(Math.min(2400, width))} height={t === "audio" ? 20 : 13} color={wave} dim={t === "audio" ? 0 : undefined} /></span> : null}
    {tr && tr.kind !== "none" ? <span className="tle-tr" title={tr.kind === "fade" ? "黑场淡入" : "交叉溶解"} style={{ width: Math.max(6, tr.sec * pps) }} /> : null}
    {!textTrack && fd.in > 0 ? <span className="tle-fade l" style={{ width: Math.min(width / 2, fd.in * pps) }} /> : null}
    {!textTrack && fd.out > 0 ? <span className="tle-fade r" style={{ width: Math.min(width / 2, fd.out * pps) }} /> : null}
    <span className="tle-cl">{t === "color" ? (c.title || c.color?.presetName || "调色") : textTrack ? c.text : c.title || MEDIA_LABEL[c.mediaKind]}</span>
    {(c.kf || []).map((k, i) => <i key={i} className="tle-kfd" style={{ left: Math.max(0, Math.min(width, k.t * pps)) }} />)}
    {orphan && !textTrack ? <span className="tle-badge dis">已断开</span> : null}
    {!textTrack && (volOf(c) !== 1 || k !== 1) ? <span className="tle-badge tnum">{k !== 1 ? k + "×" : ""}{k !== 1 && volOf(c) !== 1 ? " · " : ""}{volOf(c) !== 1 ? (volOf(c) === 0 ? "静音" : Math.round(volOf(c) * 100) + "%") : ""}</span> : null}
    <span className="tle-h l" data-edge="l" onPointerDown={(e) => onDown(e, c.id, "l")} />
    <span className="tle-h r" data-edge="r" onPointerDown={(e) => onDown(e, c.id, "r")} />
  </div>;
});


type SugCardProps = { s: Sug; left: number; top: number; width: number; onAccept: () => void; onIgnore: () => void; onSeek: () => void; onMove: (dir: 1 | -1) => void };

/** 建议轨上的一张卡：按区间定位（left = from，宽度 = 区间），点空白处跳到建议开始；回车采纳、退格忽略 */
function SugCard({ s, left, top, width, onAccept, onIgnore, onSeek, onMove }: SugCardProps) {
  // 宽度自适应：≥180 显示「标签 + 区间」；<180 只留图标 + 标签（区间放 title 里）；<152 两个圆钮悬停才浮出来
  const compact = width < 180; const mini = width < 152;
  const range = fmtHMS(s.from) + "–" + fmtHMS(s.to);
  return <div className={"tle-sug" + (compact ? " compact" : "") + (mini ? " mini" : "")} data-sug={s.id} tabIndex={0} role="group"
    aria-label={s.label + " · " + range + "（回车采纳，退格忽略，左右键换建议）"}
    style={{ left, top, width }} title={s.label + " · " + range}
    onPointerDown={(e) => { if ((e.target as HTMLElement).closest("button")) return; e.stopPropagation(); e.preventDefault(); onSeek(); }}
    onKeyDown={(e) => {
      if (e.target !== e.currentTarget) return; // 焦点在里面的圆钮上：回车 / 空格交给按钮自己
      if (e.metaKey || e.ctrlKey || e.altKey) return; // ⌘Z 之类留给时间线
      const k = e.key;
      if (k === "Enter") { e.preventDefault(); e.stopPropagation(); onAccept(); }
      else if (k === "Backspace" || k === "Escape") { e.preventDefault(); e.stopPropagation(); onIgnore(); }
      else if (k === " " || k === "Spacebar") { e.preventDefault(); e.stopPropagation(); } // 空格不穿透成播放
      else if (k === "ArrowLeft" || k === "ArrowRight") { e.preventDefault(); e.stopPropagation(); onMove(k === "ArrowLeft" ? -1 : 1); }
      else e.stopPropagation();
    }}>
    <span className="tle-sug-sb" aria-hidden="true" />
    <span className="tle-sug-i" aria-hidden="true"><Icon name={SUG_ICON[s.kind]} size="xs" /></span>
    <span className="tle-sug-t">
      <b>{s.label}</b>
      {compact ? null : <em className="tnum">{range}</em>}
    </span>
    {mini ? <span className="tle-sug-hint" aria-hidden="true"><Icon name="check" size="xs" /></span> : null}
    <span className="tle-sug-acts">
      <button className="tle-sug-a yes" aria-label="采纳建议" title="采纳建议（回车）" onPointerDown={stop} onClick={onAccept}><Icon name="check" size="xs" /></button>
      <button className="tle-sug-a no" aria-label="忽略建议" title="忽略建议（退格）" onPointerDown={stop} onClick={onIgnore}><Icon name="x" size="xs" /></button>
    </span>
  </div>;
}

/** 同一画布只展开一个编辑器，切换半屏和全屏时沿用同一套播放器和选区。 */
export function TimelineNodeBody({ node }: { node: CanvasNode }) {
  const ctl = useCtl(); const { store } = ctl;
  const session = useRef<EditSession | null>(null);
  const panel = useS((s) => s.ui.timelinePanel);
  const mode = panel?.id === node.id ? panel.mode : null;
  const dock = mode === "dock";
  const host = typeof document !== "undefined" ? document.querySelector<HTMLElement>(".cn-root") : null;
  const container = useRef<HTMLDivElement>(null);
  const setFull = (on: boolean) => store.setUI(on
    ? { timelinePanel: { id: node.id, mode: "full" } }
    : { timelinePanel: null, sel: new Set([node.id]), edge: null });
  const openDock = () => store.setUI({ timelinePanel: { id: node.id, mode: "dock" } });
  useLayoutEffect(() => {
    container.current?.querySelector<HTMLElement>(".tle")?.focus({ preventScroll: true });
  }, [mode]);
  const openQuick = () => {
    store.setUI({ timelinePanel: { id: node.id, mode: "quick" }, sel: new Set([node.id]), edge: null });
    // 等快速时间线完成布局后，按真实可用画布（避开左工具栏 / Agent / 底部时间线）居中显示节点；只改视图，不改节点坐标
    requestAnimationFrame(() => requestAnimationFrame(() => ctl.fitTo([node], 54, 1)));
  };
  if (mode && mode !== "quick" && host) return <>
    <div className="tle-fullph" data-drag=""><Icon name="expand" size="s" /><span>{dock ? "正在半屏剪辑" : "正在全屏剪辑"}</span><button className="pill" onPointerDown={stop} onClick={() => setFull(false)}>回到这里</button></div>
    {createPortal(<div ref={container} className={dock ? "tle-full tle-dock" : "tle-full"} data-timeline-dock={dock ? node.id : undefined}
      role={dock ? "region" : "dialog"} aria-label={dock ? "半屏剪辑" : "全屏剪辑"} onPointerDown={stop} onContextMenu={stop}>
      <TimelineEditor session={session} node={node} full dock={dock} onDock={openDock} onFull={setFull} onQuick={openQuick} />
    </div>, host)}
  </>;
  return <TimelineEditor session={session} node={node} quick={mode === "quick"} inlineOnly={mode === null} onQuick={openQuick} onDock={openDock} onFull={setFull} />;
}
