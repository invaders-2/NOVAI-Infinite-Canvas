#!/usr/bin/env node
'use strict';
/** 视频结果地址：真实视频 / 封面 / 旧画布恢复（唯一匹配 / 歧义 / 仅封面）、首尾帧与图片回填不受影响。 */
const path = require('path');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const root = path.join(__dirname, '..');
function load(entry) {
  const result = esbuild.buildSync({ entryPoints: [path.join(root, entry)], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
  const module = { exports: {} };
  new Function('module', 'exports', 'require', result.outputText || result.outputFiles[0].text)(module, module.exports, require);
  return module.exports;
}
const SG = load('novai-canvas-ui/src/canvas/canvas-next/scriptGenerator.ts');
const SV = load('novai-canvas-ui/src/canvas/canvas-next/scriptVideo.ts');
let passed = 0; const fails = [];
const check = (name, ok, detail) => { if (ok) { passed += 1; console.log('PASS  ' + name); } else { fails.push(name); console.log('FAIL  ' + name + (detail === undefined ? '' : '  ' + JSON.stringify(detail))); } };

// 脚本夹具
function makeScript() {
  let script = SG.emptyScriptGenerator('视频回填');
  const a = SG.addShotAt(script, 0, { description: '镜头一', firstFrame: '/assets/input/first.png', lastFrame: '/assets/input/last.png' });
  script = a.script;
  const b = SG.addShotAt(script, 1, { description: '镜头二' });
  script = b.script;
  return { script, s1: a.shot.id, s2: b.shot.id };
}
const vnode = (id, shotId, hist, tableId = 'script') => ({ id, kind: 'video', x: 0, y: 0, w: 100, h: 100, data: { gen: { hist, hi: 0, params: {} }, scriptOf: { tableId, shotId } } });
const scriptNode = { id: 'script', kind: 'table', x: 0, y: 0, w: 200, h: 100, data: {} };
const cover = '/assets/output/p1.png'; const v1 = '/assets/output/v1.mp4'; const v2 = '/assets/output/v2.mp4'; const p2 = '/assets/output/p2.png';

console.log('[1] applyScriptBatchResult：视频保存真实视频地址 + 封面 posters；图片不带 posters');
{
  const { script, s1 } = makeScript();
  const next = SG.applyScriptBatchResult(script, { shotId: s1, kind: 'video', inputVersion: 'v1', nodeId: 'r1', runId: 'b1', taskId: 't1', urls: [v1], posters: [cover], at: 123 });
  const vr = next.shots[0].videoResult;
  check('视频 urls = 真实视频地址（不是封面）', vr && vr.urls.length === 1 && vr.urls[0] === v1, vr);
  check('视频 posters = 封面（同下标）', vr && vr.posters && vr.posters[0] === cover, vr && vr.posters);
  check('保留 nodeId/runId/taskId/inputVersion', vr && vr.nodeId === 'r1' && vr.runId === 'b1' && vr.taskId === 't1' && vr.inputVersion === 'v1', vr);
  const normalized = SG.normalizeScriptGenerator(next);
  check('归一化往返保留 posters 与 urls', normalized && normalized.shots[0].videoResult.urls[0] === v1 && normalized.shots[0].videoResult.posters[0] === cover, normalized && normalized.shots[0].videoResult);
  const img = SG.applyScriptBatchResult(script, { shotId: s1, kind: 'image', inputVersion: 'v2', urls: ['/assets/output/i1.png'], posters: [cover] });
  check('图片结果不写入 posters，urls 原样', img.shots[0].imageResult && img.shots[0].imageResult.urls[0] === '/assets/output/i1.png' && !('posters' in img.shots[0].imageResult), img.shots[0].imageResult);
  check('视频写回不影响首尾帧', next.shots[0].firstFrame === '/assets/input/first.png' && next.shots[0].lastFrame === '/assets/input/last.png');
}

console.log('[2] applyScriptVideoRecovery：旧画布封面→视频，唯一写回；预期不匹配不改；首尾帧不变');
{
  const { script, s1 } = makeScript();
  const old = SG.applyScriptBatchResult(script, { shotId: s1, kind: 'video', inputVersion: 'v1', nodeId: 'r1', runId: 'b1', taskId: 't1', urls: [cover], at: 100 });
  const stale = SG.applyScriptVideoRecovery(old, s1, [v2], [v1], [cover]);
  check('记录已变化（预期地址不匹配）时不写回', stale === old, stale && stale.shots[0].videoResult);
  const fixed = SG.applyScriptVideoRecovery(old, s1, [cover], [v1], [cover]);
  const vr = fixed.shots[0].videoResult;
  check('唯一恢复后 urls 为真实视频、posters 为封面', vr.urls[0] === v1 && vr.posters[0] === cover, vr);
  check('恢复后仍保留 nodeId/runId/taskId/inputVersion/at', vr.nodeId === 'r1' && vr.runId === 'b1' && vr.taskId === 't1' && vr.inputVersion === 'v1' && vr.at === 100, vr);
  check('恢复不改首帧/尾帧', fixed.shots[0].firstFrame === '/assets/input/first.png' && fixed.shots[0].lastFrame === '/assets/input/last.png');
}

console.log('[3] resolveScriptVideos：真实视频 + 封面直接可播');
{
  const { script, s1 } = makeScript();
  const next = SG.applyScriptBatchResult(script, { shotId: s1, kind: 'video', inputVersion: 'v1', nodeId: 'r1', urls: [v1, v2], posters: [cover, ''], at: 1 });
  const doc = { nodes: [scriptNode, vnode('r1', s1, [{ url: v1, frame: cover }, { url: v2 }])] };
  const out = SV.resolveScriptVideos(doc, scriptNode, s1, next.shots[0].videoResult);
  check('真实视频保持原 url 与 poster', out.changed === false && out.items[0].state === 'video' && out.items[0].src === v1 && out.items[0].poster === cover && out.items[1].src === v2, out);
  const noPoster = SG.applyScriptBatchResult(script, { shotId: s1, kind: 'video', inputVersion: 'v1', nodeId: 'r1', urls: [v1], at: 1 });
  const out2 = SV.resolveScriptVideos(doc, scriptNode, s1, noPoster.shots[0].videoResult);
  check('没有 posters 时从结果节点历史补封面作为 poster，不改变视频源', out2.changed === false && out2.items[0].src === v1 && out2.items[0].poster === cover, out2);
}

console.log('[4] 只有封面（没有视频历史）：明确仅封面，不把 PNG 放进 video.src，不改写、不自动生成');
{
  const { script, s1 } = makeScript();
  const old = SG.applyScriptBatchResult(script, { shotId: s1, kind: 'video', inputVersion: 'v1', nodeId: 'missing', urls: [cover], at: 1 });
  const doc = { nodes: [scriptNode] };
  const out = SV.resolveScriptVideos(doc, scriptNode, s1, old.shots[0].videoResult);
  check('仅封面：state=cover，changed=false，原地址保留但不作为视频', out.items[0].state === 'cover' && out.changed === false && out.items[0].stored === cover && out.items[0].src === cover, out);
  check('仅封面：poster 指向封面用于展示', out.items[0].poster === cover, out.items[0]);
}

console.log('[5] 旧画布误存封面：按原输出节点 / 稳定 shotId 历史唯一找回');
{
  const { script, s1, s2 } = makeScript();
  const old = SG.applyScriptBatchResult(script, { shotId: s1, kind: 'video', inputVersion: 'v1', nodeId: 'r1', runId: 'b1', urls: [cover], at: 1 });
  // 同一镜头两次历史：只有 r1 的当前历史封面匹配；另一个镜头不同封面
  const doc = { nodes: [scriptNode, vnode('r1', s1, [{ url: v1, frame: cover }, { url: v2, frame: p2 }]), vnode('r9', s2, [{ url: '/assets/output/v9.mp4', frame: '/assets/output/p9.png' }])] };
  const out = SV.resolveScriptVideos(doc, scriptNode, s1, old.shots[0].videoResult);
  check('唯一找回真实视频，封面转为 poster', out.changed === true && out.items[0].state === 'video' && out.items[0].src === v1 && out.items[0].poster === cover && out.items[0].recovered === true, out);
  check('找回后的 urls/posters 用于写回', out.urls[0] === v1 && out.posters[0] === cover, out);
  check('定位原结果节点为 r1', out.locateNodeId === 'r1', out.locateNodeId);
  // 通过结果节点上的原 nodeId 指向唯一历史
  const doc2 = { nodes: [scriptNode, vnode('r2', s1, [{ url: v1, frame: cover }]), vnode('r3', s1, [{ url: v2, frame: '/assets/output/other.png' }])] };
  const out2 = SV.resolveScriptVideos(doc2, scriptNode, s1, old.shots[0].videoResult);
  check('多个同镜头结果节点时按原输出节点 nodeId 唯一确定', out2.items[0].src === v1 && out2.changed === true, out2);
}

console.log('[6] 旧画布歧义：多条历史视频都匹配同一封面且无唯一节点 → 保留原记录并提示定位');
{
  const { script, s1 } = makeScript();
  const old = SG.applyScriptBatchResult(script, { shotId: s1, kind: 'video', inputVersion: 'v1', urls: [cover], at: 1 });
  const doc = { nodes: [scriptNode, vnode('r1', s1, [{ url: v1, frame: cover }]), vnode('r2', s1, [{ url: v2, frame: cover }])] };
  const out = SV.resolveScriptVideos(doc, scriptNode, s1, old.shots[0].videoResult);
  check('歧义：不随便取最新视频，保持原 url，state=ambiguous-cover', out.changed === false && out.items[0].state === 'ambiguous-cover' && out.items[0].src === cover, out);
  const docSameNode = { nodes: [scriptNode, vnode('r1', s1, [{ url: v1, frame: cover }, { url: v2, frame: cover }])] };
  const outSame = SV.resolveScriptVideos(docSameNode, scriptNode, s1, old.shots[0].videoResult);
  check('同一节点两条历史同封面：同样判歧义，不默认取最新', outSame.changed === false && outSame.items[0].state === 'ambiguous-cover', outSame);
}

console.log('[7] 无扩展名 / 非图片地址：作为待校验视频地址，不误判为封面');
{
  const { script, s1 } = makeScript();
  const old = SG.applyScriptBatchResult(script, { shotId: s1, kind: 'video', inputVersion: 'v1', urls: ['/api/media/abc123'], at: 1 });
  const doc = { nodes: [scriptNode] };
  const out = SV.resolveScriptVideos(doc, scriptNode, s1, old.shots[0].videoResult);
  check('无扩展名地址：state=unresolved，src 仍是原地址交由播放器校验', out.items[0].state === 'unresolved' && out.items[0].src === '/api/media/abc123' && out.changed === false, out);
}

console.log('[8] 封面 URL 识别与不误判');
{
  check('png/jpg/webp 识别为图片', SV.isLikelyImageUrl('/assets/output/p1.png') && SV.isLikelyImageUrl('/x.jpg?t=1') && SV.isLikelyImageUrl('data:image/png;base64,xx'));
  check('mp4/webm/mov 识别为视频', SV.isLikelyVideoUrl('/v.mp4') && SV.isLikelyVideoUrl('https://x/y.webm?k=1') && SV.isLikelyVideoUrl('data:video/mp4;base64,xx'));
  check('视频地址不被误判为图片', !SV.isLikelyImageUrl('/v.mp4'));
}

console.log('\n[PASS] 视频结果地址与旧画布恢复：' + passed + ' 条通过' + (fails.length ? '，' + fails.length + ' 条失败' : ''));
if (fails.length) { console.log(fails.join('\n')); process.exit(1); }
