#!/usr/bin/env node
/*
 * 退回旧版引擎要看得见：
 *   · engine_fallback 事件 → 完成行下面一行灰字「这次用的是旧版助手：<原因>」，原因不含 Codex；
 *   · 设置页「画布助手 · 模型」下面一行引擎状态（新引擎 / 旧版 + 原因），数据源 /api/agent/engine/status。
 * 跑法：node tests/test_agent_engine_fallback_ui.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { pathToFileURL } = require('url');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

function load(entry) {
    const result = esbuild.buildSync({ entryPoints: [path.join(root, entry)], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
    const module = { exports: {} };
    new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, require);
    return module.exports;
}

async function main() {
    // ---- 1. 事件 → 中文原因（只认 reason 代码，不展示 detail） ----
    const task = load('novai-canvas-ui/src/canvas/canvas-next/agent/task.ts');
    const snap = (events) => ({ events, status: 'SUCCEEDED', artifacts: [] });
    const fallback = (reason, detail) => snap([{ eventType: 'engine_fallback', safePayload: { requested: 'codex', engine: 'legacy', reason, detail } }]);

    const found = task.taskEngineFallback(fallback('codex_not_found', '找不到 codex 可执行文件'));
    assert.deepStrictEqual(found, { reason: 'codex_not_found', text: '缺少新版助手组件' }, 'reason 代码映射成中文');
    assert.ok(!/Codex/i.test(found.text), '完成行灰字里不能出现 Codex');

    for (const reason of ['no_model', 'local_token_missing', 'codex_handshake_failed', 'codex_spawn_failed', 'forced_legacy']) {
        const text = task.taskEngineFallback(fallback(reason, 'detail 里有 codex 也不能带出来')).text;
        assert.ok(!/Codex/i.test(text), reason + ' 的文案不能出现 Codex');
        assert.ok(text.length > 0, reason + ' 要有中文原因');
    }
    assert.strictEqual(task.taskEngineFallback(fallback('unknown_reason', 'x')).text, '新版助手暂时不可用', '未知 reason 用兜底文案');
    assert.strictEqual(task.taskEngineFallback(snap([{ eventType: 'done', safePayload: { status: 'ok' } }])), null, '没有 engine_fallback → null');

    // ---- 2. 面板把回退挂到消息上，并在完成行下面渲染 ----
    const panel = read('novai-canvas-ui/src/canvas/tapnow/AgentPanel.tsx');
    assert.ok(panel.includes('taskEngineFallback(snapshot)'), '快照里读 engine_fallback');
    assert.ok(panel.includes('engineFallback: engineFallback || m.task?.engineFallback'), '回退信息跨快照保留');
    assert.ok(panel.includes('这次用的是旧版助手：'), '完成行下面文案');
    assert.ok(panel.includes('data-engine-fallback'), '完成行灰字有可定位标记');
    const stateSrc = read('novai-canvas-ui/src/canvas/canvas-next/agent/state.ts');
    assert.ok(stateSrc.includes('engineFallback?: import("./task").TaskEngineFallback'), 'AgentMsg.task 有 engineFallback');

    const css = read('novai-canvas-ui/src/canvas/tapnow/agent-panel-v2.css');
    const noteRule = (css.match(/\.ap2-done-note[^{}]*\{[^}]*\}/) || [''])[0];
    assert.ok(noteRule.includes('color: var(--fg3)'), '灰字用 --fg3');
    assert.ok(!/border/.test(noteRule), '灰字行不画边框 / 发丝线');

    // ---- 3. 设置页引擎状态：新引擎 / 旧版 + 原因 ----
    const engine = await import(pathToFileURL(path.join(root, 'web/src/shell/settings/engineStatus.js')).href);
    assert.deepStrictEqual(
        engine.engineStatusView({ requested: 'codex', codex: { available: true, reason: '' } }),
        { engine: 'codex', label: '新引擎', reason: '' },
        '可用时显示新引擎'
    );
    const legacy = engine.engineStatusView({ requested: 'codex', codex: { available: false, reason: 'codex_not_found' } });
    assert.strictEqual(legacy.label, '旧版', '不可用时显示旧版');
    assert.ok(legacy.reason.includes('缺少新版助手组件'), '旧版要带中文原因');
    assert.ok(!/Codex/i.test(legacy.reason), '原因里不能出现 Codex');
    const forced = engine.engineStatusView({ forced: 'legacy', requested: 'legacy', codex: { available: false, reason: 'forced_legacy' } });
    assert.strictEqual(forced.label, '旧版', '手动切旧版显示旧版');
    assert.ok(forced.reason.includes('切换'), '手动切旧版要说明是用户选择');
    assert.strictEqual(engine.engineStatusView(null).label, '旧版', '状态缺失时按旧版兜底');

    const settings = read('web/src/shell/settings/GeneralPanel.vue');
    assert.ok(settings.includes("'/api/agent/engine/status'"), '设置页拉引擎状态');
    assert.ok(settings.includes('engineStatusView'), '用统一映射');
    assert.ok(settings.includes('data-engine-state'), '引擎状态行有可定位标记');
    assert.ok(settings.includes('引擎：{{ engineState.label }}'), '渲染「引擎：新引擎 / 旧版」');
    assert.ok(settings.includes('engineState.reason'), '旧版原因跟着显示');
    assert.ok(settings.includes('engineState.value = null'), '接口失败静默');
    const statusCss = (settings.match(/\.engine-state\s*\{[^}]*\}/) || [''])[0];
    assert.ok(statusCss.includes('var(--ink-3)'), '引擎状态用灰色小字');
    assert.ok(!/border/.test(statusCss), '引擎状态不画边框 / 发丝线');

    console.log('[PASS] 引擎回退：完成行灰字 / 设置页引擎状态 / 原因中文且不含 Codex');
}

main().catch((error) => {
    console.error(error && error.stack ? error.stack : error);
    process.exit(1);
});
