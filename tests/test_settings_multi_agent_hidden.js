#!/usr/bin/env node
/*
 * 多 agent 并行已默认关闭并从设置页隐藏：
 *   · web/src/shell/settings/GeneralPanel.vue 不再有「多 agent 并行」「同时运行的 agent 上限」两行，
 *     也不再持有 multiAgent / workerLimit 状态；
 *   · commitModelRoute 只提交 { auto, strong }，不再带 multi_agent / worker_limit；
 *   · 构建产物 static/v2/ 里同样搜不到这两项文案（老用户升级后看不到入口）。
 * 跑法：node tests/test_settings_multi_agent_hidden.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const LABELS = ['多 agent 并行', '同时运行的 agent 上限'];

const panel = read('web/src/shell/settings/GeneralPanel.vue');
for (const label of LABELS) {
    assert.ok(!panel.includes(label), 'GeneralPanel.vue 不再出现「' + label + '」');
}
for (const name of ['multiAgent', 'workerLimit', 'toggleMultiAgent', 'setWorkerLimit',
                    'multi_agent', 'worker_limit']) {
    assert.ok(!panel.includes(name), 'GeneralPanel.vue 不再引用 ' + name);
}
assert.ok(
    panel.includes("body: JSON.stringify({ auto: next.auto === true, strong: String(next.strong || '') })"),
    'commitModelRoute 只提交 auto / strong'
);
assert.ok(panel.includes('画布助手 · 模型') && panel.includes('自动选模型') && panel.includes('强模型'),
    '模型卡保留自动选模型 / 强模型');

// ---- 构建产物：static/v2/ 里也不能再出现这两项 ----
const dist = path.join(root, 'static/v2');
assert.ok(fs.existsSync(dist), 'static/v2 构建产物存在');
const files = [];
(function walk(dir) {
    for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        const stat = fs.statSync(full);
        if (stat.isDirectory()) walk(full);
        else if (/\.(js|css|html)$/.test(name)) files.push(full);
    }
})(dist);
assert.ok(files.length, 'static/v2 里有打包产物');
for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const label of LABELS) {
        assert.ok(!text.includes(label),
            path.relative(root, file) + ' 不再包含「' + label + '」');
    }
}

console.log('[PASS] 多 agent 并行已从设置页源码与 static/v2 构建产物中隐藏');
