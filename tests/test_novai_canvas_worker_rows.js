#!/usr/bin/env node
/*
 * 多 agent（worker 事件）行的回归：状态 / 最近一次动作 / 已用时 / 长时间没新动作的提示 / 全部完成收成一行摘要。
 *
 * 数据不是编的：tests/fixtures/agent_workers/parallel.json 与 done.json 是**真实后端派活**跑出来的
 * /api/agent/runs/{id}/snapshot 原文（tests/test_agent_multi_agent_p1.py 同一套假引擎 + 真实 dispatch，
 * 两个工人并行改两个节点；抓取脚本见 _verification/worker_rows/README.md）。
 * 这里把它按前端的真实路径跑一遍：taskWorkers(snapshot) → buildWorkerViews / summarizeWorkers。
 *
 *   node tests/test_novai_canvas_worker_rows.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const root = path.join(__dirname, '..');

function load(entry) {
    const result = esbuild.buildSync({
        entryPoints: [path.join(root, entry)], bundle: true, platform: 'node',
        format: 'cjs', write: false, logLevel: 'silent',
    });
    const module = { exports: {} };
    new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, require);
    return module.exports;
}

const task = load('novai-canvas-ui/src/canvas/canvas-next/agent/task.ts');
const rows = load('novai-canvas-ui/src/canvas/tapnow/workerRows.ts');
const panel = fs.readFileSync(path.join(root, 'novai-canvas-ui/src/canvas/tapnow/AgentPanel.tsx'), 'utf8');
const css = fs.readFileSync(path.join(root, 'novai-canvas-ui/src/canvas/tapnow/agent-panel-v2.css'), 'utf8');

const parallel = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/agent_workers/parallel.json'), 'utf8'));
const done = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/agent_workers/done.json'), 'utf8'));

/* ---------- 1. 真实快照 → 每个 worker 一行（状态 + 最近动作 + 开工时间） ---------- */
{
    const list = task.taskWorkers(parallel);
    assert.strictEqual(list.length, 2, '两个工人必须出两行，不能并成一句');
    assert.deepStrictEqual(list.map((w) => w.status), ['running', 'queued'], '状态原样来自快照（running / queued）');
    assert.deepStrictEqual(list.map((w) => w.title), ['出主图 · 清晨', '写详情页 · 6 屏'], '每行带自己的任务标题');
    assert.strictEqual(list[0].line, '开始执行', '最近一次动作来自 worker 事件的 line');
    assert.ok(list[0].startedAt > 0, 'started_at 转成 epoch ms，用来算已用时');
    assert.strictEqual(list[0].endedAt, undefined, '还没结束就不能有 ended_at');
}

/* ---------- 2. 状态文字 / 是否还在跑 / 已用时 ---------- */
{
    const list = task.taskWorkers(parallel);
    const clock = new Map();
    const startedAt = list[0].startedAt;
    const now = startedAt + 30000;
    const views = rows.buildWorkerViews(list, clock, now);
    assert.strictEqual(views.length, 2);
    assert.strictEqual(views[0].statusText, '执行中', 'running → 执行中');
    assert.strictEqual(views[0].active, true);
    assert.strictEqual(views[1].statusText, '排队', 'queued → 排队');
    assert.strictEqual(views[1].statusKey, 'queued');
    assert.ok(views[0].elapsedMs >= 29000 && views[0].elapsedMs <= 31000, '已用时按 started_at 算：' + views[0].elapsedMs);
    assert.strictEqual(rows.formatSpan(views[0].elapsedMs), '0:30', '时长格式 m:ss');
    assert.strictEqual(rows.formatSpan(62 * 1000 + 3), '1:02');
    assert.strictEqual(rows.formatSpan(3723 * 1000), '1:02:03');
    assert.strictEqual(rows.formatSpan(-5), '0:00');
}

/* ---------- 3. 状态字典：等待 / 完成 / 失败 / 已停止 / 未知 ---------- */
{
    const map = (status) => rows.workerStatusOf(status);
    assert.deepStrictEqual([map('blocked').text, map('blocked').active], ['等待', true]);
    assert.deepStrictEqual([map('approval').text, map('approval').active], ['等待', true]);
    assert.deepStrictEqual([map('done').text, map('done').active], ['完成', false]);
    assert.deepStrictEqual([map('failed').text, map('failed').bad], ['失败', true]);
    assert.deepStrictEqual([map('cancelled').text, map('cancelled').active], ['已停止', false]);
    assert.deepStrictEqual([map('').text, map('').active], ['执行中', true], '状态缺失按「还在跑」算，不能误判成结束');
    assert.deepStrictEqual([map('weird').text, map('weird').active], ['执行中', true]);
}

/* ---------- 4. 长时间没有新动作 → 明说「仍在执行」，不动就一直是静默 ---------- */
{
    const list = task.taskWorkers(parallel);
    const clock = new Map();
    const t0 = list[0].startedAt + 1000;
    const first = rows.buildWorkerViews(list, clock, t0);
    assert.strictEqual(first[0].quiet, false, '刚拿到事件不该立刻报静默');
    const later = rows.buildWorkerViews(list, clock, t0 + rows.WORKER_QUIET_MS + 5000);
    assert.strictEqual(later[0].quiet, true, '超过阈值还没新事件 → quiet');
    assert.ok(later[0].quietMs >= rows.WORKER_QUIET_MS, '静默时长按签名没变的时间算');
    assert.strictEqual(rows.WORKER_QUIET_MS, 20000, '阈值 20 秒（写死在这里，改了就同步改断言）');
    // 签名一变（有新动作）→ 立刻退出静默，计时重来
    const moved = list.map((w, i) => (i === 0 ? { ...w, line: '正在执行：generate_image' } : w));
    const fresh = rows.buildWorkerViews(moved, clock, t0 + rows.WORKER_QUIET_MS + 5000);
    assert.strictEqual(fresh[0].quiet, false, '新动作一来就不该再显示静默');
    assert.strictEqual(fresh[0].line, '正在执行：generate_image');
    // 已经结束的 agent 不报静默
    const settled = rows.buildWorkerViews(
        list.map((w) => ({ ...w, status: 'done', endedAt: w.startedAt + 4000 })), clock, t0 + 60000);
    assert.strictEqual(settled.every((v) => !v.quiet), true, '结束的不报静默');
}

/* ---------- 5. 全部完成 → 一行摘要（失败单独计数、单独标红） ---------- */
{
    const list = task.taskWorkers(done);
    const clock = new Map();
    const views = rows.buildWorkerViews(list, clock, list[0].endedAt + 1000);
    const sum = rows.summarizeWorkers(views);
    assert.strictEqual(sum.settled, true, '两个都 done → 收成摘要');
    assert.strictEqual(sum.total, 2);
    assert.strictEqual(sum.done, 2);
    assert.strictEqual(sum.failed, 0);
    assert.strictEqual(sum.text, '2 个 agent 已完成');
    assert.ok(sum.elapsedMs > 0 && sum.elapsedMs < 5000, '摘要里的用时取这一批最长的一条：' + sum.elapsedMs);
    assert.ok(views.every((v) => v.statusText === '完成' && !v.active));

    // 一个完成一个失败：不并进「已完成」，失败单独数
    const mixed = rows.buildWorkerViews([
        { id: 'w1', title: '清晨主图', status: 'done', line: '工人完成', startedAt: 1000, endedAt: 6000 },
        { id: 'w2', title: '阴天主图', status: 'failed', line: '失败：上游超时', error: 'timeout', startedAt: 1000, endedAt: 9000 },
    ], new Map(), 20000);
    const bad = rows.summarizeWorkers(mixed);
    assert.strictEqual(bad.settled, true);
    assert.strictEqual(bad.failed, 1);
    assert.strictEqual(bad.done, 1);
    assert.strictEqual(bad.text, '1 个完成 · 1 个失败');
    assert.strictEqual(mixed[1].bad, true, '失败行要能单独标红');
    assert.strictEqual(mixed[1].statusText, '失败');

    // 全部失败 / 有停止的
    const allBad = rows.summarizeWorkers([
        { id: 'a', title: '', status: 'failed', line: '', active: false, bad: true, statusKey: 'failed', statusText: '失败', index: 1, elapsedMs: 0, quietMs: 0, quiet: false },
        { id: 'b', title: '', status: 'failed', line: '', active: false, bad: true, statusKey: 'failed', statusText: '失败', index: 2, elapsedMs: 0, quietMs: 0, quiet: false },
    ]);
    assert.strictEqual(allBad.text, '2 个 agent 失败');
    const stopped = rows.summarizeWorkers([
        { id: 'a', title: '', status: 'done', line: '', active: false, bad: false, statusKey: 'done', statusText: '完成', index: 1, elapsedMs: 0, quietMs: 0, quiet: false },
        { id: 'b', title: '', status: 'cancelled', line: '', active: false, bad: false, statusKey: 'stopped', statusText: '已停止', index: 2, elapsedMs: 0, quietMs: 0, quiet: false },
    ]);
    assert.strictEqual(stopped.text, '1 个完成 · 1 个已停止');
}

/* ---------- 6. 运行中摘要（还没收起来时也要说清几个在跑） ---------- */
{
    const list = task.taskWorkers(parallel);
    const views = rows.buildWorkerViews(list, new Map(), list[0].startedAt + 1000);
    const sum = rows.summarizeWorkers(views);
    assert.strictEqual(sum.settled, false);
    assert.strictEqual(sum.active, 2);
    assert.ok(/执行中/.test(sum.text) && /排队/.test(sum.text), '运行中摘要：' + sum.text);
}

/* ---------- 7. 组件接线：每秒推进 / 静默提示 / 完成后收起 ---------- */
{
    assert.ok(panel.includes('buildWorkerViews(workers, clock.current, now)'), 'WorkerRows 用纯函数算每一行');
    assert.ok(panel.includes('window.setInterval(() => tick((n) => n + 1), 1000)'), '有活跃 worker 时每秒重渲染（已用时 / 静默都在走）');
    assert.ok(panel.includes('if (!sum.active) return;'), '全部结束就停表，不空转');
    assert.ok(panel.includes('data-worker-quiet-hint'), '静默提示有稳定的 DOM 抓手');
    assert.ok(panel.includes('仍在执行 · '), '静默文案明说「仍在执行」');
    assert.ok(panel.includes('data-workers-sum'), '完成后的一行摘要可点开');
    assert.ok(panel.includes('sum.failed > 0'), '有失败默认展开');
    assert.ok(panel.includes('formatSpan(view.elapsedMs)'), '运行中显示已用时');
    assert.ok(!/if \(st === "done" \|\| st === "completed"/.test(panel), '旧的 stateOf 内联判定已经删掉，状态口径只剩一份');
    assert.ok(css.includes('.ap2-subagent-quiet'), '静默提示样式在位');
    assert.ok(css.includes('.ap2-subagent-elapsed'), '已用时样式在位');
}

console.log('test_novai_canvas_worker_rows: ok');
