#!/usr/bin/env node
/* 画布助手的「模型强度」入口（2026-12-11）：
   1. 入口只在当前模型多于 1 档时出现（thinkEntryAvailable）；
   2. 换模型按 clampThinkLevel 收敛，并按模型记住上次选择（localStorage，读写都有 try/catch）；
   3. 发起 / 重生成助手运行时把 thinkLevel 带进请求，桥接到 task/run 与 task/regenerate；
   4. 文案不出现 Codex。 */
'use strict';
const path = require('path');
const assert = require('assert');
const fs = require('fs');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

function load(entry) {
    const result = esbuild.buildSync({ entryPoints: [path.join(root, entry)], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
    const module = { exports: {} };
    new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, require);
    return module.exports;
}

const model = load('novai-canvas-ui/src/canvas/canvas-next/model.ts');
const panel = read('novai-canvas-ui/src/canvas/tapnow/AgentPanel.tsx');
const backend = read('novai-canvas-ui/src/novaiBackend.ts');
const bridge = read('novai-canvas-ui/src/novaiBridge.ts');
const types = read('novai-canvas-ui/src/canvas/canvas-next/backend/types.ts');

// ---- 1. 入口显示 / 隐藏 ----
assert.strictEqual(model.thinkEntryAvailable({ think: ['low'] }), false, '只有一档 = 没有选择，不给入口');
assert.strictEqual(model.thinkEntryAvailable({ think: ['low', 'high'] }), true, '两档给入口');
assert.strictEqual(model.thinkEntryAvailable({ think: [] }), false, '空档位不给入口');
assert.strictEqual(model.thinkEntryAvailable(null), false, '没有模型不给入口');
assert.ok(panel.includes('thinkEntryAvailable(activeModel)'), '入口条件用 thinkEntryAvailable');
assert.ok(panel.includes('id="aThinkLevel"'), '模型选择器旁有 #aThinkLevel 入口');
assert.ok(panel.includes('data-think-level={thinkLevel || "default"}'), '入口带当前档位（default = 默认）');
assert.ok(panel.includes('"think-pop"'), '弹层复用 think-pop 磨砂玻璃版式');
assert.ok(panel.includes('<EffortSlider levels={thinkLevels} value={thinkLevel} onChange={setThinkLevel} />'), '弹层复用 EffortSlider（同一套低/中/高/极高/Max）');

// ---- 2. 按模型记忆（localStorage，坏数据一律当没有） ----
const fake = (initial) => {
    const map = new Map(Object.entries(initial || {}));
    return { getItem: (key) => (map.has(key) ? map.get(key) : null), setItem: (key, value) => { map.set(key, String(value)); } };
};
assert.strictEqual(typeof model.readThinkByModel, 'function', 'model.ts 导出 readThinkByModel');
assert.strictEqual(typeof model.rememberThinkLevel, 'function', 'model.ts 导出 rememberThinkLevel');
assert.strictEqual(typeof model.rememberedThinkLevel, 'function', 'model.ts 导出 rememberedThinkLevel');
const store = fake();
assert.deepStrictEqual(model.readThinkByModel(store), {}, '没记录 = 空');
model.rememberThinkLevel('apimart::gpt-6.2-sol', 'high', store);
assert.strictEqual(model.rememberedThinkLevel('apimart::gpt-6.2-sol', store), 'high', '记下这个模型的档位');
model.rememberThinkLevel('apimart::glm-5.3', 'max', store);
assert.strictEqual(model.rememberedThinkLevel('apimart::glm-5.3', store), 'max', '不同模型各记各的');
assert.strictEqual(model.rememberedThinkLevel('apimart::other', store), undefined, '没选过的模型 = undefined（区别于明确选默认）');
model.rememberThinkLevel('apimart::other', '', store);
assert.strictEqual(model.rememberedThinkLevel('apimart::other', store), '', '明确选「默认」也写一条空串，换回来不会吃旧值');
model.rememberThinkLevel('apimart::gpt-6.2-sol', 'bogus', store);
assert.strictEqual(model.rememberedThinkLevel('apimart::gpt-6.2-sol', store), '', '非法档位收敛成默认，不把脏值写回请求');
const badJson = fake({ [model.THINK_BY_MODEL_KEY]: '{oops' });
assert.deepStrictEqual(model.readThinkByModel(badJson), {}, '坏 JSON 当没有记录');
const badShape = fake({ [model.THINK_BY_MODEL_KEY]: '["low"]' });
assert.deepStrictEqual(model.readThinkByModel(badShape), {}, '不是对象当没有记录');
const mixed = fake({ [model.THINK_BY_MODEL_KEY]: JSON.stringify({ a: 'high', b: 'bogus', c: '', d: 5 }) });
assert.deepStrictEqual(model.readThinkByModel(mixed), { a: 'high', c: '' }, '只留合法档位与明确默认');
assert.ok(panel.includes('localStorage.setItem("canvas-next:agent:think"') && panel.includes('localStorage.removeItem("canvas-next:agent:think")'), '旧全局键保留（兼容 / 首次迁移）');
assert.ok(panel.includes('rememberThinkLevel(owner, level)'), '选择后写到当前模型名下');
assert.ok(panel.includes('rememberedThinkLevel(activeModelId)'), '换模型时读这个模型的记录');
assert.ok(panel.includes('legacyThinkPending.current'), '旧全局值只做首次种子，不覆盖按模型记录');

// ---- 3. 换模型收敛 ----
assert.strictEqual(model.clampThinkLevel(['low', 'high', 'max'], 'max'), 'max', '支持就原样保留');
assert.strictEqual(model.clampThinkLevel(['low', 'mid', 'high'], 'max'), 'high', 'max 不在新模型集合 → 收敛到 high');
assert.strictEqual(model.clampThinkLevel([], 'high'), '', '新模型不支持 → 清空（不传）');

// ---- 4. 请求带 think_level ----
assert.ok(panel.includes('thinkLevel: thinkLevel || undefined'), 'runAgentTask 的 context 带 thinkLevel');
assert.ok(backend.includes('thinkLevel: req.thinkLevel || ""'), '重生成桥接带 thinkLevel');
assert.ok(types.includes('thinkLevel?: string') && types.includes('AgentRegenerateRequest'), '重生成请求类型有 thinkLevel');
assert.ok(bridge.includes('think_level: String(context.thinkLevel || "")'), 'task/run 转成 think_level');
assert.ok(bridge.includes('think_level: String(payload.thinkLevel || "")'), 'task/regenerate 转成 think_level');

// ---- 5. 面向用户文案不出现 Codex ----
const pillStart = panel.indexOf('id="aThinkLevel"');
const pill = pillStart >= 0 ? panel.slice(pillStart - 400, pillStart + 900) : '';
assert.ok(pill && !/Codex/i.test(pill), '入口文案不出现 Codex');
assert.ok(pill.includes('模型强度') && pill.includes('默认'), '入口文案是「模型强度 / 默认」');

console.log('[PASS] 助手模型强度：入口只在 >1 档显示 + 按模型记忆（坏数据容错）+ 换模型收敛 + task/run 与 task/regenerate 带 think_level + 文案无 Codex');
