#!/usr/bin/env node
'use strict';
/* 2026-12-23 拆分彩色文字 → 图片层「转成文字」：有 ocrText、无 ocrText（单独识别）、撤销。 */
const path = require('path');
const assert = require('assert');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const ROOT = path.join(__dirname, '..');

global.Image = class FakeImage { constructor(){ this.naturalWidth=1024; this.naturalHeight=1024; this.onload=null; this.onerror=null; } set src(_v){ setTimeout(()=>this.onload&&this.onload(),0); } };
const mem = new Map();
global.localStorage = { getItem:k=>mem.has(k)?mem.get(k):null, setItem:(k,v)=>mem.set(k,String(v)), removeItem:k=>mem.delete(k) };
if (typeof globalThis.navigator === 'undefined') Object.defineProperty(globalThis,'navigator',{configurable:true,value:{userAgent:'node'}});
function load(entry) {
  const r = esbuild.buildSync({ entryPoints:[path.join(ROOT,entry)], bundle:true, platform:'node', format:'cjs', write:false, logLevel:'silent', loader:{'.css':'text'} });
  const m={exports:{}}; new Function('module','exports','require',r.outputFiles[0].text)(m,m.exports,require); return m.exports;
}
const model = load('novai-canvas-ui/src/canvas/canvas-next/model.ts');
const { CanvasStore } = load('novai-canvas-ui/src/canvas/canvas-next/store.ts');
const splitCloud = load('novai-canvas-ui/src/canvas/canvas-next/splitCloud.ts');
const actions = load('novai-canvas-ui/src/canvas/canvas-next/actions.ts');

const TEXT_MODEL = { id:'t::text', name:'text', vendor:'v', kind:'text' };
const IMG_MODEL = { id:'m::img', name:'img', vendor:'v', kind:'image', i2i:true, maxRefs:4 };
const PNG = 'data:image/png;base64,iVBORw0KGgo=';

function baseDoc(extraLayer = {}) {
  const src = model.withGen({ id:'src', kind:'image', x:0, y:0, w:300, h:240, text:'', data:{} }, { title:'源图', prompt:'', params:{ ...model.defaultParams('image', IMG_MODEL), model:IMG_MODEL.id }, order:[], hist:[{ url:'/assets/output/src.png', w:1000, h:800 }], hi:0 });
  const group = { id:'g1', kind:'group', x:0, y:0, w:300, h:240, text:'图层组 · 1 层', children:['l1'], data:{ layerGroup:{ sourceNodeId:'src', sourceUrl:'/assets/output/src.png', srcW:1000, srcH:800, scale:0.3, createdAt:1 } } };
  const layer = model.withGen({ id:'l1', kind:'image', x:0, y:0, w:300, h:200, text:'', data:{ layerMeta: {
    groupId:'g1', sourceNodeId:'src', layerId:'L7', bbox:{ x:10, y:20, w:400, h:120 }, z:4, role:'subject',
    srcW:1000, srcH:800, scale:0.3, type:'image', name:'粉色标签',
    png: PNG, ocrText:'拍1发4 到手价 ¥359', textGate:{ coverage:0.62, photo:0.48, structure:0.7, reason:'photo' },
    ...extraLayer,
  } } }, { title:'粉色标签', prompt:'', params:{ ...model.defaultParams('image', IMG_MODEL), model:IMG_MODEL.id }, order:[], hist:[{ url:PNG, w:400, h:120 }], hi:0 });
  return { nodes:[src, group, layer], edges:[], comments:[] };
}
function makeStore(doc) {
  const st = new CanvasStore({ kind:'bridge', available:()=>true, listModels:async()=>[TEXT_MODEL, IMG_MODEL], loadDoc:async()=>({doc,version:1}), saveDoc:async()=>({ok:true,version:2}), generate:async()=>({outputs:[]}), importAsset:async(_c,u)=>u, importRemote:async(_c,u)=>u, resolveAsset:async r=>r, editImage:async()=>({outputs:[]}), chat:async()=>'' }, 'c-layer-text');
  st.set({ doc, loaded:true, models:[TEXT_MODEL, IMG_MODEL] });
  return st;
}
let passed = 0;

(async () => {
  /* ---- 1. 有 ocrText：直接转文字，不调识别；默认还显示 PNG，双击改字后 textEdited ---- */
  {
    const st = makeStore(baseDoc());
    let fetchCalls = 0; const oldFetch = globalThis.fetch; globalThis.fetch = async () => { fetchCalls++; throw new Error('有 ocrText 不该调识别'); };
    let confirmed = 0; st.confirmAction = async (m) => { confirmed++; assert.ok(String(m).includes('会去掉这一层的底色块'), m); return true; };
    try {
      const ok = await splitCloud.convertLayerImageToText(st, 'l1');
      assert.strictEqual(ok, true, '有 ocrText：转换成功');
      assert.strictEqual(fetchCalls, 0, '有 ocrText：不调后勤/识别接口');
      assert.strictEqual(confirmed, 1, '覆盖率 0.62（混了底色块） → 先确认会去掉底色块');
      const n = st.node('l1'); const lm = model.genOf ? null : null;
      const lmeta = n.data.layerMeta;
      assert.strictEqual(n.kind, 'text', '层节点 kind → text');
      assert.strictEqual(lmeta.type, 'text', 'layerMeta.type → text');
      assert.strictEqual(lmeta.text, '拍1发4 到手价 ¥359', 'text = ocrText');
      assert.strictEqual(lmeta.textEdited, false, '默认 textEdited=false → 显示 PNG');
      assert.strictEqual(n.text, '拍1发4 到手价 ¥359', 'node.text = ocrText');
      assert.strictEqual(model.outOf(n).text, '拍1发4 到手价 ¥359', 'hist 当前版 text = ocrText');
      assert.strictEqual(lmeta.png, PNG, '默认显示原来那张 PNG');
      assert.ok(st.state.undo.length >= 1, '转换进撤销栈');
      // 双击改字：commitText 写入 textEdited（现有文字层同一条路）
      actions.commitText(st, 'l1', '改字后');
      const after = st.node('l1').data.layerMeta;
      assert.strictEqual(after.textEdited, true, '双击改字后 textEdited=true');
      assert.strictEqual(after.text, '改字后');
      assert.strictEqual(st.node('l1').text, '改字后');
    } finally { globalThis.fetch = oldFetch; }
    passed += 1;
  }

  /* ---- 2. 无 ocrText：先单独识别一次；失败 toast「这一层没认出文字」不静默 ---- */
  {
    const doc = baseDoc({ ocrText: undefined, textGate: undefined });
    const st = makeStore(doc);
    const calls = [];
    const oldFetch = globalThis.fetch;
    globalThis.fetch = async (url, init={}) => {
      const key = (init.method || 'GET') + ' ' + String(url);
      calls.push({ key, body: init.body ? JSON.parse(init.body) : null });
      if (key === 'POST /api/canvas/split/layer-ocr') return { ok:true, status:200, json: async () => ({ ok:true, ocrText:'识别到的彩色字', textGate:{ coverage:0.9, photo:0.31, structure:0.6, reason:'photo' } }) };
      throw new Error('没有 mock 这个请求：' + key);
    };
    let confirmed = 0; st.confirmAction = async (m) => { confirmed++; assert.ok(String(m).includes('会去掉这一层的底色块'), m); return true; };
    try {
      const ok = await splitCloud.convertLayerImageToText(st, 'l1');
      assert.strictEqual(ok, true, '无 ocrText：识别成功后转换成功');
      assert.strictEqual(calls.length, 1, '无 ocrText：先对这一层单独识别一次');
      assert.strictEqual(calls[0].key, 'POST /api/canvas/split/layer-ocr');
      assert.ok(calls[0].body.layer && typeof calls[0].body.layer.image === 'string', '识别请求带这一层 PNG');
      assert.deepStrictEqual(calls[0].body.layer.bbox, { x:10, y:20, w:400, h:120 }, '识别请求带 layer bbox');
      assert.strictEqual(confirmed, 1, '识别回来的覆盖率 0.9 → 仍先确认会去掉底色块');
      assert.strictEqual(st.node('l1').kind, 'text', '识别成功 → 转成文字');
      assert.strictEqual(st.node('l1').data.layerMeta.text, '识别到的彩色字');
      assert.strictEqual(st.node('l1').data.layerMeta.textEdited, false);
    } finally { globalThis.fetch = oldFetch; }
    passed += 1;
  }
  {
    const st = makeStore(baseDoc({ ocrText: undefined, textGate: undefined }));
    const oldFetch = globalThis.fetch;
    globalThis.fetch = async (url, init={}) => {
      if (String(url) === '/api/canvas/split/layer-ocr') return { ok:true, status:200, json: async () => ({ ok:true, ocrText:'' }) };
      throw new Error('unexpected ' + url);
    };
    try {
      const ok = await splitCloud.convertLayerImageToText(st, 'l1');
      assert.strictEqual(ok, false, '没认出文字 → 不转换');
      assert.strictEqual(st.node('l1').kind, 'image', '失败后仍是图片层');
      const toasts = st.state.toasts.map((t) => t.html).join(' | ');
      assert.ok(toasts.includes('这一层没认出文字'), '识别失败要 toast「这一层没认出文字」: ' + toasts);
    } finally { globalThis.fetch = oldFetch; }
    passed += 1;
  }

  /* ---- 3. 转换能撤销：store.undo() 回到图片层 ---- */
  {
    const st = makeStore(baseDoc());
    st.confirmAction = async () => true;
    const before = JSON.stringify({ kind: st.node('l1').kind, lm: st.node('l1').data.layerMeta.type });
    await splitCloud.convertLayerImageToText(st, 'l1');
    assert.strictEqual(st.node('l1').kind, 'text');
    assert.ok(st.state.undo.length >= 1, '转换前存了撤销快照');
    st.undo();
    assert.strictEqual(st.node('l1').kind, 'image', '撤销后回到图片层');
    assert.strictEqual(st.node('l1').data.layerMeta.type, 'image', '撤销后 layerMeta.type 也回 image');
    assert.strictEqual(JSON.stringify({ kind: st.node('l1').kind, lm: st.node('l1').data.layerMeta.type }), before);
    passed += 1;
  }

  console.log('[PASS] 图片层转文字：有 ocrText / 无 ocrText 单独识别 / 失败提示 / 撤销 (' + passed + ' 组)');
})().catch((e) => { console.error(e); process.exit(1); });
