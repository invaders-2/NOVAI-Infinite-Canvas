'use strict';
/*
 * 条款版本与「条款已更新，重新同意」链路的数据源：
 *   · web/src/lib/terms.js 的 TERM_VERSION / 生效日期 / 新增章节；
 *   · consentBody() 是登录门与重新同意弹窗共用的同意体（版本 + 四份条款）。
 * 条款正文改了但版本没动，老客户端就永远不会弹重新同意，所以这里把版本与关键章节钉住。
 */
const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');

(async () => {
    const mod = await import(pathToFileURL(path.join(__dirname, '..', 'web', 'src', 'lib', 'terms.js')).href);

    assert.strictEqual(mod.TERM_VERSION, '2026-12-23', 'TERM_VERSION 必须是本次发布的版本号');
    assert.deepStrictEqual(mod.TERM_POLICIES, ['terms', 'privacy', 'refund', 'acceptable']);
    assert.deepStrictEqual(mod.consentBody(), {
        version: mod.TERM_VERSION, policies: mod.TERM_POLICIES.slice(),
    });

    for (const key of mod.TERM_POLICIES) {
        assert.ok(mod.TERMS[key].meta.includes('版本 2026-12-23'), key + ' 缺版本号');
        assert.ok(mod.TERMS[key].meta.includes('生效日期 2026-12-23'), key + ' 缺生效日期');
    }

    const split = mod.TERMS.terms.sections.find(section => section[0] === 'AI 处理与图层拆分');
    assert.ok(split, '服务条款要有「AI 处理与图层拆分」一节');
    const splitText = split[1];
    for (const word of ['Google', '生成服务', '云端', '积分', '自带 Key', '不保证']) {
        assert.ok(splitText.includes(word), 'AI 处理与图层拆分缺关键词：' + word);
    }

    const privacyText = mod.TERMS.privacy.sections.map(section => section.join('')).join('\n');
    for (const word of ['72 小时', '3 天', '不经过 Shotpad 服务器', 'Google', '生成服务']) {
        assert.ok(privacyText.includes(word), '隐私政策缺关键词：' + word);
    }

    const refundText = mod.TERMS.refund.sections.map(section => section.join('')).join('\n');
    assert.ok(refundText.includes('积分售出后不支持退款'), '退款政策要写清积分售出不退款');
    assert.ok(refundText.includes('重复扣款'), '退款政策要写重复扣款可退');
    assert.ok(refundText.includes('付款成功但积分未到账'), '退款政策要写付款后积分未到账可退');
    assert.ok(!refundText.includes('未消耗的积分在你提出申请'), '旧「未消耗可退」条款必须删掉');
    assert.ok(refundText.includes('60 天'), '保留 Creem 60 天内自行决定退款');
    assert.ok(refundText.includes('购买时公布的政策'), '保留旧购买按旧政策');
    const acceptableText = mod.TERMS.acceptable.sections.map(section => section.join('')).join('\n');
    assert.ok(acceptableText.includes('Shotpad 不提供换脸功能'), '可接受使用政策要写换脸禁止');
    assert.ok(acceptableText.includes('数字人口播'), '可接受使用政策要写数字人口播禁止');
    assert.ok(mod.TERMS.refund.sections.map(s => s.join('')).join('\n').includes('Waffo'), '退款政策记录商户应为 Waffo');
    assert.ok(refundText.includes('Waffo.com Limited'), '记录商户要写明 Waffo.com Limited');
    const termsText = mod.TERMS.terms.sections.map(s => s.join('')).join('\n');
    assert.ok(termsText.includes('https://shotpad.cn'), '条款要写明官网 shotpad.cn');
    assert.ok(termsText.includes('support@shotpad.cn'), '条款要写明支持邮箱');
    assert.ok(privacyText.includes('support@shotpad.cn'), '隐私政策要写明支持邮箱');
    assert.ok(acceptableText.includes('音频驱动人物口播'), '可接受使用政策要写口播视频禁止');
    assert.ok(acceptableText.includes('未经本人同意使用真人形象'), '可接受使用政策要写真人形象同意');

    console.log('terms consent ok');
})().catch(error => {
    console.error(error && error.stack ? error.stack : error);
    process.exit(1);
});
