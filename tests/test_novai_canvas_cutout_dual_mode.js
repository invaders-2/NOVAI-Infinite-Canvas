#!/usr/bin/env node
'use strict';
/**
 * 抠图双入口：用户自己选云端（在线 · 按张计费）或本地（免费 · 首次下载组件与模型）。
 * 契约：
 *   · 「更多 → 抠图」是子浮层，触发 data-k="cutout-menu"（保留旧的 data-k="cutout"），
 *     两项 data-k="cutout-cloud" / "cutout-local"；
 *   · 云端请求不带 mode，本地请求带 mode:'local'；
 *   · 本地首次使用先查 /api/split/deps（缺组件弹窗 + 安装 + 轮询），再查本地模型状态（缺就下载，928MB 断点续传），
 *     任一步失败 / 取消都要有可读原因和「改用云端」的出口。
 * 只读源码与构建产物断言，不花模型额度。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const ui = 'novai-canvas-ui/src/canvas/canvas-next/ui/';
const registry = read(ui + 'editors/registry.tsx');
const local = read(ui + 'editors/localMatting.tsx');
const back = read('novai-canvas-ui/src/novaiBackend.ts');
const types = read('novai-canvas-ui/src/canvas/canvas-next/backend/types.ts');
const built = read('static/novai-canvas/canvas.js');

/* ---------- 入口：一个「抠图」子浮层，云端 / 本地两项 ---------- */
assert(registry.includes('data-k="cutout-menu"'), '「更多」里的抠图是带 chevron 的子浮层');
assert(registry.includes('data-k="cutout"'), '触发元素保留旧的 data-k="cutout"（老脚本还按它找入口）');
assert(registry.includes('data-k="cutout-cloud"') && registry.includes('云端抠图'), '子浮层有「云端抠图」');
assert(registry.includes('data-k="cutout-local"') && registry.includes('本地抠图'), '子浮层有「本地抠图」');
assert(registry.includes('在线 · 按张计费'), '云端项写明在线、按张计费');
assert(registry.includes('免费 · 首次下载模型'), '本地项写明免费、首次下载模型');
assert(registry.includes('openLocalMatting'), '本地入口走 localMatting 的安装 / 下载流程');
assert(!/function startCutout\(/.test(registry), '旧的单入口 startCutout 已拆成云端 / 本地两个');
assert(registry.includes('runCutout(ctl, id, "cloud")') && registry.includes('runCutout(ctl, id, "local")'), '两条入口分别以 cloud / local 运行');
assert(registry.includes('{ params: { mattingMode: mode } }'), '模式通过 params.mattingMode 传给适配器');
assert(registry.includes('if (kind === "cutout") return void startCutoutCloud(ctl, id)'), '编辑器旧入口固定走云端');
assert(/markLayerWriteback\(id, "reshape"\);\n  return runEdit\(ctl\.store, id, "cutout"/.test(registry), '抠图写回前仍打 reshape（重新抠图换轮廓）');

/* ---------- 适配器：云端不带 mode，本地带 mode:'local' ---------- */
const cloudAt = back.indexOf('const cutoutCloud');
const localAt = back.indexOf('const cutoutLocal');
assert(cloudAt >= 0 && localAt > cloudAt, '适配器有云端 / 本地两条抠图调用');
const cloudBody = back.slice(cloudAt, localAt);
const localBody = back.slice(localAt, localAt + 900);
assert(/jsonBody\(\{ url: path \}\)/.test(cloudBody), '云端抠图请求不带 mode');
assert(!/mode:\s*"local"/.test(cloudBody), '云端请求里没有 mode:"local"');
assert(/jsonBody\(\{ url: path, mode: "local" \}\)/.test(localBody), '本地抠图请求带 mode:"local"');
assert(back.includes('(req.params as { mattingMode?: string } | undefined)?.mattingMode === "local"'), 'editImage 按 params.mattingMode 分流');
assert(/const local = \(req\.params[^;]+;\n\s*try \{\n\s*return local \?/.test(back), '本地模式优先走 cutoutLocal，否则 cutoutCloud');
assert(back.includes('MATTING_MODEL_MISSING') && back.includes('MATTING_RUNTIME_MISSING') && back.includes('改用云端抠图'), '本地失败区分缺模型 / 缺组件，并指向改用云端');

/* ---------- 模型状态 / 下载 / 取消接口 ---------- */
assert(types.includes('export type MattingModelStatus') && types.includes('mattingModelStatus?()'), '类型里恢复 MattingModelStatus 与三个方法');
assert(back.includes('async mattingModelStatus()') && back.includes('async mattingModelDownload()') && back.includes('async mattingModelCancel()'), '适配器实现状态 / 下载 / 取消');
assert(back.includes('/api/matting/model/status') && back.includes('/api/matting/model/download') && back.includes('/api/matting/model/cancel'), '三个接口打到 /api/matting/model/*');
assert(back.includes('model_size_mb') && back.includes('speed_mbps') && back.includes('eta_seconds') && back.includes('attempt') && back.includes('retrying') && back.includes('cancelled'), '字段与旧版一致（体积 / 速度 / 剩余时间 / 重试 / 取消）');

/* ---------- 本地首次使用：组件 → 模型 → 自动抠图 ---------- */
assert(local.includes('/api/split/deps"') && local.includes('/api/split/deps/install') && local.includes('/api/split/deps/status'), '本地流程先查组件、可安装、轮询进度');
assert(local.includes('data-split-deps="install"') && local.includes('本地抠图组件'), '缺组件时有安装弹窗');
assert(local.includes('sources_ready === false'), '安装源没配时给可读原因，不静默');
assert(local.includes('mattingModelStatus') && local.includes('mattingModelDownload') && local.includes('mattingModelCancel'), '组件齐了就查本地模型状态，缺模型能下载 / 取消');
assert(local.includes('data-k="matting-download"'), '模型下载按钮有可断言的 data-k');
assert(local.includes('mm-bar') && local.includes('mm-meta') && local.includes('mm-err'), '下载弹窗沿用 .mm-* 样式（进度 / 读数 / 报错）');
assert(local.includes('etaText') && local.includes('speed_mbps'), '下载中显示速度与剩余时间');
assert(local.includes('上次已下载') && local.includes('接着下'), '断点续传有提示');
assert(local.includes('run()') && local.includes('store.toast("本地抠图已就绪，开始抠图")'), '模型就绪后自动开始本地抠图');
assert((local.match(/data-k="matting-cloud"/g) || []).length >= 3, '每个失败 / 取消屏都有「改用云端」出口');
assert(local.includes('改用云端'), '出口文案是「改用云端」');
assert(local.includes('下载已取消') && local.includes('组件安装失败') && local.includes('下载中断'), '取消 / 组件失败 / 下载中断都有可读中文原因');
assert(!local.includes('已下线'), '界面不再出现「本地模型已下线」这种死路');

/* ---------- 构建产物 ---------- */
['cutout-menu', 'cutout-cloud', 'cutout-local', 'matting-download', 'matting-cloud', '/api/split/deps', '本地抠图'].forEach((key) => {
  assert(built.includes(key), '构建产物包含 ' + key);
});

console.log('[PASS] 抠图双入口：云端（在线 · 按张计费）/ 本地（免费 · 首次下载组件与模型）子浮层 + 旧 data-k 保留；适配器云端不带 mode、本地带 mode:"local"；本地首用先装 /api/split/deps 组件再下 928MB 模型（断点续传 / 取消 / 重试），任一步失败或取消都能读原因并「改用云端」；构建产物已同步');
