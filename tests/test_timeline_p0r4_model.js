#!/usr/bin/env node
'use strict';
/* 第四轮 P0 回归（模型层）：非首段分割真实位置 / 左裁与变速按素材源时间映射 / 转场联动 / 关联轨道与关键帧
   跑法：node tests/test_timeline_p0r4_model.js */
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
const r3 = (v) => Math.round(v * 1000) / 1000;
const near = (a, b, eps = 1e-3) => Math.abs(a - b) <= eps;
const eqSpan = (c, s, e, msg) => {
    assert.ok(c, msg + ' 片段存在');
    assert.ok(near(c.start, s) && near(c.end, e), msg + ' 期望 ' + s + '–' + e + '，实际 ' + c.start + '–' + c.end);
};
const clip = (id, extra = {}) => ({ id, sourceNodeId: '', url: '/v/' + id + '.mp4', mediaKind: 'video', inPoint: 0, outPoint: 4, order: 0, ...extra });
const sub = (id, s, e, extra = {}) => ({ id, sourceNodeId: '', url: '', mediaKind: 'video', inPoint: 0, outPoint: 2, order: 0, type: 'subtitle', text: id, start: s, end: e, ...extra });
const txt = (id, s, e, extra = {}) => ({ id, sourceNodeId: '', url: '', mediaKind: 'video', inPoint: 0, outPoint: 2, order: 0, type: 'text', text: id, tf: { x: 0.5, y: 0.5, s: 1, o: 1, r: 0 }, start: s, end: e, ...extra });
const ovl = (id, s, inP, outP, extra = {}) => ({ id, sourceNodeId: '', url: '/p/' + id + '.mp4', mediaKind: 'video', inPoint: inP, outPoint: outP, order: 0, layer: 'overlay', start: s, ...extra });
const aud = (id, s, inP, outP, extra = {}) => ({ id, sourceNodeId: '', url: '/a/' + id + '.wav', mediaKind: 'audio', inPoint: inP, outPoint: outP, order: 0, start: s, ...extra });
const LNK = { linkOn: true, linkOpts: { subtitle: true, text: true, overlay: true, audio: true } };
const ABC = () => [clip('A', { order: 0, outPoint: 4 }), clip('B', { order: 1, outPoint: 4 }), clip('C', { order: 2, outPoint: 2 })];
const edit = (oldList, nextList, opts = LNK) => M.relinkAfterEdit(oldList, M.normalize(nextList), opts);
const find = (list, id) => list.find((c) => c.id === id);
const placedVideo = (list) => M.place(list, 'video').map((p) => [p.clip.id, r3(p.start), r3(p.end)]);

/* ---------- P0-1 非首段选中分割：必须按完整时间轴真实位置计算 ---------- */
{
    // 场景 A：A=4,B=4,C=2；播放头 6 秒切 B → 4–6 / 6–8
    const list = M.normalize(ABC());
    const r = M.splitAt(list, 6, 'B', () => 'B2');
    assert.strictEqual(r.made.length, 1, '场景 A 必须切出右段');
    const l = find(r.clips, 'B'), b2 = find(r.clips, 'B2'), c = find(r.clips, 'C'), a = find(r.clips, 'A');
    assert.ok(near(l.inPoint, 0) && near(l.outPoint, 2), 'B 左段入出点 0–2，实际 ' + l.inPoint + '–' + l.outPoint);
    assert.ok(near(b2.inPoint, 2) && near(b2.outPoint, 4), 'B 右段入出点 2–4');
    assert.deepStrictEqual(placedVideo(r.clips), [['A', 0, 4], ['B', 4, 6], ['B2', 6, 8], ['C', 8, 10]], '顺序/时间正确，C 不动');
    assert.ok(a && near(a.outPoint, 4));
    // 场景 B：A=1,B=4,C=2；播放头 2 秒切 B → 1–2 / 2–5（1s + 3s）
    const listB = M.normalize([clip('A', { order: 0, outPoint: 1 }), clip('B', { order: 1, outPoint: 4 }), clip('C', { order: 2, outPoint: 2 })]);
    const rB = M.splitAt(listB, 2, 'B', () => 'B2');
    assert.strictEqual(rB.made.length, 1, '场景 B 必须切出右段');
    assert.ok(near(find(rB.clips, 'B').outPoint, 1) && near(find(rB.clips, 'B2').inPoint, 1), '场景 B 切口在 2s：B out=1 / 右段 in=1');
    assert.deepStrictEqual(placedVideo(rB.clips), [['A', 0, 1], ['B', 1, 2], ['B2', 2, 5], ['C', 5, 7]], '场景 B 时间 1–2 / 2–5，C 前移 1s');
    // 第三 / 后续片段：A=1,B=2,C=4,D=2；播放头 6 切 C（3–7）→ 3–6 / 6–7
    const long = M.normalize([clip('A', { outPoint: 1, order: 0 }), clip('B', { outPoint: 2, order: 1 }), clip('C', { outPoint: 4, order: 2 }), clip('D', { outPoint: 2, order: 3 })]);
    const rLong = M.splitAt(long, 6, 'C', () => 'C2');
    assert.deepStrictEqual(placedVideo(rLong.clips), [['A', 0, 1], ['B', 1, 3], ['C', 3, 6], ['C2', 6, 7], ['D', 7, 9]], '第三段中心切分');
    // 磁吸关闭留空隙：A 0–4，B 6–10；播放头 8 切 B
    const gap = M.normalize([clip('A', { outPoint: 4, start: 0, order: 0 }), clip('B', { outPoint: 4, start: 6, order: 1 })]);
    const rGap = M.splitAt(gap, 8, 'B', () => 'B2');
    assert.deepStrictEqual(placedVideo(rGap.clips), [['A', 0, 4], ['B', 6, 8], ['B2', 8, 10]], '空隙场景：B 6–8 / 8–10 原位切开');
    assert.strictEqual(find(rGap.clips, 'B2').start, 8, '右段保留真实开始时间');
    // 转场重叠：A 0–4，B 溶解 500ms → B 3.5–7.5；播放头 5 切 B
    const tr = M.normalize([clip('A', { outPoint: 4, order: 0 }), clip('B', { outPoint: 4, order: 1, trans: 'dissolve', transMs: 500 })]);
    const rTr = M.splitAt(tr, 5, 'B', () => 'B2');
    const bL = find(rTr.clips, 'B'), bR = find(rTr.clips, 'B2');
    assert.deepStrictEqual(placedVideo(rTr.clips), [['A', 0, 4], ['B', 3.5, 5], ['B2', 5, 7.5]], '转场重叠片段按真实位置切开');
    assert.strictEqual(bL.trans, 'dissolve', '左段保留入场转场');
    assert.strictEqual(bR.trans, 'none', '右段无入场转场');
    // 切口在重叠转场内部（B 真实区间 3.5–7.5，溶解 0.5s）：3.8s 切 → 切口仍在 3.8s（误差 ≤ 1 帧）
    for (const cutT of [3.65, 3.8, 4.0, 4.2]) {
        const rr = M.splitAt(tr, cutT, 'B', () => 'B2');
        const pl = M.place(rr.clips, 'video');
        const leftP = pl.find((p) => p.clip.id === 'B'), rightP = pl.find((p) => p.clip.id === 'B2');
        assert.ok(leftP && rightP, '重叠转场内切分产生左右段');
        assert.ok(Math.abs(rightP.start - cutT) <= 1 / 30 + 1e-3, '转场内切分 ' + cutT + 's：右段起点 ' + rightP.start + ' 与播放头误差 ≤ 1 帧');
        assert.ok(Math.abs(leftP.end - rightP.start) < 1e-3, '左右段首尾相接');
        assert.ok(Math.abs(leftP.start - 3.5) < 1e-3, '左段保留原入场时间 3.5');
    }
    // 变速素材：A=1，B 源 1–5、2× → 时间轴 1–3；播放头 2 切 B → 切口源时间 3
    const spd = M.normalize([clip('A', { outPoint: 1, order: 0 }), clip('B', { inPoint: 1, outPoint: 5, speed: 2, order: 1 })]);
    const rSpd = M.splitAt(spd, 2, 'B', () => 'B2');
    const sL = find(rSpd.clips, 'B'), sR = find(rSpd.clips, 'B2');
    assert.ok(near(sL.outPoint, 3) && near(sR.inPoint, 3), '变速切口源时间 = 1 + (2-1)*2 = 3，实际 ' + sL.outPoint + '/' + sR.inPoint);
    assert.strictEqual(sL.speed, 2);
    assert.strictEqual(sR.speed, 2, '右段保留速度');
    assert.deepStrictEqual(placedVideo(rSpd.clips), [['A', 0, 1], ['B', 1, 2], ['B2', 2, 3]], '变速片段切口与播放头一致');
    // 跨切点字幕随主轨切开：B 的字幕 6.2–7.6，播放头 6.8
    const withSub = M.normalize([...ABC(), sub('S2', 6.2, 7.6)]);
    const rSub = M.splitAt(withSub, 6.8, 'B', () => 'B2');
    assert.ok(rSub.made.includes('B2'));
    const rel = M.relinkAfterEdit(withSub, rSub.clips, { ...LNK, split: [{ oldId: 'B', newId: 'B2', cut: 6.8 }], mkId: () => 'S2R' });
    eqSpan(find(rel, 'S2'), 6.2, 6.8, '跨切点字幕左段');
    eqSpan(find(rel, 'S2R'), 6.8, 7.6, '跨切点字幕右段');
    console.log('PASS  P0-1 非首段/空隙/转场/变速分割与跨切点联动（模型）');
}

/* ---------- P0-2 左裁按素材源时间区间重算联动字幕 ---------- */
{
    // 复现：A=4；S1=0.2–1，S2=2.5–3.5；播放头 2s 按 Q 左裁：S1 删除，S2 → 0.5–1.5
    const old = M.normalize([clip('A', { outPoint: 4 }), sub('S1', 0.2, 1), sub('S2', 2.5, 3.5)]);
    const next = [clip('A', { outPoint: 4, inPoint: 2 }), sub('S1', 0.2, 1), sub('S2', 2.5, 3.5)];
    const out = edit(old, next);
    assert.strictEqual(find(out, 'S1'), undefined, 'S1 落在被裁掉的素材 0–2 内，必须删除');
    eqSpan(find(out, 'S2'), 0.5, 1.5, 'S2 源 2.5–3.5 → 新时间轴 0.5–1.5');
    // S3=1–3 → 0–1
    const old3 = M.normalize([clip('A', { outPoint: 4 }), sub('S3', 1, 3)]);
    const out3 = edit(old3, [clip('A', { outPoint: 4, inPoint: 2 }), sub('S3', 1, 3)]);
    eqSpan(find(out3, 'S3'), 0, 1, 'S3=1–3 左裁 2s 后为 0–1');
    // E 右裁：A 4→3，S1 保留，S2 2.5–3，S3 1–3 不变
    const oldE = M.normalize([clip('A', { outPoint: 4 }), sub('S1', 0.2, 1), sub('S2', 2.5, 3.5), sub('S3', 1, 3)]);
    const outE = edit(oldE, [clip('A', { outPoint: 3 }), sub('S1', 0.2, 1), sub('S2', 2.5, 3.5), sub('S3', 1, 3)]);
    eqSpan(find(outE, 'S1'), 0.2, 1, 'E 右裁不影响 S1');
    eqSpan(find(outE, 'S2'), 2.5, 3, 'E 右裁截断 S2 到 3');
    eqSpan(find(outE, 'S3'), 1, 3, 'E 右裁边界上的 S3 保持 1–3');
    // 已有非零入点：A 源 2–6（时间轴 0–4），Q 1.5s → 源 3.5–6；S1 源 2.2–3 删除；S2 源 4–5 → 0.5–1.5
    const oldNP = M.normalize([clip('A', { inPoint: 2, outPoint: 6 }), sub('S1', 0.2, 1), sub('S2', 2, 3)]);
    const nextNP = [clip('A', { inPoint: 3.5, outPoint: 6 }), sub('S1', 0.2, 1), sub('S2', 2, 3)];
    const outNP = edit(oldNP, nextNP);
    assert.strictEqual(find(outNP, 'S1'), undefined, '非零入点：S1 源 2.2–3 被裁掉');
    eqSpan(find(outNP, 'S2'), 0.5, 1.5, '非零入点：S2 源 4–5 → 新轴 0.5–1.5');
    // 连续左裁：先 Q 1s（S1 保留 0.2–1→仍被第一次裁掉？1>0.2–1 源仍在 1–4 内边界；S2 → 1.5–2.5）再 Q 1.5s（累计 2.5s）→ S1 删除、S2 → 0–1
    const step1 = edit(old, [clip('A', { outPoint: 4, inPoint: 1 }), sub('S1', 0.2, 1), sub('S2', 2.5, 3.5)]);
    assert.strictEqual(find(step1, 'S1'), undefined, '第一次左裁 1s：S1 0.2–1 完全在裁掉的 0–1 内（端点 1 重合为零长度）应删除');
    eqSpan(find(step1, 'S2'), 1.5, 2.5, '第一次左裁 1s：S2 2.5–3.5 → 1.5–2.5');
    const step2Old = M.normalize(step1);
    const step2 = edit(step2Old, step2Old.map((c) => (c.id === 'A' ? { ...c, inPoint: 2.5 } : c)));
    assert.strictEqual(find(step2, 'S1'), undefined, '连续左裁：S1 最终被删除');
    eqSpan(find(step2, 'S2'), 0, 1, '连续左裁累计 2.5s 后 S2 为 0–1（源 2.5–3.5 从 2.5 起）');
    // 变速后裁剪：A 2×（时间轴 0–2），S1=1.25–1.75；Q 0.5s（源 1→3，时间轴 0–1.5）：S1 源 2.5–3.5 → 0.75–1.25
    const spdOld = M.normalize([clip('A', { outPoint: 4, speed: 2 }), sub('S1', 1.25, 1.75)]);
    const spdNext = [clip('A', { outPoint: 4, inPoint: 1, speed: 2 }), sub('S1', 1.25, 1.75)];
    const spdOut = edit(spdOld, spdNext);
    eqSpan(find(spdOut, 'S1'), 0.75, 1.25, '变速后左裁：S1 按源时间映射');
    // 先裁剪再变速：A 源 1–4（时间轴 0–3），S=1.5–2.5 → 源 2.5–3.5；2× 后时间轴 0–1.5，S=0.75–1.25
    const tcOld = M.normalize([clip('A', { inPoint: 1, outPoint: 4 }), sub('S', 1.5, 2.5)]);
    const tcNext = [clip('A', { inPoint: 1, outPoint: 4, speed: 2 }), sub('S', 1.5, 2.5)];
    const tcOut = edit(tcOld, tcNext);
    eqSpan(find(tcOut, 'S'), 0.75, 1.25, '先裁剪再变速：S 源 2.5–3.5 → 2× 时间轴 0.75–1.25');
    // 文字轨同样按源时间映射；完全删除
    const txtOld = M.normalize([clip('A', { outPoint: 4 }), txt('T1', 0.2, 1), txt('T2', 2.5, 3.5)]);
    const txtOut = edit(txtOld, [clip('A', { outPoint: 4, inPoint: 2 }), txt('T1', 0.2, 1), txt('T2', 2.5, 3.5)]);
    assert.strictEqual(find(txtOut, 'T1'), undefined, '文字 T1 完全被裁掉');
    eqSpan(find(txtOut, 'T2'), 0.5, 1.5, '文字 T2 重映射 0.5–1.5');
    // 画中画 / 音频：源时间映射 + 左裁 + 关键帧
    const ovOld = M.normalize([clip('A', { outPoint: 4 }), ovl('P1', 1, 0, 1, { kf: [{ t: 0, s: 1 }, { t: 1, s: 2 }] })]);
    const ovSpeed = edit(ovOld, [clip('A', { outPoint: 4, speed: 2 }), ovl('P1', 1, 0, 1, { kf: [{ t: 0, s: 1 }, { t: 1, s: 2 }] })]);
    const p1s = find(ovSpeed, 'P1');
    assert.ok(p1s && near(p1s.start, 0.5), '画中画 2× 后起点 0.5，实际 ' + (p1s && p1s.start));
    assert.ok(near(p1s.speed, 2) && near(p1s.inPoint, 0) && near(p1s.outPoint, 1), '画中画保持源入出点、速度同步 2×，实际 ' + JSON.stringify({ s: p1s.speed, i: p1s.inPoint, o: p1s.outPoint }));
    assert.ok(near(M.lenOf(p1s), 0.5) && near(p1s.start + M.lenOf(p1s), 1), '画中画新时长 0.5 对齐主轨');
    assert.ok(p1s.kf && near(p1s.kf[0].t, 0) && near(p1s.kf[1].t, 0.5), '画中画关键帧随内容重映射到 0–0.5');
    const ovTrim = edit(ovOld, [clip('A', { inPoint: 1.5, outPoint: 4 }), ovl('P1', 1, 0, 1)]);
    const p1t = find(ovTrim, 'P1');
    assert.ok(p1t && near(p1t.start, 0) && near(p1t.inPoint, 0.5) && near(p1t.outPoint, 1) && near(M.lenOf(p1t), 0.5), '画中画左裁 1.5s：只保留后半 0.5s 内容，实际 ' + JSON.stringify(p1t && { start: p1t.start, in: p1t.inPoint, out: p1t.outPoint, len: M.lenOf(p1t) }));
    const ovDel = edit(ovOld, [clip('A', { inPoint: 2, outPoint: 4 }), ovl('P1', 1, 0, 1)]);
    assert.strictEqual(find(ovDel, 'P1'), undefined, '画中画完全落在被裁掉部分则删除');
    const audOld = M.normalize([clip('A', { outPoint: 4 }), aud('U1', 1, 0, 1, { kf: [{ t: 0, o: 1 }, { t: 1, o: 0.2 }] })]);
    const audSpeed = edit(audOld, [clip('A', { outPoint: 4, speed: 2 }), aud('U1', 1, 0, 1, { kf: [{ t: 0, o: 1 }, { t: 1, o: 0.2 }] })]);
    const u1 = find(audSpeed, 'U1');
    assert.ok(u1 && near(u1.start, 0.5) && near(u1.speed, 2) && near(M.lenOf(u1), 0.5), '音频随主轨 2× 映射到 0.5–1，速度 2×');
    assert.ok(u1.kf && near(u1.kf[1].t, 0.5), '音频关键帧同步重映射');
    // 锁定 / 独立 / 关闭联动保护保持不变
    const lockOld = M.normalize([clip('A', { outPoint: 4 }), sub('S1', 0.2, 1, { independent: true }), sub('S2', 2.5, 3.5)]);
    const lockNext = [clip('A', { inPoint: 2, outPoint: 4 }), sub('S1', 0.2, 1, { independent: true }), sub('S2', 2.5, 3.5)];
    const lockOut = M.relinkAfterEdit(lockOld, lockNext, { ...LNK, locked: { subtitle: true } });
    eqSpan(find(lockOut, 'S1'), 0.2, 1, '锁定字幕轨不动');
    eqSpan(find(lockOut, 'S2'), 2.5, 3.5, '锁定字幕轨不动');
    const indOut = edit(lockOld, lockNext);
    eqSpan(find(indOut, 'S1'), 0.2, 1, 'independent 字幕不动');
    eqSpan(find(indOut, 'S2'), 0.5, 1.5, 'independent 之外的联动字幕仍正确映射');
    const offOut = M.relinkAfterEdit(lockOld, lockNext, { linkOn: false, linkOpts: LNK.linkOpts });
    eqSpan(find(offOut, 'S2'), 2.5, 3.5, '关闭联动不动');
    console.log('PASS  P0-2 左裁/右裁/连续/非零入点/变速/文字/画中画/音频/关键帧/保护（模型）');
}

/* ---------- P0-3 变速按素材源时间重新映射当前及后续关联内容 ---------- */
{
    for (const sp of [0.5, 1, 1.5, 2, 4]) {
        const old = M.normalize([...ABC(), sub('S2', 2.5, 3.5), sub('S9', 4.5, 6.5)]);
        const next = [clip('A', { outPoint: 4, speed: sp }), clip('B', { outPoint: 4, order: 1 }), clip('C', { outPoint: 2, order: 2 }), sub('S2', 2.5, 3.5), sub('S9', 4.5, 6.5)];
        const out = edit(old, next);
        eqSpan(find(out, 'S2'), r3(2.5 / sp), r3(3.5 / sp), sp + '× 时 A 内字幕 S2 按源时间映射');
        const shift = 4 / sp - 4;
        eqSpan(find(out, 'S9'), r3(4.5 + shift), r3(6.5 + shift), sp + '× 时后续 B 的字幕按实际时长差平移');
    }
    // 恢复原速：2× → 1×，内容与时间回到 2.5–3.5 / 4.5–6.5
    const old2x = M.normalize([clip('A', { outPoint: 4, speed: 2 }), clip('B', { outPoint: 4, order: 1 }), clip('C', { outPoint: 2, order: 2 }), sub('S2', 1.25, 1.75), sub('S9', 2.5, 4.5)]);
    const back = edit(old2x, [clip('A', { outPoint: 4, speed: 1 }), clip('B', { outPoint: 4, order: 1 }), clip('C', { outPoint: 2, order: 2 }), sub('S2', 1.25, 1.75), sub('S9', 2.5, 4.5)]);
    eqSpan(find(back, 'S2'), 2.5, 3.5, '恢复 1× 后 S2 回到 2.5–3.5');
    eqSpan(find(back, 'S9'), 4.5, 6.5, '恢复 1× 后 B 的字幕回到 4.5–6.5');
    // 先裁剪再变速 / 先变速再裁剪 的交叉验证
    const cutOld = M.normalize([clip('A', { inPoint: 0.5, outPoint: 3.5 }), sub('S', 1, 2)]);
    const cutSpeed = edit(cutOld, [clip('A', { inPoint: 0.5, outPoint: 3.5, speed: 2 }), sub('S', 1, 2)]);
    eqSpan(find(cutSpeed, 'S'), 0.5, 1, '先裁剪(源0.5–3.5)再变速 2×：S 源 1.5–2.5 → (1.5-0.5)/2=0.5–1.0');
    const spOld = M.normalize([clip('A', { outPoint: 4, speed: 2 }), sub('S', 1.25, 1.75)]);
    const spTrim = edit(spOld, [clip('A', { outPoint: 4, inPoint: 1, speed: 2 }), sub('S', 1.25, 1.75)]);
    eqSpan(find(spTrim, 'S'), 0.75, 1.25, '先变速 2× 再左裁 1s：S 源 2.5–3.5 → 0.75–1.25');
    // 音频 / 文字 / 画中画同步变速重映射
    const allOld = M.normalize([clip('A', { outPoint: 4 }), txt('T', 2.5, 3.5), ovl('P', 2.5, 0, 1), aud('U', 2.5, 0, 1)]);
    const allNew = edit(allOld, [clip('A', { outPoint: 4, speed: 2 }), txt('T', 2.5, 3.5), ovl('P', 2.5, 0, 1), aud('U', 2.5, 0, 1)]);
    eqSpan(find(allNew, 'T'), 1.25, 1.75, '文字随 2× 映射');
    assert.ok(near(find(allNew, 'P').start, 1.25) && near(M.lenOf(find(allNew, 'P')), 0.5), '画中画随 2× 映射到 1.25–1.75');
    assert.ok(near(find(allNew, 'U').start, 1.25) && near(M.lenOf(find(allNew, 'U')), 0.5), '音频随 2× 映射到 1.25–1.75');
    console.log('PASS  P0-3 0.5/1/1.5/2/4× 变速、先后裁剪、恢复原速、文字/音频/画中画（模型）');
}

/* ---------- P0-4 转场联动：按完整主轨布局重算关联内容 ---------- */
{
    // 复现：A=4,B=4,C=2；S2=4.5–6.5 绑定 B；B 加入场叠化 500ms → B 3.5、C 7.5、S2 4–6
    const old = M.normalize([...ABC(), sub('S2', 4.5, 6.5)]);
    const next = [clip('A', { outPoint: 4, order: 0 }), clip('B', { outPoint: 4, order: 1, trans: 'dissolve', transMs: 500 }), clip('C', { outPoint: 2, order: 2 }), sub('S2', 4.5, 6.5)];
    const placed = placedVideo(next);
    assert.deepStrictEqual(placed, [['A', 0, 4], ['B', 3.5, 7.5], ['C', 7.5, 9.5]], '转场后主轨布局');
    const out = edit(old, next);
    eqSpan(find(out, 'S2'), 4, 6, 'B 加 500ms 溶解后 S2 从 4.5–6.5 同步为 4–6');
    // 修改转场时长 1000ms → S2 3.5–5.5
    const oldT = M.normalize([clip('A', { outPoint: 4, order: 0 }), clip('B', { outPoint: 4, order: 1, trans: 'dissolve', transMs: 500 }), clip('C', { outPoint: 2, order: 2 }), sub('S2', 4, 6)]);
    const nextT = [clip('A', { outPoint: 4, order: 0 }), clip('B', { outPoint: 4, order: 1, trans: 'dissolve', transMs: 1000 }), clip('C', { outPoint: 2, order: 2 }), sub('S2', 4, 6)];
    eqSpan(find(edit(oldT, nextT), 'S2'), 3.5, 5.5, '转场时长改 1000ms 后 S2 3.5–5.5');
    // 替换为黑场淡入（不重叠）→ S2 回 4.5–6.5
    const nextFade = [clip('A', { outPoint: 4, order: 0 }), clip('B', { outPoint: 4, order: 1, trans: 'fade', transMs: 500 }), clip('C', { outPoint: 2, order: 2 }), sub('S2', 4, 6)];
    assert.deepStrictEqual(placedVideo(nextFade), [['A', 0, 4], ['B', 4, 8], ['C', 8, 10]], '黑场淡入不重叠');
    eqSpan(find(edit(oldT, nextFade), 'S2'), 4.5, 6.5, '替换为黑场淡入后 S2 回到 4.5–6.5');
    // 删除转场 → 回到 4.5–6.5
    const oldD = M.normalize([clip('A', { outPoint: 4, order: 0 }), clip('B', { outPoint: 4, order: 1, trans: 'dissolve', transMs: 500 }), clip('C', { outPoint: 2, order: 2 }), sub('S2', 4, 6)]);
    const nextD = [clip('A', { outPoint: 4, order: 0 }), clip('B', { outPoint: 4, order: 1, trans: 'none', transMs: 500 }), clip('C', { outPoint: 2, order: 2 }), sub('S2', 4, 6)];
    eqSpan(find(edit(oldD, nextD), 'S2'), 4.5, 6.5, '删除转场后 S2 回到 4.5–6.5');
    // 连续两个转场（B、C 各 500ms）无累计偏移：B 3.5–7.5、C 7–9；S2(源 0.5–2.5 in B) 4–6，S3(原 8.5–9.5 in C) → 7.5–8.5
    const old2 = M.normalize([clip('A', { outPoint: 4, order: 0 }), clip('B', { outPoint: 4, order: 1 }), clip('C', { outPoint: 2, order: 2 }), sub('S2', 4.5, 6.5), sub('S3', 8.5, 9.5)]);
    const next2 = [clip('A', { outPoint: 4, order: 0 }), clip('B', { outPoint: 4, order: 1, trans: 'dissolve', transMs: 500 }), clip('C', { outPoint: 2, order: 2, trans: 'wipe', transMs: 500 }), sub('S2', 4.5, 6.5), sub('S3', 8.5, 9.5)];
    assert.deepStrictEqual(placedVideo(next2), [['A', 0, 4], ['B', 3.5, 7.5], ['C', 7, 9]], '连续转场主轨布局');
    const out2 = edit(old2, next2);
    eqSpan(find(out2, 'S2'), 4, 6, '连续转场：B 内字幕 4–6');
    eqSpan(find(out2, 'S3'), 7.5, 8.5, '连续转场：C 内字幕 7.5–8.5，无累计偏移');
    // 转场 + 变速组合
    const old3 = M.normalize([clip('A', { outPoint: 4, order: 0 }), clip('B', { outPoint: 4, order: 1 }), sub('S2', 4.5, 6.5)]);
    const next3 = [clip('A', { outPoint: 4, order: 0 }), clip('B', { outPoint: 4, order: 1, speed: 2, trans: 'dissolve', transMs: 500 }), sub('S2', 4.5, 6.5)];
    // B 2× 后长度 2，溶解 500ms 上限 = min(2, 4)/2 = 1 → 但 transMs=500 → 0.5；B 起点 4-0.5=3.5，S2 源 0.5–2.5 → 时间轴 3.5+0.5/2=3.75 到 3.5+2.5/2=4.75
    const o3 = edit(old3, next3);
    eqSpan(find(o3, 'S2'), 3.75, 4.75, '转场+2× 组合：S2 = 3.75–4.75');
    console.log('PASS  P0-4 转场增/改/替换/删除/连续转场/组合（模型）');
}

console.log('\n==== P0R4 MODEL: PASS ====');