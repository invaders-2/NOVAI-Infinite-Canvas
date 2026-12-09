#!/usr/bin/env node
'use strict';
/**
 * 拆分报价的两档口径与置灰门槛（行为级）：
 *   credits  = 网关按典型 5 张估的「约 N 积分」，只用于文案；
 *   reserve  = begin 实际预留在途额，余额低于它按钮就置灰，悬停说「余额需 ≥ M 积分」。
 * 用画布自带的 esbuild 把 splitCloud.ts 打成临时 bundle，cloudState 换成假账号态，
 * 断言四种情况：余额够 / 余额不够 / 自带 Key / 账号态还没加载。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');

const root = path.join(__dirname, '..');

async function main() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'split-price-'));
    const stub = path.join(tmp, 'cloudState.js');
    fs.writeFileSync(stub, [
        'let account = { loaded: true, loggedIn: true, mode: "credits", balance: 20, paused: false, disputeDebt: 0 };',
        'exports.getCloudAccount = () => account;',
        'exports.__setAccount = (next) => { account = { ...account, ...next }; };',
        '',
    ].join('\n'), 'utf8');

    const entry = path.join(tmp, 'entry.ts');
    const splitCloud = path.join(root, 'novai-canvas-ui/src/canvas/canvas-next/splitCloud.ts').replace(/\\/g, '/');
    fs.writeFileSync(entry, [
        'import * as split from ' + JSON.stringify(splitCloud) + ';',
        'import { __setAccount } from "./cloudState";',
        'export { split, __setAccount };',
        '',
    ].join('\n'), 'utf8');

    const built = await esbuild.build({
        entryPoints: [entry],
        bundle: true, platform: 'node', format: 'cjs', target: 'node20', write: false, logLevel: 'silent',
        plugins: [{
            name: 'stub-cloud-state',
            setup(build) {
                build.onResolve({ filter: /^\.\/cloudState$/ }, () => ({ path: stub }));
            },
        }],
    });
    const mod = { exports: {} };
    new Function('module', 'exports', 'require', built.outputFiles[0].text)(mod, mod.exports, require);
    const { split, __setAccount } = mod.exports;

    const creditsQuote = { available: true, mode: 'credits', credits: 24, reserve: 36 };

    /* 1. 余额 20 < 预留 36：置灰，悬停说门槛，按钮只写「拆分」 */
    __setAccount({ loaded: true, loggedIn: true, mode: 'credits', balance: 20 });
    assert.strictEqual(split.splitAvailable(creditsQuote), false, '余额低于预留要置灰');
    assert.strictEqual(split.splitReason(creditsQuote), '余额需 ≥ 36 积分', '悬停提示要给出预留额');
    assert.strictEqual(split.splitPriceLabel(creditsQuote), '拆分', '置灰时不显示价格');

    /* 2. 余额够预留：可点，文案是典型值 */
    __setAccount({ loaded: true, loggedIn: true, mode: 'credits', balance: 100 });
    assert.strictEqual(split.splitAvailable(creditsQuote), true, '余额够预留就能点');
    assert.strictEqual(split.splitReason(creditsQuote), '', '够用时没有置灰原因');
    assert.strictEqual(split.splitPriceLabel(creditsQuote), '拆分 · 约 24 积分', '积分模式显示典型值');
    assert.strictEqual(split.splitPriceDetail(creditsQuote), '积分模式，约 24 积分');

    /* 3. 正好等于预留：不置灰（边界按 ≥） */
    __setAccount({ loaded: true, loggedIn: true, mode: 'credits', balance: 36 });
    assert.strictEqual(split.splitAvailable(creditsQuote), true, '余额等于预留要能点');

    /* 4. 自带 Key：不比预留，也不报数字 */
    __setAccount({ loaded: true, loggedIn: true, mode: 'own_key', balance: 0 });
    const ownKey = { available: true, mode: 'own_key', credits: null, reserve: null };
    assert.strictEqual(split.splitAvailable(ownKey), true, '自带 Key 不看余额');
    assert.strictEqual(split.splitPriceLabel(ownKey), '拆分', '自带 Key 只写「拆分」');

    /* 5. 账号态还没加载 / 报价缺预留：不拦，按「积分未知」照常能点 */
    __setAccount({ loaded: false, loggedIn: false, mode: 'credits', balance: 0 });
    assert.strictEqual(split.splitAvailable(creditsQuote), true, '账号态没加载完不拦');
    __setAccount({ loaded: true, loggedIn: true, mode: 'credits', balance: 20 });
    assert.strictEqual(split.splitAvailable({ available: true, mode: 'credits', credits: 24 }), true, '没有预留额就不比余额');
    assert.strictEqual(split.splitReason({ available: true, mode: 'credits', credits: 24 }), '', '没有预留额时没有置灰原因');

    /* 6. 网关没有报价（老网关 404）：照常能点，只写「拆分」 */
    assert.strictEqual(split.splitAvailable(null), true, '拿不到报价也照常能点');
    assert.strictEqual(split.splitPriceLabel(null), '拆分', '拿不到报价只写「拆分」');

    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('[PASS] 拆分报价两档：显示「拆分 · 约 N 积分」（典型 5 张），余额 < begin 预留则置灰 +「余额需 ≥ M 积分」；自带 Key / 报价未知不拦、不报数字');
}

main().catch((err) => { console.error(err); process.exit(1); });
