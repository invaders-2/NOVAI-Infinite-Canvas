#!/usr/bin/env node
/* clampThinkLevel 必须和后端 server/protocols/thinking.py::_clamp_level_to_model 同一套收敛规则：
   请求档位不在模型支持集合里时，按 canonical 秩 low<mid<high<xhigh<max 取距离最近的；距离相同取更低档；
   秩认不出（未知档位）返回空串；空串 / 没选过仍返回空串。 */
'use strict';
const path = require('path');
const assert = require('assert');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const root = path.join(__dirname, '..');

function load(entry) {
    const result = esbuild.buildSync({ entryPoints: [path.join(root, entry)], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
    const module = { exports: {} };
    new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, require);
    return module.exports;
}

const model = load('novai-canvas-ui/src/canvas/canvas-next/model.ts');
const clamp = model.clampThinkLevel;
assert.strictEqual(typeof clamp, 'function', 'model.ts 导出 clampThinkLevel');

// ---- 1. DeepSeek-V4.1：low/high/max（mid、xhigh 都没有独立档，收敛到最近的） ----
const deepseek = ['low', 'high', 'max'];
assert.strictEqual(clamp(deepseek, 'xhigh'), 'high', 'xhigh → high（到 high / max 都是 1 档，取更低档，不偷偷加价）');
assert.strictEqual(clamp(deepseek, 'mid'), 'low', 'mid → low（到 low / high 都是 1 档，取更低档，与后端一致）');
assert.strictEqual(clamp(deepseek, 'max'), 'max', '支持的档位原样保留');
assert.strictEqual(clamp(deepseek, 'low'), 'low', '支持的档位原样保留');

// ---- 2. gpt-5.4 五档：全部原样保留 ----
const gpt = ['low', 'mid', 'high', 'xhigh', 'max'];
for (const level of gpt) assert.strictEqual(clamp(gpt, level), level, '五档模型的 ' + level + ' 不被改');

// ---- 3. 只有一档：收敛到那一档 ----
assert.strictEqual(clamp(['high'], 'low'), 'high', '只有 high 时 low → high');

// ---- 4. 未知档位：返回空串，不能当成第一档 ----
assert.strictEqual(clamp(deepseek, 'medium'), '', '未知档位 medium → 空串（后端 _clamp_level_to_model 同口径）');
assert.strictEqual(clamp(gpt, 'bogus'), '', '未知档位 bogus → 空串');

// ---- 5. 空串 / 空 levels：都返回空串 ----
assert.strictEqual(clamp(deepseek, ''), '', '没选过（空串）→ 空串');
assert.strictEqual(clamp(deepseek, '   '), '', '空白串等同没选过');
assert.strictEqual(clamp([], 'high'), '', 'levels 为空 → 空串');
assert.strictEqual(clamp([], ''), '', 'levels 为空 + 空串 → 空串');

// ---- 6. levels 里认不出的值跳过，只按能比较的秩算 ----
assert.strictEqual(clamp(['bogus', 'low'], 'max'), 'low', '认不出的档位跳过，剩下的按秩取最近的');

console.log('[PASS] clampThinkLevel 与后端 _clamp_level_to_model 同规则：按秩取最近 / 同距取低 / 未知档位返回空串');
