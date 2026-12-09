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

    assert.strictEqual(mod.TERM_VERSION, '2026-12-09', 'TERM_VERSION 必须是本次发布的版本号');
    assert.deepStrictEqual(mod.TERM_POLICIES, ['terms', 'privacy', 'refund', 'acceptable']);
    assert.deepStrictEqual(mod.consentBody(), {
        version: mod.TERM_VERSION, policies: mod.TERM_POLICIES.slice(),
    });

    for (const key of mod.TERM_POLICIES) {
        assert.ok(mod.TERMS[key].meta.includes('版本 2026-12-09'), key + ' 缺版本号');
        assert.ok(mod.TERMS[key].meta.includes('生效日期 2026-12-09'), key + ' 缺生效日期');
    }

    const split = mod.TERMS.terms.sections.find(section => section[0] === 'AI 处理与图层拆分');
    assert.ok(split, '服务条款要有「AI 处理与图层拆分」一节');
    const splitText = split[1];
    for (const word of ['Google', 'APIMart', '云端', '积分', '自带 Key', '不保证']) {
        assert.ok(splitText.includes(word), 'AI 处理与图层拆分缺关键词：' + word);
    }

    const privacyText = mod.TERMS.privacy.sections.map(section => section.join('')).join('\n');
    for (const word of ['72 小时', '3 天', '不经过 NOVAI 服务器', 'Google', 'APIMart']) {
        assert.ok(privacyText.includes(word), '隐私政策缺关键词：' + word);
    }

    console.log('terms consent ok');
})().catch(error => {
    console.error(error && error.stack ? error.stack : error);
    process.exit(1);
});
