#!/usr/bin/env node
/* 音频编辑器：caps.versions / suno_controls 映射、默认值与 clamp、时长滑块接线。 */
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

const caps = load('novai-canvas-ui/src/canvas/canvas-next/modelCaps.ts');
const model = load('novai-canvas-ui/src/canvas/canvas-next/model.ts');
const ui = caps.modelCapsUi('audio', { kind: 'audio', kinds: ['音乐'], durations: [10, 20, 360], versions: ['v6.1', 'v6'], suno_controls: true });
assert.deepStrictEqual(ui.aversions, ['v6.1', 'v6'], 'caps.versions → aversions');
assert.strictEqual(ui.sunoControls, true, 'caps.suno_controls → sunoControls');
const spec = model.specFor({ configId: 'novai-cloud::suno', label: 'suno', vendor: 'NOVAI', kind: 'audio', ui, specSource: 'spec' });
assert.deepStrictEqual(spec.aversions, ['v6.1', 'v6']);
assert.strictEqual(spec.sunoControls, true);
const fresh = model.defaultParams('audio', spec);
assert.strictEqual(fresh.version, 'v6.1', '默认取 caps 第一个版本');
assert.strictEqual(fresh.dur, '10', '默认取 caps 第一个时长');
assert.strictEqual(fresh.lyricMode, 'auto', '默认歌词模式 = 自适应（custom=false）');
assert.strictEqual(model.clampParams('audio', { ...fresh, version: 'gone' }, spec).version, 'v6.1', '换模型 / 非法版本收回第一档');
assert.strictEqual('version' in model.clampParams('audio', fresh, { ...spec, aversions: [] }), false, '没声明 versions 就不带 version');

const gen = fs.readFileSync(path.join(root, 'novai-canvas-ui/src/canvas/canvas-next/ui/GenPanel.tsx'), 'utf8');
assert.ok(gen.includes('k === "adur") return pop(() => <AudioDurationSlider'), '音频时长弹层已换成 AudioDurationSlider');
assert.ok(gen.includes('AudioSunoPanel'), 'Suno 高级参数面板已接');
const dur = fs.readFileSync(path.join(root, 'novai-canvas-ui/src/canvas/canvas-next/ui/DurationSlider.tsx'), 'utf8');
assert.ok(dur.includes('export function AudioDurationSlider') && dur.includes('hideDots'), '音频时长滑块存在且隐藏 351 个圆点');
const backend = fs.readFileSync(path.join(root, 'novai-canvas-ui/src/novaiBackend.ts'), 'utf8');
assert.ok(backend.includes('lyricMode') && backend.includes('const custom =') && backend.includes('const instrumental ='), '歌词模式接 custom / instrumental');
for (const field of ['max_mode', 'variety', 'vocal_gender', 'style_weight', 'weirdness_constraint', 'audio_weight', 'negative_tags', 'auto_lyrics', 'persona_id', 'custom_model_id']) {
    assert.ok(backend.includes(field), '音频请求体带新字段 ' + field);
}
console.log('[PASS] 音频编辑器：versions/sunoControls caps → 默认与 clamp；时长滑块；Suno 新字段接线');
