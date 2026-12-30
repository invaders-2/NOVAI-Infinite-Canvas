#!/usr/bin/env node
'use strict';
/** 独立脚本生成器：数据模型 / 表格投影 / 三个入口草稿 / 资产 / 提示词 / 批量派生 / 回复解析纯函数回归。 */
const path = require('path');
const assert = require('assert');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const root = path.join(__dirname, '..');
function load(entry) {
  const result = esbuild.buildSync({ entryPoints: [path.join(root, entry)], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
  const module = { exports: {} };
  new Function('module', 'exports', 'require', result.outputText || result.outputFiles[0].text)(module, module.exports, require);
  return module.exports;
}
const sg = load('novai-canvas-ui/src/canvas/canvas-next/scriptGenerator.ts');
const table = load('novai-canvas-ui/src/canvas/canvas-next/table.ts');
const wf = load('novai-canvas-ui/src/canvas/canvas-next/tableWorkflow.ts');
const eq = (a, b, msg) => assert.deepStrictEqual(a, b, msg);
const ok = (v, msg) => assert.ok(v, msg);
const nodeOf = (n) => ({ id: 'sg1', kind: 'table', x: 0, y: 0, w: 350, h: 320, text: n.title, data: { scriptGenerator: n, table: sg.scriptTableOf(n) } });
const model = (id, kind, extra = {}) => ({ id, name: id, vendor: 'test', tags: [], kind, secs: 10, ...extra });
const scriptWith2 = () => {
  let s = sg.emptyScriptGenerator();
  s = { ...s, model: 'mock::text', entry: 'manual' };
  const a = sg.addShotAt(s, 0, { duration: '5', description: '雨夜，红伞离开画面', shotSize: '中景', camera: '推' });
  s = a.script;
  const b = sg.addShotAt(s, 1, { duration: '4', description: '路灯倒映在积水里', shotSize: '特写', lighting: '冷色路灯' });
  s = b.script;
  return s;
};

console.log('[1] marker / 归一化往返 / 表格投影');
{
  let s = sg.emptyScriptGenerator('我的脚本');
  s = { ...s, sourceScript: '原始剧本\n第二行', refs: ['/assets/a.png'], model: 'mock::text' };
  const node = nodeOf(s);
  ok(sg.isScriptNode(node), '带显式版本标记的 table 节点认脚本节点');
  ok(!sg.isScriptNode({ ...node, data: { table: node.data.table } }), '没有 scriptGenerator 标记的普通表不认脚本节点');
  ok(!sg.isScriptNode({ ...node, data: { scriptGenerator: { kind: 'scriptGenerator', version: 99 } } }), '未知版本不认');
  const norm = sg.normalizeScriptGenerator(JSON.parse(JSON.stringify(s)));
  eq(norm.sourceScript, '原始剧本\n第二行', '原始剧本多行保留');
  eq(norm.refs, ['/assets/a.png'], '素材保留');
  const t = table.tableOf(node);
  eq(t.columns.slice(0, 9), ['镜号', '时长', '画面描述', '景别', '光影氛围', '对白或旁白', '音效', '运镜', '提示词状态'], '投影出九列基础字段');
  ok(wf.isStoryboardTable({ nodes: [node], edges: [] }, node), 'isStoryboardTable 认脚本标记');
}

console.log('[2] 手写两镜 / 行操作跟随稳定 ID / 表格投影派生');
{
  let s = scriptWith2();
  const [a, b] = s.shots;
  ok(a.id !== b.id && a.id && b.id, '镜头有稳定唯一 ID');
  let moved = sg.moveShot(s, a.id, 1);
  eq(moved.shots.map((x) => x.id), [b.id, a.id], '换序后 ID 随镜头移动');
  const dup = sg.duplicateShot(moved, b.id);
  eq(dup.script.shots.length, 3, '复制镜头');
  ok(dup.shot.id !== b.id, '复制生成新 ID');
  const del = sg.removeShot(dup.script, a.id);
  eq(del.shots.length, 2, '删除镜头');
  eq(del.shots.map((x) => x.id), [b.id, dup.shot.id], '删行后剩余镜头 ID 不变');
  const node = nodeOf(moved);
  const rows = table.batchRows({ nodes: [node], edges: [] }, 'x');
  eq(rows.length, 0, '没有生成节点时 batchRows 不臆造行');
  const t = table.tableOf(node);
  eq(t.rows.map((r) => r[0]), ['1', '2'], '镜号按顺序显示');
  eq(t.rows.map((r) => r[2]), ['路灯倒映在积水里', '雨夜，红伞离开画面'], '表格投影随当前顺序变化');
}

console.log('[3] 资产：稳定 ID / 分区 / 共用与单镜参考 / 移除影响');
{
  let s = scriptWith2();
  const added = sg.addAsset(s, 'character', { name: '红伞', description: '黑色长柄红伞' });
  s = added.script; const asset = added.asset;
  ok(asset.id, '资产有稳定 ID');
  s = sg.setAssetShots(s, asset.id, s.shots.map((x) => x.id));
  eq(sg.assetUsage(s, asset.id).length, 2, '同一角色可关联多镜');
  s = sg.patchAsset(s, asset.id, { image: '/assets/umbrella.png' });
  s = sg.patchShot(s, s.shots[0].id, (x) => ({ ...x, refs: ['/assets/shot-ref.png'] }));
  const refs0 = sg.shotEffectiveRefs(s, s.shots[0]);
  eq(refs0.map((r) => r.origin), ['asset', 'shot'], '共用角色与单镜参考并存');
  eq(sg.shotEffectiveRefs(s, s.shots[1]).length, 1, '另一镜只带共用资产');
  const rem = sg.removeAsset(s, asset.id);
  eq(rem.affected.length, 2, '移除前能给出影响范围');
  eq(rem.script.assets.length, 0, '移除资产');
  eq(rem.script.shots[0].assetIds, [], '解除所有镜头关联');
  eq(rem.script.shots[0].refs, ['/assets/shot-ref.png'], '单镜参考不受影响');
}

console.log('[4] 本地组合：静态词不拼对白 / 音效 / 时长；手写与复核状态');
{
  let s = scriptWith2();
  s = sg.patchShot(s, s.shots[0].id, (x) => ({ ...x, dialogue: '快走！', sound: '雨声与雷声' }));
  const shot = s.shots[0];
  const staticText = sg.composeStaticPrompt(shot);
  ok(staticText.includes('雨夜，红伞离开画面'), '静态词包含画面描述');
  ok(!staticText.includes('快走') && !staticText.includes('雨声') && !staticText.includes('5秒') && !staticText.includes('5s'), '静态词不拼对白 / 音效 / 时长');
  const videoText = sg.composeVideoPrompt(shot);
  ok(videoText.includes('推') && videoText.includes('运镜'), '动态词包含运镜');
  s = sg.patchShot(s, shot.id, (x) => ({ ...x, staticPrompt: staticText, staticMeta: { source: 'local', base: sg.promptSourceSignature(x, s.assets, 'static') } }));
  eq(sg.promptStatus(s.shots[0], 'static', s.assets), 'done', '本地组合后静态词完成');
  s = sg.patchShot(s, s.shots[0].id, (x) => ({ ...x, dialogue: '改了一句对白' }));
  eq(sg.promptStatus(s.shots[0], 'static', s.assets), 'done', '改对白不影响静态词状态');
  s = sg.patchShot(s, s.shots[0].id, (x) => ({ ...x, lighting: '换成暖色逆光' }));
  eq(sg.promptStatus(s.shots[0], 'static', s.assets), 'stale', '改光影后静态词待复核');
  s = sg.patchShot(s, s.shots[0].id, (x) => ({ ...x, staticMeta: { ...x.staticMeta, error: '模型失败' } }));
  eq(sg.promptStatus(s.shots[0], 'static', s.assets), 'failed', '失败状态单独显示');
  eq(sg.promptStatus(s.shots[1], 'static', s.assets), 'missing', '空提示词是缺失');
}

console.log('[5] 文本模型回复解析 / 替换预览');
{
  const reply = '```json\n' + JSON.stringify({ shots: [{ duration: '5', description: '雨夜红伞', shotSize: '中景', camera: '推' }, { duration: 4, description: '路灯倒影' }] }) + '\n```';
  const shots = sg.parseScriptReply(reply);
  eq(shots.length, 2, '解析 fenced JSON 两镜');
  eq(shots[1].duration, '4', '数字时长转字符串');
  assert.throws(() => sg.parseScriptReply(''), /空回复/, '空回复可读报错');
  assert.throws(() => sg.parseScriptReply('{bad json'), /合法 JSON/, '非法结构可读报错');
  assert.throws(() => sg.parseScriptReply('{"shots":[]}'), /至少一个镜头/, '空数组可读报错');
  let s = scriptWith2();
  const preview = sg.buildReplacePreview(s, shots);
  eq(preview.oldCount, 2, '旧稿 2 镜');
  eq(preview.newCount, 2, '新稿 2 镜');
  ok(preview.changed >= 1, '替换预览标出差异');
  const kept = s;
  ok(kept.shots[0].description.includes('红伞'), '预览前不改旧稿');
  const replaced = sg.replaceShots(s, shots, 'script');
  eq(replaced.shots.length, 2, '确认替换后使用新稿');
  eq(replaced.shots[0].promptStatus, undefined, '空提示词状态由派生函数计算');
}

console.log('[6] 角色入口：稳定角色资产与多镜关联 / 有描述无图');
{
  let s = { ...sg.emptyScriptGenerator(), entry: 'character', requirement: '雨夜遇到红伞', character: { name: '阿青', description: '短发，穿深色风衣', image: '' } };
  const shots = sg.parseScriptReply(JSON.stringify({ shots: [{ description: '阿青站在雨夜街口' }, { description: '阿青抬头看路灯' }] }));
  s = sg.replaceShots(s, shots, 'character');
  const asset = s.assets.find((a) => a.kind === 'character');
  ok(asset && asset.id, '角色描述生成稳定资产 ID');
  eq(asset.name, '阿青', '角色名写入资产');
  eq(asset.description, '短发，穿深色风衣', '角色描述写入资产');
  eq(s.shots.map((x) => x.assetIds[0]), [asset.id, asset.id], '两镜引用同一角色资产');
  eq(s.character.assetId, asset.id, '角色入口保存稳定 assetId');
  const again = sg.replaceShots(s, sg.parseScriptReply(JSON.stringify({ shots: [{ description: '新一镜' }] })), 'character');
  eq(again.assets.find((a) => a.kind === 'character').id, asset.id, '重新生成仍复用同一角色资产 ID');
  eq(again.shots[0].assetIds, [asset.id], '新镜头关联同一角色');
}

console.log('[7] 批量行派生：三镜图片 / 视频专属输入与输入版本');
{
  let s = scriptWith2();
  s = sg.patchShot(s, s.shots[0].id, (x) => ({ ...x, staticPrompt: '红伞离开，雨夜街口，冷色灯光', videoPrompt: '红伞缓慢离开画面，镜头推进', firstFrame: '/assets/first.png' }));
  s = sg.patchShot(s, s.shots[1].id, (x) => ({ ...x, staticPrompt: '路灯倒映积水特写', videoPrompt: '水面涟漪轻晃', lastFrame: '/assets/last.png' }));
  const asset = sg.addAsset(s, 'prop', { name: '红伞', description: '红色长柄伞', image: '/assets/umbrella.png' }); s = asset.script;
  s = sg.setAssetShots(s, asset.asset.id, s.shots.map((x) => x.id));
  s = sg.patchShot(s, s.shots[0].id, (x) => ({ ...x, refs: ['/assets/ref1.png'] }));
  s = { ...s, refs: ['/assets/shared.png'] };
  const scriptNode = nodeOf(s);
  const imageNode = { id: 'img1', kind: 'image', x: 500, y: 0, w: 240, h: 240, text: '分镜图片', data: { gen: { title: '分镜图片', prompt: '', params: { model: 'mock::image', ratio: '16:9', count: 2 }, hist: [], hi: 0, order: [] } } };
  const videoNode = { id: 'vid1', kind: 'video', x: 500, y: 100, w: 320, h: 180, text: '分镜视频', data: { gen: { title: '分镜视频', prompt: '', params: { model: 'mock::video', ratio: '16:9', mode: '首帧' }, hist: [], hi: 0, order: [] } } };
  const doc = { nodes: [scriptNode, imageNode, videoNode], edges: [{ id: 'e1', from: 'sg1', to: 'img1' }, { id: 'e2', from: 'sg1', to: 'vid1' }] };
  const irows = table.batchRows(doc, 'img1');
  eq(irows.length, 2, '图片任务按镜头 2 行');
  eq(irows[0].text, '红伞离开，雨夜街口，冷色灯光', '图片行 text 是该镜静态提示词');
  ok(!irows[0].text.includes('对白') && !irows[0].text.includes('雨声'), '图片行不带对白音效');
  eq(irows[0].media.map((m) => (m.url || m.src)).sort(), ['/assets/ref1.png', '/assets/shared.png', '/assets/umbrella.png'].sort(), '图片行引用图含共用图、资产图、单镜参考');
  eq(irows[0].ratio, '16:9', '图片行带比例');
  eq(irows[1].media.map((m) => (m.url || m.src)).sort(), ['/assets/shared.png', '/assets/umbrella.png'].sort(), '第二镜只带共用图和资产图');
  const vrows = table.batchRows(doc, 'vid1');
  eq(vrows.length, 2, '视频任务按镜头 2 行');
  eq(vrows[0].text, '红伞缓慢离开画面，镜头推进', '视频行 text 是该镜动态提示词');
  eq(vrows[0].media.map((m) => m.as), ['first'], '第一镜只带首帧');
  ok(!vrows[0].media.some((m) => (m.url || m.src) === '/assets/last.png'), '第一镜不带第二镜尾帧');
  eq(vrows[1].media.map((m) => m.as), ['last'], '第二镜只带可选尾帧，不含第一镜首帧');
  eq(vrows[1].dur, 4, '视频行带镜头时长');
  eq(vrows[1].media.length, 1, '缺首帧时不偷偷引用其它镜头图');
  const v0 = vrows[0].inputVersion;
  const reordered = sg.moveShot(s, s.shots[0].id, 1); const rnode = nodeOf(reordered);
  const rdoc = { ...doc, nodes: [rnode, imageNode, videoNode] };
  const ri = table.batchRows(rdoc, 'img1');
  eq(ri[1].shotId, s.shots[0].id, '换序后行仍按 shotId 认领');
  eq(ri[1].inputVersion, irows[0].inputVersion, '换序不改变该镜输入版本');
  const changed = sg.patchShot(reordered, s.shots[0].id, (x) => ({ ...x, staticPrompt: '新的静态词' }));
  const ci = table.batchRows({ ...doc, nodes: [nodeOf(changed), imageNode, videoNode] }, 'img1');
  ok(ci.find((r) => r.shotId === s.shots[0].id).inputVersion !== irows[0].inputVersion, '提示词变更后输入版本变化');
  eq(table.batchRows({ ...doc, nodes: [nodeOf(sg.patchShot(s, s.shots[0].id, (x) => ({ ...x, lighting: '新光' }))), imageNode, videoNode] }, 'vid1')[0].inputVersion, v0, '只改光影（不影响视频行媒体和动态词）视频输入版本不变');
}

console.log('[8] 批量范围 shotIds / rowsToRun / 结果版本与归属');
{
  const s0 = scriptWith2();
  const s = sg.patchShot(s0, s0.shots[0].id, (x) => ({ ...x, staticPrompt: '一' }));
  const scriptNode = nodeOf(sg.patchShot(s, s.shots[1].id, (x) => ({ ...x, staticPrompt: '二' })));
  const imageNode = { id: 'img1', kind: 'image', x: 500, y: 0, w: 240, h: 240, text: '', data: { gen: { title: '图', prompt: '', params: { model: 'mock::image', count: 2, ratio: '1:1' }, hist: [], hi: 0, order: [] }, batch: { settings: { manual: true, selected: [], shotIds: [s.shots[1].id], concurrency: 2, startRow: 1, failure: 'continue' }, journal: null } } };
  const doc = { nodes: [scriptNode, imageNode], edges: [{ id: 'e1', from: 'sg1', to: 'img1' }] };
  const rows = table.batchRows(doc, 'img1');
  const run = table.rowsToRun(rows, table.batchOf(imageNode).settings);
  eq(run.map((r) => r.shotId), [s.shots[1].id], '只运行选中的镜头，按稳定 ID 而非行号');
  const plan = wf.taskPlanOf(doc, 'img1', { model: model('mock::image', 'image', { batch: [1, 2], ratios: ['1:1'], i2i: true, maxRefs: 4 }) });
  eq(plan.taskCount, 2, '两张镜头都有内容');
  eq(plan.runCount, 1, '只计划所选镜头 1 条任务');
  eq(plan.plannedImages, 2, '1 镜 × 每镜 2 张 = 计划 2 张');
  const updated = sg.applyScriptBatchResult(s, { shotId: s.shots[1].id, kind: 'image', inputVersion: 'v1', nodeId: 'res1', runId: 'b1', urls: ['/assets/c1.png', '/assets/c2.png'] });
  eq(updated.shots[1].imageResult.urls, ['/assets/c1.png', '/assets/c2.png'], '候选图归属原镜头');
  eq(updated.shots[0].imageResult, undefined, '不会写入其他镜头');
  eq(sg.selectFirstFrame(updated, s.shots[1].id, '/assets/c2.png').shots[1].firstFrame, '/assets/c2.png', '显式选择候选 2 为首帧');
  eq(updated.shots[1].firstFrame, '', '选择首帧前不会自动覆盖为空首帧');
  const afterDelete = sg.removeShot(updated, s.shots[1].id);
  const late = sg.applyScriptBatchResult(afterDelete, { shotId: s.shots[1].id, kind: 'image', inputVersion: 'v1', nodeId: 'res2', urls: ['/assets/late.png'] });
  eq(late.shots.length, 1, '删镜后迟到结果不会新增行');
  ok(late.shots.every((x) => !x.imageResult || x.imageResult.urls[0] !== '/assets/late.png'), '迟到结果不会写回已删镜头');
}

console.log('[9] AI 优化建议逐行接受 / 放弃，手改保留');
{
  let s = scriptWith2();
  s = sg.patchShot(s, s.shots[1].id, (x) => ({ ...x, staticPrompt: '我手写的第二镜' }));
  const shots = s.shots;
  const parsed = sg.parsePromptOptimizeReply(JSON.stringify({ shots: [{ id: shots[0].id, staticPrompt: 'AI 静态一', videoPrompt: 'AI 动态一' }, { id: shots[1].id, staticPrompt: 'AI 静态二' }] }), shots);
  s = sg.suggestPrompts(s, parsed, 'mock::text');
  eq(Object.keys(s.suggestions).length, 2, '两条建议按镜头保存');
  const accepted = sg.acceptSuggestion(s, shots[0].id, 'static');
  eq(accepted.shots[0].staticPrompt, 'AI 静态一', '接受静态建议');
  ok(accepted.suggestions[shots[0].id].videoPrompt, '同镜动态建议仍保留待决定');
  const dismissed = sg.dismissSuggestion(accepted, shots[0].id);
  eq(dismissed.suggestions[shots[0].id], undefined, '放弃建议');
  eq(dismissed.shots[0].videoPrompt, '', '放弃不会写入动态词');
  eq(dismissed.shots[1].staticPrompt, '我手写的第二镜', '未接受建议的第二镜手写内容保留');
  s = sg.acceptSuggestion(s, shots[1].id, 'static');
  eq(s.shots[1].staticPrompt, 'AI 静态二', '另一镜接受才写入');
  assert.throws(() => sg.parsePromptOptimizeReply('{"shots":[]}', shots), /结构不完整/, '空优化结果报错');
}

console.log('[10] CSV 导出保留中文 / 多行 / 引号');
{
  let s = scriptWith2();
  s = sg.patchShot(s, s.shots[0].id, (x) => ({ ...x, dialogue: '他说："别走"\n然后转身', staticPrompt: '雨夜\n红伞，离开' }));
  const csv = table.csvFromTable(sg.scriptTableOf(s));
  ok(csv.includes('"他说：""别走""\n然后转身"'), 'JSON/CSV 双引号与换行按 RFC4180 保留');
  ok(csv.includes('雨夜\n红伞，离开'), '多行提示词保留');
  ok(csv.startsWith('镜号,时长,画面描述'), '首行列名');
}


console.log('[11] 草稿隔离 / 提交快照 / 参考图上限');
{
  const s = { ...sg.emptyScriptGenerator(), entry: 'character', requirement: '火星故事', sourceScript: '雨中的小猫', character: { name: '阿青', description: '短发', image: '/assets/char.png' }, refs: ['/assets/a.png'] };
  const scriptPrompt = sg.splitPrompt(s, 'script', { imageCount: 0 });
  ok(scriptPrompt.includes('雨中的小猫'), '剧本提示词使用当前剧本草稿');
  ok(!scriptPrompt.includes('火星故事') && !scriptPrompt.includes('短发'), '剧本提示词不含角色模式隐藏字段');
  ok(!/已附 \d+ 张参考图/.test(scriptPrompt), '未传图片时不声称已附参考图');
  ok(sg.splitPrompt(s, 'script').includes('已附 1 张参考图'), '默认按当前 refs 计数，仍只描述发送的图片');
  const scriptPrompt5 = sg.splitPrompt(s, 'script', { imageCount: 5 });
  ok(scriptPrompt5.includes('已附 5 张参考图'), '提示词只描述实际发送的图片数');
  const charPrompt = sg.splitPrompt(s, 'character', { imageCount: 0 });
  ok(charPrompt.includes('火星故事') && charPrompt.includes('短发'), '角色提示词含角色设定与故事要求');
  ok(!charPrompt.includes('雨中的小猫'), '角色提示词不含剧本隐藏字段');
  ok(charPrompt.includes('仅使用角色文字描述') && !charPrompt.includes('已附角色参考图'), '角色纯文字不声称附角色图');
  ok(sg.splitPrompt(s, 'character', { imageCount: 1 }).includes('已附角色参考图'), '角色图随请求时说明已附角色参考图');
  eq(sg.scriptVisibleDraft(s, 'script'), '雨中的小猫', '可见草稿按剧本模式取');
  eq(sg.scriptVisibleDraft(s, 'character'), '火星故事', '可见草稿按角色模式取');
  eq(sg.quoteInputsForScript({ ...s, entry: 'script' }).prompt, '雨中的小猫', '报价输入的提示词只用当前模式可见草稿');
  eq(sg.quoteInputsForScript(s).prompt, '火星故事', '角色模式下报价输入只取角色要求');
  const snapPrompt = sg.splitPrompt({ ...s, requirement: '后来改的要求', sourceScript: '后来改的剧本' }, 'script', { draft: '提交时剧本', imageCount: 0 });
  ok(snapPrompt.includes('提交时剧本') && !snapPrompt.includes('后来改的剧本'), 'prompt 使用提交时快照而非后来改为的数据');
  const norm = sg.normalizeScriptGenerator({ ...s, ignoreRefs: true });
  eq(norm.ignoreRefs, true, 'ignoreRefs 归一化保留');
  ok(!sg.splitPrompt({ ...s, ignoreRefs: true }, 'script').includes('已附'), '仅发送文字时不声称附图');
  eq(sg.SCRIPT_REF_LIMIT, 8, '参考图上限与 callTableLlm 一致');
  const pending = sg.normalizeScriptGenerator({ ...s, pendingReplace: { shots: [{ duration: '5', description: '新镜头' }], entry: 'character', createdAt: 123, sourceText: '火星故事', character: { name: '阿青', description: '短发', image: '', useDescriptionOnly: true } } });
  ok(pending.pendingReplace && pending.pendingReplace.sourceText === '火星故事' && pending.pendingReplace.character && pending.pendingReplace.character.description === '短发' && pending.pendingReplace.character.useDescriptionOnly === true, 'pendingReplace 归一化保留来源快照');
  eq(pending.pendingReplace.createdAt, 123, 'pendingReplace.createdAt 保留');
  const confirmed = sg.replaceShots({ ...s, requirement: '后来改的要求', character: { ...s.character, description: '后来改的长发' } }, pending.pendingReplace.shots, pending.pendingReplace.entry, pending.pendingReplace.sourceText, pending.pendingReplace.character);
  eq(confirmed.entry, 'character', '确认替换沿用提交时入口');
  eq(confirmed.character.description, '后来改的长发', '确认替换不回滚后来编辑的角色草稿');
  eq(confirmed.shots[0].description, '新镜头', '确认替换写入候选镜头');
  ok(confirmed.assets.some((a) => a.kind === 'character' && a.description === '短发'), '角色资产来自提交时快照');
  eq(confirmed.requirement, '后来改的要求', '确认替换不回滚用户后来编辑的草稿');
  const scriptReplace = sg.replaceShots({ ...s, entry: 'script', character: { ...s.character, description: '后来改的长发' } }, pending.pendingReplace.shots, 'script', '雨中的小猫', pending.pendingReplace.character);
  eq(scriptReplace.character.description, '后来改的长发', '剧本替换确认不回滚后来改的角色草稿');
  eq(scriptReplace.entry, 'script', '剧本替换确认沿用剧本入口');
}

console.log('[12] 图片归属来源与原稿快照');
{
  let s = sg.emptyScriptGenerator();
  s = sg.addScriptImageLink(s, { mode: 'script', kind: 'edge', url: '/assets/product.png', edgeId: 'e1', nodeId: 'img1' });
  eq(s.refs, ['/assets/product.png'], '连线归属剧本模式：加入 refs');
  eq(s.character.image, '', '连线归属剧本模式：不污染角色图');
  s = sg.addScriptImageLink(s, { mode: 'character', kind: 'edge', url: '/assets/char.png', edgeId: 'e2', nodeId: 'img2' });
  eq(s.refs, ['/assets/product.png'], '角色连线不加入剧本 refs');
  eq(s.character.image, '/assets/char.png', '角色连线写入角色图');
  let s2 = sg.addScriptImageLink(s, { mode: 'script', kind: 'manual', url: '/assets/product.png' });
  eq(s2.refs, ['/assets/product.png'], '同图多来源不重复显示');
  eq(s2.imageLinks.filter((l) => l.url === '/assets/product.png').length, 2, '连线 + 手动来源都保留');
  s2 = sg.unlinkScriptImageEdge(s2, 'e1');
  eq(s2.refs, ['/assets/product.png'], '断开一条边后其他来源仍保留参考图');
  s2 = sg.removeScriptImageRef(s2, 'script', '/assets/product.png');
  eq(s2.refs, [], '显式移除参考图只清当前模式来源');
  eq(s2.character.image, '/assets/char.png', '移除参考图不影响另一模式');
  const legacy = { ...sg.emptyScriptGenerator(), refs: ['/assets/legacy.png'], character: { ...sg.emptyScriptGenerator().character, image: '/assets/legacy-char.png' } };
  const ensured = sg.ensureScriptImageLinks(legacy);
  eq(ensured.refs, ['/assets/legacy.png'], '旧数据 refs 保留');
  eq(ensured.character.image, '/assets/legacy-char.png', '旧数据角色图保留');
  ok(ensured.imageLinks.some((l) => l.mode === 'script' && l.kind === 'shared' && l.url === '/assets/legacy.png'), '旧数据补显式共享来源');
  const unlinkedLegacy = sg.unlinkScriptImageEdge(legacy, 'not-owned');
  eq(unlinkedLegacy.refs, ['/assets/legacy.png'], '旧数据断无关边不丢参考图');
  const origin = { entry: 'character', sourceText: '火星故事', characterName: '阿青', characterDescription: '短发', modelName: 'Mock 文本', imageCount: 0 };
  const withOrigin = { ...sg.emptyScriptGenerator(), origin, pendingReplace: { shots: [{ duration: '5', description: '新镜' }], entry: 'character', createdAt: 1, sourceText: '火星故事', origin } };
  const norm = sg.normalizeScriptGenerator(JSON.parse(JSON.stringify(withOrigin)));
  eq(norm.origin, origin, '归一化保留已采用稿来源快照');
  eq(norm.pendingReplace.origin, origin, '归一化保留候选稿来源快照');
  const replaced = sg.replaceShots({ ...sg.emptyScriptGenerator(), origin }, [{ duration: '5', description: '新镜' }], 'character', '新要求', undefined, { ...origin, sourceText: '新要求', imageCount: 1 });
  eq(replaced.origin.sourceText, '新要求', '确认替换切换到新来源快照');
  eq(replaced.origin.imageCount, 1, '来源快照记录实际发送图片数');
  const cleared = sg.replaceShots({ ...sg.emptyScriptGenerator(), origin }, [{ duration: '5', description: '旧候选' }], 'script', '旧要求', undefined, null);
  ok(!cleared.origin, '旧候选无来源时清除旧来源，避免把旧稿来源安到新稿上');
  const kept = sg.replaceShots({ ...sg.emptyScriptGenerator(), origin }, [{ duration: '5', description: '手改' }], 'manual');
  eq(kept.origin, origin, '后续手改镜头不改已采用稿来源');
  const two = sg.replaceShots({ ...sg.emptyScriptGenerator(), origin }, [{ duration: '5', description: '一' }, { duration: '5', description: '二' }], 'script', '原文');
  const oneLeft = sg.removeShot(two, two.shots[0].id);
  eq(oneLeft.origin, origin, '删一镜不改已采用稿来源');
  const noneLeft = sg.removeShot(oneLeft, oneLeft.shots[0].id);
  ok(!noneLeft.origin, '镜头删空后清除旧稿来源，手写重建不冒用旧原文');
}

console.log('[13] 脚本副本图片来源重映射与悬空绑定清理');
{
  const s = { ...sg.emptyScriptGenerator(), refs: ['/assets/a.png'], imageLinks: [
    { id: 'edge:e1', mode: 'script', kind: 'edge', url: '/assets/a.png', edgeId: 'e1', nodeId: 'img1' },
    { id: 'm1', mode: 'character', kind: 'manual', url: '/assets/char.png', nodeId: 'img1' },
  ], character: { name: '阿青', description: '短发', image: '/assets/char.png', sourceNodeId: 'img1' }, assets: [{ id: 'asset1', kind: 'character', name: '阿青', description: '短发', image: '/assets/char.png', sourceNodeId: 'img1' }] };
  const copied = sg.remapScriptInputsForCopy(s, new Map([['img1', 'new-img'], ['sg', 'new-sg']]), new Map([['e1', 'new-e1']]));
  eq(copied.imageLinks[0].edgeId, 'new-e1', '副本边链接换成新边');
  eq(copied.imageLinks[0].nodeId, 'new-img', '副本上游节点换成新节点');
  eq(copied.imageLinks[0].mode, 'script', '沿用原归属模式');
  eq(copied.imageLinks[1].nodeId, 'new-img', '手动来源上游节点也重映射');
  eq(copied.character.sourceNodeId, 'new-img', '角色 sourceNodeId 重映射');
  eq(copied.assets[0].sourceNodeId, 'new-img', '资产 sourceNodeId 重映射');
  eq(copied.refs, ['/assets/a.png'], 'refs 保持');
  eq(copied.character.image, '/assets/char.png', '角色图保持');
  const alone = sg.remapScriptInputsForCopy(s, new Map([['sg', 'new-sg']]), new Map());
  eq(alone.imageLinks[0].kind, 'shared', '未复制的边转为独立来源');
  eq(alone.imageLinks[0].edgeId, undefined, '独立来源不引用原边 ID');
  eq(alone.imageLinks[0].nodeId, undefined, '独立来源不引用原节点 ID');
  eq(alone.refs, ['/assets/a.png'], '旧稿参考保留');
  eq(alone.imageLinks[1].nodeId, undefined, '手动来源去掉未复制节点 id');
  eq(alone.character.sourceNodeId, undefined, '角色 sourceNodeId 未复制则清空');
  eq(alone.character.image, '/assets/char.png', '角色图独立保留');
  const stale = { ...sg.emptyScriptGenerator(), refs: ['/assets/a.png'], imageLinks: [
    { id: 'stale', mode: 'script', kind: 'edge', url: '/assets/a.png', edgeId: 'old-edge', nodeId: 'img1' },
    { id: 'edge:e1', mode: 'script', kind: 'edge', url: '/assets/a.png', edgeId: 'e1', nodeId: 'img1' },
  ] };
  const cleaned = sg.cleanupScriptImageLinks(stale, new Set(['e1']), new Set(['img1']));
  eq(cleaned.imageLinks.length, 1, '同 URL 有其他有效来源时去掉失效绑定');
  eq(cleaned.imageLinks[0].edgeId, 'e1', '保留有效边');
  eq(cleaned.refs, ['/assets/a.png'], '参考不丢');
  const onlyStale = { ...sg.emptyScriptGenerator(), refs: ['/assets/a.png'], imageLinks: [
    { id: 'stale', mode: 'script', kind: 'edge', url: '/assets/a.png', edgeId: 'old-edge', nodeId: 'gone' },
  ] };
  const cleaned2 = sg.cleanupScriptImageLinks(onlyStale, new Set(), new Set(['sg']));
  eq(cleaned2.imageLinks.length, 1, '唯一失效来源保留为独立素材');
  eq(cleaned2.imageLinks[0].kind, 'shared', '转为独立来源');
  eq(cleaned2.imageLinks[0].edgeId, undefined, '去掉失效边 ID');
  eq(cleaned2.imageLinks[0].nodeId, undefined, '去掉不存在的节点 ID');
  eq(cleaned2.refs, ['/assets/a.png'], '不误删旧稿素材');
  eq(s.imageLinks[0].edgeId, 'e1', '重映射不修改原脚本数据');
}

console.log('\n[PASS] 独立脚本生成器纯函数回归：全部通过');