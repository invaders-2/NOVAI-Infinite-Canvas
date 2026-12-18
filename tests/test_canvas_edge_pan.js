#!/usr/bin/env node
'use strict';
/**
 * 画布框选「匀速」边缘自动平移（智能画布BEAT / canvas-next）：
 *  1) edgePan 纯函数：四边 / 四角 / 带外 / 带内不同深度 / 拖出视口，方向正确、
 *     单轴模长恒为 speed（斜角 = speed×√2，不做对角线归一化）；
 *  2) Viewport 接线：左键 / 右键共用 marq 路径、rAF 按 dt 积分、起点锚世界坐标、命中集合仍走 hitKey 去重。
 * 只读源码 + 跑纯函数，不花模型额度。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const canvas = 'novai-canvas-ui/src/canvas/canvas-next';
const src = read(canvas + '/edgePan.ts');
const vp = read(canvas + '/ui/Viewport.tsx');

let checks = 0;
const ok = (cond, label) => { assert(cond, label); checks += 1; console.log('  ✓ ' + label); };

/* ---------- 1. 常量与接线（源码级） ---------- */
ok(src.includes('export const EDGE_PAN_ZONE = 56;'), '模块顶部的 EDGE_PAN_ZONE = 56');
ok(src.includes('export const EDGE_PAN_SPEED = 600;'), '模块顶部的 EDGE_PAN_SPEED = 600');
ok(src.includes('export function edgePanVelocity('), '导出纯函数 edgePanVelocity');
ok(vp.includes('import { EDGE_PAN_SPEED, EDGE_PAN_ZONE, edgePanVelocity } from "../edgePan";'), 'Viewport 引入 edgePan 常量与纯函数');
ok(vp.includes('requestAnimationFrame(edgePanFrame)'), '边缘平移走 rAF 循环');
ok(vp.includes('Math.min(.5, (now - s.last) / 1000)'), '按 dt 积分（与帧率无关）');
ok(vp.includes('d.anchor.x * v.k') && vp.includes('d.anchor.y * v.k'), '框选起点锚在世界坐标，矩形随平移重算');
ok(vp.includes('if (key !== d.hitKey)') && vp.includes('store.setUI({ sel: new Set([...d.base, ...hit])'), '命中集合沿用 hitKey 去重');
ok(vp.includes('btn: 2') && vp.includes('e.button === 2'), '右键按住拖动复用 marq 路径');
ok(vp.includes('if (!d.moved && e.type !== "pointercancel") blankMenu'), '右键没动松手才弹空白菜单');
ok(vp.includes('if (nodeIdAt(t) || st.ui.pick || st.ui.replace || st.ui.cmtMode) return;'), '右键按在节点上保持现状（不框选）'); // nodeIdAt 同时认 .node 与端口层的 [data-port]
ok(vp.includes('addEventListener("blur", halt)') && vp.includes('removeEventListener("blur", halt); stopEdgePan()'), '卸载 / blur 停 rAF 并清理');
ok(vp.includes('stopEdgePan();\n    if (store.state.ui.marquee) store.setUI({ marquee: false });'), 'onPointerUp 里保留 ui.marquee 兜底复位');
ok(vp.includes('startEdgePan();') && (vp.match(/startEdgePan\(\);/g) || []).length === 1, '左右键共用同一个 startEdgePan（marq 分支只有一处）');

/* ---------- 2. 行为级（esbuild 打包纯函数） ---------- */
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const built = esbuild.buildSync({
  entryPoints: [path.join(root, canvas + '/edgePan.ts')],
  bundle: true, platform: 'node', format: 'cjs', target: 'node20', write: false, logLevel: 'silent',
});
const mod = { exports: {} };
new Function('module', 'exports', 'require', built.outputFiles[0].text)(mod, mod.exports, require);
const { edgePanVelocity, EDGE_PAN_ZONE, EDGE_PAN_SPEED } = mod.exports;
const { edgePanZone, edgePanUpdateLocked } = mod.exports;

const RECT = { left: 100, right: 1100, top: 80, bottom: 680 };
const mid = { x: 600, y: 400 };
const vel = (p, zone, speed) => edgePanVelocity(RECT, p, zone, speed);
const checkVel = (label, p, want, zone, speed) => {
  const v = vel(p, zone, speed);
  assert.deepStrictEqual(v, want, label + '：期望 ' + JSON.stringify(want) + '，实际 ' + JSON.stringify(v));
  checks += 1; console.log('  ✓ ' + label);
};

ok(EDGE_PAN_ZONE === 56 && EDGE_PAN_SPEED === 600, '导出常量值 56 / 600');
checkVel('带外中心不平移', mid, { vx: 0, vy: 0 });
checkVel('右边缘（带内 20px）向左平移', { x: RECT.right - 20, y: mid.y }, { vx: -600, vy: 0 });
checkVel('左边缘（带内 20px）向右平移', { x: RECT.left + 20, y: mid.y }, { vx: 600, vy: 0 });
checkVel('上边缘（带内 20px）向下平移', { x: mid.x, y: RECT.top + 20 }, { vx: 0, vy: 600 });
checkVel('下边缘（带内 20px）向上平移', { x: mid.x, y: RECT.bottom - 20 }, { vx: 0, vy: -600 });
checkVel('左上角两个方向同时满速', { x: RECT.left + 5, y: RECT.top + 5 }, { vx: 600, vy: 600 });
checkVel('右上角两个方向同时满速', { x: RECT.right - 5, y: RECT.top + 5 }, { vx: -600, vy: 600 });
checkVel('左下角两个方向同时满速', { x: RECT.left + 5, y: RECT.bottom - 5 }, { vx: 600, vy: -600 });
checkVel('右下角两个方向同时满速', { x: RECT.right - 5, y: RECT.bottom - 5 }, { vx: -600, vy: -600 });

/* 带内不同深度：进带即满速，不按深度加速 */
const depth = [1, 4, 20, 40, 55].map((d) => vel({ x: RECT.right - d, y: mid.y }).vx);
ok(depth.every((vx) => vx === -600), '右带内 1 / 4 / 20 / 40 / 55px 深度速度全为 -600');
const depthY = [1, 4, 20, 40, 55].map((d) => vel({ x: mid.x, y: RECT.bottom - d }).vy);
ok(depthY.every((vy) => vy === -600), '下带内不同深度速度全为 -600');

/* 模长：单轴恒为 600；斜角 = 600×√2（不做对角线归一化） */
const mag = (v) => Math.hypot(v.vx, v.vy);
ok(mag(vel({ x: RECT.right - 3, y: mid.y })) === 600, '单轴模长 = 600');
ok(mag(vel({ x: RECT.left + 3, y: RECT.top + 3 })) === 600 * Math.SQRT2, '斜角模长 = 600×√2');

/* 拖出视口（client 超出 rect）仍按 600 继续 */
checkVel('拖出右侧视口继续向左', { x: RECT.right + 400, y: mid.y }, { vx: -600, vy: 0 });
checkVel('拖出左侧视口继续向右', { x: RECT.left - 400, y: mid.y }, { vx: 600, vy: 0 });
checkVel('拖出上方继续向下', { x: mid.x, y: RECT.top - 400 }, { vx: 0, vy: 600 });
checkVel('拖出下方继续向上', { x: mid.x, y: RECT.bottom + 400 }, { vx: 0, vy: -600 });
checkVel('拖出右下角两个方向继续', { x: RECT.right + 400, y: RECT.bottom + 400 }, { vx: -600, vy: -600 });
checkVel('出界只有 x 超界时不带上 y', { x: RECT.right + 400, y: mid.y }, { vx: -600, vy: 0 });

/* 自定义 band / speed 参数 */
checkVel('zone / speed 可调（zone=100, speed=1200）', { x: RECT.right - 10, y: mid.y }, { vx: -1200, vy: 0 }, 100, 1200);
checkVel('zone 变窄后同样的点不在带内', { x: RECT.right - 10, y: mid.y }, { vx: 0, vy: 0 }, 8, 600);
checkVel('带边界外 1px 不动（右）', { x: RECT.right - EDGE_PAN_ZONE, y: mid.y }, { vx: 0, vy: 0 });

/* ---------- 3. 起点在边缘带内先锁住：离开过该带一次才解禁（本次拖拽内永久有效） ---------- */
/* 源码级：左右键 pointerdown 都记 startZone；pointermove / rAF 共用同一套 locked 状态 */
ok(vp.includes('import { edgePanUpdateLocked, edgePanZone, type EdgeZone } from "../edgePan";'), 'Viewport 引入边缘带 / 方向锁纯函数');
ok((vp.match(/const startZone = edgePanZone\(vp\.getBoundingClientRect\(\), \{ x: e\.clientX, y: e\.clientY \}, EDGE_PAN_ZONE\);/g) || []).length === 2, '左右键 pointerdown 两处都记下起点边缘带 startZone');
ok(vp.includes('btn: 2, startZone, locked: { ...startZone }') && vp.includes('cx: e.clientX, cy: e.clientY, startZone, locked: { ...startZone } };'), '两处 marq 初始 locked = startZone 拷贝');
ok(vp.includes('d.locked = edgePanUpdateLocked(d.locked, rect, { x: d.cx, y: d.cy }, EDGE_PAN_ZONE);'), '方向锁按当前指针位置推进（离开过带才解禁）');
ok(vp.includes('return edgePanVelocity(rect, { x: d.cx, y: d.cy }, EDGE_PAN_ZONE, EDGE_PAN_SPEED, d.locked);'), '速度按本次拖拽的 locked 状态过滤');
ok((vp.match(/const v = syncEdgePan\(d, vp\.getBoundingClientRect\(\)\);/g) || []).length === 2, 'rAF 与 startEdgePan 都走 syncEdgePan');
ok(vp.includes('if (rect) syncEdgePan(d, rect);') && (vp.match(/syncEdgePan\(/g) || []).length === 3, 'pointermove 也先走同一套 syncEdgePan（含 rAF / 启动共 3 处调用）');

/* 行为级：严格按真实 Viewport 的四步推进（pointerdown -> move -> move...），每步都过纯函数 */
const Z = EDGE_PAN_ZONE;
const startDrag = (start, zone = Z) => { const z = edgePanZone(RECT, start, zone); return { startZone: z, locked: { ...z } }; };
const moveDrag = (st, point, zone = Z, speed = EDGE_PAN_SPEED) => {
    st.locked = edgePanUpdateLocked(st.locked, RECT, point, zone);
    return edgePanVelocity(RECT, point, zone, speed, st.locked);
};
const sameZone = (got, want, label) => {
    assert.deepStrictEqual(got, want, label + '：期望 ' + JSON.stringify(want) + '，实际 ' + JSON.stringify(got));
    checks += 1; console.log('  ✓ ' + label);
};
const checkMove = (st, label, point, want, zone, speed) => {
    const v = moveDrag(st, point, zone, speed);
    assert.deepStrictEqual(v, want, label + '：期望 ' + JSON.stringify(want) + '，实际 ' + JSON.stringify(v));
    checks += 1; console.log('  ✓ ' + label);
};

/* 顶部带内起手：往下拖但没出带 / 往上拖出视口 → 都不平移 */
let st = startDrag({ x: mid.x, y: RECT.top + 10 });
sameZone(st.startZone, { l: false, r: false, t: true, b: false }, '顶部带内起点：startZone = {t}');
checkMove(st, '起点在顶部带内、往下拖仍留在带内 → 不平移', { x: mid.x, y: RECT.top + 40 }, { vx: 0, vy: 0 });
checkMove(st, '起点在顶部带内、往上拖出视口 → 仍不平移', { x: mid.x, y: RECT.top - 30 }, { vx: 0, vy: 0 });
checkMove(st, '起点在顶部带内、斜着拖进左带 → 顶部仍锁 vy=0；左边起点不在带内 → 水平照常', { x: RECT.left + 10, y: RECT.top + 20 }, { vx: 600, vy: 0 });

/* 顶部带内起手：先拖出带，再拖回顶部 → 解禁，往下平移；之后再也回不了锁 */
st = startDrag({ x: mid.x, y: RECT.top + 20 });
checkMove(st, '顶部带内起手先拖到中间（离开带）→ 不平移', mid, { vx: 0, vy: 0 });
sameZone(st.locked, { l: false, r: false, t: false, b: false }, '离开过顶部带后顶部方向解锁（其余方向本就不锁）');
checkMove(st, '离开过顶部带再拖回顶部 → 往下平移（vy = +600）', { x: mid.x, y: RECT.top + 20 }, { vx: 0, vy: 600 });
checkMove(st, '解禁后拖回中间 → 无速度', mid, { vx: 0, vy: 0 });
checkMove(st, '解禁后再次回到顶部 → 仍往下平移（永久解禁，不回锁）', { x: mid.x, y: RECT.top + 30 }, { vx: 0, vy: 600 });
checkMove(st, '解禁后拖到左下角 → 底边 / 左边方向可直接平移', { x: RECT.left + 10, y: RECT.bottom - 10 }, { vx: 600, vy: -600 });

/* 起点在中间：拖到四边任一方向照常满速（起点不在带内 → 初始就允许） */
const fourSides = [
    { name: '右', at: { x: RECT.right - 20, y: mid.y }, want: { vx: -600, vy: 0 } },
    { name: '左', at: { x: RECT.left + 20, y: mid.y }, want: { vx: 600, vy: 0 } },
    { name: '上', at: { x: mid.x, y: RECT.top + 20 }, want: { vx: 0, vy: 600 } },
    { name: '下', at: { x: mid.x, y: RECT.bottom - 20 }, want: { vx: 0, vy: -600 } },
];
for (const s of fourSides) {
    const d = startDrag(mid);
    sameZone(d.startZone, { l: false, r: false, t: false, b: false }, '中间起点 startZone 全空（拖到' + s.name + '边前）');
    checkMove(d, '起点在中间、拖到' + s.name + '边缘 → 照常平移', s.at, s.want);
}

/* 四边：起点在各自带内先锁住；离开过该带再回来才解禁 */
const edgeCases = [
    { key: 'l', name: '左', start: { x: RECT.left + 10, y: mid.y }, stay: { x: RECT.left + 30, y: mid.y }, back: { x: RECT.left + 10, y: mid.y }, free: { vx: 600, vy: 0 } },
    { key: 'r', name: '右', start: { x: RECT.right - 10, y: mid.y }, stay: { x: RECT.right - 30, y: mid.y }, back: { x: RECT.right - 10, y: mid.y }, free: { vx: -600, vy: 0 } },
    { key: 't', name: '上', start: { x: mid.x, y: RECT.top + 10 }, stay: { x: mid.x, y: RECT.top + 30 }, back: { x: mid.x, y: RECT.top + 10 }, free: { vx: 0, vy: 600 } },
    { key: 'b', name: '下', start: { x: mid.x, y: RECT.bottom - 10 }, stay: { x: mid.x, y: RECT.bottom - 30 }, back: { x: mid.x, y: RECT.bottom - 10 }, free: { vx: 0, vy: -600 } },
];
for (const e of edgeCases) {
    const d = startDrag(e.start);
    sameZone(d.startZone, { l: e.key === 'l', r: e.key === 'r', t: e.key === 't', b: e.key === 'b' }, '起点在' + e.name + '边带内：startZone 只标 ' + e.key);
    checkMove(d, '起点在' + e.name + '边带内、仍在带内拖 → 不平移', e.stay, { vx: 0, vy: 0 });
    checkMove(d, '起点在' + e.name + '边带内、拖出带（中间）→ 先无速度', mid, { vx: 0, vy: 0 });
    checkMove(d, '离开过' + e.name + '边带后再拖回 → 按' + e.name + '边平移', e.back, e.free);
}

/* 斜角：两个方向独立上锁 / 解禁 */
st = startDrag({ x: RECT.left + 10, y: RECT.top + 10 });
sameZone(st.startZone, { l: true, r: false, t: true, b: false }, '左上角起点：startZone = {l, t}');
checkMove(st, '左上角带内 → 两轴都不平移', { x: RECT.left + 20, y: RECT.top + 20 }, { vx: 0, vy: 0 });
checkMove(st, '左上角只往右拖出左带（仍在顶带）→ 只放开水平，顶部仍锁', { x: RECT.right - 20, y: RECT.top + 20 }, { vx: -600, vy: 0 });
sameZone(st.locked, { l: false, r: false, t: true, b: false }, '离开左带但没离开顶带：只解禁左方向，顶方向仍锁');
checkMove(st, '再往下拖出顶带 → 无速度但顶方向解禁', mid, { vx: 0, vy: 0 });
checkMove(st, '随后回到左上角 → 两个方向同时满速', { x: RECT.left + 10, y: RECT.top + 10 }, { vx: 600, vy: 600 });

/* 带边界严格不等号：起点恰在边界上不算带内，初始就允许 */
st = startDrag({ x: mid.x, y: RECT.top + Z });
sameZone(st.startZone, { l: false, r: false, t: false, b: false }, '起点恰在顶部带边界上：不算带内');
checkMove(st, '边界外起点拖入顶部带 → 初始即允许', { x: mid.x, y: RECT.top + 10 }, { vx: 0, vy: 600 });

/* 自定义 zone / speed：锁判定跟着同一个 zone 走 */
st = startDrag({ x: mid.x, y: RECT.top + 80 }, 100);
sameZone(st.startZone, { l: false, r: false, t: true, b: false }, '自定义 zone=100：起点在顶部带内');
checkMove(st, 'zone=100 顶部带内仍留带内 → 不平移', { x: mid.x, y: RECT.top + 30 }, { vx: 0, vy: 0 }, 100, 1200);
checkMove(st, 'zone=100 先离开顶部带 → 无速度', mid, { vx: 0, vy: 0 }, 100, 1200);
checkMove(st, 'zone=100 离开后再回顶部 → 按自定义 speed 平移', { x: mid.x, y: RECT.top + 20 }, { vx: 0, vy: 1200 }, 100, 1200);
checkMove(st, 'zone 变窄到 8 后同一顶部点不在带内 → 不平移', { x: mid.x, y: RECT.top + 20 }, { vx: 0, vy: 0 }, 8, 600);

/* 5 参数可选 locked 直接用：4 参数旧调用保持原行为 */
const four = edgePanVelocity(RECT, { x: RECT.right - 20, y: mid.y }, Z, 600);
const lockedR = edgePanVelocity(RECT, { x: RECT.right - 20, y: mid.y }, Z, 600, { l: false, r: true, t: false, b: false });
ok(four.vx === -600 && lockedR.vx === 0 && lockedR.vy === 0, '4 参数调用保持满速；第 5 参数 locked.r 只锁右方向');

/* 属性：edgePanZone 的带边界判定与 edgePanVelocity 的 4 参数方向逐点一致 */
let boundaryMismatch = null;
for (let x = RECT.left - 20; x <= RECT.right + 20; x += 17) {
    for (let y = RECT.top - 20; y <= RECT.bottom + 20; y += 13) {
        const p = { x, y };
        const z = edgePanZone(RECT, p, Z);
        const v = edgePanVelocity(RECT, p, Z, 600);
        const wantX = v.vx < 0 ? z.r : v.vx > 0 ? z.l : !(z.l || z.r);
        const wantY = v.vy < 0 ? z.b : v.vy > 0 ? z.t : !(z.t || z.b);
        if (!wantX || !wantY) { boundaryMismatch = p; break; }
    }
    if (boundaryMismatch) break;
}
ok(boundaryMismatch === null, '网格点 × 四边 / 四角：edgePanZone 与 edgePanVelocity 的带边界判定逐点一致' + (boundaryMismatch ? '（' + JSON.stringify(boundaryMismatch) + '）' : ''));

console.log('\n全部通过（' + checks + ' 项断言）');