#!/usr/bin/env node
/* 第三十四轮：模型失败提示（结构化的 model_health + 气泡折叠原文）。
   1) task.ts：done.model_health / done.error_detail 的解析（有 → 结构化，无 → null / 空串）；
   2) AgentPanel 源码契约：提示读 m.modelHealth.capability，不再读 m.error；
      有一键切换、有折叠区、文案里没有 Codex / HTTP 码；
   3) task.ts 的失败正文只用人话，原始报文只进折叠区。 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

function load(entry) {
    const result = esbuild.buildSync({ entryPoints: [path.join(root, entry)], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
    const module = { exports: {} };
    new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, require);
    return module.exports;
}

const task = load('novai-canvas-ui/src/canvas/canvas-next/agent/task.ts');

const snapshot = (done) => ({ events: [{ eventType: 'done', safePayload: done }], status: 'FAILED', artifacts: [] });

// ---- 1. 结构化解析 ----
const withHealth = task.taskModelHealth(snapshot({
    status: 'failed',
    message: '这一轮没跑通：gpt-5.6-sol 和助手用的参数不兼容。',
    model_health: {
        model: 'apimart::gpt-5.6-sol', capability: true,
        reason: '上游说这个模型和助手用的参数不兼容', reason_short: '参数不兼容',
        suggestion: { id: 'apimart::gpt-5.4', model: 'gpt-5.4' },
        message: 'gpt-5.6-sol 这次和助手用的参数对不上，被上游挡回来了。',
    },
    error_detail: 'HTTP 400 Function tools with reasoning_effort are not supported',
}));
assert.strictEqual(withHealth.capability, true, 'capability 要读出来');
assert.strictEqual(withHealth.model, 'apimart::gpt-5.6-sol');
assert.strictEqual(withHealth.reasonShort, '参数不兼容');
assert.strictEqual(withHealth.suggestion.id, 'apimart::gpt-5.4');
assert.strictEqual(withHealth.suggestion.model, 'gpt-5.4');
assert.ok(!/Codex|400/.test(withHealth.message), '给用户的句子不能带 Codex / HTTP 码');

const noHealth = task.taskModelHealth(snapshot({ status: 'failed', message: '这一轮没跑通：网络或上游不太稳定，稍后再试一次。' }));
assert.strictEqual(noHealth, null, '没有 model_health 就是 null（老后端不崩）');

const detail = task.taskErrorDetail(snapshot({ status: 'failed', error_detail: 'HTTP 503 upstream boom' }));
assert.strictEqual(detail, 'HTTP 503 upstream boom', '折叠区原文要读出来');
assert.strictEqual(task.taskErrorDetail(snapshot({ status: 'failed' })), '', '没有原文就是空串');

// ---- 2. AgentPanel 源码契约 ----
const panel = read('novai-canvas-ui/src/canvas/tapnow/AgentPanel.tsx');
const css = read('novai-canvas-ui/src/canvas/tapnow/agent-panel-v2.css');

assert.ok(panel.includes('const health = last?.modelHealth;'), '提示读结构化字段，不再猜文本');
assert.ok(!panel.includes('!last.error'), '不再用 m.error 当条件（引擎级失败没有这个字段）');
assert.ok(panel.includes('health?.capability') || panel.includes('health.capability'), '只在能力类失败时提示');
assert.ok(panel.includes('建议先换'), '提示里有「建议先换 X」');
assert.ok(panel.includes('() => chooseModel(target)'), '提示的按钮能一键换成建议的模型（点了就切，不用自己找）');
assert.ok(panel.includes('ErrorDetailBlock'), '气泡里有折叠组件');
assert.ok(panel.includes('<summary>查看详细信息</summary>'), '折叠入口文案是「查看详细信息」');
assert.ok(panel.includes('{m.errorDetail ? <ErrorDetailBlock'), '只有带原文时才渲染折叠区');
assert.ok(panel.includes('taskModelHealth(snapshot)') && panel.includes('taskErrorDetail(snapshot)'), '两个结构化字段都接到消息上');
assert.ok(css.includes('.ap2-errdetail') && css.includes('.ap2-errdetail > summary'), '折叠区有自己的样式');

// ---- 3. 文案洁癖：新增的提示文案里不能出现 Codex / HTTP ----
const toastBlock = panel.slice(panel.indexOf('const failToasted'), panel.indexOf('const thinkLevels'));
assert.ok(!/Codex/.test(toastBlock), '提示里不出现 Codex');
assert.ok(!/HTTP \d/.test(toastBlock), '提示里不出现 HTTP 码');
assert.ok(!/error_detail/.test(toastBlock), '提示不解析原文');

console.log('[PASS] 第三十四轮：model_health 解析 / 提示契约 / 气泡折叠（3 组）');

// ---- 4. 第三十五轮：旧存档折叠 + 存档结构还原（failureText.ts，纯函数）----
const failureText = load('novai-canvas-ui/src/canvas/canvas-next/agent/failureText.ts');

const legacyRaw = 'NOVAI 运行失败：stream disconnected before completion: 上游接口错误（HTTP 400）：{"error": {"message": "Function tools with reasoning_effort are not supported"}}';
const legacy = failureText.legacyFailureText(legacyRaw);
assert.ok(legacy, '旧存档原文要识别成失败消息');
assert.strictEqual(legacy.sentence, '这一轮没跑通：模型或上游接口返回了错误（可以展开看详情）。', '旧消息用通用人话');
assert.strictEqual(legacy.detail, legacyRaw, '原文整段进折叠区');
assert.ok(!/HTTP|Codex|Function tools/.test(legacy.sentence), '人话里没有 HTTP / Codex / 原文');
assert.strictEqual(failureText.legacyFailureText('好的，我收到了。'), null, '正常回复不能被误判');
assert.strictEqual(failureText.legacyFailureText(''), null);

const archived = failureText.parseModelHealthRow({
    model: 'apimart::gpt-5.6-sol', capability: true, reason: '上游说这个模型和助手用的参数不兼容',
    reason_short: '参数不兼容', suggestion: { id: 'apimart::gpt-5.4', model: 'gpt-5.4' },
    message: 'gpt-5.6-sol 这次和助手用的参数对不上，直接被上游挡回来了',
});
assert.strictEqual(archived.capability, true);
assert.strictEqual(archived.suggestion.id, 'apimart::gpt-5.4');
assert.strictEqual(failureText.parseModelHealthRow(null), null);

const stateSrc = read('novai-canvas-ui/src/canvas/canvas-next/agent/state.ts');
assert.ok(stateSrc.includes('legacyFailureText(body)'), '历史消息加载时要把旧原文换成折叠');
assert.ok(stateSrc.includes('parseModelHealthRow(raw.model_health)'), '历史消息要还原 model_health');
assert.ok(stateSrc.includes('msg.errorDetail = folded'), '历史消息要带折叠原文');

console.log('[PASS] 第三十五轮：旧存档折叠 / 存档结构还原（4 组）');


// ---- 5. 第三十六轮：能力类失败的气泡正文一律用 model_health.message（不能再显示网络类文案）----
const health36 = task.parseModelHealthRow({
    model: 'apimart::gpt-5.6-sol', capability: true,
    reason: '上游说这个模型和助手用的参数不兼容', reason_short: '参数不兼容',
    suggestion: { id: 'apimart::gpt-5.4', model: 'gpt-5.4' },
    message: 'gpt-5.6-sol 这次和助手用的参数对不上，直接被上游挡回来了',
});
const networkFallback = '这一轮没跑通：网络或上游不太稳定，稍后再试一次。';
const rawFallback = 'NOVAI 运行失败：stream disconnected before completion: 上游接口错误（HTTP 400）';
assert.strictEqual(
    task.failureBodyText(health36, networkFallback),
    'gpt-5.6-sol 这次和助手用的参数对不上，直接被上游挡回来了',
    '有 model_health 时气泡用后端那句人话，不用兜底文本'
);
assert.strictEqual(task.failureBodyText(health36, rawFallback), health36.message, '原文里带 stream disconnected 也不能改文案');
assert.strictEqual(task.failureBodyText(null, networkFallback), networkFallback, '没有 model_health 才用兜底');
assert.strictEqual(task.failureBodyText({ ...health36, capability: false }, networkFallback), networkFallback,
    '非能力类（capability=false）不进能力类文案');

const panelSrc36 = read('novai-canvas-ui/src/canvas/tapnow/AgentPanel.tsx');
assert.ok(panelSrc36.includes('failureBodyText(health,'), '面板的正文要经过 failureBodyText 统一');
assert.ok(!panelSrc36.includes('health?.capability && health.message ? health.message : ""'),
    '不再各写一份能力类判断');

// 刷新后不重放提示：只对挂载之后产生的消息弹
assert.ok(panelSrc36.includes('mountedAt'), '用挂载时间挡住历史消息的提示重放');
assert.ok(/Number\(last\.at\) < mountedAt\.current - 3000/.test(panelSrc36), '历史消息（早于挂载）不弹提示');

console.log('[PASS] 第三十六轮：能力类文案统一 / 不重放历史提示（3 组）');

