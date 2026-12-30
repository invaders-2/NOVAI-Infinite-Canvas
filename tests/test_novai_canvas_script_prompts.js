#!/usr/bin/env node
'use strict';
/** 独立脚本生成器：提示词组合 / 静态用途 / 起止状态 / 跨镜一致性 / 手改保护与本地批量 / AI 优化约束 / 旧数据兼容 纯函数回归。 */
const path = require('path');
const fs = require('fs');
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
let asserts = 0;
const ok = (v, msg) => { assert.ok(v, msg); asserts += 1; };
const eq = (a, b, msg) => { assert.deepStrictEqual(a, b, msg); asserts += 1; };
const clone = (v) => JSON.parse(JSON.stringify(v));
const occurrences = (text, sub) => String(text).split(sub).length - 1;
const makeScript = () => { const s = sg.emptyScriptGenerator(); s.entry = 'manual'; return s; };

console.log('[1] 自动组合：镜号前缀 / 字段边界标点 / 光影不机械追加 / 确定性 / 不可变');
{
  const shot = sg.newShot({
    description: '镜头二：雨夜红伞离开画面。',
    shotSize: '中景',
    lighting: '冷色路灯氛围',
    dialogue: '快走！',
    sound: '雨声',
    duration: '5',
  });
  const snap = clone(shot);
  const st = sg.composeStaticPrompt(shot);
  ok(st.includes('雨夜红伞离开画面'), '静态词保留画面描述正文（已去镜号）');
  ok(!st.includes('镜头二：'), '自动组合不机械拼进镜头二标签');
  ok(!st.includes('快走') && !st.includes('雨声'), '静态词不拼对白与音效');
  ok(!st.includes('。；') && !st.includes('；。') && !st.includes('，，'), '字段边界无。； / ；。 / ，，拼接');
  ok(!st.includes('氛围光影氛围') && !st.endsWith('光影氛围。'), '含氛围/光影的 lighting 不再机械追加光影氛围');
  ok(/[。]$/.test(st), '静态词以句号收尾');
  ok(!st.includes('。。'), '无重复句号');
  eq(shot, snap, '组合不修改原始镜头字段（镜号前缀保留在原文）');
  eq(sg.composeStaticPrompt(shot), st, '同一输入重复组合结果稳定');
  const video = sg.composeVideoPrompt(shot);
  ok(video.includes('雨夜红伞离开画面') && !video.includes('镜头二：'), '动态词同样清理镜号前缀');
  ok(!video.includes('。；') && !video.includes('；。') && !video.includes('，，'), '动态词边界标点干净');
  eq(sg.composeVideoPrompt(shot), video, '动态组合确定性');
  eq(shot, snap, '动态组合也不修改原镜头');
}

console.log('[2] 标点边界：字段以。；，结尾 / lighting 已含光或完整句 / 空字段跳过 / 描述已含光线不堆叠');
{
  const shot = sg.newShot({
    description: '人物站在窗边；',
    shotSize: '近景，',
    lighting: '形成柔和阴影。',
  });
  const st = sg.composeStaticPrompt(shot);
  ok(st.includes('人物站在窗边') && st.includes('近景构图'), '描述与景别保留');
  ok(!st.includes('。；') && !st.includes('；。') && !st.includes('，，'), '字段尾部标点不会拼出空标点');
  ok(!st.includes('形成柔和阴影光影氛围'), 'lighting 已含「影」不机械追加光影氛围');
  ok(st.includes('形成柔和阴影'), '保留 lighting 原意');
  const descLight = sg.newShot({ description: '暖光照进房间，形成柔和阴影，墙面有光斑。', lighting: '柔和光影' });
  const st2 = sg.composeStaticPrompt(descLight);
  ok(!st2.includes('柔和光影'), '描述已含类似光线时不堆叠 lighting 子句');
  const descSame = sg.newShot({ description: '形成柔和阴影的画面', lighting: '形成柔和阴影' });
  eq(occurrences(sg.composeStaticPrompt(descSame), '形成柔和阴影'), 1, '描述与 lighting 重复的光影描述只出现一次');
  const onlySize = sg.newShot({ description: ' ', lighting: '', shotSize: '中景' });
  const st3 = sg.composeStaticPrompt(onlySize);
  ok(st3.includes('中景构图') && !st3.includes('；；') && !st3.includes('，，'), '空字段跳过仍可组合非空字段');
  eq(sg.composeStaticPrompt(sg.newShot({})), '', '全空字段返回空字符串');
  eq(sg.composeVideoPrompt(sg.newShot({})), '', '全空字段动态词返回空字符串');
  const explicit = sg.newShot({ description: '镜头二：手写原文', staticPrompt: '我手写的提示词，镜头二：保留', videoPrompt: '我手写的动态' });
  eq(sg.effectiveStaticPrompt(explicit), '我手写的提示词，镜头二：保留', '用户明确手写的提示词原样保留，不被镜号清理影响');
  eq(sg.effectiveVideoPrompt(explicit), '我手写的动态', '手写动态词原样保留');
  const prefix3 = sg.newShot({ description: '镜号 3：路灯下的雨伞' });
  ok(!sg.composeStaticPrompt(prefix3).includes('镜号 3：') && sg.composeStaticPrompt(prefix3).includes('路灯下的雨伞'), '镜号 3：前缀同样清理');
  const prefixNoNum = sg.newShot({ description: '镜号：雨夜街口' });
  ok(!sg.composeStaticPrompt(prefixNoNum).includes('镜号：') && sg.composeStaticPrompt(prefixNoNum).includes('雨夜街口'), '镜号：无数字前缀同样清理');
  const prefixDi = sg.newShot({ description: '第2镜：雨夜街口' });
  ok(!sg.composeStaticPrompt(prefixDi).includes('第2镜：') && sg.composeStaticPrompt(prefixDi).includes('雨夜街口'), '第N镜：前缀清理');
  const notLabel = sg.newShot({ description: '镜头语言很克制' });
  ok(sg.composeStaticPrompt(notLabel).includes('镜头语言很克制'), '非镜号正文的镜头描述不被误删');
}

console.log('[3] 静态用途与纸飞机验收样例（首帧 / 最终画面 / 动态顺序且无重复无反向）');
{
  const base = makeScript();
  const added = sg.addShotAt(base, 0, {
    description: '飞机向右下方平稳滑落，镜头轻轻下摇，落到椅面后静止',
    startState: '米白纸飞机悬在木椅左上方，机头朝右下，浅蓝折痕清晰',
    endState: '纸飞机平放在椅面，机身与椅面接触，投下短而柔和的阴影',
    camera: '轻轻下摇',
    duration: '5',
    staticPurpose: 'first',
  });
  const shot = added.shot;
  const first = sg.composeStaticPrompt(shot);
  ok(first.includes('米白纸飞机悬在木椅左上方，机头朝右下，浅蓝折痕清晰'), '视频首帧用途静态词取开始前状态');
  ok(!first.includes('滑落'), '首帧静态词不带动作过程描述');
  ok(first.includes('动作开始前'), '首帧用途带动作开始前语义');
  const finalPrompt = sg.composeStaticPrompt({ ...shot, staticPurpose: 'final' });
  ok(finalPrompt.includes('纸飞机平放在椅面，机身与椅面接触，投下短而柔和的阴影'), '最终画面用途静态词取动作完成后状态');
  ok(!finalPrompt.includes('滑落'), '最终画面静态词不带动作过程描述');
  ok(finalPrompt.includes('动作完成后'), '最终画面用途带动作完成后语义');
  const rep = sg.composeStaticPrompt({ ...shot, staticPurpose: 'representative' });
  ok(rep.includes('飞机向右下方平稳滑落') && rep.includes('代表画面') === false, '代表画面用途静态词取画面描述');
  const video = sg.composeVideoPrompt(shot);
  const iStart = video.indexOf('米白纸飞机悬在木椅左上方');
  const iMove = video.indexOf('飞机向右下方平稳滑落');
  const iEnd = video.indexOf('纸飞机平放在椅面');
  ok(iStart >= 0 && iMove > iStart && iEnd > iMove, '动态词顺序：起点状态 → 运动描述 → 终点状态');
  eq(occurrences(video, '滑落'), 1, '动态词不重复滑落动作');
  eq(occurrences(video, '下摇'), 1, '相机下摇已在描述中时不重复追加运镜');
  ok(!/向上|上升|飞起|向顶部/.test(video), '动态词不出现与终点相反的方向指令');
  ok(video.includes('起点：') && video.includes('运动：') && video.includes('终点：'), '动态词按起点/运动/终点分段');
  const withCamera = sg.composeVideoPrompt({ ...shot, description: '飞机向右下方平稳滑落，落到椅面后静止' });
  ok(withCamera.includes('运镜：轻轻下摇'), '描述未含运镜时补入运镜');
  const idxCam = withCamera.indexOf('运镜：轻轻下摇');
  const idxEnd2 = withCamera.indexOf('终点：');
  ok(idxCam > withCamera.indexOf('运动：') && idxCam < idxEnd2, '运镜位于运动描述内且早于终点状态');
  ok(!sg.composeVideoPrompt({ ...shot, endState: '' }).includes('终点：'), '终点状态为空时不输出空标签');
  ok(!sg.composeVideoPrompt({ ...shot, startState: '' }).includes('起点：'), '起点状态为空时不输出空标签');
  const src = fs.readFileSync(path.join(root, 'novai-canvas-ui/src/canvas/canvas-next/scriptGenerator.ts'), 'utf8');
  ok(!src.includes('纸飞机') && !src.includes('米白'), '生产代码不硬编码纸飞机验收样例');
  const emptyState = sg.addShotAt(base, 0, { description: '空状态镜头', staticPurpose: 'first' }).shot;
  ok(!sg.composeStaticPrompt(emptyState).includes('米白') && sg.composeStaticPrompt(emptyState).includes('空状态镜头'), '缺开始状态时退回画面描述，不编造主体/方向/场景');
}

console.log('[4] 动态词字段顺序与光影信息');
{
  const shot = sg.newShot({ description: '人物转身走向门口。', startState: '人物站在窗边', endState: '人物停在门口', camera: '缓慢右移', duration: '3.5', lighting: '暖色灯光' });
  const v = sg.composeVideoPrompt(shot);
  const order = ['人物站在窗边', '人物转身走向门口', '运镜：缓慢右移', '时长约 3.5 秒', '人物停在门口'].map((x) => v.indexOf(x));
  ok(order.every((n, i) => n >= 0 && (i === 0 || n > order[i - 1])), '动态词字段顺序稳定：起点→描述→运镜→时长→终点');
  eq(occurrences(v, '暖色灯光'), 1, '光影信息不重复堆叠');
  ok(!v.includes('。；') && !v.includes('；。'), '动态词边界标点干净');
  eq(sg.composeVideoPrompt(shot), v, '动态词确定性');
}

console.log('[5] 跨镜资产一致性 / 有效引用顺序 / 单镜变化隔离 / 新增组合 API');
{
  let s = makeScript();
  s = { ...s, refs: ['/shared-1.png', '/shared-2.png'] };
  const a1 = sg.addAsset(s, 'character', { id: 'asset-a', name: '阿青', description: '短发，穿深色风衣', image: '/a.png' }); s = a1.script;
  const a2 = sg.addAsset(s, 'prop', { id: 'asset-b', name: '红伞', description: '黑色长柄红伞', image: '/b.png' }); s = a2.script;
  const s1 = sg.addShotAt(s, 0, { description: '阿青撑着红伞站在雨夜街口', shotSize: '中景', assetIds: ['asset-b', 'asset-a'], refs: ['/shot-1.png'] }); s = s1.script;
  const s2 = sg.addShotAt(s, 1, { description: '阿青抬头看路灯', shotSize: '特写', assetIds: ['asset-a'] }); s = s2.script;
  const shot1 = s.shots[0]; const shot2 = s.shots[1];
  const p1 = sg.composeStaticPrompt(shot1, s);
  const p2 = sg.composeStaticPrompt(shot2, s);
  ok(p1.includes('关联素材：红伞（黑色长柄红伞）、阿青（短发，穿深色风衣）'), '关联资产按 shot.assetIds 顺序纳入稳定名称与描述');
  ok(p1.includes('参考图顺序：参考图 1 → 参考图 2 → 红伞 → 阿青 → 镜头参考 1'), '自动组合纳入 shotEffectiveRefs 有效引用顺序');
  ok(p2.includes('阿青（短发，穿深色风衣）') && !p2.includes('红伞'), '同一资产跨镜复用名称与关键外观，不夹带别镜资产');
  ok(p1.indexOf('红伞（黑色长柄红伞）') < p1.indexOf('阿青（短发，穿深色风衣）'), '资产顺序与关联顺序一致');
  const sChanged = { ...s, shots: [shot1, { ...shot2, description: '阿青转身离开' }] };
  eq(sg.composeStaticPrompt(sChanged.shots[0], sChanged), p1, '单镜改动不影响其他镜头自动组合');
  const sReordered = { ...s, shots: [{ ...shot1, assetIds: ['asset-a', 'asset-b'] }, shot2] };
  const p1Reordered = sg.composeStaticPrompt(sReordered.shots[0], sReordered);
  ok(p1Reordered.indexOf('阿青（短发，穿深色风衣）') < p1Reordered.indexOf('红伞（黑色长柄红伞）'), '改资产顺序只影响该镜组合顺序');
  eq(sg.composeStaticPrompt(shot2, sReordered), p2, '另一镜组合不受该镜资产顺序变化影响');
  const both = sg.composeShotPrompts(s, shot1, 'both');
  eq(both.staticPrompt, p1, 'composeShotPrompts 静态与 composeStaticPrompt 一致');
  eq(both.videoPrompt, sg.composeVideoPrompt(shot1, s), 'composeShotPrompts 动态与 composeVideoPrompt 一致');
  const onlyVideo = sg.composeShotPrompts(s, shot1, 'video');
  eq(onlyVideo.staticPrompt, '', 'which=video 不返回静态词');
  ok(onlyVideo.videoPrompt.includes('阿青（短发，穿深色风衣）'), '动态词也纳入跨镜资产信息');
  ok(typeof sg.composeStaticPrompt(shot1) === 'string' && sg.composeStaticPrompt(shot1).includes('阿青撑着红伞'), '旧调用 composeStaticPrompt(shot) 仍可运行');
  const node = { id: 'sg1', kind: 'table', x: 0, y: 0, w: 350, h: 320, text: s.title, data: { scriptGenerator: s, table: sg.scriptTableOf(s) } };
  const rows = sg.scriptBatchRows(node, s, 'image');
  ok(rows[0].text.includes('关联素材：红伞（黑色长柄红伞）'), '批量行有效静态词同样使用跨镜资产描述');
}

console.log('[6] 签名与待复核：用途 / 起止状态 / 资产与参考顺序');
{
  let s = makeScript();
  s = { ...s, refs: ['/shared.png'] };
  const a = sg.addAsset(s, 'prop', { id: 'asset-1', name: '纸船', description: '白色纸船', image: '/boat.png' }); s = a.script;
  const added = sg.addShotAt(s, 0, { description: '纸船漂在水面', staticPurpose: 'representative', startState: '纸船在左侧', endState: '纸船到右侧', assetIds: ['asset-1'] });
  s = added.script; const shot = s.shots[0];
  const sigStatic = sg.promptSourceSignature(shot, s.assets, 'static', s.refs);
  const sigVideo = sg.promptSourceSignature(shot, s.assets, 'video', s.refs);
  ok(sigStatic !== sg.promptSourceSignature({ ...shot, staticPurpose: 'first' }, s.assets, 'static', s.refs), '签名纳入 staticPurpose');
  ok(sigStatic !== sg.promptSourceSignature({ ...shot, startState: '新起点' }, s.assets, 'static', s.refs), '静态签名纳入 startState');
  ok(sigVideo !== sg.promptSourceSignature({ ...shot, endState: '新终点' }, s.assets, 'video', s.refs), '动态签名纳入 endState');
  ok(sigStatic !== sg.promptSourceSignature(shot, [{ ...s.assets[0], description: '新外观' }], 'static', s.refs), '签名纳入资产描述');
  ok(sigStatic !== sg.promptSourceSignature({ ...shot, assetIds: [] }, s.assets, 'static', s.refs), '签名纳入资产关联顺序/集合');
  ok(sigStatic !== sg.promptSourceSignature(shot, s.assets, 'static', ['/other-shared.png']), '签名纳入共享参考图顺序');
  ok(sigStatic !== sg.promptSourceSignature({ ...shot, refs: ['/shot-a.png', '/shot-b.png'] }, s.assets, 'static', s.refs), '签名纳入镜头参考顺序');
  ok(sg.promptSourceSignature({ ...shot, refs: ['/a.png', '/b.png'] }, s.assets, 'static', s.refs) !== sg.promptSourceSignature({ ...shot, refs: ['/b.png', '/a.png'] }, s.assets, 'static', s.refs), '镜头参考换序签名变化');
  const localized = sg.applyLocalPromptToShot(s, shot, 'both');
  const sLocal = { ...s, shots: [localized] };
  eq(sg.promptStatus(localized, 'static', sLocal.assets, sLocal.refs), 'done', '本地组合后带共享参考签名判定完成');
  eq(sg.promptStatus(localized, 'video', sLocal.assets, sLocal.refs), 'done', '动态词本地组合后完成');
  eq(sg.promptStatus({ ...localized, staticPurpose: 'final' }, 'static', sLocal.assets, sLocal.refs), 'stale', '改静态用途后静态词待复核');
  eq(sg.promptStatus({ ...localized, startState: '新起点' }, 'video', sLocal.assets, sLocal.refs), 'stale', '改起点状态后动态词待复核');
  eq(sg.promptStatus({ ...localized, endState: '新终点' }, 'video', sLocal.assets, sLocal.refs), 'stale', '改终点状态后动态词待复核');
  eq(sg.promptStatus(localized, 'static', [{ ...sLocal.assets[0], description: '改过的纸船外观' }], sLocal.refs), 'stale', '改关联资产外观后待复核');
  eq(sg.promptStatus(localized, 'static', sLocal.assets, ['/shared-new.png']), 'stale', '改共享参考顺序后待复核');
  ok(typeof sg.promptSourceSignature(localized, sLocal.assets, 'static') === 'string', '旧签名调用仍可用');
  ok(typeof sg.promptStatus(localized, 'static', sLocal.assets) === 'string', '旧状态调用仍可用');
}

console.log('[7] 手改保护 / 本地批量组合 / 逐条接受或放弃预览');
{
  let s = makeScript();
  const ids = [];
  for (let i = 0; i < 7; i += 1) {
    const r = sg.addShotAt(s, i, { duration: '5', description: '第' + (i + 1) + '镜画面描述', shotSize: '中景', lighting: '冷色路灯' });
    s = r.script; ids.push(r.shot.id);
  }
  s = sg.composeLocalPrompts(s, { which: 'both' }).script;
  const a = ids[0]; const b = ids[1]; const c = ids[2]; const d = ids[3]; const e = ids[4]; const f = ids[5]; const g = ids[6];
  s = sg.patchShot(s, a, (x) => { const n = { ...x, staticPrompt: '' }; delete n.staticMeta; return n; });
  s = sg.patchShot(s, c, (x) => ({ ...x, description: '第三镜改写后的画面' }));
  s = sg.patchShot(s, d, (x) => ({ ...x, staticPrompt: '我手写的静态词', staticMeta: { source: 'manual', base: 'old', updatedAt: 1 } }));
  s = sg.patchShot(s, e, (x) => ({ ...x, staticPrompt: 'AI 已接受静态词', staticMeta: { source: 'ai', base: sg.promptSourceSignature(x, s.assets, 'static', s.refs), updatedAt: 1 } }));
  s = sg.patchShot(s, f, (x) => { const n = { ...x, staticPrompt: '旧版手写无 meta' }; delete n.staticMeta; return n; });
  s = sg.patchShot(s, g, (x) => ({ ...x, staticPrompt: '失败前保留词', staticMeta: { source: 'local', base: 'old', error: '模型失败', updatedAt: 1 } }));
  const snap = clone(s);
  const preview = sg.previewLocalPromptCompose(s, { which: 'static', updateStale: true, fillMissing: true });
  eq(preview.items.length, 7, '每个镜头每条提示词一项预览');
  eq(preview.changed.map((i) => i.shotId).sort(), [a, c].sort(), '只计划更新缺失与未手改的本地待复核项');
  eq(preview.protected.map((i) => i.shotId).sort(), [d, e, f, g].sort(), '手写 / 已接受 AI / 无 meta 旧词 / 失败词都受保护');
  eq(preview.summary.filled, 1, '补齐缺失计数 1');
  eq(preview.summary.updated, 1, '更新待复核计数 1');
  eq(preview.summary.protected, 4, '保护计数 4');
  const itemA = preview.items.find((i) => i.shotId === a); const itemC = preview.items.find((i) => i.shotId === c); const itemD = preview.items.find((i) => i.shotId === d);
  ok(itemA.before === '' && itemA.after.includes('第1镜画面描述') && itemA.changed && !itemA.protected, '缺失项 before 空 / after 为组合结果');
  ok(itemC.before.includes('第3镜画面描述') && itemC.after.includes('第三镜改写后的画面') && itemC.changed && !itemC.protected && itemC.reason === 'stale-local', '本地待复核项给出改写前后对比');
  ok(itemD.before === '我手写的静态词' && itemD.after.includes('第4镜画面描述') && !itemD.changed && itemD.protected && itemD.reason === 'protected-manual', '手写项标 protected，不进入 changed');
  eq(s, snap, '预览不修改原脚本、不发请求');
  const fillOnly = sg.previewLocalPromptCompose(s, { which: 'static' });
  eq(fillOnly.changed.map((i) => i.shotId), [a], '默认批量只补齐缺失，不自动更新待复核项');
  ok(fillOnly.items.find((i) => i.shotId === c).action === 'keep', '未开启 updateStale 时本地待复核项保持不动');
  eq(sg.previewLocalPromptCompose(s, { which: 'static', fillMissing: false }).changed.length, 0, 'fillMissing=false 时不补齐');
  const accepted = sg.applyLocalPromptPreview(s, preview, (item) => item.shotId === c);
  eq(accepted.accepted.map((i) => i.shotId), [c], '可按逐条 accept 只接受指定镜头');
  eq(accepted.script.shots.find((x) => x.id === c).staticPrompt, itemC.after, '接受后写入该镜新提示词');
  eq(accepted.script.shots.find((x) => x.id === a).staticPrompt, '', '放弃的缺失项不被写入');
  eq(accepted.script.shots.find((x) => x.id === d).staticPrompt, '我手写的静态词', '手写保护项不被覆盖');
  eq(accepted.script.shots.find((x) => x.id === e).staticPrompt, 'AI 已接受静态词', '已接受 AI 词不被覆盖');
  eq(s, snap, '逐条应用不修改原脚本');
  const applied = sg.composeLocalPrompts(s, { which: 'static', updateStale: true });
  eq(applied.accepted.map((i) => i.shotId).sort(), [a, c].sort(), '批量本地组合只更新应更新的两条');
  const afterA = applied.script.shots.find((x) => x.id === a);
  const afterC = applied.script.shots.find((x) => x.id === c);
  eq(afterA.staticMeta.source, 'local', '补齐项 meta 记为 local');
  eq(afterC.staticMeta.source, 'local', '更新项 meta 记为 local');
  eq(sg.promptStatus(afterA, 'static', applied.script.assets, applied.script.refs), 'done', '补齐后状态完成');
  eq(sg.promptStatus(afterC, 'static', applied.script.assets, applied.script.refs), 'done', '更新后状态完成');
  ok(afterC.staticPrompt.includes('第三镜改写后的画面'), '更新后的词使用新画面描述');
  eq(applied.script.shots.find((x) => x.id === d).staticPrompt, '我手写的静态词', '批量不覆盖手写');
  eq(applied.script.shots.find((x) => x.id === e).staticPrompt, 'AI 已接受静态词', '批量不覆盖已确认 AI 词');
  eq(applied.script.shots.find((x) => x.id === f).staticPrompt, '旧版手写无 meta', '批量不覆盖无 meta 旧词');
  eq(applied.script.shots.find((x) => x.id === g).staticPrompt, '失败前保留词', '批量不覆盖失败保留词');
  eq(applied.script.shots.find((x) => x.id === c).videoPrompt, s.shots.find((x) => x.id === c).videoPrompt, 'which=static 不动动态栏');
  eq(sg.previewLocalPromptCompose(applied.script, { which: 'static', updateStale: true }).changed.length, 0, '批量后再次预览无待更新项');
  const single = sg.applyLocalPromptToShot(applied.script, applied.script.shots[0], 'both', 123);
  ok(single.staticMeta.source === 'local' && single.staticPrompt.includes('第1镜画面描述') && single.videoPrompt === applied.script.shots[0].videoPrompt, '单镜本地组合只重写所选镜头');
  ok(b.length > 0, '测试数据镜头 ID 有效');
}

console.log('[8] AI 优化提示词：用途 / 起止状态 / 跨镜一致性 / 不覆盖手写与所选首尾帧');
{
  let s = makeScript();
  s = { ...s, refs: ['/shared.png'] };
  const asset = sg.addAsset(s, 'character', { id: 'asset-ai', name: '阿青', description: '短发深色风衣', image: '/char.png' }); s = asset.script;
  const added = sg.addShotAt(s, 0, {
    description: '阿青在雨夜街口抬头', shotSize: '中景', lighting: '冷色路灯', camera: '缓慢推近', duration: '5',
    staticPurpose: 'first', startState: '阿青站在路灯下', endState: '阿青抬头看向远方', assetIds: ['asset-ai'], refs: ['/shot.png'],
    firstFrame: '/chosen-first.png', lastFrame: '',
  });
  s = added.script; const shot = s.shots[0];
  const prompt = sg.optimizePrompt(s, [shot], false);
  ok(prompt.includes('待优化镜头') && prompt.includes('（id=' + shot.id + '）'), 'AI 优化保留待优化镜头 id 契约');
  ok(prompt.includes('静态用途：视频首帧'), 'AI 优化包含静态用途标签');
  ok(prompt.includes('起点状态（视频首帧）：阿青站在路灯下') && prompt.includes('终点状态（最终画面）：阿青抬头看向远方'), 'AI 优化包含起止状态');
  ok(prompt.includes('动作开始前') && prompt.includes('动作完成后'), 'AI 优化包含首帧/最终画面语义约束');
  ok(prompt.includes('起点状态 → 运动描述') && prompt.includes('相反的动作') && prompt.includes('重复同一动作'), 'AI 优化要求起点→运动→终点且不反向不重复');
  ok(prompt.includes('跨镜一致') && prompt.includes('同一名称与关键外观'), 'AI 优化包含跨镜资产一致性约束');
  ok(prompt.includes('用户已选定首帧：是') && prompt.includes('不要建议替换或改动') && prompt.includes('首帧或尾帧'), 'AI 优化包含不覆盖所选首尾帧约束');
  ok(prompt.includes('不要覆盖用户手写的现有提示词'), 'AI 优化包含不覆盖手写约束');
  ok(prompt.includes('阿青（短发深色风衣）') && prompt.includes('参考图有效顺序：参考图 1 → 阿青 → 镜头参考 1'), 'AI 优化带入关联资产与有效引用顺序');
  ok(!prompt.includes('已附相关参考图'), '未附图片时提示不声称已附参考图');
  ok(sg.optimizePrompt(s, [shot], true).includes('已附相关参考图'), '附图片时提示说明参考图');
  const reply = JSON.stringify({ shots: [{ id: shot.id, staticPrompt: 'AI 静态首帧', videoPrompt: 'AI 动态', staticPurpose: 'final', startState: '额外字段应容忍' }] });
  const parsed = sg.parsePromptOptimizeReply(reply, [shot]);
  eq(Object.keys(parsed), [shot.id], '新字段出现在回复中不破坏解析');
  const suggested = sg.suggestPrompts(s, parsed, 'mock::text');
  ok(suggested.suggestions[shot.id] && suggested.suggestions[shot.id].beforeStatic === '', 'AI 建议按镜头记录前后对比');
  const accepted = sg.acceptSuggestion(suggested, shot.id, 'static');
  eq(accepted.shots[0].staticPrompt, 'AI 静态首帧', '接受 AI 静态建议');
  eq(accepted.shots[0].staticMeta.source, 'ai', 'AI 已接受词标记来源 ai');
  eq(sg.promptStatus(accepted.shots[0], 'static', accepted.assets, accepted.refs), 'done', 'AI 已接受词按新签名判定完成');
  const acceptedVideo = sg.acceptSuggestion(suggested, shot.id, 'video');
  eq(sg.promptStatus(acceptedVideo.shots[0], 'video', acceptedVideo.assets, acceptedVideo.refs), 'done', 'AI 已接受动态词按新签名判定完成');
}

console.log('[9] 旧数据兼容 / newShot 默认值 / 导出常量与标签完整');
{
  eq(sg.SCRIPT_STATIC_PURPOSE_OPTIONS.length, 3, '静态用途导出三种选项');
  eq(sg.SCRIPT_STATIC_PURPOSE_OPTIONS.map((x) => x[0]), ['representative', 'first', 'final'], '静态用途常量键完整');
  eq(sg.SCRIPT_STATIC_PURPOSE_OPTIONS.map((x) => x[1]), ['代表画面', '视频首帧', '最终画面'], '静态用途标签完整');
  eq(sg.STATIC_PURPOSE_LABEL, { representative: '代表画面', first: '视频首帧', final: '最终画面' }, 'STATIC_PURPOSE_LABEL 完整');
  ok(sg.STATIC_PURPOSE_HINT.representative.includes('代表画面') && sg.STATIC_PURPOSE_HINT.first.includes('动作开始前') && sg.STATIC_PURPOSE_HINT.final.includes('动作完成后'), '静态用途提示语义完整');
  eq(sg.SCRIPT_STATIC_PURPOSES, sg.SCRIPT_STATIC_PURPOSE_OPTIONS, '兼容别名指向同一常量');
  eq(sg.SCRIPT_PROMPT_COLUMNS, ['静态绘图提示词', '动态视频提示词'], '静态与动态两栏保留');
  eq(sg.staticPurposeOf(undefined), 'representative', '缺省用途为代表画面');
  eq(sg.staticPurposeOf('garbage'), 'representative', '非法用途归一化为代表画面');
  eq(sg.staticPurposeOf('final'), 'final', '合法用途保留');
  const fresh = sg.newShot({});
  eq(fresh.staticPurpose, 'representative', 'newShot 默认代表画面');
  eq(fresh.startState, '', 'newShot 起点状态默认空字符串');
  eq(fresh.endState, '', 'newShot 终点状态默认空字符串');
  eq(sg.newShot({ staticPurpose: 'first', startState: '起点', endState: '终点' }).staticPurpose, 'first', 'newShot 保留显式用途');
  let s = makeScript();
  const added = sg.addShotAt(s, 0, { description: '旧版本镜头', duration: '5' });
  s = added.script;
  const raw = clone(s);
  delete raw.shots[0].staticPurpose; delete raw.shots[0].startState; delete raw.shots[0].endState;
  const norm = sg.normalizeScriptGenerator(raw);
  ok(norm && norm.shots.length === 1, '旧数据归一化成功');
  eq(norm.shots[0].staticPurpose, 'representative', '旧数据缺省补代表画面');
  eq(norm.shots[0].startState, '', '旧数据缺省补空起点');
  eq(norm.shots[0].endState, '', '旧数据缺省补空终点');
  eq(norm.shots[0].description, '旧版本镜头', '旧数据原有字段保留');
  const garbage = clone(s); garbage.shots[0].staticPurpose = 'weird'; garbage.shots[0].startState = '自定义起点'; garbage.shots[0].endState = 123;
  const norm2 = sg.normalizeScriptGenerator(garbage);
  eq(norm2.shots[0].staticPurpose, 'representative', '旧数据非法用途回退默认');
  eq(norm2.shots[0].startState, '自定义起点', '起止状态归一化保留字符串');
  eq(norm2.shots[0].endState, '', '非字符串起止状态归一化为空');
  const round = sg.normalizeScriptGenerator(JSON.parse(JSON.stringify(norm2)));
  eq(round.shots[0], norm2.shots[0], '新字段保存 / 重载往返不丢');
  const dup = sg.duplicateShot(sg.patchShot(s, s.shots[0].id, (x) => ({ ...x, staticPurpose: 'final', startState: '起点', endState: '终点' })), s.shots[0].id);
  eq(dup.shot.staticPurpose, 'final', '复制镜头保留静态用途');
  eq(dup.shot.startState, '起点', '复制镜头保留起点状态');
  eq(dup.shot.endState, '终点', '复制镜头保留终点状态');
  const table = sg.scriptTableOf(s);
  eq(table.columns.includes('提示词状态'), true, '旧数据脚本仍可投影表格');
  const parsed = sg.parseScriptReply(JSON.stringify({ shots: [{ description: '模型返回起点终点', startState: '模型起点', endState: '模型终点', staticPurpose: 'final' }] }));
  eq(parsed[0].startState, '模型起点', '分镜解析容忍并保留起点状态');
  eq(parsed[0].endState, '模型终点', '分镜解析容忍并保留终点状态');
  eq(parsed[0].staticPurpose, 'final', '分镜解析容忍并保留静态用途');
}

console.log('\n[PASS] 脚本提示词组合与镜头连续性回归：全部通过（断言 ' + asserts + ' 条）');
