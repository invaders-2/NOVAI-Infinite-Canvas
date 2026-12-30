/**
 * 独立「脚本生成器」节点的数据模型与纯函数（无 DOM / store 依赖）。
 *
 * 节点底层仍是 kind=table，但只在 data.scriptGenerator 带显式版本标记时走脚本分支。
 * 镜头、资产都有稳定 ID；表格投影、两类提示词、批量行与执行版本都从这一份记录派生。
 */
import type { CanvasNode } from '../react-canvas/reactCanvasStore';
import type { BatchRow, TableData, TableMedia } from './table';
import { uid, type GenKind, type ModelSpec } from './model';

export const SCRIPT_MARK = 'scriptGenerator';
export const SCRIPT_VERSION = 1;
export const SCRIPT_LIMITS = { shots: 500, assets: 200, text: 20000, prompt: 20000, name: 80 };
/** 单次文本模型请求实际能带的参考图上限（与 callTableLlm 的上限一致；超限显式报错，不静默截断） */
export const SCRIPT_REF_LIMIT = 8;
export type ScriptEntry = 'script' | 'character' | 'manual';
export type ScriptStage = 1 | 2 | 3;
export type ScriptPromptSource = 'ai' | 'local' | 'manual';
export type ScriptPromptStatus = 'missing' | 'done' | 'stale' | 'failed';
export type ScriptStaticPurpose = 'representative' | 'first' | 'final';
/** 静态用途默认沿用旧的「代表画面」 */
export const SCRIPT_STATIC_PURPOSE_DEFAULT: ScriptStaticPurpose = 'representative';
export const SCRIPT_STATIC_PURPOSE_OPTIONS: Array<[ScriptStaticPurpose, string]> = [
  ['representative', '代表画面'],
  ['first', '视频首帧'],
  ['final', '最终画面'],
];
/** 兼容旧调用方的别名 */
export const SCRIPT_STATIC_PURPOSES = SCRIPT_STATIC_PURPOSE_OPTIONS;
export const STATIC_PURPOSE_LABEL: Record<ScriptStaticPurpose, string> = { representative: '代表画面', first: '视频首帧', final: '最终画面' };
export const STATIC_PURPOSE_HINT: Record<ScriptStaticPurpose, string> = {
  representative: '静态代表画面：主体、构图、环境与光线的完整定格',
  first: '视频首帧：动作开始前可见的画面状态',
  final: '最终画面：动作完成后的空间关系',
};
export function staticPurposeOf(v: unknown): ScriptStaticPurpose {
  return v === 'first' || v === 'final' || v === 'representative' ? v : SCRIPT_STATIC_PURPOSE_DEFAULT;
}
export type PromptMeta = { source: ScriptPromptSource; base: string; error?: string; updatedAt?: number };
export type ScriptImageResult = { nodeId?: string; runId?: string; batchId?: string; taskId?: string; inputVersion: string; urls: string[]; /** 视频结果的封面（poster）：与 urls 同下标；封面永远不放进视频地址 */ posters?: string[]; at?: number; };
export type ScriptShot = {
  id: string;
  duration: string;
  description: string;
  shotSize: string;
  lighting: string;
  dialogue: string;
  sound: string;
  camera: string;
  staticPrompt: string;
  videoPrompt: string;
  staticMeta?: PromptMeta;
  videoMeta?: PromptMeta;
  /** 静态词用途：代表画面 / 视频首帧 / 最终画面（旧数据缺省按代表画面） */
  staticPurpose?: ScriptStaticPurpose;
  /** 动作开始前的起点状态（视频首帧），供用户填写，自动组合不编造 */
  startState?: string;
  /** 动作完成后的终点状态（最终画面），供用户填写，自动组合不编造 */
  endState?: string;
  firstFrame: string;
  lastFrame: string;
  ratio?: string;
  refs: string[];
  assetIds: string[];
  imageResult?: ScriptImageResult;
  videoResult?: ScriptImageResult;
  createdAt?: number;
  updatedAt?: number;
};
export type ScriptAssetKind = 'character' | 'scene' | 'prop';
export const SCRIPT_ASSET_KINDS: Array<[ScriptAssetKind, string]> = [['character', '角色'], ['scene', '场景'], ['prop', '道具']];
export type ScriptAsset = { id: string; kind: ScriptAssetKind; name: string; description: string; image: string; sourceNodeId?: string; createdAt?: number; updatedAt?: number; };
export type PromptSuggestion = { shotId: string; staticPrompt?: string; videoPrompt?: string; base: string; beforeStatic: string; beforeVideo: string; createdAt: number; };
/** 图片输入的归属来源：连线 / 手动上传或引用 / 旧数据显式值（shared）。归属模式在用户连接或选择时确定并随文档保存 */
export type ScriptImageLinkKind = 'edge' | 'manual' | 'shared';
export type ScriptImageLink = { id: string; mode: 'script' | 'character'; kind: ScriptImageLinkKind; url: string; edgeId?: string; nodeId?: string; createdAt?: number };
/** 已采用镜头对应的提交快照：查看原剧本只读它，不读当前草稿 */
export type ScriptAdoptedOrigin = { entry: 'script' | 'character'; sourceText: string; characterName: string; characterDescription: string; modelName: string; imageCount: number };
export type PendingReplace = { shots: ScriptShot[]; entry: ScriptEntry; createdAt: number; sourceText?: string; character?: ScriptCharacter; origin?: ScriptAdoptedOrigin; };
export type ScriptGenerationState = { status: 'idle' | 'running' | 'failed'; error?: string; entry?: ScriptEntry; startedAt?: number; };
export type ScriptAiRun = { status: 'idle' | 'running' | 'failed' | 'done'; error?: string; shotIds: string[]; model?: string; at?: number; };
export type ScriptCharacter = { name: string; description: string; image: string; sourceNodeId?: string; useDescriptionOnly?: boolean; assetId?: string; };
export type ScriptGeneratorData = {
  kind: 'scriptGenerator'; version: 1; title: string;
  entry: ScriptEntry; sourceScript: string; requirement: string; character: ScriptCharacter;
  /** 文字模式下用户明确选择「仅发送文字」：参考图不随请求发送 */
  ignoreRefs?: boolean;
  refs: string[]; model: string; stage: ScriptStage; activeShotId: string;
  /** 图片输入来源（连线 / 手动上传或引用 / 旧数据显式值），归属模式随文档保存 */
  imageLinks: ScriptImageLink[];
  /** 当前已采用镜头的生成来源快照；手写或旧稿可能缺失 */
  origin?: ScriptAdoptedOrigin;
  shots: ScriptShot[]; assets: ScriptAsset[]; suggestions: Record<string, PromptSuggestion>;
  split: ScriptGenerationState; pendingReplace: PendingReplace | null; aiRun: ScriptAiRun | null;
  createdAt: number; updatedAt: number;
};

const now = () => Date.now();
const str = (v: unknown, n = SCRIPT_LIMITS.text) => (typeof v === 'string' ? v.slice(0, n) : '');
const bool = (v: unknown) => v === true;
const arrStr = (v: unknown, max = 40) => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim().slice(0, 4000)))].slice(0, max) : []);
const entryOf = (v: unknown): ScriptEntry => (v === 'character' || v === 'manual' || v === 'script' ? v : 'script');
const stageOf = (v: unknown): ScriptStage => (v === 2 || v === 3 || v === 1 ? v : 1);
const assetKindOf = (v: unknown): ScriptAssetKind => (v === 'scene' || v === 'prop' || v === 'character' ? v : 'character');

export function newShot(init: Partial<ScriptShot> = {}): ScriptShot {
  const t = now();
  return {
    id: str(init.id, 80) || uid('shot'), duration: str(init.duration, 40), description: str(init.description, SCRIPT_LIMITS.text),
    shotSize: str(init.shotSize, 80), lighting: str(init.lighting, 2000), dialogue: str(init.dialogue, 4000), sound: str(init.sound, 2000), camera: str(init.camera, 160),
    staticPrompt: str(init.staticPrompt, SCRIPT_LIMITS.prompt), videoPrompt: str(init.videoPrompt, SCRIPT_LIMITS.prompt),
    staticPurpose: staticPurposeOf(init.staticPurpose), startState: str(init.startState, 4000), endState: str(init.endState, 4000),
    ...(init.staticMeta ? { staticMeta: init.staticMeta } : {}), ...(init.videoMeta ? { videoMeta: init.videoMeta } : {}),
    firstFrame: str(init.firstFrame, 4000), lastFrame: str(init.lastFrame, 4000), ...(init.ratio ? { ratio: str(init.ratio, 24) } : {}),
    refs: arrStr(init.refs), assetIds: arrStr(init.assetIds, 80),
    ...(init.imageResult ? { imageResult: init.imageResult } : {}), ...(init.videoResult ? { videoResult: init.videoResult } : {}),
    createdAt: Number.isFinite(init.createdAt) ? Number(init.createdAt) : t, updatedAt: t,
  };
}
export function newAsset(kind: ScriptAssetKind = 'character', init: Partial<ScriptAsset> = {}): ScriptAsset {
  const t = now();
  return { id: str(init.id, 80) || uid('asset'), kind: assetKindOf(kind), name: str(init.name, SCRIPT_LIMITS.name) || (kind === 'scene' ? '新场景' : kind === 'prop' ? '新道具' : '新角色'), description: str(init.description, 4000), image: str(init.image, 4000), ...(init.sourceNodeId ? { sourceNodeId: str(init.sourceNodeId, 80) } : {}), createdAt: t, updatedAt: t };
}
export function emptyScriptGenerator(title = '脚本生成器'): ScriptGeneratorData {
  const t = now();
  return {
    kind: 'scriptGenerator', version: 1, title: title || '脚本生成器', entry: 'script', sourceScript: '', requirement: '',
    character: { name: '', description: '', image: '' }, refs: [], imageLinks: [], model: '', stage: 1, activeShotId: '', shots: [], assets: [],
    suggestions: {}, split: { status: 'idle' }, pendingReplace: null, aiRun: null, createdAt: t, updatedAt: t,
  };
}
export function isScriptGeneratorData(raw: unknown): raw is ScriptGeneratorData {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return r.kind === 'scriptGenerator' && r.version === 1;
}
export function isScriptNode(node: CanvasNode | undefined | null): boolean {
  if (!node || node.kind !== 'table') return false;
  const data = node.data && typeof node.data === 'object' ? node.data as { scriptGenerator?: unknown } : null;
  return !!data && isScriptGeneratorData(data.scriptGenerator);
}

function normMeta(raw: unknown): PromptMeta | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const source: ScriptPromptSource = r.source === 'ai' || r.source === 'local' || r.source === 'manual' ? r.source : 'manual';
  const meta: PromptMeta = { source, base: str(r.base, SCRIPT_LIMITS.text) };
  if (typeof r.error === 'string' && r.error.trim()) meta.error = r.error.slice(0, 2000);
  const at = Number(r.updatedAt); if (Number.isFinite(at) && at > 0) meta.updatedAt = at;
  return meta;
}
function normResult(raw: unknown): ScriptImageResult | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const urls = arrStr(r.urls, 40); if (!urls.length) return undefined;
  // 封面数组与 urls 同下标：保留空位（不能用会去重的 arrStr，否则 poster 会错位）
  const posters = Array.isArray(r.posters) ? r.posters.slice(0, 40).map((x) => (typeof x === 'string' ? x.trim().slice(0, 4000) : '')) : undefined;
  return { ...(typeof r.nodeId === 'string' && r.nodeId ? { nodeId: r.nodeId.slice(0, 80) } : {}), ...(typeof r.runId === 'string' && r.runId ? { runId: r.runId.slice(0, 80) } : {}), ...(typeof r.batchId === 'string' && r.batchId ? { batchId: r.batchId.slice(0, 80) } : {}), ...(typeof r.taskId === 'string' && r.taskId ? { taskId: r.taskId.slice(0, 120) } : {}), inputVersion: str(r.inputVersion, 160), urls, ...(posters && posters.some(Boolean) ? { posters } : {}), ...(Number.isFinite(Number(r.at)) ? { at: Number(r.at) } : {}) };
}
function normShot(raw: unknown, index: number, fallbackId?: string): ScriptShot | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = str(r.id, 80) || fallbackId || `shot-fallback-${index + 1}`;
  return {
    id, duration: str(r.duration, 40), description: str(r.description, SCRIPT_LIMITS.text), shotSize: str(r.shotSize, 80),
    lighting: str(r.lighting, 2000), dialogue: str(r.dialogue, 4000), sound: str(r.sound, 2000), camera: str(r.camera, 160),
    staticPrompt: str(r.staticPrompt, SCRIPT_LIMITS.prompt), videoPrompt: str(r.videoPrompt, SCRIPT_LIMITS.prompt),
    staticPurpose: staticPurposeOf(r.staticPurpose), startState: str(r.startState, 4000), endState: str(r.endState, 4000),
    ...(normMeta(r.staticMeta) ? { staticMeta: normMeta(r.staticMeta) } : {}), ...(normMeta(r.videoMeta) ? { videoMeta: normMeta(r.videoMeta) } : {}),
    firstFrame: str(r.firstFrame, 4000), lastFrame: str(r.lastFrame, 4000), ...(typeof r.ratio === 'string' && r.ratio.trim() ? { ratio: r.ratio.trim().slice(0, 24) } : {}),
    refs: arrStr(r.refs), assetIds: arrStr(r.assetIds, 80),
    ...(normResult(r.imageResult) ? { imageResult: normResult(r.imageResult) } : {}), ...(normResult(r.videoResult) ? { videoResult: normResult(r.videoResult) } : {}),
    ...(Number.isFinite(Number(r.createdAt)) ? { createdAt: Number(r.createdAt) } : {}), ...(Number.isFinite(Number(r.updatedAt)) ? { updatedAt: Number(r.updatedAt) } : {}),
  };
}
function normAsset(raw: unknown, index: number): ScriptAsset | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  return { id: str(r.id, 80) || `asset-fallback-${index + 1}`, kind: assetKindOf(r.kind), name: str(r.name, SCRIPT_LIMITS.name) || '未命名资产', description: str(r.description, 4000), image: str(r.image, 4000), ...(typeof r.sourceNodeId === 'string' && r.sourceNodeId ? { sourceNodeId: r.sourceNodeId.slice(0, 80) } : {}), ...(Number.isFinite(Number(r.createdAt)) ? { createdAt: Number(r.createdAt) } : {}), ...(Number.isFinite(Number(r.updatedAt)) ? { updatedAt: Number(r.updatedAt) } : {}) };
}
function normSuggestion(raw: unknown, shotId: string): PromptSuggestion | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const staticPrompt = typeof r.staticPrompt === 'string' ? r.staticPrompt.slice(0, SCRIPT_LIMITS.prompt) : undefined;
  const videoPrompt = typeof r.videoPrompt === 'string' ? r.videoPrompt.slice(0, SCRIPT_LIMITS.prompt) : undefined;
  if (staticPrompt === undefined && videoPrompt === undefined) return null;
  return { shotId: shotId || str(r.shotId, 80), ...(staticPrompt !== undefined ? { staticPrompt } : {}), ...(videoPrompt !== undefined ? { videoPrompt } : {}), base: str(r.base, SCRIPT_LIMITS.text), beforeStatic: str(r.beforeStatic, SCRIPT_LIMITS.prompt), beforeVideo: str(r.beforeVideo, SCRIPT_LIMITS.prompt), createdAt: Number.isFinite(Number(r.createdAt)) ? Number(r.createdAt) : now() };
}
function normCharacter(raw: unknown): ScriptCharacter {
  const charRaw = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  return { name: str(charRaw.name, 80), description: str(charRaw.description, 4000), image: str(charRaw.image, 4000), ...(typeof charRaw.sourceNodeId === 'string' && charRaw.sourceNodeId ? { sourceNodeId: str(charRaw.sourceNodeId, 80) } : {}), ...(bool(charRaw.useDescriptionOnly) ? { useDescriptionOnly: true } : {}), ...(typeof charRaw.assetId === 'string' && charRaw.assetId ? { assetId: str(charRaw.assetId, 80) } : {}) };
}
function normImageLink(raw: unknown, index: number): ScriptImageLink | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const url = str(r.url, 4000).trim(); if (!url) return null;
  const id = str(r.id, 120) || `link-fallback-${index + 1}`;
  const mode: 'script' | 'character' = r.mode === 'character' ? 'character' : 'script';
  const kind: ScriptImageLinkKind = r.kind === 'edge' || r.kind === 'manual' ? r.kind : 'shared';
  return { id, mode, kind, url, ...(typeof r.edgeId === 'string' && r.edgeId ? { edgeId: str(r.edgeId, 80) } : {}), ...(typeof r.nodeId === 'string' && r.nodeId ? { nodeId: str(r.nodeId, 80) } : {}), ...(Number.isFinite(Number(r.createdAt)) ? { createdAt: Number(r.createdAt) } : {}) };
}
function normOrigin(raw: unknown): ScriptAdoptedOrigin | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  return { entry: r.entry === 'character' ? 'character' : 'script', sourceText: str(r.sourceText, SCRIPT_LIMITS.text), characterName: str(r.characterName, 80), characterDescription: str(r.characterDescription, 4000), modelName: str(r.modelName, 200), imageCount: Math.max(0, Math.floor(Number(r.imageCount) || 0)) };
}
/** 归一化并保留所有脚本字段：保存 / 重载往返不丢 data.scriptGenerator。 */
export function normalizeScriptGenerator(raw: unknown): ScriptGeneratorData | null {
  if (!isScriptGeneratorData(raw)) return null;
  const r = raw as unknown as Record<string, unknown>;
  const shots = (Array.isArray(r.shots) ? r.shots : []).slice(0, SCRIPT_LIMITS.shots).map((x, i) => normShot(x, i)).filter((x): x is ScriptShot => !!x);
  const assets = (Array.isArray(r.assets) ? r.assets : []).slice(0, SCRIPT_LIMITS.assets).map((x, i) => normAsset(x, i)).filter((x): x is ScriptAsset => !!x);
  const suggestions: Record<string, PromptSuggestion> = {};
  if (r.suggestions && typeof r.suggestions === 'object') {
    for (const [k, v] of Object.entries(r.suggestions as Record<string, unknown>)) {
      const s = normSuggestion(v, k); if (s) suggestions[k] = s;
    }
  }
  const character: ScriptCharacter = normCharacter(r.character);
  const splitRaw = r.split && typeof r.split === 'object' ? r.split as Record<string, unknown> : {};
  const splitStatus = splitRaw.status === 'running' || splitRaw.status === 'failed' || splitRaw.status === 'idle' ? splitRaw.status : 'idle';
  const split: ScriptGenerationState = { status: splitStatus, ...(typeof splitRaw.error === 'string' && splitRaw.error ? { error: splitRaw.error.slice(0, 2000) } : {}), ...(splitRaw.entry ? { entry: entryOf(splitRaw.entry) } : {}), ...(Number.isFinite(Number(splitRaw.startedAt)) ? { startedAt: Number(splitRaw.startedAt) } : {}) };
  let pendingReplace: PendingReplace | null = null;
  if (r.pendingReplace && typeof r.pendingReplace === 'object') {
    const pr = r.pendingReplace as Record<string, unknown>;
    const ps = (Array.isArray(pr.shots) ? pr.shots : []).slice(0, SCRIPT_LIMITS.shots).map((x, i) => normShot(x, i)).filter((x): x is ScriptShot => !!x);
    const origin = normOrigin(pr.origin);
    if (ps.length) pendingReplace = { shots: ps, entry: entryOf(pr.entry), createdAt: Number.isFinite(Number(pr.createdAt)) ? Number(pr.createdAt) : now(), ...(typeof pr.sourceText === 'string' ? { sourceText: pr.sourceText.slice(0, SCRIPT_LIMITS.text) } : {}), ...(pr.character && typeof pr.character === 'object' ? { character: normCharacter(pr.character) } : {}), ...(origin ? { origin } : {}) };
  }
  const aiRaw = r.aiRun && typeof r.aiRun === 'object' ? r.aiRun as Record<string, unknown> : null;
  const aiRun: ScriptAiRun | null = aiRaw ? { status: aiRaw.status === 'running' || aiRaw.status === 'failed' || aiRaw.status === 'done' ? aiRaw.status : 'idle', ...(typeof aiRaw.error === 'string' && aiRaw.error ? { error: aiRaw.error.slice(0, 2000) } : {}), shotIds: arrStr(aiRaw.shotIds, 100), ...(typeof aiRaw.model === 'string' && aiRaw.model ? { model: aiRaw.model.slice(0, 200) } : {}), ...(Number.isFinite(Number(aiRaw.at)) ? { at: Number(aiRaw.at) } : {}) } : null;
  const activeShotId = str(r.activeShotId, 80);
  const title = str(r.title, 120) || '脚本生成器';
  const imageLinks = (Array.isArray(r.imageLinks) ? r.imageLinks : []).slice(0, 160).map((x, i) => normImageLink(x, i)).filter((x): x is ScriptImageLink => !!x);
  const origin = normOrigin(r.origin);
  return {
    kind: 'scriptGenerator', version: 1, title,
    entry: entryOf(r.entry), sourceScript: str(r.sourceScript, SCRIPT_LIMITS.text), requirement: str(r.requirement, SCRIPT_LIMITS.text), character,
    ...(bool(r.ignoreRefs) ? { ignoreRefs: true } : {}),
    refs: arrStr(r.refs), imageLinks, ...(origin ? { origin } : {}), model: str(r.model, 200), stage: stageOf(r.stage), activeShotId: shots.some((s) => s.id === activeShotId) ? activeShotId : (shots[0]?.id || ''),
    shots, assets, suggestions, split, pendingReplace, aiRun,
    createdAt: Number.isFinite(Number(r.createdAt)) ? Number(r.createdAt) : now(), updatedAt: Number.isFinite(Number(r.updatedAt)) ? Number(r.updatedAt) : now(),
  };
}
export function scriptOf(node: CanvasNode): ScriptGeneratorData {
  const raw = node.data && typeof node.data === 'object' ? (node.data as { scriptGenerator?: unknown }).scriptGenerator : undefined;
  return normalizeScriptGenerator(raw) || emptyScriptGenerator();
}
export function withScriptGenerator(node: CanvasNode, next: ScriptGeneratorData): CanvasNode {
  const norm = normalizeScriptGenerator(next) || emptyScriptGenerator();
  return { ...node, kind: 'table', text: norm.title, data: { ...(node.data && typeof node.data === 'object' ? node.data : {}), scriptGenerator: norm, table: scriptTableOf(norm) } };
}

/* ---------- 表格投影 / 提示词 ---------- */
export const SCRIPT_PROMPT_COLUMNS = ['静态绘图提示词', '动态视频提示词'];
export function shotDurationSec(shot: ScriptShot): number {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(?:s|秒)?\s*$/i.exec(String(shot.duration || ''));
  const n = m ? Number(m[1]) : NaN;
  return Number.isFinite(n) && n > 0 && n <= 36000 ? n : 0;
}
export type PromptScriptContext = Pick<ScriptGeneratorData, 'assets' | 'refs'>;
export type PromptFieldWhich = 'static' | 'video';
const cleanPromptText = (v: unknown): string => String(v ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
const cleanField = (v: unknown): string => {
  let s = cleanPromptText(v).replace(/\s+/g, ' ');
  // 折叠拼接产生或用户误输入的连续标点（。；、；。、、，，等），保留单个有意义的标点
  s = s.replace(/([，,；;、。])(?:\s*[，,；;、。])+/g, (m) => (m.includes('。') ? '。' : m.includes('；') ? '；' : (m.includes('，') || m.includes(',')) ? '，' : '、'));
  s = s.replace(/^[\s,，;；、。.]+/, '').replace(/[\s,，;；、。.]+$/, '');
  return s;
};
const SHOT_LABEL_PREFIX = /^\s*(?:镜头\s*(?:[0-9０-９]+|[一二三四五六七八九十百千万零〇两]+)|镜号\s*(?:[0-9０-９]+|[一二三四五六七八九十百千万零〇两]+)?|第\s*(?:[0-9０-９]+|[一二三四五六七八九十百千万零〇两]+)\s*镜)\s*(?:[:：、.．\-—]\s*|\s+)/;
/** 自动组合时去掉「镜头二：」这类镜号标签前缀；不改写原始 shot.description，也不用于手写提示词 */
export function stripShotLabelPrefix(text: string): string {
  return String(text ?? '').replace(SHOT_LABEL_PREFIX, '');
}
function joinPromptClauses(parts: string[]): string {
  let out = '';
  for (const raw of parts) {
    const p = cleanField(raw); if (!p) continue;
    if (!out) { out = p; continue; }
    out += (/[！？!?…]$/.test(out) ? ' ' : '；') + p;
  }
  return out;
}
function finishPrompt(body: string): string {
  const t = String(body || '').trim(); if (!t) return '';
  return /[。！？!?…]$/.test(t) ? t : `${t}。`;
}
const LIGHTING_WORD = /(?:氛围|光影|光线|光效|光照|光感|灯光|阳光|月光|星光|逆光|侧光|顶光|底光|柔光|硬光|冷光|暖光|阴影|影子|倒影|明暗|光)/;
const LIGHTING_GENERIC = /(?:柔和|自然|温暖|明亮|昏暗|冷色|暖色|光线|光影|氛围|效果|形成|的|与|和|及|并|感觉)/g;
function lightingClause(lighting: string): string {
  const t = cleanField(lighting); if (!t) return '';
  // 已含光影/氛围/光，或已是完整句子/较长描述时不再机械追加「光影氛围」
  const complete = LIGHTING_WORD.test(t) || /[，,。；;！？!?]/.test(t) || t.length > 16;
  return complete ? t : `${t}光影氛围`;
}
function lightingAlreadyIn(description: string, lighting: string): boolean {
  const d = cleanPromptText(description).replace(/\s+/g, ' ');
  const l = cleanField(lighting); if (!d || !l) return false;
  if (d.includes(l)) return true;
  const core = l.replace(LIGHTING_GENERIC, '');
  if (core.length >= 2 && (d.includes(core) || [...core].every((ch) => d.includes(ch)))) return true;
  if (core.length === 0 && LIGHTING_WORD.test(d)) return true;
  return false;
}
function cameraAlreadyInText(camera: string, description: string): boolean {
  const c = camera.replace(/\s+/g, ''); const d = description.replace(/\s+/g, '');
  if (!c || !d) return false;
  if (c.length >= 2 && d.includes(c)) return true;
  if (/(?:镜头|运镜|机位)/.test(d) && d.includes(c)) return true;
  if (c.length >= 3) {
    const core = c.replace(/(?:镜头|摄影机|机位|轻轻|缓缓|缓慢|慢慢|逐渐|平稳|平滑|快速|迅速|微微)/g, '');
    if (core.length >= 2 && d.includes(core)) return true;
  }
  return false;
}
function relatedAssetList(script: PromptScriptContext | undefined, shot: ScriptShot): ScriptAsset[] {
  if (!script) return [];
  const byId = new Map(script.assets.map((a) => [a.id, a]));
  const seen = new Set<string>(); const out: ScriptAsset[] = [];
  for (const id of shot.assetIds) { if (seen.has(id)) continue; seen.add(id); const a = byId.get(id); if (a) out.push(a); }
  return out;
}
function assetPromptClause(script: PromptScriptContext | undefined, shot: ScriptShot): string {
  const items = relatedAssetList(script, shot).map((a) => {
    const name = cleanField(a.name); const desc = cleanField(a.description);
    return name ? (desc ? `${name}（${desc}）` : name) : desc;
  }).filter(Boolean);
  return items.length ? `关联素材：${items.join('、')}` : '';
}
function refOrderPromptClause(script: PromptScriptContext | undefined, shot: ScriptShot): string {
  if (!script) return '';
  const refs = shotEffectiveRefs(script, shot);
  return refs.length ? `参考图顺序：${refs.map((r) => r.label).join(' → ')}` : '';
}
const shotDescription = (shot: ScriptShot): string => cleanField(stripShotLabelPrefix(shot.description));
const shotState = (v: string | undefined): string => cleanField(v || '');
export function promptSourceSignature(shot: ScriptShot, assets: ScriptAsset[], which: 'static' | 'video' = 'video', sharedRefs: string[] = []): string {
  const byId = new Map(assets.map((a) => [a.id, a]));
  const seen = new Set<string>(); const relatedParts: string[] = [];
  for (const id of shot.assetIds) { if (seen.has(id)) continue; seen.add(id); const a = byId.get(id); if (a) relatedParts.push(`${a.id}:${a.name}:${a.description}:${a.image}`); }
  const shared = (sharedRefs || []).map((u) => String(u || '').trim()).filter(Boolean).join('\u001e');
  const purpose = staticPurposeOf(shot.staticPurpose);
  const base = which === 'static'
    ? [shot.description, shot.shotSize, shot.lighting, purpose, shot.startState || '', shot.endState || '']
    : [shot.description, shot.shotSize, shot.lighting, shot.dialogue, shot.sound, shot.camera, shot.duration, purpose, shot.startState || '', shot.endState || ''];
  return [...base, shared, shot.refs.join(','), relatedParts.join('|')].join('\u001f');
}
export function composeStaticPrompt(shot: ScriptShot, script?: PromptScriptContext): string {
  const purpose = staticPurposeOf(shot.staticPurpose);
  const description = shotDescription(shot);
  const startState = shotState(shot.startState);
  const endState = shotState(shot.endState);
  // 首帧看开始前状态、最终画面看完成后状态；缺状态字段时退回画面描述，不凭空编造主体 / 方向 / 场景
  const primary = purpose === 'first' ? (startState || description) : purpose === 'final' ? (endState || description) : description;
  const extra: string[] = [];
  const shotSize = cleanField(shot.shotSize);
  if (shotSize) extra.push(/构图$/.test(shotSize) ? shotSize : `${shotSize}构图`);
  const lighting = cleanField(shot.lighting);
  if (lighting && !lightingAlreadyIn(`${primary} ${description}`, lighting)) {
    const clause = lightingClause(lighting); if (clause) extra.push(clause);
  }
  const assets = assetPromptClause(script, shot); if (assets) extra.push(assets);
  const refs = refOrderPromptClause(script, shot); if (refs) extra.push(refs);
  const main = primary ? `画面：${primary}` : '';
  const extraText = extra.length ? extra.join('，') : '';
  if (!main && !extraText) return '';
  const tail = purpose === 'first'
    ? '静态画面，定格动作开始前的可见状态，无文字水印'
    : purpose === 'final'
      ? '静态画面，呈现动作完成后的空间关系，无文字水印'
      : '主体清晰，构图完整，静态画面，无文字水印';
  return finishPrompt(joinPromptClauses([main, extraText, tail]));
}
export function composeVideoPrompt(shot: ScriptShot, script?: PromptScriptContext): string {
  const description = shotDescription(shot);
  const startState = shotState(shot.startState);
  const endState = shotState(shot.endState);
  const camera = cleanField(shot.camera);
  const shotSize = cleanField(shot.shotSize);
  const lighting = cleanField(shot.lighting);
  const duration = shotDurationSec(shot);
  if (!description && !startState && !endState && !camera && !shotSize && !lighting) return '';
  const motion: string[] = [];
  if (description) motion.push(description);
  if (camera && !cameraAlreadyInText(camera, description)) motion.push(`运镜：${camera}`);
  if (duration > 0) motion.push(`时长约 ${Number.isInteger(duration) ? duration : Math.round(duration * 100) / 100} 秒`);
  if (shotSize) motion.push(`景别：${shotSize}`);
  if (lighting && !lightingAlreadyIn(`${startState} ${description} ${endState}`, lighting)) {
    const clause = lightingClause(lighting);
    if (clause) motion.push(/^(?:光影|光线|氛围|灯光)/.test(clause) ? clause : `光影：${clause}`);
  }
  const assets = assetPromptClause(script, shot); if (assets) motion.push(assets);
  const refs = refOrderPromptClause(script, shot); if (refs) motion.push(refs);
  // 顺序固定：起点状态 → 运动描述（描述 / 运镜 / 时长）→ 终点状态；不自动补动作方向，避免意外反向
  const parts: string[] = [];
  if (startState) parts.push(`起点：${startState}`);
  if (motion.length) parts.push(`运动：${motion.join('，')}`);
  if (endState) parts.push(`终点：${endState}`);
  if (!parts.length) return '';
  return finishPrompt(joinPromptClauses([...parts, '动作连贯自然，镜头运动平稳，节奏与画面情绪一致，无文字水印']));
}
export function composeShotPrompts(script: ScriptGeneratorData, shot: ScriptShot, which: 'static' | 'video' | 'both' = 'both'): { staticPrompt: string; videoPrompt: string } {
  const wantStatic = which === 'static' || which === 'both';
  const wantVideo = which === 'video' || which === 'both';
  return {
    staticPrompt: wantStatic ? composeStaticPrompt(shot, script) : '',
    videoPrompt: wantVideo ? composeVideoPrompt(shot, script) : '',
  };
}
export function effectiveStaticPrompt(shot: ScriptShot, script?: PromptScriptContext): string {
  return shot.staticPrompt.trim() || composeStaticPrompt(shot, script);
}
export function effectiveVideoPrompt(shot: ScriptShot, script?: PromptScriptContext): string {
  return shot.videoPrompt.trim() || composeVideoPrompt(shot, script);
}
export function promptStatus(shot: ScriptShot, which: 'static' | 'video', assets: ScriptAsset[], sharedRefs: string[] = []): ScriptPromptStatus {
  const text = which === 'static' ? shot.staticPrompt : shot.videoPrompt;
  if (!text.trim()) return 'missing';
  const meta = which === 'static' ? shot.staticMeta : shot.videoMeta;
  if (meta?.error) return 'failed';
  if (meta?.base && meta.base !== promptSourceSignature(shot, assets, which, sharedRefs)) return 'stale';
  return 'done';
}
export const PROMPT_STATUS_LABEL: Record<ScriptPromptStatus, string> = { missing: '缺失', done: '已完成', stale: '待复核', failed: '失败' };
export function shotPromptStatus(shot: ScriptShot, assets: ScriptAsset[], sharedRefs: string[] = []): { key: ScriptPromptStatus; label: string } {
  const a = promptStatus(shot, 'static', assets, sharedRefs); const b = promptStatus(shot, 'video', assets, sharedRefs);
  if (a === 'failed' || b === 'failed') return { key: 'failed', label: '失败' };
  if (a === 'stale' || b === 'stale') return { key: 'stale', label: '待复核' };
  if (a === 'missing' && b === 'missing') return { key: 'missing', label: '缺失' };
  return { key: 'done', label: '已完成' };
}
export function scriptTableOf(script: ScriptGeneratorData): TableData {
  const columns = ['镜号', '时长', '画面描述', '景别', '光影氛围', '对白或旁白', '音效', '运镜', '提示词状态', '静态绘图提示词', '动态视频提示词', '首帧', '尾帧', '关联资产'];
  const assetsById = new Map(script.assets.map((a) => [a.id, a]));
  const rows = script.shots.map((s, i) => [String(i + 1), s.duration, s.description, s.shotSize, s.lighting, s.dialogue, s.sound, s.camera, shotPromptStatus(s, script.assets, script.refs).label, s.staticPrompt, s.videoPrompt, s.firstFrame, s.lastFrame, s.assetIds.map((id) => assetsById.get(id)?.name).filter(Boolean).join('、')]);
  const roles = ['label', 'dur', 'prompt', '', '', '', '', '', '', 'prompt', 'prompt', 'first', 'last', 'skip'];
  const types = ['number', 'text', 'text', 'single', '', '', '', 'single', '', 'text', 'text', 'image', 'image', 'text'];
  return { kind: 'table', version: 1, title: script.title || '脚本生成器', columns, rows, roles, types };
}
export function scriptPromptStatusCounts(script: ScriptGeneratorData): Record<ScriptPromptStatus, number> {
  const out: Record<ScriptPromptStatus, number> = { missing: 0, done: 0, stale: 0, failed: 0 };
  script.shots.forEach((s) => { const st = shotPromptStatus(s, script.assets, script.refs).key; out[st] += 1; });
  return out;
}
export function scriptDurationSummary(script: ScriptGeneratorData): { total: number; missingDescription: string[]; invalidDuration: string[]; validCount: number } {
  let total = 0; const missingDescription: string[] = []; const invalidDuration: string[] = []; let validCount = 0;
  for (const s of script.shots) {
    if (!s.description.trim()) missingDescription.push(s.id);
    const d = shotDurationSec(s);
    if (d > 0) { total += d; validCount += 1; } else if (s.duration.trim()) invalidDuration.push(s.id);
  }
  return { total: Math.round(total * 100) / 100, missingDescription, invalidDuration, validCount };
}
export function durationWarningOf(shot: ScriptShot, model: ModelSpec | undefined): string {
  const d = shotDurationSec(shot);
  if (!(d > 0)) return '';
  const list = (model?.durs || []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  if (!list.length) return '';
  if (list.includes(d)) return '';
  return `${model?.name || '视频模型'}支持 ${list.join(' / ')} 秒，当前 ${d} 秒会按模型能力调整`;
}

/* ---------- 镜头 / 资产纯操作 ---------- */
export function patchShot(script: ScriptGeneratorData, shotId: string, fn: (s: ScriptShot) => ScriptShot): ScriptGeneratorData {
  const t = now(); let changed = false;
  const shots = script.shots.map((s) => { if (s.id !== shotId) return s; changed = true; return { ...fn(s), id: s.id, updatedAt: t }; });
  return changed ? { ...script, shots, updatedAt: t } : script;
}
export function addShotAt(script: ScriptGeneratorData, at?: number, init: Partial<ScriptShot> = {}): { script: ScriptGeneratorData; shot: ScriptShot } {
  if (script.shots.length >= SCRIPT_LIMITS.shots) return { script, shot: script.shots[script.shots.length - 1] };
  const shot = newShot(init); const idx = Math.max(0, Math.min(script.shots.length, at == null ? script.shots.length : Math.floor(at)));
  const shots = [...script.shots.slice(0, idx), shot, ...script.shots.slice(idx)];
  return { script: { ...script, shots, activeShotId: shot.id, updatedAt: now() }, shot };
}
export function duplicateShot(script: ScriptGeneratorData, shotId: string): { script: ScriptGeneratorData; shot?: ScriptShot } {
  const idx = script.shots.findIndex((s) => s.id === shotId); if (idx < 0) return { script };
  const src = script.shots[idx]; const copy = newShot({ ...src, id: uid('shot'), staticMeta: src.staticMeta, videoMeta: src.videoMeta, firstFrame: '', lastFrame: '', imageResult: undefined, videoResult: undefined });
  const shots = [...script.shots.slice(0, idx + 1), copy, ...script.shots.slice(idx + 1)];
  return { script: { ...script, shots, activeShotId: copy.id, updatedAt: now() }, shot: copy };
}
export function removeShot(script: ScriptGeneratorData, shotId: string): ScriptGeneratorData {
  const shots = script.shots.filter((s) => s.id !== shotId); if (shots.length === script.shots.length) return script;
  const suggestions = { ...script.suggestions }; delete suggestions[shotId];
  // 镜头全部删空后旧稿已不存在：清掉原稿来源，之后手写重建不会继续显示上一稿原文
  return { ...script, shots, suggestions, activeShotId: script.activeShotId === shotId ? (shots[0]?.id || '') : script.activeShotId, ...(shots.length ? {} : { origin: undefined }), updatedAt: now() };
}
export function moveShot(script: ScriptGeneratorData, shotId: string, dir: -1 | 1): ScriptGeneratorData {
  const i = script.shots.findIndex((s) => s.id === shotId); const j = i + dir;
  if (i < 0 || j < 0 || j >= script.shots.length) return script;
  const shots = script.shots.slice(); const [x] = shots.splice(i, 1); shots.splice(j, 0, x);
  return { ...script, shots, updatedAt: now() };
}
export function patchAsset(script: ScriptGeneratorData, assetId: string, patch: Partial<ScriptAsset>): ScriptGeneratorData {
  const t = now(); let changed = false;
  const assets = script.assets.map((a) => { if (a.id !== assetId) return a; changed = true; return { ...a, ...patch, id: a.id, updatedAt: t }; });
  return changed ? { ...script, assets, updatedAt: t } : script;
}
export function addAsset(script: ScriptGeneratorData, kind: ScriptAssetKind, init: Partial<ScriptAsset> = {}): { script: ScriptGeneratorData; asset?: ScriptAsset } {
  if (script.assets.length >= SCRIPT_LIMITS.assets) return { script };
  const asset = newAsset(kind, init); return { script: { ...script, assets: [...script.assets, asset], updatedAt: now() }, asset };
}
export function removeAsset(script: ScriptGeneratorData, assetId: string): { script: ScriptGeneratorData; affected: string[] } {
  const affected = script.shots.filter((s) => s.assetIds.includes(assetId)).map((s) => s.id);
  if (!script.assets.some((a) => a.id === assetId)) return { script, affected };
  return { script: { ...script, assets: script.assets.filter((a) => a.id !== assetId), shots: script.shots.map((s) => s.assetIds.includes(assetId) ? { ...s, assetIds: s.assetIds.filter((x) => x !== assetId) } : s), updatedAt: now() }, affected };
}
export function setAssetShots(script: ScriptGeneratorData, assetId: string, shotIds: string[]): ScriptGeneratorData {
  if (!script.assets.some((a) => a.id === assetId)) return script;
  const set = new Set(shotIds);
  return { ...script, shots: script.shots.map((s) => {
    const on = set.has(s.id); const has = s.assetIds.includes(assetId);
    if (on === has) return s;
    return { ...s, assetIds: on ? [...s.assetIds, assetId] : s.assetIds.filter((x) => x !== assetId), updatedAt: now() };
  }), updatedAt: now() };
}
export function assetUsage(script: ScriptGeneratorData, assetId: string): Array<{ shotId: string; index: number }> {
  const out: Array<{ shotId: string; index: number }> = [];
  script.shots.forEach((s, i) => { if (s.assetIds.includes(assetId)) out.push({ shotId: s.id, index: i }); });
  return out;
}
export function shotEffectiveRefs(script: Pick<ScriptGeneratorData, 'refs' | 'assets'>, shot: ScriptShot): Array<{ url: string; label: string; origin: 'shared' | 'asset' | 'shot' }> {
  const out: Array<{ url: string; label: string; origin: 'shared' | 'asset' | 'shot' }> = []; const seen = new Set<string>();
  const push = (url: string, label: string, origin: 'shared' | 'asset' | 'shot') => { const u = String(url || '').trim(); if (!u || seen.has(u)) return; seen.add(u); out.push({ url: u, label, origin }); };
  script.refs.forEach((u, i) => push(u, `参考图 ${i + 1}`, 'shared'));
  for (const id of shot.assetIds) { const a = script.assets.find((x) => x.id === id); if (a && a.image) push(a.image, a.name || '资产', 'asset'); }
  shot.refs.forEach((u, i) => push(u, `镜头参考 ${i + 1}`, 'shot'));
  return out;
}

/* ---------- 本地提示词批量组合 / 手改保护 / 逐条预览 ---------- */
export type LocalPromptReason = 'missing' | 'stale-local' | 'protected-manual' | 'protected-ai' | 'protected-legacy' | 'protected-failed' | 'unchanged';
export type LocalPromptChange = {
  shotId: string; shotIndex: number; which: PromptFieldWhich;
  before: string; after: string; changed: boolean; protected: boolean;
  action: 'fill' | 'update' | 'keep';
  reason: LocalPromptReason; status: ScriptPromptStatus; metaSource?: ScriptPromptSource;
};
export type LocalPromptPreview = {
  items: LocalPromptChange[];
  changed: LocalPromptChange[];
  protected: LocalPromptChange[];
  unchanged: LocalPromptChange[];
  summary: { total: number; changed: number; filled: number; updated: number; protected: number; unchanged: number };
};
export type LocalPromptComposeOptions = {
  shotIds?: string[];
  which?: 'static' | 'video' | 'both';
  /** 补齐空提示词（默认 true） */
  fillMissing?: boolean;
  /** 仅更新未被手改、本地组合且源字段已变化的待更新项（默认 false，批量只补缺失） */
  updateStale?: boolean;
};
/** 纯函数：逐条给出手动/已确认保护、补齐缺失或更新待复核项的 before/after/changed/protected 预览，不发任何请求 */
export function previewLocalPromptCompose(script: ScriptGeneratorData, opts: LocalPromptComposeOptions = {}): LocalPromptPreview {
  const wantStatic = opts.which !== 'video';
  const wantVideo = opts.which !== 'static';
  const only = opts.shotIds ? new Set(opts.shotIds) : null;
  const fillMissing = opts.fillMissing !== false;
  const updateStale = opts.updateStale === true;
  const items: LocalPromptChange[] = [];
  script.shots.forEach((shot, index) => {
    if (only && !only.has(shot.id)) return;
    const fields: PromptFieldWhich[] = [];
    if (wantStatic) fields.push('static');
    if (wantVideo) fields.push('video');
    for (const which of fields) {
      const before = which === 'static' ? shot.staticPrompt : shot.videoPrompt;
      const meta = which === 'static' ? shot.staticMeta : shot.videoMeta;
      const after = which === 'static' ? composeStaticPrompt(shot, script) : composeVideoPrompt(shot, script);
      const status = promptStatus(shot, which, script.assets, script.refs);
      let reason: LocalPromptReason = 'unchanged';
      let action: 'fill' | 'update' | 'keep' = 'keep';
      let isProtected = false;
      if (!before.trim()) {
        reason = 'missing';
        if (fillMissing && after) action = 'fill';
      } else if (meta?.error) {
        isProtected = true; reason = 'protected-failed';
      } else if (!meta) {
        // 旧数据或手写但没有 meta 的非空提示词，视为手写保护
        isProtected = true; reason = 'protected-legacy';
      } else if (meta.source === 'manual') {
        isProtected = true; reason = 'protected-manual';
      } else if (meta.source === 'ai') {
        // 已接受的 AI 词属于用户已确认内容，同样不被本地批量覆盖
        isProtected = true; reason = 'protected-ai';
      } else if (status === 'stale') {
        reason = 'stale-local';
        if (updateStale && !isProtected && after && after !== before) action = 'update';
      }
      const item: LocalPromptChange = {
        shotId: shot.id, shotIndex: index, which, before, after,
        changed: action !== 'keep', protected: isProtected, action, reason, status,
        ...(meta?.source ? { metaSource: meta.source } : {}),
      };
      items.push(item);
    }
  });
  const changed = items.filter((i) => i.changed);
  const protectedItems = items.filter((i) => i.protected);
  const unchanged = items.filter((i) => !i.changed && !i.protected);
  return {
    items, changed, protected: protectedItems, unchanged,
    summary: {
      total: items.length, changed: changed.length,
      filled: changed.filter((i) => i.action === 'fill').length,
      updated: changed.filter((i) => i.action === 'update').length,
      protected: protectedItems.length, unchanged: unchanged.length,
    },
  };
}
/** 纯函数：应用预览中的条目（可用 accept 逐条接受或放弃）；只写入 accepted 且未被保护的项，不修改入参脚本 */
export function applyLocalPromptPreview(script: ScriptGeneratorData, preview: LocalPromptPreview, accept?: (item: LocalPromptChange) => boolean): { script: ScriptGeneratorData; accepted: LocalPromptChange[]; skipped: LocalPromptChange[] } {
  const accepted: LocalPromptChange[] = []; const skipped: LocalPromptChange[] = [];
  const eligible = new Map<string, LocalPromptChange>();
  const shotById = new Map(script.shots.map((s) => [s.id, s]));
  for (const item of preview.items) {
    const shot = shotById.get(item.shotId);
    const current = shot ? (item.which === 'static' ? shot.staticPrompt : shot.videoPrompt) : undefined;
    const ok = !!shot && item.action !== 'keep' && !item.protected && current === item.before && (!accept || accept(item));
    if (ok) { eligible.set(item.shotId + ':' + item.which, item); accepted.push(item); } else skipped.push(item);
  }
  if (!accepted.length) return { script, accepted, skipped };
  const t = now();
  const shots = script.shots.map((shot) => {
    const staticItem = eligible.get(shot.id + ':static');
    const videoItem = eligible.get(shot.id + ':video');
    if (!staticItem && !videoItem) return shot;
    const next: ScriptShot = { ...shot };
    if (staticItem) {
      next.staticPrompt = staticItem.after;
      next.staticMeta = { source: 'local', base: promptSourceSignature(next, script.assets, 'static', script.refs), updatedAt: t };
    }
    if (videoItem) {
      next.videoPrompt = videoItem.after;
      next.videoMeta = { source: 'local', base: promptSourceSignature(next, script.assets, 'video', script.refs), updatedAt: t };
    }
    next.updatedAt = t;
    return next;
  });
  return { script: { ...script, shots, updatedAt: t }, accepted, skipped };
}
/** 纯函数：本地批量组合（默认只补齐缺失；updateStale:true 时同时更新未手改的本地待复核项），全程无请求 */
export function composeLocalPrompts(script: ScriptGeneratorData, opts: LocalPromptComposeOptions = {}): { script: ScriptGeneratorData; preview: LocalPromptPreview; accepted: LocalPromptChange[]; skipped: LocalPromptChange[] } {
  const preview = previewLocalPromptCompose(script, opts);
  const applied = applyLocalPromptPreview(script, preview);
  return { script: applied.script, preview, accepted: applied.accepted, skipped: applied.skipped };
}
/** 纯函数：按 script 的资产与参考顺序组合单个镜头的提示词，返回下一份 shot（不修改入参） */
export function applyLocalPromptToShot(script: Pick<ScriptGeneratorData, 'assets' | 'refs'>, shot: ScriptShot, which: 'static' | 'video' | 'both', updatedAt: number = now()): ScriptShot {
  const next: ScriptShot = { ...shot };
  if (which === 'static' || which === 'both') {
    next.staticPrompt = composeStaticPrompt(shot, script);
    next.staticMeta = { source: 'local', base: promptSourceSignature(shot, script.assets, 'static', script.refs), updatedAt };
  }
  if (which === 'video' || which === 'both') {
    next.videoPrompt = composeVideoPrompt(shot, script);
    next.videoMeta = { source: 'local', base: promptSourceSignature(shot, script.assets, 'video', script.refs), updatedAt };
  }
  return next;
}
/* ---------- 批量行派生（仅脚本节点按目标生成专属输入） ---------- */
export function scriptRowSignature(row: Pick<BatchRow, 'text' | 'media' | 'dur' | 'ratio' | 'label' | 'shotId'> & { kind?: string }): string {
  const media = (row.media || []).map((m) => `${m.kind}:${m.as || ''}:${m.url || m.src || ''}`).join('|');
  const slim = [row.kind || '', row.shotId || '', row.text || '', media, row.dur == null ? '' : String(row.dur), row.ratio || ''].join('\u001e');
  let h = 2166136261;
  for (let i = 0; i < slim.length; i += 1) { h ^= slim.charCodeAt(i); h = Math.imul(h, 16777619); }
  return 'v1-' + (h >>> 0).toString(16) + '-' + slim.length.toString(16);
}
export function scriptBatchRows(scriptNode: CanvasNode, script: ScriptGeneratorData, kind: GenKind, defaultRatio?: string): BatchRow[] {
  if (kind !== 'image' && kind !== 'video') return [];
  const assets = new Map(script.assets.map((a) => [a.id, a]));
  const rows: BatchRow[] = [];
  script.shots.forEach((shot, i) => {
    const label = `镜头 ${i + 1}`;
    const media: TableMedia[] = [];
    let text = ''; let dur: number | undefined; let ratio: string | undefined;
    if (kind === 'image') {
      text = effectiveStaticPrompt(shot, script);
      for (const ref of shotEffectiveRefs(script, shot)) {
        const origin = ref.origin === 'asset' ? `asset:${shot.assetIds.find((id) => assets.get(id)?.image === ref.url) || 'unknown'}` : ref.origin === 'shared' ? 'shared' : `shot:${shot.id}`;
        media.push({ nodeId: `script-ref:${scriptNode.id}:${origin}:${ref.url}`, kind: 'image', title: ref.label, src: ref.url, url: ref.url, as: 'ref' });
      }
      ratio = shot.ratio || defaultRatio;
    } else {
      text = effectiveVideoPrompt(shot, script);
      if (shot.firstFrame) media.push({ nodeId: `script-frame:${scriptNode.id}:${shot.id}:first`, kind: 'image', title: `${label} · 首帧`, src: shot.firstFrame, url: shot.firstFrame, as: 'first' });
      if (shot.lastFrame) media.push({ nodeId: `script-frame:${scriptNode.id}:${shot.id}:last`, kind: 'image', title: `${label} · 尾帧`, src: shot.lastFrame, url: shot.lastFrame, as: 'last' });
      dur = shotDurationSec(shot) || undefined;
      ratio = shot.ratio || defaultRatio;
    }
    if (!text.trim() && !media.length) return;
    const base: BatchRow = { row: rows.length + 1, text, media, tableId: scriptNode.id, label, ...(dur !== undefined ? { dur } : {}), ...(ratio ? { ratio } : {}), shotId: shot.id };
    base.inputVersion = scriptRowSignature({ ...base, kind });
    rows.push(base);
  });
  return rows;
}
export function scriptRowForShot(scriptNode: CanvasNode, script: ScriptGeneratorData, shotId: string, kind: GenKind, defaultRatio?: string): BatchRow | null {
  return scriptBatchRows(scriptNode, script, kind, defaultRatio).find((r) => r.shotId === shotId) || null;
}
export function applyScriptBatchResult(script: ScriptGeneratorData, payload: { shotId: string; kind: 'image' | 'video'; inputVersion: string; nodeId?: string; runId?: string; taskId?: string; urls: string[]; posters?: string[]; at?: number }): ScriptGeneratorData {
  const shot = script.shots.find((s) => s.id === payload.shotId); if (!shot) return script;
  // 视频：urls 必须是真实视频地址，posters 才是封面（与 urls 同下标）；图片结果不保存 poster 字段
  const posters = payload.kind === 'video' && Array.isArray(payload.posters) ? payload.posters.slice(0, 40).map((x) => String(x || '').trim().slice(0, 4000)) : undefined;
  const result: ScriptImageResult = { ...(payload.nodeId ? { nodeId: payload.nodeId } : {}), ...(payload.runId ? { runId: payload.runId } : {}), ...(payload.taskId ? { taskId: payload.taskId } : {}), inputVersion: payload.inputVersion, urls: payload.urls.slice(0, 40), ...(posters && posters.some(Boolean) ? { posters } : {}), at: payload.at || now() };
  return patchShot(script, payload.shotId, (s) => payload.kind === 'image' ? { ...s, imageResult: result } : { ...s, videoResult: result });
}
/** 旧画布恢复：把误存成封面的视频地址改回真实视频（仍待界面确认唯一匹配），保留节点 / 任务 / 输入版本信息，不改首尾帧 */
export function applyScriptVideoRecovery(script: ScriptGeneratorData, shotId: string, expectedUrls: string[], urls: string[], posters?: string[]): ScriptGeneratorData {
  const shot = script.shots.find((s) => s.id === shotId); const cur = shot?.videoResult;
  if (!cur || cur.urls.join('\u0001') !== expectedUrls.join('\u0001')) return script;
  const next: ScriptImageResult = { ...cur, urls: urls.slice(0, 40), ...(Array.isArray(posters) && posters.some(Boolean) ? { posters: posters.slice(0, 40) } : {}) };
  delete next.posters; if (Array.isArray(posters) && posters.some(Boolean)) next.posters = posters.slice(0, 40);
  return patchShot(script, shotId, (s) => ({ ...s, videoResult: next }));
}
export function selectFirstFrame(script: ScriptGeneratorData, shotId: string, url: string, slot: 'first' | 'last' = 'first'): ScriptGeneratorData {
  const u = String(url || '').trim(); if (!u) return script;
  return patchShot(script, shotId, (s) => slot === 'first' ? { ...s, firstFrame: u } : { ...s, lastFrame: u });
}

/* ---------- 文本模型回复解析 ---------- */
export class ScriptReplyError extends Error { constructor(message: string) { super(message); this.name = 'ScriptReplyError'; } }
function extractJson(text: string): unknown {
  const raw = String(text || '').trim(); if (!raw) throw new ScriptReplyError('模型返回了空回复');
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const body = fence ? fence[1].trim() : raw;
  const candidates = [body];
  const firstObj = Math.min(...[body.indexOf('{'), body.indexOf('[')].filter((n) => n >= 0));
  if (Number.isFinite(firstObj) && firstObj > 0) candidates.push(body.slice(firstObj));
  for (const c of candidates) {
    try { return JSON.parse(c); } catch { /* try next */ }
  }
  throw new ScriptReplyError('模型返回的内容不是合法 JSON，已保留当前草稿');
}
function shotDraftFrom(raw: unknown, index: number): ScriptShot | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const description = str(r.description ?? r['画面描述'] ?? r['画面'] ?? r.scene, SCRIPT_LIMITS.text).trim();
  if (!description) return null;
  const dur = r.duration ?? r['时长'];
  const duration = typeof dur === 'number' && Number.isFinite(dur) && dur > 0 ? String(dur) : str(dur, 40);
  return newShot({
    id: str(r.id, 80) || `shot-${index + 1}-${uid('s')}`, duration,
    description, shotSize: str(r.shotSize ?? r['景别'], 80), lighting: str(r.lighting ?? r['光影氛围'], 2000),
    dialogue: str(r.dialogue ?? r['对白或旁白'] ?? r['对白'], 4000), sound: str(r.sound ?? r['音效'], 2000), camera: str(r.camera ?? r['运镜'], 160),
    staticPrompt: str(r.staticPrompt ?? r['静态绘图提示词'], SCRIPT_LIMITS.prompt), videoPrompt: str(r.videoPrompt ?? r['动态视频提示词'], SCRIPT_LIMITS.prompt),
    staticPurpose: staticPurposeOf(r.staticPurpose ?? r['静态用途']), startState: str(r.startState ?? r['起点状态'], 4000), endState: str(r.endState ?? r['终点状态'], 4000),
  });
}
export function parseScriptReply(text: string): ScriptShot[] {
  const data = extractJson(text);
  let list: unknown = data;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const o = data as Record<string, unknown>;
    list = Array.isArray(o.shots) ? o.shots : Array.isArray(o.table) ? o.table : Array.isArray(o.rows) ? o.rows : null;
  }
  if (!Array.isArray(list) || !list.length) throw new ScriptReplyError('模型返回的镜头结构不完整：需要包含至少一个镜头的 shots 数组');
  const shots = list.slice(0, SCRIPT_LIMITS.shots).map((x, i) => shotDraftFrom(x, i)).filter((x): x is ScriptShot => !!x);
  if (!shots.length) throw new ScriptReplyError('模型返回的镜头都缺少画面描述，已保留当前草稿');
  return shots;
}
export function parsePromptOptimizeReply(text: string, shots: ScriptShot[]): Record<string, { staticPrompt?: string; videoPrompt?: string }> {
  const data = extractJson(text);
  let list: unknown = Array.isArray(data) ? data : (data && typeof data === 'object' ? ((data as Record<string, unknown>).shots ?? (data as Record<string, unknown>).items ?? null) : null);
  if (!Array.isArray(list) || !list.length) throw new ScriptReplyError('模型返回的优化结果结构不完整，未改动任何提示词');
  const out: Record<string, { staticPrompt?: string; videoPrompt?: string }> = {};
  list.slice(0, shots.length).forEach((raw, i) => {
    if (!raw || typeof raw !== 'object') return;
    const r = raw as Record<string, unknown>;
    const id = typeof r.id === 'string' && shots.some((s) => s.id === r.id) ? r.id : typeof r.shotId === 'string' && shots.some((s) => s.id === r.shotId) ? r.shotId : shots[Math.min(shots.length - 1, Number.isFinite(Number(r.index)) ? Math.max(0, Number(r.index) - 1) : i)].id;
    const sp = typeof r.staticPrompt === 'string' && r.staticPrompt.trim() ? r.staticPrompt.slice(0, SCRIPT_LIMITS.prompt) : undefined;
    const vp = typeof r.videoPrompt === 'string' && r.videoPrompt.trim() ? r.videoPrompt.slice(0, SCRIPT_LIMITS.prompt) : undefined;
    if (sp === undefined && vp === undefined) return;
    out[id] = { ...(sp !== undefined ? { staticPrompt: sp } : {}), ...(vp !== undefined ? { videoPrompt: vp } : {}) };
  });
  if (!Object.keys(out).length) throw new ScriptReplyError('模型没有返回可用的提示词优化结果，未改动任何提示词');
  return out;
}
export function suggestPrompts(script: ScriptGeneratorData, updates: Record<string, { staticPrompt?: string; videoPrompt?: string }>, model?: string): ScriptGeneratorData {
  const t = now(); const suggestions = { ...script.suggestions };
  for (const [shotId, up] of Object.entries(updates)) {
    const shot = script.shots.find((s) => s.id === shotId); if (!shot) continue;
    suggestions[shotId] = { shotId, ...up, base: promptSourceSignature(shot, script.assets, 'video', script.refs), beforeStatic: shot.staticPrompt, beforeVideo: shot.videoPrompt, createdAt: t };
  }
  return { ...script, suggestions, aiRun: { status: 'done', shotIds: Object.keys(updates), ...(model ? { model } : {}), at: t }, updatedAt: t };
}
export function acceptSuggestion(script: ScriptGeneratorData, shotId: string, field: 'static' | 'video'): ScriptGeneratorData {
  const sg = script.suggestions[shotId]; if (!sg) return script;
  const next = patchShot(script, shotId, (s) => {
    if (field === 'static') {
      const text = sg.staticPrompt; if (text === undefined) return s;
      return { ...s, staticPrompt: text, staticMeta: { source: 'ai', base: promptSourceSignature(s, script.assets, 'static', script.refs), updatedAt: now() } };
    }
    const text = sg.videoPrompt; if (text === undefined) return s;
    return { ...s, videoPrompt: text, videoMeta: { source: 'ai', base: promptSourceSignature(s, script.assets, 'video', script.refs), updatedAt: now() } };
  });
  const remaining: PromptSuggestion = { ...sg };
  if (field === 'static') delete remaining.staticPrompt; else delete remaining.videoPrompt;
  const suggestions = { ...next.suggestions };
  if (remaining.staticPrompt === undefined && remaining.videoPrompt === undefined) delete suggestions[shotId]; else suggestions[shotId] = remaining;
  return { ...next, suggestions, updatedAt: now() };
}
export function dismissSuggestion(script: ScriptGeneratorData, shotId: string): ScriptGeneratorData {
  if (!script.suggestions[shotId]) return script;
  const suggestions = { ...script.suggestions }; delete suggestions[shotId];
  return { ...script, suggestions, updatedAt: now() };
}
/* ---------- 图片输入归属（连线 / 手动 / 旧数据显式值）：有效 refs / 角色图始终由来源重算，切换入口不会改归属 ---------- */
/** 旧数据已明确填写的 refs / 角色图补成显式来源（不改有效值，不改请求） */
export function ensureScriptImageLinks(script: ScriptGeneratorData): ScriptGeneratorData {
  const links = script.imageLinks ? [...script.imageLinks] : [];
  const has = (mode: 'script' | 'character', url: string) => links.some((l) => l.mode === mode && l.url === url);
  let changed = false;
  for (const url of script.refs) {
    if (url && !has('script', url)) { links.push({ id: 'legacy:script:' + url, mode: 'script', kind: 'shared', url }); changed = true; }
  }
  const charUrl = script.character.image;
  if (charUrl && !has('character', charUrl)) {
    links.push({ id: 'legacy:character:' + charUrl, mode: 'character', kind: 'shared', url: charUrl, ...(script.character.sourceNodeId ? { nodeId: script.character.sourceNodeId } : {}) });
    changed = true;
  }
  return changed ? { ...script, imageLinks: links } : script;
}
/** 由来源重算有效 refs 与角色图（调用前先 ensure，保证旧数据显式值也在来源里） */
export function recomputeScriptImages(script: ScriptGeneratorData): ScriptGeneratorData {
  const links = script.imageLinks || [];
  const refs: string[] = [];
  for (const l of links) if (l.mode === 'script' && l.url && !refs.includes(l.url)) refs.push(l.url);
  const charLinks = links.filter((l) => l.mode === 'character' && l.url);
  const cur = charLinks.length ? charLinks[charLinks.length - 1] : null;
  const image = cur ? cur.url : '';
  const sourceNodeId = cur ? (cur.nodeId || (image === script.character.image ? script.character.sourceNodeId || '' : '')) : '';
  const character: ScriptCharacter = { ...script.character, image, ...(sourceNodeId ? { sourceNodeId } : {}) };
  if (!sourceNodeId) delete character.sourceNodeId;
  return { ...script, refs, character };
}
/** 记录一条图片来源并重算有效 refs / 角色图（同 URL 可来自多条来源，重算会去重显示） */
export function addScriptImageLink(script: ScriptGeneratorData, input: { mode: 'script' | 'character'; kind: ScriptImageLinkKind; url: string; edgeId?: string; nodeId?: string }): ScriptGeneratorData {
  const url = String(input.url || '').trim(); if (!url) return script;
  const s = ensureScriptImageLinks(script);
  if (input.kind === 'edge' && input.edgeId && s.imageLinks.some((l) => l.edgeId === input.edgeId)) return s;
  const id = input.kind === 'edge' && input.edgeId ? `edge:${input.edgeId}` : uid('imglink');
  const link: ScriptImageLink = { id, mode: input.mode, kind: input.kind, url, ...(input.edgeId ? { edgeId: input.edgeId } : {}), ...(input.nodeId ? { nodeId: input.nodeId } : {}), createdAt: now() };
  const next = { ...s, imageLinks: [...s.imageLinks, link] };
  return recomputeScriptImages(next);
}
/** 解绑一条画布边：只移除这条边拥有的来源，其他来源（手动 / 共享 / 另一条边）仍保留 */
export function unlinkScriptImageEdge(script: ScriptGeneratorData, edgeId: string): ScriptGeneratorData {
  const s = ensureScriptImageLinks(script);
  const links = s.imageLinks.filter((l) => l.edgeId !== edgeId);
  if (links.length === s.imageLinks.length) return s;
  return recomputeScriptImages({ ...s, imageLinks: links });
}
/** 明确移除当前模式的一张参考图：只清除该模式 + URL 的来源，不按 URL 断另一模式的边 */
export function removeScriptImageRef(script: ScriptGeneratorData, mode: 'script' | 'character', url: string): ScriptGeneratorData {
  const s = ensureScriptImageLinks(script);
  const links = s.imageLinks.filter((l) => !(l.mode === mode && l.url === url));
  if (links.length === s.imageLinks.length) return s;
  return recomputeScriptImages({ ...s, imageLinks: links });
}
/** 当前模式 + URL 的参考图所拥有的画布边（只断开这些边） */
export function scriptImageRefEdgeIds(script: ScriptGeneratorData, mode: 'script' | 'character', url: string): string[] {
  const s = ensureScriptImageLinks(script);
  return [...new Set(s.imageLinks.filter((l) => l.mode === mode && l.url === url && l.kind === 'edge' && l.edgeId).map((l) => l.edgeId as string))];
}
/** 复制脚本节点时重映射图片来源：边 / 上游节点随副本改 ID，沿用原归属模式；
 *  上游没一起复制时保留为独立来源（不引用原边 / 原节点）；角色与资产的 sourceNodeId 一并处理。 */
export function remapScriptInputsForCopy(script: ScriptGeneratorData, nodeIds: Map<string, string>, edgeIds: Map<string, string>): ScriptGeneratorData {
  const s = ensureScriptImageLinks(script);
  const mapNode = (id?: string): string | undefined => (id ? nodeIds.get(id) : undefined);
  const links: ScriptImageLink[] = [];
  for (const l of s.imageLinks) {
    if (l.kind === 'edge' && l.edgeId) {
      const mappedEdge = edgeIds.get(l.edgeId);
      if (mappedEdge) {
        // 边被一起复制：按新边归属；输入连线保留输入（duplicateDrag keepInputs）时源节点没复制，保留原上游节点 id
        const mappedNode = mapNode(l.nodeId) || l.nodeId;
        const next: ScriptImageLink = { ...l, id: `edge:${mappedEdge}`, edgeId: mappedEdge };
        if (mappedNode) next.nodeId = mappedNode; else delete next.nodeId;
        links.push(next);
      } else {
        // 上游边没一起复制：保留独立素材，移除对原边 / 原节点的引用
        const mappedNode = mapNode(l.nodeId);
        const next: ScriptImageLink = { ...l, id: uid('imglink'), kind: 'shared' };
        delete next.edgeId;
        if (mappedNode) next.nodeId = mappedNode; else delete next.nodeId;
        links.push(next);
      }
    } else {
      const mappedNode = mapNode(l.nodeId);
      const next: ScriptImageLink = { ...l };
      if (mappedNode) next.nodeId = mappedNode; else delete next.nodeId;
      links.push(next);
    }
  }
  const mapSource = (id?: string): string => (id ? (nodeIds.get(id) || '') : '');
  const character: ScriptCharacter = { ...s.character };
  const charSource = mapSource(s.character.sourceNodeId);
  if (charSource) character.sourceNodeId = charSource; else delete character.sourceNodeId;
  const pr = s.pendingReplace;
  let pendingReplace = pr;
  if (pr && pr.character) {
    const pc: ScriptCharacter = { ...pr.character };
    const ps = mapSource(pr.character.sourceNodeId);
    if (ps) pc.sourceNodeId = ps; else delete pc.sourceNodeId;
    pendingReplace = { ...pr, character: pc };
  }
  const assets = s.assets.map((a) => {
    if (!a.sourceNodeId) return a;
    const mapped = mapSource(a.sourceNodeId);
    if (mapped) return { ...a, sourceNodeId: mapped };
    const copy = { ...a }; delete copy.sourceNodeId; return copy;
  });
  return recomputeScriptImages({ ...s, imageLinks: links, character, assets, pendingReplace });
}
/** 旧副本 / 旧数据里失效的边绑定：边已不存在或不再属于本节点。
 *  同一模式 + URL 还有其他有效来源时去掉失效绑定；否则转成独立来源（保留旧稿素材，不误删）。 */
export function cleanupScriptImageLinks(script: ScriptGeneratorData, validEdgeIds: Set<string>, knownNodeIds?: Set<string>): ScriptGeneratorData {
  const s = ensureScriptImageLinks(script);
  const isDangling = (l: ScriptImageLink) => l.kind === 'edge' && !!l.edgeId && !validEdgeIds.has(l.edgeId);
  const links: ScriptImageLink[] = [];
  let changed = false;
  for (const l of s.imageLinks) {
    if (isDangling(l)) {
      changed = true;
      const otherValid = s.imageLinks.some((o) => o !== l && o.mode === l.mode && o.url === l.url && !isDangling(o));
      if (otherValid) continue;
      const next: ScriptImageLink = { ...l, id: uid('imglink'), kind: 'shared' };
      delete next.edgeId;
      if (next.nodeId && knownNodeIds && !knownNodeIds.has(next.nodeId)) delete next.nodeId;
      links.push(next);
    } else if (l.kind !== 'edge' && l.nodeId && knownNodeIds && !knownNodeIds.has(l.nodeId)) {
      const next: ScriptImageLink = { ...l }; delete next.nodeId; links.push(next); changed = true;
    } else {
      links.push(l);
    }
  }
  return changed ? recomputeScriptImages({ ...s, imageLinks: links }) : s;
}
export function replaceShots(script: ScriptGeneratorData, shots: ScriptShot[], entry: ScriptEntry, sourceText?: string, characterSnapshot?: ScriptCharacter, origin?: ScriptAdoptedOrigin | null): ScriptGeneratorData {
  const t = now(); let assets = script.assets.slice();
  // 结果来源用提交时快照（建 / 更角色资产），当前草稿保持用户后来写的内容，不被旧请求回滚
  const liveCharacter = script.character;
  const sourceCharacter = entry === 'character' ? (characterSnapshot || liveCharacter) : liveCharacter;
  let character = liveCharacter;
  const normalized = shots.map((s) => newShot({ ...s, id: s.id || uid('shot') }));
  if (entry === 'character') {
    const hasInfo = !!sourceCharacter.description.trim() || !!sourceCharacter.image;
    if (hasInfo) {
      let asset = sourceCharacter.assetId ? assets.find((a) => a.id === sourceCharacter.assetId) : undefined;
      if (!asset) {
        asset = newAsset('character', { id: sourceCharacter.assetId || uid('asset'), name: sourceCharacter.name.trim() || '角色', description: sourceCharacter.description.trim(), image: sourceCharacter.image });
        assets = [...assets, asset];
      } else {
        asset = { ...asset, name: sourceCharacter.name.trim() || asset.name, description: sourceCharacter.description.trim() || asset.description, image: sourceCharacter.image || asset.image, updatedAt: t };
        assets = assets.map((a) => (a.id === asset!.id ? asset! : a));
      }
      character = { ...liveCharacter, assetId: asset.id };
      normalized.forEach((s) => { if (!s.assetIds.includes(asset!.id)) s.assetIds.push(asset!.id); });
    }
  }
  const activeShotId = normalized.some((s) => s.id === script.activeShotId) ? script.activeShotId : (normalized[0]?.id || '');
  const adoptedOrigin = origin === undefined ? script.origin : (origin || undefined);
  return { ...script, entry, shots: normalized, assets, character, activeShotId, ...(adoptedOrigin ? { origin: adoptedOrigin } : { origin: undefined }), suggestions: {}, pendingReplace: null, split: { status: 'idle', entry }, updatedAt: t };
}
export function buildReplacePreview(script: ScriptGeneratorData, shots: ScriptShot[]): { oldCount: number; newCount: number; changed: number; kept: number; rows: Array<{ index: number; before: string; after: string; state: 'changed' | 'added' | 'same' }> } {
  const rows = shots.map((s, i) => { const before = script.shots[i]?.description || ''; const after = s.description; return { index: i + 1, before, after, state: !before ? 'added' as const : before === after && script.shots[i]?.duration === s.duration && script.shots[i]?.camera === s.camera && script.shots[i]?.shotSize === s.shotSize ? 'same' as const : 'changed' as const }; });
  return { oldCount: script.shots.length, newCount: shots.length, changed: rows.filter((r) => r.state !== 'same').length, kept: rows.filter((r) => r.state === 'same').length, rows };
}
/* ---------- 提示词构造（供 scriptAi 调用） ---------- */
/** 当前入口可见的草稿：剧本只看 sourceScript，角色只看 requirement，绝不回落到另一模式的隐藏字段 */
export function scriptVisibleDraft(script: ScriptGeneratorData, entry: ScriptEntry = script.entry): string {
  return entry === 'character' ? script.requirement.trim() : script.sourceScript.trim();
}
export type ScriptPromptSnapshot = { draft?: string; character?: ScriptCharacter; imageCount?: number };
export function splitPrompt(script: ScriptGeneratorData, entry: ScriptEntry, snapshot: ScriptPromptSnapshot = {}): string {
  const mode: 'script' | 'character' = entry === 'character' ? 'character' : 'script';
  const source = (snapshot.draft !== undefined ? snapshot.draft : scriptVisibleDraft(script, mode)).trim();
  const character = snapshot.character || script.character;
  const charText = [character.name.trim() ? `角色名：${character.name.trim()}` : '', character.description.trim() ? `角色设定：${character.description.trim()}` : ''].filter(Boolean).join('\n');
  const imageCount = snapshot.imageCount !== undefined
    ? Math.max(0, snapshot.imageCount)
    : (mode === 'character' ? (character.image && !character.useDescriptionOnly ? 1 : 0) : (script.ignoreRefs ? 0 : script.refs.length));
  const refs = mode === 'character'
    ? (imageCount > 0 ? '已附角色参考图。' : '当前仅使用角色文字描述，不依赖参考图。')
    : (imageCount > 0 ? `已附 ${imageCount} 张参考图，可用于保持主体与氛围一致。` : '');
  const task = mode === 'character' ? '根据角色设定与故事要求拆分分镜脚本' : '把剧本或故事要求拆分成可拍摄的分镜脚本';
  return [
    `请${task}。只输出 JSON，不要解释，不要 Markdown。格式：{"shots":[{"duration":"5","description":"画面描述","shotSize":"中景","lighting":"光影氛围","dialogue":"对白或旁白","sound":"音效","camera":"运镜"}]}。`,
    '每个镜头必须有具体画面描述（主体、动作、环境、构图），时长写正数秒；景别可用远景/全景/中景/近景/特写，运镜可用推/拉/摇/跟拍/俯拍/仰拍或自由描述。',
    '对白或旁白、音效只写在对应字段，不要把整行文字堆进画面描述里。镜头数按内容合理拆分，不要漏掉关键动作。',
    mode === 'character' ? (source ? `故事要求：\n${source}` : '故事要求：未提供。') : (source ? `原始剧本 / 故事：\n${source}` : '原始剧本 / 故事：未提供。'),
    mode === 'character' ? `角色信息：\n${charText || '未提供角色文字设定'}` : '',
    refs,
  ].filter(Boolean).join('\n\n');
}
export function optimizePrompt(script: ScriptGeneratorData, shots: ScriptShot[], withImages: boolean): string {
  const lines = shots.map((s, i) => {
    const assets = relatedAssetList(script, s).map((a) => `${a.name}${a.description ? `（${a.description}）` : ''}`).join('、');
    const refs = shotEffectiveRefs(script, s).map((r) => r.label).join(' → ');
    const purpose = staticPurposeOf(s.staticPurpose);
    return [
      `镜头 ${i + 1}（id=${s.id}）`,
      `画面描述：${s.description}`,
      `景别：${s.shotSize}`, `光影：${s.lighting}`, `运镜：${s.camera}`, `对白/旁白：${s.dialogue}`, `音效：${s.sound}`, `时长：${s.duration}`,
      `静态用途：${STATIC_PURPOSE_LABEL[purpose]}（${STATIC_PURPOSE_HINT[purpose]}）`,
      `起点状态（视频首帧）：${s.startState || '未填写'}`,
      `终点状态（最终画面）：${s.endState || '未填写'}`,
      s.firstFrame ? '用户已选定首帧：是（不要建议替换或改动）' : '用户已选定首帧：否',
      s.lastFrame ? '用户已选定尾帧：是（不要建议替换或改动）' : '用户已选定尾帧：否',
      assets ? `关联素材（跨镜保持同一名称与关键外观）：${assets}` : '',
      refs ? `参考图有效顺序：${refs}` : '',
      s.staticPrompt ? `现有静态提示词：${s.staticPrompt}` : '',
      s.videoPrompt ? `现有动态提示词：${s.videoPrompt}` : '',
    ].filter(Boolean).join('\n');
  }).join('\n\n');
  return [
    '请逐镜优化分镜提示词，只输出 JSON，不要解释，不要 Markdown。格式：{"shots":[{"id":"镜头 id","staticPrompt":"静态绘图提示词","videoPrompt":"动态视频提示词"}]}。',
    '静态绘图提示词只写主体、构图、环境与光线，供图片生成；不要把对白、音效、时长整行拼进静态提示词；按该镜「静态用途」生成：代表画面是静态代表画面，视频首帧是动作开始前可见的状态，最终画面是动作完成后的空间关系。信息不足时不要凭空编造主体、方向或场景。',
    '动态视频提示词按「起点状态 → 运动描述（动作方向、速度、运镜）→ 终点状态」组织，补充动作、运镜与节奏，供视频生成；不要出现与起点/终点相反的动作，也不要重复同一动作或运镜指令。',
    '同一资产在不同镜头中复用同一名称与关键外观描述，保持跨镜一致；不要改动用户明确选定的首帧或尾帧，不要覆盖用户手写的现有提示词（可参考其意图）；只返回 staticPrompt / videoPrompt，保持每个镜头原有意图与 id，不要合并或改顺序。',
    withImages ? '已附相关参考图，可用于保持主体一致。' : '',
    `待优化镜头：\n${lines}`,
  ].filter(Boolean).join('\n\n');
}

export function quoteInputsForScript(script: ScriptGeneratorData): { prompt: string } {
  return { prompt: scriptVisibleDraft(script) };
}
