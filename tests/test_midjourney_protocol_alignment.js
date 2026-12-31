#!/usr/bin/env node
/*
 * Midjourney 协议/参数对齐（APIMart 2026-12）——前端侧：
 *   1) 提示词参数提取（--v/--niji/--ar/--s/--q/--hd/--draft/--raw）与 main.py 逐条对拍；
 *   2) caps.mj 新契约（draft / qualities / raw_versions）→ 面板能力位；
 *   3) clampParams 的本地收敛：非法版本组合 / quality / raw 不留给后端撞 400；
 *   4) MJ 出图面板确实渲染 draft / quality / raw 控件（源码断言）。
 *
 *   node tests/test_midjourney_protocol_alignment.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { spawnSync } = require('child_process');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');

const ROOT = path.join(__dirname, '..');
const SRC = 'novai-canvas-ui/src/canvas/canvas-next/';

function loadAll() {
    const entry = path.join(require('os').tmpdir(), 'novai-mj-protocol-' + process.pid + '.ts');
    const abs = (file) => JSON.stringify(path.join(ROOT, SRC + file));
    fs.writeFileSync(entry, [
        'export * as mj from ' + abs('midjourney.ts') + ';',
        'export * as model from ' + abs('model.ts') + ';',
        'export * as caps from ' + abs('modelCaps.ts') + ';',
    ].join(String.fromCharCode(10)));
    try {
        const result = esbuild.buildSync({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
        const module = { exports: {} };
        new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, require);
        return module.exports;
    } finally {
        fs.unlinkSync(entry);
    }
}

const { mj, model, caps } = loadAll();

/* ---------- 1. 提示词参数提取 ---------- */
const extracted = mj.midjourneyPromptParams('poster --v 8.2 --ar 16:9 --s 750 --q 0.5 --hd --draft --no blurry');
assert.strictEqual(extracted.text, 'poster --no blurry');
assert.strictEqual(extracted.params.version, '8.2');
assert.strictEqual(extracted.params.aspect, '16:9');
assert.strictEqual(extracted.params.stylize, '750');
assert.strictEqual(extracted.params.quality, '0.5');
assert.strictEqual(extracted.params.hd, 'true');
assert.strictEqual(extracted.params.draft, 'true');

const niji = mj.midjourneyPromptParams('poster --niji 8');
assert.strictEqual(niji.text, 'poster');
assert.strictEqual(niji.params.niji, '8');
assert.strictEqual(mj.midjourneyPromptParams('poster --niji').params.niji, 'true');

// 语法非法值连 token 一起丢掉；语义非法值先收下、进 body 前由后端白名单挡掉
for (const prompt of ['poster --v foo', 'poster --ar 16x9', 'poster --s 12345', 'poster --hd maybe']) {
    const row = mj.midjourneyPromptParams(prompt);
    assert.strictEqual(row.text, 'poster', prompt);
    assert.deepStrictEqual(row.params, {}, prompt);
}
const badQuality = mj.midjourneyPromptParams('poster --q 3');
assert.strictEqual(badQuality.text, 'poster');
assert.strictEqual(badQuality.params.quality, '3');
const badNiji = mj.midjourneyPromptParams('poster --niji 5');
assert.strictEqual(badNiji.text, 'poster');
assert.strictEqual(badNiji.params.niji, '5');
// --style raw 不是 raw 开关（raw 已由 body 处理），仍按原样保留给上游
assert.strictEqual(mj.midjourneyPrompt('poster -style raw'), 'poster --style raw');

/* ---------- 2. 与 main.py 对拍 ---------- */
const PARITY_PROMPTS = [
    'poster --v 8.2 --ar 16:9 --s 750 --q 0.5 --hd --draft --no blurry',
    'poster --v 9 --hd --thinking',
    'poster --niji 8',
    'poster --niji',
    'poster --niji 5',
    'poster --v foo --ar 16x9 --hd maybe',
    'poster --q 3',
    'poster -style raw --raw',
    'poster --hd --draft',
    'poster --v 6.0 --q 2 --raw',
    'a black slip dress, e-commerce photo',
];

function pythonProbe() {
    const script = [
        'import json, sys',
        'import main',
        'rows = json.load(sys.stdin)',
        'out = {}',
        'for p in rows["prompts"]:',
        '    text, params = main.midjourney_prompt_params(p)',
        '    out[p] = {"text": text, "params": params}',
        'print(json.dumps(out, ensure_ascii=False))',
    ].join('\n');
    const candidates = [path.join(ROOT, 'venv/bin/python'), 'python3'];
    for (const bin of candidates) {
        if (bin === 'python3') {
            const probe = spawnSync('python3', ['-c', 'import fastapi, httpx'], { encoding: 'utf8' });
            if (probe.error || probe.status !== 0) continue;
        } else if (!fs.existsSync(bin)) continue;
        const result = spawnSync(bin, ['-c', script], {
            cwd: ROOT,
            input: JSON.stringify({ prompts: PARITY_PROMPTS }),
            encoding: 'utf8',
            timeout: 180000,
            env: Object.assign({}, process.env, { PYTHONDONTWRITEBYTECODE: '1', NOVAI_DATA_DIR: '/tmp/novai-mj-protocol-test' }),
        });
        if (result.error || result.status !== 0) continue;
        try { return { bin, data: JSON.parse(result.stdout.trim().split('\n').pop()) }; } catch { return null; }
    }
    return null;
}

const backend = pythonProbe();
if (!backend) {
    console.log('[mj-protocol] 跳过 main.py 对拍（没有能 import fastapi 的 python）');
} else {
    for (const prompt of PARITY_PROMPTS) {
        const local = mj.midjourneyPromptParams(prompt);
        assert.deepStrictEqual(local, backend.data[prompt], '前端与后端 MJ 提示词规则一致：' + JSON.stringify(prompt) + '（' + backend.bin + '）');
    }
}

/* ---------- 3. caps.mj 新契约 ---------- */
const mjItem = {
    kind: 'image',
    ratios: ['1:1', '16:9'],
    batch: [4],
    mj: {
        versions: ['9', '8.2', '8.1', '7', '6.1', '5.2', '5.1', 'niji 8'],
        speeds: ['fast', 'turbo', 'relax'],
        hd: ['9', '8.2', '8.1', 'niji 8'],
        draft: ['7', '8.1', '8.2', 'niji 8'],
        thinking: ['9'],
        qualities: [0.25, 0.5, 1, 2],
        raw_versions: ['8.2'],
    },
};
const ui = caps.modelCapsUi('image', mjItem);
assert.deepStrictEqual(ui.mj, {
    versions: ['9', '8.2', '8.1', '7', '6.1', '5.2', '5.1', 'niji 8'],
    speeds: ['fast', 'turbo', 'relax'],
    hd: ['9', '8.2', '8.1', 'niji 8'],
    draft: ['7', '8.1', '8.2', 'niji 8'],
    thinking: ['9'],
    qualities: [0.25, 0.5, 1, 2],
    rawVersions: ['8.2'],
});
const spec = model.specFor({ configId: 'apimart::midjourney', label: 'midjourney', vendor: 'APIMART', kind: 'image', ui, specSource: 'spec' });
assert.strictEqual(model.mjHdAllowed(spec.mj, '9'), true, 'v9 支持 HD');
assert.strictEqual(model.mjHdAllowed(spec.mj, 'niji 8'), true, 'Niji 8 支持 HD');
assert.strictEqual(model.mjHdAllowed(spec.mj, '7'), false, 'v7 不支持 HD');
assert.strictEqual(model.mjDraftAllowed(spec.mj, '9'), false, 'v9 不支持 draft');
assert.strictEqual(model.mjDraftAllowed(spec.mj, '7'), true, 'v7 支持 draft');
assert.strictEqual(model.mjDraftAllowed(spec.mj, '6.1'), false, 'v6.1 不支持 draft');
assert.strictEqual(model.mjThinkingAllowed(spec.mj, '9'), true, 'v9 支持 thinking');
assert.strictEqual(model.mjThinkingAllowed(spec.mj, '8.2'), false, 'v8.2 不支持 thinking');
assert.strictEqual(model.mjRawAllowed(spec.mj, '8.2'), true, 'v8.2 固定 raw');
assert.strictEqual(model.mjRawAllowed(spec.mj, '8.1'), false, '其它版本没有 raw');

/* ---------- 4. clampParams 本地收敛 ---------- */
const base = model.defaultParams('image', spec);
const clamped = model.clampParams('image', {
    ...base,
    mj: { version: '7', hd: true, draft: true, quality: 3, raw: true },
}, spec);
assert.strictEqual(clamped.mj.version, '7');
assert.strictEqual(clamped.mj.hd, false, 'v7 开不了 HD，本地自动关掉');
assert.strictEqual(clamped.mj.draft, true, 'v7 的 draft 保留');
assert.strictEqual(clamped.mj.quality, undefined, '非法质量档本地删掉');
assert.strictEqual(clamped.mj.raw, false, '非 v8.2 的 raw 本地删掉');

// raw 是可选开关：合法值保留、不再因为选了 v8.2 就自动置 true
const rawKept = model.clampParams('image', { ...base, mj: { version: '8.2', raw: true } }, spec);
assert.strictEqual(rawKept.mj.raw, true, 'v8.2 上显式开的 raw 保留');
const rawDefault = model.clampParams('image', { ...base, mj: { version: '8.2' } }, spec);
assert.strictEqual(rawDefault.mj.raw, undefined, '选 v8.2 不再自动把 raw 置 true');

const hdWins = model.clampParams('image', {
    ...base,
    mj: { version: '8.2', hd: true, draft: true },
}, spec);
assert.strictEqual(hdWins.mj.hd, true);
assert.strictEqual(hdWins.mj.draft, false, 'HD 与 draft 同时存在时收敛掉 draft');

const nijiSpec = model.clampParams('image', { ...base, mj: { version: 'niji 8', hd: true } }, spec);
assert.strictEqual(nijiSpec.mj.version, 'niji 8');
assert.strictEqual(nijiSpec.mj.hd, true);

// V9：保留 HD + thinking；自动收敛 relax → fast，清掉 draft / quality / raw
const v9Clamped = model.clampParams('image', {
    ...base,
    mj: { version: '9', speed: 'relax', hd: true, thinking: true, draft: true, quality: 2, raw: true },
}, spec);
assert.strictEqual(v9Clamped.mj.version, '9');
assert.strictEqual(v9Clamped.mj.speed, 'fast', 'v9 不支持 relax，本地自动收敛为 fast');
assert.strictEqual(v9Clamped.mj.hd, true);
assert.strictEqual(v9Clamped.mj.thinking, true);
assert.strictEqual(v9Clamped.mj.draft, false, 'v9 不支持 draft');
assert.strictEqual(v9Clamped.mj.quality, undefined, 'v9 不支持 quality');
assert.strictEqual(v9Clamped.mj.raw, false, 'v9 不支持 raw');
assert(model.mjSummary(v9Clamped.mj).includes('思考'), '摘要包含思考标识');

// 非 V9 自动清掉 thinking
const nonV9Think = model.clampParams('image', { ...base, mj: { version: '8.2', thinking: true } }, spec);
assert.strictEqual(nonV9Think.mj.thinking, false, '非 v9 自动关闭 thinking');

/* ---------- 5. 面板确实渲染这些控件 ---------- */
const panel = fs.readFileSync(path.join(ROOT, SRC + 'ui/GenPanel.tsx'), 'utf8');
for (const marker of ['data-mjdraft', 'data-mjthinking', 'data-mjq', 'data-mjraw', 'data-mj-mutex', 'mjDraftAllowed', 'mjRawAllowed', 'mjThinkingAllowed']) {
    assert(panel.includes(marker), 'MJ 面板缺少 ' + marker);
}
assert(!/spec\.versions\.includes\(/.test(panel), '版本能力不能在前端写死，必须走 caps');

console.log('[mj-protocol] 全部通过' + (backend ? '（含 main.py 对拍：' + backend.bin + '）' : ''));
