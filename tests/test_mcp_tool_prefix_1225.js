#!/usr/bin/env node
/* MCP 改名后的工具名归一：新 shotpad_ 前缀、旧 novai_ 前缀与 mcp 命名空间都要归一成同一动作名。 */
'use strict';
const path = require('path');
const assert = require('assert');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const root = path.join(__dirname, '..');

const out = esbuild.buildSync({
  entryPoints: [path.join(root, 'novai-canvas-ui/src/canvas/canvas-next/agent/toolLabel.ts')],
  bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent',
});
const mod = { exports: {} };
new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require);
const { normalizeToolName, toolLabel, isToolToken } = mod.exports;

for (const name of ['mcp:shotpad/shotpad_create_node', 'mcp__shotpad__shotpad_create_node', 'shotpad_create_node']) {
  assert.strictEqual(normalizeToolName(name), 'create_node', name + ' 要归一到 create_node');
}
assert.strictEqual(normalizeToolName('mcp:novai/novai_create_node'), 'create_node', '旧 mcp:novai 命名空间继续兼容');
assert.strictEqual(normalizeToolName('novai_create_node'), 'create_node', '旧 novai_ 前缀继续兼容');
assert.strictEqual(toolLabel('mcp__shotpad__shotpad_task_wait'), '等待任务');
assert.strictEqual(toolLabel('mcp__novai__novai_task_wait'), '等待任务', '旧事件里的工具名也要显示中文');
assert.strictEqual(toolLabel('shotpad_canvas_action'), '画布操作');
assert.ok(isToolToken('shotpad_create_node'));
assert.ok(isToolToken('novai_create_node'));
console.log('[PASS] MCP 工具名新旧前缀归一：shotpad_ / 旧 novai_ / 两种 mcp 命名空间');
