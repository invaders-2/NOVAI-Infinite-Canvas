#!/usr/bin/env node
/*
 * 用户名输入框占位文案回归（用户反馈：不要出现「例如 Weiping」这种个人名字示例）：
 *   1) 编辑资料弹窗（web/src/pages/me/MeProfileDialog.vue）和设置 → 用户（web/src/shell/settings/UserPanel.vue）
 *      的用户名输入框使用中性占位「请输入用户名」，不再包含 Weiping。
 *   2) static/v2 构建产物同步更新，不能再残留旧占位文案。
 * 跑法：node tests/test_username_placeholder.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const SOURCES = [
    'web/src/pages/me/MeProfileDialog.vue',
    'web/src/shell/settings/UserPanel.vue',
];
const PLACEHOLDER = '请输入用户名';

const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

for (const rel of SOURCES) {
    const text = read(rel);
    assert.ok(!/weiping/i.test(text), rel + ' 的用户名占位文案不再带个人名字');
    assert.ok(text.includes('placeholder="' + PLACEHOLDER + '"'), rel + ' 的用户名占位文案应为「' + PLACEHOLDER + '」');
}

let dist = '';
(function walk(dir) {
    for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        if (fs.statSync(full).isDirectory()) { walk(full); continue; }
        if (/\.(js|css|html)$/.test(name)) dist += '\n' + fs.readFileSync(full, 'utf8');
    }
})(path.join(ROOT, 'static/v2'));

assert.ok(!/weiping/i.test(dist), 'static/v2 构建产物不再残留 Weiping');
assert.ok(dist.includes(PLACEHOLDER), 'static/v2 构建产物已包含新占位文案');

console.log('[PASS] 两处用户名输入框占位文案改为「' + PLACEHOLDER + '」，构建产物同步且无个人名字');
