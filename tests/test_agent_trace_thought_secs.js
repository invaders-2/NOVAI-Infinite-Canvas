#!/usr/bin/env node
/*
 * 过程记录里一条 thought 的时长：
 *   1) 每条 thought 只按自己的秒数显示；拿不到就说「想了一下」，绝不回落成整轮总时长；
 *   2) 整轮总时长（16 分 37 秒）只留在顶部「已处理」摘要，不再传给 ReasonRow；
 *   3) live 行仍按本行 startedAt 计时（源码断言）；
 *   4) 历史 fallbackTrace 没有秒数，同样显示「想了一下」。
 *
 *   node tests/test_agent_trace_thought_secs.js
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');

const ROOT = path.join(__dirname, '..');
const TRACE_DATA = 'novai-canvas-ui/src/canvas/tapnow/thinking/traceData.ts';
const TRACE_VIEW = 'novai-canvas-ui/src/canvas/tapnow/AgentTraceV2.tsx';
const TOTAL_SECS = 16 * 60 + 37;

function loadTraceData() {
    const entry = path.join(os.tmpdir(), 'novai-agent-trace-secs-' + process.pid + '.ts');
    fs.writeFileSync(entry, 'export * as trace from ' + JSON.stringify(path.join(ROOT, TRACE_DATA)) + ';');
    try {
        const result = esbuild.buildSync({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
        const loaded = { exports: {} };
        new Function('module', 'exports', 'require', result.outputFiles[0].text)(loaded, loaded.exports, require);
        return loaded.exports.trace;
    } finally {
        fs.unlinkSync(entry);
    }
}

const trace = loadTraceData();
const thought = (text) => ({ eventType: 'thought', safePayload: { text, kind: 'thought' } });

// ── 1. 三条 thought 都没有自己的秒数：各显示「想了一下」，没有整轮时长 ──────
{
    const events = [thought('先看一下画布'), thought('再确认一下素材'), thought('最后核对生成参数')];
    const items = trace.traceFromTask({ taskId: 'trace-thought-secs', events, steps: [], live: false });
    const reasons = items.filter((item) => item.kind === 'reason');
    assert.equal(reasons.length, 3, '三条 thought 要出三行');
    for (const item of reasons) {
        assert.equal(item.secs, undefined, 'thought 行不能凭空得到秒数');
        assert.equal(trace.thoughtSecsLabel(item.secs), '想了一下', '没有本行秒数就显示「想了一下」');
    }
    const labels = reasons.map((item) => trace.thoughtSecsLabel(item.secs));
    assert.ok(!labels.some((label) => label.includes('分')), '不能出现「N 分」的整轮时长');
    assert.ok(!labels.some((label) => label.includes(String(TOTAL_SECS))), '不能出现整轮的秒数');
}

// ── 2. 接线（静态断言）：ReasonRow 不再接收整轮总时长，live 仍按本行计时 ────
{
    const viewSrc = fs.readFileSync(path.join(ROOT, TRACE_VIEW), 'utf8');
    assert.ok(!/secsFallback/.test(viewSrc), 'ReasonRow 不再有 secsFallback 这个回落口');
    const start = viewSrc.indexOf('<ReasonRow');
    const call = viewSrc.slice(start, viewSrc.indexOf('/>', start) + 2);
    assert.ok(start >= 0 && call.length > 2, '找得到 ReasonRow 调用处');
    assert.ok(!/view\.think\?\.secs/.test(call), '调用处不再把整轮时长传给 ReasonRow');
    assert.ok(/startedAt=\{startedAtOf\(key\)\}/.test(call), '仍按这一行的 startedAt 计时');
    const liveSecs = viewSrc.match(/const secs = live \? ([^;]+);/);
    assert.ok(liveSecs && liveSecs[1].includes('now - startedAt'), 'live 行继续按本行 startedAt 计时');
}

// ── 3. 只有本行 secs=16 分 37 秒的行才显示这个时长，同组没 secs 的行仍是「想了一下」 ──
{
    const rows = [
        { itemSecs: TOTAL_SECS, label: trace.thoughtSecsLabel(TOTAL_SECS) },
        { itemSecs: undefined, label: trace.thoughtSecsLabel(undefined) },
        { itemSecs: 0, label: trace.thoughtSecsLabel(0) },
    ];
    assert.equal(rows[0].label, '想了 16 分 37 秒', '本行真有 16 分 37 秒才显示这个时长');
    assert.equal(rows[1].label, '想了一下', '同一组里没 secs 的行不受影响');
    assert.equal(rows[2].label, '想了一下', 'secs=0 也不编数字');
    assert.equal(trace.thoughtSecsLabel(0.4), '想了一下', '不到半秒不硬凑');
}

// ── 4. 历史记录（fallbackTrace）没有秒数：同样只显示「想了一下」 ────────────
{
    const history = trace.fallbackTrace({ think: { lines: ['旧记录一', '旧记录二'] }, reasoning: '', tools: [] });
    const reasons = history.filter((item) => item.kind === 'reason');
    assert.equal(reasons.length, 2, '历史推理行都要出来');
    for (const item of reasons) {
        assert.equal(item.secs, undefined, '历史行没有秒数');
        assert.equal(trace.thoughtSecsLabel(item.secs), '想了一下');
    }
}

console.log('[agent-trace-thought-secs] 全部通过');
