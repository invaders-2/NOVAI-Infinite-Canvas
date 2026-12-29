#!/usr/bin/env node
'use strict';
/* 返工回归：运行中结构变化保护迟到结果回填；下游 manual/selected 身份不符时要求重新核对（不发请求、不清 journal）。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const ROOT = path.join(__dirname, '..');
const SRC = 'novai-canvas-ui/src/canvas/canvas-next/';
function loadAll() {
  const entry = path.join(os.tmpdir(), 'novai-rework-engine-' + process.pid + '.ts');
  const abs = (f) => JSON.stringify(path.join(ROOT, SRC + f));
  fs.writeFileSync(entry, [
    'export * as engine from ' + abs('engine.ts') + ';',
    'export * as store from ' + abs('store.ts') + ';',
    'export * as model from ' + abs('model.ts') + ';',
    'export * as table from ' + abs('table.ts') + ';',
    'export * as workflow from ' + abs('tableWorkflow.ts') + ';',
  ].join(String.fromCharCode(10)));
  try {
    const result = esbuild.buildSync({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
    const loaded = { exports: {} };
    new Function('module', 'exports', 'require', result.outputFiles[0].text)(loaded, loaded.exports, require);
    return loaded.exports;
  } finally { fs.unlinkSync(entry); }
}
const { engine, store: storeMod, model, table, workflow } = loadAll();
const SPEC = model.specFor({ configId: 'comfly::test-image', label: 'test-image', vendor: 'ComFly', kind: 'image', specSource: 'spec', ui: { ratios: ['1:1'], sizes: ['1K'], batch: [1, 2], maxRefs: 4, i2i: true } });
const clone = (v) => JSON.parse(JSON.stringify(v));
const ROWS = [['白底主图', '白色背景主图', ''], ['手持场景', '窗边手持场景', ''], ['釉面细节', '微距釉面细节', '']];
function makeDoc(opts = {}) {
  const tableNode = {
    id: 't1', kind: 'table', x: 0, y: 0, w: 500, h: 320, text: '咖啡杯系列',
    data: {
      table: { kind: 'table', version: 1, title: '咖啡杯系列', columns: ['图片名称', '提示词', '首帧'], roles: ['label', 'prompt', 'first'], rows: ROWS.map((r) => r.slice()), rowIds: ['row-e1', 'row-e2', 'row-e3'], sourceId: 'src' },
      gen: { title: '咖啡杯系列', prompt: '', params: {}, hist: [], hi: 0, order: ['e1'] },
    },
  };
  const gen = model.withGen({ id: 'g1', kind: 'image', x: 0, y: 0, w: 240, h: 240, text: '' }, { title: '图片', prompt: '', params: { ...model.defaultParams('image', SPEC), model: SPEC.id }, hist: [], hi: 0, order: [] });
  if (opts.batch) gen.data = { ...gen.data, batch: opts.batch };
  return { nodes: [tableNode, gen], edges: [{ id: 'e1', from: 't1', to: 'g1' }], comments: [] };
}
function makeStore(doc, backend) {
  const st = new storeMod.CanvasStore(backend, 'canvas-' + Math.random().toString(36).slice(2), '测试');
  st.set({ doc: clone(doc), loaded: true, models: [SPEC] });
  return st;
}
function makeBackend(handler) {
  const calls = { generate: [] };
  const backend = {
    kind: 'bridge', available: () => true,
    listModels: async () => [SPEC],
    loadDoc: async () => ({ doc: makeDoc(), version: 1, source: 'bridge' }),
    saveDoc: async (_c, _d, version) => ({ ok: true, version: (version || 0) + 1 }),
    generate: async (req, onEvent, signal) => {
      calls.generate.push(req);
      if (handler) return handler(req, onEvent, signal);
      onEvent({ type: 'started', runId: 'task-' + calls.generate.length });
      return { outputs: [{ url: '/output/row1.png', w: 512, h: 512, meta: { runId: 'task-' + calls.generate.length } }] };
    },
    editImage: async () => { throw new Error('不该走 editImage'); },
    importAsset: async (_c, url) => url,
    importRemote: async (_c, _u, label) => '/assets/output/' + label,
    listCanvasTasks: async () => [],
    resumeTask: async () => [],
    cancelTask: async () => undefined,
  };
  return { backend, calls };
}

(async () => {
  console.log('[1] 下游 manual/selected 行身份对不上：拒绝静默按新行号跑，不发请求、不清 journal');
  {
    const doc = makeDoc();
    const oldJournal = { runId: 'old-run', rows: [{ row: 2, status: 'failed', error: '旧失败' }] };
    doc.nodes.find((n) => n.id === 'g1').data.batch = { settings: { manual: true, selected: [1], selectedRowIds: ['row-OLD'], selectedTableId: 't1' }, journal: oldJournal };
    const b = makeBackend();
    const st = makeStore(doc, b.backend);
    const toasts = [];
    const origToast = st.toast.bind(st);
    st.toast = (html) => { toasts.push(String(html)); return origToast(html); };
    const ok = await engine.runTableBatch(st, 'g1');
    assert.equal(ok, false, '范围无法确认时返回 false');
    assert.equal(b.calls.generate.length, 0, '不发任何生成请求');
    assert.deepEqual(table.batchOf(st.node('g1')).journal, oldJournal, '旧 journal 原样保留');
    assert.ok(toasts.some((x) => /重新核对/.test(x) && /运行记录保留/.test(x)), 'toast 说明重新核对且保留记录');
  }

  console.log('[2] 运行中删首行：迟到结果不回填到新行；结果节点保留、原身份不匹配不再映射');
  {
    const doc = makeDoc({ batch: { settings: { manual: true, selected: [1], concurrency: 1, startRow: 1, failure: 'continue' }, journal: null } });
    let release;
    let startedResolve;
    const started = new Promise((r) => { startedResolve = r; });
    const b = makeBackend(async (req, onEvent, signal) => {
      onEvent({ type: 'started', runId: 'task-late' });
      startedResolve();
      await new Promise((r) => { release = r; });
      return { outputs: [{ url: '/output/late-row1.png', w: 512, h: 512, meta: { runId: 'task-late' } }] };
    });
    const st = makeStore(doc, b.backend);
    const runPromise = engine.runTableBatch(st, 'g1');
    await started;
    // 模拟另一处 / 撤销造成的结构变化：删除首行（rowIds 同步移位）
    st.updateNode('t1', (n) => {
      const t = table.tableOf(n);
      return table.withTable(n, { ...t, rows: t.rows.slice(1), rowIds: t.rowIds.slice(1) });
    });
    release();
    const ok = await runPromise;
    assert.equal(ok, true, '已提交的一行成功完成，不改变计费 / 续跑结果');
    assert.equal(b.calls.generate.length, 1, '只发过 1 次请求，迟到结果不触发补发 / 重跑');
    const t = table.tableOf(st.node('t1'));
    assert.equal(t.rows[0][0], '手持场景', '表格首行已是新记录');
    assert.equal(t.rows[0][2], '', '迟到结果没有回填到新第 1 行');
    const resultNodes = st.state.doc.nodes.filter((n) => n.data && n.data.batchOf === 'g1');
    assert.equal(resultNodes.length, 1, '原结果节点保留');
    assert.equal(resultNodes[0].data.gen.hist[0].url, '/output/late-row1.png', '结果仍保留在原结果节点');
    assert.equal(resultNodes[0].data.tableRowId, 'row-e1', '结果节点保留原行身份');
    const jrow = table.batchOf(st.node('g1')).journal.rows.find((r) => r.row === 1);
    assert.equal(jrow.status, 'completed', '已提交任务按完成收尾，不白费积分');
    assert.ok(/表格结构已变化/.test(jrow.warn || ''), 'journal 记明未回填原因');
    const sources = workflow.resultSourcesOf(st.state.doc, 't1');
    assert.ok(sources.every((s) => !s.rows.has(1)), '原行身份与当前第 1 行不符，不再逐行映射');
  }

  console.log('\n[PASS] 返工引擎回归：结构变化保护与下游范围核对');
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
