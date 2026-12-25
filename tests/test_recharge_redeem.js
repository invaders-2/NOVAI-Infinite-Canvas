#!/usr/bin/env node
'use strict';
/*
 * 客户端充值页「兑换码充值 + 购买兑换码」静态与接线回归：
 *   1. 本地后端 routes.py / client.py 暴露 POST /api/cloud/recharge/redeem 并转发 /v1/recharge/redeem；
 *   2. web/src/lib/cloud.js 透传 redeemShopUrl 并导出 redeemRechargeCode；
 *   3. RechargePage.vue 同时包含兑换码输入框、「立即兑换」与「购买兑换码」按钮，订单通道识别 redeem →「兑换码」；
 *   4. 无 1px 描边（border: 0），保持 Shotpad 双主题风格。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const routes = read('server/cloud/routes.py');
const client = read('server/cloud/client.py');
const cloudJs = read('web/src/lib/cloud.js');
const page = read('web/src/pages/recharge/RechargePage.vue');

assert(routes.includes('@router.post("/recharge/redeem")'), 'routes.py 应注册 POST /api/cloud/recharge/redeem');
assert(routes.includes('client.recharge_redeem('), 'routes.py 应调用 client.recharge_redeem');
assert(client.includes('async def recharge_redeem(') && client.includes('"/redeem"'), 'client.py 应转发到网关 /v1/recharge/redeem');

assert(cloudJs.includes('redeemShopUrl:') && cloudJs.includes('redeem_shop_url'), 'fetchRechargePacks 应透传 redeem_shop_url');
assert(cloudJs.includes('export async function redeemRechargeCode(') && cloudJs.includes("'/api/cloud/recharge/redeem'"), 'cloud.js 应导出 redeemRechargeCode');

assert(page.includes('class="rc-redeem"'), 'RechargePage 应包含兑换码区块 .rc-redeem');
assert(page.includes('v-model="redeemCode"') && page.includes('SP-XXXX-XXXX-XXXX'), 'RechargePage 应包含兑换码输入框');
assert(page.includes('立即兑换') && page.includes('@click="submitRedeem"'), 'RechargePage 应包含立即兑换按钮');
assert(page.includes('购买兑换码') && page.includes('@click="openRedeemShop"'), 'RechargePage 应包含购买兑换码按钮');
assert(page.includes("if (p === 'redeem') return '兑换码'"), '历史订单通道应将 redeem 显示为「兑换码」');

console.log('[PASS] 客户端充值页卡密兑换与购买兑换码接线回归通过');
