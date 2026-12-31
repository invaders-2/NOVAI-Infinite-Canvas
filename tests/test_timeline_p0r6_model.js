#!/usr/bin/env node
'use strict';
/* 第六轮 P0 回归（模型层）：
   - P0-2 高倍速关联音频导出计划保留完整源区间，覆盖 1/16、1/8、4、8、16 倍；超出范围明确报错
   - P0-3 短字幕/短文字/画中画/短音效不被 MIN_LEN 延长，时间轴/SRT/预览/导出计划一致
   - P0-4 切口附近主轨与关联素材（音频/画中画/字幕）源入出点连续，不重复不丢失
   跑法：node tests/test_timeline_p0r6_model.js；P0R6_REPO=/tmp/基线 worktree 可对旧代码跑失败证明。 */
const path = require('path');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const root = path.join(__dirname, '..');
function load(entry) {
    const result = esbuild.buildSync({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
    const module = { exports: {} };
    new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, require);
    return module.exports;
}
const REPO = process.env.P0R6_REPO || root;
const M = load(path.join(REPO, 'novai-canvas-ui/src/canvas/canvas-next/timelineModel.ts'));
const r3 = (v) => Math.round(v * 1000) / 1000;
const near = (a, b, eps = 1e-3) => a !== undefined && a !== null && b !== undefined && b !== null && Math.abs(Number(a) - Number(b)) <= eps;
let passed = 0; const failed = []; const observations = {};
function check(name, ok, detail) {
    if (ok) { passed += 1; console.log('PASS  ' + name); }
    else { failed.push(name); console.log('FAIL  ' + name + (detail === undefined ? '' : '  ::  ' + JSON.stringify(detail).slice(0, 1000))); }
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
const ABC = () => [clip('A', { order: 0, outPoint: 4 })];
const edit = (oldList, nextList, opts = {}) => M.relinkAfterEdit(M.normalize(oldList), M.normalize(nextList), { ...LNK, ...opts });
const find = (list, id) => list.find((c) => c.id === id);
const span = (c) => (c ? [r3(c.start), r3(c.end)] : null);

/* ============================ P0-3 短字幕真实时长 ============================ */
scenario('P0-3 4× 后 1–1.2s 字幕真实区间 0.25–0.30，不显示到第 10 帧，SRT/导出一致', () => {
    const s0 = M.normalize([clip('A', { outPoint: 1.2 }), sub('S', 1, 1.2, { text: '短字幕' })]);
    const s1 = edit(s0, s0.map((c) => (c.id === 'A' ? { ...c, speed: 4 } : c)));
    const S = find(s1, 'S');
    const placed = M.place(s1, 'subtitle')[0];
    const srt = M.toSrt(s1);
    const plan = M.renderPlan(s1);
    const f8 = M.activeAt(s1, 'subtitle', 8 / 30);
    const f10 = M.activeAt(s1, 'subtitle', 10 / 30);
    check('P0-3 数据保存 0.25–0.30（4×）', near(S.start, 0.25) && near(S.end, 0.30), { S });
    check('P0-3 place 返回真实 0.25–0.30，不被 MIN_LEN 延长到 0.35', near(placed.start, 0.25) && near(placed.end, 0.30), { placed: { start: placed.start, end: placed.end } });
    check('P0-3 SRT 为 00:00:00,250 --> 00:00:00,300', /00:00:00,250 --> 00:00:00,300/.test(srt), { srt });
    check('P0-3 renderPlan 成片时长 300ms（不是 350ms）', plan.durationMs === 300, { durationMs: plan.durationMs });
    check('P0-3 30fps 第 8 帧显示、第 10 帧已消失', f8.length === 1 && f10.length === 0, { f8: f8.length, f10: f10.length });
    observations['p0-3-sub'] = { S, placed: { start: placed.start, end: placed.end }, srt, durationMs: plan.durationMs };
    const restored = edit(JSON.parse(JSON.stringify(s1)), s1.map((c) => (c.id === 'A' ? { ...c, speed: 1 } : c)));
    const R = find(restored, 'S');
    const pR = M.place(restored, 'subtitle')[0];
    check('P0-3 恢复 1× 后字幕/place 回到 1.00–1.20，SRT 同步恢复', near(R.start, 1) && near(R.end, 1.2) && near(pR.start, 1) && near(pR.end, 1.2) && /00:00:01,000 --> 00:00:01,200/.test(M.toSrt(restored)), { R, pR });
});

scenario('P0-3 短文字/短画中画/短音效/相邻字幕都不被最小长度撑大', () => {
    const list = M.normalize([
        clip('A', { outPoint: 4 }),
        sub('S1', 1.10, 1.16, { text: '相邻一' }), sub('S2', 1.140, 1.20, { text: '相邻二' }),
        txt('T', 1.10, 1.15, { text: '短文字' }),
        ovl('P', 1.95, 0, 0.05),
        aud('U', 1.95, 0, 0.05),
    ]);
    const ps = M.place(list, 'subtitle');
    const pt = M.place(list, 'text')[0];
    const po = M.place(list, 'overlay')[0];
    const plan = M.renderPlan(list);
    const U = plan.clips.find((c) => c.id === 'U');
    check('P0-3 相邻短字幕 1.10–1.16 / 1.14–1.20 均保留真实 end', near(ps[0].end, 1.16) && near(ps[1].end, 1.20) && near(ps[0].start, 1.10) && near(ps[1].start, 1.14), { ps: ps.map((p) => [p.start, p.end]) });
    check('P0-3 短文字 1.10–1.15 place 不延长', near(pt.start, 1.10) && near(pt.end, 1.15), { pt: [pt.start, pt.end] });
    check('P0-3 短画中画 1.95–2.00 place 不延长到 2.05', near(po.start, 1.95) && near(po.end, 2.00), { po: [po.start, po.end] });
    check('P0-3 短音效 renderPlan durationMs=50（不被 Math.max(100) 撑成 100ms）', U && U.durationMs === 50 && U.sourceInMs === 0 && U.sourceOutMs === 50, { U });
    const subPlan = M.renderPlan(M.normalize([clip('A', { outPoint: 1.2 }), sub('S1', 1.10, 1.16), sub('S2', 1.14, 1.20)]));
    check('P0-3 短字幕 renderPlan 时间线时长取真实 1.20s（不是按 1.25s）', subPlan.durationMs === 1200, { durationMs: subPlan.durationMs });
});

/* ============================ P0-2 导出速度 1/16–16× ============================ */
scenario('P0-2 renderPlan 覆盖 1/16、1/8、4、8、16×，保留完整源入出点', () => {
    const make = (speed) => M.renderPlan(M.normalize([clip('V', { outPoint: 4, speed: 4 }), aud('A', 0.25, 0, 2, { speed, linkOwnerId: 'V', start: 0.25 })]));
    const cases = [1 / 16, 1 / 8, 4, 8, 16];
    const obs = {};
    for (const sp of cases) {
        const plan = make(sp);
        const a = plan.clips.find((c) => c.id === 'A');
        obs[sp] = a;
        const wantDur = Math.round((2 / sp) * 1000);
        check('P0-2 ' + sp + '×：sourceIn 0 / sourceOut 2000 / speed ' + sp + ' / durationMs ' + wantDur,
            a && a.sourceInMs === 0 && a.sourceOutMs === 2000 && near(a.speed, sp, 1e-6) && a.durationMs === wantDur && a.timelineStartMs === 250,
            { actual: a, wantDur });
    }
    // 主轨 4× 也必须真正写入 4×（不是夹到 2 或更小）
    const main = make(8).clips.find((c) => c.id === 'V');
    check('P0-2 主轨 4× 正常写入 renderPlan', main && main.speed === 4 && main.durationMs === 1000 && main.sourceOutMs === 4000, { main });
    observations['p0-2-plan'] = obs;
});

scenario('P0-2 超出 1/16–16× 的倍速导出明确报错，不静默限制/截断', () => {
    for (const bad of [1 / 32, 32]) {
        let threw = ''; let plan = null;
        try { plan = M.renderPlan(M.normalize([clip('V', { outPoint: 4 }), aud('A', 0.25, 0, 2, { speed: bad })])); }
        catch (e) { threw = String((e && e.message) || e); }
        check('P0-2 倍速 ' + bad + '× 导出被明确阻止', /超出|支持范围/.test(threw) && plan === null, { threw, plan });
    }
});

/* ============================ P0-4 切口附近源区间连续 ============================ */
scenario('P0-4 主轨 2s 分割：关联音频/画中画左 0–0.05、右 0.05–1，不重复不丢失', () => {
    const s0 = M.normalize([clip('A', { outPoint: 4 }), aud('AU', 1.95, 0, 1), ovl('P', 1.95, 0, 1), sub('S', 1.96, 2.20, { text: '跨切点' })]);
    const split = M.splitAt(s0, 2, 'A', () => 'A2');
    const out = edit(s0, split.clips, { split: [{ oldId: 'A', newId: 'A2', cut: 2 }], mkId: (c, cut) => c.id + '_' + Math.round(cut * 1000) });
    const auL = find(out, 'AU');
    const auR = out.find((c) => c.mediaKind === 'audio' && c.linkOwnerId === 'A2');
    const pL = find(out, 'P'); const pR = out.find((c) => c.layer === 'overlay' && c.linkOwnerId === 'A2');
    const sL = find(out, 'S'); const sR = out.find((c) => c.type === 'subtitle' && c.linkOwnerId === 'A2');
    check('P0-4 音频左段源 0–0.05，右段源 0.05–1，切口连续', auL && auR && near(auL.inPoint, 0) && near(auL.outPoint, 0.05) && near(auR.inPoint, 0.05) && near(auR.outPoint, 1) && near(auL.start, 1.95) && near(auR.start, 2), { auL, auR });
    check('P0-4 画中画左段源 0–0.05，右段源 0.05–1，切口连续', pL && pR && near(pL.inPoint, 0) && near(pL.outPoint, 0.05) && near(pR.inPoint, 0.05) && near(pR.outPoint, 1) && near(pL.start, 1.95) && near(pR.start, 2), { pL, pR });
    check('P0-4 跨切点字幕左 1.96–2.00、右 2.00–2.20，不延长', sL && sR && near(sL.start, 1.96) && near(sL.end, 2) && near(sR.start, 2) && near(sR.end, 2.2), { sL, sR });
    observations['p0-4-split'] = { auL, auR, pL, pR, sL, sR };
});

scenario('P0-4 切点靠近关联素材左右边缘（0.01s）仍精确连续', () => {
    // 切点 2.00，关联素材 1.99 开始（左侧仅 0.01s）；切点 2.94，素材到 2.95 结束（右侧仅 0.01s）
    for (const [start, cut, inP, outP, wantCut] of [[1.99, 2, 0, 1, 0.01], [1.95, 2.94, 0, 1, 0.99]]) {
        const s0 = M.normalize([clip('A', { outPoint: 4 }), aud('AU', start, inP, outP)]);
        const split = M.splitAt(s0, cut, 'A', () => 'A2');
        const out = edit(s0, split.clips, { split: [{ oldId: 'A', newId: 'A2', cut }], mkId: (c, ct) => c.id + '_' + Math.round(ct * 1000) });
        const left = out.find((c) => c.id === 'AU');
        const right = out.find((c) => c.mediaKind === 'audio' && c.linkOwnerId === 'A2');
        check('P0-4 切点 ' + cut + ' / 素材 ' + start + '–' + (start + outP - inP) + '：左段 end=' + wantCut + '，右段 in=' + wantCut + '，右段 out=1',
            left && right && near(left.outPoint, wantCut) && near(right.inPoint, wantCut) && near(right.outPoint, 1) && near(left.start, start) && near(right.start, cut),
            { left, right, wantCut });
    }
});

scenario('P0-4 主轨靠近左右边缘切点也允许分割且保留真实源区间', () => {
    const s0 = M.normalize([clip('A', { outPoint: 4 })]);
    const leftEdge = M.splitAt(s0, 0.05, 'A', () => 'A2');
    const lL = find(leftEdge.clips, 'A'); const lR = find(leftEdge.clips, 'A2');
    check('P0-4 主轨 0.05s 处分割：左源 0–0.05、右源 0.05–4', lL && lR && near(lL.outPoint, 0.05) && near(lR.inPoint, 0.05) && near(lR.outPoint, 4), { lL, lR });
    const rightEdge = M.splitAt(s0, 3.98, 'A', () => 'A2');
    const rL = find(rightEdge.clips, 'A'); const rR = find(rightEdge.clips, 'A2');
    check('P0-4 主轨 3.98s 处分割：左源 0–3.98、右源 3.98–4', rL && rR && near(rL.outPoint, 3.98) && near(rR.inPoint, 3.98) && near(rR.outPoint, 4), { rL, rR });
});

scenario('P0-4 变速关联素材分割仍按有效倍速换算源区间', () => {
    const s0 = M.normalize([clip('A', { outPoint: 4 }), aud('AU', 1.95, 0, 1, { speed: 2 })]);
    const split = M.splitAt(s0, 2.5, 'A', () => 'A2');
    const out = edit(s0, split.clips, { split: [{ oldId: 'A', newId: 'A2', cut: 2.5 }], mkId: (c, ct) => c.id + '_' + Math.round(ct * 1000) });
    const left = out.find((c) => c.id === 'AU');
    const right = out.find((c) => c.mediaKind === 'audio' && c.linkOwnerId === 'A2');
    // 素材时间轴 1.95–2.45；切点 2.5 在素材结束后，不应切开，且随主轨保留（owner A）
    check('P0-4 切点在关联素材结束之后不误切、不改源区间', !right && left && near(left.inPoint, 0) && near(left.outPoint, 1) && near(left.start, 1.95), { left, right });
    const s1 = M.normalize([clip('A', { outPoint: 4 }), aud('AU', 1.5, 0, 1, { speed: 2 })]);
    const split2 = M.splitAt(s1, 2, 'A', () => 'A2');
    const out2 = edit(s1, split2.clips, { split: [{ oldId: 'A', newId: 'A2', cut: 2 }], mkId: (c, ct) => c.id + '_' + Math.round(ct * 1000) });
    const l2 = out2.find((c) => c.id === 'AU');
    const r2 = out2.find((c) => c.mediaKind === 'audio' && c.linkOwnerId === 'A2');
    // 素材时间轴 1.5–2.0，切点 2.0 在结束边界：不应产生右段；左段保持 0–1
    check('P0-4 切点贴在变速关联素材结束边界（2.0）不产生重复右段', !r2 && l2 && near(l2.inPoint, 0) && near(l2.outPoint, 1) && near(l2.start, 1.5), { l2, r2 });
});

console.log('\n==== P0R6 MODEL: PASS ' + passed + ' / FAIL ' + failed.length + ' ====');
if (failed.length) console.log('FAILED: ' + failed.join(' | '));
if (process.env.P0R6_OUT) require('fs').writeFileSync(process.env.P0R6_OUT, JSON.stringify({ passed, failed, observations }, null, 2));
process.exit(failed.length ? 1 : 0);
