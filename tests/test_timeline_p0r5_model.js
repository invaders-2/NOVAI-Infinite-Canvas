#!/usr/bin/env node
'use strict';
/* 第五轮 P0 回归（模型层）：
   1) 转场重叠区关联内容归属持久化（linkOwnerId）与保护规则；
   2) 变速不静默删除短字幕/短文字/短音效（保留真实数据并可恢复）；
   3) 变速不截断关联音频/画中画源素材，超范围阻止有损操作；
   4) 主轨 / 画中画关键帧分割、裁剪、变速的源时间换算与画面连续性。
   跑法：node tests/test_timeline_p0r5_model.js；P0R5_REPO=/tmp/基线 worktree 可对旧代码跑失败证明。 */
const path = require('path');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const root = path.join(__dirname, '..');
function load(entry) {
    const result = esbuild.buildSync({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
    const module = { exports: {} };
    new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, require);
    return module.exports;
}
const REPO = process.env.P0R5_REPO || root;
const M = load(path.join(REPO, 'novai-canvas-ui/src/canvas/canvas-next/timelineModel.ts'));
const r3 = (v) => Math.round(v * 1000) / 1000;
const near = (a, b, eps = 1e-3) => a !== undefined && a !== null && b !== undefined && b !== null && Math.abs(Number(a) - Number(b)) <= eps;
let passed = 0; const failed = []; const observations = {};
function check(name, ok, detail) {
    if (ok) { passed += 1; console.log('PASS  ' + name); }
    else { failed.push(name); console.log('FAIL  ' + name + (detail === undefined ? '' : '  ::  ' + JSON.stringify(detail).slice(0, 900))); }
}
function scenario(name, fn) {
    try { fn(); } catch (e) { check(name + '：场景执行未抛错', false, { error: String((e && e.message) || e) }); }
}
const clip = (id, extra = {}) => ({ id, sourceNodeId: '', url: '/v/' + id + '.mp4', mediaKind: 'video', inPoint: 0, outPoint: 4, order: 0, ...extra });
const sub = (id, s, e, extra = {}) => ({ id, sourceNodeId: '', url: '', mediaKind: 'video', inPoint: 0, outPoint: 2, order: 0, type: 'subtitle', text: id, start: s, end: e, ...extra });
const txt = (id, s, e, extra = {}) => ({ id, sourceNodeId: '', url: '', mediaKind: 'video', inPoint: 0, outPoint: 2, order: 0, type: 'text', text: id, tf: { x: 0.5, y: 0.5, s: 1, o: 1, r: 0 }, start: s, end: e, ...extra });
const ovl = (id, s, inP, outP, extra = {}) => ({ id, sourceNodeId: '', url: '/p/' + id + '.mp4', mediaKind: 'video', inPoint: inP, outPoint: outP, order: 0, layer: 'overlay', start: s, ...extra });
const aud = (id, s, inP, outP, extra = {}) => ({ id, sourceNodeId: '', url: '/a/' + id + '.wav', mediaKind: 'audio', inPoint: inP, outPoint: outP, order: 0, start: s, ...extra });
const LNK = { linkOn: true, linkOpts: { subtitle: true, text: true, overlay: true, audio: true } };
const ABC = () => [clip('A', { order: 0, outPoint: 4 }), clip('B', { order: 1, outPoint: 4 }), clip('C', { order: 2, outPoint: 2 })];
const edit = (oldList, nextList, opts = {}) => M.relinkAfterEdit(M.normalize(oldList), M.normalize(nextList), { ...LNK, ...opts });
const editResult = (oldList, nextList, opts = {}) => M.relinkAfterEditResult(M.normalize(oldList), M.normalize(nextList), { ...LNK, ...opts });
const find = (list, id) => list.find((c) => c.id === id);
const span = (c) => (c ? [r3(c.start), r3(c.end)] : null);
const nearSpan = (c, s, e, eps = 1e-3) => !!c && near(c.start, s, eps) && near(c.end, e, eps);
const placedVideo = (list) => M.place(list, 'video').map((p) => [p.clip.id, r3(p.start), r3(p.end)]);
const jsonRound = (list) => JSON.parse(JSON.stringify(list));
const mainWith = (list, patch) => list.map((c) => (c.id === 'B' ? { ...c, ...patch } : c));

/* ============================ P0-1 转场重叠区关联内容归属 ============================ */
scenario('P0-1 添加/改时长/删除转场后字幕恢复原归属', () => {
    const s0 = M.normalize([...ABC(), sub('S', 4.1, 4.9), sub('T', 5.2, 6.5)]);
    const s1 = edit(s0, mainWith(s0, { trans: 'dissolve', transMs: 500 }));
    check('P0-1 加 500ms 溶解：B 3.5–7.5，S 3.6–4.4，T 4.7–6.0，归属 B 写入',
        placedVideo(s1).find((x) => x[0] === 'B')[1] === 3.5 && nearSpan(find(s1, 'S'), 3.6, 4.4) && nearSpan(find(s1, 'T'), 4.7, 6.0) && find(s1, 'S').linkOwnerId === 'B' && find(s1, 'T').linkOwnerId === 'B',
        { S: find(s1, 'S'), T: find(s1, 'T'), videos: placedVideo(s1) });
    const s2 = edit(s1, mainWith(s1, { transMs: 1000 }));
    check('P0-1 改 1000ms：B 3–7，S 3.1–3.9，T 4.2–5.5，归属仍 B',
        nearSpan(find(s2, 'S'), 3.1, 3.9) && nearSpan(find(s2, 'T'), 4.2, 5.5) && find(s2, 'S').linkOwnerId === 'B' && find(s2, 'T').linkOwnerId === 'B',
        { S: find(s2, 'S'), T: find(s2, 'T'), videos: placedVideo(s2) });
    const s2r = M.normalize(jsonRound(s2));
    const s3 = edit(s2r, mainWith(s2r, { trans: 'none', transMs: 0 }));
    check('P0-1 保存刷新后删转场选无：S 恢复 4.1–4.9，T 恢复 5.2–6.5（不是 3.1–3.9）',
        nearSpan(find(s3, 'S'), 4.1, 4.9) && nearSpan(find(s3, 'T'), 5.2, 6.5) && find(s3, 'S').linkOwnerId === 'B',
        { S: find(s3, 'S'), T: find(s3, 'T'), videos: placedVideo(s3) });
    observations['p0-1-chain'] = { afterAdd: find(s1, 'S'), after1000: find(s2, 'S'), afterRemove: find(s3, 'S') };
});

scenario('P0-1 短字幕跨转场替换/删除恢复与 A 尾字幕不误绑 B', () => {
    const base = M.normalize([...ABC(), sub('S', 4.1, 4.4), sub('ATail', 3.6, 3.9)]);
    const s1 = edit(base, mainWith(base, { trans: 'dissolve', transMs: 500 }));
    check('P0-1 短字幕 4.1–4.4 加溶解 → 3.6–3.9；A 尾字幕 3.6–3.9 不被绑定到 B',
        nearSpan(find(s1, 'S'), 3.6, 3.9) && find(s1, 'S').linkOwnerId === 'B' && nearSpan(find(s1, 'ATail'), 3.6, 3.9) && find(s1, 'ATail').linkOwnerId === 'A',
        { S: find(s1, 'S'), ATail: find(s1, 'ATail') });
    const s2 = edit(s1, mainWith(s1, { trans: 'fade', transMs: 500 }));
    check('P0-1 连续操作：溶解替换为黑场淡入，S 恢复 4.1–4.4，ATail 原地 3.6–3.9',
        nearSpan(find(s2, 'S'), 4.1, 4.4) && nearSpan(find(s2, 'ATail'), 3.6, 3.9) && find(s2, 'S').linkOwnerId === 'B',
        { S: find(s2, 'S'), ATail: find(s2, 'ATail') });
    const s3 = edit(s1, mainWith(s1, { trans: 'none', transMs: 0 }));
    check('P0-1 溶解后删除转场，S 恢复 4.1–4.4（不是停在 3.6–3.9）', nearSpan(find(s3, 'S'), 4.1, 4.4), { S: find(s3, 'S') });
    // 旧数据没有任何归属字段且已经处于重叠态：不得把 A 尾字幕误绑给 B
    const legacy = M.normalize([clip('A', { outPoint: 4, order: 0 }), clip('B', { outPoint: 4, order: 1, trans: 'dissolve', transMs: 500 }), clip('C', { outPoint: 2, order: 2 }), sub('ATail2', 3.6, 3.9), sub('S2', 4.1, 4.9)]);
    const legacyOut = edit(legacy, legacy.map((c) => (c.id === 'B' ? { ...c, trans: 'none', transMs: 0 } : c)));
    check('P0-1 旧数据重叠态删除转场：A 尾字幕保持 3.6–3.9 且不归属 B（重叠区明确属于 B 的字幕按 B 映射）',
        nearSpan(find(legacyOut, 'ATail2'), 3.6, 3.9) && find(legacyOut, 'ATail2').linkOwnerId !== 'B' && find(legacyOut, 'ATail2').linkDetached === true && nearSpan(find(legacyOut, 'S2'), 4.6, 5.4) && find(legacyOut, 'S2').linkOwnerId === 'B',
        { ATail2: find(legacyOut, 'ATail2'), S2: find(legacyOut, 'S2') });
});

scenario('P0-1 文字/音频/画中画跨转场联动与保存刷新', () => {
    const s0 = M.normalize([...ABC(), txt('TX', 4.2, 4.8), ovl('P', 4.2, 0, 1, { kf: [{ t: 0, x: 0.4 }, { t: 0.5, x: 0.6 }] }), aud('AU', 4.2, 0, 0.4)]);
    const s1 = edit(s0, mainWith(s0, { trans: 'dissolve', transMs: 500 }));
    const p1 = find(s1, 'P'); const au1 = find(s1, 'AU'); const tx1 = find(s1, 'TX');
    check('P0-1 加溶解：文字 3.7–4.3、画中画 start3.7、音频 start3.7，三者归属 B',
        nearSpan(tx1, 3.7, 4.3) && tx1.linkOwnerId === 'B' && near(p1 && p1.start, 3.7) && near(p1 && p1.inPoint, 0) && near(p1 && p1.outPoint, 1) && p1.linkOwnerId === 'B' && near(au1 && au1.start, 3.7) && near(au1 && au1.inPoint, 0) && near(au1 && au1.outPoint, 0.4) && au1.linkOwnerId === 'B',
        { TX: tx1, P: p1, AU: au1 });
    const s2 = edit(s1, mainWith(s1, { transMs: 1000 }));
    const p2 = find(s2, 'P'); const pu = M.rateOf(p2);
    const rel1 = jsonRound(s2); const s3 = edit(M.normalize(rel1), mainWith(rel1, { trans: 'none', transMs: 0 }));
    check('P0-1 改 1000ms 再删除：文字/画中画/音频都恢复 4.2 起点且保持源入出点/速度/关键帧',
        nearSpan(find(s3, 'TX'), 4.2, 4.8) && near(find(s3, 'P') && find(s3, 'P').start, 4.2) && near(find(s3, 'P').inPoint, 0) && near(find(s3, 'P').outPoint, 1) && near(M.rateOf(find(s3, 'P')), 1) && near(find(s3, 'AU').start, 4.2) && near(find(s3, 'AU').inPoint, 0) && near(find(s3, 'AU').outPoint, 0.4) && near(find(s3, 'P').kf[0].t, 0) && near(find(s3, 'P').kf[1].t, 0.5) && near(pu, 1),
        { TX: find(s3, 'TX'), P: find(s3, 'P'), AU: find(s3, 'AU'), midP: p2 });
});

scenario('P0-1 连续转场无累计偏移与保护规则', () => {
    const s0 = M.normalize([clip('A', { outPoint: 4, order: 0 }), clip('B', { outPoint: 4, order: 1 }), clip('C', { outPoint: 2, order: 2 }), sub('S2', 4.5, 5.0), sub('S3', 8.5, 9.0)]);
    const s1 = edit(s0, s0.map((c) => (c.id === 'B' ? { ...c, trans: 'dissolve', transMs: 500 } : c)));
    const s2 = edit(s1, s1.map((c) => (c.id === 'C' ? { ...c, trans: 'dissolve', transMs: 500 } : c)));
    const s3 = edit(s2, s2.map((c) => (c.id === 'B' ? { ...c, trans: 'none', transMs: 0 } : c)));
    check('P0-1 连续 B/C 各 500ms：B 3.5–7.5、C 7–9，S2 4–4.5、S3 7.5–8；删 B 转场后仍正确恢复',
        placedVideo(s2).join('|') === 'A,0,4|B,3.5,7.5|C,7,9' && nearSpan(find(s2, 'S2'), 4, 4.5) && nearSpan(find(s2, 'S3'), 7.5, 8) && nearSpan(find(s3, 'S2'), 4.5, 5) && nearSpan(find(s3, 'S3'), 8, 8.5) && find(s2, 'S3').linkOwnerId === 'C',
        { videos2: placedVideo(s2), S2: find(s2, 'S2'), S3: find(s2, 'S3'), S2after: find(s3, 'S2'), S3after: find(s3, 'S3') });
    const lockedOld = M.normalize([...ABC(), sub('S', 4.1, 4.9), sub('IND', 4.1, 4.9, { independent: true }), sub('CROSS', 3.7, 4.3)]);
    const lockedNext = mainWith(lockedOld, { trans: 'dissolve', transMs: 500 });
    const lockedOut = M.relinkAfterEdit(lockedOld, M.normalize(lockedNext), { ...LNK, locked: { subtitle: true } });
    const offOut = M.relinkAfterEdit(lockedOld, M.normalize(lockedNext), { ...LNK, linkOn: false });
    const indOut = edit(lockedOld, lockedNext);
    check('P0-1 锁定轨 / 关闭联动 / independent / 跨段素材保持不动',
        nearSpan(find(lockedOut, 'S'), 4.1, 4.9) && nearSpan(find(offOut, 'S'), 4.1, 4.9) && nearSpan(find(indOut, 'IND'), 4.1, 4.9) && nearSpan(find(indOut, 'CROSS'), 3.7, 4.3) && !find(indOut, 'CROSS').linkOwnerId && find(indOut, 'CROSS').linkDetached === true && nearSpan(find(indOut, 'S'), 3.6, 4.4),
        { locked: find(lockedOut, 'S'), off: find(offOut, 'S'), IND: find(indOut, 'IND'), CROSS: find(indOut, 'CROSS'), S: find(indOut, 'S') });
});

/* ============================ P0-2 变速不静默删除短字幕 ============================ */
scenario('P0-2 短字幕 1–1.3 在 4× 后保留并可恢复', () => {
    const s0 = M.normalize([clip('A', { outPoint: 4 }), sub('S', 1, 1.3, { text: '短字幕' })]);
    const s1 = edit(s0, s0.map((c) => (c.id === 'A' ? { ...c, speed: 4 } : c)));
    const sm = find(s1, 'S');
    check('P0-2 4×：短字幕仍存在，ID/文字保留，真实区间 0.25–0.325（不被 MIN_LEN 删除）',
        !!sm && near(sm.start, 0.25) && near(sm.end, 0.325) && sm.id === 'S' && sm.text === '短字幕' && sm.linkOwnerId === 'A',
        { S: sm, videos: placedVideo(s1) });
    const s2 = edit(jsonRound(s1), jsonRound(s1).map((c) => (c.id === 'A' ? { ...c, speed: 1 } : c)));
    check('P0-2 保存刷新后恢复 1×：短字幕回到 1–1.3，文字与 ID 不变',
        nearSpan(find(s2, 'S'), 1, 1.3) && find(s2, 'S').text === '短字幕' && find(s2, 'S').id === 'S',
        { S: find(s2, 'S') });
});

scenario('P0-2 连续变速往返与单字口播/短文字/短音效', () => {
    const s0 = M.normalize([clip('A', { outPoint: 4 }), sub('S', 1, 1.3, { text: '嗯' }), txt('T', 1, 1.15, { text: '短' }), aud('U', 1, 0, 0.3)]);
    let cur = s0; const trace = {};
    for (const sp of [0.5, 2, 4, 1]) {
        const nextRaw = cur.map((c) => (c.id === 'A' ? { ...c, speed: sp } : c));
        cur = edit(cur, nextRaw);
        trace[sp] = { S: span(find(cur, 'S')), T: span(find(cur, 'T')), U: find(cur, 'U') && { s: find(cur, 'U').start, i: find(cur, 'U').inPoint, o: find(cur, 'U').outPoint, k: M.rateOf(find(cur, 'U')) } };
    }
    check('P0-2 单字口播 1–1.3 / 短文字 1–1.15 / 短音效 0.3s 连续 0.5→2→4→1× 全程保留，最终全部恢复',
        nearSpan(find(cur, 'S'), 1, 1.3) && find(cur, 'S').text === '嗯' && nearSpan(find(cur, 'T'), 1, 1.15) && find(cur, 'T').text === '短' && near(find(cur, 'U').start, 1) && near(find(cur, 'U').inPoint, 0) && near(find(cur, 'U').outPoint, 0.3) && near(M.rateOf(find(cur, 'U')), 1),
        { trace, finalS: find(cur, 'S'), finalT: find(cur, 'T'), finalU: find(cur, 'U') });
    // 真正被裁掉的短字幕仍应删除
    const cropped = edit(M.normalize([clip('A', { outPoint: 4 }), sub('S0', 0.2, 0.3)]), [clip('A', { inPoint: 2, outPoint: 4 }), sub('S0', 0.2, 0.3)]);
    check('P0-2 真被左裁删除的短字幕（源 0.2–0.3）仍然删除', find(cropped, 'S0') === undefined, { clips: cropped });
    observations['p0-2-trace'] = trace;
});

/* ============================ P0-3 变速不截断关联音频/画中画源素材 ============================ */
scenario('P0-3 关联音频/画中画 2× 随主轨 1→4→1× 无损往返', () => {
    const kf = [{ t: 0, x: 0.2, o: 0.4 }, { t: 1, x: 0.6, o: 1 }];
    const s0 = M.normalize([clip('A', { outPoint: 4 }), aud('AU', 1, 0, 2, { speed: 2, kf }), ovl('P', 1, 0, 2, { speed: 2, kf })]);
    const s1 = edit(s0, s0.map((c) => (c.id === 'A' ? { ...c, speed: 4 } : c)));
    const au1 = find(s1, 'AU'); const p1 = find(s1, 'P');
    check('P0-3 主轨 4×：音频/画中画源入点 0、源出点 2（不被截成 1）、自身有效速度 8×、位置 0.25、时长 0.25',
        au1 && near(au1.inPoint, 0) && near(au1.outPoint, 2) && near(M.rateOf(au1), 8) && near(au1.start, 0.25) && near(M.lenOf(au1), 0.25) && p1 && near(p1.inPoint, 0) && near(p1.outPoint, 2) && near(M.rateOf(p1), 8) && near(p1.start, 0.25) && near(M.lenOf(p1), 0.25),
        { AU: au1, P: p1, A: find(s1, 'A') });
    const s1r = M.normalize(jsonRound(s1));
    const s2 = edit(s1r, s1r.map((c) => (c.id === 'A' ? { ...c, speed: 1 } : c)));
    const au2 = find(s2, 'AU'); const p2 = find(s2, 'P');
    check('P0-3 保存刷新后恢复 1×：源入点 0/源出点 2/自身速度 2×/位置 1/时长 1 全部还原，关键帧回到 0、1',
        au2 && near(au2.inPoint, 0) && near(au2.outPoint, 2) && near(M.rateOf(au2), 2) && near(au2.start, 1) && near(M.lenOf(au2), 1) && near(au2.kf[0].t, 0) && near(au2.kf[1].t, 1) && p2 && near(p2.inPoint, 0) && near(p2.outPoint, 2) && near(M.rateOf(p2), 2) && near(p2.start, 1) && near(M.lenOf(p2), 1) && near(p2.kf[0].t, 0) && near(p2.kf[1].t, 1) && near(M.tfAt(p2, 0).x, 0.2) && near(M.tfAt(p2, 1).x, 0.6),
        { AU: au2, P: p2 });
    const midAu = find(s1, 'AU');
    check('P0-3 中间态 8× 实际播放内容对应源 0–2（关键帧 0–0.25，x 0.2→0.6）', near(M.tfAt(midAu, 0).x, 0.2) && near(M.tfAt(midAu, 0.125).x, 0.4, 0.01) && near(M.tfAt(midAu, 0.25).x, 0.6), { midKf: midAu && midAu.kf, midTf: M.tfAt(midAu, 0.125) });
});

scenario('P0-3 超出内部支持范围时阻止有损操作而不是改写 outPoint', () => {
    const s0 = M.normalize([clip('A', { outPoint: 4, speed: 0.25 }), aud('AU', 1, 0, 2, { speed: 4 }), ovl('P', 1, 0, 2, { speed: 4 })]);
    const next = s0.map((c) => (c.id === 'A' ? { ...c, speed: 4 } : c));
    const res = editResult(s0, next);
    check('P0-3 需要 64× 超出 1/16–16×：返回错误并保留编辑前原样，不改 outPoint/速度',
        res.errors.length > 0 && /超出/.test(res.errors[0]) && JSON.stringify(res.clips) === JSON.stringify(M.normalize(s0)),
        { errors: res.errors, clips: res.clips });
    // 4× 主轨 + 自身 4× => 16× 在支持内，必须允许且不截断
    const ok0 = M.normalize([clip('A', { outPoint: 4 }), ovl('P', 1, 0, 2, { speed: 4 })]);
    const ok1 = editResult(ok0, ok0.map((c) => (c.id === 'A' ? { ...c, speed: 4 } : c)));
    const op = find(ok1.clips, 'P');
    check('P0-3 16× 边界内允许：源 0–2 保留、时轴位置 0.25、时长 0.125', ok1.errors.length === 0 && op && near(op.inPoint, 0) && near(op.outPoint, 2) && near(M.rateOf(op), 16) && near(op.start, 0.25) && near(M.lenOf(op), 0.125), { P: op, errors: ok1.errors });
});

/* ============================ P0-4 主轨关键帧时间换算与画面连续性 ============================ */
const KF = [{ t: 1, x: 0.35, y: 0.4, s: 0.5, o: 0.3, r: -10 }, { t: 3, x: 0.65, y: 0.6, s: 1.5, o: 0.9, r: 30 }];
const props5 = (a, b, eps = 0.004) => ['x', 'y', 's', 'o', 'r'].every((p) => near(a[p], b[p], eps));
scenario('P0-4 分割切口插值连续、原曲线保持（五属性）', () => {
    const c = clip('A', { outPoint: 4, kf: KF });
    const before = { pre: M.tfAt(c, 1.966667), cut: M.tfAt(c, 2), post: M.tfAt(c, 2.033333) };
    const r = M.splitAt(M.normalize([c]), 2, 'A', () => 'A2');
    const L = find(r.clips, 'A'); const R = find(r.clips, 'A2');
    check('P0-4 分割 2s：切口前一帧 x≈49.3%、后一帧 x≈50.7%，五属性与编辑前同一源帧一致',
        L && R && near(L.outPoint, 2) && near(R.inPoint, 2) && props5(M.tfAt(L, 1.966667), before.pre) && props5(M.tfAt(R, 0.033333), before.post) && props5(M.tfAt(L, 2), before.cut) && props5(M.tfAt(R, 0), before.cut),
        { preX: r3(M.tfAt(L, 1.966667).x * 100), postX: r3(M.tfAt(R, 0.033333).x * 100), beforePreX: r3(before.pre.x * 100), beforePostX: r3(before.post.x * 100), L, R });
    const back = M.setClipSpeed(M.setClipSpeed(L, 2), 1);
    check('P0-4 分割片段再变速 2× 再恢复 1×：画面数值回到原始曲线', props5(M.tfAt(back, 1.966667), before.pre) && props5(M.tfAt(back, 1), M.tfAt(c, 1)), { backTf: M.tfAt(back, 1.966667) });
});

scenario('P0-4 变速按源时间重映射主轨关键帧', () => {
    const c = clip('A', { outPoint: 4, kf: KF });
    const fast = M.setClipSpeed(c, 2);
    check('P0-4 2×：新第 1 秒（源第 2 秒）x=50%，关键帧 0.5s=35%、1.5s=65%，五属性与源帧一致',
        near(fast.kf.find((k) => near(k.t, 0.5)).x, 0.35) && near(fast.kf.find((k) => near(k.t, 1.5)).x, 0.65) && near(M.tfAt(fast, 1).x, 0.5) && props5(M.tfAt(fast, 1), M.tfAt(c, 2)) && props5(M.tfAt(fast, 0.5), M.tfAt(c, 1)) && props5(M.tfAt(fast, 1.5), M.tfAt(c, 3)),
        { fastTf1: M.tfAt(fast, 1), kf: fast.kf });
    const back = M.setClipSpeed(fast, 1);
    check('P0-4 2×→1× 恢复：关键帧回到 1s/3s，曲线与原始一致', near(M.tfAt(back, 1).x, 0.35) && near(M.tfAt(back, 3).x, 0.65) && props5(M.tfAt(back, 2), M.tfAt(c, 2)) && near(back.kf.find((k) => near(k.t, 1)).x, 0.35) && near(back.kf.find((k) => near(k.t, 3)).x, 0.65), { kf: back.kf });
});

scenario('P0-4 左右裁剪保留区间与边界状态（五属性）', () => {
    const c = clip('A', { outPoint: 4, kf: KF });
    const left = M.trimEdge(c, 'l', 2);
    check('P0-4 左裁 2s：新第 1 秒（源 3s）x=65%，边界 t0 为源 2s 的 50%，尾部仍与源帧一致',
        near(left.inPoint, 2) && near(M.tfAt(left, 0).x, 0.5) && near(M.tfAt(left, 1).x, 0.65) && props5(M.tfAt(left, 1), M.tfAt(c, 3)) && props5(M.tfAt(left, 0), M.tfAt(c, 2)) && props5(M.tfAt(left, 1.966667), M.tfAt(c, 3.966667)),
        { tf0: M.tfAt(left, 0), tf1: M.tfAt(left, 1), kf: left.kf, anchors: left.kfAnchors });
    const left2 = M.trimEdge(c, 'l', 2.5);
    check('P0-4 左裁 2.5s（越过首关键帧）：边界 t0 仍是原曲线源 2.5s 的值', props5(M.tfAt(left2, 0), M.tfAt(c, 2.5)), { tf0: M.tfAt(left2, 0), expect: M.tfAt(c, 2.5) });
    const right = M.trimEdge(c, 'r', -1);
    check('P0-4 右裁到 3s：保留区间 0–3 的每个源帧值与裁剪前一致（含边界 3s）', near(right.outPoint, 3) && props5(M.tfAt(right, 2), M.tfAt(c, 2)) && props5(M.tfAt(right, 2.966667), M.tfAt(c, 2.966667)) && props5(M.tfAt(right, 0), M.tfAt(c, 0)), { tf2: M.tfAt(right, 2), expect: M.tfAt(c, 2) });
});

scenario('P0-4 画中画关键帧同步（分割/裁剪/变速/往返）', () => {
    const P = ovl('P', 1, 0, 4, { kf: KF });
    const main = clip('A', { outPoint: 4 });
    const origTf = (lt) => M.tfAt(P, lt);
    const r = M.splitAt(M.normalize([main, P]), 2, 'P', () => 'P2');
    const L = find(r.clips, 'P'); const R = find(r.clips, 'P2');
    check('P0-4 画中画 2s 分割：右段 start2/inPoint1，切口两侧五属性与源帧一致',
        L && R && near(L.start, 1) && near(R.start, 2) && near(R.inPoint, 1) && props5(M.tfAt(L, 1), origTf(1)) && props5(M.tfAt(R, 0), origTf(1)) && props5(M.tfAt(R, 0.033333), origTf(1.033333)) && props5(M.tfAt(L, 0.966667), origTf(0.966667)),
        { L, R, leftTf: M.tfAt(L, 0.966667), rightTf: M.tfAt(R, 0.033333) });
    const trimmed = M.trimEdge(P, 'l', 0.5);
    check('P0-4 画中画左裁 0.5s：start1.5/inPoint0.5，新 t 的画面等于原 t+0.5 的画面',
        near(trimmed.start, 1.5) && near(trimmed.inPoint, 0.5) && props5(M.tfAt(trimmed, 1.5), origTf(2)) && props5(M.tfAt(trimmed, 0), origTf(0.5)) && props5(M.tfAt(trimmed, 2.5), origTf(3)),
        { trimmed, tf0: M.tfAt(trimmed, 0), expect0: origTf(0.5) });
    const fast = M.setClipSpeed(P, 2);
    check('P0-4 画中画 2×：新 t=1 的画面等于原 t=2，往返恢复原关键帧',
        near(fast.start, 1) && near(M.lenOf(fast), 2) && props5(M.tfAt(fast, 1), origTf(2)) && props5(M.tfAt(fast, 0.5), origTf(1)) && props5(M.tfAt(M.setClipSpeed(fast, 1), 1.5), origTf(1.5)),
        { fastTf: M.tfAt(fast, 1), expect: origTf(2), kf: fast.kf });
});

console.log('\n==== P0R5 MODEL: ' + passed + ' passed, ' + failed.length + ' failed ====');
if (failed.length) { console.log('FAILED: ' + failed.join(' | ')); process.exit(1); }
