#!/usr/bin/env node
/*
 * CLI 默认模型三方一致：main.py（后端默认）、web/src/.../constants.js（新版设置页）、
 * static/js/api-settings.js（旧外壳 /legacy 设置页）必须完全一致，顺序也要一致。
 * 2026-12 用户要求同步：即梦图片 5.0Pro 起、即梦视频 seedance2.0_vip 优先且 seedance2.5 排第二（VIP-only 且需 CLI 1.4.22+，不能做默认首选）、GPT CLI 聊天默认 auto。
 * 三处源码引号不同（Python 双引号、JS 单引号），抽出后统一成字符串数组比对。
 * 注意 static/js/api-settings.js 里 FHL 第三方中转商的 image_models / chat_models 是推荐预置，不是 CLI 默认值。
 *
 * 运行：node tests/test_cli_model_defaults_1214.js
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PY_SRC = path.join(ROOT, 'main.py');
const JS_SRC = path.join(ROOT, 'web/src/shell/settings/api/core/constants.js');
const LEGACY_SRC = path.join(ROOT, 'static/js/api-settings.js');

let pass = 0;
const fails = [];
const ok = (cond, msg) => { cond ? pass++ : fails.push(msg); };

function extractList(src, name, quote, label) {
    const re = new RegExp(name + '\\s*=\\s*\\[([\\s\\S]*?)\\]');
    const hit = re.exec(src);
    if (!hit) throw new Error(label + '：找不到 ' + name + ' = [...]');
    const strRe = quote === '"' ? /"([^"]*)"/g : /'([^']*)'/g;
    const out = [];
    let m;
    while ((m = strRe.exec(hit[1]))) out.push(m[1]);
    return out;
}

const clip = list => JSON.stringify(list || []);

function firstIs(list, want, label) {
    ok(list[0] === want, label + ' 第一项必须是 ' + JSON.stringify(want) + '，实际 ' + JSON.stringify(list[0] || ''));
}

function nthIs(list, index, want, label) {
    ok(list[index] === want, label + ' 第 ' + (index + 1) + ' 项必须是 ' + JSON.stringify(want) + '，实际 ' + JSON.stringify(list[index] || ''));
}

function same(list, want, label) {
    ok(clip(list) === clip(want), label + ' 必须是 ' + clip(want) + '，实际 ' + clip(list));
}

const py = fs.readFileSync(PY_SRC, 'utf8');
const js = fs.readFileSync(JS_SRC, 'utf8');
const legacy = fs.readFileSync(LEGACY_SRC, 'utf8');
const NAMES = [
    'JIMENG_DEFAULT_IMAGE_MODELS',
    'JIMENG_DEFAULT_VIDEO_MODELS',
    'CODEX_DEFAULT_IMAGE_MODELS',
    'CODEX_DEFAULT_CHAT_MODELS',
];
const lists = {};

NAMES.forEach(name => {
    let pyList = [];
    let jsList = [];
    let legacyList = [];
    try { pyList = extractList(py, name, '"', 'main.py'); } catch (e) { fails.push(e.message); }
    try { jsList = extractList(js, name, "'", 'constants.js'); } catch (e) { fails.push(e.message); }
    try { legacyList = extractList(legacy, name, "'", 'static/js/api-settings.js'); } catch (e) { fails.push(e.message); }
    lists[name] = { py: pyList, js: jsList, legacy: legacyList };
    ok(pyList.length > 0, name + ' 在 main.py 里没有解析到模型');
    ok(jsList.length > 0, name + ' 在 constants.js 里没有解析到模型');
    ok(legacyList.length > 0, name + ' 在 static/js/api-settings.js 里没有解析到模型');
    ok(clip(pyList) === clip(jsList),
        name + ' main.py 与 constants.js 不一致（顺序也要一致）：main.py=' + clip(pyList) + ' / constants.js=' + clip(jsList));
    ok(clip(jsList) === clip(legacyList),
        name + ' constants.js 与 static/js/api-settings.js 不一致（顺序也要一致）：constants.js=' + clip(jsList) + ' / api-settings.js=' + clip(legacyList));
});

const chat = lists.CODEX_DEFAULT_CHAT_MODELS;
same(chat.py, ['auto'], 'GPT CLI 聊天默认（main.py）');
same(chat.js, ['auto'], 'GPT CLI 聊天默认（constants.js）');
same(chat.legacy, ['auto'], 'GPT CLI 聊天默认（static/js/api-settings.js）');

const video = lists.JIMENG_DEFAULT_VIDEO_MODELS;
nthIs(video.py, 0, 'seedance2.0_vip', '即梦视频（main.py）');
nthIs(video.py, 1, 'seedance2.5', '即梦视频（main.py）');
nthIs(video.js, 0, 'seedance2.0_vip', '即梦视频（constants.js）');
nthIs(video.js, 1, 'seedance2.5', '即梦视频（constants.js）');
nthIs(video.legacy, 0, 'seedance2.0_vip', '即梦视频（static/js/api-settings.js）');
nthIs(video.legacy, 1, 'seedance2.5', '即梦视频（static/js/api-settings.js）');

const image = lists.JIMENG_DEFAULT_IMAGE_MODELS;
firstIs(image.py, '5.0Pro', '即梦图片（main.py）');
firstIs(image.js, '5.0Pro', '即梦图片（constants.js）');
firstIs(image.legacy, '5.0Pro', '即梦图片（static/js/api-settings.js）');

console.log('[cli-model-defaults-1214] ' + pass + ' 项通过');
if (fails.length) {
    fails.forEach(msg => console.error('  \u2717 ' + msg));
    console.error('失败 ' + fails.length + ' 项');
    process.exit(1);
}
console.log('[cli-model-defaults-1214] 全部通过');
