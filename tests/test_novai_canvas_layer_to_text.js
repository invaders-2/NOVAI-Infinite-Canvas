#!/usr/bin/env node
'use strict';
/* 2026-12-23 拆分彩色文字 → 图片层「转成文字」：有 ocrText、无 ocrText（单独识别）、撤销。 */
const path = require('path');
const fs = require('fs');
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
const layerGroup = load('novai-canvas-ui/src/canvas/canvas-next/layerGroup.ts');

const TEXT_MODEL = { id:'t::text', name:'text', vendor:'v', kind:'text' };
const IMG_MODEL = { id:'m::img', name:'img', vendor:'v', kind:'image', i2i:true, maxRefs:4 };
const PNG = 'data:image/png;base64,iVBORw0KGgo=';

function baseDoc(extraLayer = {}) {
  const src = model.withGen({ id:'src', kind:'image', x:0, y:0, w:300, h:240, text:'', data:{} }, { title:'源图', prompt:'', params:{ ...model.defaultParams('image', IMG_MODEL), model:IMG_MODEL.id }, order:[], hist:[{ url:'/assets/output/src.png', w:1000, h:800 }], hi:0 });
  const group = { id:'g1', kind:'group', x:0, y:0, w:300, h:240, text:'图层组 · 1 层', children:['l1'], data:{ layerGroup:{ sourceNodeId:'src', sourceUrl:'/assets/output/src.png', srcW:1000, srcH:800, scale:0.3, createdAt:1 } } };
  const layer = model.withGen({ id:'l1', kind:'image', x:0, y:0, w:300, h:200, text:'', data:{ layerMeta: {
    groupId:'g1', sourceNodeId:'src', layerId:'L7', bbox:{ x:10, y:20, w:400, h:120 }, z:4, role:'subject',
    srcW:1000, srcH:800, scale:0.3, type:'image', name:'粉色标签',
    png: PNG, thumb: PNG, ocrText:'拍1发4 到手价 ¥359', textGate:{ coverage:0.62, photo:0.48, structure:0.7, reason:'photo' },
    ocrStyle:{ fontSize:63, color:'#BD2749', fontFamily:'Noto Sans SC', fontWeight:600, lineHeight:1.12, align:'center' },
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
      assert.strictEqual(lmeta.thumb, PNG, '缩略图 thumb 也保留');
      assert.strictEqual(lmeta.style.fontSize, 63, 'style.fontSize 来自 ocrStyle（不是 bbox.h*.8 的 930）');
      assert.strictEqual(lmeta.style.color, '#BD2749', 'style.color 是实际墨色（不是 #FFFFFF）');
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
    const doc = baseDoc({ ocrText: undefined, textGate: undefined, ocrStyle: undefined });
    const st = makeStore(doc);
    const calls = [];
    const oldFetch = globalThis.fetch;
    globalThis.fetch = async (url, init={}) => {
      const key = (init.method || 'GET') + ' ' + String(url);
      calls.push({ key, body: init.body ? JSON.parse(init.body) : null });
      if (key === 'POST /api/canvas/split/layer-ocr') return { ok:true, status:200, json: async () => ({ ok:true, ocrText:'识别到的彩色字', textGate:{ coverage:0.6, photo:0.31, structure:0.6, reason:'photo' }, style:{ fontSize:33, color:'#E5517B' } }) };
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
      assert.strictEqual(st.node('l1').data.layerMeta.style.fontSize, 33, '单层 OCR 返回的 style 写进 layerMeta.style');
      assert.strictEqual(st.node('l1').data.layerMeta.style.color, '#E5517B');
    } finally { globalThis.fetch = oldFetch; }
    passed += 1;
  }
  {
    const st = makeStore(baseDoc({ ocrText: undefined, textGate: undefined, ocrStyle: undefined }));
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

  /* ---- 4. 混合层阈值放宽到 0.85：coverage 0.97（graphic 误标）不弹确认，直接转 ---- */
  {
    const st = makeStore(baseDoc({ textGate: { coverage: 0.97, photo: 0.2, structure: 0.7, reason: 'graphic' } }));
    let confirmed = 0; st.confirmAction = async () => { confirmed++; return true; };
    const ok = await splitCloud.convertLayerImageToText(st, 'l1');
    assert.strictEqual(ok, true);
    assert.strictEqual(confirmed, 0, 'coverage 0.97 的纯文字层不弹「会去掉底色块」确认');
    assert.strictEqual(st.node('l1').kind, 'text');
    passed += 1;
  }

  /* ---- 5. 无 ocrText 连点防重：同一 nodeId in-flight 锁 → 只发一次识别 ---- */
  {
    const st = makeStore(baseDoc({ ocrText: undefined, textGate: undefined, ocrStyle: undefined }));
    let fetchCalls = 0, release = null;
    const oldFetch = globalThis.fetch;
    globalThis.fetch = () => { fetchCalls++; return new Promise((resolve) => { release = resolve; }); };
    st.confirmAction = async () => true;
    try {
      const p1 = splitCloud.convertLayerImageToText(st, 'l1');
      const p2 = splitCloud.convertLayerImageToText(st, 'l1');
      assert.strictEqual(await p2, false, '同一层正在识别时，第二次点击直接忽略');
      await new Promise((r) => setImmediate(r));
      assert.strictEqual(fetchCalls, 1, '同一 nodeId 并发只发一次 /layer-ocr');
      assert.strictEqual(splitCloud.layerTextBusyOf('l1'), true, '识别中：in-flight 集合里有它');
      release({ ok: true, status: 200, json: async () => ({ ok:true, ocrText:'防连点', style:{ fontSize:20 } }) });
      assert.strictEqual(await p1, true, '第一次识别完成后正常转文字');
      assert.strictEqual(splitCloud.layerTextBusyOf('l1'), false, '完成后释放 in-flight');
      assert.strictEqual(fetchCalls, 1, '全程只识别一次');
    } finally { globalThis.fetch = oldFetch; }
    passed += 1;
  }

  /* ---- 6. 确认框点取消后缓存 ocrText / textGate / ocrStyle：下次直接转，不重复扣费 ---- */
  {
    const st = makeStore(baseDoc({ ocrText: undefined, textGate: undefined, ocrStyle: undefined }));
    let fetchCalls = 0; const oldFetch = globalThis.fetch;
    globalThis.fetch = async () => { fetchCalls++; return { ok:true, status:200, json: async () => ({ ok:true, ocrText:'缓存下来的字', textGate:{ coverage:0.5, reason:'coverage' }, style:{ fontSize:28, color:'#BD2749' } }) }; };
    let confirms = 0; st.confirmAction = async () => { confirms++; return false; };
    try {
      const first = await splitCloud.convertLayerImageToText(st, 'l1');
      assert.strictEqual(first, false, '确认框点取消 → 不转换');
      assert.strictEqual(confirms, 1); assert.strictEqual(fetchCalls, 1);
      const cached = st.node('l1').data.layerMeta;
      assert.strictEqual(st.node('l1').kind, 'image', '取消后仍是图片层');
      assert.strictEqual(cached.ocrText, '缓存下来的字', '取消也要把 ocrText 缓存回 layerMeta');
      assert.strictEqual(cached.ocrStyle.fontSize, 28, 'ocrStyle 也缓存');
      assert.strictEqual(cached.textGate.coverage, 0.5, 'textGate 也缓存');
      st.confirmAction = async () => { confirms++; return true; };
      const second = await splitCloud.convertLayerImageToText(st, 'l1');
      assert.strictEqual(second, true);
      assert.strictEqual(fetchCalls, 1, '第二次直接用缓存 → 不再调 OCR 不重复扣费');
      assert.strictEqual(confirms, 2);
      assert.strictEqual(st.node('l1').kind, 'text');
      assert.strictEqual(st.node('l1').data.layerMeta.style.fontSize, 28);
    } finally { globalThis.fetch = oldFetch; }
    passed += 1;
  }

  /* ---- 7. 编辑器里 image→text 的层写回图层组：kind / type / png / style 都不丢 ---- */
  {
    const st = makeStore(baseDoc());
    st.confirmAction = async () => true;
    await splitCloud.convertLayerImageToText(st, 'l1');
    const lm = st.node('l1').data.layerMeta;
    const outLayer = { id: lm.layerId, name: lm.name, type: 'text', role: lm.role, z: lm.z, bbox: lm.bbox,
      png: lm.png, thumb: lm.thumb, text: lm.text, style: lm.style, visible: true, textEdited: false,
      textOverlap: 0, pixelSource: 'upstream',
      meta: { ocrText: lm.ocrText, textGate: lm.textGate, ocrStyle: lm.ocrStyle } };
    const okSync = layerGroup.syncLayerGroupFromEditor(st, 'g1', { width: 1000, height: 800, layers: [outLayer] });
    assert.strictEqual(okSync, true, '编辑器里 image→text 的层能写回图层组');
    const node = st.state.doc.nodes.find((n) => n.id === 'l1') || st.state.doc.nodes.find((n) => (n.data.layerMeta||{}).layerId === 'L7');
    assert.strictEqual(node.kind, 'text', '写回后画布节点 kind = text');
    assert.strictEqual(node.data.layerMeta.type, 'text');
    assert.strictEqual(node.data.layerMeta.png, PNG, 'png 不丢');
    assert.strictEqual(node.data.layerMeta.style.fontSize, 63, 'style 不丢');
    assert.strictEqual(node.text, '拍1发4 到手价 ¥359');
    passed += 1;
  }

  /* ---- 8. SplitEditor 协议 + 工具页「转成文字」入口的静态断言 ---- */
  {
    const se = fs.readFileSync(path.join(ROOT, 'novai-canvas-ui/src/canvas/canvas-next/ui/editors/SplitEditor.tsx'), 'utf8');
    assert.ok(se.includes('ocrText?: string;') && se.includes('textGate?: LayerTextGate;') && se.includes('ocrStyle?: LayerStyle;'), 'RefineLayer 声明 ocrText / textGate / ocrStyle');
    assert.ok(se.includes('...(lm.ocrText ? { ocrText: lm.ocrText } : {})') && se.includes('...(lm.textGate ? { textGate: lm.textGate } : {})') && se.includes('...(lm.ocrStyle ? { ocrStyle: lm.ocrStyle } : {})'), 'refineSourceOf 把三层一起传进工具页 iframe');
    const tool = fs.readFileSync(path.join(ROOT, 'static/tools/split-layers/index.html'), 'utf8');
    assert.ok(tool.includes("edAct(toTextBusy ? '识别中…' : '转成文字'") && tool.includes("'to-text'"), '拆分编辑器右栏有「转成文字」按钮 + 识别中禁用文案');
    assert.ok(tool.includes('function edConvertImageToText(') && tool.includes("'/layer-ocr'"), '无 ocrText 时 POST /api/canvas/split/layer-ocr');
    assert.ok(tool.includes('function edApplyImageToText(') && tool.includes('pushHistory();'), '转文字进编辑器撤销栈');
    assert.ok(tool.includes('l.ocrStyle = style') && tool.includes('l.textEdited = false'), '转换写回 ocrStyle 且 textEdited=false');
    assert.ok(tool.includes('function edFillTextThumbs(') && tool.includes('l._textThumb'), '文字层缩略图按 alpha 外接框 + 对比底色生成');
    passed += 1;
  }

  console.log('[PASS] 图片层转文字：有 ocrText / 无 ocrText 单独识别 / 失败提示 / 撤销 (' + passed + ' 组)');
})().catch((e) => { console.error(e); process.exit(1); });
