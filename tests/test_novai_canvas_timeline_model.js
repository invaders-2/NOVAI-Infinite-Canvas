#!/usr/bin/env node
'use strict';
/* 剪辑时间线的纯逻辑：时间码、整块挪位、修剪、切开、转场与变速换算
   跑法：node tests/test_novai_canvas_timeline_model.js */
const path = require('path');
const assert = require('assert');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const root = path.join(__dirname, '..');
function load(entry) {
    const result = esbuild.buildSync({ entryPoints: [path.join(root, entry)], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
    const module = { exports: {} };
    new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, require);
    return module.exports;
}
const M = load('novai-canvas-ui/src/canvas/canvas-next/timelineModel.ts');

const clip = (id, extra = {}) => ({ id, sourceNodeId: 'src', url: '/v/' + id + '.mp4', mediaKind: 'video', inPoint: 0, outPoint: 2, order: 0, ...extra });

// 时间码按 30fps 定帧
assert.strictEqual(M.fmtTC(0), '00:00:00');
assert.strictEqual(M.fmtTC(1.5), '00:01:15');
assert.strictEqual(M.fmtTC(61.2), '01:01:06');
assert.strictEqual(M.fmtTC(-3), '00:00:00', '负数夹到 0');
assert.strictEqual(M.fmtTC(3601), '60:01:00');
assert.strictEqual(M.parseTimecode('60：01：15'), 3601.5);
assert.strictEqual(M.parseTimecode('1:02'), 62);
assert.strictEqual(M.parseTimecode(' 3.5 '), 3.5);
for (const invalid of ['', '1:60:00', '00:02:30', '-1', '1.2.3']) assert.strictEqual(M.parseTimecode(invalid), null);
assert.strictEqual(M.frameSec, 1 / 30);

// 变速：时间线长度 = 使用区间 / 速度
const fast = clip('f', { inPoint: 0, outPoint: 4, speed: 2 });
assert.strictEqual(M.lenOf(fast), 2);
assert.strictEqual(M.speedOf({ speed: 99 }), 4, '变速夹到 4×');

// 整块挪位：选中 b、c 一起挪到 d 后面，相对顺序不变
const a = clip('a'); const b = clip('b'); const c = clip('c'); const d = clip('d');
const list = M.normalize([a, b, c, d].map((x) => ({ ...x })));
const placed = M.place(list, 'video');
const afterD = placed[3].end + 1;
const moved = M.moveGroupTo(list, 'b', new Set(['b', 'c']), afterD);
assert.deepStrictEqual(M.trackClips(moved, 'video').map((x) => x.id), ['a', 'd', 'b', 'c'], '整块挪到末尾');
const backFront = M.moveGroupTo(moved, 'b', new Set(['b', 'c']), -1);
assert.deepStrictEqual(M.trackClips(backFront, 'video').map((x) => x.id), ['b', 'c', 'a', 'd'], '整块挪到开头');

// 字幕轨不走整块挪位（有自己的 start / end）
const subs = M.normalize([{ id: 's1', sourceNodeId: '', url: '', mediaKind: 'video', type: 'subtitle', inPoint: 0, outPoint: 2, order: 0, start: 1, end: 3 }]);
assert.deepStrictEqual(M.moveGroupTo(subs, 's1', new Set(['s1']), 9), subs, '字幕原样返回');

// 修剪：不能越过素材长度，也不能短于 MIN_LEN
const src = clip('s', { inPoint: 1, outPoint: 3, srcDur: 3 });
assert.strictEqual(M.trimEdge(src, 'r', 99).outPoint, 3, '出点不超过源时长');
assert.strictEqual(M.trimEdge(src, 'r', -99).outPoint, src.inPoint + M.MIN_LEN, '至少留 0.1s');
const img = clip('i', { mediaKind: 'image', inPoint: 0, outPoint: 3 });
assert.strictEqual(M.trimEdge(img, 'r', 2).outPoint, 5, '图片只改显示时长');
assert.strictEqual(M.trimEdge(img, 'r', -99).outPoint, M.MIN_LEN);

// 切开：画面轨按源时间切，右半段默认无转场
const two = M.normalize([clip('x', { inPoint: 0, outPoint: 4 })]);
const cut = M.splitAt(two, 1.5, 'x', (c) => c.id + '_b');
assert.strictEqual(cut.clips.length, 2);
const [l, r] = M.trackClips(cut.clips, 'video');
assert.strictEqual(l.outPoint, 1.5); assert.strictEqual(r.inPoint, 1.5);
assert.strictEqual(r.trans, 'none');

// 转场：交叉溶解要上一段；没有上一段退化成黑场淡入，且不超过两段的一半
const d1 = clip('d1', { outPoint: 2 }); const d2 = clip('d2', { outPoint: 2, trans: 'dissolve', transMs: 5000 });
assert.strictEqual(M.transOf(d1, undefined).kind, 'none', '没设转场的片段就是 none');
assert.strictEqual(M.transOf(d2, undefined).kind, 'fade', '交叉溶解没有上一段时退化成黑场淡入');
assert.strictEqual(M.transOf({ ...d2, trans: 'fade' }, undefined).kind, 'fade');
assert.strictEqual(M.transOf(d2, d1).kind, 'dissolve');
assert.ok(M.transOf(d2, d1).sec <= 1, '转场不超过两段的一半');

// 渲染计划：毫秒整数 + 变速后的源出点
const plan = M.renderPlan([clip('p', { inPoint: 0, outPoint: 4, speed: 2, volume: 0.5 })]);
assert.strictEqual(plan.clips[0].durationMs, 2000);
assert.strictEqual(plan.clips[0].sourceOutMs, 4000);
assert.strictEqual(plan.clips[0].volume, 0.5);
assert.strictEqual(plan.durationMs, 2000);

// 帧尺寸：短边对齐清晰度档，宽高都是偶数（编码器要求）
const size = M.frameSize('9:16', '1080p');
assert.strictEqual(size.width, 1080); assert.strictEqual(size.height, 1920);
assert.ok(M.frameSize('21:9', '720p').width % 2 === 0);

// 自动清晰度：取最短边最大的那条素材定档，混进 720p 不会被拉低；一条可用尺寸都没有时默认 1080p
assert.strictEqual(M.autoRes([{ w: 1920, h: 1080 }, { w: 1280, h: 720 }]), '1080p', '1080p + 720p 跟 1080p');
assert.strictEqual(M.autoRes([{ w: 1280, h: 720 }, { w: 960, h: 720 }]), '720p', '全 720p 还是 720p');
assert.strictEqual(M.autoRes([]), '1080p', '空数组默认 1080p');
assert.strictEqual(M.autoRes([{ w: 0, h: 0 }, { w: NaN, h: 1080 }, { w: 1920, h: 0 }]), '1080p', '非法 / 0 值忽略');
assert.strictEqual(M.autoRes([{ w: 3840, h: 2160 }]), '4K', '2160p 走 4K');
assert.strictEqual(M.autoRes([{ w: 2560, h: 1440 }]), '2K', '1440p 走 2K');

// 画中画轨：自由摆放，长度按使用区间 / 速度；不影响主轨排位
const main1 = clip('m1', { inPoint: 0, outPoint: 4 });
const ov = clip('o1', { layer: 'overlay', start: 1.5, inPoint: 1, outPoint: 3 });
assert.strictEqual(M.trackOf(ov), 'overlay');
const ovp = M.place([main1, ov], 'overlay')[0];
assert.strictEqual(ovp.start, 1.5); assert.strictEqual(ovp.end, 3.5);
assert.strictEqual(M.place([main1, ov], 'video')[0].end, 4, '画中画不挤主轨');
assert.strictEqual(M.totalOf([main1, clip('o2', { layer: 'overlay', start: 5, outPoint: 2 })]), 7, '总长包含画中画');
assert.ok(M.needsCompositor([main1, ov]) && !M.needsCompositor([main1]), '用到画中画就走逐帧合成');
// 画中画左边修剪：入点和开始一起挪，结束不动
const ovl = M.trimEdge(ov, 'l', 0.5);
assert.strictEqual(ovl.inPoint, 1.5); assert.strictEqual(ovl.start, 2);
// 关键帧：两帧之间缓入缓出，帧外取端点值
const kc = clip('k', { outPoint: 4, kf: [{ t: 0, s: 0.5 }, { t: 2, s: 1 }] });
assert.strictEqual(M.tfAt(kc, 0).s, 0.5); assert.strictEqual(M.tfAt(kc, 3).s, 1);
assert.ok(Math.abs(M.tfAt(kc, 1).s - 0.75) < 1e-9, '正中间是一半（缓入缓出对称）');
assert.strictEqual(M.tfAt(kc, 1).x, 0.5, '没打关键帧的属性取默认');
const kc2 = M.upsertKey(kc, 1, { x: 0.2 });
assert.strictEqual(kc2.kf.length, 3); assert.strictEqual(M.keyAt(kc2, 1).x, 0.2);
// 切开带关键帧的片段：后半段的关键帧时间改成相对新片段
const sp = M.splitAt([kc], 1.5, 'k', () => 'k2').clips;
assert.strictEqual(sp.find((c) => c.id === 'k2').kf[0].t, 0.5);

// 专业修剪：滚动 / 滑移 / 滑动
const ra = clip('ra', { inPoint: 2, outPoint: 6, srcDur: 12, order: 0 }), rb = clip('rb', { inPoint: 2, outPoint: 6, srcDur: 10, order: 1 }), rc = clip('rc', { inPoint: 2, outPoint: 6, srcDur: 9, order: 2 });
const rolled = M.rollEdit([ra, rb, rc], 'ra', 1);
assert.strictEqual(rolled[0].outPoint, 7); assert.strictEqual(rolled[1].inPoint, 3);
assert.strictEqual(M.totalOf(rolled), M.totalOf([ra, rb, rc]), '滚动编辑总时长不变');
assert.strictEqual(M.rollEdit([ra, rb], 'ra', -99)[1].inPoint, 0, '右段入点不早于 0');
const slipped = M.slipEdit(rb, -1);
assert.strictEqual(slipped.inPoint, 3); assert.strictEqual(slipped.outPoint, 7); assert.strictEqual(M.lenOf(slipped), M.lenOf(rb), '滑移长度不变');
assert.strictEqual(M.slipEdit(rb, -99).outPoint, 10, '滑移不超过素材结尾');
const slid = M.slideEdit([ra, rb, rc], 'rb', 0.5);
assert.strictEqual(slid[0].outPoint, 6.5); assert.strictEqual(slid[1].inPoint, 2); assert.strictEqual(slid[2].inPoint, 2.5);
// 新转场 / 调色 / 自动压低 → 走逐帧合成
assert.ok(M.needsCompositor([clip('w', { trans: 'wipe' })]) && !M.needsCompositor([clip('d', { trans: 'dissolve' })]));
assert.strictEqual(M.colorFilter(clip('n')), ''); assert.ok(M.colorFilter(clip('g', { color: { s: 0 } })).includes('saturate(0%)'));
assert.strictEqual(M.place([clip('x1', { outPoint: 2 }), clip('x2', { outPoint: 2, order: 1, trans: 'slide', transMs: 500 })], 'video')[1].start, 1.5, '推入转场和溶解一样重叠进场');
const spans = [[2, 4]];
assert.strictEqual(M.duckGain(spans, 3, 0.25), 0.25); assert.strictEqual(M.duckGain(spans, 6, 0.25), 1);
assert.ok(Math.abs(M.duckGain(spans, 4.15, 0.25) - 0.625) < 1e-9, '离有声段 0.15 秒时压低到一半');
assert.ok(M.needsCompositor([clip('bgm', { mediaKind: 'audio', duck: 0.25 })]));

console.log('PASS  时间码 / 变速 / 整块挪位 / 修剪 / 切开 / 转场 / 渲染计划 / 画中画 / 关键帧 / 滚动滑移滑动 / 调色压低');

const smart = load('novai-canvas-ui/src/canvas/canvas-next/timelineSmart.ts');
const lines = [
    { start: 0, end: 1, text: '大家好。' },
    { start: 1, end: 1.4, text: '嗯' },
    { start: 1.5, end: 2.5, text: '大家好！' },
    { start: 3, end: 4, text: '嗯，这里保留' },
    { start: 10, end: 11, text: '嗯，这里保留' },
];
assert.deepStrictEqual(smart.speechHints(lines).map((h) => h.kind), ['语气词', '重复句']);
const gaps = [{ a: 1, b: 2, kind: '停顿' }, { a: 1.5, b: 2.5, kind: '语气词' }];
assert.deepStrictEqual(smart.mergedCuts(gaps), [{ a: 1, b: 2.5 }]);
assert.strictEqual(smart.mappedTime(2, smart.mergedCuts(gaps)), 1);
let serial = 0;
const newId = () => 'new-' + (++serial);
const master = clip('master', { inPoint: 1, outPoint: 11, speed: 2, kf: [{ t: 0, s: 1 }, { t: 5, s: 2 }] });
const edited = smart.smartEdit([master, clip('sound', { mediaKind: 'audio', outPoint: 5 }),
    clip('pip', { layer: 'overlay', start: 0.5, outPoint: 4 }),
    clip('line', { type: 'subtitle', start: 0.5, end: 4 }),
    clip('dropped', { type: 'subtitle', start: 1.1, end: 2 }),
], [...gaps, { a: 4, b: 4, kind: '分镜', clipId: 'master' }], newId);
assert.strictEqual(M.totalOf(edited), 3.5);
assert.deepStrictEqual(M.place(edited, 'video').map((p) => [p.clip.inPoint, p.clip.outPoint]), [[1, 3], [6, 9], [9, 11]]);
assert.strictEqual(M.place(edited, 'audio').at(-1).end, 3.5);
assert.strictEqual(M.place(edited, 'overlay').at(-1).end, 3);
assert.deepStrictEqual(M.place(edited, 'subtitle').map((p) => [p.start, p.end]), [[0.5, 2.5]]);
const take = { nodeId: 'fresh', url: '/take.mp4', dur: 11 };
const takeSpans = [{ a: 2, b: 4 }, { a: 7, b: 9 }];
const replaced = smart.spliceTake([master], master.id, takeSpans, take, newId);
assert.deepStrictEqual(replaced.map((c) => c.sourceNodeId), ['src', 'fresh', 'src', 'fresh', 'src']);
assert.strictEqual(M.totalOf(replaced), 5);
assert.strictEqual(replaced[1].kf[0].t, 0);
assert.strictEqual(smart.spliceTake([master], master.id, takeSpans, { ...take, dur: 8 }, newId), null);
assert.strictEqual(master.outPoint, 11);
console.log('PASS  口播筛选 / 区间合并 / 音画同步 / 字幕对齐 / 分段回填 / 短结果保护');

// P0：独立文字轨 / 主轨磁吸关闭后的 start 空隙 / 播放头切分与修剪
const txt = { id: 'txt1', sourceNodeId: '', url: '', mediaKind: 'video', inPoint: 0, outPoint: 2, order: 0, type: 'text', text: '标题', start: 1, end: 4 };
assert.strictEqual(M.trackOf(txt), 'text');
assert.deepStrictEqual(M.place([txt], 'text').map((p) => [p.start, p.end]), [[1, 4]]);
assert.ok(M.isFree('text'));
assert.ok(M.needsCompositor([txt]), '文字轨需要合成导出以和预览一致');
const textSplit = M.splitAt([txt], 2);
assert.strictEqual(textSplit.clips.filter((c) => c.type === 'text').length, 2);
assert.deepStrictEqual(M.place(textSplit.clips, 'text').map((p) => [p.start, p.end]), [[1, 2], [2, 4]]);
// 主轨磁吸关闭：片段带 start，可以留空隙；b 的切分/复制都保留时间位置
const g1 = clip('g1', { start: 0 }); const g2 = clip('g2', { start: 3 }); const g3 = clip('g3', { start: 5, outPoint: 1 });
assert.deepStrictEqual(M.place([g1, g2, g3], 'video').map((p) => [p.start, p.end]), [[0, 2], [3, 5], [5, 6]]);
assert.strictEqual(M.totalOf([g1, g2, g3]), 6);
const gSplit = M.splitAt([g1, g2], 4, undefined, () => 'g2-b').clips;
const g2b = gSplit.find((c) => c.id === 'g2-b');
assert.ok(g2b && g2b.start === 4, '带 start 的主轨片段在播放头处切开后右段保持时间位置');
const gDup = M.duplicate([g1], 'g1', 'g1-copy');
assert.strictEqual(gDup.find((c) => c.id === 'g1-copy').start, 2, '带 start 的主轨片段复制到原片段结束处');
// 带 start 的主轨片段左修剪：右边缘不动（入点增加多少，start 就增加多少）
const gTrim = M.trimEdge(g1, 'l', 0.5);
assert.strictEqual(gTrim.inPoint, 0.5);
assert.strictEqual(gTrim.start, 0.5);
assert.strictEqual(gTrim.start + M.lenOf(gTrim), 2);
// 开关磁吸：清掉 start 后恢复首尾相接
const noStart = [g1, g2, g3].map((c) => { const { start, ...rest } = c; return rest; });
assert.deepStrictEqual(M.place(noStart, 'video').map((p) => [p.start, p.end]), [[0, 2], [2, 4], [4, 5]]);
console.log('PASS  文字轨 / 主轨空隙 / 带位置切分复制与左修剪');

// P0 返工：主轨联动按所属镜头映射 / 删除补位 / 跨镜头保护 / 锁定轨保护 / 音频独立
const mkClip = (id, extra = {}) => ({ id, sourceNodeId: '', url: '/v/' + id + '.mp4', mediaKind: 'video', inPoint: 0, outPoint: 4, order: 0, ...extra });
const A = mkClip('A', { outPoint: 4 });
const B = mkClip('B', { outPoint: 4, order: 1 });
const C0 = mkClip('C', { outPoint: 2, order: 2 });
const S1 = { id: 'S1', sourceNodeId: '', url: '', mediaKind: 'video', inPoint: 0, outPoint: 2, order: 0, type: 'subtitle', text: 'S1', start: 0.5, end: 3.4 };
const S2 = { id: 'S2', sourceNodeId: '', url: '', mediaKind: 'video', inPoint: 0, outPoint: 2, order: 1, type: 'subtitle', text: 'S2', start: 4, end: 7.2 };
const bgm = { id: 'bgm', sourceNodeId: '', url: '/a.mp3', mediaKind: 'audio', inPoint: 0, outPoint: 9, order: 0, start: 0.2, independent: true };
const longPip = { id: 'pip', sourceNodeId: '', url: '/p.png', mediaKind: 'image', inPoint: 0, outPoint: 7, order: 0, layer: 'overlay', start: 0.5 };
const oldList = [A, B, C0, S1, S2, bgm, longPip];
// 拖动 A 到 B、C 后面：B→0, C→4, A→6
const reordered = [ { ...B, order: 0 }, { ...C0, order: 1 }, { ...A, order: 2 }, S1, S2, bgm, longPip ];
const movedRework = M.relinkAfterMove(oldList, reordered, { linkOn: true, linkOpts: { subtitle: true, audio: true, overlay: true } });
const pickClip = (list, id) => list.find((c) => c.id === id);
assert.deepStrictEqual([pickClip(movedRework, 'S1').start, pickClip(movedRework, 'S1').end], [6.5, 9.4], 'A 的字幕跟随 A 到 6–10');
assert.deepStrictEqual([pickClip(movedRework, 'S2').start, pickClip(movedRework, 'S2').end], [0, 3.2], 'B 的字幕跟随 B 到 0–4');
assert.strictEqual(pickClip(movedRework, 'bgm').start, 0.2, '独立背景音乐不跟随');
assert.strictEqual(pickClip(movedRework, 'pip').start, 0.5, '跨镜头画中画不跟随');
// 关闭字幕联动、锁定字幕轨：字幕都不动
assert.deepStrictEqual(M.relinkAfterMove(oldList, reordered, { linkOn: true, linkOpts: { subtitle: false } }).filter((c) => c.type === 'subtitle').map((c) => [c.id, c.start]), [['S1', 0.5], ['S2', 4]]);
assert.deepStrictEqual(M.relinkAfterMove(oldList, reordered, { linkOn: true, linkOpts: { subtitle: true }, locked: { subtitle: true } }).filter((c) => c.type === 'subtitle').map((c) => [c.id, c.start]), [['S1', 0.5], ['S2', 4]]);
// 删除 A：B 前移到 0，C 前移到 4；S1 随 A 删除，S2 跟随 B 前移到 0–3.2；bgm/长画中画保留
const afterDel = [ { ...B, order: 0 }, { ...C0, order: 1 }, S1, S2, bgm, longPip ];
const delLinked = M.relinkAfterDelete(oldList, afterDel, { linkOn: true, linkOpts: { subtitle: true, audio: true, overlay: true } });
assert.strictEqual(pickClip(delLinked, 'S1'), undefined, '属于被删 A 的字幕随 A 删除');
assert.deepStrictEqual([pickClip(delLinked, 'S2').start, pickClip(delLinked, 'S2').end], [0, 3.2], 'B 的字幕随主轨补位前移');
assert.ok(pickClip(delLinked, 'bgm') && pickClip(delLinked, 'bgm').start === 0.2, '跨镜头独立背景音乐保留原位');
assert.ok(pickClip(delLinked, 'pip') && pickClip(delLinked, 'pip').start === 0.5, '跨镜头画中画保留原位');
// 锁定字幕轨：删除 A 时不删 S1、不动 S2
const delLocked = M.relinkAfterDelete(oldList, afterDel, { linkOn: true, linkOpts: { subtitle: true }, locked: { subtitle: true } });
assert.ok(pickClip(delLocked, 'S1') && pickClip(delLocked, 'S1').start === 0.5 && pickClip(delLocked, 'S2').start === 4, '锁定字幕轨优先于联动');
// 关闭主轨联动：删除 A 不动任何字幕
const delUnlinked = M.relinkAfterDelete(oldList, afterDel, { linkOn: false, linkOpts: { subtitle: true } });
assert.ok(pickClip(delUnlinked, 'S1') && pickClip(delUnlinked, 'S1').start === 0.5 && pickClip(delUnlinked, 'S2').start === 4);
// 音频轨独立定位：带 start 可按任意位置留空隙；切换主轨磁吸只改画面轨不动音频
const aud1 = { id: 'aud1', sourceNodeId: '', url: '/a.wav', mediaKind: 'audio', inPoint: 0, outPoint: 2, order: 0, start: 1 };
const aud2 = { id: 'aud2', sourceNodeId: '', url: '/b.wav', mediaKind: 'audio', inPoint: 0, outPoint: 2, order: 1, start: 5 };
assert.deepStrictEqual(M.place([aud1, aud2], 'audio').map((p) => [p.start, p.end]), [[1, 3], [5, 7]]);
assert.ok(M.isFree('audio'));
const g1a = mkClip('ga', { start: 0, outPoint: 2 }); const g2a = mkClip('gb', { start: 3, outPoint: 2, order: 1 });
assert.deepStrictEqual(M.place([g1a, g2a, aud1, aud2], 'audio').map((p) => [p.start, p.end]), [[1, 3], [5, 7]], '音频独立位置不受主轨影响');
console.log('PASS  主轨联动归属映射 / 删除补位 / 跨镜头与锁定保护 / 音频独立定位');
// ===== 第三轮：唯一 ID / 分割联动 / 事务裁剪与保护 =====
// 历史重复 ID：第一条保留原 ID，其余确定性改名；normalize 也保证唯一
const dupA = clip('x', { outPoint: 4 }); const dupB = clip('x', { outPoint: 2, order: 1 }); const dupC = clip('y', { outPoint: 2, order: 2 });
const uniq = M.uniqueClipIds([dupA, dupB, dupC]);
assert.deepStrictEqual(uniq.map((c) => c.id), ['x', 'x_u1', 'y']);
assert.strictEqual(uniq[0], dupA, '正常片段对象保持不变');
assert.strictEqual(new Set(M.normalize([dupA, dupB, dupC]).map((c) => c.id)).size, 3, 'normalize 后 ID 唯一');
// splitAt 新 ID 冲突时自动退避，绝不复用已有 ID
const spId = M.splitAt([a, b], 1, undefined, () => 'b');
assert.strictEqual(spId.made.length, 1);
assert.strictEqual(new Set(spId.clips.map((c) => c.id)).size, spId.clips.length, 'splitAt 新 ID 与已有 ID 冲突时仍唯一');
// 主轨 A 在 2s 切开：跨切点的字幕后随切开（左保留原 id，右新 id），整段在右的跟随右段，B 的字幕不动
const r3A = clip('A', { outPoint: 4 }); const r3B = clip('B', { outPoint: 4, order: 1 });
const r3S1 = { id: 'S1', sourceNodeId: '', url: '', mediaKind: 'video', inPoint: 0, outPoint: 2, order: 0, type: 'subtitle', text: 'S1', start: 0.5, end: 3.4 };
const r3S3 = { id: 'S3', sourceNodeId: '', url: '', mediaKind: 'video', inPoint: 0, outPoint: 2, order: 1, type: 'subtitle', text: 'S3', start: 2.5, end: 3.6 };
const r3S4 = { id: 'S4', sourceNodeId: '', url: '', mediaKind: 'video', inPoint: 0, outPoint: 2, order: 2, type: 'subtitle', text: 'S4', start: 4.2, end: 5.2 };
const r3Old = [r3A, r3B, r3S1, r3S3, r3S4];
const r3Next = [{ ...r3A, outPoint: 2 }, { ...r3A, id: 'N', inPoint: 2, order: 1 }, { ...r3B, order: 2 }, r3S1, r3S3, r3S4];
const r3Split = M.relinkAfterEdit(r3Old, r3Next, { linkOn: true, linkOpts: { subtitle: true }, split: [{ oldId: 'A', newId: 'N', cut: 2 }], mkId: () => 'N_R' });
const rs = (id) => r3Split.find((c) => c.id === id);
assert.deepStrictEqual([rs('S1').start, rs('S1').end], [0.5, 2], '跨切点字幕左段保留原 id 并裁到切点');
assert.deepStrictEqual([rs('N_R').start, rs('N_R').end], [2, 3.4], '跨切点字幕右段生成新 id 并从切点开始');
assert.deepStrictEqual([rs('S3').start, rs('S3').end], [2.5, 3.6], '整段在右的跟随右段，位置不变');
assert.deepStrictEqual([rs('S4').start, rs('S4').end], [4.2, 5.2], 'B 的字幕不动');
assert.strictEqual(new Set(r3Split.map((c) => c.id)).size, r3Split.length, '联动切开后 ID 仍唯一');
// 主轨变短：只保留落在新主轨区间内的部分，完全落在外面的附属片段删除
const cOld = [r3A, clip('S1', { type: 'subtitle', start: 0.5, end: 3.4, text: 'S1' }), clip('S2', { type: 'subtitle', start: 2, end: 3.8, text: 'S2' }), clip('S3', { type: 'subtitle', start: 0.2, end: 0.6, text: 'S3' })];
const cNext = [{ ...r3A, outPoint: 2 }, cOld[1], cOld[2], cOld[3]];
const cClamp = M.relinkAfterEdit(cOld, cNext, { linkOn: true, linkOpts: { subtitle: true } });
assert.deepStrictEqual([cClamp.find((c) => c.id === 'S1').start, cClamp.find((c) => c.id === 'S1').end], [0.5, 2], '主轨变短：超出部分裁掉');
assert.strictEqual(cClamp.find((c) => c.id === 'S2'), undefined, '完全落在主轨外的附属片段删除');
assert.deepStrictEqual([cClamp.find((c) => c.id === 'S3').start, cClamp.find((c) => c.id === 'S3').end], [0.2, 0.6], '未被裁到的保持原样');
// 保护：锁定 / 未联动 / protectHidden / independent / skipIds 都跳过
const noMove = [{ ...r3A, outPoint: 2, order: 0 }, { ...r3B, order: 1 }, { ...r3B, id: 'B2', order: 2 }, r3S4];
const lockedRes = M.relinkAfterEdit(r3Old, [r3A, r3B, { ...r3B, id: 'B2', order: 2 }, r3S1, r3S3, r3S4].map((c) => (c.id === 'S3' ? { ...c, start: 8.5, end: 9.6 } : c)), { linkOn: true, linkOpts: { subtitle: true }, locked: { subtitle: true } });
assert.deepStrictEqual([lockedRes.find((c) => c.id === 'S3').start, lockedRes.find((c) => c.id === 'S3').end], [8.5, 9.6], '锁定轨道不参与联动');
const hiddenRes = M.relinkAfterEdit(r3Old, [r3A, r3B, { ...r3B, id: 'B2', order: 2 }, { ...r3S3, start: 8.5, end: 9.6 }, r3S1, r3S4], { linkOn: true, linkOpts: { subtitle: true }, protectHidden: { subtitle: true } });
assert.deepStrictEqual([hiddenRes.find((c) => c.id === 'S3').start, hiddenRes.find((c) => c.id === 'S3').end], [8.5, 9.6], '隐藏轨道不参与联动');
const offRes = M.relinkAfterEdit(r3Old, [r3A, r3B, { ...r3B, id: 'B2', order: 2 }, { ...r3S3, start: 8.5, end: 9.6 }, r3S1, r3S4], { linkOn: false, linkOpts: { subtitle: true } });
assert.strictEqual(offRes.find((c) => c.id === 'S3').start, 8.5, '关闭联动不动附属片段');
const indOld = [...r3Old, { ...r3S3, id: 'IND', independent: true }];
const indNext = [r3A, r3B, { ...r3B, id: 'B2', order: 2 }, { ...r3S3, id: 'IND', independent: true, start: 8.5, end: 9.6 }, r3S1, r3S3, r3S4];
const indRes = M.relinkAfterEdit(indOld, indNext, { linkOn: true, linkOpts: { subtitle: true } });
assert.deepStrictEqual([indRes.find((c) => c.id === 'IND').start, indRes.find((c) => c.id === 'IND').end], [8.5, 9.6], 'independent 片段不跟随');
const skipRes = M.relinkAfterEdit(r3Old, [r3A, r3B, { ...r3B, id: 'B2', order: 2 }, { ...r3S3, start: 8.5, end: 9.6 }, r3S1, r3S4], { linkOn: true, linkOpts: { subtitle: true }, skipIds: ['S3'] });
assert.strictEqual(skipRes.find((c) => c.id === 'S3').start, 8.5, '本次手工编辑的片段（skipIds）不被事务覆盖');
const noUnused = noMove;
assert.strictEqual(noUnused.length, 4);
// 主轨删除：所属字幕删除；跨镜头素材不受影响
const delRes = M.relinkAfterEdit(r3Old, [r3B, { ...r3B, id: 'B2', order: 1 }, r3S1, r3S3, r3S4], { linkOn: true, linkOpts: { subtitle: true } });
assert.strictEqual(delRes.find((c) => c.id === 'S1'), undefined, '所属主轨删除后字幕同步删除');
assert.strictEqual(delRes.find((c) => c.id === 'S3'), undefined, 'A 的另一条字幕也随 A 删除');
assert.ok(delRes.find((c) => c.id === 'S4') && Math.abs(delRes.find((c) => c.id === 'S4').start - 0.2) < 0.01, 'B 的字幕随 B 前移且不随 A 删除');
console.log('PASS  第三轮：ID 唯一 / 分割联动切开与归属 / 主轨变短裁剪 / 锁定·隐藏·关闭·independent·skip 保护');
