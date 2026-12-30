#!/usr/bin/env node
'use strict';
/** 批量面板状态推导纯函数：五态、计数、范围、输入变更、操作按钮。 */
const path = require('path');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const root = path.join(__dirname, '..');
function load(entry) {
  const result = esbuild.buildSync({ entryPoints: [path.join(root, entry)], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
  const module = { exports: {} };
  new Function('module', 'exports', 'require', result.outputText || result.outputFiles[0].text)(module, module.exports, require);
  return module.exports;
}
const bs = load('novai-canvas-ui/src/canvas/canvas-next/batchState.ts');
let passed = 0; const fails = [];
const check = (name, ok, detail) => { if (ok) { passed += 1; console.log('PASS  ' + name); } else { fails.push(name); console.log('FAIL  ' + name + (detail === undefined ? '' : '  ' + JSON.stringify(detail))); } };
const row = (n, extra = {}) => ({ key: 's' + n, order: n, rowNumber: n, label: '镜头 ' + n, inScope: true, hasContent: true, hasHistory: false, historyStale: false, resultUrls: [], ...extra });
const base = { kind: 'image', scope: 'script', rows: [], total: 3, selected: 2, plannedImages: 2, perRowCandidates: 1, candidatesUniform: true, candidatesKnown: true, running: false };

// 1. 待生成：摘要严格按验收文案
{
  const rows = [row(1), row(2), row(3, { inScope: false })];
  const v = bs.deriveBatchView({ ...base, rows });
  check('待生成 phase', v.phase === 'pending' && v.phaseLabel === '待生成', v.phase);
  check('待生成摘要 = 分镜图片任务 · 已选 2/3 镜 · 每镜 1 张 · 计划 2 张', v.summary === '分镜图片任务 · 已选 2/3 镜 · 每镜 1 张 · 计划 2 张', v.summary);
  check('待生成行状态全部 pending', v.rows.every((r) => r.status === 'pending'));
  const acts = bs.batchActionsOf(v);
  check('待生成操作 = 生成所选', acts.length === 1 && acts[0].id === 'send', acts);
}
// 2. 通用表格 pending 摘要
{
  const rows = [row(1), row(2), row(3)];
  const v = bs.deriveBatchView({ ...base, scope: 'table', rows });
  check('通用表摘要 = 共 3 行 · 已选 2 行 · 计划 2 张', v.summary === '共 3 行 · 已选 2 行 · 计划 2 张', v.summary);
}
// 3. 生成中
{
  const rows = [row(1, { journalStatus: 'running', liveRunning: true }), row(2, { journalStatus: 'pending' }), row(3, { inScope: false })];
  const v = bs.deriveBatchView({ ...base, rows, running: true });
  check('生成中 phase', v.phase === 'running' && v.running === 1 && v.unexecuted === 1, v);
  check('生成中摘要 = 正在生成 · 已完成 0/2 · 失败 0', v.summary === '正在生成 · 已完成 0/2 · 失败 0', v.summary);
  check('生成中不给重复提交按钮', bs.batchActionsOf(v, { running: true }).every((a) => a.id !== 'send'));
  check('底层允许时可停止', bs.batchActionsOf(v, { running: true, canStop: true })[0]?.id === 'stop');
}
// 4. 部分完成：成功/失败/未执行分别计数
{
  const rows = [row(1, { journalStatus: 'completed', hasHistory: true, resultUrls: ['/a.png'] }), row(2, { journalStatus: 'failed', journalError: '模拟失败' }), row(3, { journalStatus: 'pending' })];
  const v = bs.deriveBatchView({ ...base, rows, rowsTotal: 3, selected: 3 });
  check('部分完成 phase', v.phase === 'partial' && v.completed === 1 && v.failed === 1 && v.unexecuted === 1, v);
  check('部分完成摘要', v.summary === '部分完成 · 成功 1 · 失败 1 · 未执行 1', v.summary);
  const acts = bs.batchActionsOf(v);
  check('部分完成默认只重试失败项 + 未执行单独续跑', acts.map((a) => a.id).join(',') === 'retry-failed,resume-unexecuted', acts);
}
// 5. 已完成
{
  const rows = [row(1, { journalStatus: 'completed', hasHistory: true, resultUrls: ['/a.png', '/b.png'] }), row(2, { journalStatus: 'completed', hasHistory: true, resultUrls: ['/c.png'], inScope: false })];
  const v = bs.deriveBatchView({ ...base, rows, selected: 1 });
  check('已完成 phase', v.phase === 'done', v.phase);
  check('已完成摘要 = 分镜结果 · 1/3 镜 · 共 2 张', v.summary === '分镜结果 · 1/3 镜 · 共 2 张', v.summary);
  check('已完成操作 = 重新生成', bs.batchActionsOf(v).map((a) => a.id).join(',') === 'rerun-all');
}
// 6. 输入已变更：旧结果保留，不假装新结果
{
  const rows = [row(1, { journalStatus: 'completed', hasHistory: true, historyStale: true, resultUrls: ['/old.png'] }), row(2, { journalStatus: 'completed', hasHistory: true, resultUrls: ['/new.png'] })];
  const v = bs.deriveBatchView({ ...base, rows });
  check('输入已变更 phase', v.phase === 'stale' && v.stale === 1 && v.completed === 1, v);
  check('输入已变更摘要含待更新与保留', v.summary.includes('输入已变更') && v.summary.includes('1 镜待更新') && v.summary.includes('上次结果保留'), v.summary);
  check('输入已变更操作只生成变更项', bs.batchActionsOf(v)[0]?.id === 'run-changed' && bs.batchActionsOf(v)[0]?.count === 1, bs.batchActionsOf(v));
  check('旧结果 url 仍可查看', v.rows[0].resultUrls.join(',') === '/old.png');
}
// 7. 刷新后残留 journal running 没有真实运行态 → 不当作生成中（可续跑）
{
  const rows = [row(1, { journalStatus: 'running', hasHistory: false }), row(2, { journalStatus: 'completed', hasHistory: true, resultUrls: ['/a.png'] })];
  const v = bs.deriveBatchView({ ...base, rows, running: false });
  check('残留 running 不当生成中', v.phase === 'partial' && v.running === 0 && v.rows[0].status === 'pending', { phase: v.phase, running: v.running, st: v.rows[0].status });
}
// 8. 全失败 = 部分完成
{
  const rows = [row(1, { journalStatus: 'failed' }), row(2, { journalStatus: 'failed' })];
  const v = bs.deriveBatchView({ ...base, rows });
  check('全失败归入部分完成', v.phase === 'partial' && v.completed === 0 && v.failed === 2 && v.unexecuted === 0, v.summary);
}
// 9. 未选行不参与计数
{
  const rows = [row(1, { journalStatus: 'completed', hasHistory: true, resultUrls: ['/a.png'] }), row(2, { journalStatus: 'failed', inScope: false }), row(3, { journalStatus: 'failed', inScope: false })];
  const v = bs.deriveBatchView({ ...base, rows, selected: 1 });
  check('未选行的失败不污染当前范围', v.failed === 0 && v.phase === 'done', { phase: v.phase, failed: v.failed });
}
// 10. 视频 / 通用表摘要
{
  const rows = [row(1), row(2, { inScope: false })];
  const v = bs.deriveBatchView({ ...base, kind: 'video', rows, total: 2, selected: 1 });
  check('视频待生成摘要', v.summary === '分镜视频任务 · 已选 1/2 镜 · 每镜 1 条', v.summary);
  const t = bs.deriveBatchView({ ...base, kind: 'image', scope: 'table', rows, total: 2, selected: 1, rowsSel: 1 });
  check('通用表摘要', t.summary === '共 2 行 · 已选 1 行 · 计划 2 张', t.summary);
}
console.log('');
console.log('[' + (fails.length ? 'FAIL' : 'PASS') + '] 批量面板状态推导：' + (fails.length ? fails.length + ' 条失败' : passed + ' 条全部通过'));
process.exit(fails.length ? 1 : 0);
