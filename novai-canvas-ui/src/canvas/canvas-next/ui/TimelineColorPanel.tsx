/**
 * 智能调色面板（交互与布局对标 LibTV）：
 *   · 顶层双 Tab：预设库 | 自定义参数
 *   · 预设库：我的 | 官方预设（42 套影视/年代/布光预设 + 「上传参考图 / LUT」）
 *     - 支持点击直接应用到当前选中片段/调色片段，也支持点「+」在独立调色轨新增调色片段
 *   · 自定义参数：基础（曝光/对比度/高光/阴影/色温/色调/饱和度）+ 质感（暗角/颗粒/锐化）+ HSL（8 色分离）+ 重置/保存预设
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  analyzeReferenceImage, applyColorGradeToCanvas, COLOR_PRESETS, colorGradeToCssFilter, deleteMyColorPreset,
  HSL_CHANNELS, isColorGradeDefault, loadMyColorPresets, parseCubeLut, saveMyColorPreset,
  type ColorGrade, type ColorPresetItem, type HslColorKey,
} from "../timelineColor";
import { type Clip } from "../timelineModel";
import { Icon } from "./Icon";
import { useAssetUrl } from "./useAsset";

const SAMPLE_VIDEO = "/static/images/timeline/runway.mp4";

type Props = {
  clip: Clip | null;
  available: boolean;
  canAddTrack: boolean;
  onApply: (grade: ColorGrade | undefined) => void;
  onAddColorClip: (name: string, grade: ColorGrade) => void;
  onToast: (msg: string) => void;
};

function usePreviewBitmap(clip: Clip | null) {
  const url = useAssetUrl(clip?.type === "color" ? "" : clip?.url || "");
  const [srcCanvas, setSrcCanvas] = useState<HTMLCanvasElement | null>(null);

  useEffect(() => {
    let alive = true;
    const target = clip && clip.type !== "color" && url ? url : SAMPLE_VIDEO;
    const isImg = clip && clip.type !== "color" && clip.mediaKind === "image" && !!url;
    const drawToBuf = (el: HTMLImageElement | HTMLVideoElement) => {
      if (!alive) return;
      const w = el instanceof HTMLVideoElement ? el.videoWidth : el.naturalWidth;
      const h = el instanceof HTMLVideoElement ? el.videoHeight : el.naturalHeight;
      if (!w || !h) return;
      const cv = document.createElement("canvas");
      cv.width = 160; cv.height = 96;
      const ctx = cv.getContext("2d")!;
      const k = Math.max(cv.width / w, cv.height / h);
      ctx.drawImage(el, (cv.width - w * k) / 2, (cv.height - h * k) / 2, w * k, h * k);
      setSrcCanvas(cv);
    };
    if (isImg) {
      const im = new Image(); im.crossOrigin = "anonymous";
      im.onload = () => drawToBuf(im);
      im.src = target;
      return () => { alive = false; im.onload = null; };
    }
    const v = document.createElement("video");
    v.muted = true; v.playsInline = true; v.crossOrigin = "anonymous"; v.preload = "auto";
    v.onloadeddata = () => {
      if (v.readyState >= 2) drawToBuf(v);
    };
    v.onloadedmetadata = () => {
      const at = clip && clip.type !== "color" ? Math.min(v.duration || 0, Math.max(0, clip.inPoint || 0)) : Math.min(v.duration || 0, 0.5);
      if (at > 0.05) { try { v.currentTime = at; } catch { /* ignore */ } }
    };
    v.onseeked = () => { if (v.readyState >= 2) drawToBuf(v); };
    v.src = target;
    return () => {
      alive = false;
      v.onloadeddata = v.onloadedmetadata = v.onseeked = null;
      v.pause(); v.removeAttribute("src"); v.load();
    };
  }, [clip?.url, clip?.type, clip?.mediaKind, clip?.inPoint, url]);

  return srcCanvas;
}

function PresetThumb({ base, grade }: { base: HTMLCanvasElement | null; grade: ColorGrade }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = ref.current; if (!cv) return;
    const ctx = cv.getContext("2d")!;
    ctx.clearRect(0, 0, cv.width, cv.height);
    if (!base) {
      ctx.fillStyle = "#262830";
      ctx.fillRect(0, 0, cv.width, cv.height);
      return;
    }
    ctx.save();
    const css = colorGradeToCssFilter(grade);
    if (css) ctx.filter = css;
    ctx.drawImage(base, 0, 0, cv.width, cv.height);
    ctx.restore();
    applyColorGradeToCanvas(ctx, cv.width, cv.height, grade, false);
  }, [base, grade]);
  return <canvas ref={ref} width={160} height={96} aria-hidden="true" />;
}

export function TimelineColorPanel({ clip, available, canAddTrack, onApply, onAddColorClip, onToast }: Props) {
  const [topTab, setTopTab] = useState<"presets" | "custom">("presets");
  const [libTab, setLibTab] = useState<"official" | "mine">("official");
  const [customGroup, setCustomGroup] = useState<"basic" | "texture" | "hsl">("basic");
  const [hslCh, setHslCh] = useState<HslColorKey>("red");
  const [myPresets, setMyPresets] = useState<ColorPresetItem[]>(() => loadMyColorPresets());
  const fileRef = useRef<HTMLInputElement>(null);
  const basicRef = useRef<HTMLDivElement>(null);
  const texRef = useRef<HTMLDivElement>(null);
  const hslRef = useRef<HTMLDivElement>(null);
  const baseCanvas = usePreviewBitmap(clip);

  const cur: ColorGrade = useMemo(() => (clip?.color ? { ...clip.color } : {}), [clip?.color]);

  const patchGrade = (patch: Partial<ColorGrade>) => {
    if (!available) return;
    const next: ColorGrade = { ...cur, ...patch, presetId: undefined };
    onApply(isColorGradeDefault(next) ? undefined : next);
  };

  const patchHsl = (key: HslColorKey, field: "h" | "s" | "l", val: number) => {
    if (!available) return;
    const prevBand = cur.hsl?.[key] || {};
    const nextHsl = { ...(cur.hsl || {}), [key]: { ...prevBand, [field]: val } };
    patchGrade({ hsl: nextHsl });
  };

  const handleUploadLutOrRef = async (file: File) => {
    try {
      if (/\.cube$/i.test(file.name)) {
        const text = await file.text();
        const lut = parseCubeLut(text, file.name.replace(/\.cube$/i, ""));
        const grade: ColorGrade = { presetName: lut.lutName, ...lut };
        if (available) onApply(grade);
        else onAddColorClip(lut.lutName, grade);
        setMyPresets(saveMyColorPreset(lut.lutName, grade));
        onToast(`已导入 LUT「${lut.lutName}」并保存到「我的」预设`);
      } else if (/^image\//.test(file.type)) {
        const url = URL.createObjectURL(file);
        try {
          const img = await new Promise<HTMLImageElement>((res, rej) => {
            const im = new Image();
            im.onload = () => res(im);
            im.onerror = () => rej(new Error("读取参考图失败"));
            im.src = url;
          });
          const title = file.name.replace(/\.[^.]+$/, "") || "参考图调色";
          const grade = analyzeReferenceImage(img, title);
          if (available) onApply(grade);
          else onAddColorClip(title, grade);
          setMyPresets(saveMyColorPreset(title, grade));
          onToast(`已提取参考图「${title}」色彩并应用`);
        } finally { URL.revokeObjectURL(url); }
      } else {
        onToast("请上传图片参考图或 .cube 格式 3D LUT 文件");
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "导入参考图 / LUT 失败");
    }
  };

  const isPresetActive = (p: ColorPresetItem) => {
    if (!available) return false;
    if (p.id === "original") return isColorGradeDefault(clip?.color);
    if (clip?.color?.presetId && clip.color.presetId === p.id) return true;
    const g = p.grade;
    if (g.b !== undefined && g.c !== undefined && g.s !== undefined && !g.exposure && !g.temp && !g.grain) {
      return (clip?.color?.b ?? 100) === g.b && (clip?.color?.c ?? 100) === g.c && (clip?.color?.s ?? 100) === g.s;
    }
    return false;
  };

  const jumpGroup = (g: "basic" | "texture" | "hsl") => {
    setCustomGroup(g);
    const target = g === "basic" ? basicRef.current : g === "texture" ? texRef.current : hslRef.current;
    target?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const sliderRow = (label: string, key: string, val: number, min: number, max: number, onChange: (v: number) => void) => (
    <div className="tle-cslider" key={key}>
      <div className="tle-cslider-hd">
        <span>{label}</span>
        <input type="number" className="tle-cslider-num tnum" data-tl={key} disabled={!available}
          min={min} max={max} step={1} value={Math.round(val)}
          onChange={(e) => { const n = Number(e.target.value); if (Number.isFinite(n)) onChange(Math.max(min, Math.min(max, n))); }} />
      </div>
      <input type="range" className="tle-cslider-rng" disabled={!available}
        min={min} max={max} step={1} value={Math.round(val)}
        onChange={(e) => onChange(Number(e.target.value))} />
    </div>
  );

  const list = libTab === "official" ? COLOR_PRESETS : myPresets;
  const activeBand = cur.hsl?.[hslCh] || {};

  return <div className="tle-panel-stack tle-color-panel" data-tl-color-panel>
    <input ref={fileRef} type="file" hidden accept=".cube,image/*" onChange={(e) => {
      const f = e.target.files?.[0]; e.target.value = ""; if (f) void handleUploadLutOrRef(f);
    }} />
    <div className="tle-subtabs" role="tablist" aria-label="调色模式">
      <button type="button" role="tab" aria-selected={topTab === "presets"} data-colortab="presets" className={topTab === "presets" ? "on" : ""} onClick={() => setTopTab("presets")}>预设库</button>
      <button type="button" role="tab" aria-selected={topTab === "custom"} data-colortab="custom" className={topTab === "custom" ? "on" : ""} onClick={() => setTopTab("custom")}>自定义参数</button>
    </div>

    {topTab === "presets" ? <>
      <div className="tle-cats" role="tablist" aria-label="预设来源">
        <button type="button" role="tab" aria-selected={libTab === "mine"} className={libTab === "mine" ? "on" : ""} onClick={() => setLibTab("mine")}>我的{myPresets.length ? ` (${myPresets.length})` : ""}</button>
        <button type="button" role="tab" aria-selected={libTab === "official"} className={libTab === "official" ? "on" : ""} onClick={() => setLibTab("official")}>官方预设</button>
      </div>
      <p className="tle-note">
        {available
          ? (clip?.type === "color" ? `正在编辑调色片段：${clip.title || clip.color?.presetName || "调色"}` : `点击套用到当前片段，点卡片右上角 + 添加到独立调色轨`)
          : "点击卡片上的 + 可直接在独立调色轨新增调色片段，或先选中画面片段"}
      </p>
      <div className="tle-lib-grid tle-color-grid" data-tl="color-grid">
        {list.map((p) => {
          const pressed = isPresetActive(p);
          return <div key={p.id} className="tle-color-card-wrap">
            <button type="button" className="tle-preset" data-color-preset={p.id} disabled={!available && !canAddTrack}
              aria-pressed={pressed}
              onClick={() => {
                if (available) onApply(p.id === "original" ? undefined : { ...p.grade });
                else if (canAddTrack && p.id !== "original") onAddColorClip(p.name, { ...p.grade });
              }}>
              <i><PresetThumb base={baseCanvas} grade={p.grade} /></i>
              <span>{p.name}</span>
            </button>
            {p.id !== "original" && canAddTrack ? (
              <button type="button" className="tle-color-add" data-add-color-clip={p.id}
                aria-label={`添加调色片段：${p.name}`} title={`添加到独立调色轨：${p.name}`}
                onClick={(e) => { e.stopPropagation(); onAddColorClip(p.name, { ...p.grade }); }}>
                <Icon name="plus" size="xs" />
              </button>
            ) : null}
            {p.group === "mine" ? (
              <button type="button" className="tle-color-del" aria-label={`删除预设 ${p.name}`} title="删除自定义预设"
                onClick={(e) => { e.stopPropagation(); setMyPresets(deleteMyColorPreset(p.id)); }}>
                <Icon name="x" size="xs" />
              </button>
            ) : null}
          </div>;
        })}
        <button type="button" className="tle-lut-upload" data-tl="upload-lut" onClick={() => fileRef.current?.click()}>
          <span className="tle-lut-plus"><Icon name="plus" size="s" /></span>
          <span>上传参考图 / LUT</span>
        </button>
      </div>
      {libTab === "mine" && !myPresets.length ? <p className="tle-note">暂无自定义预设，可在「自定义参数」调色后点「保存预设」或上传 .cube LUT / 参考图。</p> : null}
    </> : <>
      <div className="tle-cats tle-color-pills" role="tablist" aria-label="参数分组">
        <button type="button" className={customGroup === "basic" ? "on" : ""} onClick={() => jumpGroup("basic")}>基础</button>
        <button type="button" className={customGroup === "texture" ? "on" : ""} onClick={() => jumpGroup("texture")}>质感</button>
        <button type="button" className={customGroup === "hsl" ? "on" : ""} onClick={() => jumpGroup("hsl")}>HSL</button>
      </div>
      {!available ? <p className="tle-note">请先选中画面片段或调色轨片段，或在「预设库」新增调色片段后细调参数。</p> : null}
      {cur.lutName ? <div className="tle-kv-row"><span>当前 LUT：{cur.lutName}</span><button type="button" className="pill" onClick={() => patchGrade({ lutName: undefined, lutSize: undefined, lutData: undefined })}>移除</button></div> : null}

      <div ref={basicRef} className="tle-csec" data-csec="basic">
        <div className="tle-csec-h">基础</div>
        {sliderRow("曝光", "cg-exposure", cur.exposure ?? 0, -100, 100, (v) => patchGrade({ exposure: v }))}
        {sliderRow("对比度", "cg-contrast", cur.contrast ?? 0, -100, 100, (v) => patchGrade({ contrast: v }))}
        {sliderRow("高光", "cg-highlights", cur.highlights ?? 0, -100, 100, (v) => patchGrade({ highlights: v }))}
        {sliderRow("阴影", "cg-shadows", cur.shadows ?? 0, -100, 100, (v) => patchGrade({ shadows: v }))}
        {sliderRow("色温", "cg-temp", cur.temp ?? 0, -100, 100, (v) => patchGrade({ temp: v }))}
        {sliderRow("色调", "cg-tint", cur.tint ?? 0, -100, 100, (v) => patchGrade({ tint: v }))}
        {sliderRow("饱和度", "cg-saturation", cur.saturation ?? 0, -100, 100, (v) => patchGrade({ saturation: v }))}
      </div>

      <div ref={texRef} className="tle-csec" data-csec="texture">
        <div className="tle-csec-h">质感</div>
        {sliderRow("暗角", "cg-vignette", cur.vignette ?? 0, 0, 100, (v) => patchGrade({ vignette: v }))}
        {sliderRow("颗粒", "cg-grain", cur.grain ?? 0, 0, 100, (v) => patchGrade({ grain: v }))}
        {sliderRow("锐化", "cg-sharpen", cur.sharpen ?? 0, 0, 100, (v) => patchGrade({ sharpen: v }))}
      </div>

      <div ref={hslRef} className="tle-csec" data-csec="hsl">
        <div className="tle-csec-h">HSL</div>
        <div className="tle-hsl-dots" role="tablist" aria-label="HSL 色相通道">
          {HSL_CHANNELS.map((ch) => {
            const band = cur.hsl?.[ch.key];
            const dirty = !!(band && (band.h || band.s || band.l));
            return <button key={ch.key} type="button" role="tab" aria-selected={hslCh === ch.key} data-hsl={ch.key}
              className={"tle-hsl-dot" + (hslCh === ch.key ? " on" : "") + (dirty ? " dirty" : "")}
              title={ch.label} onClick={() => setHslCh(ch.key)}>
              <i style={{ background: ch.dot }} />
              <span>{ch.label}</span>
            </button>;
          })}
        </div>
        {sliderRow("色相", `cg-hsl-${hslCh}-h`, activeBand.h ?? 0, -100, 100, (v) => patchHsl(hslCh, "h", v))}
        {sliderRow("饱和度", `cg-hsl-${hslCh}-s`, activeBand.s ?? 0, -100, 100, (v) => patchHsl(hslCh, "s", v))}
        {sliderRow("明度", `cg-hsl-${hslCh}-l`, activeBand.l ?? 0, -100, 100, (v) => patchHsl(hslCh, "l", v))}
      </div>

      <div className="tle-side-acts tle-color-foot">
        <button type="button" className="pill" data-tl="color-reset" disabled={!available || isColorGradeDefault(clip?.color)}
          onClick={() => onApply(undefined)}><Icon name="undo" size="xs" />重置参数</button>
        <button type="button" className="pill strong" data-tl="color-save" disabled={!available || isColorGradeDefault(clip?.color)}
          onClick={() => {
            const name = window.prompt("给这个自定义调色预设起个名字：", cur.presetName || `自定义调色 ${myPresets.length + 1}`);
            if (name == null) return;
            setMyPresets(saveMyColorPreset(name, cur));
            onToast(`已保存到「我的」预设：${name || "自定义调色"}`);
          }}>保存预设</button>
      </div>
    </>}
  </div>;
}
