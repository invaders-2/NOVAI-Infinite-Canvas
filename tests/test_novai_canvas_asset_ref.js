#!/usr/bin/env node
/*
 * 素材库 → 画布：放上去的节点记住来源素材（gen.asset = 条目 id / 用途 / 产品档案），助手据此知道这是哪个产品。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const root = path.join(__dirname, '..');
function load(entry) {
  const r = esbuild.buildSync({ entryPoints: [path.join(root, entry)], bundle: true, platform: 'node', format: 'cjs', loader: { '.css': 'empty' }, write: false, logLevel: 'silent' });
  const m = { exports: {} };
  new Function('module', 'exports', 'require', r.outputFiles[0].text)(m, m.exports, require);
  return m.exports;
}
const lib = load('novai-canvas-ui/src/canvas/canvas-next/libraryAssets.ts');
const asset = { library: { categories: [{ id: 'c1', name: '产品', type: 'image', items: [
  { id: 'asset_1', name: '白鞋正面', url: '/assets/library/a.png', use: 'product', product_id: 'prod_1' },
  { id: 'asset_2', name: '无用途', url: '/assets/library/b.png' },
] }] } };
const canvas = { items: [{ id: 'cv1', name: '画布里的同一张', url: '/assets/library/a.png', canvas_kind: 'smart' }], categories: [] };
const merged = lib.mergeAssetSources(canvas, { items: [] }, asset, { library: { libraries: [] } });
const a = merged.items.find((x) => x.url === '/assets/library/a.png');
assert.strictEqual(a.assetId, 'asset_1', '画布里也有的文件补上资产库条目 id');
assert.strictEqual(a.use, 'product');
assert.strictEqual(a.productId, 'prod_1');
const b = merged.items.find((x) => x.url === '/assets/library/b.png');
assert.strictEqual(b.assetId, 'asset_2');
assert.strictEqual(b.use, undefined, '没有用途就不带');

const ui = fs.readFileSync(path.join(root, 'novai-canvas-ui/src/canvas/canvas-next/ui/Library.tsx'), 'utf8');
const place = ui.slice(ui.indexOf('export async function placeItem'), ui.indexOf('function scopeOf'));
assert.ok(place.includes('const asset = assetRefOf(it);'), 'placeItem 取来源引用');
assert.ok(place.includes('...(asset ? { asset } : {})'), '新节点写入 gen.asset');
assert.ok(place.includes('store.patchGen(target, { asset })'), '替换素材时同步来源引用');
const model = fs.readFileSync(path.join(root, 'novai-canvas-ui/src/canvas/canvas-next/model.ts'), 'utf8');
assert.ok(model.includes('asset?: AssetRef;'), 'GenData 有 asset 字段');
console.log('[PASS] 素材库 → 画布：节点记住来源素材（条目 id / 用途 / 产品档案）');

// 从素材库跨页复制，编辑器应一次读完、一次入栈，过期内容不抢占普通粘贴。
{
  // Node 20 加载画布依赖时需要 navigator。
  if (typeof globalThis.navigator === 'undefined') {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'node' } });
  }
  const { pasteAssetInbox } = load('novai-canvas-ui/src/canvas/canvas-next/actions.ts');
  const items = [{ url: '/a.png', natural_w: 800, natural_h: 400 }, { url: '/b.mp4?t=1' }, { url: '/c.wav' }];
  const inbox = new Map();
  const key = 'smart_canvas_asset_inbox';
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: k => inbox.get(k), removeItem: k => inbox.delete(k),
  } });
  const batches = [];
  const store = {
    newNode: (kind, x, y, data) => ({ id: kind, kind, x, y, ...data }),
    addNodes: (nodes, edges, options) => batches.push({ nodes, options }),
    toast() {},
  };
  const at = { x: 400, y: 300 };
  inbox.set(key, JSON.stringify({ items, ts: Date.now() }));
  assert.equal(pasteAssetInbox(store, at), true);
  assert.equal(inbox.has(key), false);
  assert.equal(pasteAssetInbox(store, at), false);
  inbox.set(key, JSON.stringify({ items, ts: Date.now() - 31 * 60000 }));
  assert.equal(pasteAssetInbox(store, at), false);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].options.select, true);
  const nodes = batches[0].nodes;
  assert.deepEqual(nodes.map(n => n.kind), ['image', 'video', 'audio']);
  assert.equal(nodes[0].w / nodes[0].h, 2);
  assert.ok(nodes[1].x > nodes[0].x && nodes[2].y > nodes[0].y);
  delete globalThis.localStorage;
}
console.log('[PASS] 跨页粘贴素材一次入栈、按类型排版，重复和超时不会触发');
