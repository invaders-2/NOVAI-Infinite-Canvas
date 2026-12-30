/** 脚本生成器的文本模型调用：复用 NOVAI 现有 /api/canvas-llm 通道与表格 LLM 配置口径，不写死模型 / 上游。 */
import type { CanvasStore } from './store';
import { callTableLlm, splitConfigId, type TableLlmConfig } from './tableLlm';
import type { ModelSpec } from './model';
import { isScriptNode, parsePromptOptimizeReply, parseScriptReply, replaceShots, scriptOf, scriptVisibleDraft, splitPrompt, suggestPrompts, withScriptGenerator, optimizePrompt, SCRIPT_REF_LIMIT, staticPurposeOf, type ScriptAdoptedOrigin, type ScriptCharacter, type ScriptEntry, type ScriptGeneratorData, type LocalPromptComposeOptions, type LocalPromptPreview } from './scriptGenerator';
import { patchShot, promptSourceSignature, acceptSuggestion, dismissSuggestion, selectFirstFrame, applyLocalPromptToShot, composeLocalPrompts } from './scriptGenerator';

export type ScriptModelReady = { ok: true; cfg: TableLlmConfig; spec: ModelSpec; configId: string } | { ok: false; reason: string };
export function scriptModelConfig(script: ScriptGeneratorData, models: ModelSpec[]): ScriptModelReady {
  const wanted = String(script.model || '').trim();
  const configId = wanted || String(models[0]?.id || '').trim();
  if (!configId) return { ok: false, reason: '还没有可用的文本模型，请先选择或添加文本模型' };
  const spec = models.find((m) => m.id === configId);
  if (!spec) return { ok: false, reason: '选中的文本模型当前不可用，请重新选择文本模型' };
  const { provider, model } = splitConfigId(configId);
  if (!provider || !model) return { ok: false, reason: '选中的文本模型配置不完整，请重新选择文本模型' };
  return { ok: true, spec, configId, cfg: { configId, provider, model, msModel: provider === 'modelscope' ? model : '', system: '你是 NOVAI 的分镜脚本与提示词助手。只输出合法 JSON，不要 Markdown。' } };
}

function readableScriptError(error: unknown, fallback: string): string {
  const raw = String((error as Error)?.message || error || fallback);
  if (/Failed to fetch|NetworkError|Load failed|fetch failed|ECONNREFUSED|ENOTFOUND|network/i.test(raw)) return '网络连接失败或离线，请检查网络后重试；当前草稿已保留';
  if (/abort|cancelled|已停止/i.test(raw)) return '请求已取消，当前草稿已保留';
  if (/HTTP\s*402|积分不足|余额不足|insufficient/i.test(raw)) return raw.includes('积分') || raw.includes('余额') ? raw : '积分不足或额度不够，本次未执行；当前草稿已保留';
  if (!raw.trim()) return fallback;
  return raw;
}

function readNode(store: CanvasStore, id: string) {
  const node = store.node(id);
  if (!node || !isScriptNode(node)) return null;
  return { node, script: scriptOf(node) };
}
function setScript(store: CanvasStore, id: string, fn: (s: ScriptGeneratorData) => ScriptGeneratorData, history = false) {
  const live = store.node(id);
  if (!live || !isScriptNode(live)) return;
  store.updateNode(id, (n) => withScriptGenerator(n, fn(scriptOf(n))), { history });
}

export type ScriptSplitResult = { ok: true; applied: boolean; pending: boolean; shots: number } | { ok: false; error: string };
/** 同一节点同一时刻只允许一个在途的分镜请求：重复按键 / 连点 / 按钮与快捷键混用都不会发出第二条。 */
const inflight = new Set<string>();

/** 提交时快照：校验、prompt、图片、角色信息与替换来源都取自这一刻，异步返回不改用后来写的新文。 */
type ScriptSplitSnapshot = {
  entry: 'script' | 'character'; sourceText: string; character: ScriptCharacter; images: string[]; prompt: string; origin: ScriptAdoptedOrigin;
};
function buildSplitSnapshot(script: ScriptGeneratorData, models: ModelSpec[]): { ok: true; snapshot: ScriptSplitSnapshot; ready: ScriptModelReady & { ok: true } } | { ok: false; error: string } {
  const entry: 'script' | 'character' = script.entry === 'character' ? 'character' : 'script';
  const sourceText = scriptVisibleDraft(script, entry);
  const character: ScriptCharacter = { ...script.character };
  if (entry === 'character') {
    const hasInfo = !!character.description.trim() || !!character.image;
    if (!hasInfo) return { ok: false, error: '请先填写角色描述，或添加角色参考图' };
  }
  if (!sourceText) return { ok: false, error: entry === 'character' ? '请先填写故事要求，再生成分镜脚本' : '请先输入剧本或故事要求，再生成分镜脚本' };
  const ready = scriptModelConfig({ ...script, sourceScript: entry === 'script' ? sourceText : script.sourceScript, requirement: entry === 'character' ? sourceText : script.requirement, character }, models);
  if (!ready.ok) return { ok: false, error: ready.reason };
  let images: string[] = [];
  if (entry === 'character') {
    if (character.image && !character.useDescriptionOnly) {
      if (!ready.spec.vision) return { ok: false, error: `「${ready.spec.name}」不支持看图：请切换支持看图的文本模型，或在角色输入里改用文字描述` };
      images = [character.image];
    }
  } else if (!script.ignoreRefs) {
    const refs = [...new Set(script.refs.map((u) => u.trim()).filter(Boolean))];
    if (refs.length > 0) {
      if (!ready.spec.vision) return { ok: false, error: `「${ready.spec.name}」不支持看图：请切换支持看图的文本模型，或选择仅发送文字（不发送参考图）` };
      if (refs.length > SCRIPT_REF_LIMIT) return { ok: false, error: `参考图 ${refs.length} 张，超过单次请求上限 ${SCRIPT_REF_LIMIT} 张：请先移除 ${refs.length - SCRIPT_REF_LIMIT} 张后再生成（不会自动截断，当前草稿已保留）` };
      images = refs;
    }
  }
  const prompt = splitPrompt(script, entry, { draft: sourceText, character, imageCount: images.length });
  const modelName = String(ready.spec.name || '').trim() || splitConfigId(ready.configId).model;
  const origin: ScriptAdoptedOrigin = { entry, sourceText, characterName: entry === 'character' ? character.name.trim() : '', characterDescription: entry === 'character' ? character.description.trim() : '', modelName, imageCount: images.length };
  return { ok: true, snapshot: { entry, sourceText, character, images, prompt, origin }, ready };
}

export async function requestScriptSplit(store: CanvasStore, nodeId: string): Promise<ScriptSplitResult> {
  if (inflight.has(nodeId)) return { ok: false, error: '正在生成分镜，请稍候' };
  const cur = readNode(store, nodeId); if (!cur) return { ok: false, error: '脚本节点不存在' };
  const script = cur.script;
  if (script.split.status === 'running') return { ok: false, error: '正在生成分镜，请稍候' };
  if (script.pendingReplace) return { ok: false, error: '还有待确认的替换稿：请先确认替换或取消，原稿与候选已保留' };
  const built = buildSplitSnapshot(script, store.modelsOf('text'));
  if (!built.ok) return { ok: false, error: built.error };
  const { snapshot, ready } = built;
  const started = Date.now();
  inflight.add(nodeId);
  setScript(store, nodeId, (s) => ({ ...s, split: { status: 'running', entry: snapshot.entry, startedAt: started }, updatedAt: started }));
  try {
    const text = await callTableLlm(ready.cfg, snapshot.prompt, { maxTokens: 12000, images: snapshot.images });
    const shots = parseScriptReply(text);
    const live = readNode(store, nodeId); if (!live) return { ok: false, error: '脚本节点已被删除' };
    let applied = false;
    setScript(store, nodeId, (s) => {
      if (s.shots.length > 0) {
        return { ...s, pendingReplace: { shots, entry: snapshot.entry, createdAt: Date.now(), sourceText: snapshot.sourceText, character: snapshot.character, origin: snapshot.origin }, split: { status: 'idle', entry: snapshot.entry } };
      }
      applied = true;
      const next = replaceShots(s, shots, snapshot.entry, snapshot.sourceText, snapshot.character, snapshot.origin);
      return { ...next, entry: snapshot.entry, split: { status: 'idle', entry: snapshot.entry } };
    }, true);
    return { ok: true, applied, pending: !applied, shots: shots.length };
  } catch (error) {
    const message = readableScriptError(error, '生成分镜脚本失败');
    setScript(store, nodeId, (s) => ({ ...s, split: { status: 'failed', entry: snapshot.entry, startedAt: started, error: message } }));
    return { ok: false, error: message };
  } finally {
    inflight.delete(nodeId);
  }
}

export function confirmScriptReplace(store: CanvasStore, nodeId: string): boolean {
  const cur = readNode(store, nodeId); if (!cur || !cur.script.pendingReplace) return false;
  const pr = cur.script.pendingReplace;
  setScript(store, nodeId, (s) => {
    const next = replaceShots(s, pr.shots, pr.entry, pr.sourceText, pr.character, pr.origin ?? null);
    return { ...next, entry: pr.entry, pendingReplace: null, split: { status: 'idle', entry: pr.entry } };
  }, true);
  return true;
}
export function cancelScriptReplace(store: CanvasStore, nodeId: string): void {
  setScript(store, nodeId, (s) => ({ ...s, pendingReplace: null }));
}

export type ScriptDraftOptimizeResult = { ok: true; text: string } | { ok: false; error: string };
/** 只优化输入面板当前这一份草稿（sourceScript / requirement），不碰镜头与其它模式草稿。 */
export async function requestScriptDraftOptimize(store: CanvasStore, nodeId: string, opts: { entry: 'script' | 'character'; draft: string }): Promise<ScriptDraftOptimizeResult> {
  const cur = readNode(store, nodeId); if (!cur) return { ok: false, error: '脚本节点不存在' };
  const entry: 'script' | 'character' = opts.entry === 'character' ? 'character' : 'script';
  const draft = String(opts.draft || '');
  if (!draft.trim()) return { ok: false, error: '先写一点内容，再优化当前草稿' };
  const ready = scriptModelConfig(cur.script, store.modelsOf('text'));
  if (!ready.ok) return { ok: false, error: ready.reason };
  const label = entry === 'character' ? '故事要求' : '剧本';
  const message = [
    `请在不改变原意和关键信息的前提下润色下面这段${label}，让表达更清晰、更有画面感，适合生成分镜脚本。只输出优化后的文本，不要解释，不要 Markdown。`,
    `当前${label}：\n${draft}`,
  ].join('\n\n');
  try {
    const text = await callTableLlm(ready.cfg, message, { maxTokens: 4000 });
    if (!text.trim()) return { ok: false, error: '模型返回了空回复，当前草稿已保留' };
    return { ok: true, text: text.trim() };
  } catch (error) {
    return { ok: false, error: readableScriptError(error, '优化当前草稿失败') };
  }
}

export type ScriptOptimizeResult = { ok: true; updated: number } | { ok: false; error: string };
export async function requestScriptOptimize(store: CanvasStore, nodeId: string, shotIds: string[]): Promise<ScriptOptimizeResult> {
  const cur = readNode(store, nodeId); if (!cur) return { ok: false, error: '脚本节点不存在' };
  const script = cur.script;
  const unique = [...new Set(shotIds)].filter((id) => script.shots.some((s) => s.id === id));
  if (!unique.length) return { ok: false, error: '请先选择要优化的镜头' };
  if (script.aiRun?.status === 'running') return { ok: false, error: '正在优化提示词，请稍候' };
  const ready = scriptModelConfig(script, store.modelsOf('text'));
  if (!ready.ok) return { ok: false, error: ready.reason };
  const shots = script.shots.filter((s) => unique.includes(s.id));
  const images: string[] = [];
  if (ready.spec.vision) {
    for (const shot of shots) for (const a of script.assets) if (shot.assetIds.includes(a.id) && a.image) { if (!images.includes(a.image)) images.push(a.image); }
    for (const shot of shots) for (const u of shot.refs) if (!images.includes(u)) images.push(u);
  }
  const withImages = images.length > 0;
  setScript(store, nodeId, (s) => ({ ...s, aiRun: { status: 'running', shotIds: unique, model: ready.configId, at: Date.now() } }));
  try {
    const text = await callTableLlm(ready.cfg, optimizePrompt(script, shots, withImages), { maxTokens: 12000, images: images.slice(0, SCRIPT_REF_LIMIT) });
    const updates = parsePromptOptimizeReply(text, shots);
    const live = readNode(store, nodeId); if (!live) return { ok: false, error: '脚本节点已被删除' };
    setScript(store, nodeId, (s) => suggestPrompts(s, updates, ready.configId));
    return { ok: true, updated: Object.keys(updates).length };
  } catch (error) {
    const message = readableScriptError(error, 'AI 优化失败');
    setScript(store, nodeId, (s) => ({ ...s, aiRun: { status: 'failed', shotIds: unique, model: ready.configId, error: message, at: Date.now() } }));
    return { ok: false, error: message };
  }
}

export function acceptScriptSuggestion(store: CanvasStore, nodeId: string, shotId: string, field: 'static' | 'video'): boolean {
  const cur = readNode(store, nodeId); if (!cur || !cur.script.suggestions[shotId]) return false;
  if (field === 'static' && cur.script.suggestions[shotId].staticPrompt === undefined) return false;
  if (field === 'video' && cur.script.suggestions[shotId].videoPrompt === undefined) return false;
  setScript(store, nodeId, (s) => acceptSuggestion(s, shotId, field), true);
  return true;
}
export function dismissScriptSuggestion(store: CanvasStore, nodeId: string, shotId: string): boolean {
  const cur = readNode(store, nodeId); if (!cur || !cur.script.suggestions[shotId]) return false;
  setScript(store, nodeId, (s) => dismissSuggestion(s, shotId), true);
  return true;
}

/** 显式选作首帧：已有首帧时先确认，绝不静默覆盖。 */
export async function chooseFirstFrame(store: CanvasStore, nodeId: string, shotId: string, url: string, slot: 'first' | 'last' = 'first'): Promise<boolean> {
  const cur = readNode(store, nodeId); if (!cur) return false;
  const shot = cur.script.shots.find((s) => s.id === shotId); if (!shot || !url) return false;
  const existing = slot === 'first' ? shot.firstFrame : shot.lastFrame;
  if (existing && existing !== url) {
    const ok = await store.confirmAction(`该镜头已有${slot === 'first' ? '首帧' : '尾帧'}，是否替换为新选中的候选图？`);
    if (!ok) return false;
  }
  setScript(store, nodeId, (s) => selectFirstFrame(s, shotId, url, slot), true);
  return true;
}

/** 手动编辑提示词 / 字段时，同时把 meta 更新成当前输入基线，避免旧 AI 结果被误当新稿。 */
export function setScriptShotField(store: CanvasStore, nodeId: string, shotId: string, field: 'duration' | 'description' | 'shotSize' | 'lighting' | 'dialogue' | 'sound' | 'camera' | 'staticPrompt' | 'videoPrompt' | 'ratio' | 'staticPurpose' | 'startState' | 'endState', value: string, history = false): void {
  const cur = readNode(store, nodeId); if (!cur) return;
  const val = String(value ?? '');
  setScript(store, nodeId, (s) => patchShot(s, shotId, (shot) => {
    const next = { ...shot, [field]: field === 'staticPurpose' ? staticPurposeOf(val) : val } as typeof shot;
    if (field === 'staticPrompt') next.staticMeta = { source: 'manual', base: promptSourceSignature(next, s.assets, 'static', s.refs), updatedAt: Date.now() };
    else if (field === 'videoPrompt') next.videoMeta = { source: 'manual', base: promptSourceSignature(next, s.assets, 'video', s.refs), updatedAt: Date.now() };
    return next;
  }), history);
}

/** 用户明确点「本地组合」：按当前镜头、资产与参考顺序重写所选栏并记为 local（覆盖前由 UI 确认） */
export function applyLocalPrompts(store: CanvasStore, nodeId: string, shotId: string, which: 'static' | 'video' | 'both', history = true): void {
  const cur = readNode(store, nodeId); if (!cur) return;
  setScript(store, nodeId, (s) => patchShot(s, shotId, (shot) => applyLocalPromptToShot(s, shot, which)), history);
}

/** 本地批量组合（纯本地、无请求）：默认只补齐缺失；opts.updateStale 时同时更新未手改的本地待复核项 */
export function applyLocalPromptsBatch(store: CanvasStore, nodeId: string, opts: LocalPromptComposeOptions = {}, history = true): LocalPromptPreview | null {
  const cur = readNode(store, nodeId); if (!cur) return null;
  let preview: LocalPromptPreview | null = null;
  setScript(store, nodeId, (s) => { const res = composeLocalPrompts(s, opts); preview = res.preview; return res.script; }, history);
  return preview;
}
