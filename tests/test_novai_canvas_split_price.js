#!/usr/bin/env node
'use strict';
/**
 * 拆分报价的置灰门槛（行为级）：
 *   reserve = begin 实际预留在途额，余额低于它按钮就置灰，悬停说「余额需 ≥ M 积分」；
 *   credits 仍由网关返回，但工具条按钮固定写「拆分」，不再显示「约 N 积分」。
 * 用画布自带的 esbuild 把 splitCloud.ts 打成临时 bundle，cloudState 换成假账号态，
 * 断言：余额够 / 余额不够 / 自带 Key / 账号态还没加载 / 报价缺失。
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

    assert.strictEqual(split.splitPriceLabel(creditsQuote), '拆分', '按钮标签固定「拆分」，不按报价拼价格');
    assert.strictEqual(typeof split.splitTitle, 'function', 'splitTitle 的报价门槛逻辑仍在');

    /* 1. 余额 20 < 预留 36：置灰，悬停说门槛 */
    __setAccount({ loaded: true, loggedIn: true, mode: 'credits', balance: 20 });
    assert.strictEqual(split.splitAvailable(creditsQuote), false, '余额低于预留要置灰');
    assert.strictEqual(split.splitReason(creditsQuote), '余额需 ≥ 36 积分', '悬停提示要给出预留额');
    assert.strictEqual(split.splitTitle(creditsQuote, '拆分图层'), '拆分图层：余额需 ≥ 36 积分', '整句提示仍走预留门槛');

    /* 2. 余额够预留：可点；可用提示只到「积分模式」，不报金额 */
    __setAccount({ loaded: true, loggedIn: true, mode: 'credits', balance: 100 });
    assert.strictEqual(split.splitAvailable(creditsQuote), true, '余额够预留就能点');
    assert.strictEqual(split.splitReason(creditsQuote), '', '够用时没有置灰原因');
    assert.strictEqual(split.splitTitle(creditsQuote, '拆分图层'), '拆分图层：积分模式', '可用提示只说「积分模式」');
    assert.ok(!/约\s*\d+\s*积分/.test(split.splitPriceLabel(creditsQuote) + split.splitTitle(creditsQuote, '拆分图层')), '标签/悬停都不出现「约 N 积分」');

    /* 3. 正好等于预留：不置灰（边界按 ≥） */
    __setAccount({ loaded: true, loggedIn: true, mode: 'credits', balance: 36 });
    assert.strictEqual(split.splitAvailable(creditsQuote), true, '余额等于预留要能点');

    /* 4. 自带 Key：不比预留，也不报数字 */
    __setAccount({ loaded: true, loggedIn: true, mode: 'own_key', balance: 0 });
    const ownKey = { available: true, mode: 'own_key', credits: null, reserve: null };
    assert.strictEqual(split.splitAvailable(ownKey), true, '自带 Key 不看余额');
    assert.strictEqual(split.splitPriceLabel(ownKey), '拆分', '自带 Key 标签仍是「拆分」');
    assert.strictEqual(split.splitTitle(ownKey, '拆分图层'), '拆分图层', '自带 Key 不报数字');

    /* 5. 账号态还没加载 / 报价缺预留：不拦，按「积分未知」照常能点 */
    __setAccount({ loaded: false, loggedIn: false, mode: 'credits', balance: 0 });
    assert.strictEqual(split.splitAvailable(creditsQuote), true, '账号态没加载完不拦');
    __setAccount({ loaded: true, loggedIn: true, mode: 'credits', balance: 20 });
    assert.strictEqual(split.splitAvailable({ available: true, mode: 'credits', credits: 24 }), true, '没有预留额就不比余额');
    assert.strictEqual(split.splitReason({ available: true, mode: 'credits', credits: 24 }), '', '没有预留额时没有置灰原因');

    /* 6. 网关没有报价（老网关 404）：照常能点 */
    assert.strictEqual(split.splitAvailable(null), true, '拿不到报价也照常能点');
    assert.strictEqual(split.splitReason(null), '', '拿不到报价没有置灰原因');

    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('[PASS] 拆分可用性：余额 < begin 预留则置灰 +「余额需 ≥ M 积分」；工具条按钮固定只写「拆分」、不再显示「约 N 积分」；自带 Key / 报价未知不拦');
}

main().catch((err) => { console.error(err); process.exit(1); });
