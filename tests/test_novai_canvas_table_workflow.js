#!/usr/bin/env node
'use strict';
/*
 * 通用多维表格第一期：工作流纯函数回归。
 * 覆盖：通用表 / 分镜表证据判定、下游任务计划（任务行 / 每行候选 / 计划张数分开）、
 *      从表勾选配置的准入条件、原行号与筛选范围、可信结果映射（缺关联 / 节点删除 / 改词 / 多图）、
 *      画册封面来源（自动 / 结果 / 参考 / 输入）与失效回退、列宽按用途分配、标题与短属性。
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
const table = load('novai-canvas-ui/src/canvas/canvas-next/table.ts');
const wf = load('novai-canvas-ui/src/canvas/canvas-next/tableWorkflow.ts');
const eq = (a, b, m) => assert.deepStrictEqual(a, b, m);
const ok = (v, m) => assert.ok(v, m);

const media = (id, url) => ({ id, kind: 'image', x: 0, y: 0, w: 200, h: 200, text: '', data: { gen: { title: id, prompt: '', params: { model: 'm-img' }, order: [], hi: 0, hist: [{ url: url || '/assets/input/' + id + '.jpg' }] } } });
const group = (id, children, text) => ({ id, kind: 'group', x: 0, y: 0, w: 300, h: 300, text, children });
const textNode = (id, output, prompt) => ({ id, kind: 'text', x: 0, y: 0, w: 280, h: 200, text: '', data: { gen: { title: '咖啡杯系列', prompt: prompt || '为同一款咖啡杯规划三张电商图片', params: { output, model: 'm-text' }, hist: [{ text: '已生成' }], hi: 0, order: [] } } });
const tableNode = (id, t, extra = {}) => ({ id, kind: 'table', x: 0, y: 0, w: 700, h: 320, text: t.title, data: { table: t, gen: { title: t.title, prompt: '', params: {}, hist: [], hi: 0, order: [] }, ...extra } });
const genNode = (id, kind, extra = {}) => ({ id, kind, x: 800, y: 0, w: 240, h: 240, text: '', data: { gen: { title: id, prompt: '', params: { model: 'm-img', count: 2, ratio: '1:1' }, hist: [], hi: 0, order: [] }, ...extra } });
const edge = (id, from, to) => ({ id, from, to });
const COFFEE = ['图片名称', '场景', '构图', '光线', '比例', '绘图提示词'];
const coffeeRows = [
  ['白底主图', '白底', '居中', '柔光', '1:1', '白色背景上的咖啡杯主图'],
  ['手持场景', '窗边手持', '四分之三侧面', '自然光', '4:5', '窗边手持咖啡杯，暖色自然光'],
  ['釉面细节', '釉面微距', '特写', '侧光', '1:1', '微距拍摄咖啡杯釉面细节'],
];
const coffeeTable = (extra = {}) => ({ kind: 'table', version: 1, title: '咖啡杯系列', columns: COFFEE, rows: coffeeRows.map((r) => r.slice()), rowIds: ['row-r1', 'row-r2', 'row-r3'], sourceId: 'txt', ...extra });
const modelSpec = { id: 'm-img', name: '测试图片模型', vendor: '', tags: [], kind: 'image', secs: 10, i2i: true, maxRefs: 14, batch: [1, 2, 4], ratios: ['1:1', '4:5'] };
const plain = (title, columns, rows, extra = {}) => ({ kind: 'table', version: 1, title, columns, rows, ...extra });

function coffeeWorld(opts = {}) {
  const cup = media('cupA');
  const refs = [0, 1, 2].map((i) => media('ref' + i, ['/assets/input/white.jpg', '/assets/input/hand.jpg', '/assets/input/glaze.jpg'][i]));
  const t = coffeeTable({ sourceId: 'txt', inputModes: { 'input-1': 'all', 'input-2': 'sequence' }, ...(opts.tableExtra || {}) });
  const tb = tableNode('tb', t);
  const gen = genNode('gimg', 'image', { ...(opts.genExtra || {}) });
  const nodes = [...refs, cup, group('gCup', ['cupA'], '咖啡杯'), group('gRef', refs.map((n) => n.id), '三张构图参考'), textNode('txt', 'table'), tb, gen];
  if (opts.extraNodes) nodes.push(...opts.extraNodes);
  const edges = [edge('e1', 'gCup', 'txt'), edge('e2', 'gRef', 'txt'), edge('e3', 'txt', 'tb'), edge('e4', 'gCup', 'tb'), edge('e5', 'gRef', 'tb'), edge('e6', 'tb', 'gimg')];
  if (opts.extraEdges) edges.push(...opts.extraEdges);
  return { doc: { nodes, edges }, t, tb, gen };
}

(async () => {
  console.log('[1] 分镜表 / 通用表证据判定');
  {
    const base = coffeeWorld();
    ok(!wf.isStoryboardTable(base.doc, base.tb), '文本输出「多维表格」是通用表');
    const sbDoc = JSON.parse(JSON.stringify(base.doc)); sbDoc.nodes.find((n) => n.id === 'txt').data.gen.params.output = 'storyboard';
    ok(wf.isStoryboardTable(sbDoc, sbDoc.nodes.find((n) => n.id === 'tb')), '来源文本输出「分镜表」才认分镜表');
    const cols = JSON.parse(JSON.stringify(base.doc)); cols.nodes.find((n) => n.id === 'tb').data.table.columns = ['镜头', '时长', '景别', '画面描述']; cols.nodes.find((n) => n.id === 'tb').data.table.rows = [['1', '4s', '全景', 'x']];
    ok(!wf.isStoryboardTable(cols, cols.nodes.find((n) => n.id === 'tb')), '单列叫时长 / 景别不会让通用表变分镜表');
    const parsed = JSON.parse(JSON.stringify(base.doc)); parsed.nodes.find((n) => n.id === 'tb').data.parseJob = { startedAt: 1 };
    ok(wf.isStoryboardTable(parsed, parsed.nodes.find((n) => n.id === 'tb')), '视频解析落下的表认分镜表');
    const legacy = { nodes: [tableNode('t0', plain('分镜表', ['镜头'], [['1']]))], edges: [] };
    ok(wf.isStoryboardTable(legacy, legacy.nodes[0]), '无来源旧分镜表按标题认');
    const hand = { nodes: [tableNode('t1', plain('任务表', ['时长', '景别'], [['5s', '全景']]))], edges: [] };
    ok(!wf.isStoryboardTable(hand, hand.nodes[0]), '手建表无证据用通用界面');
  }

  console.log('[2] 任务行数 / 每行候选 / 计划张数分开 + 范围原行号');
  {
    const { doc } = coffeeWorld();
    const plan = wf.taskPlanOf(doc, 'gimg', { model: modelSpec });
    eq(plan.taskCount, 3, '3 条任务行');
    eq(plan.perRowCandidates, 2, '每行 2 张候选');
    eq(plan.plannedImages, 6, '3 行 × 2 张 = 计划 6 张（不是 6 条任务）');
    eq(plan.scopeText, '3 行 × 每行 2 张，计划 6 张', '范围文案明确区分行与张');
    eq(plan.runRows, [1, 2, 3], '批量模式默认原行号 1/2/3');
    // 每行实际参考图：通道 A 全部 + 通道 B 逐行
    const rows = table.batchRows(doc, 'gimg');
    eq(rows[0].media.map((m) => m.nodeId), ['cupA', 'ref0'], '第 1 行拿共用杯图 + 第 1 张参考');
    eq(rows[1].media.map((m) => m.nodeId), ['cupA', 'ref1'], '第 2 行逐行换参考，不串行');
    eq(rows[2].media.map((m) => m.nodeId), ['cupA', 'ref2'], '第 3 行逐行换参考');
    // 空行剔除
    const emptyDoc = JSON.parse(JSON.stringify(doc));
    emptyDoc.edges = emptyDoc.edges.filter((e) => !['e1', 'e2', 'e4', 'e5'].includes(e.id)); // 去掉通道与来源兜底，制造真正的空行
    emptyDoc.nodes.find((n) => n.id === 'tb').data.table.rows[1] = ['', '', '', '', '', ''];
    const p2 = wf.taskPlanOf(emptyDoc, 'gimg', { model: modelSpec });
    eq(p2.taskCount, 2, '空行不计入任务行');
    eq(p2.skippedEmpty, 1, '记录剔除的空行数');
    ok(p2.scopeText.includes('已剔除 1 个空行'), '范围文案注明剔除原因');
    // 缺模型时不猜张数
    const p3 = wf.taskPlanOf(doc, 'gimg', {});
    eq(p3.candidatesKnown, false, '无模型能力时不猜候选张数');
    eq(p3.plannedImages, null, '无模型能力时不展示计划张数');
    eq(p3.scopeText, '3 行任务', '只显示确定的任务行数');
    // 手动设置：原行号 [3] → 只执行那一行、计划 2 张
    const manualDoc = JSON.parse(JSON.stringify(doc));
    manualDoc.nodes.find((n) => n.id === 'gimg').data.batch = { settings: { manual: true, selected: [3], concurrency: 3, startRow: 1, failure: 'continue' }, journal: null };
    const p4 = wf.taskPlanOf(manualDoc, 'gimg', { model: modelSpec, visibleRows: [2, 3] });
    eq(p4.runRows, [3], '手动模式只取勾选的原行号 3');
    eq(p4.runCount, 1, '本次执行 1 行');
    eq(p4.plannedImages, 2, '计划 2 张');
    eq(p4.visibleTaskCount, 2, '当前可见 2 行');
    eq(p4.scopeText, '1 行 × 每行 2 张，计划 2 张', '实际执行 1 行不按可见数算');
    // 筛选掉已选项：不自动切回全表
    const p5 = wf.taskPlanOf(manualDoc, 'gimg', { model: modelSpec, visibleRows: [2] });
    eq(p5.runRows, [3], '筛掉已选行后运行范围仍是原行 3，不会静默跑全表');
    eq(p5.visibleTaskCount, 1, '可见 1 行');
  }

  console.log('[3] 从表勾选配置下游任务的准入');
  {
    const { doc } = coffeeWorld();
    ok(wf.canConfigureFromTable(doc, 'tb', 'gimg').ok, '单一上游表 + 无运行记录：允许');
    ok(!wf.canConfigureFromTable(doc, 'tb', 'gimg', true).ok, '运行中：拒绝');
    const j = JSON.parse(JSON.stringify(doc)); j.nodes.find((n) => n.id === 'gimg').data.batch = { settings: {}, journal: { runId: 'r1', rows: [{ row: 1, status: 'completed' }, { row: 2, status: 'failed' }] } };
    const g1 = wf.canConfigureFromTable(j, 'tb', 'gimg');
    ok(!g1.ok && /续跑|重跑|运行记录/.test(g1.reason), '既有续跑 / 重跑记录：拒绝并解释');
    const multi = coffeeWorld({ extraNodes: [tableNode('tb2', coffeeTable())], extraEdges: [edge('e9', 'tb2', 'gimg')] });
    const g2 = wf.canConfigureFromTable(multi.doc, 'tb', 'gimg');
    ok(!g2.ok && /多张表|合并/.test(g2.reason), '多表合并：拒绝并解释');
    const other = wf.canConfigureFromTable(multi.doc, 'tb2', 'gimg');
    ok(!other.ok, '不是唯一上游表时也拒绝');
  }

  console.log('[4] 结果可信映射：原行 / 节点 / 改词 / 失败 / 多图 / 删除');
  {
    let { doc } = coffeeWorld();
    // 把「场景」列设为忽略输入，用来放一个模拟回填 URL：它不应被当成整行候选结果集
    doc.nodes.find((n) => n.id === 'tb').data.table.roles = ['label', 'skip', 'prompt', 'prompt', 'ratio', 'prompt'];
    doc.nodes.find((n) => n.id === 'tb').data.table.rows[1][1] = '/assets/out/fill-only.jpg';
    const gen = doc.nodes.find((n) => n.id === 'gimg');
    const resultNode = (id, row, urls, extra = {}) => { const rowNow = table.batchRows(doc, 'gimg')[row - 1]; return { id, kind: 'image', x: 900, y: row * 100, w: 240, h: 240, text: '', data: { batchOf: 'gimg', tableRow: row, tableId: 'tb', tableRowId: 'row-r' + row, rowSig: wf.rowRequestKey(doc, 'gimg', rowNow), rowText: extra.rowText ?? rowNow.text, ...extra.data, gen: { title: '结果 ' + row, prompt: '', params: {}, hist: urls.map((u) => ({ url: u })), hi: 0, order: [] } } }; };
    const n1 = resultNode('r1node', 1, ['/assets/out/black-1.jpg', '/assets/out/black-2.jpg']);
    const n2 = resultNode('r2node', 2, ['/assets/out/black-row2.jpg']);
    doc.nodes.push(n1, n2);
    doc.edges.push(edge('o1', 'gimg', 'r1node'), edge('o2', 'gimg', 'r2node'));
    gen.data.batch = { settings: { fill: null }, journal: { runId: 'runA', rows: [
      { row: 1, status: 'completed', nodeId: 'r1node' },
      { row: 2, status: 'failed', nodeId: 'r2node', error: '上游失败' },
      { row: 3, status: 'completed', nodeId: 'missingNode' },
    ] } };
    const sources = wf.resultSourcesOf(doc, 'tb');
    eq(sources.length, 1, '找到 1 个下游结果来源');
    const s = sources[0];
    eq(s.runId, 'runA', '保留当前批次 runId');
    eq(s.rows.get(1).urls, ['/assets/out/black-1.jpg', '/assets/out/black-2.jpg'], '一行多图取结果节点真实历史输出，不拿回填 URL 顶替');
    eq(s.rows.get(2).status, 'failed', '失败状态如实读出');
    eq(s.rows.get(2).urls, ['/assets/out/black-row2.jpg'], '失败状态不会伪造成功图');
    ok(!s.rows.has(3), '结果节点已删除：整条不映射，不按显示顺序拼接');
    // 原行改词 → 只能标「上次结果」
    doc.nodes.find((n) => n.id === 'tb').data.table.rows[0][5] = '修改后的主图提示词';
    const s2 = wf.resultSourcesOf(doc, 'tb')[0];
    ok(s2.rows.get(1).stale, '原行内容已改：结果标 stale（上次结果）');
    ok(!s2.rows.get(2).stale, '未改的行不标 stale');
    // 缺少可信关联（nodeId 指向别人的节点）不映射
    const wrong = JSON.parse(JSON.stringify(doc));
    wrong.nodes.find((n) => n.id === 'r1node').data.batchOf = 'otherGen';
    ok(!wf.resultSourcesOf(wrong, 'tb')[0].rows.has(1), 'batchOf 对不上：不映射');
  }

  console.log('[5] 画册封面来源与失效回退');
  {
    const { doc, t, gen } = coffeeWorld();
    const view = { id: 'creative', name: '创意视图', type: 'card' };
    // 第 2 行参考图设成橙色，再读通道
    const ref2 = doc.nodes.find((n) => n.id === 'ref1');
    ref2.data.gen.hist[0].url = '/assets/input/orange.jpg';
    const channels = table.tableChannels(doc, 'tb');
    const row = 1; // 第 2 行
    const t2 = JSON.parse(JSON.stringify(t));
    t2.roles = ['', '', '', '', '', ''];
    t2.types = ['', 'image', '', '', '', '']; // 显式图片字段才可作为参考封面来源
    const rowNow2 = table.batchRows(doc, 'gimg')[1];
    const rn = { id: 'res2', kind: 'image', x: 900, y: 100, w: 240, h: 240, text: '', data: { batchOf: 'gimg', tableRow: 2, tableId: 'tb', tableRowId: 'row-r2', rowSig: wf.rowRequestKey(doc, 'gimg', rowNow2), rowText: rowNow2.text, gen: { title: '结果 2', prompt: '', params: {}, hist: [{ url: '/assets/out/black.jpg' }], hi: 0, order: [] } } };
    doc.nodes.push(rn); doc.edges.push(edge('o2', 'gimg', 'res2'));
    gen.data.batch = { settings: { fill: null }, journal: { runId: 'runB', rows: [{ row: 2, status: 'completed', nodeId: 'res2' }] } };
    const sources = wf.resultSourcesOf(doc, 'tb');
    const env = { t: t2, view, channels, sources, resultGenId: undefined };
    // 自动：优先可靠结果（黑色），并标「结果」
    const auto = wf.resolveCover(env, row, { source: 'auto' });
    eq(auto.badge, '结果', '自动优先可靠结果并标「结果」');
    eq(auto.urls, ['/assets/out/black.jpg'], '封面是真实结果，不是橙色参考');
    eq(auto.nodeId, 'res2', '带真实结果节点 id 可定位');
    // 明确选参考字段（橙色）→ 标「参考」，不与结果混用
    const refPick = wf.resolveCover(env, row, { source: 'field', col: '场景', fit: 'contain' });
    eq(refPick.kind, 'ref', '参考字段来源标参考');
    // 通道里逐行参考图（橙色）作为输入
    const inputPick = wf.resolveCover(env, row, { source: 'input', channelId: 'input-2' });
    eq(inputPick.urls, ['/assets/input/orange.jpg'], '输入通道取第 2 行逐行素材');
    eq(inputPick.badge, '输入', '输入来源标「输入」');
    // 明确选结果后删除结果节点：标暂无结果，绝不回退橙色参考
    const noResDoc = JSON.parse(JSON.stringify(doc));
    noResDoc.nodes = noResDoc.nodes.filter((n) => n.id !== 'res2');
    const noResSources = wf.resultSourcesOf(noResDoc, 'tb');
    const noRes = wf.resolveCover({ ...env, sources: noResSources }, row, { source: 'result', genId: 'gimg' });
    ok(noRes.noResult, '明确选结果但结果节点已删除：标暂无结果');
    eq(noRes.urls, [], '不拿参考图冒充成图');
    // 失效配置回退到自动
    const cfgFieldGone = wf.validCoverConfig({ source: 'field', col: '不存在的列', fit: 'cover' }, t2, view, channels, ['gimg']);
    eq(cfgFieldGone.source, 'auto', '字段不存在：回退自动');
    eq(cfgFieldGone.fit, 'cover', '保留 fit 偏好');
    const cfgChannelGone = wf.validCoverConfig({ source: 'input', channelId: 'input-9' }, t2, view, channels, ['gimg']);
    eq(cfgChannelGone.source, 'auto', '通道不存在：回退自动');
    const cfgResultGone = wf.validCoverConfig({ source: 'result', genId: 'gone' }, t2, view, channels, ['gimg']);
    eq(cfgResultGone.source, 'auto', '结果节点不存在：回退自动');
    const cfgFieldOk = wf.validCoverConfig({ source: 'field', col: '场景' }, t2, view, channels, ['gimg']);
    eq(cfgFieldOk.source, 'field', '有效字段配置保留');
    // 会话配置按画布 + 表 + 视图区分
    wf.clearCoverPrefs();
    const k1 = wf.coverKey('c1', 'tb', 'creative'); const k2 = wf.coverKey('c1', 'tb', 'grid');
    wf.setCoverConfig(k1, { source: 'field', col: '场景', fit: 'cover' });
    ok(wf.getCoverConfig(k1) && !wf.getCoverConfig(k2), '按表 + 视图隔离');
    wf.clearCoverPrefs();
  }

  console.log('[6] 列宽按用途分配');
  {
    const t = coffeeTable();
    const roles = table.rolesOf(t);
    const widths = wf.computeColumnWidths(t, roles, [0, 1, 2, 3, 4, 5], 0);
    eq(widths[4], 96, '比例列 96px（88–112）');
    eq(widths[5], 300, '提示词列 300px（280–420）');
    eq(widths[0], 132, '未知 / 名称列沿用 132');
    const grown = wf.computeColumnWidths(t, roles, [0, 1, 2, 3, 4, 5], 1600);
    ok(grown[5] <= 420 && grown[5] >= 300, '可用空间充足时提示词列放宽但不超过 420');
    eq(grown[0], 132, '未知列不随可用空间被拉宽');
    ok(grown[4] === 96, '短列不因空间充足被拉宽');
    const tight = wf.computeColumnWidths(t, roles, [0, 1, 2, 3, 4, 5], 400);
    ok(tight[5] >= 280, '空间紧张时提示词列保底 280，靠横向滚动');
    const imgRoles = [{ role: 'ref' }, { role: 'prompt' }];
    const imgW = wf.computeColumnWidths(plain('图', ['参考图', '提示词'], [['', '']]), imgRoles, [0, 1], 0);
    ok(imgW[0] >= 144 && imgW[0] <= 192, '媒体列 144–192');
  }

  console.log('[7] 卡片标题与短属性');
  {
    const t = coffeeTable();
    eq(wf.rowTitleOf(t, 0), '白底主图', '标题优先用名称列');
    eq(wf.rowTitleOf(plain('表', ['场景', '提示词'], [['窗边', 'x']]), 0), '第 1 行', '无可用短标题时回退原始行号');
    const attrs = wf.rowAttrsOf(t, 1, [0, 1, 2, 3, 4, 5], 2);
    ok(attrs.length <= 2, '最多两个短属性');
  }

  console.log('[PASS] 通用多维表格工作流：判定 / 计划 / 范围 / 结果映射 / 封面来源 / 列宽');
})().catch((e) => { console.error(e); process.exit(1); });
