// desktop/deep-link.js 双协议回归（shotpad:// 新协议 + novai:// 老协议），不需要 Electron。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const deepLink = require('../deep-link.js');

const TOKEN = '0123456789abcdef0123456789abcdef';

test('shotpad://share 与 novai://share 都解析成同一个 share 意图', () => {
    for (const scheme of ['shotpad', 'novai', 'SHOTPAD', 'NOVAI']) {
        const intent = deepLink.parseDeepLink(scheme + '://share/' + TOKEN);
        assert.ok(intent, scheme + ' 应能解析');
        assert.equal(intent.type, 'share');
        assert.equal(intent.token, TOKEN);
    }
});

test('shotpad:// 与 novai:// 的 collab 邀请码都识别', () => {
    assert.equal(deepLink.parseDeepLink('shotpad://collab/ABCDEF2345').code, 'ABCDEF2345');
    assert.equal(deepLink.parseDeepLink('novai://collab/ABCDEF2345').code, 'ABCDEF2345');
});

test('findDeepLinkArg 能从 argv 找到 shotpad:// 与 novai://', () => {
    assert.equal(deepLink.findDeepLinkArg(['x', 'shotpad://share/' + TOKEN]), 'shotpad://share/' + TOKEN);
    assert.equal(deepLink.findDeepLinkArg(['x', 'novai://share/' + TOKEN]), 'novai://share/' + TOKEN);
});

test('非法 shotpad 链接仍返回 null（不比老协议宽松）', () => {
    assert.equal(deepLink.parseDeepLink('shotpad://share/' + TOKEN.slice(0, 31)), null);
    assert.equal(deepLink.parseDeepLink('shotpad://user/' + TOKEN), null);
});

test('main.js 双协议注册 + package.json 协议配置', () => {
    const root = path.join(__dirname, '..');
    const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
    assert.ok(main.includes('for (const scheme of deepLink.PROTOCOLS)'), 'main.js 要循环注册 deepLink.PROTOCOLS');
    assert.ok(main.includes("setAsDefaultProtocolClient(scheme)"), '注册函数要按当前协议调用');
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const protocols = pkg.build.protocols || [];
    const schemes = protocols.flatMap((p) => p.schemes || []);
    assert.deepEqual(schemes.sort(), ['novai', 'shotpad']);
});
