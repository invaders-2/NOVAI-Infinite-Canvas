#!/usr/bin/env node
// 供应商列表只保留「已配置 Key」的供应商（has_key !== false）。
//
// 口径：p.enabled !== false && p.has_key !== false && (p[key]||[]).length。
// 没配 Key 的供应商不出现在模型/供应商下拉里；过滤后为空就真的为空，
// 不允许再被 defaultApiProviders() / 硬编码 comfly 兜底加回来。
//
// 运行：node tests/test_provider_has_key_filter.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0;
const fails = [];
const ok = (cond, msg) => { cond ? pass++ : fails.push(msg); };
const eq = (a, b, msg) => { ok(JSON.stringify(a) === JSON.stringify(b), (msg || '') + '（实际 ' + JSON.stringify(a) + '）'); };

function read(rel){
    return fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
}
function extractFn(src, name){
    const start = src.indexOf('function ' + name + '(');
    if(start < 0) throw new Error('未找到函数 ' + name);
    const end = src.indexOf('\n}', start);
    if(end < 0) throw new Error('未找到函数结尾 ' + name);
    return src.slice(start, end + 2);
}

const assetSrc = read('static/js/asset-manager.js');

// ---- 静态断言：不允许把未配置供应商兜底加回来 ----
ok(extractFn(assetSrc, 'localCaptionProviders').includes('p.has_key !== false'),
    'asset-manager localCaptionProviders 加了 has_key 过滤');

// ---- 行为断言：在沙箱里跑真实函数 ----
const PAIR = [
    {id:'a', name:'A', enabled:true, has_key:true, chat_models:['m1'], image_models:['img1'], video_models:['vid1']},
    {id:'b', name:'B', enabled:true, has_key:false, chat_models:['m2'], image_models:['img2'], video_models:['vid2']},
];
const idsOf = list => list.map(p => p.id);

// ===== 素材库 asset-manager.js =====
const assetSandbox = [
    'let apiProviders = [];',
    extractFn(assetSrc, 'localCaptionProviders'),
    'globalThis.__a = { setProviders(v){ apiProviders = v; }, list(){ return localCaptionProviders(); } };'
].join('\n');
const ao = {};
vm.runInNewContext(assetSandbox, ao, {filename:'static/js/asset-manager.js'});
const a = ao.__a;

a.setProviders(PAIR);
eq(idsOf(a.list()), ['a'], 'asset-manager localCaptionProviders 只返回已配 Key 的 a');
a.setProviders(PAIR.map(p => ({...p, has_key:false})));
eq(idsOf(a.list()), [], 'asset-manager localCaptionProviders 全无 Key 时返回空');
a.setProviders([]);
eq(idsOf(a.list()), [], 'asset-manager localCaptionProviders 无 provider 时返回空');

console.log('通过 ' + pass + '/' + (pass + fails.length));
if(fails.length){ console.log('失败:'); fails.forEach(f => console.log('  - ' + f)); process.exit(1); }
console.log('全部通过');
