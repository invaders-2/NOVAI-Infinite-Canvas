#!/usr/bin/env node
/* Creem 二次审核（2026-12-23）：数字人视频方式已下线（纯前端纯函数）。
   - VMODES 里没有「数字人」；图 + 音频不再自动推断成数字人；
   - 旧画布保存过 mode=「数字人」的节点：clampParams 回落「首帧」（没有首帧就取模型第一档）。
   - 公共模板里的「禁止换脸」约束语必须保留（不是禁止换脸的禁令）。 */
'use strict';
const fs = require('fs');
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

assert.strictEqual('数字人' in model.VMODES, false, 'VMODES 不应再有数字人');
assert.strictEqual('digital_human' in model.VMODES, false, 'VMODES 不应再有 digital_human');
assert.strictEqual(model.VMODES['首帧'].api, 'image_to_video', '首帧仍在');

// 图 + 音频不再自动推断为数字人
assert.strictEqual(model.videoModeForCounts(['文生视频', '首帧', '首尾帧'], { images: 1, videos: 0, audios: 1 }), '首帧');
assert.strictEqual(model.videoModeForCounts(['文生视频', '首帧'], { images: 0, videos: 0, audios: 1 }), '文生视频');
assert.strictEqual(model.videoModeForCounts(['文生视频', '首帧', '首尾帧'], { images: 2, videos: 0, audios: 1 }), '首尾帧');

const spec = { id: 'x', kind: 'video', modes: ['文生视频', '首帧', '首尾帧'], ratios: ['16:9'], res: ['720p'], durs: [5], times: [1] };
const old = model.clampParams('video', { model: 'x', mode: '数字人', ratio: '16:9', res: '720p', dur: 5, times: 1 }, spec);
assert.strictEqual(old.mode, '首帧', '旧画布的数字人节点要回落到首帧');
const noFirst = { ...spec, modes: ['文生视频', '首尾帧'] };
assert.strictEqual(model.clampParams('video', { model: 'x', mode: '数字人', ratio: '16:9', res: '720p', dur: 5, times: 1 }, noFirst).mode, '文生视频', '没有首帧就回落到模型第一档');

// publicTemplates 的「禁止换脸」约束语保留（不是要去掉）
const pt = JSON.parse(fs.readFileSync(path.join(root, 'web/src/pages/home/publicTemplates.json'), 'utf8'));
const ptText = JSON.stringify(pt);
assert.ok(ptText.includes('禁止换脸') || ptText.includes('严禁换脸'), '模板里的禁止换脸约束语要保留');

console.log('[PASS] Creem 1223: 数字人视频方式已下线 / 旧画布回落首帧 / 模板约束语保留');
