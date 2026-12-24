#!/usr/bin/env node
/* NOVAI 客户端积分 / 登录 / 充值 / 画布右上角 UI 回归测试（不联网、零浏览器依赖）：
 *   1. 充值到账轮询器：5 秒间隔、最多 30 分钟、到账即停、401 通知、中性超时文案含订单号；
 *   2. 老网关字段兼容：me 缺少 paused/dispute_debt_credits/month_used_credits 回落 false/0/0；
 *      packs 缺少或为 null 的 est_images/est_videos 保留 null；
 *   3. 欠费 / 拒付 / 暂停一行文案逐字匹配定稿；
 *   4. 画布右上角六态（normal/low/arrears/dispute/guest/byok）、paused 生成拦截、402 原话透出；
 *   5. 品牌底线：新增面向用户界面与文案不包含 Codex / APIMart 字样。
 *
 * 跑法：node tests/test_cloud_account_ui.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

let pass = 0;
const fails = [];

async function check(name, fn) {
    try {
        await fn();
        pass += 1;
    } catch (err) {
        fails.push(name + ': ' + (err && err.message ? err.message : String(err)));
    }
}

async function main() {
    const helpers = await import(pathToFileURL(path.join(root, 'web/src/lib/cloudHelpers.js')).href);

    console.log('[1] 充值轮询器：间隔、到账停止、401 中断、30 分钟中性超时文案');
    await check('轮询常量为 5 秒间隔、30 分钟上限', () => {
        assert.strictEqual(helpers.POLL_INTERVAL_MS, 5000);
        assert.strictEqual(helpers.POLL_MAX_MS, 30 * 60 * 1000);
    });

    await check('轮询在 30 分钟超时时输出中性文案并带订单号', async () => {
        let nowMs = 1_000_000;
        const intervals = [];
        let cleared = 0;
        let timeoutPayload = null;
        let checks = 0;

        const poller = helpers.createOrderPoller({
            orderId: 'ord_20261204_timeout',
            checkOrder: async () => {
                checks += 1;
                return { paid: false, status: 'pending' };
            },
            onTimeout: payload => { timeoutPayload = payload; },
            now: () => nowMs,
            setIntervalFn: (fn, ms) => {
                intervals.push({ fn, ms });
                return intervals.length;
            },
            clearIntervalFn: () => { cleared += 1; },
        });

        poller.start();
        assert.strictEqual(intervals.length, 1);
        assert.strictEqual(intervals[0].ms, 5000);

        // 第 1 次查：仍在等待
        const r1 = await poller.pollOnce();
        assert.strictEqual(r1, 'waiting');
        assert.strictEqual(timeoutPayload, null);
        assert.strictEqual(checks, 1);

        // 未到 30 分钟仍不超时
        nowMs += 1799999;
        assert.strictEqual(await poller.pollOnce(), 'waiting');

        // 推进满 30 分钟
        nowMs += 1;
        const r2 = await poller.pollOnce();
        assert.strictEqual(r2, 'timeout');
        assert.ok(timeoutPayload, '应触发 onTimeout');
        assert.strictEqual(timeoutPayload.orderId, 'ord_20261204_timeout');
        assert.ok(
            timeoutPayload.message.includes('付款后 5 分钟仍未到账，把订单号发到 support@shotpad.cn'),
            '超时文案应为中性定稿'
        );
        assert.ok(!timeoutPayload.message.includes('3 分钟'), '超时文案不得再出现 3 分钟');
        assert.ok(
            timeoutPayload.message.includes('ord_20261204_timeout'),
            '超时文案必须带上订单号'
        );
        assert.ok(cleared >= 1, '超时后应清理定时器');
    });

    await check('轮询查到 paid 立即停止并回调 onPaid', async () => {
        let paidResult = null;
        let cleared = 0;
        const poller = helpers.createOrderPoller({
            orderId: 'ord_paid_1',
            checkOrder: async () => ({ paid: true, credits: 1882, balance: 2482 }),
            onPaid: res => { paidResult = res; },
            setIntervalFn: () => 42,
            clearIntervalFn: () => { cleared += 1; },
        });
        poller.start();
        const status = await poller.pollOnce();
        assert.strictEqual(status, 'paid');
        assert.deepStrictEqual(paidResult, { paid: true, credits: 1882, balance: 2482 });
        assert.strictEqual(cleared, 1);
    });

    await check('轮询遇到 401 停止并回调 onUnauthorized', async () => {
        let unauth = false;
        const poller = helpers.createOrderPoller({
            orderId: 'ord_401',
            checkOrder: async () => {
                const e = new Error('expired');
                e.status = 401;
                throw e;
            },
            onUnauthorized: () => { unauth = true; },
            setIntervalFn: () => 7,
            clearIntervalFn: () => {},
        });
        poller.start();
        const status = await poller.pollOnce();
        assert.strictEqual(status, 'unauthorized');
        assert.strictEqual(unauth, true);
    });

    console.log('[2] 老网关缺字段兼容与欠费/拒付文案');
    await check('normalizeCloudMe 缺新字段时回落 false / 0 / 0', () => {
        const oldMe = helpers.normalizeCloudMe({
            logged_in: true,
            email: 'u@novai.club',
            balance: 500,
            mode: 'credits',
        });
        assert.strictEqual(oldMe.paused, false);
        assert.strictEqual(oldMe.disputeDebtCredits, 0);
        assert.strictEqual(oldMe.monthUsedCredits, 0);

        const newMe = helpers.normalizeCloudMe({
            logged_in: true,
            email: 'u@novai.club',
            balance: -15,
            mode: 'credits',
            paused: true,
            dispute_debt_credits: 80,
            month_used_credits: 320,
        });
        assert.strictEqual(newMe.paused, true);
        assert.strictEqual(newMe.disputeDebtCredits, 80);
        assert.strictEqual(newMe.monthUsedCredits, 320);
    });

    const REAL_SIX_PACKS = [
        { code: 'pack_440', amount_usd: 5, credits: 440, label: '$5 · 440 积分', est_images: 258, est_videos: 3, configured: true, available: true },
        { code: 'pack_921', amount_usd: 10, credits: 921, label: '$10 · 921 积分', est_images: 541, est_videos: 6, configured: true, available: true },
        { code: 'pack_1882', amount_usd: 20, credits: 1882, label: '$20 · 1882 积分', est_images: 1107, est_videos: 13, configured: true, available: true },
        { code: 'pack_4765', amount_usd: 50, credits: 4765, label: '$50 · 4765 积分', est_images: 2802, est_videos: 33, configured: true, available: true },
        { code: 'pack_9570', amount_usd: 100, credits: 9570, label: '$100 · 9570 积分', est_images: 5629, est_videos: 68, configured: true, available: true },
        { code: 'pack_19180', amount_usd: 200, credits: 19180, label: '$200 · 19180 积分', est_images: 11282, est_videos: 136, configured: true, available: true },
    ];

    await check('normalizeRechargePack 缺 est_images / est_videos 或为 null 时保持 null', () => {
        const pOld = helpers.normalizeRechargePack({ code: 'pack_440', amount_usd: 5, credits: 440, available: true });
        assert.strictEqual(pOld.estImages, null);
        assert.strictEqual(pOld.estVideos, null);
        assert.strictEqual(pOld.popular, null);

        const pNull = helpers.normalizeRechargePack({
            code: 'pack_440', amount_usd: 5, credits: 440, available: true,
            est_images: null, est_videos: 0,
        });
        assert.strictEqual(pNull.estImages, null);
        assert.strictEqual(pNull.estVideos, null);

        const pFull = helpers.normalizeRechargePack(REAL_SIX_PACKS[0]);
        assert.strictEqual(pFull.estImages, 258);
        assert.strictEqual(pFull.estVideos, 3);
        assert.strictEqual(pFull.available, true);

        const pOmitAvail = helpers.normalizeRechargePack({
            code: 'pack_921', amount_usd: 10, credits: 921, est_images: 541, est_videos: 6,
        });
        assert.strictEqual(pOmitAvail.available, true);

        const pDisabled = helpers.normalizeRechargePack({
            code: 'pack_19180', amount_usd: 200, credits: 19180, est_images: 11282, est_videos: 136, available: false,
        });
        assert.strictEqual(pDisabled.available, false);
    });

    await check('六档按 amount_usd 升序排序且完整保留（前 4 档直接展示、后 2 档归入展开）', () => {
        const scrambled = [
            REAL_SIX_PACKS[4], // $100
            REAL_SIX_PACKS[2], // $20
            REAL_SIX_PACKS[5], // $200
            REAL_SIX_PACKS[0], // $5
            REAL_SIX_PACKS[3], // $50
            REAL_SIX_PACKS[1], // $10
        ];
        const prepared = helpers.prepareRechargePacks(scrambled);
        assert.deepStrictEqual(
            prepared.map(p => [p.code, p.amountUsd, p.credits, p.estImages, p.estVideos]),
            [
                ['pack_440', 5, 440, 258, 3],
                ['pack_921', 10, 921, 541, 6],
                ['pack_1882', 20, 1882, 1107, 13],
                ['pack_4765', 50, 4765, 2802, 33],
                ['pack_9570', 100, 9570, 5629, 68],
                ['pack_19180', 200, 19180, 11282, 136],
            ]
        );
        const { primary, extra } = helpers.splitRechargePacks(prepared);
        assert.deepStrictEqual(primary.map(p => p.code), ['pack_440', 'pack_921', 'pack_1882', 'pack_4765']);
        assert.deepStrictEqual(extra.map(p => p.code), ['pack_9570', 'pack_19180']);
        assert.strictEqual(primary.length + extra.length, 6);

        // 网关若返回超过 6 档也不丢弃任何一档
        const seven = helpers.prepareRechargePacks([
            ...REAL_SIX_PACKS,
            { code: 'pack_50000', amount_usd: 500, credits: 50000, label: '$500 · 50000 积分', available: true },
        ]);
        const splitSeven = helpers.splitRechargePacks(seven);
        assert.strictEqual(splitSeven.primary.length, 4);
        assert.strictEqual(splitSeven.extra.length, 3);
        assert.strictEqual(splitSeven.extra[2].code, 'pack_50000');
    });

    await check('网关未给 popular 时全部 popular === false；网关给了时以网关为准', () => {
        const defaultMarked = helpers.prepareRechargePacks(REAL_SIX_PACKS);
        assert.ok(defaultMarked.every(p => p.popular === false), '无网关标记时任何档位都不应为 popular');
        assert.deepStrictEqual(defaultMarked.filter(p => p.popular), []);
        assert.ok(defaultMarked.every(p => helpers.rechargePackBadge(p) === ''), '无网关标记时不能出现「最多人选」');

        // 网关指定 $50 为 popular：以网关为准
        const gatewayMarked = helpers.prepareRechargePacks(
            REAL_SIX_PACKS.map(p => (p.code === 'pack_4765' ? { ...p, popular: true } : p))
        );
        assert.deepStrictEqual(gatewayMarked.filter(p => p.popular).map(p => p.code), ['pack_4765']);
        assert.strictEqual(helpers.rechargePackBadge(gatewayMarked.find(p => p.code === 'pack_4765')), '最多人选');
        assert.strictEqual(helpers.rechargePackBadge(gatewayMarked.find(p => p.code === 'pack_1882')), '');

        // 网关用 recommended 指定 $100 也照常显示
        const gatewayRecommended = helpers.prepareRechargePacks(
            REAL_SIX_PACKS.map(p => (p.code === 'pack_9570' ? { ...p, recommended: true } : p))
        );
        assert.deepStrictEqual(gatewayRecommended.filter(p => p.popular).map(p => p.code), ['pack_9570']);

        // 网关显式全部 popular: false：客户端不擅自打标
        const gatewayNone = helpers.prepareRechargePacks(
            REAL_SIX_PACKS.map(p => ({ ...p, popular: false }))
        );
        assert.deepStrictEqual(gatewayNone.filter(p => p.popular), []);
    });

    await check('人民币参考价格式化：$5 → ≈ ¥36，$200 → ≈ ¥1,440，非法输入返回空串', () => {
        assert.strictEqual(helpers.USD_CNY_REFERENCE, 7.2);
        assert.strictEqual(helpers.formatCnyReference(5), '≈ ¥36');
        assert.strictEqual(helpers.formatCnyReference(200), '≈ ¥1,440');
        assert.strictEqual(helpers.formatCnyReference(20), '≈ ¥144');
        for (const bad of [null, undefined, '', 0, -5, 'abc', NaN, Infinity, {}]) {
            assert.strictEqual(helpers.formatCnyReference(bad), '', '非法输入应返回空串: ' + String(bad));
        }
    });

    await check('available=false 档位保留不隐藏、判定为不可购并在充值页置灰禁用', () => {
        const withDisabled = helpers.prepareRechargePacks(
            REAL_SIX_PACKS.map(p => (p.code === 'pack_19180' ? { ...p, available: false } : p))
        );
        assert.strictEqual(withDisabled.length, 6, '不可购档位不能被过滤隐藏');
        const pack200 = withDisabled.find(p => p.code === 'pack_19180');
        const pack20 = withDisabled.find(p => p.code === 'pack_1882');
        assert.ok(pack200, 'pack_19180 仍保留在列表');
        assert.strictEqual(helpers.isRechargePackAvailable(pack200, true), false);
        assert.strictEqual(helpers.isRechargePackAvailable(pack20, true), true);
        assert.strictEqual(helpers.isRechargePackAvailable(pack20, false), false);

        const rechargeSrc = read('web/src/pages/recharge/RechargePage.vue');
        assert.ok(/disabled:\s*!packAvailable\(pack\)/.test(rechargeSrc), '不可购卡片需绑定 disabled 置灰样式类');
        assert.ok(/\.rc-card\.disabled\b/.test(rechargeSrc), '应定义 .rc-card.disabled 置灰样式');
        assert.ok(/:disabled="!packAvailable\(pack\)\s*\|\|\s*buyBusy"/.test(rechargeSrc), '不可购档位购买按钮应禁用');
        assert.ok(rechargeSrc.includes('暂未开放'), '不可购档位按钮应显示「暂未开放」');
    });

    await check('欠费 / 拒付 / paused 文案精确匹配定稿，且仅「已暂停生成」标红片段拆分正确', () => {
        assert.strictEqual(
            helpers.debtLineMessage({ loggedIn: true, balance: -20, paused: true, disputeDebtCredits: 50 }),
            '账户有拒付，请联系 Shotpad'
        );
        assert.strictEqual(
            helpers.debtLineMessage({ loggedIn: true, balance: -20, paused: true, disputeDebtCredits: 0 }),
            '账户欠费 20 积分，已暂停生成，请联系 support@shotpad.cn'
        );
        assert.strictEqual(
            helpers.debtLineMessage({ loggedIn: true, balance: 100, paused: true, disputeDebtCredits: 0 }),
            '账户已暂停生成，请联系 support@shotpad.cn'
        );
        assert.strictEqual(
            helpers.debtLineMessage({ loggedIn: true, balance: 100, paused: false, disputeDebtCredits: 0 }),
            ''
        );
        const segs = helpers.splitPauseHighlight('账户欠费 20 积分，已暂停生成，请联系 support@shotpad.cn');
        assert.deepStrictEqual(segs, [
            { text: '账户欠费 20 积分，', paused: false },
            { text: '已暂停生成', paused: true },
            { text: '，请联系 support@shotpad.cn', paused: false },
        ]);
        const disputeSegs = helpers.splitPauseHighlight('账户有拒付，请联系 Shotpad');
        assert.deepStrictEqual(disputeSegs, [
            { text: '账户有拒付，请联系 Shotpad', paused: false },
        ]);
    });

    console.log('[3] 画布右上角六态、paused 拦截生成、402 原话透出、构建产物');
    const cloudStateTs = read('novai-canvas-ui/src/canvas/canvas-next/cloudState.ts');
    const creditBarTsx = read('novai-canvas-ui/src/canvas/canvas-next/ui/CreditBar.tsx');
    const genPanelTsx = read('novai-canvas-ui/src/canvas/canvas-next/ui/GenPanel.tsx');
    const engineTs = read('novai-canvas-ui/src/canvas/canvas-next/engine.ts');
    const errorTextTs = read('novai-canvas-ui/src/canvas/canvas-next/errorText.ts');
    const rechargeVue = read('web/src/pages/recharge/RechargePage.vue');
    const loginGateVue = read('web/src/shell/CloudLoginGate.vue');
    const meCreditsVue = read('web/src/pages/me/MeCredits.vue');

    await check('canvas cloudState 完整定义六态与 paused 生成拦截逻辑', () => {
        for (const st of ['"normal"', '"low"', '"arrears"', '"dispute"', '"guest"', '"byok"']) {
            assert.ok(cloudStateTs.includes(st), 'cloudState.ts 缺少状态 ' + st);
        }
        assert.ok(/export function computeCreditViewState/.test(cloudStateTs), '应导出 computeCreditViewState');
        assert.ok(/export function cloudGenerationBlockReason/.test(cloudStateTs), '应导出 cloudGenerationBlockReason');
        assert.ok(/if \(!account\.loggedIn \|\| account\.mode !== "credits"\) return "";/.test(cloudStateTs), '仅登录且积分模式拦截');
        assert.ok(/if \(account\.disputeDebt > 0\)/.test(cloudStateTs), '拒付拦截');
        assert.ok(/if \(account\.paused\)/.test(cloudStateTs), 'paused 拦截');
    });

    await check('GenPanel 与 engine 在 paused 时拦截生成，HTTP_402 原话透出', () => {
        assert.ok(/cloudGenerationBlockReason\(/.test(genPanelTsx), 'GenPanel 使用 cloudGenerationBlockReason');
        assert.ok(/disabled=\{Boolean\(cloudBlockReason\)\}/.test(genPanelTsx), 'paused 时生成按钮不可点');
        assert.ok(/gp-warn cloud-block/.test(genPanelTsx), 'GenPanel 显示欠费/暂停那一行');
        assert.ok(/cloudGenerationBlockReason\(/.test(engineTs), 'engine.runNode 兜底拦截');
        assert.ok(/code === "HTTP_402"/.test(errorTextTs), 'errorText 原样保留 HTTP_402 文案');
        assert.ok(/errCode === "HTTP_402"/.test(engineTs), 'engine 对 HTTP_402 原样 toast');
    });

    await check('CreditBar 六态按钮与浮层文案对齐定稿', () => {
        assert.ok(creditBarTsx.includes('已暂停生成'), '欠费态含「已暂停生成」');
        assert.ok(creditBarTsx.includes('账户有拒付，请联系 Shotpad'), '拒付态含定稿原话');
        assert.ok(creditBarTsx.includes('自带 Key'), '自带 Key 态含「自带 Key」');
        assert.ok(creditBarTsx.includes('登录'), '未登录态含「登录」');
    });

    await check('充值页包含返回软件、老网关 404 账单兜底「暂无记录」、先 4 档 + 查看更多档位与估算说明', () => {
        const cloudJs = read('web/src/lib/cloud.js');
        assert.ok(rechargeVue.includes('返回软件'), '应有「返回软件」');
        assert.ok(rechargeVue.includes('查看更多档位'), '应有「查看更多档位」');
        assert.ok(rechargeVue.includes('暂无记录'), '老网关 404 账单显示「暂无记录」');
        assert.ok(/e\.status === 404/.test(cloudJs) && /ordersUnsupported/.test(rechargeVue), '应处理订单接口 404 降级');
        assert.ok(
            rechargeVue.includes('按 Seedream 5.5 图片与 Seedance 2.5 的 5 秒视频实价估算，积分全部模型通用，实际以所选模型和分辨率为准。'),
            '充值页应含估算说明行'
        );
        assert.ok(/v-if="hasAnyPackEstimate"/.test(rechargeVue), '无预计产出时隐藏估算说明行');
        assert.ok(loginGateVue.includes('先用自带 Key 继续'), '登录门应有「先用自带 Key 继续」');
        assert.ok(meCreditsVue.includes('本月已用'), '我的页积分块应显示「本月已用」');
    });

    await check('充值页定稿：等待/超时文案、支付宝 FAQ、支付方式、 CNY 参考价、骨架与并行加载', () => {
        assert.ok(rechargeVue.includes('在浏览器里完成付款'), '等待页标题应为「在浏览器里完成付款」');
        assert.ok(rechargeVue.includes('付完会自动到账，用手机支付宝扫码也可以，不用着急。'), '等待页说明应为定稿');
        assert.ok(!rechargeVue.includes('rc-timer') && !rechargeVue.includes('countdownText'), '等待页不再显示倒计时数字');
        assert.ok(!rechargeVue.includes('3 分钟'), '充值页不得残留 3 分钟文案');
        assert.ok(rechargeVue.includes('付款后 5 分钟仍未到账，把订单号发到 support@shotpad.cn'), '等待页帮助区应是 5 分钟中性文案');
        assert.ok(rechargeVue.includes('支持微信支付、支付宝、Visa、Mastercard、Apple Pay、Google Pay 付款 · 美元结算，由 Waffo 安全收款'), '档位页应有支付方式说明');
        assert.strictEqual((rechargeVue.match(/由 Waffo 安全收款/g) || []).length, 1, '由 Waffo 安全收款只应出现一次，不能与下方说明重复');
        assert.ok(rechargeVue.includes('formatCnyReference(pack.amountUsd)'), '每张卡应取人民币参考价');
        assert.ok(rechargeVue.includes('支付宝提示"被银行拒绝"怎么办？'), 'FAQ 应有支付宝被拒问题');
        assert.ok(rechargeVue.includes('支付宝付海外商户时会从绑定的银行卡扣款，部分银行卡不支持境外交易。在支付宝付款页换一张支持境外交易的银行卡或信用卡再付即可，已失败的那次不会扣钱。'), 'FAQ 应有支付宝被拒定稿答案');
        assert.ok(rechargeVue.includes('<h2>还没有收到付款</h2>'), '超时页标题应为中性语气');
        assert.ok(rechargeVue.includes('如果已经付了，点「继续查询」；还没付可以重新打开支付页。'), '超时页说明应为定稿');
        assert.ok(!rechargeVue.includes('rc-warn-icon') && rechargeVue.includes('rc-timeout-icon'), '超时页应改为中性图标');
        assert.ok(rechargeVue.includes('name="clock"'), '超时页应使用线性时钟图标');
        assert.strictEqual((rechargeVue.match(/:disabled="checkoutOpening" @click="openCheckout"/g) || []).length, 2, '等待页与超时页都应有带进行中禁用的重新打开支付页按钮');
        assert.ok(rechargeVue.includes("checkoutOpening ? '正在打开…' : '重新打开支付页'"), '进行中按钮应显示「正在打开…」');
        assert.ok(rechargeVue.includes('rc-skeleton-packs') && /v-for="n in 4"/.test(rechargeVue), '加载中应显示 4 张骨架占位卡');
        assert.ok(rechargeVue.includes('rc-skeleton-card'), '骨架应有同尺寸卡片容器');
        assert.ok(/Promise\.allSettled\(\[loadCloud\(\{ force: true \}\), loadPacks\(\), loadBilling\(\)\]\)/.test(rechargeVue), 'loadCloud / loadPacks / loadBilling 应并行');
        assert.ok(!/await loadCloud\(\{ force: true \}\);\s*await Promise\.allSettled\(\[loadPacks\(\), loadBilling\(\)\]\)/.test(rechargeVue), '不得等 loadCloud 完成才 loadPacks');
        assert.ok(!rechargeVue.includes('正在读取充值档位…</p>\n\n            <!-- 前四档 -->'), '不要只显示一行纯文字提示');
    });

    await check('静态构建产物已存在且无 Codex / APIMart 面向用户文案泄漏', () => {
        assert.ok(fs.existsSync(path.join(root, 'static/v2/index.html')), 'static/v2/index.html 存在');
        assert.ok(fs.existsSync(path.join(root, 'static/novai-canvas/canvas.js')), 'static/novai-canvas/canvas.js 存在');
        const uiFiles = [loginGateVue, rechargeVue, meCreditsVue, creditBarTsx];
        for (const src of uiFiles) {
            assert.ok(!/\bcodex\b/i.test(src), '面向用户界面不许出现 Codex');
            assert.ok(!/\bapimart\b/i.test(src), '面向用户界面不许出现 APIMart');
        }
    });

    if (fails.length) {
        console.error('\n失败 ' + fails.length + ' 项：');
        for (const f of fails) console.error('  ✗ ' + f);
        process.exit(1);
    }
    console.log('\n全部通过（' + pass + ' 项）');
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
