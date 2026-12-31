/**
 * 时间剪辑器专业智能调色引擎：
 *   · 兼容旧版 { b, c, s } 百分比字段，同时支持完整基础 7 项 + 质感 3 项 + HSL 8 色分离 + 3D LUT / 参考图匹配
 *   · 42 套官方电影/年代/布光预设（首两位保留「原色」「清透」以保持既有兼容）+ 「我的」本地自定义预设库
 *   · 供预览播放、预演卡片与 WebCodecs MP4 导出共用，所见即所得
 */

export type HslColorKey = "red" | "orange" | "yellow" | "green" | "cyan" | "blue" | "purple" | "magenta";

export type HslBand = {
  h?: number; // -100..100 (色相偏移)
  s?: number; // -100..100 (饱和度偏移)
  l?: number; // -100..100 (明度偏移)
};

export type ColorGrade = {
  /** 旧版百分比字段（100 = 原样） */
  b?: number;
  c?: number;
  s?: number;
  /** 基础（-100..100，默认 0） */
  exposure?: number;
  contrast?: number;
  highlights?: number;
  shadows?: number;
  temp?: number;
  tint?: number;
  saturation?: number;
  /** 质感（0..100，默认 0） */
  vignette?: number;
  grain?: number;
  sharpen?: number;
  /** HSL 8 色分离 */
  hsl?: Partial<Record<HslColorKey, HslBand>>;
  /** 预设 / LUT 元数据 */
  presetId?: string;
  presetName?: string;
  lutName?: string;
  lutSize?: number;
  /** 紧凑 3D LUT RGB 浮点数组（长度为 size^3 * 3，值域 0..1） */
  lutData?: number[];
};

export type ColorPresetItem = {
  id: string;
  name: string;
  group: "basic" | "style" | "light" | "mine";
  grade: ColorGrade;
};

export const HSL_CHANNELS: Array<{ key: HslColorKey; label: string; dot: string; center: number; halfWidth: number }> = [
  { key: "red", label: "红", dot: "#e84c4c", center: 0, halfWidth: 24 },
  { key: "orange", label: "橙", dot: "#f08c3a", center: 30, halfWidth: 22 },
  { key: "yellow", label: "黄", dot: "#ebc944", center: 60, halfWidth: 24 },
  { key: "green", label: "绿", dot: "#4fc46a", center: 120, halfWidth: 42 },
  { key: "cyan", label: "青", dot: "#3ec6cf", center: 180, halfWidth: 32 },
  { key: "blue", label: "蓝", dot: "#4d85f0", center: 225, halfWidth: 36 },
  { key: "purple", label: "紫", dot: "#9a63e8", center: 278, halfWidth: 30 },
  { key: "magenta", label: "品红", dot: "#e058a6", center: 324, halfWidth: 28 },
];

const mk = (id: string, name: string, group: ColorPresetItem["group"], grade: ColorGrade): ColorPresetItem => ({
  id, name, group, grade: { presetId: id, presetName: name, ...grade },
});

/**
 * 官方调色预设：
 * index 0/1 固定为「原色」「清透」兼容既有回归断言；随后涵盖 LibTV 全部 42 套影视/年代/布光预设
 */
export const COLOR_PRESETS: ColorPresetItem[] = [
  mk("original", "原色", "basic", { b: 100, c: 100, s: 100 }),
  mk("clear", "清透", "basic", { b: 110, c: 105, s: 108 }),
  mk("soft", "柔和", "basic", { b: 106, c: 90, s: 90 }),
  mk("vivid", "浓郁", "basic", { b: 98, c: 115, s: 125 }),
  mk("film", "胶片", "basic", { b: 95, c: 115, s: 75, grain: 18, vignette: 16 }),
  mk("ancient-greece", "古希腊罗马", "style", { exposure: 6, contrast: 18, highlights: 12, shadows: -12, temp: 24, tint: -4, saturation: -14, vignette: 24, grain: 14 }),
  mk("korean-palace", "韩式宫廷", "style", { exposure: -4, contrast: 12, highlights: -8, shadows: 10, temp: 18, tint: 6, saturation: -18, vignette: 20, grain: 10 }),
  mk("hollywood-30s", "30年代好莱坞", "style", { exposure: -6, contrast: 26, highlights: 10, shadows: -18, temp: 14, tint: 10, saturation: -24, vignette: 34, grain: 24 }),
  mk("hepburn", "赫本风", "style", { exposure: 4, contrast: 16, highlights: 8, shadows: -8, temp: 6, tint: 4, saturation: -30, vignette: 22, grain: 14 }),
  mk("retro-street", "复古街头", "style", { exposure: -4, contrast: 20, highlights: -6, shadows: 8, temp: 12, tint: -8, saturation: -10, grain: 22, vignette: 18 }),
  mk("nostalgic-modern", "怀旧摩登", "style", { exposure: 2, contrast: 14, highlights: -10, shadows: 14, temp: 20, tint: 8, saturation: -12, grain: 16 }),
  mk("y2k", "Y2K千禧风", "style", { exposure: 8, contrast: 20, highlights: 16, shadows: 6, temp: -16, tint: 14, saturation: 22, sharpen: 20 }),
  mk("modern-minimal", "现代极简", "style", { exposure: 6, contrast: 10, highlights: -6, shadows: 8, temp: -8, tint: 0, saturation: -20, sharpen: 12 }),
  mk("near-future", "近未来", "style", { exposure: -6, contrast: 22, highlights: 14, shadows: -14, temp: -28, tint: 8, saturation: 10, sharpen: 18 }),
  mk("euro-palace", "欧洲宫廷", "style", { exposure: -6, contrast: 18, highlights: 8, shadows: -16, temp: 22, tint: 4, saturation: -8, vignette: 30, grain: 12 }),
  mk("dark-emerald", "墨绿暗调", "style", { exposure: -16, contrast: 22, highlights: -12, shadows: -20, temp: -14, tint: -24, saturation: -16, vignette: 34 }),
  mk("midnight-blue", "深夜冷蓝", "style", { exposure: -18, contrast: 20, highlights: -10, shadows: -18, temp: -36, tint: -4, saturation: -10, vignette: 30 }),
  mk("moonlight-blue", "月光蓝", "style", { exposure: -10, contrast: 14, highlights: 8, shadows: -12, temp: -30, tint: 4, saturation: -16, vignette: 24 }),
  mk("wheat-gold", "麦田金", "style", { exposure: 8, contrast: 12, highlights: 14, shadows: 8, temp: 34, tint: -6, saturation: 14, vignette: 14 }),
  mk("dune-orange", "沙丘橙", "style", { exposure: 2, contrast: 24, highlights: 10, shadows: -14, temp: 42, tint: 4, saturation: 18, vignette: 22, grain: 16 }),
  mk("night-red", "暗夜红", "style", { exposure: -16, contrast: 26, highlights: -8, shadows: -22, temp: 18, tint: 24, saturation: 14, vignette: 36 }),
  mk("pink-dusk", "粉紫黄昏", "style", { exposure: 4, contrast: 10, highlights: 12, shadows: 10, temp: 10, tint: 28, saturation: 14, vignette: 16 }),
  mk("vintage-brown", "复古暖棕", "style", { exposure: -6, contrast: 16, highlights: -8, shadows: -6, temp: 30, tint: 6, saturation: -24, vignette: 26, grain: 20 }),
  mk("classic-bw", "经典黑白", "style", { b: 100, c: 118, s: 0, contrast: 14, grain: 16, vignette: 20 }),
  mk("hk-retro", "复古港风", "style", { exposure: -6, contrast: 20, highlights: -8, shadows: 8, temp: 16, tint: -16, saturation: 12, grain: 24, vignette: 24 }),
  mk("french-rg", "法式红绿", "style", { exposure: 2, contrast: 16, highlights: 6, shadows: -6, temp: 10, tint: -10, saturation: 16, hsl: { red: { s: 24, l: -6 }, green: { h: -10, s: 22, l: -8 } } }),
  mk("wong-kar-wai", "王家卫色调", "style", { exposure: -8, contrast: 22, highlights: -10, shadows: 12, temp: 14, tint: -26, saturation: 18, grain: 28, vignette: 28, hsl: { green: { h: -12, s: 26 }, yellow: { s: 20 }, red: { s: 18 } } }),
  mk("wes-anderson", "韦斯安德森", "style", { exposure: 10, contrast: 8, highlights: 10, shadows: 16, temp: 22, tint: 10, saturation: 22, hsl: { yellow: { s: 22 }, red: { h: 8, s: 16 }, cyan: { s: 18 } } }),
  mk("red-blue-clash", "红蓝撞色", "style", { exposure: -4, contrast: 24, highlights: 8, shadows: -12, temp: -12, tint: 4, saturation: 24, hsl: { red: { s: 32 }, blue: { s: 32, l: -8 } } }),
  mk("la-la-land", "爱乐之城", "style", { exposure: 4, contrast: 18, highlights: 12, shadows: 8, temp: -10, tint: 16, saturation: 28, hsl: { purple: { s: 30 }, blue: { s: 24 }, yellow: { s: 26 } } }),
  mk("barbie-pink", "芭比粉", "style", { exposure: 10, contrast: 10, highlights: 12, shadows: 14, temp: 8, tint: 34, saturation: 24, hsl: { magenta: { s: 36, l: 8 }, red: { h: -10, s: 20 } } }),
  mk("red-green-clash", "红绿撞色", "style", { exposure: -4, contrast: 22, highlights: 6, shadows: -10, temp: 6, tint: -12, saturation: 24, hsl: { red: { s: 34 }, green: { s: 30, l: -6 } } }),
  mk("cyan-grey", "青灰冷调", "style", { exposure: -4, contrast: 14, highlights: -6, shadows: 6, temp: -22, tint: -8, saturation: -26, vignette: 18 }),
  mk("rembrandt", "伦勃朗光", "light", { exposure: -12, contrast: 30, highlights: 18, shadows: -34, temp: 16, tint: 2, saturation: -8, vignette: 42 }),
  mk("firelight", "火光", "light", { exposure: -6, contrast: 24, highlights: 20, shadows: -26, temp: 46, tint: 10, saturation: 22, vignette: 36 }),
  mk("silhouette", "剪影", "light", { exposure: -22, contrast: 42, highlights: 16, shadows: -52, saturation: -14, vignette: 34 }),
  mk("backlight", "逆光", "light", { exposure: 10, contrast: -8, highlights: 28, shadows: 18, temp: 18, tint: 4, saturation: -6, vignette: 12 }),
  mk("butterfly-light", "蝴蝶光", "light", { exposure: 8, contrast: 14, highlights: 18, shadows: -6, temp: 8, tint: 6, saturation: 6, vignette: 16 }),
  mk("cross-soft", "交叉柔光", "light", { exposure: 8, contrast: -10, highlights: 14, shadows: 20, temp: 6, tint: 4, saturation: -8 }),
  mk("noon-hard", "正午硬光", "light", { exposure: 10, contrast: 30, highlights: 24, shadows: -22, temp: 4, saturation: 10, sharpen: 22 }),
  mk("window-light", "窗光", "light", { exposure: -4, contrast: 22, highlights: 16, shadows: -24, temp: -8, tint: 0, saturation: -10, vignette: 32 }),
  mk("candlelight", "烛光", "light", { exposure: -14, contrast: 22, highlights: 14, shadows: -28, temp: 48, tint: 6, saturation: 12, vignette: 44, grain: 16 }),
  mk("split-light", "阴阳光", "light", { exposure: -10, contrast: 36, highlights: 20, shadows: -40, temp: -6, saturation: -16, vignette: 38 }),
  mk("top-light", "顶光", "light", { exposure: -6, contrast: 24, highlights: 22, shadows: -28, temp: -4, saturation: -8, vignette: 30 }),
  mk("under-light", "底光", "light", { exposure: -14, contrast: 28, highlights: 16, shadows: -30, temp: -14, tint: -8, saturation: -6, vignette: 40 }),
  mk("rim-light", "轮廓光", "light", { exposure: -8, contrast: 26, highlights: 30, shadows: -26, temp: -10, saturation: 4, sharpen: 16, vignette: 26 }),
  mk("beauty-soft", "美人柔光", "light", { exposure: 10, contrast: -6, highlights: 14, shadows: 18, temp: 10, tint: 8, saturation: 6, vignette: 10 }),
];

const MY_PRESET_KEY = "novai:timeline:colorPresets:v1";

export function loadMyColorPresets(): ColorPresetItem[] {
  try {
    const raw = localStorage.getItem(MY_PRESET_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr.filter((x) => x && typeof x.id === "string" && typeof x.name === "string" && x.grade);
  } catch { return []; }
}

export function saveMyColorPreset(name: string, grade: ColorGrade): ColorPresetItem[] {
  const cleanName = name.trim() || `我的预设 ${Date.now() % 1000}`;
  const item: ColorPresetItem = {
    id: "mine_" + Date.now().toString(36),
    name: cleanName,
    group: "mine",
    grade: { ...grade, presetId: undefined, presetName: cleanName },
  };
  const next = [item, ...loadMyColorPresets()].slice(0, 40);
  try { localStorage.setItem(MY_PRESET_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  return next;
}

export function deleteMyColorPreset(id: string): ColorPresetItem[] {
  const next = loadMyColorPresets().filter((x) => x.id !== id);
  try { localStorage.setItem(MY_PRESET_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  return next;
}

export function isColorGradeDefault(g?: ColorGrade | null): boolean {
  if (!g) return true;
  if ((g.b ?? 100) !== 100 || (g.c ?? 100) !== 100 || (g.s ?? 100) !== 100) return false;
  if (g.exposure || g.contrast || g.highlights || g.shadows || g.temp || g.tint || g.saturation) return false;
  if (g.vignette || g.grain || g.sharpen) return false;
  if (g.lutData && g.lutData.length) return false;
  if (g.hsl) {
    for (const ch of Object.values(g.hsl)) {
      if (ch && (ch.h || ch.s || ch.l)) return false;
    }
  }
  return true;
}

export function needsPixelGrade(g?: ColorGrade | null): boolean {
  if (!g) return false;
  if (g.highlights || g.shadows || g.temp || g.tint || g.vignette || g.grain || g.sharpen) return true;
  if (g.lutData && g.lutData.length) return true;
  if (g.hsl) {
    for (const ch of Object.values(g.hsl)) {
      if (ch && (ch.h || ch.s || ch.l)) return true;
    }
  }
  return false;
}

/** 快速 CSS filter 近似串（用于基础曝光/对比/饱和度，以及旧版 {b,c,s}） */
export function colorGradeToCssFilter(g?: ColorGrade | null): string {
  if (!g) return "";
  const bBase = Number.isFinite(Number(g.b)) ? Number(g.b) : 100;
  const cBase = Number.isFinite(Number(g.c)) ? Number(g.c) : 100;
  const sBase = Number.isFinite(Number(g.s)) ? Number(g.s) : 100;
  const b = Math.max(0, Math.round(bBase * (1 + (Number(g.exposure) || 0) / 140)));
  const c = Math.max(0, Math.round(cBase * (1 + (Number(g.contrast) || 0) / 140)));
  const s = Math.max(0, Math.round(sBase * (1 + (Number(g.saturation) || 0) / 100)));
  if (b === 100 && c === 100 && s === 100) return "";
  return `brightness(${b}%) contrast(${c}%) saturate(${s}%)`;
}

/** 解析标准 .cube 3D LUT（若尺寸大于 17，自动下采样到 9 或 17 以控制内存与文档大小） */
export function parseCubeLut(text: string, filename = "LUT"): { lutName: string; lutSize: number; lutData: number[] } {
  let size = 0;
  const raw: number[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.replace(/#.*$/, "").trim();
    if (!trimmed) continue;
    if (/^LUT_3D_SIZE\s+(\d+)/i.test(trimmed)) {
      size = Number(trimmed.match(/^LUT_3D_SIZE\s+(\d+)/i)![1]);
      continue;
    }
    if (/^(TITLE|DOMAIN_MIN|DOMAIN_MAX|LUT_1D_SIZE)/i.test(trimmed)) continue;
    const parts = trimmed.split(/\s+/).map(Number);
    if (parts.length >= 3 && parts.every((n) => Number.isFinite(n))) {
      raw.push(Math.max(0, Math.min(1, parts[0])), Math.max(0, Math.min(1, parts[1])), Math.max(0, Math.min(1, parts[2])));
    }
  }
  if (!size || raw.length < size * size * size * 3) {
    throw new Error("无法解析该 .cube LUT 文件，请确认是有效的 3D LUT");
  }
  // 控制序列化体积：大于 9 级时重采样到 9×9×9（2187 个数，足够平滑且不撑大画布 JSON）
  const target = size > 9 ? 9 : size;
  if (target === size) return { lutName: filename, lutSize: size, lutData: raw.slice(0, size * size * size * 3) };
  const out: number[] = [];
  for (let b = 0; b < target; b++) {
    const sb = Math.round((b / (target - 1)) * (size - 1));
    for (let g = 0; g < target; g++) {
      const sg = Math.round((g / (target - 1)) * (size - 1));
      for (let r = 0; r < target; r++) {
        const sr = Math.round((r / (target - 1)) * (size - 1));
        const idx = (sb * size * size + sg * size + sr) * 3;
        out.push(
          Math.round(raw[idx] * 1000) / 1000,
          Math.round(raw[idx + 1] * 1000) / 1000,
          Math.round(raw[idx + 2] * 1000) / 1000,
        );
      }
    }
  }
  return { lutName: filename, lutSize: target, lutData: out };
}

/** 从参考图提取色彩风格（色温、色调、曝光、对比度、饱和度、高光阴影） */
export function analyzeReferenceImage(img: HTMLImageElement, name = "参考图调色"): ColorGrade {
  const cv = document.createElement("canvas");
  cv.width = 48; cv.height = 48;
  const ctx = cv.getContext("2d")!;
  ctx.drawImage(img, 0, 0, 48, 48);
  const data = ctx.getImageData(0, 0, 48, 48).data;
  const n = data.length / 4;
  let rSum = 0, gSum = 0, bSum = 0, lumSum = 0, lumSq = 0, satSum = 0;
  let hiSum = 0, hiN = 0, loSum = 0, loN = 0;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i] / 255, g = data[i + 1] / 255, b = data[i + 2] / 255;
    rSum += r; gSum += g; bSum += b;
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    lumSum += lum; lumSq += lum * lum;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    satSum += mx > 0.01 ? (mx - mn) / mx : 0;
    if (lum > 0.65) { hiSum += lum; hiN++; }
    else if (lum < 0.35) { loSum += lum; loN++; }
  }
  const rAvg = rSum / n, gAvg = gSum / n, bAvg = bSum / n;
  const lumAvg = lumSum / n;
  const std = Math.sqrt(Math.max(0, lumSq / n - lumAvg * lumAvg));
  const satAvg = satSum / n;
  const clamp = (v: number, lo = -60, hi = 60) => Math.round(Math.max(lo, Math.min(hi, v)));
  return {
    presetName: name,
    exposure: clamp((lumAvg - 0.48) * 70, -35, 35),
    contrast: clamp((std - 0.22) * 140, -30, 40),
    highlights: hiN ? clamp((hiSum / hiN - 0.78) * 120, -30, 30) : 0,
    shadows: loN ? clamp((loSum / loN - 0.2) * 120, -35, 30) : 0,
    temp: clamp((rAvg - bAvg) * 140, -48, 48),
    tint: clamp(((rAvg + bAvg) / 2 - gAvg) * 140, -36, 36),
    saturation: clamp((satAvg - 0.34) * 110, -45, 45),
  };
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [(h * 60 + 360) % 360, s, l];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  if (s <= 0) return [l, l, l];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hk = ((h % 360) + 360) % 360 / 360;
  const tc = (t: number) => {
    const x = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  return [tc(hk + 1 / 3), tc(hk), tc(hk - 1 / 3)];
}

function sampleLut3D(data: number[], size: number, r: number, g: number, b: number): [number, number, number] {
  const s1 = size - 1;
  const rx = r * s1, gx = g * s1, bx = b * s1;
  const r0 = Math.min(s1, Math.floor(rx)), r1 = Math.min(s1, r0 + 1), fr = rx - r0;
  const g0 = Math.min(s1, Math.floor(gx)), g1 = Math.min(s1, g0 + 1), fg = gx - g0;
  const b0 = Math.min(s1, Math.floor(bx)), b1 = Math.min(s1, b0 + 1), fb = bx - b0;
  const at = (ri: number, gi: number, bi: number, ch: number) => data[(bi * size * size + gi * size + ri) * 3 + ch];
  const mix = (ch: number) => {
    const c000 = at(r0, g0, b0, ch), c100 = at(r1, g0, b0, ch);
    const c010 = at(r0, g1, b0, ch), c110 = at(r1, g1, b0, ch);
    const c001 = at(r0, g0, b1, ch), c101 = at(r1, g0, b1, ch);
    const c011 = at(r0, g1, b1, ch), c111 = at(r1, g1, b1, ch);
    const c00 = c000 + (c100 - c000) * fr;
    const c10 = c010 + (c110 - c010) * fr;
    const c01 = c001 + (c101 - c001) * fr;
    const c11 = c011 + (c111 - c011) * fr;
    const c0 = c00 + (c10 - c00) * fg;
    const c1 = c01 + (c11 - c01) * fg;
    return c0 + (c1 - c0) * fb;
  };
  return [mix(0), mix(1), mix(2)];
}

/**
 * 将高级调色（高光/阴影/色温/色调/HSL/3D LUT/暗角/颗粒/锐化）应用到当前 Canvas 帧。
 * 若只用了基础曝光/对比/饱和度且已通过 CSS filter 渲染，可选跳过像素遍历。
 */
export function applyColorGradeToCanvas(
  ctx: CanvasRenderingContext2D,
  W: number,
  H: number,
  grade: ColorGrade | undefined | null,
  includeBasicCss = true,
) {
  if (!grade || isColorGradeDefault(grade)) return;
  const exp = (Number(grade.exposure) || 0) / 100;
  const con = (Number(grade.contrast) || 0) / 100;
  const sat = (Number(grade.saturation) || 0) / 100;
  const bBase = Number.isFinite(Number(grade.b)) ? Number(grade.b) / 100 : 1;
  const cBase = Number.isFinite(Number(grade.c)) ? Number(grade.c) / 100 : 1;
  const sBase = Number.isFinite(Number(grade.s)) ? Number(grade.s) / 100 : 1;

  const hi = (Number(grade.highlights) || 0) / 100;
  const sh = (Number(grade.shadows) || 0) / 100;
  const temp = (Number(grade.temp) || 0) / 100;
  const tint = (Number(grade.tint) || 0) / 100;
  const vig = Math.max(0, Math.min(1, (Number(grade.vignette) || 0) / 100));
  const grain = Math.max(0, Math.min(1, (Number(grade.grain) || 0) / 100));
  const sharp = Math.max(0, Math.min(1, (Number(grade.sharpen) || 0) / 100));
  const hasLut = !!(grade.lutData && grade.lutSize && grade.lutData.length >= grade.lutSize ** 3 * 3);
  const activeHsl = grade.hsl
    ? HSL_CHANNELS.filter((ch) => {
      const b = grade.hsl?.[ch.key];
      return b && (b.h || b.s || b.l);
    }).map((ch) => ({ ...ch, band: grade.hsl![ch.key]! }))
    : [];

  const needPixel = hasLut || hi !== 0 || sh !== 0 || temp !== 0 || tint !== 0 || activeHsl.length > 0 || grain > 0 || sharp > 0
    || (includeBasicCss && (exp !== 0 || con !== 0 || sat !== 0 || bBase !== 1 || cBase !== 1 || sBase !== 1));

  if (needPixel && W > 0 && H > 0) {
    try {
      const img = ctx.getImageData(0, 0, W, H);
      const d = img.data;
      const mulB = includeBasicCss ? bBase * (1 + exp * 0.72) : 1;
      const mulC = includeBasicCss ? cBase * (1 + con * 0.72) : 1;
      const mulS = includeBasicCss ? sBase * (1 + sat) : 1;
      const doBasic = Math.abs(mulB - 1) > 1e-4 || Math.abs(mulC - 1) > 1e-4 || Math.abs(mulS - 1) > 1e-4;
      const lutData = hasLut ? grade.lutData! : null;
      const lutSize = hasLut ? grade.lutSize! : 0;

      // 轻量锐化（仅用水平相邻像素的 unsharp 差值，避免 3×3 全卷积拖慢帧率）
      const sharpAmt = sharp * 0.45;
      let prevR = 0, prevG = 0, prevB = 0;

      for (let i = 0, px = 0; i < d.length; i += 4, px++) {
        let r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255;

        if (doBasic) {
          r = (r * mulB - 0.5) * mulC + 0.5;
          g = (g * mulB - 0.5) * mulC + 0.5;
          b = (b * mulB - 0.5) * mulC + 0.5;
          if (Math.abs(mulS - 1) > 1e-4) {
            const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            r = lum + (r - lum) * mulS;
            g = lum + (g - lum) * mulS;
            b = lum + (b - lum) * mulS;
          }
        }
        if (hi !== 0 || sh !== 0) {
          const lum = Math.max(0, Math.min(1, 0.2126 * r + 0.7152 * g + 0.0722 * b));
          const delta = hi * lum * lum * 0.35 + sh * (1 - lum) * (1 - lum) * 0.35;
          r += delta; g += delta; b += delta;
        }
        if (temp !== 0 || tint !== 0) {
          r += temp * 0.14 + tint * 0.08;
          g -= tint * 0.12;
          b -= temp * 0.14 - tint * 0.08;
        }
        r = Math.max(0, Math.min(1, r));
        g = Math.max(0, Math.min(1, g));
        b = Math.max(0, Math.min(1, b));

        if (activeHsl.length) {
          let [h, s, l] = rgbToHsl(r, g, b);
          if (s > 0.03) {
            let dh = 0, ds = 0, dl = 0;
            for (const ch of activeHsl) {
              let diff = Math.abs(h - ch.center);
              if (diff > 180) diff = 360 - diff;
              if (diff < ch.halfWidth) {
                const w = 1 - diff / ch.halfWidth;
                dh += ((ch.band.h || 0) / 100) * 35 * w;
                ds += ((ch.band.s || 0) / 100) * 0.65 * w;
                dl += ((ch.band.l || 0) / 100) * 0.35 * w;
              }
            }
            if (dh || ds || dl) {
              [r, g, b] = hslToRgb(h + dh, Math.max(0, Math.min(1, s + ds)), Math.max(0, Math.min(1, l + dl)));
            }
          }
        }

        if (lutData) {
          [r, g, b] = sampleLut3D(lutData, lutSize, r, g, b);
        }

        if (sharpAmt > 0 && px % W > 0) {
          r += (r - prevR) * sharpAmt;
          g += (g - prevG) * sharpAmt;
          b += (b - prevB) * sharpAmt;
        }
        prevR = r; prevG = g; prevB = b;

        if (grain > 0) {
          // 确定性伪随机颗粒（不抖动闪烁）
          const seed = Math.sin(px * 12.9898 + 78.233) * 43758.5453;
          const n = ((seed - Math.floor(seed)) - 0.5) * grain * 0.16;
          r += n; g += n; b += n;
        }

        d[i] = Math.max(0, Math.min(255, Math.round(r * 255)));
        d[i + 1] = Math.max(0, Math.min(255, Math.round(g * 255)));
        d[i + 2] = Math.max(0, Math.min(255, Math.round(b * 255)));
      }
      ctx.putImageData(img, 0, 0);
    } catch { /* 跨域 tainted canvas 退回 CSS filter */ }
  }

  // 暗角（径向渐变叠加，始终可用且极快）
  if (vig > 0 && W > 0 && H > 0) {
    ctx.save();
    const rOuter = Math.hypot(W / 2, H / 2);
    const grad = ctx.createRadialGradient(W / 2, H / 2, rOuter * (0.45 - vig * 0.2), W / 2, H / 2, rOuter);
    grad.addColorStop(0, "rgba(0,0,0,0)");
    grad.addColorStop(1, `rgba(0,0,0,${(vig * 0.85).toFixed(3)})`);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);
    ctx.restore();
  }
}
