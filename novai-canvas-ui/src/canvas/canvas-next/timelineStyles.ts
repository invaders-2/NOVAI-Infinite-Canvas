/**
 * 时间剪辑器包装样式库：
 *   · 16 套场景字幕预设（基础 / 影视风格 / 生活种草）+ 字幕语言 + 双语翻译
 *   · 9 套文字 / 影视花字预设（基础 / 影视字卡）
 */
import type { Clip } from "./timelineModel";

export type SubCategory = "all" | "basic" | "film" | "life";
export type TextCategory = "all" | "basic" | "card";

export type SubPreset = {
  id: string;
  label: string;
  category: Exclude<SubCategory, "all">;
  fontFamily: string;
  fontWeight: number;
  color: string;
  strokeColor?: string;
  strokeWidth?: number; // 相对字号比例，如 0.14
  bgColor?: string;
  bgAlpha?: number; // 0-1
  bgRadius?: number; // 相对字号比例
  shadowColor?: string;
  shadowBlur?: number; // 相对字号比例
  shadowY?: number; // 相对字号比例
  letterSpacing?: number; // em
  italic?: boolean;
  sizeMul?: number;
  secondaryColor?: string;
  previewBg: string;
};

export const SUBTITLE_LANGS: Array<{ id: string; label: string; asrCode: string }> = [
  { id: "auto", label: "自动检测语言", asrCode: "" },
  { id: "zh", label: "简体中文", asrCode: "zh" },
  { id: "en", label: "English", asrCode: "en" },
  { id: "ja", label: "日本語", asrCode: "ja" },
  { id: "ko", label: "한국어", asrCode: "ko" },
  { id: "es", label: "Español", asrCode: "es" },
  { id: "fr", label: "Français", asrCode: "fr" },
];

export const BILINGUAL_TARGETS: Array<{ id: string; label: string }> = [
  { id: "en", label: "英文" },
  { id: "zh", label: "中文" },
  { id: "ja", label: "日文" },
  { id: "ko", label: "韩文" },
];

const SANS = '-apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", sans-serif';
const SERIF = '"Songti SC", "STSong", "Noto Serif SC", "Source Han Serif SC", Georgia, serif';
const HAND = '"Kaiti SC", "STKaiti", "LXGW WenKai", "PingFang SC", cursive';
const IMPACT = '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';

export const SUBTITLE_PRESETS: SubPreset[] = [
  {
    id: "default", label: "默认样式", category: "basic",
    fontFamily: SANS, fontWeight: 600, color: "#ffffff",
    strokeColor: "rgba(0,0,0,0.85)", strokeWidth: 0.16,
    shadowColor: "rgba(0,0,0,0.45)", shadowBlur: 0.2, shadowY: 0.06,
    secondaryColor: "#e6e8ee", previewBg: "linear-gradient(135deg,#25272d,#18191e)",
  },
  {
    id: "ecom", label: "电商广告", category: "life",
    fontFamily: IMPACT, fontWeight: 800, color: "#ffe44d",
    strokeColor: "#141414", strokeWidth: 0.2,
    shadowColor: "rgba(0,0,0,0.65)", shadowBlur: 0.18, shadowY: 0.08,
    sizeMul: 1.08, secondaryColor: "#ffffff", previewBg: "linear-gradient(135deg,#332919,#1c1814)",
  },
  {
    id: "seed", label: "好物种草", category: "life",
    fontFamily: SANS, fontWeight: 700, color: "#ffffff",
    bgColor: "#ff6b4a", bgAlpha: 0.92, bgRadius: 0.35,
    shadowColor: "rgba(0,0,0,0.3)", shadowBlur: 0.16, shadowY: 0.06,
    sizeMul: 0.96, secondaryColor: "#fff4ef", previewBg: "linear-gradient(135deg,#32201d,#1a1617)",
  },
  {
    id: "cinema", label: "大师电影", category: "film",
    fontFamily: SERIF, fontWeight: 500, color: "#f6f2e9",
    shadowColor: "rgba(0,0,0,0.85)", shadowBlur: 0.28, shadowY: 0.08,
    letterSpacing: 0.12, sizeMul: 0.92, secondaryColor: "#d9d2c3",
    previewBg: "linear-gradient(135deg,#201f1c,#111113)",
  },
  {
    id: "ancient", label: "古装风", category: "film",
    fontFamily: SERIF, fontWeight: 600, color: "#f2dec0",
    strokeColor: "rgba(38,24,14,0.82)", strokeWidth: 0.12,
    shadowColor: "rgba(0,0,0,0.7)", shadowBlur: 0.25, shadowY: 0.06,
    letterSpacing: 0.14, sizeMul: 0.96, secondaryColor: "#d9c29e",
    previewBg: "linear-gradient(135deg,#2c231a,#161310)",
  },
  {
    id: "handwrite", label: "手写风", category: "life",
    fontFamily: HAND, fontWeight: 500, color: "#fffdf7",
    strokeColor: "rgba(28,26,24,0.75)", strokeWidth: 0.1,
    shadowColor: "rgba(0,0,0,0.55)", shadowBlur: 0.22, shadowY: 0.06,
    sizeMul: 1.06, secondaryColor: "#e6dfd1",
    previewBg: "linear-gradient(135deg,#292724,#171615)",
  },
  {
    id: "humanity", label: "年代人文", category: "film",
    fontFamily: SERIF, fontWeight: 500, color: "#ead8a8",
    shadowColor: "rgba(0,0,0,0.85)", shadowBlur: 0.24, shadowY: 0.08,
    letterSpacing: 0.08, sizeMul: 0.94, secondaryColor: "#cbb98b",
    previewBg: "linear-gradient(135deg,#2a251c,#141311)",
  },
  {
    id: "jdrama", label: "日剧字幕", category: "film",
    fontFamily: SANS, fontWeight: 500, color: "#f5f8fc",
    strokeColor: "rgba(14,24,38,0.85)", strokeWidth: 0.14,
    shadowColor: "rgba(10,18,30,0.55)", shadowBlur: 0.18, shadowY: 0.05,
    letterSpacing: 0.06, sizeMul: 0.92, secondaryColor: "#cfe0f5",
    previewBg: "linear-gradient(135deg,#1d2633,#13161c)",
  },
  {
    id: "minimal", label: "简约", category: "basic",
    fontFamily: SANS, fontWeight: 500, color: "#ffffff",
    shadowColor: "rgba(0,0,0,0.65)", shadowBlur: 0.2, shadowY: 0.05,
    letterSpacing: 0.04, sizeMul: 0.92, secondaryColor: "#d8dce6",
    previewBg: "linear-gradient(135deg,#24262c,#17181c)",
  },
  {
    id: "streaming", label: "流媒体", category: "basic",
    fontFamily: SANS, fontWeight: 600, color: "#ffffff",
    bgColor: "#0a0b0e", bgAlpha: 0.72, bgRadius: 0.2,
    sizeMul: 0.94, secondaryColor: "#d4d8e2",
    previewBg: "linear-gradient(135deg,#202229,#121318)",
  },
  {
    id: "translucent", label: "半透明底框", category: "basic",
    fontFamily: SANS, fontWeight: 600, color: "#f7f8fa",
    bgColor: "#14161c", bgAlpha: 0.56, bgRadius: 0.36,
    sizeMul: 0.94, secondaryColor: "#cfd4df",
    previewBg: "linear-gradient(135deg,#2a2d36,#181a20)",
  },
  {
    id: "arthouse", label: "文艺片", category: "film",
    fontFamily: SERIF, fontWeight: 400, color: "#f1efe9",
    shadowColor: "rgba(0,0,0,0.75)", shadowBlur: 0.3, shadowY: 0.06,
    letterSpacing: 0.16, italic: true, sizeMul: 0.9, secondaryColor: "#cfccc2",
    previewBg: "linear-gradient(135deg,#242321,#141413)",
  },
  {
    id: "hkretro", label: "港风复古", category: "film",
    fontFamily: SERIF, fontWeight: 700, color: "#f7c85c",
    strokeColor: "#1f1208", strokeWidth: 0.16,
    shadowColor: "rgba(0,0,0,0.75)", shadowBlur: 0.2, shadowY: 0.08,
    letterSpacing: 0.08, sizeMul: 0.98, secondaryColor: "#f0e2c0",
    previewBg: "linear-gradient(135deg,#302217,#171210)",
  },
  {
    id: "suspense", label: "悬疑暗调", category: "film",
    fontFamily: SANS, fontWeight: 600, color: "#d7e2ec",
    strokeColor: "rgba(6,10,16,0.92)", strokeWidth: 0.16,
    shadowColor: "rgba(0,0,0,0.9)", shadowBlur: 0.32, shadowY: 0.08,
    letterSpacing: 0.1, sizeMul: 0.92, secondaryColor: "#9cb0c4",
    previewBg: "linear-gradient(135deg,#182028,#0d1014)",
  },
  {
    id: "shortdrama", label: "短剧通用", category: "basic",
    fontFamily: IMPACT, fontWeight: 800, color: "#ffffff",
    strokeColor: "#000000", strokeWidth: 0.22,
    shadowColor: "rgba(0,0,0,0.65)", shadowBlur: 0.14, shadowY: 0.07,
    sizeMul: 1.06, secondaryColor: "#ffe57f",
    previewBg: "linear-gradient(135deg,#2b2c33,#16171c)",
  },
  {
    id: "vlog", label: "Vlog日常", category: "life",
    fontFamily: SANS, fontWeight: 600, color: "#1c1e24",
    bgColor: "#ffffff", bgAlpha: 0.9, bgRadius: 0.42,
    shadowColor: "rgba(0,0,0,0.22)", shadowBlur: 0.16, shadowY: 0.05,
    sizeMul: 0.92, secondaryColor: "#505563",
    previewBg: "linear-gradient(135deg,#2d3138,#1b1d22)",
  },
];

export const subPresetOf = (id?: string): SubPreset =>
  SUBTITLE_PRESETS.find((p) => p.id === id) || SUBTITLE_PRESETS[0];

export type TextPreset = {
  id: string;
  label: string;
  category: Exclude<TextCategory, "all">;
  sample: string;
  patch: Partial<Clip>;
};

export const TEXT_PRESETS: TextPreset[] = [
  {
    id: "default", label: "默认样式", category: "basic", sample: "默认样式",
    patch: {
      textPreset: "default", fontSize: 6.5, fontWeight: 600, fontFamily: SANS,
      textColor: "#ffffff", strokeColor: "#000000", strokeWidth: 0,
      bgColor: "#000000", bgAlpha: 0, bgRadius: 8, letterSpacing: 0, lineHeight: 1.3,
      animIn: "none", animOut: "none",
    },
  },
  {
    id: "highlight", label: "重点高亮", category: "basic", sample: "重点高亮",
    patch: {
      textPreset: "highlight", fontSize: 7.5, fontWeight: 800, fontFamily: IMPACT,
      textColor: "#f2ff49", strokeColor: "#111111", strokeWidth: 4,
      bgColor: "#111111", bgAlpha: 0, bgRadius: 10, letterSpacing: 0.04, lineHeight: 1.25,
      animIn: "none", animOut: "none",
    },
  },
  {
    id: "slogan", label: "产品标语", category: "basic", sample: "产品标语",
    patch: {
      textPreset: "slogan", fontSize: 6.8, fontWeight: 700, fontFamily: SANS,
      textColor: "#ffffff", strokeColor: "#000000", strokeWidth: 0,
      bgColor: "#111216", bgAlpha: 72, bgRadius: 14, letterSpacing: 0.1, lineHeight: 1.3,
      animIn: "none", animOut: "none",
    },
  },
  {
    id: "film-title", label: "电影片名", category: "card", sample: "电影片名",
    patch: {
      textPreset: "film-title", fontSize: 9.5, fontWeight: 500, fontFamily: SERIF,
      textColor: "#f5f1e6", strokeColor: "#000000", strokeWidth: 0,
      bgColor: "#000000", bgAlpha: 0, bgRadius: 0, letterSpacing: 0.24, lineHeight: 1.35,
      animIn: "none", animOut: "none",
    },
  },
  {
    id: "ancient-title", label: "古风片名", category: "card", sample: "古风片名",
    patch: {
      textPreset: "ancient-title", fontSize: 9.8, fontWeight: 600, fontFamily: SERIF,
      textColor: "#eed5ad", strokeColor: "#24160c", strokeWidth: 2,
      bgColor: "#000000", bgAlpha: 0, bgRadius: 0, letterSpacing: 0.22, lineHeight: 1.35,
      animIn: "none", animOut: "none",
    },
  },
  {
    id: "chapter", label: "章节字卡", category: "card", sample: "CHAPTER 01 · 序章",
    patch: {
      textPreset: "chapter", fontSize: 6.2, fontWeight: 600, fontFamily: SERIF,
      textColor: "#eef0f5", strokeColor: "#000000", strokeWidth: 0,
      bgColor: "#0f1014", bgAlpha: 64, bgRadius: 6, letterSpacing: 0.18, lineHeight: 1.4,
      animIn: "none", animOut: "none",
    },
  },
  {
    id: "time-place", label: "时间地点", category: "card", sample: "深夜 · 上海外滩",
    patch: {
      textPreset: "time-place", fontSize: 4.8, fontWeight: 500, fontFamily: SANS,
      textColor: "#e8ecf2", strokeColor: "#000000", strokeWidth: 1.5,
      bgColor: "#000000", bgAlpha: 38, bgRadius: 6, letterSpacing: 0.16, lineHeight: 1.35,
      align: "left", animIn: "fade", animOut: "fade",
    },
  },
  {
    id: "handnote", label: "手写批注", category: "card", sample: "手写批注",
    patch: {
      textPreset: "handnote", fontSize: 7.4, fontWeight: 500, fontFamily: HAND,
      textColor: "#fff8e8", strokeColor: "#1a1714", strokeWidth: 2,
      bgColor: "#000000", bgAlpha: 0, bgRadius: 0, letterSpacing: 0.06, lineHeight: 1.35,
      animIn: "none", animOut: "none",
    },
  },
  {
    id: "luxury-min", label: "高级简约", category: "basic", sample: "高级简约",
    patch: {
      textPreset: "luxury-min", fontSize: 6.0, fontWeight: 400, fontFamily: SANS,
      textColor: "#f7f8fb", strokeColor: "#000000", strokeWidth: 0,
      bgColor: "#000000", bgAlpha: 0, bgRadius: 0, letterSpacing: 0.28, lineHeight: 1.4,
      animIn: "none", animOut: "none",
    },
  },
];

export const textPresetOf = (id?: string): TextPreset =>
  TEXT_PRESETS.find((p) => p.id === id) || TEXT_PRESETS[0];

/** 调用现有 /api/canvas-llm 批量翻译字幕（双语字幕用），保持原顺序一一对应 */
export async function translateSubtitlesBatch(
  lines: string[],
  targetLang: string,
): Promise<string[]> {
  if (!lines.length) return [];
  const targetName = BILINGUAL_TARGETS.find((x) => x.id === targetLang)?.label || targetLang || "英文";
  const numbered = lines.map((t, i) => `${i + 1}. ${t.replace(/\s+/g, " ").trim()}`).join("\n");
  const res = await fetch("/api/canvas-llm", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      prompt: `请将以下视频字幕逐条翻译为自然、简洁的${targetName}字幕，严格保持条数与顺序一致。只返回 JSON 数组（字符串列表），不要输出任何解释或代码块标记。\n\n${numbered}`,
      system_prompt: "你是专业影视双语字幕翻译员。只输出合法 JSON 字符串数组。",
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.detail || data?.error || `翻译请求失败（${res.status}）`);
  const raw = String(data?.text || data?.content || data?.output || data?.choices?.[0]?.message?.content || "").trim();
  const jsonMatch = raw.match(/\[[\s\S]*\]/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      if (Array.isArray(parsed) && parsed.length) {
        return lines.map((_, i) => String(parsed[i] ?? "").trim());
      }
    } catch { /* fallback below */ }
  }
  const split = raw.split(/\n+/).map((s) => s.replace(/^\s*\d+[.、)\]]\s*/, "").trim()).filter(Boolean);
  return lines.map((_, i) => split[i] || "");
}
