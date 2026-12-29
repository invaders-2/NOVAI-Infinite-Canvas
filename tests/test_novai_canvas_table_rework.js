#!/usr/bin/env node
'use strict';
/*
 * 多维表格验收返工：纯函数回归（先写失败用例，再修复）。
 * 覆盖：
 *   - 结果身份：原行身份 rowId、请求快照变化（比例 / 素材 / 通道 / 清空提示）、删首行、同尺寸换表、
 *     重复文案不同产品、旧结果缺身份时停止逐行映射；封面不拿旧结果冒充。
 *   - 任务范围预览：配置范围 / 当前可见 / 待续跑 / 已完成 / 待对账、缺失 visibleRows 与筛选零命中、
 *     可见与配置同数不同集合、运行记录未完成行不在选区。
 */
const path = require('path');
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

const failures = [];
function check(name, ok, detail) {
  if (ok) console.log('PASS  ' + name);
  else { failures.push(name); console.log('FAIL  ' + name + (detail === undefined ? '' : '  ' + JSON.stringify(detail).slice(0, 800))); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const media = (id, url) => ({ id, kind: 'image', x: 0, y: 0, w: 200, h: 200, text: '', data: { gen: { title: id, prompt: '', params: { model: 'm-img' }, order: [], hi: 0, hist: [{ url: url || '/assets/input/' + id + '.jpg' }] } } });
const group = (id, children, text) => ({ id, kind: 'group', x: 0, y: 0, w: 300, h: 300, text, children });
const textNode = (id, output) => ({ id, kind: 'text', x: 0, y: 0, w: 280, h: 200, text: '', data: { gen: { title: '咖啡杯系列', prompt: '为同一款咖啡杯规划三张电商图片', params: { output, model: 'm-text' }, hist: [{ text: '已生成' }], hi: 0, order: [] } } });
const tableNode = (id, t, extra = {}) => ({ id, kind: 'table', x: 0, y: 0, w: 700, h: 320, text: t.title, data: { table: t, gen: { title: t.title, prompt: '', params: {}, hist: [], hi: 0, order: [] }, ...extra } });
const genNode = (id, kind) => ({ id, kind, x: 800, y: 0, w: 240, h: 240, text: '', data: { gen: { title: id, prompt: '', params: { model: 'm-img', count: 2, ratio: '1:1' }, hist: [], hi: 0, order: [] } } });
const edge = (id, from, to) => ({ id, from, to });
const COFFEE = ['图片名称', '场景', '构图', '光线', '比例', '绘图提示词'];
const coffeeRows = [
  ['白底主图', '白底', '居中', '柔光', '1:1', '白色背景上的咖啡杯主图'],
  ['手持场景', '窗边手持', '四分之三侧面', '自然光', '4:5', '窗边手持咖啡杯，暖色自然光'],
  ['釉面细节', '釉面微距', '特写', '侧光', '1:1', '微距拍摄咖啡杯釉面细节'],
];
const ROW_IDS = ['row-white', 'row-hand', 'row-glaze'];
const coffeeTable = (extra = {}) => ({ kind: 'table', version: 1, title: '咖啡杯系列', columns: COFFEE, rows: coffeeRows.map((r) => r.slice()), rowIds: ROW_IDS.slice(), sourceId: 'txt', ...extra });
const modelSpec = { id: 'm-img', name: '测试图片模型', vendor: '', tags: [], kind: 'image', secs: 10, i2i: true, maxRefs: 14, batch: [1, 2, 4], ratios: ['1:1', '4:5'] };

function coffeeWorld(opts = {}) {
  const cup = media('cupA');
  const refs = [0, 1, 2].map((i) => media('ref' + i, ['/assets/input/white.jpg', '/assets/input/hand.jpg', '/assets/input/glaze.jpg'][i]));
  const t = opts.table || coffeeTable({ inputModes: { 'input-1': 'all', 'input-2': 'sequence' } });
  const tb = tableNode('tb', t);
  const gen = genNode('gimg', 'image');
  const nodes = [...refs, cup, group('gCup', ['cupA'], '咖啡杯'), group('gRef', refs.map((n) => n.id), '三张构图参考'), textNode('txt', 'table'), tb, gen];
  const edges = [edge('e1', 'gCup', 'txt'), edge('e2', 'gRef', 'txt'), edge('e3', 'txt', 'tb'), edge('e4', 'gCup', 'tb'), edge('e5', 'gRef', 'tb'), edge('e6', 'tb', 'gimg')];
  return { doc: { nodes, edges }, t, tb, gen };
}
function rowKey(doc, genId, row) {
  if (typeof wf.rowRequestKey !== 'function') return 'legacy-sig-' + row;
  const rows = table.batchRows(doc, genId);
  return wf.rowRequestKey(doc, genId, rows[row - 1]);
}
function addResults(doc, urlsByRow = { 1: ['/assets/out/white-1.jpg', '/assets/out/white-2.jpg'], 2: ['/assets/out/hand.jpg'] }, opts = {}) {
  const gen = doc.nodes.find((n) => n.id === 'gimg');
  const rows = table.batchRows(doc, 'gimg');
  const journalRows = [];
  const ids = [];
  for (const [rowStr, urls] of Object.entries(urlsByRow)) {
    const row = Number(rowStr);
    const id = 'res' + row;
    const data = {
      batchOf: 'gimg', tableRow: row, tableId: 'tb', tableRowId: ROW_IDS[row - 1],
      rowText: rows[row - 1].text, rowSig: rowKey(doc, 'gimg', row),
      ...(opts.data || {}),
      gen: { title: '结果 ' + row, prompt: '', params: {}, hist: urls.map((u) => ({ url: u })), hi: 0, order: [] },
    };
    if (opts.legacy) { delete data.tableId; delete data.tableRowId; delete data.rowSig; }
    doc.nodes.push({ id, kind: 'image', x: 900, y: row * 100, w: 240, h: 240, text: '', data });
    doc.edges.push(edge('out' + row, 'gimg', id));
    ids.push(id);
    journalRows.push({ row, status: 'completed', nodeId: id });
  }
  gen.data.batch = { settings: { fill: null }, journal: { runId: 'runA', rows: opts.journalRows || journalRows } };
  return ids;
}
function resultAt(doc, row) { return wf.resultSourcesOf(doc, 'tb')[0]?.rows.get(row); }

(async () => {
  console.log('[1] 结果身份：rowId / 请求快照 / 结构变更 / 旧结果缺身份');
  {
    const fresh = () => { const w = coffeeWorld(); addResults(w.doc); return w.doc; };
    let doc = fresh();
    const base = resultAt(doc, 1);
    check('基线：rowId 与请求快照一致时映射当前结果', !!base && !base.stale && eq(base.urls, ['/assets/out/white-1.jpg', '/assets/out/white-2.jpg']), base);

    // 改比例 1:1 → 4:5：同一记录改参数 → 只能标上次结果
    doc = fresh();
    doc.nodes.find((n) => n.id === 'tb').data.table.rows[0][4] = '4:5';
    const ratioChanged = resultAt(doc, 1);
    check('同一记录改比例（1:1→4:5）：结果 stale，不能标为当前成图', !!ratioChanged && ratioChanged.stale === true, ratioChanged);

    // 清空提示：之前 !!curText 会把空提示当成未改（清掉该行所有提示用途列，让有效提示为空）
    doc = fresh();
    const r0 = doc.nodes.find((n) => n.id === 'tb').data.table.rows[0];
    r0[1] = ''; r0[2] = ''; r0[3] = ''; r0[5] = '';
    const cleared = resultAt(doc, 1);
    check('同一记录清空有效提示：结果 stale', !!cleared && cleared.stale === true, cleared);

    // 改参考图（逐行通道第 1 行取 ref0）：素材/通道变化 → stale
    doc = fresh();
    doc.nodes.find((n) => n.id === 'ref0').data.gen.hist[0].url = '/assets/input/hand-new.jpg';
    const refChanged = resultAt(doc, 1);
    check('同一记录改参考图：结果 stale', !!refChanged && refChanged.stale === true, refChanged);

    // 改通道模式：全部 → 逐行，行素材变化 → stale
    doc = fresh();
    doc.nodes.find((n) => n.id === 'tb').data.table.inputModes['input-1'] = 'sequence';
    const modeChanged = resultAt(doc, 1);
    check('同一记录改通道模式：结果 stale', !!modeChanged && modeChanged.stale === true, modeChanged);

    // 删首行：原行 1 结果节点仍在，但新行 1 是另一条记录 → 不逐行映射，不重用旧结果
    doc = fresh();
    const t = doc.nodes.find((n) => n.id === 'tb').data.table;
    t.rows.shift(); t.rowIds.shift();
    const afterDelete = wf.resultSourcesOf(doc, 'tb')[0];
    check('删首行后旧行 1 结果不再映射到新行 1', !!afterDelete && !afterDelete.rows.has(1), afterDelete && [...afterDelete.rows.keys()]);
    check('删首行后原结果节点仍保留在画布', doc.nodes.some((n) => n.id === 'res1'), doc.nodes.map((n) => n.id));
    const autoAfterDelete = wf.resolveCover({ t, view: { id: 'creative', name: '创意视图', type: 'card' }, channels: table.tableChannels(doc, 'tb'), sources: wf.resultSourcesOf(doc, 'tb') }, 0, { source: 'auto' });
    check('删首行后新行 1 的自动封面不拿旧白底主图冒充结果', autoAfterDelete.kind !== 'result' && !autoAfterDelete.urls.some((u) => u.includes('white-1')), autoAfterDelete);

    // 同尺寸 CSV 换表：行数列数不变也不能沿用旧身份
    doc = fresh();
    const csv = '图片名称,场景,构图,光线,比例,绘图提示词\nA,白底,居中,柔光,1:1,提示 A\nB,窗边,侧光,自然光,4:5,提示 B\nC,微距,特写,侧光,1:1,提示 C';
    const imported = table.tableFromCsv(csv, doc.nodes.find((n) => n.id === 'tb').data.table);
    doc.nodes.find((n) => n.id === 'tb').data.table = imported.table;
    const afterCsv = wf.resultSourcesOf(doc, 'tb')[0];
    check('同尺寸 CSV 换表后旧结果不映射到新记录', !!afterCsv && !afterCsv.rows.has(1) && !afterCsv.rows.has(2), afterCsv && [...afterCsv.rows.keys()]);
    check('CSV 换表给新行生成新身份（不复用旧 rowIds）', Array.isArray(imported.table.rowIds) && imported.table.rowIds.every((id) => !ROW_IDS.includes(id)), imported.table.rowIds);

    // 重复文案不同产品：文案完全相同，只换产品参考图；删首行后旧结果不能因为文案相同而认成新行
    doc = JSON.parse(JSON.stringify(coffeeWorld().doc));
    const tDup = doc.nodes.find((n) => n.id === 'tb').data.table;
    tDup.rows[1] = tDup.rows[0].slice();
    tDup.rows[1][5] = tDup.rows[0][5];
    // 让第 1 行用 ref0（白底产品 A），第 2 行用 ref1（另一个产品 B），但两行文案一致
    tDup.rows[0][5] = '同一句文案';
    tDup.rows[1][5] = '同一句文案';
    // 先重建结果，确保结果对应旧第 1 行
    doc.nodes = doc.nodes.filter((n) => !['res1', 'res2'].includes(n.id));
    doc.edges = doc.edges.filter((e) => !['out1', 'out2'].includes(e.id));
    addResults(doc, { 1: ['/assets/out/productA.jpg'] }, { journalRows: [{ row: 1, status: 'completed', nodeId: 'res1' }] });
    // 删除第 1 行，原第 2 行变成新第 1 行：文案相同、参考图不同、rowId 不同
    tDup.rows.shift(); tDup.rowIds.shift();
    const dupSource = wf.resultSourcesOf(doc, 'tb')[0];
    check('重复文案不同产品：删首行后不凭文案相同把旧结果映射给新产品', !!dupSource && !dupSource.rows.has(1), dupSource && [...dupSource.rows.keys()]);

    // 旧结果节点没有 rowId/tableId/rowSig：身份无法证明 → 整条跳过
    doc = JSON.parse(JSON.stringify(coffeeWorld().doc));
    addResults(doc, { 1: ['/assets/out/legacy.jpg'] }, { legacy: true });
    const legacy = wf.resultSourcesOf(doc, 'tb')[0];
    check('旧结果缺行身份（tableRowId）：停止逐行映射', !!legacy && !legacy.rows.has(1), legacy && [...legacy.rows.keys()]);

    // 有 rowId 但没有请求快照：不能标为「已完成」
    doc = JSON.parse(JSON.stringify(coffeeWorld().doc));
    addResults(doc, { 1: ['/assets/out/nosig.jpg'] });
    delete doc.nodes.find((n) => n.id === 'res1').data.rowSig;
    const noSig = resultAt(doc, 1);
    check('有身份但缺请求快照：保守标 stale（上次结果）', !!noSig && noSig.stale === true, noSig);
  }

  console.log('[2] 任务范围预览：配置 / 可见 / 待续跑 / 已完成 / 待对账');
  {
    const { doc } = coffeeWorld();
    const gen = doc.nodes.find((n) => n.id === 'gimg');
    // 一成一败：配置含 1、2，但待续跑只有失败的 2
    gen.data.batch = { settings: { manual: true, selected: [1, 2], concurrency: 3, startRow: 1, failure: 'continue' }, journal: { runId: 'run1', rows: [{ row: 1, status: 'completed', nodeId: 'r1' }, { row: 2, status: 'failed', error: '上游失败' }] } };
    const p = wf.taskPlanOf(doc, 'gimg', { model: modelSpec });
    check('一成一败：配置范围仍为 2 行（原行号 1、2）', eq(p.runRows, [1, 2]) && p.runCount === 2, p.runRows);
    check('一成一败：待续跑只含失败的原行 2', eq(p.pendingRows, [2]) && eq(p.pendingResumeRows, [2]) && eq(p.completedRows, [1]), { pending: p.pendingRows, resume: p.pendingResumeRows, done: p.completedRows });
    check('一成一败：计划张数按配置范围、不把已完成行当成待执行请求', p.plannedImages === 4, p.plannedImages);
    check('一成一败：不触发“全完成重跑确认”', p.hasFullCompleted === false && p.willConfirmFullRerun === false, { full: p.hasFullCompleted, confirm: p.willConfirmFullRerun });

    // 全部完成：再次生成前确认
    const doneDoc = JSON.parse(JSON.stringify(doc));
    doneDoc.nodes.find((n) => n.id === 'gimg').data.batch.journal = { runId: 'run2', rows: [{ row: 1, status: 'completed', nodeId: 'r1' }, { row: 2, status: 'completed', nodeId: 'r2' }] };
    const pDone = wf.taskPlanOf(doneDoc, 'gimg', { model: modelSpec });
    check('全完成：待续跑 0、已完成 2，并标记再次生成需确认', eq(pDone.pendingRows, []) && eq(pDone.completedRows, [1, 2]) && pDone.willConfirmFullRerun === true, { pending: pDone.pendingRows, done: pDone.completedRows, confirm: pDone.willConfirmFullRerun });

    // 未完成行和选区无交集：选区 [3]，旧 journal 失败行 2 → 待续跑 0；旧未完成行列出在范围外
    const noHit = JSON.parse(JSON.stringify(doc));
    noHit.nodes.find((n) => n.id === 'gimg').data.batch.settings.selected = [3];
    const pNoHit = wf.taskPlanOf(noHit, 'gimg', { model: modelSpec });
    check('未完成行与选区无交集：配置 3、待续跑 0、已完成 0', eq(pNoHit.runRows, [3]) && eq(pNoHit.pendingRows, []) && eq(pNoHit.completedRows, []), { run: pNoHit.runRows, pending: pNoHit.pendingRows, done: pNoHit.completedRows });
    check('未完成行与选区无交集：列出范围外的旧未完成行 2', eq(pNoHit.unfinishedOutsideRows, [2]), pNoHit.unfinishedOutsideRows);

    // visibleRows 缺失 vs 显式 []（筛选零命中）
    const clean = coffeeWorld();
    const pAll = wf.taskPlanOf(clean.doc, 'gimg', { model: modelSpec });
    const pZero = wf.taskPlanOf(clean.doc, 'gimg', { model: modelSpec, visibleRows: [] });
    check('缺失 visibleRows：当前可见按全部任务 3 行', pAll.visibleProvided === false && pAll.visibleTaskCount === 3, { provided: pAll.visibleProvided, count: pAll.visibleTaskCount });
    check('显式 visibleRows: []：当前可见 0 行，不当成全部', pZero.visibleProvided === true && pZero.visibleTaskCount === 0 && pZero.visibleEmpty === true, { provided: pZero.visibleProvided, count: pZero.visibleTaskCount, empty: pZero.visibleEmpty });

    // 可见 1 但配置 3
    const visDoc = JSON.parse(JSON.stringify(clean.doc));
    visDoc.nodes.find((n) => n.id === 'gimg').data.batch = { settings: { manual: true, selected: [1, 2, 3] }, journal: null };
    const pVis = wf.taskPlanOf(visDoc, 'gimg', { model: modelSpec, visibleRows: [2] });
    check('可见 1 行但配置 3 行：分开计数', pVis.visibleTaskCount === 1 && pVis.runCount === 3 && eq(pVis.visibleConfiguredRows, [2]) && eq(pVis.hiddenConfiguredRows, [1, 3]), { visible: pVis.visibleTaskCount, run: pVis.runCount, visRun: pVis.visibleConfiguredRows, hidden: pVis.hiddenConfiguredRows });

    // 可见 1 与配置 1 但集合不同（只看数量发现不了）
    const diffDoc = JSON.parse(JSON.stringify(clean.doc));
    diffDoc.nodes.find((n) => n.id === 'gimg').data.batch = { settings: { manual: true, selected: [1] }, journal: null };
    const pDiff = wf.taskPlanOf(diffDoc, 'gimg', { model: modelSpec, visibleRows: [2] });
    check('可见 1 / 配置 1 但集合不同：visibleRunRows 空、hiddenConfiguredRows=[1]', pDiff.visibleTaskCount === 1 && pDiff.runCount === 1 && eq(pDiff.visibleConfiguredRows, []) && eq(pDiff.hiddenConfiguredRows, [1]), { vis: pDiff.visibleConfiguredRows, hidden: pDiff.hiddenConfiguredRows });

    // taskId 待对账：不能承诺新请求或扣费
    const reconcileDoc = JSON.parse(JSON.stringify(clean.doc));
    reconcileDoc.nodes.find((n) => n.id === 'gimg').data.batch = { settings: { manual: true, selected: [1, 2] }, journal: { runId: 'run3', rows: [{ row: 1, status: 'completed', nodeId: 'r1' }, { row: 2, status: 'failed', taskId: 'task-live-2' }] } };
    const pRec = wf.taskPlanOf(reconcileDoc, 'gimg', { model: modelSpec });
    check('taskId 未对账：单独列为待对账，不算待续跑', eq(pRec.pendingReconcileRows, [2]) && eq(pRec.pendingResumeRows, []) && pRec.hasUnreconciled === true, { reconcile: pRec.pendingReconcileRows, resume: pRec.pendingResumeRows, has: pRec.hasUnreconciled });
  }

  if (failures.length) {
    console.log('\n[FAIL] 返工纯函数回归：' + failures.length + ' 条失败');
    process.exit(1);
  }
  console.log('\n[PASS] 返工纯函数回归：结果身份 / 范围预览全部通过');
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
