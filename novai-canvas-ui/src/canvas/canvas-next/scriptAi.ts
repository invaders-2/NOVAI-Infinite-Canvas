/** 脚本生成器的文本模型调用：复用 NOVAI 现有 /api/canvas-llm 通道与表格 LLM 配置口径，不写死模型 / 上游。 */
import type { CanvasStore } from './store';
import { callTableLlm, splitConfigId, type TableLlmConfig } from './tableLlm';
import type { ModelSpec } from './model';
import { isScriptNode, parsePromptOptimizeReply, parseScriptReply, replaceShots, scriptOf, splitPrompt, suggestPrompts, withScriptGenerator, optimizePrompt, composeStaticPrompt, composeVideoPrompt, type ScriptEntry, type ScriptGeneratorData } from './scriptGenerator';
import { patchShot, promptSourceSignature, acceptSuggestion, dismissSuggestion, selectFirstFrame } from './scriptGenerator';

export type ScriptModelReady = { ok: true; cfg: TableLlmConfig; spec: ModelSpec; configId: string } | { ok: false; reason: string };
export function scriptModelConfig(script: ScriptGeneratorData, models: ModelSpec[]): ScriptModelReady {
  const wanted = String(script.model || '').trim();
  const configId = wanted || String(models[0]?.id || '').trim();
  if (!configId) return { ok: false, reason: '还没有可用的文本模型，请先在设置里配置' };
  const spec = models.find((m) => m.id === configId);
  if (!spec) return { ok: false, reason: '选中的文本模型当前不可用，请重新选择（不会自动改用其它模型）' };
  const { provider, model } = splitConfigId(configId);
  if (!provider || !model) return { ok: false, reason: '模型配置不完整：需要 provider::model 形式' };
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
export async function requestScriptSplit(store: CanvasStore, nodeId: string): Promise<ScriptSplitResult> {
  const cur = readNode(store, nodeId); if (!cur) return { ok: false, error: '脚本节点不存在' };
  const script = cur.script;
  if (script.split.status === 'running') return { ok: false, error: '正在生成分镜脚本，请稍候' };
  const entry: ScriptEntry = script.entry === 'character' ? 'character' : 'script';
  if (entry === 'character') {
    const hasInfo = !!script.character.description.trim() || !!script.character.image;
    if (!hasInfo) return { ok: false, error: '请先填写角色描述，或添加角色参考图' };
  }
  const source = script.sourceScript.trim() || script.requirement.trim();
  if (!source) return { ok: false, error: entry === 'character' ? '请填写故事要求，再生成分镜脚本' : '请先输入剧本或故事要求，再生成分镜脚本' };
  const ready = scriptModelConfig(script, store.modelsOf('text'));
  if (!ready.ok) return { ok: false, error: ready.reason };
  const characterUsesImage = entry === 'character' && !!script.character.image && !script.character.useDescriptionOnly;
  if (characterUsesImage && !ready.spec.vision) return { ok: false, error: '当前文本模型不支持看图：请改用角色描述，或切换到支持看图的模型' };
  const images: string[] = [];
  if (ready.spec.vision) {
    if (characterUsesImage) images.push(script.character.image);
    else if (entry === 'script') images.push(...script.refs.slice(0, 4));
  }
  const started = Date.now();
  setScript(store, nodeId, (s) => ({ ...s, entry, split: { status: 'running', entry, startedAt: started }, updatedAt: started }));
  try {
    const text = await callTableLlm(ready.cfg, splitPrompt(script, entry), { maxTokens: 12000, images });
    const shots = parseScriptReply(text);
    const live = readNode(store, nodeId); if (!live) return { ok: false, error: '脚本节点已被删除' };
    let applied = false;
    setScript(store, nodeId, (s) => {
      if (s.shots.length > 0) {
        return { ...s, pendingReplace: { shots, entry, createdAt: Date.now(), sourceText: s.sourceScript.trim() || s.requirement.trim() }, split: { status: 'idle', entry } };
      }
      applied = true;
      const next = replaceShots(s, shots, entry, s.sourceScript.trim() || s.requirement.trim());
      return { ...next, entry, split: { status: 'idle', entry } };
    }, true);
    return { ok: true, applied, pending: !applied, shots: shots.length };
  } catch (error) {
    const message = readableScriptError(error, '生成分镜脚本失败');
    setScript(store, nodeId, (s) => ({ ...s, split: { status: 'failed', entry, startedAt: started, error: message } }));
    return { ok: false, error: message };
  }
}

export function confirmScriptReplace(store: CanvasStore, nodeId: string): boolean {
  const cur = readNode(store, nodeId); if (!cur || !cur.script.pendingReplace) return false;
  const pr = cur.script.pendingReplace;
  setScript(store, nodeId, (s) => {
    const next = replaceShots(s, pr.shots, pr.entry, pr.sourceText);
    return { ...next, entry: pr.entry, pendingReplace: null, split: { status: 'idle', entry: pr.entry } };
  }, true);
  return true;
}
export function cancelScriptReplace(store: CanvasStore, nodeId: string): void {
  setScript(store, nodeId, (s) => ({ ...s, pendingReplace: null }));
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
    const text = await callTableLlm(ready.cfg, optimizePrompt(script, shots, withImages), { maxTokens: 12000, images: images.slice(0, 4) });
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
export function setScriptShotField(store: CanvasStore, nodeId: string, shotId: string, field: 'duration' | 'description' | 'shotSize' | 'lighting' | 'dialogue' | 'sound' | 'camera' | 'staticPrompt' | 'videoPrompt' | 'ratio', value: string, history = false): void {
  const cur = readNode(store, nodeId); if (!cur) return;
  const val = String(value ?? '');
  setScript(store, nodeId, (s) => patchShot(s, shotId, (shot) => {
    const next = { ...shot, [field]: val } as typeof shot;
    if (field === 'staticPrompt') next.staticMeta = { source: 'manual', base: promptSourceSignature(next, s.assets, 'static'), updatedAt: Date.now() };
    else if (field === 'videoPrompt') next.videoMeta = { source: 'manual', base: promptSourceSignature(next, s.assets, 'video'), updatedAt: Date.now() };
    return next;
  }), history);
}

export function applyLocalPrompts(store: CanvasStore, nodeId: string, shotId: string, which: 'static' | 'video' | 'both', history = true): void {
  const cur = readNode(store, nodeId); if (!cur) return;
  setScript(store, nodeId, (s) => patchShot(s, shotId, (shot) => {
    const t = Date.now(); const next = { ...shot };
    if (which === 'static' || which === 'both') { next.staticPrompt = composeStaticPrompt(shot); next.staticMeta = { source: 'local', base: promptSourceSignature(shot, s.assets, 'static'), updatedAt: t }; }
    if (which === 'video' || which === 'both') { next.videoPrompt = composeVideoPrompt(shot); next.videoMeta = { source: 'local', base: promptSourceSignature(shot, s.assets, 'video'), updatedAt: t }; }
    return next;
  }), history);
}
