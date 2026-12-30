#!/usr/bin/env node
'use strict';
/**
 * 准备资产（scriptAssets + ScriptAssetManager 数据层）回归：
 * 本地提取 / 误报控制 / 去重与幂等 / 候选→资产与镜头关联 / 改名与合并 / 隔离 /
 * 空与无资产 / JSON 归一化 / AI 提取（mock fetch/LLM）/ 会话态。
 */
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
const sa = load('novai-canvas-ui/src/canvas/canvas-next/scriptAssets.ts');
let checks = 0;
const eq = (a, b, msg) => { checks += 1; assert.deepStrictEqual(a, b, msg); };
const ok = (v, msg) => { checks += 1; assert.ok(v, msg); };
const is = (a, b, msg) => { checks += 1; assert.strictEqual(a, b, msg); };
const byName = (list, name) => list.find((c) => c.name === name);

function makeScript({ shots = [], sourceText = '', model = 'mock::text' } = {}) {
  let s = sg.emptyScriptGenerator('资产测试');
  s = { ...s, entry: 'script', model };
  if (sourceText) s = { ...s, origin: { entry: 'script', sourceText, characterName: '', characterDescription: '', modelName: 'mock', imageCount: 0 } };
  s = { ...s, shots: shots.map((shot, i) => sg.newShot({ id: 's' + (i + 1), ...shot })) };
  s = { ...s, activeShotId: s.shots[0]?.id || '' };
  return s;
}

const standardShots = [
  { description: '小雨撑着红伞走进咖啡馆', shotSize: '中景', lighting: '暖色灯光', dialogue: '别走', sound: '雨声', camera: '推' },
  { description: '小雨坐在咖啡馆窗边，红伞靠在桌边', shotSize: '特写', lighting: '冷色灯光', dialogue: '等等', sound: '钟声', camera: '跟拍' },
  { description: '咖啡馆门口，阿强收起红伞', shotSize: '全景', lighting: '清晨阳光', dialogue: '', sound: '', camera: '摇' },
];
const standardSource = [
  '角色：小雨，穿着红色雨衣。',
  '道具：红伞。',
  '场景：咖啡馆。',
  '小雨撑着红伞走进咖啡馆，收起红伞。',
  '角色：阿明（只在原始剧本出现）。',
  '【道具：铜钥匙｜黄铜色，齿痕明显】',
  '「怀表」在桌上。',
  '“老式相机”挂在墙上。',
  '【阿强】在门口。',
  '他说“别走”，然后转身。',
].join('\n');

function standardScript() {
  let s = makeScript({ shots: standardShots, sourceText: standardSource });
  const added = sg.addAsset(s, 'prop', { name: '黑伞', description: '已有黑伞', image: '/assets/black.png' });
  return added.script;
}

console.log('[1] 本地提取：结构化字段证据 / 显式【】引号标签 / 已有资产 / 误报控制');
{
  const s = standardScript();
  const list = sa.extractAssetCandidates(s);
  const names = list.map((c) => c.kind + ':' + c.name).sort();
  eq(names, [
    'character:小雨', 'character:阿明', 'character:阿强',
    'prop:怀表', 'prop:老式相机', 'prop:红伞', 'prop:铜钥匙', 'prop:黑伞',
    'scene:咖啡馆',
  ].sort(), '只提取有意义的实体：动作、景别、运镜、对白、音效、颜色词不进候选');
  const yu = byName(list, '小雨');
  eq(yu.kind, 'character', '角色分类');
  eq(yu.evidenceShots, ['s1', 's2'], '角色证据镜头按提及镜头给出');
  const cafe = byName(list, '咖啡馆');
  eq(cafe.kind, 'scene', '场景分类');
  eq(cafe.evidenceShots, ['s1', 's2', 's3'], '场景证据镜头覆盖三镜');
  const umbrella = byName(list, '红伞');
  eq(umbrella.kind, 'prop', '道具分类');
  eq(umbrella.evidenceShots, ['s1', 's2', 's3'], '道具证据镜头');
  eq(umbrella.source, 'local', '新提取候选来源');
  const aming = byName(list, '阿明');
  eq(aming.evidenceShots, [], '仅原剧本出现时证据镜头为空，可手动勾选镜头');
  const aqiang = byName(list, '阿强');
  eq(aqiang.evidenceShots, ['s3'], '显式名称按镜头字段匹配证据');
  const key = byName(list, '铜钥匙');
  eq(key.description, '黄铜色，齿痕明显', '显式名称的竖线后描述带入候选');
  const watch = byName(list, '怀表');
  eq(watch.kind, 'prop', '「」显式名称按后缀推断分类');
  const camera = byName(list, '老式相机');
  eq(camera.kind, 'prop', '引号名称按实体线索推断分类');
  const black = byName(list, '黑伞');
  eq(black.source, 'existing', '已有资产作为候选并标 existing');
  eq(black.description, '已有黑伞', '已有资产描述保留');
  eq(black.evidenceShots, [], '已有资产未被镜头提及则无证据镜头');
  const allNames = list.map((c) => c.name);
  for (const bad of ['别走', '走进', '收起', '中景', '特写', '全景', '跟拍', '雨声', '钟声', '暖色灯光', '冷色灯光', '红色雨衣', '门口', '等等', '画面', '镜头']) {
    ok(!allNames.includes(bad), '不把动作 / 技术字段 / 一次性修饰当资产：' + bad);
  }
  const explicitIds = list.map((c) => c.id);
  eq(new Set(explicitIds).size, explicitIds.length, '候选 ID 不重复');
}

console.log('[2] 空数据 / 无资产 / 无原文：本地提取不报错');
{
  const empty = sa.extractAssetCandidates(sg.emptyScriptGenerator());
  eq(empty, [], '空脚本提取为空');
  const onlyShots = makeScript({ shots: [{ description: '一个镜头里的红伞' }, { description: '另一个镜头里的红伞' }] });
  const cands = sa.extractAssetCandidates(onlyShots);
  eq(cands.map((c) => c.name), ['红伞'], '没有 origin 时仍能从结构化镜头字段提取重复实体');
  const noCandidate = makeScript({ shots: [{ description: '只有一个动作' }, { description: '画面缓缓推进' }] });
  eq(sa.extractAssetCandidates(noCandidate), [], '没有实体线索的镜头不臆造候选');
  const existingOnly = makeScript({});
  const withAsset = sg.addAsset(existingOnly, 'character', { name: '旁白角色', description: '只存在资产表' }).script;
  const list = sa.extractAssetCandidates(withAsset);
  eq(list.map((c) => c.kind + ':' + c.name), ['character:旁白角色'], '已有资产即使未出现在文本中也作为已有候选列出');
  eq(list[0].source, 'existing', '已有候选来源标记');
}

console.log('[3] 候选草稿默认值 / 确认写回 / 幂等 / 镜头关联隔离');
{
  let s = makeScript({ shots: standardShots, sourceText: standardSource });
  const keepAdded = sg.addAsset(s, 'prop', { name: '保留道具', description: '不动', image: '/assets/keep.png', sourceNodeId: 'img-keep' });
  s = keepAdded.script;
  const keepId = keepAdded.asset.id;
  s = sg.patchShot(s, 's2', (shot) => ({ ...shot, refs: ['/assets/shot-ref.png'], assetIds: [...shot.assetIds, keepId] }));
  s = sg.patchShot(s, 's3', (shot) => ({ ...shot, assetIds: [...shot.assetIds, keepId] }));

  const candidates = sa.extractAssetCandidates(s).filter((c) => c.source !== 'existing');
  eq(candidates.length, 8, '本地候选 8 个（另有已有资产候选）');
  const drafts = sa.createAssetDrafts(s, candidates);
  const umbrellaDraft = drafts.find((d) => d.name === '红伞');
  eq(umbrellaDraft.checked, true, '新候选默认勾选');
  eq(umbrellaDraft.shotIds, ['s1', 's2', 's3'], '候选关联镜头默认是证据镜头');
  eq(umbrellaDraft.mergeAssetId, '', '没有同名已有资产时不预设合并');

  const before = JSON.parse(JSON.stringify(s));
  // 只确认红伞，且只勾选镜头 1；其它镜头与其它资产关联不能被动到
  const one = drafts.map((d) => d.id === umbrellaDraft.id ? { ...d, shotIds: ['s1'] } : { ...d, checked: false });
  const res = sa.confirmAssetDrafts(s, one);
  is(res.created.length, 1, '只创建一个资产');
  is(res.updated.length, 0, '未合并已有资产');
  is(res.linked, 1, '只新增一条镜头关联');
  const createdId = res.created[0];
  const created = res.script.assets.find((a) => a.id === createdId);
  eq(created.kind, 'prop', '新资产分类');
  eq(created.name, '红伞', '新资产名称');
  eq(created.description, '', '新资产描述');
  eq(res.script.shots[0].assetIds.includes(createdId), true, '镜头 1 已关联');
  eq(res.script.shots[1].assetIds.includes(createdId), false, '未选择的镜头 2 不关联');
  eq(res.script.shots[2].assetIds.includes(createdId), false, '未选择的镜头 3 不关联');
  eq(res.script.shots[1].assetIds, before.shots[1].assetIds, '镜头 2 原有关联不变');
  eq(res.script.shots[1].refs, before.shots[1].refs, '镜头 2 单镜参考不变');
  eq(res.script.shots[2].assetIds, before.shots[2].assetIds, '镜头 3 原有关联不变（隔离）');
  eq(res.script.assets.find((a) => a.id === keepId), before.assets.find((a) => a.id === keepId), '其它资产（含图片 / sourceNodeId）不变');
  eq(res.script.assets.length, before.assets.length + 1, '只新增一个资产');
  eq(sa.confirmAssetDrafts(res.script, one).created.length, 0, '同一批草稿重复确认不重复创建');
  const again = sa.confirmAssetDrafts(res.script, one);
  is(again.script, res.script, '重复确认无改动时返回同一脚本引用（幂等）');
  eq(again.resolved[umbrellaDraft.id], createdId, '重复确认仍解析到同一个资产 ID');

  // 再勾选镜头 2 确认：只补一条关联，不重复建资产
  const two = drafts.map((d) => d.id === umbrellaDraft.id ? { ...d, shotIds: ['s1', 's2'] } : { ...d, checked: false });
  const res2 = sa.confirmAssetDrafts(res.script, two);
  is(res2.created.length, 0, '补关联不新建资产');
  is(res2.linked, 1, '只补镜头 2 一条关联');
  eq(res2.script.shots[1].assetIds.includes(createdId), true, '镜头 2 新关联');
  eq(res2.script.shots[2].assetIds.includes(createdId), false, '镜头 3 仍不关联');
  eq(res2.script.assets.length, res.script.assets.length, '资产数量不变');

  // 重复提取：同名候选被标为已存在，草稿默认不勾选并复用已有 ID
  const reCandidates = sa.extractAssetCandidates(res2.script);
  const reUmbrella = reCandidates.find((c) => c.kind === 'prop' && c.name === '红伞');
  eq(reUmbrella.source, 'existing', '重复提取把已创建的资产标为 existing');
  const reDraft = sa.createAssetDrafts(res2.script, [reUmbrella])[0];
  eq(reDraft.checked, false, '已存在候选默认不勾选');
  eq(reDraft.mergeAssetId, createdId, '已存在候选默认合并目标指向已有资产');
  is(sa.confirmAssetDrafts(res2.script, [reDraft]).script, res2.script, '已存在候选未勾选时零改动');
  const forcedDraft = { ...reDraft, checked: true };
  const forced = sa.confirmAssetDrafts(res2.script, [forcedDraft]);
  eq(forced.created.length, 0, '已存在候选勾选确认不重复创建');
  eq(forced.updated.length, 0, '已存在候选无改名改描述时不更新');
  eq(forced.resolved[reDraft.id], createdId, '解析到既有资产');
  eq(forced.script.assets.length, res2.script.assets.length, '资产数量不变');
  eq(forced.script.shots.map((x) => x.assetIds.includes(createdId)), [true, true, true], '按勾选的证据镜头补齐关联（镜头 3）');
  const forcedAgain = sa.confirmAssetDrafts(forced.script, [forcedDraft]);
  is(forcedAgain.script, forced.script, '重复确认已存在候选幂等（无再次改动）');
  eq(forcedAgain.created.length, 0, '重复确认不创建');
  eq(forcedAgain.linked, 0, '重复确认不新增关联');

  // 空选择 / 未勾选 / 空名称：零改动
  is(sa.confirmAssetDrafts(s, []).script, s, '空草稿零改动');
  const allUnchecked = drafts.map((d) => ({ ...d, checked: false }));
  is(sa.confirmAssetDrafts(s, allUnchecked).script, s, '全部未勾选零改动');
  const emptyName = sa.confirmAssetDrafts(s, [{ ...umbrellaDraft, name: '   ' }]);
  is(emptyName.script, s, '空名称候选跳过，零改动');
  eq(emptyName.skipped.length, 1, '跳过数量可回显');
}

console.log('[4] 合并已有资产 / 改名 / 切换分类 / 保留 id 与图片');
{
  let s = makeScript({ shots: standardShots, sourceText: standardSource });
  const added = sg.addAsset(s, 'prop', { name: '红伞', description: '旧描述', image: '/assets/umbrella.png', sourceNodeId: 'img-umbrella' });
  s = added.script;
  const assetId = added.asset.id;
  s = sg.setAssetShots(s, assetId, ['s1']);

  // 显式合并：改描述并追加镜头 2，保留 id / image / sourceNodeId / 镜头 1 关联
  const mergeDraft = {
    id: 'cand:prop:红伞', kind: 'prop', name: '红伞', description: '红色长柄雨伞，木质伞柄',
    evidenceShots: ['s1', 's2'], shotIds: ['s2'], checked: true, mergeAssetId: assetId, source: 'local',
  };
  const merged = sa.confirmAssetDrafts(s, [mergeDraft]);
  eq(merged.created, [], '合并已有资产不新建');
  eq(merged.updated, [assetId], '记录合并更新');
  const asset = merged.script.assets.find((a) => a.id === assetId);
  eq(asset.name, '红伞', '合并保留已有名称（未改名）');
  eq(asset.description, '红色长柄雨伞，木质伞柄', '候选描述补全到已有资产');
  eq(asset.image, '/assets/umbrella.png', '保留已有资产图片');
  eq(asset.sourceNodeId, 'img-umbrella', '保留已有资产画布来源');
  eq(merged.script.shots[0].assetIds.includes(assetId), true, '候选未选镜头 1 也不解除已有镜头 1 关联（不改其它镜头关联）');
  eq(merged.script.shots[1].assetIds.includes(assetId), true, '候选所选镜头 2 新关联');
  eq(merged.script.assets.length, 1, '资产数量不变');
  is(merged.script.updatedAt >= s.updatedAt, true, '更新时间刷新');

  // 改名：显式合并 + 新名称，保留 id/image
  const renameDraft = { ...mergeDraft, name: '红雨伞', description: '', shotIds: [] };
  const renamed = sa.confirmAssetDrafts(s, [renameDraft]);
  const renamedAsset = renamed.script.assets.find((a) => a.id === assetId);
  eq(renamedAsset.name, '红雨伞', '显式合并可改名');
  eq(renamedAsset.id, assetId, '改名保留已有资产 id');
  eq(renamedAsset.image, '/assets/umbrella.png', '改名保留已有图片');
  eq(renamedAsset.description, '旧描述', '候选描述为空时保留已有描述');
  eq(renamed.script.assets.length, 1, '改名不新建资产');
  eq(renamed.script.shots[0].assetIds.includes(assetId), true, '改名不影响已有关联');

  // 同名自动匹配：非显式合并只补空描述，不覆盖已有描述
  const autoDraft = {
    id: 'cand:prop:红雨伞', kind: 'prop', name: '红雨伞', description: '不应覆盖已有描述',
    evidenceShots: [], shotIds: ['s3'], checked: true, mergeAssetId: '', source: 'local',
  };
  const auto = sa.confirmAssetDrafts(renamed.script, [autoDraft]);
  eq(auto.created, [], '同名同 kind 自动合并，不重复创建');
  const autoAsset = auto.script.assets.find((a) => a.id === assetId);
  eq(autoAsset.description, '旧描述', '自动匹配不覆盖已有描述');
  eq(auto.script.shots[2].assetIds.includes(assetId), true, '自动匹配仍建立所选镜头关联');

  // 分类不同：不能合并到不同 kind 的已有资产
  const charAdded = sg.addAsset(s, 'character', { name: '小雨', description: '角色', image: '/assets/girl.png' });
  const s2 = charAdded.script;
  const charId = charAdded.asset.id;
  const wrongMerge = {
    id: 'cand:prop:小雨', kind: 'prop', name: '小雨', description: '同名不同类别',
    evidenceShots: [], shotIds: [], checked: true, mergeAssetId: charId, source: 'local',
  };
  const wrong = sa.confirmAssetDrafts(s2, [wrongMerge]);
  eq(wrong.created.length, 1, 'kind 不同不合并到角色资产，按道具新建');
  eq(wrong.script.assets.find((a) => a.id === charId).kind, 'character', '角色资产不被改成道具');
  eq(wrong.script.assets.find((a) => a.id === charId).name, '小雨', '角色资产名称不被改动');
  eq(wrong.script.assets.find((a) => a.id === wrong.created[0]).kind, 'prop', '新资产按草稿分类创建');

  // 候选改名后创建：创建使用改名后的名称
  const renamedCreate = sa.confirmAssetDrafts(s, [{
    id: 'cand:scene:咖啡馆', kind: 'scene', name: '街角咖啡馆', description: '暖色灯光',
    evidenceShots: ['s1'], shotIds: ['s1'], checked: true, mergeAssetId: '', source: 'local',
  }]);
  eq(renamedCreate.created.length, 1, '改名候选正常创建');
  eq(renamedCreate.script.assets.find((a) => a.id === renamedCreate.created[0]).name, '街角咖啡馆', '创建使用改名后的名称');
}

console.log('[5] 规范化匹配 / 合并候选列表 / 镜头关联工具 / 解除关联');
{
  eq(sa.normalizeAssetName(' 「红 伞」 '), '红伞', '规范化去除空格、引号与括号');
  eq(sa.normalizeAssetName('ＲＥＤ'), 'red', 'NFKC 全角转半角并小写');
  eq(sa.normalizeAssetName('红伞'), sa.normalizeAssetName(' 红 伞 '), '同 kind 同规范化名称视为同一资产');
  let s = makeScript({ shots: [{ description: 'A' }, { description: 'B' }, { description: 'C' }] });
  const a1 = sg.addAsset(s, 'prop', { name: '红 伞', description: '' });
  s = a1.script;
  eq(sa.candidateExistingId(s, 'prop', '红伞'), a1.asset.id, '已有资产按规范化名称匹配');
  eq(sa.candidateExistingId(s, 'character', '红伞'), '', '不同 kind 不算已存在');

  const local = [{ id: 'c1', kind: 'prop', name: '红伞', description: '', evidenceShots: ['s1'], source: 'local' }];
  const ai = [{ id: 'c2', kind: 'prop', name: '红伞', description: '红色长柄', evidenceShots: ['s2'], source: 'ai' }];
  const merged = sa.mergeAssetCandidates(local, ai);
  is(merged.length, 1, '同 kind 同名的本地与 AI 候选合并');
  eq(merged[0].evidenceShots.sort(), ['s1', 's2'], '证据镜头合并去重');
  eq(merged[0].description, '红色长柄', '空描述由 AI 补全');
  eq(merged[0].source, 'local', '保留先来来源');
  const withExisting = sa.mergeAssetCandidates(merged, [{ id: 'c3', kind: 'prop', name: '红伞', description: '', evidenceShots: [], source: 'existing' }]);
  eq(withExisting.length, 1, 'existing 合并不新增');
  eq(withExisting[0].source, 'existing', '已有来源优先级最高');

  // 镜头摘要 / 当前镜头应用 / 解除关联
  s = makeScript({ shots: [{ description: 'A' }, { description: 'B' }, { description: 'C' }] });
  const add1 = sg.addAsset(s, 'prop', { name: '红伞', description: '伞', image: '/assets/u.png', sourceNodeId: 'img1' });
  const add2 = sg.addAsset(add1.script, 'scene', { name: '咖啡馆', description: '场景', image: '/assets/c.png' });
  s = add2.script;
  s = { ...s, imageLinks: [{ id: 'link1', mode: 'script', kind: 'manual', url: '/assets/u.png' }] };
  s = sg.setAssetShots(s, add1.asset.id, ['s1', 's2']);
  s = sg.setAssetShots(s, add2.asset.id, ['s2']);
  eq(sa.assetShotSummary(s, add1.asset.id), '镜头 1、2', '卡片关联镜号摘要');
  eq(sa.assetShotSummary(s, add2.asset.id), '镜头 2', '单镜摘要');
  eq(sa.assetShotSummary(s, 'missing'), '未关联镜头', '未关联摘要');

  const applied = sa.applyAssetToCurrentShot(s, add1.asset.id, 's3');
  eq(applied.shots[2].assetIds, [add1.asset.id], '应用到当前镜头只新增该资产');
  eq(applied.shots[1].assetIds, [add1.asset.id, add2.asset.id], '其它镜头的其它资产关联保持不变');
  is(sa.applyAssetToCurrentShot(applied, add1.asset.id, 's3'), applied, '当前镜头已关联时无改动');
  is(sa.applyAssetToCurrentShot(s, add1.asset.id, 'missing'), s, '无效镜头无改动');
  is(sa.applyAssetToCurrentShot(s, 'missing', 's1'), s, '无效资产无改动');
  const viaActive = sa.applyAssetToCurrentShot({ ...s, activeShotId: 's3' }, add1.asset.id);
  eq(viaActive.shots[2].assetIds, [add1.asset.id], '未显式传镜头时用 script.activeShotId');

  const unlinked = sa.unlinkAssetImage(s, add1.asset.id);
  const ua = unlinked.assets.find((a) => a.id === add1.asset.id);
  eq(ua.image, '', '解除关联清空图片');
  eq(ua.sourceNodeId, undefined, '解除关联移除 sourceNodeId');
  eq(ua.name, '红伞', '解除关联保留名称');
  eq(ua.description, '伞', '解除关联保留描述');
  eq(unlinked.assets.find((a) => a.id === add2.asset.id).image, '/assets/c.png', '其它资产图片保持不变');
  eq(unlinked.shots[0].assetIds, [add1.asset.id], '解除图片关联不解除镜头关联');
  eq(unlinked.imageLinks, s.imageLinks, 'imageLinks 归属保持现状不动');
  is(sa.unlinkAssetImage(s, 'missing'), s, '无效资产解除关联无改动');
  const noImage = makeScript({});
  const plain = sg.addAsset(noImage, 'prop', { name: '无图' }).script;
  is(sa.unlinkAssetImage(plain, plain.assets[0].id), plain, '无图无来源资产解除关联无改动');
}

console.log('[6] AI JSON 归一化与解析（中文键 / 代码块 / 镜头序号与 ID / 去重 / 错误）');
{
  const s = makeScript({ shots: [{ description: '小雨走进咖啡馆' }, { description: '小雨坐下' }, { description: '阿明在咖啡馆' }], sourceText: '小雨与阿明' });
  const reply = '```json\n' + JSON.stringify({
    assets: [
      { kind: '角色', name: ' 小雨 ', description: '红色雨衣', shots: [1, 2] },
      { kind: 'prop', name: '红伞', description: '红色长柄', shots: [2, 99, 'bad'] },
      { kind: '道具', name: '红伞', description: '重复项', shots: ['s3', '3'] },
      { kind: 'scene', name: '咖啡馆', shots: ['s1'] },
      { name: '阿明', description: '', shots: [] },
      { kind: 'character', name: '' },
      'not-an-object',
    ],
  }) + '\n```';
  const parsed = sa.parseAssetExtractionReply(reply, s);
  eq(parsed.length, 4, '有效候选去重后 4 个（空名称与非对象忽略）');
  const yu = parsed.find((c) => c.name === '小雨');
  eq(yu.kind, 'character', '中文类型「角色」归一化');
  eq(yu.evidenceShots, ['s1', 's2'], '数字镜头序号转镜头 ID');
  const umbrella = parsed.find((c) => c.name === '红伞');
  eq(umbrella.evidenceShots, ['s2', 's3'], '重复项证据合并，越界序号丢弃');
  eq(umbrella.description, '红色长柄', '重复项保留首个描述');
  eq(umbrella.kind, 'prop', '中文类型「道具」归一化');
  const cafe = parsed.find((c) => c.name === '咖啡馆');
  eq(cafe.kind, 'scene', '场景类型');
  const aming = parsed.find((c) => c.name === '阿明');
  eq(aming.kind, 'character', '缺省分类按名称线索推断');
  eq(aming.evidenceShots, ['s3'], '未给镜头时从文本计算证据镜头');

  assert.throws(() => sa.parseAssetExtractionReply('', s), /空回复/, '空回复报错');
  assert.throws(() => sa.parseAssetExtractionReply('not json', s), /合法 JSON/, '非法 JSON 报错');
  assert.throws(() => sa.parseAssetExtractionReply('{"assets":[]}', s), /可用的资产候选/, '空候选报错');
  assert.throws(() => sa.parseAssetExtractionReply('{"foo":1}', s), /结构不完整/, '缺少数组报错');

  // 持久化往返：归一化后候选与已有资产匹配保持
  const withAsset = sg.addAsset(s, 'prop', { name: '红伞', description: '旧' }).script;
  const round = sg.normalizeScriptGenerator(JSON.parse(JSON.stringify(withAsset)));
  ok(!!round, '脚本数据可 JSON 往返归一化');
  const again = sa.extractAssetCandidates(round);
  eq(again.find((c) => c.name === '红伞').source, 'existing', 'JSON 往返后已有资产仍识别为 existing');
}

console.log('[7] AI 提取：模型解析 / 提示词范围 / 可注入 callLlm / mock fetch / 失败保留本地候选');
(async () => {
  const s = makeScript({ shots: standardShots, sourceText: standardSource, model: 'mock::text' });
  const models = [
    { id: 'mock::text', name: 'Mock 文本', vendor: 'mock', tags: [], kind: 'text', secs: 10 },
    { id: 'modelscope::qwen-max', name: 'Qwen Max', vendor: 'modelscope', tags: [], kind: 'text', secs: 10 },
  ];
  const ready = sa.resolveAssetExtractModel(s, models);
  ok(ready.ok && ready.configId === 'mock::text' && ready.provider === 'mock' && ready.model === 'text', '优先使用 script.model 并经 splitConfigId 拆分');
  eq(ready.name, 'Mock 文本', '模型显示名取自文本模型列表');
  const fallback = sa.resolveAssetExtractModel({ ...s, model: '' }, models);
  ok(fallback.ok && fallback.configId === 'mock::text', 'script.model 为空时回落到 store.modelsOf("text") 第一个');
  const ms = sa.resolveAssetExtractModel({ ...s, model: 'modelscope::qwen-max' }, models);
  ok(ms.ok && ms.cfg.msModel === 'qwen-max' && ms.provider === 'modelscope', 'modelscope 走单独 msModel 字段');
  const bad = sa.resolveAssetExtractModel({ ...s, model: 'no-provider' }, models);
  ok(!bad.ok && /配置不完整/.test(bad.reason), '缺少 provider::model 报可读原因');
  const none = sa.resolveAssetExtractModel({ ...s, model: '' }, []);
  ok(!none.ok && /文本模型/.test(none.reason), '无文本模型报可读原因');

  const prompt = sa.buildAssetExtractionPrompt(s);
  ok(prompt.includes(standardSource), '提示词明确包含原始剧本范围');
  ok(prompt.includes('镜头 1：画面：小雨撑着红伞走进咖啡馆'), '提示词明确包含每个镜头与字段');
  ok(prompt.includes('镜头 3：画面：咖啡馆门口') && prompt.includes('运镜：摇'), '提示词覆盖结构化镜头字段');
  ok(/只输出 JSON 数组/.test(prompt) && /"kind":"character\|scene\|prop"/.test(prompt), '提示词要求合法 JSON 与统一 schema');
  const scope = sa.assetExtractionScope(s);
  eq(scope.shots.length, 3, '范围镜头数可展示');
  eq(scope.sourceText, standardSource, '范围原文可展示');
  eq(scope.shots[0].index, 1, '镜头序号从 1 开始');

  // 注入 callLlm：不触网、不调用 fetch；本地候选仍在
  const localBefore = sa.extractAssetCandidates(s);
  let callCount = 0; let seen = null;
  const originalFetch = global.fetch;
  global.fetch = () => { throw new Error('测试禁止真实 fetch'); };
  try {
    const res = await sa.requestAiAssetExtraction(s, models, {
      callLlm: async (cfg, message, options) => {
        callCount += 1; seen = { cfg, message, options };
        return '```json\n[{"kind":"prop","name":"红伞","description":"红色长柄雨伞","shots":[1,2]},{"kind":"scene","name":"咖啡馆","description":"暖色灯光","shots":[1,2,3]}]\n```';
      },
    });
    ok(res.ok, '注入 mock LLM 返回成功结果');
    eq(callCount, 1, '只调用一次文本通道');
    eq(seen.cfg.configId, 'mock::text', '传入文本通道的配置来自解析结果');
    eq(seen.cfg.provider, 'mock', 'provider 来自 splitConfigId');
    eq(seen.cfg.model, 'text', 'model 来自 splitConfigId');
    eq(seen.message, prompt, '发送内容与本地上报范围一致');
    eq(seen.options.maxTokens, 4000, '默认 maxTokens 受控');
    eq(res.candidates.length, 2, '解析 AI 候选');
    eq(res.candidates[0].source, 'ai', 'AI 候选来源标记');
    eq(res.candidates[0].kind, 'prop', 'AI 候选分类');
    const merged = sa.mergeAssetCandidates(localBefore, res.candidates);
    const umbrella = merged.filter((c) => c.kind === 'prop' && c.name === '红伞');
    is(umbrella.length, 1, 'AI 与本地同名候选合并，不重复创建');
    eq(umbrella[0].description, '红色长柄雨伞', 'AI 补全本地候选描述');
    eq(sa.extractAssetCandidates(s).length, localBefore.length, 'AI 失败或成功都不直接改脚本数据（等待用户确认）');
  } finally {
    global.fetch = originalFetch;
  }

  // 默认通道复用 callTableLlm：用 mock fetch 验证 /api/canvas-llm 请求体，不发起真实请求
  const fetchCalls = [];
  global.fetch = async (url, init) => {
    fetchCalls.push({ url: String(url), method: init && init.method, body: JSON.parse(String(init && init.body || '{}')) });
    return {
      ok: true, status: 200,
      json: async () => ({ text: '[{"kind":"character","name":"小雨","description":"主角","shots":[1,2]}]' }),
      text: async () => '',
    };
  };
  try {
    const res = await sa.requestAiAssetExtraction(s, models, { maxTokens: 1200 });
    ok(res.ok, '默认通道（callTableLlm）解析成功');
    eq(fetchCalls.length, 1, '只发出一次 /api/canvas-llm 请求');
    is(fetchCalls[0].url, '/api/canvas-llm', '复用现有文本通道地址');
    eq(fetchCalls[0].body.provider, 'mock', '请求体带 provider');
    eq(fetchCalls[0].body.model, 'text', '请求体带 model');
    eq(fetchCalls[0].body.max_tokens, 1200, '请求体带 max_tokens');
    is(fetchCalls[0].body.no_prompt_intelligence, true, '请求体保持 no_prompt_intelligence，避免改写 JSON 指令');
    ok(String(fetchCalls[0].body.message).includes(standardSource), '请求体包含展示给用户的原文范围');
    ok(String(fetchCalls[0].body.message).includes('镜头 2'), '请求体包含展示给用户的镜头范围');
    eq(res.candidates[0].name, '小雨', '默认通道结果可解析');
  } finally {
    global.fetch = originalFetch;
  }

  // 失败：模型抛错 / 非 JSON / 网络异常 / 无模型 —— 返回可读错误，本地候选仍可继续使用
  const failed = await sa.requestAiAssetExtraction(s, models, { callLlm: async () => { throw new Error('HTTP 500 upstream unavailable'); } });
  ok(!failed.ok && /upstream unavailable|500/.test(failed.error), '模型失败返回错误');
  const badJson = await sa.requestAiAssetExtraction(s, models, { callLlm: async () => 'not json' });
  ok(!badJson.ok && /合法 JSON/.test(badJson.error), '模型返回非 JSON 有可读错误');
  const network = await sa.requestAiAssetExtraction(s, models, { callLlm: async () => { throw new Error('Failed to fetch'); } });
  ok(!network.ok && /网络连接失败/.test(network.error), '网络异常转人话');
  const noModel = await sa.requestAiAssetExtraction({ ...s, model: '' }, [], { callLlm: async () => '[]' });
  ok(!noModel.ok && /文本模型/.test(noModel.error), '无模型时不发请求并报原因');
  const stillLocal = sa.extractAssetCandidates(s);
  eq(stillLocal.length, localBefore.length, 'AI 失败不影响本地候选');
  ok(!!stillLocal.find((c) => c.kind === 'prop' && c.name === '红伞'), '本地候选内容保留');

  // 会话态：提取结果 / 选择状态回显；克隆隔离；失效镜头清理
  sa.clearAssetExtractSession();
  is(sa.getAssetExtractSession('node-x'), undefined, '无会话时返回 undefined');
  const drafts = sa.createAssetDrafts(s, stillLocal);
  const edited = drafts.map((d, i) => i === 0 ? { ...d, checked: true, name: d.name + '·改', shotIds: ['s1', 's2', 'gone'], description: '手动描述' } : d);
  sa.setAssetExtractSession('node-x', { candidates: stillLocal, drafts: edited });
  const restored = sa.getAssetExtractSession('node-x');
  eq(restored.candidates.length, stillLocal.length, '重新打开回显候选');
  eq(restored.drafts[0].name, edited[0].name, '重新打开回显改名');
  eq(restored.drafts[0].description, '手动描述', '重新打开回显描述');
  eq(restored.drafts[0].shotIds, ['s1', 's2', 'gone'], '重新打开回显镜头选择');
  restored.drafts[0].name = '被外部修改';
  is(sa.getAssetExtractSession('node-x').drafts[0].name, edited[0].name, '读取会话返回克隆，不污染已保存状态');
  const refreshed = sa.refreshDraftsForScript(s, sa.getAssetExtractSession('node-x').drafts);
  eq(refreshed[0].shotIds, ['s1', 's2'], '刷新草稿去除已不存在的镜头');
  sa.clearAssetExtractSession('node-x');
  is(sa.getAssetExtractSession('node-x'), undefined, '清除会话');

  console.log('\n[PASS] 准备资产纯函数与 AI 提取（mock）回归：全部通过，断言 ' + checks + ' 条');
})().catch((error) => { console.error(error); process.exit(1); });
