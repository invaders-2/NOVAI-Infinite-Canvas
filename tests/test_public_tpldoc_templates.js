#!/usr/bin/env node
'use strict';
/* 公共模板 TplDoc 升级回归：数据、首页入口、画布套用、种子铺开、预览。真实执行打包后的逻辑，失败 exit 1。 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const Module = require('module');
const esbuild = require(path.join(__dirname, '../novai-canvas-ui/node_modules/esbuild'));
const root = path.join(__dirname, '..');
const uiRoot = path.join(root, 'novai-canvas-ui');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const publicTemplates = JSON.parse(read('web/src/pages/home/publicTemplates.json'));
const templateById = (id) => publicTemplates.templates.find((t) => t.id === id);
const canvasRequire = Module.createRequire(path.join(uiRoot, 'package.json'));
const ts = require(path.join(uiRoot, 'node_modules/typescript'));
const sfc = require(path.join(root, 'web/node_modules/vue/compiler-sfc'));

let pass = 0;
function ok(cond, label) { assert.ok(cond, label); pass += 1; }
function eq(actual, expected, label) { assert.deepStrictEqual(actual, expected, label); pass += 1; }
function includes(haystack, needle, label) { assert.ok(String(haystack).includes(needle), label + '（缺少 ' + needle + '）'); pass += 1; }
function notIncludes(haystack, needle, label) { assert.ok(!String(haystack).includes(needle), label + '（不应包含 ' + needle + '）'); pass += 1; }

function mentionRegex() { return /@\{([A-Za-z0-9_-]+)(?:#([^}\n]{1,40}))?\}/g; }
function mentionIds(text) {
  const out = [];
  const re = mentionRegex();
  let m;
  while ((m = re.exec(String(text || '')))) out.push(m[1]);
  return out;
}

ok(mentionIds('@{outfit_stack#上半段} 与 @{brief}').join(',') === 'outfit_stack,brief', 'mention 正则兼容 #section');

async function esbuildCjs(entryFile, opts) {
  opts = opts || {};
  const options = {
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    logLevel: 'silent',
    absWorkingDir: opts.absWorkingDir || uiRoot,
    tsconfig: opts.tsconfig || path.join(uiRoot, 'tsconfig.json'),
    loader: opts.loader || { '.css': 'empty' },
    external: opts.external || [],
  };
  if (opts.stdin) options.stdin = opts.stdin; else options.entryPoints = [entryFile];
  if (opts.plugins) options.plugins = opts.plugins;
  const result = await esbuild.build(options);
  return result.outputFiles[0].text;
}
function loadCjs(code, filename) {
  const mod = { exports: {} };
  const localRequire = (spec) => canvasRequire(spec);
  new Function('exports', 'module', 'require', '__filename', '__dirname', code)(
    mod.exports, mod, localRequire, filename, path.dirname(filename)
  );
  return mod.exports;
}
function promptOf(node) {
  if (!node) return '';
  if (node.data && node.data.gen && typeof node.data.gen.prompt === 'string') return node.data.gen.prompt;
  return typeof node.prompt === 'string' ? node.prompt : '';
}
function remapPromptWithIds(text, idOf) {
  return String(text || '').replace(mentionRegex(), (_raw, id, section) => {
    const nid = idOf.get(id);
    return nid ? '@{' + nid + (section ? '#' + section : '') + '}' : '';
  });
}
function assertPromptsRemapped(doc, made, label) {
  eq(made.length, doc.nodes.length, label + ': 每个源节点都建出新节点');
  const idOf = new Map(doc.nodes.map((n, i) => [n.id, made[i].id]));
  const newIds = new Set(made.map((n) => n.id));
  const oldIds = new Set(doc.nodes.map((n) => n.id));
  for (let i = 0; i < doc.nodes.length; i++) {
    const src = doc.nodes[i];
    const nw = made[i];
    const got = promptOf(nw);
    eq(got, remapPromptWithIds(src.prompt || '', idOf), label + '/' + src.id + ' prompt 已按新 id 重写');
    ok(!mentionIds(got).some((id) => oldIds.has(id)), label + '/' + src.id + ' 新 prompt 不含旧 @ 引用');
    for (const id of mentionIds(got)) ok(newIds.has(id), label + '/' + src.id + ' 新 prompt 引用存在 ' + id);
    for (const id of mentionIds(src.prompt || '')) includes(got, '@{' + idOf.get(id), label + '/' + src.id + ' 新 prompt 含对应新引用 ' + id);
  }
}

async function main() {
/* ───────── [1] publicTemplates.json 数据契约 ───────── */
const EXPECTED_IDS = ['lookbook-suite', 'editorial-shoe-swap', 'contact-sheet', 'editorial-lighting', 'magazine-spread', 'studio-archive', 'still-life-campaign', 'lookbook-film', 'fashion-reel-relay', 'season-matrix'];
const EXPECTED_CATS = ['全部', 'Lookbook', '大片视觉', '单品静物', '时尚短片', '企划批量'];
const NODE_KINDS = ['text', 'image', 'video', 'audio', 'table', 'group'];
eq(publicTemplates.version, 2, 'publicTemplates.version === 2');
eq(publicTemplates.cats, EXPECTED_CATS, 'cats 为给定 6 项');
eq(publicTemplates.templates.map((t) => t.id), EXPECTED_IDS, '10 个模板 id 及顺序正确');
const rawTemplatesText = read('web/src/pages/home/publicTemplates.json');
for (const token of ['xhscdn', 'pinimg', 'static/images/templates', 'http://', 'https://']) {
  notIncludes(rawTemplatesText, token, 'publicTemplates.json 不含禁止来源 ' + token);
}
let totalNodes = 0;
let totalEdges = 0;
for (const tpl of publicTemplates.templates) {
  for (const field of ['id', 'title', 'cat', 'desc', 'agent', 'toast']) {
    ok(typeof tpl[field] === 'string' && tpl[field].trim().length > 0, tpl.id + ' 必有非空字符串字段 ' + field);
  }
  ok(EXPECTED_CATS.includes(tpl.cat), tpl.id + ' cat 属于给定分类');
  eq(typeof tpl.media, 'string', tpl.id + '.media 是字符串');
  eq(typeof tpl.video, 'string', tpl.id + '.video 是字符串');
  eq(typeof tpl.hasRealAssets, 'boolean', tpl.id + '.hasRealAssets 是布尔');
  eq(tpl.hasRealAssets, true, tpl.id + ' hasRealAssets === true');
  eq(tpl.media, '/static/templates/' + tpl.id + '/cover.jpg', tpl.id + ' media 指向真封面');
  ok(fs.existsSync(path.join(root, 'static/templates', tpl.id, 'cover.jpg')), tpl.id + ' 真封面文件存在');
  if (tpl.id === 'lookbook-film' || tpl.id === 'fashion-reel-relay') {
    eq(tpl.video, '/static/templates/' + tpl.id + '/cover.mp4', tpl.id + ' video 指向真封面视频');
    ok(fs.existsSync(path.join(root, 'static/templates', tpl.id, 'cover.mp4')), tpl.id + ' 真视频文件存在');
  } else {
    eq(tpl.video, '', tpl.id + ' video 为空串');
  }
  ok(tpl.doc && typeof tpl.doc === 'object', tpl.id + ' 带 doc');
  const nodes = tpl.doc.nodes;
  const edges = tpl.doc.edges;
  ok(Array.isArray(nodes) && nodes.length > 0, tpl.id + ' doc.nodes 非空');
  ok(Array.isArray(edges), tpl.id + ' doc.edges 是数组');
  totalNodes += nodes.length;
  totalEdges += edges.length;
  const ids = new Set();
  for (const n of nodes) {
    ok(n && typeof n === 'object', tpl.id + ' 节点是对象');
    ok(typeof n.id === 'string' && n.id.length > 0, tpl.id + ' 节点 id 非空字符串');
    ok(!ids.has(n.id), tpl.id + ' 节点 id 唯一: ' + n.id);
    ids.add(n.id);
    ok(NODE_KINDS.includes(n.kind), tpl.id + '/' + n.id + ' kind 合法: ' + n.kind);
    for (const coord of ['x', 'y', 'w', 'h']) {
      ok(typeof n[coord] === 'number' && Number.isFinite(n[coord]), tpl.id + '/' + n.id + ' ' + coord + ' 是有限数值');
    }
    ok(n.w > 0 && n.h > 0, tpl.id + '/' + n.id + ' w/h 为正');
    ok(typeof n.title === 'string' && typeof n.text === 'string' && typeof n.prompt === 'string', tpl.id + '/' + n.id + ' title/text/prompt 是字符串');
  }
  for (const n of nodes) {
    if (n.kind === 'group') ok(Array.isArray(n.children), tpl.id + '/' + n.id + ' group 有 children 数组');
    if (Array.isArray(n.children)) for (const child of n.children) ok(ids.has(child), tpl.id + '/' + n.id + ' child 存在: ' + child);
  }
  for (const e of edges) {
    ok(e && typeof e.id === 'string' && e.id.length > 0, tpl.id + ' edge 有 id');
    ok(typeof e.from === 'string' && ids.has(e.from), tpl.id + ' edge.from 在本模板: ' + e.from);
    ok(typeof e.to === 'string' && ids.has(e.to), tpl.id + ' edge.to 在本模板: ' + e.to);
    ok(e.from !== e.to, tpl.id + ' edge 无自环: ' + e.id);
  }
  for (const n of nodes) {
    for (const field of ['prompt', 'text']) {
      const text = String(n[field] || '');
      const re = mentionRegex();
      let m;
      while ((m = re.exec(text))) ok(ids.has(m[1]), tpl.id + '/' + n.id + '/' + field + ' 的 @ 引用存在: ' + m[1]);
    }
  }
}
eq(totalNodes, 55, '10 套总节点数 55');
eq(totalEdges, 54, '10 套总边数 54');
const look = templateById('lookbook-suite');
const lookStacks = look.doc.nodes.filter((n) => n.kind === 'group' && n.data && n.data.stack === true);
ok(lookStacks.length >= 1, 'lookbook-suite 有 data.stack === true 的堆叠节点');
ok(lookStacks.some((n) => Array.isArray(n.children) && n.children.length >= 2), 'lookbook-suite 堆叠节点 children.length >= 2');
const lookStack = lookStacks.find((n) => Array.isArray(n.children) && n.children.length >= 2);
const lookStackKids = lookStack.children;
const lookModel = look.doc.nodes.find((n) => n.title === '模特定妆照');
const lookBrief = look.doc.nodes.find((n) => n.kind === 'text' && n.data && n.data.slot === 'brief');
const lookShotFull = look.doc.nodes.find((n) => n.title === '全身 Lookbook 大片');
const lookShotHalf = look.doc.nodes.find((n) => n.title === '半身情绪肖像');
const lookShotDetail = look.doc.nodes.find((n) => n.title === '面料与材质微距');
ok(!!(lookModel && lookBrief && lookShotFull && lookShotHalf && lookShotDetail), 'lookbook-suite 按标题找到模特/简报/三张成片节点');
const shoe = templateById('editorial-shoe-swap');
const shoeStacks = shoe.doc.nodes.filter((n) => n.kind === 'group' && n.data && n.data.stack === true);
ok(shoeStacks.length >= 1, 'editorial-shoe-swap 有 data.stack === true 的堆叠节点');
ok(shoeStacks.some((n) => Array.isArray(n.children) && n.children.length >= 2), 'editorial-shoe-swap 堆叠节点 children.length >= 2');
const season = templateById('season-matrix');
const tables = season.doc.nodes.filter((n) => n.kind === 'table');
eq(tables.length, 1, 'season-matrix 有一个 table 节点');
const seasonTable = tables[0];
eq(seasonTable.id, 'lookbook_table', 'season-matrix 保留 lookbook_table 表格节点');
ok(seasonTable.table && typeof seasonTable.table === 'object', 'season-matrix table 节点带 table 数据');
ok(typeof seasonTable.table.title === 'string' && seasonTable.table.title.trim().length > 0, 'season-matrix table.title 非空');
eq(seasonTable.table.columns.length, 4, 'season-matrix columns 数 4');
eq(seasonTable.table.rows.length, 4, 'season-matrix rows 数 4');
for (const col of seasonTable.table.columns) ok(typeof col === 'string' && col.trim().length > 0, 'season-matrix 列标题是非空字符串: ' + col);
for (const row of seasonTable.table.rows) {
  eq(row.length, 4, 'season-matrix 每行 4 列');
  for (const cell of row) ok(typeof cell === 'string' && cell.trim().length > 0, 'season-matrix 单元格是非空字符串');
}
const seasonOutputs = season.doc.nodes.filter((n) => n.kind === 'image');
eq(seasonOutputs.length, 4, 'season-matrix 有 4 个已带真图的输出节点');
for (const outNode of seasonOutputs) {
  ok(typeof outNode.asset === 'string' && outNode.asset.startsWith('/static/templates/season-matrix/'), 'season-matrix 输出节点带本地真图: ' + outNode.id);
  ok(fs.existsSync(path.join(root, outNode.asset.replace(/^\//, ''))), 'season-matrix 输出图片文件存在: ' + outNode.asset);
  ok(season.doc.edges.some((e) => e.from === seasonTable.id && e.to === outNode.id), 'season-matrix 输出节点由 lookbook_table 连入: ' + outNode.id);
}
const allVideos = [];
for (const tpl of publicTemplates.templates) for (const n of tpl.doc.nodes) if (n.kind === 'video') allVideos.push({ tid: tpl.id, node: n });
ok(allVideos.length >= 3, '存在 3 个视频节点');
ok(allVideos.every((x) => x.node.params && typeof x.node.params.mode === 'string' && x.node.params.mode.length > 0), '所有视频节点显式带 params.mode');
const videoNode = (tid, nid) => {
  const n = templateById(tid).doc.nodes.find((x) => x.id === nid);
  ok(n && n.kind === 'video', tid + '/' + nid + ' 是 video 节点');
  return n;
};
eq(videoNode('lookbook-film', 'runway_clip').params.mode, '首帧', 'lookbook-film.runway_clip mode=首帧');
eq(videoNode('fashion-reel-relay', 'shot_1').params.mode, '首帧', 'fashion-reel-relay.shot_1 mode=首帧');
eq(videoNode('fashion-reel-relay', 'shot_2').params.mode, '首尾帧', 'fashion-reel-relay.shot_2 mode=首尾帧');
console.log('[1] publicTemplates.json 数据契约：' + pass + ' 项通过');

/* ───────── [2] templates.js 打包 require ───────── */
const templatesCode = await esbuildCjs(path.join(root, 'web/src/pages/home/templates.js'), { absWorkingDir: root });
const templatesMod = loadCjs(templatesCode, path.join(root, 'web/src/pages/home/templates.js'));
const tplSrc = read('web/src/pages/home/templates.js');
includes(tplSrc, "import publicTemplates from './publicTemplates.json'", 'templates.js 引 publicTemplates.json');
includes(tplSrc, 'export const CATS = publicTemplates.cats;', 'templates.js CATS 来自 publicTemplates.cats');
includes(tplSrc, 'export const TEMPLATES = publicTemplates.templates;', 'templates.js TEMPLATES 来自 publicTemplates.templates');
includes(tplSrc, "TEMPLATE_MAP['batch'] = TEMPLATE_MAP['season-matrix'];", "templates.js TEMPLATE_MAP.batch 别名");
eq(templatesMod.TEMPLATES.length, 10, 'TEMPLATES.length === 10');
ok(templatesMod.TEMPLATES.every((t) => t.id !== 'batch'), 'TEMPLATES 不含 id batch');
ok(templatesMod.TEMPLATE_MAP['batch'] && templatesMod.TEMPLATE_MAP['batch'] === templatesMod.TEMPLATE_MAP['season-matrix'], 'TEMPLATE_MAP[batch] 与 season-matrix 同一对象');
eq(templatesMod.TEMPLATE_MAP['batch'].id, 'season-matrix', 'TEMPLATE_MAP[batch].id === season-matrix');
eq(templatesMod.CATS, EXPECTED_CATS, 'CATS 6 项');
eq(templatesMod.SEED_PREFIX, 'novai_canvas_seed:', 'SEED_PREFIX === novai_canvas_seed:');
eq(templatesMod.TEMPLATES.map((t) => t.id), EXPECTED_IDS, '导出的模板 id 顺序一致');
console.log('[2] templates.js 导出：' + pass + ' 项累计通过');

/* ───────── [3] TemplatePreview.tsx loadHomeEntries / toPreviewDoc ───────── */
const previewMod = loadCjs(await esbuildCjs(path.join(uiRoot, 'src/canvas/canvas-next/ui/TemplatePreview.tsx'), {
  external: ['react', 'react-dom', 'react/jsx-runtime', 'react/jsx-dev-runtime'],
}), path.join(uiRoot, 'src/canvas/canvas-next/ui/TemplatePreview.tsx'));
const homeResult = await previewMod.loadHomeEntries();
eq(homeResult.error, '', 'loadHomeEntries 无错误');
eq(homeResult.entries.length, 10, 'loadHomeEntries 返回 10 entries');
for (const e of homeResult.entries) {
  const tpl = templateById(e.id);
  ok(!!tpl, 'entry 对应 DTO 模板: ' + e.id);
  ok(!('home' in e), e.id + ' 是 doc 分支（无 home）');
  ok(e.doc && Array.isArray(e.doc.nodes) && e.doc.nodes.length > 0, e.id + ' entry.doc.nodes 非空');
  eq(e.cover, '/static/templates/' + e.id + '/cover.jpg', e.id + ' cover 指向真封面');
  ok(fs.existsSync(path.join(root, 'static/templates', e.id, 'cover.jpg')), e.id + ' loadHomeEntries cover 文件存在');
  eq(e.category, tpl.cat, e.id + ' category === cat');
  ok(typeof e.agent === 'string' && e.agent.length > 0, e.id + ' agent 非空');
  eq(e.nodes, e.doc.nodes.length, e.id + ' nodes === doc.nodes.length');
  eq(e.edges, e.doc.edges.length, e.id + ' edges === doc.edges.length');
  eq(e.name, tpl.title, e.id + ' name === title');
  eq(e.summary, tpl.desc, e.id + ' summary === desc');
}
const expectedCats = EXPECTED_CATS.filter((c) => c !== '全部');
eq(Object.keys(homeResult.cats).sort(), expectedCats.slice().sort(), 'loadHomeEntries cats 为 5 个非「全部」分类');
for (const c of expectedCats) eq(homeResult.cats[c], c, 'cats 映射 ' + c);
eq(previewMod.toPreviewDoc({ nodes: [], edges: [] }), null, 'toPreviewDoc 空 nodes 返回 null');
eq(previewMod.toPreviewDoc({ nodes: 'not-array' }), null, 'toPreviewDoc 非数组 nodes 返回 null');
eq(previewMod.toPreviewDoc(null), null, 'toPreviewDoc null 返回 null');
eq(previewMod.toPreviewDoc({}), null, 'toPreviewDoc 缺 nodes 返回 null');
const validPreviewDoc = previewMod.toPreviewDoc(look.doc);
ok(validPreviewDoc && validPreviewDoc.nodes.length === 8 && validPreviewDoc.edges.length === 8, 'toPreviewDoc 接受真实 lookbook-suite doc');

/* P1-1：真实画布只存在 data.gen.* / data.table 时，toPreviewDoc 在读取前补齐顶层规范字段 */
const rawCanvasShape = {
  nodes: [
    { id: 'img', kind: 'image', x: 0, y: 0, w: 100, h: 100, data: { slot: 'ref', gen: { title: '真实标题', prompt: '提示词 @{img}', params: { ratio: '3:4' }, hist: [{ url: '/a.png' }, { url: '/b.png' }], hi: 1 } } },
    { id: 'img2', kind: 'image', x: 0, y: 0, w: 100, h: 100, title: '顶层标题优先', data: { gen: { title: '不应覆盖', prompt: '', params: { ratio: '1:1' }, hist: [] } } },
    { id: 'txt', kind: 'text', x: 0, y: 0, w: 100, h: 100, text: '顶层旧文本（在真实画布里是标题）', data: { slot: 'brief', gen: { title: '文本标题', prompt: '', hist: [{ text: '旧正文' }, { text: '当前正文' }], hi: 1 } } },
    { id: 'tbl', kind: 'table', x: 0, y: 0, w: 100, h: 100, data: { gen: { title: '' }, table: { title: '真实表名', columns: ['a', 'b'], rows: [['1', '2']], sourceId: 'txt' } } },
    { id: 'grp', kind: 'group', x: 0, y: 0, w: 100, h: 100, text: '分组标题回退', children: ['img', 'img2', 'txt', 'tbl'], data: { stack: true, slot: 'ref' } },
  ],
  edges: [],
};
const rawShapeSnapshot = JSON.stringify(rawCanvasShape);
const normDoc = previewMod.toPreviewDoc(rawCanvasShape);
ok(!!normDoc, 'toPreviewDoc 接受真实 data.gen.* / data.table 形态的 doc');
const normById = new Map((normDoc ? normDoc.nodes : []).map((n) => [n.id, n]));
eq(normById.get('img').title, '真实标题', 'toPreviewDoc 从 data.gen.title 补齐 title');
eq(normById.get('img').prompt, '提示词 @{img}', 'toPreviewDoc 从 data.gen.prompt 补齐 prompt');
eq(normById.get('img').params, { ratio: '3:4' }, 'toPreviewDoc 从 data.gen.params 补齐 params');
eq(normById.get('img').data.slot, 'ref', 'toPreviewDoc 保留 data.slot');
eq(normById.get('img2').title, '顶层标题优先', 'toPreviewDoc 顶层 title 优先于 data.gen.title');
eq(normById.get('txt').text, '当前正文', 'toPreviewDoc text 取 data.gen.hist[hi].text（非顶层旧值）');
eq(normById.get('txt').title, '文本标题', 'toPreviewDoc text 节点 title 回退 data.gen.title');
eq(normById.get('tbl').title, '真实表名', 'toPreviewDoc table title 回退 data.table.title');
eq(normById.get('tbl').table, { title: '真实表名', columns: ['a', 'b'], rows: [['1', '2']], sourceId: 'txt' }, 'toPreviewDoc 从 data.table 补齐 table');
eq(normById.get('grp').title, '分组标题回退', 'toPreviewDoc group title 回退 raw.text');
eq(normById.get('grp').data.stack, true, 'toPreviewDoc 保留 group data.stack');
eq(JSON.stringify(rawCanvasShape), rawShapeSnapshot, 'toPreviewDoc 不修改传入的 raw doc');
console.log('[3] loadHomeEntries：' + pass + ' 项累计通过');

/* ───────── [4] coverOf 优先级：源检查 + 行为执行 ───────── */
const chromeSrc = read('novai-canvas-ui/src/canvas/canvas-next/ui/Chrome.tsx');
const panelStart = chromeSrc.indexOf('function TemplatesPanel');
const panelEnd = chromeSrc.indexOf('function TplGallery', panelStart);
ok(panelStart > 0 && panelEnd > panelStart, 'Chrome.tsx 可切出 TemplatesPanel 段');
const panelSrc = chromeSrc.slice(panelStart, panelEnd);
const coverLineMatch = panelSrc.match(/const coverOf =[^\n]*;\n/);
ok(!!coverLineMatch, 'TemplatesPanel 内找到 coverOf 定义');
const coverStatement = coverLineMatch ? coverLineMatch[0].trim().replace(/;$/, '') : '';
includes(coverStatement, 't.cover', 'coverOf 含 t.cover');
includes(coverStatement, '!coverBad', 'coverOf 含 !coverBad');
includes(coverStatement, 't.home?.media', 'coverOf 含 t.home?.media');
includes(coverStatement, 'thumbs[thumbKey(t)]', 'coverOf 含 thumbs[thumbKey(t)]');
notIncludes(chromeSrc, 'market-previews', 'Chrome.tsx 不再出现 market-previews');
notIncludes(chromeSrc, 'tplCoverUrl', 'Chrome.tsx 不再出现 tplCoverUrl');
notIncludes(chromeSrc, './market-previews/', 'Chrome.tsx 不再出现 ./market-previews/');
const coverArrow = coverStatement.replace(/^const coverOf = /, '');
const coverBody = coverArrow.replace(/^\(t: TplEntry\)\s*=>\s*/, '');
ok(coverBody !== coverArrow && coverBody.indexOf('t.cover') >= 0, 'coverOf 箭头体可抽出');
includes(coverStatement, 't.home?.media && !coverBad[t.id]', 'coverOf 的 t.home?.media 分支也检查 !coverBad');
const coverBad = { bad: true };
const thumbs = { '480:dark:thumb-only': '/thumb-only.png', '480:dark:bad': '/bad-thumb.png' };
const thumbKey = (t) => '480:dark:' + t.id;
const evalCover = new Function('coverBad', 'thumbs', 'thumbKey', 't', 'return (' + coverBody + ');');
const coverOf = (t) => evalCover(coverBad, thumbs, thumbKey, t);
eq(coverOf({ id: 'with-cover', cover: '/cover.png' }), '/cover.png', 'coverOf 优先 t.cover');
eq(coverOf({ id: 'bad', cover: '/broken.png', home: { media: '/media.png' } }), '/bad-thumb.png', 'coverBad 时 t.cover 与 t.home.media 都回退缩略图');
eq(coverOf({ id: 'bad', home: { media: '/home-media.png' } }), '/bad-thumb.png', 'coverBad 时单纯 t.home.media 分支也回退缩略图');
eq(coverOf({ id: 'home', home: { media: '/home-media.png' } }), '/home-media.png', 'coverOf 无 t.cover 时取 t.home.media');
eq(coverOf({ id: 'thumb-only' }), '/thumb-only.png', 'coverOf 回退 thumbs[thumbKey(t)]');
eq(coverOf({ id: 'empty' }), '', 'coverOf 全空返回空串');
console.log('[4] coverOf：' + pass + ' 项累计通过');

/* ───────── [5] Chrome.createFromTemplate：真实 publicTemplates doc 套用 ───────── */
function makeStub() {
  const fn = function () { return proxy; };
  const proxy = new Proxy(fn, {
    get(_target, key) {
      if (key === 'then') return undefined;
      if (key === '__esModule') return true;
      if (key === Symbol.toPrimitive) return () => '';
      return proxy;
    },
    apply() { return proxy; },
    construct() { return {}; },
  });
  return proxy;
}
function withFallback(overrides) {
  return new Proxy(overrides, {
    get(target, key) {
      if (key in target) return target[key];
      if (key === '__esModule') return true;
      if (key === 'then') return undefined;
      if (key === Symbol.toPrimitive) return () => '';
      return makeStub();
    },
  });
}
function loadTs(rel, resolveRequire) {
  const out = ts.transpileModule(read(rel), {
    fileName: rel,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const mod = { exports: {} };
  const localRequire = (spec) => (resolveRequire ? resolveRequire(spec) : makeStub());
  new Function('exports', 'module', 'require', out)(mod.exports, mod, localRequire);
  return mod.exports;
}
const uidState = { seq: 0 };
const modelStub = {
  uid: (prefix) => (prefix || 'n') + (++uidState.seq),
  cloneParams: (v) => clone(v),
  defaultParams: (kind) => {
    if (kind === 'video') return { ratio: '16:9', dur: 5 };
    if (kind === 'image') return { ratio: '1:1' };
    return {};
  },
  isGenKind: (k) => ['text', 'image', 'video', 'audio'].includes(k),
  inputsOf: (doc, id) => (doc && Array.isArray(doc.edges) ? doc.edges : [])
    .filter((e) => e.to === id)
    .map((e) => ({ node: (doc.nodes || []).find((n) => n.id === e.from) }))
    .filter((x) => x.node),
  NODE_TAG: {}, TYPE_ICON: {}, TYPE_LABEL: {},
};
const mentionsStub = {
  MENTION_RE: /@\{([A-Za-z0-9_-]+)(?:#([^}\n]{1,40}))?\}/g,
  mentionToken: (id, section) => '@{' + id + (section ? '#' + section : '') + '}',
  plainPrompt: (p) => p || '',
};
const tableStub = {
  emptyTable: () => ({ kind: 'table', version: 1, title: '多维表格', columns: ['字段 1', '字段 2', '字段 3'], rows: [['', '', ''], ['', '', ''], ['', '', '']] }),
  withTable: (node, table) => ({ ...node, text: table.title, data: { ...(node.data && typeof node.data === 'object' ? node.data : {}), table } }),
};
const chrome = loadTs('novai-canvas-ui/src/canvas/canvas-next/ui/Chrome.tsx', (spec) => {
  if (spec === '../model') return withFallback(modelStub);
  if (spec === '../mentions') return withFallback(mentionsStub);
  if (spec === '../table') return withFallback(tableStub);
  return makeStub();
});
ok(typeof chrome.asTplDoc === 'function', 'Chrome.tsx 导出 asTplDoc');
ok(typeof chrome.createFromTemplate === 'function', 'Chrome.tsx 导出 createFromTemplate');

function buildFakeNode(kind, x, y, fields, uidFn) {
  const f = fields || {};
  const { id, w, h, title, text, hist, hi, manual, prompt, params, ...rest } = f;
  const sizes = { image: [240, 240], video: [320, 180], text: [320, 240], audio: [240, 120] };
  const size = sizes[kind] || [260, 180];
  const gen = Object.assign({}, clone(rest) || {}, {
    title: title == null ? '' : String(title),
    prompt: prompt == null ? '' : String(prompt),
    params: params ? clone(params) : {},
    hist: hist ? clone(hist) : [],
    hi: hi || 0,
    order: [],
  });
  if (manual !== undefined) gen.manual = manual;
  return {
    id: id || uidFn(kind), kind, x: Math.round(x), y: Math.round(y),
    w: w == null ? size[0] : w, h: h == null ? size[1] : h,
    text: '', data: { gen },
  };
}
function makeCanvasStore(opts) {
  opts = opts || {};
  const videoModes = opts.modes || ['首帧', '首尾帧'];
  const store = {
    state: { doc: { nodes: [], edges: [] }, ui: { sel: new Set(), edge: null } },
    modes: videoModes,
    defaultModel(kind) {
      if (kind === 'video') return opts.noVideoModel ? undefined : { id: 'fake-video', modes: store.modes };
      if (kind === 'image') return { id: 'fake-image' };
      if (kind === 'text') return { id: 'fake-text' };
      if (kind === 'audio') return { id: 'fake-audio' };
      return undefined;
    },
    modelOf(node) {
      if (node && node.kind === 'video') return opts.noVideoModel ? undefined : { id: 'fake-video', modes: store.modes };
      return undefined;
    },
    node(id) { return store.state.doc.nodes.find((n) => n.id === id); },
    newNode(kind, x, y, fields) { return buildFakeNode(kind, x, y, fields, modelStub.uid); },
    addNodes(nodes, edges) {
      store.state.doc = {
        ...store.state.doc,
        nodes: [...store.state.doc.nodes, ...nodes],
        edges: [...store.state.doc.edges, ...(edges || [])],
      };
    },
    patchGen(id, patch) {
      const n = store.node(id);
      if (!n) throw new Error('patchGen 找不到节点 ' + id);
      const g = n.data.gen;
      const next = typeof patch === 'function' ? patch(g) : patch;
      Object.assign(g, clone(next) || {});
    },
    setUI(patch) { store.state.ui = { ...store.state.ui, ...patch }; },
    setView(view) { store.state.view = view; },
    toast() {},
    saveNow() { return Promise.resolve(); },
  };
  return store;
}
function makeCtl(store) {
  return { store, center: () => ({ x: 500, y: 400 }), fitTo: () => {} };
}
function tplEntry(tpl, doc) {
  return {
    id: tpl.id, name: tpl.title, summary: tpl.desc, tags: [], chips: [], category: tpl.cat,
    steps: [], publishedAt: 0, nodes: doc.nodes.length, edges: doc.edges.length, doc,
  };
}
function countImageInputs(doc, targetId) {
  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  return doc.edges.filter((e) => e.to === targetId && byId.get(e.from) && byId.get(e.from).kind === 'image').length;
}
function runCreate(templateId, mutate, opts) {
  const tpl = templateById(templateId);
  const doc = clone(tpl.doc);
  if (mutate) mutate(doc);
  uidState.seq = 0;
  const store = makeCanvasStore(opts);
  const before = JSON.stringify(doc);
  const ret = chrome.createFromTemplate(makeCtl(store), tplEntry(tpl, doc));
  eq(JSON.stringify(doc), before, templateId + ' createFromTemplate 不修改传入 doc');
  return { ret, store, made: store.state.doc.nodes, edges: store.state.doc.edges, doc, src: tpl.doc };
}

/* lookbook-suite：group/data.stack/children/prompt 重映射 */
const madeLook = runCreate('lookbook-suite');
eq(madeLook.ret, { nodes: 8, edges: 8 }, 'createFromTemplate lookbook-suite 返回 8 节点 8 连线');
eq(madeLook.made.length, 8, 'lookbook-suite 新建 8 个节点');
eq(madeLook.edges.length, 8, 'lookbook-suite 新建 8 条边');
const newLookIds = madeLook.made.map((n) => n.id);
eq(new Set(newLookIds).size, 8, 'lookbook-suite 新节点 id 唯一');
const oldLookIds = new Set(madeLook.doc.nodes.map((n) => n.id));
ok(newLookIds.every((id) => !oldLookIds.has(id)), 'lookbook-suite 新 id 全部不是源 id');
for (let i = 0; i < madeLook.doc.nodes.length; i++) {
  eq(madeLook.made[i].kind, madeLook.doc.nodes[i].kind, 'lookbook-suite 节点顺序/类型对应 ' + madeLook.doc.nodes[i].id);
}
const lookIdOf = new Map(madeLook.doc.nodes.map((n, i) => [n.id, madeLook.made[i].id]));
const lookIndex = (id) => madeLook.doc.nodes.findIndex((n) => n.id === id);
const madeStack = madeLook.made[lookIndex(lookStack.id)];
ok(madeStack && madeStack.kind === 'group', '套用后堆叠组仍为 group');
eq(madeStack.data && madeStack.data.stack, true, '套用后堆叠组仍带 data.stack === true');
eq(madeStack.data && madeStack.data.slot, 'ref', '套用后堆叠组保留 data.slot === ref');
eq(madeStack.children, lookStackKids.map((id) => lookIdOf.get(id)), '套用后堆叠组 children 指向本次新 id 且顺序一致');
eq(madeStack.children.length, lookStackKids.length, '套用后堆叠组 children 数量与源一致');
ok(madeStack.children.every((id) => newLookIds.includes(id) && !oldLookIds.has(id)), 'children 全部是新 id 且存在');
const srcStack = lookStack;
eq(madeStack.data, srcStack.data, '套用后 group data 完整深拷贝');
ok(madeStack.data !== srcStack.data, '套用后 group data 不与源共享引用');
assertPromptsRemapped(madeLook.doc, madeLook.made, 'createFromTemplate lookbook-suite');
const madeShotFull = madeLook.made[lookIndex(lookShotFull.id)];
for (const node of [lookStack, lookModel, lookBrief]) includes(promptOf(madeShotFull), '@{' + lookIdOf.get(node.id), 'lookbook-suite shot_full 新 prompt 引用新 ' + node.id);
eq(madeLook.edges.map((e) => [e.from, e.to]).sort(), madeLook.doc.edges.map((e) => [lookIdOf.get(e.from), lookIdOf.get(e.to)]).sort(), 'lookbook-suite 连线两端全部重映射到新 id');
for (const e of madeLook.edges) {
  ok(newLookIds.includes(e.from) && newLookIds.includes(e.to), 'lookbook-suite 新边两端均为新 id: ' + e.id);
  ok(!oldLookIds.has(e.from) && !oldLookIds.has(e.to), 'lookbook-suite 新边不含旧 id');
}

/* season-matrix：table 4x4 + sourceId 指向新 text id */
const madeSeason = runCreate('season-matrix');
eq(madeSeason.ret, { nodes: 6, edges: 5 }, 'createFromTemplate season-matrix 返回 6 节点 5 连线');
eq(madeSeason.made.length, 6, 'season-matrix 新建 6 节点');
const seasonIdOf = new Map(madeSeason.doc.nodes.map((n, i) => [n.id, madeSeason.made[i].id]));
const madeTable = madeSeason.made[madeSeason.doc.nodes.findIndex((n) => n.id === 'lookbook_table')];
const madeGuide = madeSeason.made[madeSeason.doc.nodes.findIndex((n) => n.id === 'season_guide')];
ok(madeTable && madeTable.kind === 'table', 'season-matrix 建出 table 节点');
ok(madeTable.data && madeTable.data.table, 'season-matrix 新 table 带 data.table');
eq(madeTable.data.table.columns, seasonTable.table.columns, 'createFromTemplate table 完整复制 4 列');
eq(madeTable.data.table.rows, seasonTable.table.rows, 'createFromTemplate table 完整复制 4 行文字');
eq(madeTable.data.table.columns.length, 4, 'createFromTemplate table 4 列');
eq(madeTable.data.table.rows.length, 4, 'createFromTemplate table 4 行');
eq(madeTable.data.table.title, seasonTable.table.title, 'createFromTemplate table.title 保留');
eq(madeTable.data.table.sourceId, madeGuide.id, 'createFromTemplate table.sourceId 指向新 season_guide id');
ok(madeTable.data.table.sourceId !== 'season_guide', 'createFromTemplate table.sourceId 不是旧 id');
eq(madeGuide.kind, 'text', 'season-matrix 新 season_guide 是 text');
const madeSeasonOuts = ['look_01', 'look_02', 'look_03', 'look_04'].map((id) => madeSeason.made[madeSeason.doc.nodes.findIndex((n) => n.id === id)]);
eq(madeSeason.edges.map((e) => [e.from, e.to]), [[madeGuide.id, madeTable.id], ...madeSeasonOuts.map((n) => [madeTable.id, n.id])], 'season-matrix 新边 guide -> table -> 4 张成片为新 id');
eq(madeSeason.made[0].data.gen.hist[0].text, season.doc.nodes[0].text, 'season-matrix 新 text 保留总纲文案');
assertPromptsRemapped(madeSeason.doc, madeSeason.made, 'createFromTemplate season-matrix');

/* fashion-reel-relay：显式 mode 优先；无显式 mode 按图片输入推断 */
const madeReel = runCreate('fashion-reel-relay');
eq(madeReel.ret, { nodes: 5, edges: 5 }, 'createFromTemplate fashion-reel-relay 返回 5 节点 5 连线');
const reelIdOf = new Map(madeReel.doc.nodes.map((n, i) => [n.id, madeReel.made[i].id]));
const madeShot1 = madeReel.made[madeReel.doc.nodes.findIndex((n) => n.id === 'shot_1')];
const madeShot2 = madeReel.made[madeReel.doc.nodes.findIndex((n) => n.id === 'shot_2')];
eq(madeShot1.kind, 'video', 'fashion-reel-relay shot_1 是 video');
eq(madeShot1.data.gen.params.mode, '首帧', 'createFromTemplate 显式 mode shot_1 仍是 首帧');
eq(madeShot2.data.gen.params.mode, '首尾帧', 'createFromTemplate 显式 mode shot_2 仍是 首尾帧');
ok(madeShot2.data.gen.params.mode !== undefined, '显式 mode 套用后仍存在');
assertPromptsRemapped(madeReel.doc, madeReel.made, 'createFromTemplate fashion-reel-relay');
eq(countImageInputs(madeReel.doc, 'shot_1'), 1, 'fashion-reel-relay shot_1 上游图片 1 张');
eq(countImageInputs(madeReel.doc, 'shot_2'), 2, 'fashion-reel-relay shot_2 上游图片 2 张');
const explicitFlip = runCreate('fashion-reel-relay', (d) => {
  d.nodes.find((n) => n.id === 'shot_1').params.mode = '首尾帧';
  d.nodes.find((n) => n.id === 'shot_2').params.mode = '首帧';
});
eq(explicitFlip.made[explicitFlip.doc.nodes.findIndex((n) => n.id === 'shot_1')].data.gen.params.mode, '首尾帧', '显式 mode 不被推断覆盖：1 张图显式 首尾帧 保持');
eq(explicitFlip.made[explicitFlip.doc.nodes.findIndex((n) => n.id === 'shot_2')].data.gen.params.mode, '首帧', '显式 mode 不被推断覆盖：2 张图显式 首帧 保持');
const inferred = runCreate('fashion-reel-relay', (d) => {
  delete d.nodes.find((n) => n.id === 'shot_1').params.mode;
  delete d.nodes.find((n) => n.id === 'shot_2').params.mode;
});
eq(inferred.made[inferred.doc.nodes.findIndex((n) => n.id === 'shot_1')].data.gen.params.mode, '首帧', '无显式 mode 1 张图推断为 首帧');
eq(inferred.made[inferred.doc.nodes.findIndex((n) => n.id === 'shot_2')].data.gen.params.mode, '首尾帧', '无显式 mode 2 张图且模型支持首尾帧 -> 首尾帧');
const inferredOldModel = runCreate('fashion-reel-relay', (d) => {
  delete d.nodes.find((n) => n.id === 'shot_1').params.mode;
  delete d.nodes.find((n) => n.id === 'shot_2').params.mode;
}, { modes: ['首帧'] });
eq(inferredOldModel.made[inferredOldModel.doc.nodes.findIndex((n) => n.id === 'shot_2')].data.gen.params.mode, '首帧', '2 张图但模型只支持首帧 -> 首帧');
/* P2-1：createFromTemplate 透传 data.slot（text / image），与 homeSeed 同口径 */
const madeLookBrief = madeLook.made[lookIndex(lookBrief.id)];
eq(madeLookBrief.data && madeLookBrief.data.slot, 'brief', 'createFromTemplate text 节点保留 data.slot === brief');
const madeContact = runCreate('contact-sheet');
const madeContactRef = madeContact.made[madeContact.doc.nodes.findIndex((n) => n.id === 'look_ref')];
eq(madeContactRef.data && madeContactRef.data.slot, 'ref', 'createFromTemplate image 节点保留 data.slot === ref');

/* P2-2：显式 mode 能力判断。模型支持或 modes 为空 / 无模型时保留；已配置且不支持时按上游图片数回退 */
const explicitUnsupported = runCreate('fashion-reel-relay', null, { modes: ['文生视频', '首帧'] });
eq(explicitUnsupported.made[explicitUnsupported.doc.nodes.findIndex((n) => n.id === 'shot_1')].data.gen.params.mode, '首帧', '首帧 显式且模型支持 -> 保持 首帧');
eq(explicitUnsupported.made[explicitUnsupported.doc.nodes.findIndex((n) => n.id === 'shot_2')].data.gen.params.mode, '首帧', '首尾帧 显式但模型只支持 首帧 -> 回退按 2 图推断 首帧');
const explicitNoModel = runCreate('fashion-reel-relay', null, { noVideoModel: true });
eq(explicitNoModel.made[explicitNoModel.doc.nodes.findIndex((n) => n.id === 'shot_2')].data.gen.params.mode, '首尾帧', '无视频模型（modelOf undefined）时保留显式 首尾帧');
const explicitEmptyModes = runCreate('fashion-reel-relay', null, { modes: [] });
eq(explicitEmptyModes.made[explicitEmptyModes.doc.nodes.findIndex((n) => n.id === 'shot_2')].data.gen.params.mode, '首尾帧', '模型 modes 为空时保留显式 首尾帧');
console.log('[5] createFromTemplate：' + pass + ' 项累计通过');

/* ───────── [6] homeSeed.placeDocSeed：真实 doc 铺开 ───────── */
const homeSeed = loadCjs(await esbuildCjs(path.join(uiRoot, 'src/canvas/canvas-next/homeSeed.ts'), { absWorkingDir: uiRoot }), path.join(uiRoot, 'src/canvas/canvas-next/homeSeed.ts'));
if (!globalThis.window) globalThis.window = { innerWidth: 1280, innerHeight: 800 };
if (!globalThis.document) globalThis.document = { getElementById: () => null };
ok(typeof homeSeed.placeDocSeed === 'function', 'homeSeed.ts 导出 placeDocSeed');
ok(typeof homeSeed.videoModeForDoc === 'function', 'homeSeed.ts 导出 videoModeForDoc');
function makePlaceStore(opts) {
  opts = opts || {};
  const videoModes = opts.modes || ['首帧', '首尾帧'];
  let localSeq = 0;
  const uidFn = (prefix) => 'local_' + (prefix || 'n') + '_' + (++localSeq);
  const store = {
    state: { doc: { nodes: [], edges: [], comments: [] }, ui: { sel: new Set(), edge: null }, view: { x: 0, y: 0, k: 1 } },
    defaultModel(kind) {
      if (kind === 'video') return opts.noVideoModel ? undefined : { id: 'video-model', modes: videoModes, ratios: ['16:9'], res: ['720p'] };
      if (kind === 'image') return { id: 'image-model', ratios: ['1:1'], sizes: ['1K'] };
      if (kind === 'text') return { id: 'text-model' };
      if (kind === 'audio') return { id: 'audio-model' };
      return undefined;
    },
    modelOf(node) {
      if (!node) return undefined;
      if (node.kind === 'video') return opts.noVideoModel ? undefined : { id: 'video-model', modes: videoModes, ratios: ['16:9'], res: ['720p'] };
      if (node.kind === 'image') return { id: 'image-model', ratios: ['1:1'], sizes: ['1K'] };
      if (node.kind === 'text') return { id: 'text-model' };
      return undefined;
    },
    node(id) { return store.state.doc.nodes.find((n) => n.id === id); },
    newNode(kind, x, y, fields) { return buildFakeNode(kind, x, y, fields, uidFn); },
    patchGen(id, patch) {
      const n = store.node(id);
      if (!n) return;
      const g = n.data.gen;
      const next = typeof patch === 'function' ? patch(g) : patch;
      Object.assign(g, clone(next) || {});
    },
    addNodes(nodes, edges) {
      store.state.doc = {
        ...store.state.doc,
        nodes: [...store.state.doc.nodes, ...nodes],
        edges: [...store.state.doc.edges, ...(edges || [])],
      };
    },
    setUI(patch) { store.state.ui = { ...store.state.ui, ...patch }; },
    setView(view) { store.state.view = view; },
    toast() {},
    saveNow() { return Promise.resolve(); },
  };
  return store;
}
function runPlace(templateId, mutate, opts) {
  const tpl = templateById(templateId);
  const doc = clone(tpl.doc);
  if (mutate) mutate(doc);
  const before = JSON.stringify(doc);
  const store = makePlaceStore(opts);
  const made = homeSeed.placeDocSeed(store, doc);
  eq(JSON.stringify(doc), before, templateId + ' placeDocSeed 不修改传入 doc');
  return { made, doc, store, src: tpl.doc };
}

/* lookbook-suite：id/children/edges/prompt 全量重映射 */
const placedLook = runPlace('lookbook-suite');
eq(placedLook.made.length, 8, 'placeDocSeed lookbook-suite 返回 8 个节点');
eq(placedLook.store.state.doc.nodes.length, 8, 'placeDocSeed lookbook-suite 写入画布 8 节点');
eq(placedLook.store.state.doc.edges.length, 8, 'placeDocSeed lookbook-suite 写入画布 8 条边');
const placedLookIds = placedLook.made.map((n) => n.id);
eq(new Set(placedLookIds).size, 8, 'placeDocSeed lookbook-suite 新 id 唯一');
const placedOldIds = new Set(placedLook.doc.nodes.map((n) => n.id));
ok(placedLookIds.every((id) => !placedOldIds.has(id)), 'placeDocSeed lookbook-suite 所有新 id 不再是源 id');
const placedLookIdOf = new Map(placedLook.doc.nodes.map((n, i) => [n.id, placedLook.made[i].id]));
const placedLookIndex = (id) => placedLook.doc.nodes.findIndex((n) => n.id === id);
const placedStack = placedLook.made[placedLookIndex(lookStack.id)];
ok(placedStack && placedStack.kind === 'group', 'placeDocSeed lookbook-suite 堆叠组仍为 group');
eq(placedStack.data && placedStack.data.stack, true, 'placeDocSeed lookbook-suite group 保留 data.stack === true');
eq(placedStack.children, lookStackKids.map((id) => placedLookIdOf.get(id)), 'placeDocSeed lookbook-suite group children 指新 id');
eq(placedStack.children.length, lookStackKids.length, 'placeDocSeed lookbook-suite children 数量与源一致');
ok(placedStack.children.every((id) => placedLookIds.includes(id) && !placedOldIds.has(id)), 'placeDocSeed children 全是存在的新 id');
const placedSrcEdges = placedLook.doc.edges.map((e) => placedLookIdOf.get(e.from) + '>' + placedLookIdOf.get(e.to)).sort();
const placedEdges = placedLook.store.state.doc.edges.map((e) => e.from + '>' + e.to).sort();
eq(placedEdges, placedSrcEdges, 'placeDocSeed lookbook-suite 边两端全部映射到新 id');
for (const e of placedLook.store.state.doc.edges) {
  ok(placedLookIds.includes(e.from) && placedLookIds.includes(e.to), 'placeDocSeed lookbook-suite 新边两端为新 id: ' + e.from + '>' + e.to);
  ok(!placedOldIds.has(e.from) && !placedOldIds.has(e.to), 'placeDocSeed lookbook-suite 新边不含旧 id');
}
assertPromptsRemapped(placedLook.doc, placedLook.made, 'placeDocSeed lookbook-suite');
const placedShotFull = placedLook.made[placedLookIndex(lookShotFull.id)];
for (const node of [lookStack, lookModel, lookBrief]) includes(promptOf(placedShotFull), '@{' + placedLookIdOf.get(node.id), 'placeDocSeed shot_full 新 prompt 引用新 ' + node.id);
const placedSel = placedLook.store.state.ui.sel;
ok(placedSel instanceof Set && placedSel.size === 1, 'placeDocSeed lookbook-suite 选中 1 个节点');
eq([...placedSel][0], placedLookIdOf.get(lookShotFull.id), 'placeDocSeed lookbook-suite 选中首个有 prompt 的生成节点 shot_full 新节点');
eq(promptOf(placedShotFull).trim().length > 0, true, 'placeDocSeed 选中的 shot_full 有 prompt');
ok(Number.isFinite(placedLook.store.state.view.x) && Number.isFinite(placedLook.store.state.view.k), 'placeDocSeed lookbook-suite 设置视口居中');

/* season-matrix：table 4x4 + sourceId 新 id，选中 table */
const placedSeason = runPlace('season-matrix');
eq(placedSeason.made.length, 6, 'placeDocSeed season-matrix 返回 6 节点');
const placedSeasonIdOf = new Map(placedSeason.doc.nodes.map((n, i) => [n.id, placedSeason.made[i].id]));
const placedGuide = placedSeason.made[placedSeason.doc.nodes.findIndex((n) => n.id === 'season_guide')];
const placedTable = placedSeason.made[placedSeason.doc.nodes.findIndex((n) => n.id === 'lookbook_table')];
ok(placedTable && placedTable.kind === 'table', 'placeDocSeed season-matrix 建出 table 节点');
ok(placedTable.data && placedTable.data.table, 'placeDocSeed season-matrix table 带 data.table');
eq(placedTable.data.table.columns, seasonTable.table.columns, 'placeDocSeed table columns 4 列文字一致');
eq(placedTable.data.table.rows, seasonTable.table.rows, 'placeDocSeed table rows 4 行文字一致');
eq(placedTable.data.table.columns.length, 4, 'placeDocSeed table 4 列');
eq(placedTable.data.table.rows.length, 4, 'placeDocSeed table 4 行');
eq(placedTable.data.table.sourceId, placedGuide.id, 'placeDocSeed table.sourceId === 新 season_guide id');
ok(placedTable.data.table.sourceId !== 'season_guide', 'placeDocSeed table.sourceId 不是旧 id');
eq(placedGuide.data.gen.hist[0].text, season.doc.nodes[0].text, 'placeDocSeed 新 season_guide 保留总纲文案');
const placedSeasonSel = placedSeason.store.state.ui.sel;
eq(placedSeasonSel.size, 1, 'placeDocSeed season-matrix 选中 1 个节点');
eq([...placedSeasonSel][0], placedSeasonIdOf.get('look_01'), 'placeDocSeed season-matrix 选中首个有 prompt 的生成节点 look_01');
const placedSeasonOuts = ['look_01', 'look_02', 'look_03', 'look_04'].map((id) => placedSeason.made[placedSeason.doc.nodes.findIndex((n) => n.id === id)]);
eq(placedSeason.store.state.doc.edges.filter((e) => e.from === placedTable.id).length, 4, 'placeDocSeed season-matrix 表格连出 4 张成片');
ok(placedSeasonOuts.every((n) => n.kind === 'image' && Array.isArray(n.data.gen.hist) && n.data.gen.hist.length > 0), 'placeDocSeed season-matrix 4 张成片节点保留真图');

/* fashion-reel-relay：显式 mode 保留；无显式 mode 按图片数推断 */
const placedReel = runPlace('fashion-reel-relay');
const placedShot1 = placedReel.made[placedReel.doc.nodes.findIndex((n) => n.id === 'shot_1')];
const placedShot2 = placedReel.made[placedReel.doc.nodes.findIndex((n) => n.id === 'shot_2')];
eq(placedShot1.data.gen.params.mode, '首帧', 'placeDocSeed fashion-reel-relay shot_1 params.mode === 首帧');
eq(placedShot2.data.gen.params.mode, '首尾帧', 'placeDocSeed fashion-reel-relay shot_2 params.mode === 首尾帧');
assertPromptsRemapped(placedReel.doc, placedReel.made, 'placeDocSeed fashion-reel-relay');
function simpleMediaNode(id, kind, extra) {
  return Object.assign({ id, kind, x: 0, y: 0, w: 220, h: kind === 'video' ? 180 : 220, title: id, text: '', prompt: '' }, extra || {});
}
const videoDocTwo = {
  nodes: [simpleMediaNode('img_a', 'image'), simpleMediaNode('img_b', 'image'), simpleMediaNode('vid_two', 'video')],
  edges: [{ id: 'e1', from: 'img_a', to: 'vid_two' }, { id: 'e2', from: 'img_b', to: 'vid_two' }],
};
const storeTwo = makePlaceStore();
const madeTwo = homeSeed.placeDocSeed(storeTwo, clone(videoDocTwo));
const vidTwo = madeTwo.find((n) => n.kind === 'video');
eq(vidTwo.data.gen.params.mode, '首尾帧', 'placeDocSeed 无显式 mode 视频 2 张图 -> 首尾帧');
const videoDocOne = {
  nodes: [simpleMediaNode('img_a', 'image'), simpleMediaNode('vid_one', 'video')],
  edges: [{ id: 'e1', from: 'img_a', to: 'vid_one' }],
};
const storeOne = makePlaceStore();
const madeOne = homeSeed.placeDocSeed(storeOne, clone(videoDocOne));
const vidOne = madeOne.find((n) => n.kind === 'video');
eq(vidOne.data.gen.params.mode, '首帧', 'placeDocSeed 无显式 mode 视频 1 张图 -> 首帧');
const videoDocExplicit = {
  nodes: [simpleMediaNode('img_a', 'image'), simpleMediaNode('img_b', 'image'), simpleMediaNode('vid_explicit', 'video', { params: { mode: '首帧' } })],
  edges: [{ id: 'e1', from: 'img_a', to: 'vid_explicit' }, { id: 'e2', from: 'img_b', to: 'vid_explicit' }],
};
const storeExplicit = makePlaceStore();
const madeExplicit = homeSeed.placeDocSeed(storeExplicit, clone(videoDocExplicit));
eq(madeExplicit.find((n) => n.kind === 'video').data.gen.params.mode, '首帧', 'placeDocSeed 显式 mode 不被 2 张图推断覆盖');
const videoDocOldModel = {
  nodes: [simpleMediaNode('img_a', 'image'), simpleMediaNode('img_b', 'image'), simpleMediaNode('vid_old', 'video')],
  edges: [{ id: 'e1', from: 'img_a', to: 'vid_old' }, { id: 'e2', from: 'img_b', to: 'vid_old' }],
};
const storeOldModel = makePlaceStore({ modes: ['首帧'] });
const madeOldModel = homeSeed.placeDocSeed(storeOldModel, clone(videoDocOldModel));
eq(madeOldModel.find((n) => n.kind === 'video').data.gen.params.mode, '首帧', 'placeDocSeed 2 张图但模型只支持首位帧 -> 首帧');
eq(homeSeed.videoModeForDoc(2, ['首帧', '首尾帧']), '首尾帧', 'videoModeForDoc 2 图且支持首尾帧 -> 首尾帧');
eq(homeSeed.videoModeForDoc(1, ['首帧', '首尾帧']), '首帧', 'videoModeForDoc 1 图 -> 首帧');
eq(homeSeed.videoModeForDoc(2, ['首帧']), '首帧', 'videoModeForDoc 不支持首尾帧回退首帧');
eq(homeSeed.videoModeForDoc(0, ['首帧', '首尾帧']), null, 'videoModeForDoc 0 图 -> null');
/* P2-2：placeDocSeed 的显式 mode 能力回退与 createFromTemplate 同口径 */
const placedReelUnsupported = runPlace('fashion-reel-relay', null, { modes: ['文生视频', '首帧'] });
eq(placedReelUnsupported.made[placedReelUnsupported.doc.nodes.findIndex((n) => n.id === 'shot_2')].data.gen.params.mode, '首帧', 'placeDocSeed 显式 首尾帧 但模型只支持首帧 -> 回退 首帧');
eq(placedReelUnsupported.made[placedReelUnsupported.doc.nodes.findIndex((n) => n.id === 'shot_1')].data.gen.params.mode, '首帧', 'placeDocSeed 显式 首帧 且模型支持 -> 保持 首帧');
const placedReelNoModel = runPlace('fashion-reel-relay', null, { noVideoModel: true });
eq(placedReelNoModel.made[placedReelNoModel.doc.nodes.findIndex((n) => n.id === 'shot_2')].data.gen.params.mode, '首尾帧', 'placeDocSeed 无视频模型时保留显式 首尾帧');
const placedReelEmptyModes = runPlace('fashion-reel-relay', null, { modes: [] });
eq(placedReelEmptyModes.made[placedReelEmptyModes.doc.nodes.findIndex((n) => n.id === 'shot_2')].data.gen.params.mode, '首尾帧', 'placeDocSeed 模型 modes 为空时保留显式 首尾帧');
console.log('[6] placeDocSeed：' + pass + ' 项累计通过');

/* ───────── [7] HomePage.vue patchTemplateDoc / seedFromTemplate / UI-1 兜底卡精简 ───────── */
function assertDocRefsValid(doc, label) {
  const ids = new Set(doc.nodes.map((n) => n.id));
  for (const n of doc.nodes) {
    if (Array.isArray(n.children)) for (const c of n.children) ok(ids.has(c), label + '/' + n.id + ' child 不悬空: ' + c);
    for (const text of [n.prompt, n.text, n.data && n.data.gen && n.data.gen.prompt]) {
      for (const id of mentionIds(text || '')) ok(ids.has(id), label + '/' + n.id + ' @ 引用不悬空: ' + id);
    }
  }
  for (const e of doc.edges) ok(ids.has(e.from) && ids.has(e.to), label + ' edge 端点不悬空: ' + e.id);
}
const homeVuePath = path.join(root, 'web/src/pages/home/HomePage.vue');
const homeVueText = fs.readFileSync(homeVuePath, 'utf8');
const homeSfc = sfc.parse(homeVueText, { filename: homeVuePath });
eq(homeSfc.errors.length, 0, 'HomePage.vue SFC 解析无错');
ok(!!(homeSfc.descriptor.script && homeSfc.descriptor.script.content.includes('export function patchTemplateDoc')), 'HomePage.vue 普通 script 导出 patchTemplateDoc');
const homeScriptCjs = esbuild.transformSync(homeSfc.descriptor.script.content, { loader: 'js', format: 'cjs', target: 'node20' }).code;
const homeMod = loadCjs(homeScriptCjs, homeVuePath);
ok(typeof homeMod.patchTemplateDoc === 'function', 'HomePage script patchTemplateDoc 可调用');
/* UI-1：首页兜底卡只留标题 / 副标题与无文字图形层，docMeta / tplNo / templateDocMeta 已从源码删除 */
ok(typeof homeMod.templateDocMeta === 'undefined', 'HomePage script 不再导出 templateDocMeta（无死代码）');
notIncludes(homeVueText, 'templateDocMeta', 'HomePage 无 templateDocMeta 残留');
notIncludes(homeVueText, 'hp-cover-eyebrow', '兜底卡不再有 NOVAI · 分类 字块');
notIncludes(homeVueText, 'hp-cover-stage', '兜底卡不再有 N° 编号块');
notIncludes(homeVueText, 'hp-cover-num', '兜底卡不再有 hp-cover-num');
notIncludes(homeVueText, 'hp-cover-meta', '兜底卡不再有 节点数 / 类型 / 链路 三行');
notIncludes(homeVueText, 'hp-cover-kinds', '兜底卡不再有类型构成文字');
notIncludes(homeVueText, 'hp-cover-chain', '兜底卡不再有工作流链路文字');
notIncludes(homeVueText, 'docMeta', 'HomePage 无 docMeta 残留');
notIncludes(homeVueText, 'tplNo', 'HomePage 无 tplNo 残留');
const coverBlockMatch = homeVueText.match(/<span v-else class="hp-cover"[\s\S]*?<\/span>/);
ok(!!coverBlockMatch && coverBlockMatch[0].includes('hp-cover-sheet a') && coverBlockMatch[0].includes('hp-cover-sheet b'), '兜底卡仍有 hp-cover + 两张 sheet 图形层');
ok(!!coverBlockMatch && !/\{\{/.test(coverBlockMatch[0]), '兜底卡内不再有任何插值文字（标题/副标题在卡片底部 .t 里）');

/* 3 张 ref：复用 2 个旧槽位 + 新增 1 个 image，asset/cover/hist 全指向对应 url */
const lookSnapshot = JSON.stringify(look.doc);
const refInputs = [
  { url: '/a.png', name: 'alpha', kind: 'image' },
  { url: '/b.png', name: 'beta', kind: 'image' },
  { url: '/c.png', name: 'gamma', kind: 'image' },
];
const patchedLook3 = homeMod.patchTemplateDoc(look, refInputs, '');
eq(JSON.stringify(look.doc), lookSnapshot, 'patchTemplateDoc 后原 tpl.doc 不变');
ok(patchedLook3 !== look.doc, 'patchTemplateDoc 返回新 doc（深拷贝）');
eq(patchedLook3.nodes.length, look.doc.nodes.length + 1, '3 张 ref 比原 2 个槽位多 1 个节点');
const refGroup3 = patchedLook3.nodes.find((n) => n.id === lookStack.id);
ok(refGroup3 && refGroup3.kind === 'group' && refGroup3.data && refGroup3.data.slot === 'ref' && refGroup3.data.stack === true, 'patchTemplateDoc 找到堆叠 ref 组');
eq(refGroup3.children.length, 3, '3 张 ref 时堆叠组 children 更新为 3 个');
eq(new Set(refGroup3.children).size, 3, '堆叠组 children 3 个不重复');
eq(refGroup3.data.stack, true, 'patch 后堆叠组 data.stack 仍 true');
const patchedLook3ById = new Map(patchedLook3.nodes.map((n) => [n.id, n]));
for (let i = 0; i < 3; i++) {
  const child = patchedLook3ById.get(refGroup3.children[i]);
  ok(!!child, 'ref child 存在: ' + refGroup3.children[i]);
  eq(child.kind, 'image', 'ref child 都是 image: ' + i);
  eq(child.asset, refInputs[i].url, 'ref child[' + i + '].asset === 对应 url');
  eq(child.cover, refInputs[i].url, 'ref child[' + i + '].cover === 对应 url');
  eq(child.data && child.data.gen && child.data.gen.hist && child.data.gen.hist[0] && child.data.gen.hist[0].url, refInputs[i].url, 'ref child[' + i + '].data.gen.hist[0].url === 对应 url');
}
eq(refGroup3.children.slice(0, 2), lookStackKids, '3 张 ref 复用原两个槽位');
ok(patchedLook3ById.has(lookStackKids[1]), '3 张 ref 时旧堆叠成员节点仍存在');
assertDocRefsValid(patchedLook3, 'patch 3 refs');
// 输出与源不共享引用
patchedLook3.nodes[0].x = 99999;
refGroup3.children.push('ghost');
eq(JSON.stringify(look.doc), lookSnapshot, '改 patch 输出不影响原 tpl.doc（嵌套引用已隔离）');

/* 1 张 ref：多余的旧堆叠成员节点移除，children/edges/@ 均无悬空 */
const patchedLook1 = homeMod.patchTemplateDoc(look, [refInputs[0]], '');
const refGroup1 = patchedLook1.nodes.find((n) => n.id === lookStack.id);
eq(refGroup1.children.length, 1, '1 张 ref 时堆叠组 children 仍有效（1 个）');
eq(refGroup1.children, [lookStackKids[0]], '1 张 ref 时保留第一个成员槽位');
eq(refGroup1.data.stack, true, '1 张 ref 后堆叠组 data.stack 仍 true');
eq(patchedLook1.nodes.length, look.doc.nodes.length - 1, '1 张 ref 时移除多余旧图节点');
const patchedLook1ById = new Map(patchedLook1.nodes.map((n) => [n.id, n]));
ok(!patchedLook1ById.has(lookStackKids[1]), '1 张 ref 时旧堆叠成员节点已移除');
eq(patchedLook1ById.get(lookStackKids[0]).asset, '/a.png', '1 张 ref 时保留成员 asset 更新');
eq(patchedLook1ById.get(lookStackKids[0]).cover, '/a.png', '1 张 ref 时保留成员 cover 更新');
eq(patchedLook1ById.get(lookStackKids[0]).data.gen.hist[0].url, '/a.png', '1 张 ref 时保留成员 hist 更新');
notIncludes(JSON.stringify(patchedLook1), lookStackKids[1], '1 张 ref 输出中不再出现旧堆叠成员引用');
assertDocRefsValid(patchedLook1, 'patch 1 ref');
eq(JSON.stringify(look.doc), lookSnapshot, '1 张 ref patch 后原 tpl.doc 仍不变');
// 被移除节点若还被别的 prompt @ 到：清成可读标题，不留 @{旧 id}
const removedKid = look.doc.nodes.find((n) => n.id === lookStackKids[1]);
const mentionTpl = clone(look);
mentionTpl.doc.nodes.find((n) => n.id === lookShotHalf.id).prompt += ' 配色参考 @{' + lookStackKids[1] + '} 与 @{' + lookStackKids[0] + '}。';
const mentionPatched = homeMod.patchTemplateDoc(mentionTpl, [refInputs[0]], '');
const mentionHalf = mentionPatched.nodes.find((n) => n.id === lookShotHalf.id);
notIncludes(mentionHalf.prompt, '@{' + lookStackKids[1], '移除节点后 prompt 不再有旧成员引用');
includes(mentionHalf.prompt, '@' + removedKid.title, '移除节点后旧成员 @ 清成可读标题');
includes(mentionHalf.prompt, '@{' + lookStackKids[0] + '}', '仍存在的成员 @ 引用保留');
assertDocRefsValid(mentionPatched, 'patch 1 ref mention cleanup');

/* tx 非空：所有 data.slot === 'brief' 的 text 节点更新；空 tx 不覆盖 */
const TX = '季别：测试秋冬季。需求编号 TX-42';
let briefUpdated = 0;
for (const tpl of publicTemplates.templates) {
  const snap = JSON.stringify(tpl.doc);
  const out = homeMod.patchTemplateDoc(tpl, [], TX);
  eq(JSON.stringify(tpl.doc), snap, tpl.id + ' tx patch 后原 tpl.doc 不变');
  for (const n of out.nodes) {
    if (n && n.kind === 'text' && n.data && n.data.slot === 'brief') {
      briefUpdated += 1;
      eq(n.text, TX, tpl.id + '/' + n.id + ' brief.text === tx');
      eq(n.data.gen && n.data.gen.hist && n.data.gen.hist[0] && n.data.gen.hist[0].text, TX, tpl.id + '/' + n.id + ' brief data.gen.hist[0].text === tx');
    }
  }
  eq(JSON.stringify(homeMod.patchTemplateDoc(tpl, [], '')), JSON.stringify(tpl.doc), tpl.id + ' 空 tx 不覆盖默认文案');
  eq(JSON.stringify(homeMod.patchTemplateDoc(tpl, [], '   ')), JSON.stringify(tpl.doc), tpl.id + ' 空白 tx 不覆盖默认文案');
}
ok(briefUpdated >= 9, '非空 tx 覆盖所有 data.slot===brief 的 text 节点（实际 ' + briefUpdated + ' 个）');
eq(JSON.stringify(look.doc), lookSnapshot, '多轮 patch 后原 lookbook-suite tpl.doc 始终未变');

/* seedFromTemplate 的 doc 分支：v:2 + patchTemplateDoc + opts.agent autoSend（静态断言 script setup 源码） */
const homeSetup = homeSfc.descriptor.scriptSetup ? homeSfc.descriptor.scriptSetup.content : '';
ok(homeSetup.includes('function seedFromTemplate'), 'HomePage script setup 含 seedFromTemplate');
const seedStart = homeSetup.indexOf('function seedFromTemplate');
const seedEnd = homeSetup.indexOf('function useTemplate', seedStart);
const seedBody = seedStart >= 0 && seedEnd > seedStart ? homeSetup.slice(seedStart, seedEnd) : '';
const docBranchStart = seedBody.indexOf('if (t.doc && Array.isArray(t.doc.nodes))');
const docBranchEnd = seedBody.indexOf('const nodes = t.nodes.map', docBranchStart);
ok(docBranchStart >= 0 && docBranchEnd > docBranchStart, 'seedFromTemplate 有 t.doc 分支');
const docBranch = docBranchStart >= 0 && docBranchEnd > docBranchStart ? seedBody.slice(docBranchStart, docBranchEnd) : '';
ok(/const seed = \{ v: 2, doc: patchTemplateDoc\(t, rs, tx\), toast: t\.toast \};/.test(docBranch), 'seedFromTemplate doc 分支含 v:2、doc: patchTemplateDoc(t, rs, tx)、toast');
ok(/if \(opts\.agent\) \{[\s\S]*?seed\.agent = t\.agent[\s\S]*?seed\.autoSend = true[\s\S]*?seed\.toast = ''[\s\S]*?\}/.test(docBranch), 'seedFromTemplate doc 分支 opts.agent 设置 agent/autoSend/toast');
ok(/return seed;/.test(docBranch), 'seedFromTemplate doc 分支返回 seed');
ok(/const nodes = t\.nodes\.map/.test(seedBody) && /const seed = \{ v: 1, nodes, toast: t\.toast \}/.test(seedBody), 'seedFromTemplate legacy 分支仍保留');
console.log('[7] HomePage patchTemplateDoc / seedFromTemplate：' + pass + ' 项累计通过');

/* ───────── [8] 预览 @ 可读 + 堆叠重定向一致 ───────── */
const tsReadable = previewMod.readablePrompt('@{' + lookStack.id + '} 与 @{shoes_stack}', look.doc.nodes);
ok(!tsReadable.includes('@{'), 'TS readablePrompt 结果不含 @{');
includes(tsReadable, '@整套单品（2–4 件）', 'TS readablePrompt 解析 outfit_stack 为标题');
includes(tsReadable, '与', 'TS readablePrompt 保留普通文字');
const tsReadableSection = previewMod.readablePrompt('参考 @{' + lookBrief.id + '#第一段} 和 @{ghost_node}', look.doc.nodes);
ok(!tsReadableSection.includes('@{'), 'TS readablePrompt 含 section/未知 id 不露原始 @{');
includes(tsReadableSection, '@造型与美术简报#第一段', 'TS readablePrompt 保留 #段落');
notIncludes(tsReadableSection, 'ghost_node', 'TS readablePrompt 未知 id 不露出 id');

const vueScriptPlugin = {
  name: 'vue-normal-script',
  setup(build) {
    build.onResolve({ filter: /\.vue$/ }, (args) => ({ path: path.resolve(args.resolveDir, args.path), namespace: 'vue-script' }));
    build.onLoad({ filter: /.*/, namespace: 'vue-script' }, (args) => {
      const parsed = sfc.parse(fs.readFileSync(args.path, 'utf8'), { filename: args.path });
      return { contents: parsed.descriptor.script ? parsed.descriptor.script.content : '', loader: 'js', resolveDir: path.dirname(args.path) };
    });
  },
};
const vuePreviewPath = path.join(root, 'web/src/pages/home/TemplatePreview.vue');
const vuePreviewSfc = sfc.parse(fs.readFileSync(vuePreviewPath, 'utf8'), { filename: vuePreviewPath });
eq(vuePreviewSfc.errors.length, 0, 'TemplatePreview.vue SFC 解析无错');
const vueScriptBuild = await esbuild.build({
  stdin: { contents: vuePreviewSfc.descriptor.script.content, loader: 'js', resolveDir: path.dirname(vuePreviewPath) },
  bundle: true, format: 'cjs', platform: 'node', write: false, plugins: [vueScriptPlugin], logLevel: 'silent',
});
const vuePreviewMod = loadCjs(vueScriptBuild.outputFiles[0].text, vuePreviewPath);
for (const name of ['mentionReadable', 'normalizePreviewDocNode', 'previewDocGraph', 'previewStackCards', 'previewDocTable']) {
  ok(typeof vuePreviewMod[name] === 'function', 'TemplatePreview.vue script 导出 ' + name);
}
const titleMap = new Map(look.doc.nodes.map((n) => [n.id, n.title]));
const vueReadable = vuePreviewMod.mentionReadable('@{' + lookStack.id + '} 与 @{shoes_stack}', titleMap);
ok(!vueReadable.includes('@{'), 'Vue mentionReadable 结果不含 @{');
includes(vueReadable, '@整套单品（2–4 件）', 'Vue mentionReadable 解析 outfit_stack 为标题');
includes(vueReadable, '@节点', 'Vue mentionReadable 未知 id 显示 @节点（不露原始记号）');
const vueReadableSection = vuePreviewMod.mentionReadable('参考 @{' + lookBrief.id + '#第一段}', titleMap);
ok(!vueReadableSection.includes('@{'), 'Vue mentionReadable section 不露 @{');
includes(vueReadableSection, '@造型与美术简报 · 第一段', 'Vue mentionReadable 保留段落');
const normNode = vuePreviewMod.normalizePreviewDocNode({ id: 'n', kind: 'image', x: '10', y: '20', w: '30', h: '40', asset: '/static/x.png' });
eq([normNode.x, normNode.y, normNode.w, normNode.h], [10, 20, 30, 40], 'Vue normalizePreviewDocNode 数值化坐标');
eq(normNode.data.gen.hist[0].url, '/static/x.png', 'Vue normalizePreviewDocNode 图片 asset 折入 gen.hist');

/* TS docGraph：隐藏堆叠成员 + 连线重定向去重 + previewUpstream */
const lookIds = { stack: lookStack.id, model: lookModel.id, brief: lookBrief.id, full: lookShotFull.id, half: lookShotHalf.id, detail: lookShotDetail.id };
const tsGraph = previewMod.docGraph(look.doc);
const tsNodeIds = tsGraph.nodes.map((n) => n.id);
ok(!tsNodeIds.includes(lookStackKids[0]) && !tsNodeIds.includes(lookStackKids[1]), 'TS docGraph 隐藏堆叠成员');
ok(tsNodeIds.includes(lookIds.stack), 'TS docGraph 保留可见堆叠');
for (const e of tsGraph.edges) {
  ok(!lookStackKids.includes(e.from.id), 'TS docGraph 无 from 堆叠成员的边: ' + e.from.id);
  ok(!lookStackKids.includes(e.to.id), 'TS docGraph 无 to 堆叠成员的边: ' + e.to.id);
}
const expectedPairs = [
  lookIds.stack + '>' + lookIds.full, lookIds.model + '>' + lookIds.full, lookIds.brief + '>' + lookIds.full, lookIds.full + '>' + lookIds.half,
  lookIds.model + '>' + lookIds.half, lookIds.stack + '>' + lookIds.half, lookIds.stack + '>' + lookIds.detail, lookIds.full + '>' + lookIds.detail,
].sort();
const tsPairs = tsGraph.edges.map((e) => e.from.id + '>' + e.to.id).sort();
eq(tsPairs, expectedPairs, 'TS docGraph lookbook-suite 重定向 8 条边端点');
eq(tsGraph.edges.filter((e) => e.from.id === lookIds.stack && e.to.id === lookIds.full).length, 1, 'TS docGraph 堆叠>全身大片 只一条');
eq(previewMod.previewUpstream(tsGraph, lookIds.full).map((n) => n.id).sort(), [lookIds.brief, lookIds.model, lookIds.stack].sort(), 'TS previewUpstream(shot_full) 包含堆叠');
const augLook = clone(look.doc);
augLook.edges.push({ id: lookStackKids[0] + '>shot_full', from: lookStackKids[0], to: lookIds.full });
augLook.edges.push({ id: lookStackKids[1] + '>shot_full', from: lookStackKids[1], to: lookIds.full });
const augGraph = previewMod.docGraph(clone(augLook));
const augPairs = augGraph.edges.map((e) => e.from.id + '>' + e.to.id).sort();
eq(augPairs, expectedPairs, 'TS docGraph 把堆叠成员输入重定向到堆叠并去重后仍为同一组 8 条');
eq(augPairs.filter((p) => p === lookIds.stack + '>' + lookIds.full).length, 1, 'TS docGraph 去重后 堆叠>全身大片 只一条');
for (const e of augGraph.edges) {
  ok(!lookStackKids.includes(e.from.id) && !lookStackKids.includes(e.to.id), 'TS docGraph aug 无堆叠成员端点: ' + e.from.id + '>' + e.to.id);
}
eq(previewMod.previewUpstream(augGraph, lookIds.full).map((n) => n.id).sort(), [lookIds.brief, lookIds.model, lookIds.stack].sort(), 'TS aug previewUpstream 仍三个不同 from');

/* Vue previewDocGraph：hiddenIds + 无堆叠成员出边 + 端点与 TS 一致 */
const vueGraph = vuePreviewMod.previewDocGraph(clone(look.doc));
eq([...vueGraph.layout.hiddenIds].sort(), lookStackKids.slice().sort(), 'Vue previewDocGraph hiddenIds 含堆叠成员');
ok(!vueGraph.edges.some((e) => lookStackKids.includes(e.from.id)), 'Vue previewDocGraph edges 没有从堆叠成员出发的边');
ok(!vueGraph.edges.some((e) => lookStackKids.includes(e.to.id)), 'Vue previewDocGraph edges 没有指向堆叠成员的边');
const vuePairs = vueGraph.edges.map((e) => e.from.id + '>' + e.to.id).sort();
eq(vuePairs, tsPairs, 'Vue previewDocGraph edge 数/端点与 TS docGraph 一致');
const vueAugGraph = vuePreviewMod.previewDocGraph(clone(augLook));
const vueAugPairs = vueAugGraph.edges.map((e) => e.from.id + '>' + e.to.id).sort();
eq(vueAugPairs, augPairs, 'Vue previewDocGraph 成员边重定向去重后与 TS docGraph 一致');
eq(vueAugGraph.edges.filter((e) => e.from.id === lookIds.stack && e.to.id === lookIds.full).length, 1, 'Vue previewDocGraph 堆叠>全身大片 去重后一条');

/* Vue previewStackCards：前 3 张成员扇形卡，DOM 顺序 b2→b1→front（i 2,1,0） */
const shoeVueGraph = vuePreviewMod.previewDocGraph(clone(shoe.doc));
const shoesStackVue = shoeVueGraph.nodes.find((n) => n.id === 'shoes_stack');
ok(!!shoesStackVue, 'Vue previewDocGraph 中 shoes_stack 可见');
const shoeCards = vuePreviewMod.previewStackCards(shoesStackVue, shoeVueGraph.layout.byId);
eq(shoeCards.length, 3, 'Vue previewStackCards 返回 3 张成员扇形卡');
eq(shoeCards.map((c) => c.id), ['shoe_3', 'shoe_2', 'shoe_1'], 'Vue previewStackCards DOM 顺序 b2→b1→front');
eq(shoeCards.map((c) => c.i), [2, 1, 0], 'Vue previewStackCards .reverse() 后 i 2,1,0');
const lookVueGraph = vuePreviewMod.previewDocGraph(clone(look.doc));
const lookStackVue = lookVueGraph.nodes.find((n) => n.id === lookIds.stack);
const lookCards = vuePreviewMod.previewStackCards(lookStackVue, lookVueGraph.layout.byId);
eq(lookCards.length, 2, 'Vue previewStackCards lookbook-suite（2 成员）返回 2 张');
eq(lookCards.map((c) => c.id), lookStackKids.slice().reverse(), 'Vue previewStackCards lookbook-suite DOM 顺序为 children 倒序');
eq(lookCards.map((c) => c.i), [1, 0], 'Vue previewStackCards lookbook-suite i 1,0');

/* Vue previewDocTable：season-matrix 表格 4x4 */
const seasonVueGraph = vuePreviewMod.previewDocGraph(clone(season.doc));
const seasonTableVue = seasonVueGraph.nodes.find((n) => n.id === 'lookbook_table');
const tablePreview = vuePreviewMod.previewDocTable(seasonTableVue);
eq(tablePreview.columnCount, 4, 'Vue previewDocTable season-matrix columnCount 4');
eq(tablePreview.rowCount, 4, 'Vue previewDocTable season-matrix rowCount 4');
eq(tablePreview.columns, seasonTable.table.columns, 'Vue previewDocTable 4 列标题一致');
eq(tablePreview.rows.length, 4, 'Vue previewDocTable 展示 4 行');
for (const row of tablePreview.rows) eq(row.length, 4, 'Vue previewDocTable 每行 4 格');
console.log('[8] 预览可读 / 堆叠重定向：' + pass + ' 项累计通过');

console.log('');
console.log('PASS 公共模板 TplDoc 升级回归：' + pass + ' 项断言通过');
}
main().catch((err) => {
  console.error('FAIL: ' + (err && err.message ? err.message : String(err)));
  process.exit(1);
});

