#!/usr/bin/env node
// 六页面性能对照（首页 / 画布列表 / 应用市场 / 素材库 / 社区 / 我的）：同一脚本、同一套合成规模和同一 Chrome。
// 先在各页默认状态量滚动帧时间（不做搜索筛选），再测切回与交互。
// 只读性能验收，不改业务数据；后端必须由调用方在独立端口/临时数据目录启动。
// 用法：node tools/perf/five_pages_bench.cjs --base http://127.0.0.1:3941 --out /tmp/six-pages.json
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || '/Users/wepingli/node_modules/playwright');

function arg(name, dflt) { const i = process.argv.indexOf('--' + name); return i >= 0 ? process.argv[i + 1] : dflt; }
const BASE = String(arg('base', process.env.NOVAI_PERF_BASE || 'http://127.0.0.1:3941')).replace(/\/+$/, '');
const OUT = arg('out', '/tmp/novai-five-pages-perf.json');
const LABEL = arg('label', 'run');
const ROUNDS = Math.max(1, Number(arg('rounds', '2')) || 2);
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';
const PNG = 'data:image/png;base64,' + PNG_B64;
const PNG_BUF = Buffer.from(PNG_B64, 'base64');
const NOW = Date.now();

async function getJson(p) { const r = await fetch(BASE + p); if (!r.ok) throw new Error(p + ' HTTP ' + r.status); return r.json(); }

function makeFixtures(orig) {
  const canvases = [];
  for (let i = 0; i < 1000; i++) {
    const sec = Math.floor((NOW - i * 60000) / 1000);
    canvases.push({ id: 'cv-' + i, title: i === 0 ? '最新画布' : '画布 ' + String(i).padStart(4, '0'), project: 'default', kind: 'classic', icon: '🧩', created_at: sec, updated_at: sec, thumbnails: [PNG] });
  }

  const kinds = ['canvas', 'skill', 'prompt'];
  const community = [];
  for (let i = 0; i < 300; i++) {
    const kind = kinds[i % 3];
    const ts = Math.floor((NOW - i * 90000) / 1000);
    community.push({
      id: 'ci-' + i, kind, title: (i % 5 === 0 ? 'Lookbook ' : '合成作品 ') + String(i).padStart(3, '0'),
      desc: '用于性能对照的合成作品描述 ' + i, cover: true, package_updated_at: ts, updated_at: ts, created_at: ts,
      online: true, allow_clone: true, node: { id: 'node-' + (i % 8) }, status: 'published', version: 1,
      stats: { likes: i, clones: i % 47, views: i * 3, reports: i % 29 === 0 ? 1 : 0 },
      author: { nickname: '作者' + (i % 12), avatar: '🙂' },
    });
  }
  const counts = { all: community.length, canvas: 100, skill: 100, prompt: 100 };
  const featured = community.slice(0, 12);
  const profile = JSON.parse(JSON.stringify(orig.profile));
  profile.stats = { items: 300, likes: 80, clones: 80, views: 4321, friends: 20 };
  profile.likes = 80; profile.favorites = 80; profile.clones = 80; profile.favorites_count = 80;
  profile.visible = true;
  const friends = Array.from({ length: 20 }, (_, i) => ({ id: 'fr-' + i, nickname: '好友' + i, avatar: '🙂', online: i % 2 === 0, code: 'NOVAI-' + String(i).padStart(6, '0'), last_seen: Math.floor(NOW / 1000) - i * 300, unread: i % 4 }));

  const imgItem = (id, n, libId, catId) => ({
    id, name: '素材 ' + String(n).padStart(4, '0'), url: '/output/perf/asset-' + n + '.png', kind: 'image', type: 'image',
    library_id: libId, category_id: catId, width: 1024, height: 1024, size: 123456,
    created_at: NOW - n * 60000, updated_at: NOW - n * 60000, caption: '合成素材 ' + n,
  });
  const libs = [];
  let assetSeq = 0;
  for (let li = 0; li < 4; li++) {
    const lib = { id: li === 0 ? 'default' : 'lib-' + li, name: li === 0 ? '默认资产库' : '资产库 ' + li, type: 'asset', categories: [] };
    const catCount = li === 0 ? 8 : li === 1 ? 5 : li === 2 ? 3 : 2;
    const perCat = li === 0 ? 500 : li === 1 ? 100 : li === 2 ? 100 : 100;
    for (let ci = 0; ci < catCount; ci++) {
      const catId = 'asset-cat-' + li + '-' + ci;
      const items = [];
      for (let i = 0; i < perCat; i++) { const it = imgItem('lib-' + assetSeq, assetSeq, lib.id, catId); items.push(it); assetSeq++; }
      lib.categories.push({ id: catId, name: '分组 ' + (ci + 1), type: 'image', items });
    }
    const wfItems = Array.from({ length: li < 2 ? 100 : 0 }, (_, i) => ({ id: 'wf-' + li + '-' + i, name: '工作流 ' + i, url: '/output/perf/workflow-' + li + '-' + i + '.json', kind: 'workflow', type: 'workflow', format: 'json', created_at: NOW - i * 60000 }));
    lib.categories.push({ id: 'wf-cat-' + li, name: '工作流 ' + (li + 1), type: 'workflow', items: wfItems });
    libs.push(lib);
  }
  const assetLibrary = { library: { active_library_id: 'default', libraries: libs, categories: libs[0].categories } };

  const caCanvases = [];
  for (let i = 0; i < 1000; i++) caCanvases.push({ id: 'cv-' + i, title: '画布 ' + String(i + 1).padStart(4, '0'), kind: 'classic', project: 'default', updated_at: NOW - i * 60000, created_at: NOW - i * 60000 });
  const caItems = [];
  for (let i = 0; i < 5000; i++) {
    const ci = Math.floor(i / 5);
    caItems.push({ id: 'ca-' + i, url: '/output/perf/canvas-' + i + '.png', kind: 'image', name: '画布素材 ' + String(i).padStart(4, '0'),
      canvas_id: 'cv-' + ci, canvas_title: caCanvases[ci].title, canvas_kind: 'classic', canvas_updated_at: NOW - ci * 60000,
      created_at: NOW - i * 1000, gen_at: NOW - i * 1000, gen_model: 'model-' + (i % 8), gen_prompt: '合成提示词 ' + i,
      node_title: '节点 ' + (i % 5), node_type: 'image', width: 1024, height: 1024 });
  }
  const canvasAssets = { categories: [{ id: 'classic', name: '智能画布', count: 5000, canvas_count: 1000 }, { id: 'smart', name: '旧版智能画布', count: 0, canvas_count: 0 }], canvases: caCanvases, items: caItems, count: 5000, total: 5000 };

  const localItems = Array.from({ length: 2000 }, (_, i) => { const k = i % 10 === 0 ? 'video' : i % 17 === 0 ? 'audio' : 'image'; const folder = 'folder-' + (i % 3); return { id: 'local-' + i, name: '上传 ' + String(i).padStart(4, '0'), url: '/output/perf/local-' + i + '.png', kind: k, type: k, file: 'uploads/' + folder + '/local-' + i + '.png', folder, created_at: NOW - i * 60000, size: 1000 + i, width: k === 'image' ? 1024 : undefined, height: k === 'image' ? 1024 : undefined }; });
  const local = { items: localItems, tree: { id: '__root__', path: '', name: '全部上传', count: localItems.length, items: [], children: [0, 1, 2].map(n => ({ id: 'folder-' + n, path: 'folder-' + n, name: '文件夹 ' + n, count: localItems.filter(i => i.folder === 'folder-' + n).length, items: [], children: [] })) }, folders: [], count: localItems.length, total: localItems.length, generated_hidden: 0, truncated: false };

  const promptOrig = JSON.parse(JSON.stringify(orig.promptLibrary.library));
  const pCats = (promptOrig.libraries[0].categories || []).slice(0, 6).map(c => ({ id: c.id, name: c.name }));
  const pItems = (n, offset, prefix) => Array.from({ length: n }, (_, i) => ({ id: prefix + i, name: '提示词 ' + (i + offset), positive: '合成正向提示词 ' + i, negative: '', scene: '场景 ' + (i % 9), category: pCats[i % pCats.length].id, created_at: NOW - i * 60000 }));
  const sysLib = promptOrig.libraries[0]; sysLib.items = pItems(1200, 0, 'sp-'); sysLib.categories = pCats;
  const mineLib = { id: 'mine', name: '我的提示词库', type: 'prompt', readonly: false, system: false, categories: pCats, items: pItems(500, 1200, 'mp-') };
  const promptLibrary = { library: { active_library_id: 'system', active_library_ids: {}, libraries: [sysLib, mineLib] } };

  const origCat = orig.catalog;
  const baseSkill = origCat.items.find(x => x.kind === 'skill') || origCat.items[0] || {};
  const categories = Array.from({ length: 8 }, (_, i) => ({ id: 'sc-' + i, label: '分类 ' + i }));
  const mkStoreItem = (i, kind, hasCover) => ({ ...baseSkill, kind, name: 'synthetic-' + kind + '-' + i, display_name: (kind === 'app' ? '合成应用 ' : '合成技能 ') + i, description: '用于性能对照的合成条目 ' + i, marketing_line: '合成卖点 ' + i, category: '分类 ' + (i % 8), business_scenario: 'sc-' + (i % 8), tags: ['性能', '合成'], search_terms: ['合成词', 'lookbook', 'item' + i], cover_url: hasCover ? PNG : '', cover_poster_url: hasCover ? PNG : '', cover_video_url: '', icon: 'wand2', installed: i % 7 === 0, builtin: i % 3 === 0, store_visible: true, store_available: i % 5 !== 0, enabled: true });
  const storeItems = [];
  for (let i = 0; i < 220; i++) storeItems.push(mkStoreItem(i, 'skill', true));
  for (let i = 0; i < 30; i++) storeItems.push(mkStoreItem(i, 'app', i < 12));
  const catalog = { items: storeItems, categories, counts: {}, visible_counts: {}, featured: [], trending_use_cases: [], content_version: 'synthetic-perf-1' };
  const servers = Array.from({ length: 30 }, (_, i) => ({ name: 'mcp-' + i, description: '合成 MCP 服务 ' + i, enabled: i % 4 === 0, tool_count: i + 1, transport: 'stdio' }));

  return {
    canvases: { canvases },
    thread: cid => ({ threads: [{ id: 'th-' + cid, title: '继续编辑 ' + cid, updated_at: NOW / 1000, message_count: 3 }], active_id: 'th-' + cid }),
    community, counts, featured, profile, friends,
    assetLibrary, canvasAssets, local, promptLibrary, catalog, servers,
  };
}

function communityFor(fixtures, params) {
  let items = fixtures.community;
  const kind = params.get('kind'); if (kind) items = items.filter(it => it.kind === kind);
  const q = (params.get('q') || '').trim().toLowerCase(); if (q) items = items.filter(it => (it.title + ' ' + it.desc).toLowerCase().includes(q));
  const sort = params.get('sort'); if (sort === 'hot') items = [...items].sort((a, b) => b.stats.likes - a.stats.likes); if (sort === 'clones') items = [...items].sort((a, b) => b.stats.clones - a.stats.clones);
  return { items, counts: fixtures.counts, creators_online: 42, nodes: [] };
}

function installRoutes(context, fx) {
  return context.route('**/api/**', route => {
    const url = new URL(route.request().url()); const p = url.pathname; let body = null;
    if (p === '/api/canvases') body = fx.canvases;
    else if (p === '/api/agent/threads') body = fx.thread(url.searchParams.get('canvas_id') || '');
    else if (p === '/api/community/feed') body = communityFor(fx, url.searchParams);
    else if (p === '/api/community/featured') body = { items: fx.featured, total: fx.featured.length, creators_online: 42 };
    else if (p === '/api/community/mine') body = { items: fx.community, visible: true };
    else if (p === '/api/community/likes' || p === '/api/community/favorites' || p === '/api/community/clones') body = { items: fx.community.slice(0, 80) };
    else if (p === '/api/community/profile') body = fx.profile;
    else if (p === '/api/lan/friends') body = { friends: fx.friends };
    else if (p === '/api/lan/friend-requests') body = { incoming: [], outgoing: [] };
    else if (p === '/api/asset-library') body = fx.assetLibrary;
    else if (p === '/api/canvas-assets') body = fx.canvasAssets;
    else if (p === '/api/local-assets') body = fx.local;
    else if (p === '/api/prompt-libraries') body = fx.promptLibrary;
    else if (p === '/api/store/catalog') body = fx.catalog;
    else if (p === '/api/mcp/servers') body = { servers: fx.servers, enabled: true };
    if (body !== null) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (p.includes('/cover/') || p === '/api/media-preview' || p.startsWith('/output/')) return route.fulfill({ status: 200, contentType: 'image/png', body: PNG_BUF });
    return route.continue();
  });
}

const ROOTS = { home: '.hp', canvas: '.cl', store: '.mk', 'asset-manager': '.am', community: '.cm', me: '.mp' };
const READY = { home: '.hp', canvas: '.cl-in', store: '.mk .mk-head', 'asset-manager': '.am .am-cols', community: '.cm .cm-head', me: '.mp .mp-head' };
const NAVL = { home: '首页', canvas: '画布', store: '应用市场', 'asset-manager': '素材库', community: '社区', me: '我的' };

async function cdpMetrics(session) { const { metrics } = await session.send('Performance.getMetrics'); const o = {}; for (const m of metrics) o[m.name] = m.value; return o; }
function metricDelta(a, b) {
  const out = {}; for (const k of ['TaskDuration', 'ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration', 'LayoutCount', 'RecalcStyleCount', 'Nodes', 'JSEventListeners', 'JSHeapUsedSize', 'Documents']) out[k] = (b[k] || 0) - (a[k] || 0);
  out.taskMs = +(out.TaskDuration * 1000).toFixed(1); out.scriptMs = +(out.ScriptDuration * 1000).toFixed(1); out.layoutMs = +(out.LayoutDuration * 1000).toFixed(1); out.styleMs = +(out.RecalcStyleDuration * 1000).toFixed(1); out.heapMB = +(out.JSHeapUsedSize / 1048576).toFixed(1);
  return out;
}
function topCpuProfile(profile, file) {
  fs.writeFileSync(file, JSON.stringify(profile));
  const nodes = new Map(profile.nodes.map(n => [n.id, n])); const sums = new Map();
  for (let i = 0; i < profile.samples.length; i++) { const id = profile.samples[i]; sums.set(id, (sums.get(id) || 0) + (profile.timeDeltas[i] || 0)); }
  return [...sums].map(([id, us]) => { const n = nodes.get(id), c = n.callFrame; return { ms: +(us / 1000).toFixed(1), fn: c.functionName || '(anonymous)', url: String(c.url || '').split('/').slice(-1)[0], line: c.lineNumber + 1, col: c.columnNumber }; }).sort((a, b) => b.ms - a.ms).slice(0, 25);
}

function summarizeFrames(frames) {
  const a = frames.filter(x => Number.isFinite(x) && x > 0).sort((x, y) => x - y); if (!a.length) return { samples: 0 };
  const q = p => +a[Math.min(a.length - 1, Math.floor((a.length - 1) * p))].toFixed(2);
  return { samples: a.length, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: +a[a.length - 1].toFixed(2), over17: a.filter(x => x > 17).length, over50: a.filter(x => x > 50).length };
}

async function main() {
  const orig = { profile: await getJson('/api/community/profile'), promptLibrary: await getJson('/api/prompt-libraries'), catalog: await getJson('/api/store/catalog') };
  const fx = makeFixtures(orig);
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN' });
  await context.addInitScript(() => {
    try { localStorage.setItem('novai_cloud_byok_gate_dismissed', '1'); } catch (e) {}
    window.__perfProbe = { long: [] };
    try { new PerformanceObserver(list => { for (const e of list.getEntries()) window.__perfProbe.long.push({ s: e.startTime, d: e.duration }); }).observe({ entryTypes: ['longtask'] }); } catch (e) {}
  });
  if (process.env.START_ASSET_TAB) await context.addInitScript(tab => { try { localStorage.setItem('asset_manager_media_source_v1', tab); } catch (e) {} }, process.env.START_ASSET_TAB);
  await installRoutes(context, fx);
  const page = await context.newPage();
  const session = await context.newCDPSession(page);
  await session.send('Performance.enable', { timeDomain: 'timeTicks' });
  const requests = []; page.on('request', r => { const u = new URL(r.url()); requests.push(u.pathname); });
  const pageErrors = []; page.on('pageerror', e => pageErrors.push(String(e && e.message || e)));
  const results = [];
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 120000 });
  await page.waitForSelector('.hp', { timeout: 120000 });
  await page.waitForTimeout(500);
  const navEntry = await page.evaluate(() => { const n = performance.getEntriesByType('navigation')[0] || {}; return { dcl: Math.round(n.domContentLoadedEventEnd || 0), load: Math.round(n.loadEventEnd || 0), transferSize: n.transferSize || 0, enc: n.encodedBodySize || 0 }; });
  const scriptStats = await page.evaluate(() => [...document.scripts].reduce((n, s) => n + (s.src ? 1 : 0), 0));

  async function snapshot(label) { requests.length = 0; const t0 = await page.evaluate(() => performance.now()); const m0 = await cdpMetrics(session); return { label, t0, m0 }; }
  async function finish(snap, extra = {}) {
    const m1 = await cdpMetrics(session); const lt = await page.evaluate(t0 => window.__perfProbe.long.filter(e => e.s >= t0), snap.t0);
    const req = requests.slice(); const api = req.filter(p => p.startsWith('/api/'));
    const row = { name: snap.label, ...metricDelta(snap.m0, m1), longTasks: lt.length, longMaxMs: +Math.max(0, ...lt.map(x => x.d)).toFixed(1), longSumMs: +lt.reduce((s, x) => s + x.d, 0).toFixed(1), apiRequests: api.length, apiUnique: [...new Set(api)], domNodes: await page.evaluate(() => document.getElementsByTagName('*').length), ...extra };
    results.push(row); return row;
  }
  function progress(tag) { console.log(new Date().toISOString().slice(11,19), tag, 'rows=' + results.length); }
  async function nav(id) {
    const label = NAVL[id]; await page.evaluate(l => { const b = [...document.querySelectorAll('.tb-nav-item')].find(x => x.getAttribute('aria-label') === l); if (b) b.click(); else throw new Error('nav not found ' + l); }, label);
    await page.waitForFunction(({ root, ready }) => { const e = document.querySelector(root), r = document.querySelector(ready); return !!e && e.offsetParent !== null && !!r; }, { root: ROOTS[id], ready: READY[id] }, { timeout: 180000, polling: 'raf' });
  }
  async function measureFirst(id) {
    progress('first:begin:' + id); const snap = await snapshot('first:' + id); const t = Date.now(); await nav(id); const readyMs = Date.now() - t; await page.waitForTimeout(300); await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))); await finish(snap, { readyMs }); progress('first:end:' + id);
  }
  async function measureRevisit(id) {
    progress('revisit:begin:' + id); const snap = await snapshot('revisit:' + id); const t = Date.now(); await nav(id); const readyMs = Date.now() - t; await page.waitForTimeout(250); await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))); await finish(snap, { readyMs }); progress('revisit:end:' + id);
  }
  async function frameStart() { await page.evaluate(() => { const p = window.__perfProbe; p.frameGen = (p.frameGen || 0) + 1; const gen = p.frameGen; p.frames = []; p.frameStart = performance.now(); let last = performance.now(); const tick = now => { if (p.frameGen !== gen) return; p.frames.push(now - last); last = now; requestAnimationFrame(tick); }; requestAnimationFrame(tick); }); }
  async function frameStop() { return page.evaluate(() => { const p = window.__perfProbe; p.frameGen = (p.frameGen || 0) + 1; return { frames: p.frames.slice(1), spanMs: Math.round(performance.now() - p.frameStart) }; }); }
  function fmeta(st) { return { ...summarizeFrames(st.frames), spanMs: st.spanMs, fps: st.spanMs ? +((st.frames.length / st.spanMs) * 1000).toFixed(1) : 0 }; }
  async function idleFrames(label, ms) {
    const snap = await snapshot(label); await frameStart(); await page.waitForTimeout(ms); const st = await frameStop(); await finish(snap, { frames: fmeta(st) });
  }
  async function scrollFrames(label, selector) {
    const snap = await snapshot(label); await frameStart();
    await page.evaluate(async sel => {
      const el = document.querySelector(sel); if (!el) throw new Error('scroll missing ' + sel); el.scrollTop = 0;
      window.__scrollDiag = {};
      setTimeout(() => { const cs = getComputedStyle(document.querySelector('.hp-composer') || el); window.__scrollDiag = { cls: document.documentElement.className, bf: cs.backdropFilter, top: el.scrollTop }; }, 500);
      await new Promise(resolve => { const start = performance.now(); let i = 0; const tick = () => { el.scrollTop = i * 120; i++; if (performance.now() - start < 2200) requestAnimationFrame(tick); else resolve(); }; requestAnimationFrame(tick); });
    }, selector);
    const st = await frameStop(); const sd = await page.evaluate(() => window.__scrollDiag || null); await finish(snap, { frames: fmeta(st), scrollDiag: sd });
    if (process.env.DEBUG_SCROLL) console.log('scrollDiag', snap.label, JSON.stringify(sd));
  }

  // 先访问五个页面一次（含首次挂载），之后各页保持挂载，测真实切回体验。
  results.push({ name: 'load:home', metric: navEntry, domNodes: await page.evaluate(() => document.getElementsByTagName('*').length) });
  if (process.env.TRACE_SCROLL === '1') {
    const trace = [];
    session.on('Tracing.dataCollected', e => { if (Array.isArray(e.value)) trace.push(...e.value); });
    const done = new Promise(resolve => session.once('Tracing.tracingComplete', resolve));
    await session.send('Tracing.start', { categories: 'devtools.timeline,blink,cc,v8.execute,disabled-by-default-devtools.timeline', transferMode: 'ReportEvents' });
    await scrollFrames('trace:scroll-home', '.hp-scroll');
    await session.send('Tracing.end'); await done;
    const sums = new Map(), cnt = new Map();
    for (const e of trace) { if (e.ph !== 'X' || !(e.dur > 0)) continue; sums.set(e.name, (sums.get(e.name) || 0) + e.dur); cnt.set(e.name, (cnt.get(e.name) || 0) + 1); }
    const top = [...sums].map(([name, us]) => ({ name, ms: +(us / 1000).toFixed(1), n: cnt.get(name) })).sort((a, b) => b.ms - a.ms).slice(0, 35);
    console.log('SCROLL TRACE TOP', JSON.stringify(top, null, 2));
    console.log('SCROLL TRACE RESULT', JSON.stringify(results[results.length - 1]));
    await browser.close(); return;
  }
  if (process.env.DEBUG_SCROLL_FRAMES === '1') {
    await scrollFrames('debug:scroll-home', '.hp-scroll');
    console.log('DEBUG SCROLL FRAMES', JSON.stringify(results[results.length - 1]));
    await browser.close(); return;
  }
  if (process.env.DEBUG_SCROLL === '1') {
    await page.evaluate(() => { window.__scrollEvents = 0; const el = document.querySelector('.hp-scroll'); el.addEventListener('scroll', () => window.__scrollEvents++); el.scrollTop = 200; });
    await page.waitForTimeout(80);
    console.log('SCROLL DURING', await page.evaluate(() => ({ cls: document.documentElement.className, events: window.__scrollEvents, bf: getComputedStyle(document.querySelector('.hp-composer')).backdropFilter, topbar: getComputedStyle(document.querySelector('.tb-fx i')).backdropFilter, top: document.querySelector('.hp-scroll').scrollTop })));
    await page.waitForTimeout(400);
    console.log('SCROLL AFTER', await page.evaluate(() => ({ cls: document.documentElement.className, events: window.__scrollEvents, bf: getComputedStyle(document.querySelector('.hp-composer')).backdropFilter, topbar: getComputedStyle(document.querySelector('.tb-fx i')).backdropFilter })));
    await browser.close(); return;
  }
  if (process.env.JUST_HOME_IDLE === '1') {
    await idleFrames('just:home-idle', 3000);
    console.log('JUST HOME IDLE', JSON.stringify(results[results.length - 1]));
    await scrollFrames('just:home-scroll', '.hp-scroll');
    console.log('JUST HOME SCROLL', JSON.stringify(results[results.length - 1]));
    fs.writeFileSync('/tmp/novai-just-home-frame.json', JSON.stringify(results.slice(-2)));
    await browser.close(); return;
  }
  if (process.env.DIAG_HOME === '1') {
    const noBlur = '{ backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }';
    const conds = [
      ['no-veil', '.nv-veil { display: none !important; }'],
      ['allhome', '.hp *' + noBlur],
      ['cv-card', '.hp-card { content-visibility: auto; }'],
      ['cv-card-intr', '.hp-card { content-visibility: auto; contain-intrinsic-block-size: auto 300px; }'],
      ['cv-sections', '.hp-tpl, .hp-com { content-visibility: auto; contain-intrinsic-block-size: auto 1000px; }'],
      ['cv-all', '.hp-card, .hp-tpl, .hp-com { content-visibility: auto; }'],
    ];
    await page.evaluate(() => { const st = document.createElement('style'); st.id = 'diag-style'; document.head.appendChild(st); });
    for (let round = 0; round < 2; round++) {
      await page.evaluate(() => { document.getElementById('diag-style').textContent = ''; });
      await idleFrames('diag:r' + round + ':base', 1500);
      for (const [name, css] of conds) {
        await page.evaluate(c => { document.getElementById('diag-style').textContent = c; }, css);
        await idleFrames('diag:r' + round + ':' + name, 1500);
      }
    }
    await page.evaluate(() => { document.getElementById('diag-style').textContent = ''; });
    fs.writeFileSync('/tmp/novai-diag-home3.json', JSON.stringify(results, null, 2));
    for (const r of results) if (r.name.startsWith('diag:')) console.log(r.name, 'task', r.taskMs, 'long', r.longTasks, '/', r.longMaxMs, 'frames', JSON.stringify(r.frames));
    await browser.close(); return;
  }
  if (process.env.PROFILE_PROMPTS === '1') {
    await measureFirst('asset-manager');
    await session.send('Profiler.enable'); await session.send('Profiler.setSamplingInterval', { interval: 1000 }); await session.send('Profiler.start');
    const snapP = await snapshot('profile:prompts'); await page.locator('.am-seg3 button').filter({ hasText: '提示词' }).first().click(); await page.waitForTimeout(400); await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))); await finish(snapP);
    const prof = await session.send('Profiler.stop'); console.log('PROMPTS CPU PROFILE TOP', JSON.stringify(topCpuProfile(prof.profile, '/tmp/novai-prompts.cpuprofile'), null, 2));
    await browser.close(); return;
  }
  if (process.env.PROFILE_ASSET === '1') {
    await session.send('Profiler.enable'); await session.send('Profiler.setSamplingInterval', { interval: 1000 }); await session.send('Profiler.start');
    await measureFirst('asset-manager');
    const prof = await session.send('Profiler.stop');
    fs.writeFileSync('/tmp/novai-asset-profile.cpuprofile', JSON.stringify(prof.profile));
    const nodes = new Map(prof.profile.nodes.map(n => [n.id, n])); const sums = new Map();
    for (let i = 0; i < prof.profile.samples.length; i++) { const id = prof.profile.samples[i]; sums.set(id, (sums.get(id) || 0) + (prof.profile.timeDeltas[i] || 0)); }
    const top = [...sums].map(([id, us]) => { const n = nodes.get(id); return { ms: +(us / 1000).toFixed(1), fn: (n.callFrame.functionName || '(anonymous)'), url: n.callFrame.url.split('/').slice(-1)[0], line: n.callFrame.lineNumber + 1 }; }).sort((a, b) => b.ms - a.ms).slice(0, 30);
    console.log('CPU PROFILE TOP', JSON.stringify(top, null, 2));
    await browser.close(); return;
  }
  for (const id of ['canvas', 'store', 'asset-manager', 'community', 'me']) await measureFirst(id);

  // 先在各页默认状态（没有搜索筛选）量滚动，再切回与交互；搜索会把列表缩小，不能拿它当滚动基線。
  await nav('home'); await page.waitForTimeout(250);
  if (process.env.PROFILE_HOME === '1') {
    await session.send('Profiler.enable'); await session.send('Profiler.setSamplingInterval', { interval: 1000 }); await session.send('Profiler.start');
    await idleFrames('home:idle-frames', 3000);
    const prof = await session.send('Profiler.stop'); console.log('HOME IDLE CPU PROFILE TOP', JSON.stringify(topCpuProfile(prof.profile, '/tmp/novai-home-idle.cpuprofile'), null, 2));
  } else { await idleFrames('home:idle-frames', 3000); }
  for (const [id, sel] of [['home', '.hp-scroll'], ['canvas', '.cl'], ['store', '.mk'], ['asset-manager', '.am-scroll'], ['community', '.cm'], ['me', '.mp']]) { await nav(id); await page.waitForTimeout(300); await scrollFrames('scroll:' + id, sel); }

  for (let r = 0; r < ROUNDS; r++) { for (const id of ['home', 'canvas', 'store', 'asset-manager', 'community', 'me']) await measureRevisit(id); }

  // 页面内交互：切换标签 / 搜索 / 打开面板。
  await nav('canvas'); await page.waitForTimeout(300);
  let snap = await snapshot('canvas:search'); await page.locator('.cl-search input').fill('画布 0999'); await page.waitForTimeout(300); await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))); await finish(snap);

  await nav('store'); await page.waitForTimeout(250);
  snap = await snapshot('store:tab-skill'); await page.locator('.mk-tabs button', { hasText: '技能' }).first().click(); await page.waitForTimeout(300); await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))); await finish(snap);
  snap = await snapshot('store:search'); await page.locator('.mk-search input').fill('合成技能 12'); await page.waitForTimeout(300); await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))); await finish(snap);

  await nav('community'); await page.waitForTimeout(300);
  snap = await snapshot('community:tab-canvas'); await page.locator('.cm-tabs button', { hasText: '画布' }).first().click(); await page.waitForTimeout(400); await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))); await finish(snap);
  snap = await snapshot('community:search'); await page.locator('.cm-search input').fill('Lookbook'); await page.waitForTimeout(500); await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))); await finish(snap);

  await nav('me'); await page.waitForTimeout(300);
  snap = await snapshot('me:search'); await page.locator('.mp-search input').fill('合成作品'); await page.waitForTimeout(250); await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))); await finish(snap);

  await nav('asset-manager'); await page.waitForTimeout(300);
  // 素材库各子面板：提示词 / 工作流 / 本地上传 / 资产库
  for (const [label, text] of [['prompts', '提示词'], ['workflows', '工作流'], ['local', '本地上传'], ['assets', '资产库'], ['canvas-assets', '画布里的']]) {
    const before = await snapshot('asset:tab-' + label);
    const btns = await page.locator('.am-seg3 button, .am-src .am-tr').allTextContents();
    const target = page.locator('.am-seg3 button, .am-src .am-tr').filter({ hasText: text }).first();
    try { await target.click({ timeout: 15000 }); } catch (e) { results.push({ name: 'asset:tab-' + label, error: String(e.message || e) }); continue; }
    await page.waitForTimeout(350); await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))); await finish(before);
  }
  // 回到画布里的并测搜索（完整过滤/排序路径）
  await page.locator('.am-src .am-tr').filter({ hasText: '画布里的' }).first().click().catch(() => {}); await page.waitForTimeout(300);
  snap = await snapshot('asset:search'); await page.locator('.am-main input[type=search]').fill('画布素材 49'); await page.waitForTimeout(350); await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))); await finish(snap);

  await page.evaluate(() => { if (window.__perfProbe) window.__perfProbe.frameGen = (window.__perfProbe.frameGen || 0) + 1; });
  const out = { label: LABEL, base: BASE, time: new Date().toISOString(), viewport: '1440x900@1', rounds: ROUNDS, fixture: { canvases: 1000, canvasList: 1000, community: 300, assetItems: 5000, assetLibraries: 4, canvasAssets: 5000, canvasAssetsCanvases: 1000, localAssets: 2000, prompts: 1700, storeItems: 250, mcpServers: 30 }, nav: navEntry, pageErrors, results };
  fs.mkdirSync(path.dirname(OUT), { recursive: true }); fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log(JSON.stringify({ out: OUT, label: LABEL, rows: results.length, pageErrors: pageErrors.length }, null, 2));
  for (const r of results) { if (r.frames) console.log(r.name, 'task', r.taskMs, 'script', r.scriptMs, 'frames', JSON.stringify(r.frames)); else if (r.taskMs != null) console.log(r.name, 'task', r.taskMs, 'script', r.scriptMs, 'long', r.longTasks, 'ready', r.readyMs, 'api', r.apiRequests); }
  await browser.close();
}
main().catch(e => { console.error(e && e.stack || e); process.exit(1); });
