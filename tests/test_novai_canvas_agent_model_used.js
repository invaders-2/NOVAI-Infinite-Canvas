#!/usr/bin/env node
/* 自动选模型：done 事件带的 model / model_route 要能读到，并在完成行里说出「自动选模型 · xxx」；
   设置页要有「画布助手 · 模型」卡（自动选模型开关 + 强模型下拉，GET/PUT /api/agent/model-route）。 */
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

// ---- 1. taskModelUsed：只读最后一条 done 的 model / model_route ----
const task = load('novai-canvas-ui/src/canvas/canvas-next/agent/task.ts');
const snap = (events) => ({ events, status: 'SUCCEEDED', artifacts: [] });
const route = (tier, enabled) => ({ enabled, tier, score: 7, reason: '任务要拆多步', model: 'apimart::gpt-5.4' });

assert.deepStrictEqual(
    task.taskModelUsed(snap([{ eventType: 'done', safePayload: { model: 'apimart::gpt-5.4', model_route: route('strong', true) } }])),
    { model: 'apimart::gpt-5.4', auto: true, tier: 'strong' },
    '自动档用了强模型：model / auto / tier 都读出来'
);
assert.strictEqual(task.taskModelUsed(snap([{ eventType: 'done', safePayload: { model: 'apimart::deepseek-v4', model_route: route('cheap', true) } }])).tier, 'cheap', '便宜档 tier = cheap');
assert.strictEqual(task.taskModelUsed(snap([{ eventType: 'done', safePayload: { model: 'apimart::gpt-5.4', model_route: route('strong', false) } }])).auto, false, 'model_route.enabled=false 不算自动档');
assert.deepStrictEqual(
    task.taskModelUsed(snap([{ eventType: 'done', safePayload: { model: 'apimart::gpt-5.4' } }])),
    { model: 'apimart::gpt-5.4', auto: false, tier: '' },
    '只带 model（手动选的模型）：auto=false、tier 空'
);
assert.deepStrictEqual(
    task.taskModelUsed(snap([{ eventType: 'done', payload: { model: 'apimart::gpt-5.4', model_route: route('cheap', true) } }])),
    { model: 'apimart::gpt-5.4', auto: true, tier: 'cheap' },
    '老服务端只给 payload 时也能读'
);
assert.strictEqual(task.taskModelUsed(snap([{ eventType: 'message', safePayload: { model: 'x::y' } }])), null, '没有 done 事件 → null');
assert.deepStrictEqual(
    task.taskModelUsed(snap([{ eventType: 'done', safePayload: { model_route: route('cheap', true) } }])),
    { model: 'apimart::gpt-5.4', auto: true, tier: 'cheap' },
    '只带 model_route 时用 route.model 兜底，完成行不会只剩「自动选模型 ·」'
);
assert.strictEqual(task.taskModelUsed(snap([{ eventType: 'done', safePayload: { text: '完了' } }])), null, 'done 里没有 model / model_route → null');
assert.strictEqual(task.taskModelUsed(snap([])), null, '空快照 → null');
assert.strictEqual(
    task.taskModelUsed(snap([{ eventType: 'done', safePayload: { model: 'a::first' } }, { eventType: 'done', safePayload: { model: 'a::second' } }])).model,
    'a::second',
    '取最后一条 done（多轮以收尾那次为准）'
);

// ---- 2. 短名：provider::model 取 model 段，过长截断 ----
assert.strictEqual(task.modelShortName('apimart::gpt-5.4'), 'gpt-5.4', 'provider::model 只留 model');
assert.strictEqual(task.modelShortName('openai::vendor/model-x'), 'model-x', 'model 段里再取 / 之后最后一段');
assert.strictEqual(task.modelShortName(''), '', '空串不炸');
const longName = 'a'.repeat(40);
assert.strictEqual(task.modelShortName('p::' + longName), 'a'.repeat(23) + '…', '过长截断到 24 字符');
assert.ok(task.modelShortName('p::' + longName).length === 24, '截断后正好 24 字符');

// ---- 3. 源码契约：快照合并写入 modelUsed，完成行说出来 ----
const taskSrc = read('novai-canvas-ui/src/canvas/canvas-next/agent/task.ts');
assert.ok(taskSrc.includes('export function taskModelUsed'), 'task.ts 有 taskModelUsed');
assert.ok(taskSrc.includes('export function modelShortName'), 'task.ts 有 modelShortName');
assert.ok(taskSrc.includes('payload.model_route') && taskSrc.includes('payload.model'), '读 done 的 model 与 model_route');
assert.ok(taskSrc.includes('eventType || "") !== "done"'), '只看 done 事件');

const stateSrc = read('novai-canvas-ui/src/canvas/canvas-next/agent/state.ts');
assert.ok(stateSrc.includes('modelUsed?:'), 'AgentMsg 有可选 modelUsed');

const panel = read('novai-canvas-ui/src/canvas/tapnow/AgentPanel.tsx');
assert.ok(panel.includes('framePatch(m, { modelUsed: taskModelUsed(snapshot)'), '快照合并时带上 modelUsed');
assert.ok(panel.includes('m.modelUsed?.auto'), '完成行只在自动档时显示');
assert.ok(panel.includes('自动选模型 · '), '完成行文案「自动选模型 · xxx」');
assert.ok(panel.includes('modelShortName(m.modelUsed.model)'), '完成行用短名');
assert.ok(panel.includes('"（强）"'), '强档加「（强）」，弱档不加');

// ---- 4. 设置页：自动选模型 / 强模型 / 两个接口 ----
const settings = read('web/src/shell/settings/GeneralPanel.vue');
assert.ok(settings.includes('画布助手 · 模型'), '设置页有「画布助手 · 模型」卡');
assert.ok(settings.includes('自动选模型'), '有「自动选模型」开关');
assert.ok(settings.includes('强模型'), '有「强模型」下拉');
assert.ok(settings.includes("'/api/agent/model-route'"), '走固定接口路径');
assert.ok(settings.includes("method: 'PUT'"), '变更即 PUT');
assert.ok(settings.includes('不指定（用默认模型）'), '空选项文案');
assert.ok(settings.includes('NvSwitch') && settings.includes('SetCard') && settings.includes('SetRow'), '复用现有设置组件');
assert.ok(!/积分|价格|\$/.test(settings.slice(settings.indexOf('画布助手 · 模型'), settings.indexOf('画布助手联网'))), '模型卡里不加积分 / 价格提示');

console.log('[PASS] 自动选模型：taskModelUsed / 短名 / 完成行文案 / 设置页开关与强模型下拉');
