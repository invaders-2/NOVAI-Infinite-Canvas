#!/usr/bin/env node
'use strict';
/** 浮动编辑器固定下方定位纯函数：间距 / 居中 / 宽度 / 安全区 / 限高 / 最小平移 / 幂等。 */
const path = require('path');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const root = path.join(__dirname, '..');
function load(entry) {
  const result = esbuild.buildSync({ entryPoints: [path.join(root, entry)], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
  const module = { exports: {} };
  new Function('module', 'exports', 'require', result.outputText || result.outputFiles[0].text)(module, module.exports, require);
  return module.exports;
}
const L = load('novai-canvas-ui/src/canvas/canvas-next/ui/panelLayout.ts');
const A = load('novai-canvas-ui/src/canvas/canvas-next/ui/panelAdaptive.ts');
const R = load('novai-canvas-ui/src/canvas/canvas-next/ui/panelReserve.ts');
let passed = 0; const fails = [];
const check = (name, ok, detail) => { if (ok) { passed += 1; console.log('PASS  ' + name); } else { fails.push(name); console.log('FAIL  ' + name + (detail === undefined ? '' : '  ' + JSON.stringify(detail))); } };
const near = (a, b, eps = 0.01) => Math.abs(a - b) <= eps;
const layout = (over) => L.layoutPanelBelow({
  stage: { width: 1440, height: 900 },
  node: { left: 512, top: 225, right: 675, bottom: 404 },
  safe: { top: 62, bottom: 760, left: 76, right: 8 },
  naturalWidth: 640, gap: 14, stripH: 0,
  ...over,
});
const centerDiff = (o, node) => Math.abs((o.left + o.width / 2) - (node.left + node.right) / 2);

// 1. 中央节点：正下方、居中、默认 640
{
  const o = layout({});
  check('中央：mode=below', o.mode === 'below');
  check('中央：间距 12–16（默认 14）', o.gap >= 12 && o.gap <= 16 && near(o.top - 404, 14), { top: o.top, gap: o.top - 404 });
  check('中央：面板宽度 640', o.width === 640, o.width);
  check('中央：水平中心差 ≤ 2px', centerDiff(o, { left: 512, right: 675 }) <= 2, centerDiff(o, { left: 512, right: 675 }));
  check('中央：无需平移', o.shiftX === 0 && o.shiftY === 0, { x: o.shiftX, y: o.shiftY });
  check('中央：底边不超过安全底边且按可用高度限高', o.maxHeight === 760 - o.top && o.top + o.maxHeight <= 760, { top: o.top, maxH: o.maxHeight });
}
// 2. 节点贴左：最小右移，不侧放，不压窄
{
  const node = { left: 0, top: 225, right: 160, bottom: 404 };
  const o = layout({ node });
  check('左侧：仍在节点正下方且宽度不变', o.mode === 'below' && o.width === 640 && near(o.top - node.bottom, 14), o);
  check('左侧：面板完整落在安全区（左安全区）', o.left >= 76 - 0.01 && o.left + o.width <= 1432 + 0.01, o);
  check('左侧：最小右移 = 安全左缘 - 初始左缘', near(o.shiftX, 76 - ((node.left + node.right) / 2 - 320)), o.shiftX);
  check('左侧：节点也完整可见', node.left + o.shiftX >= 76 - 0.01 && node.right + o.shiftX <= 1432 + 0.01, node.left + o.shiftX);
  const o2 = layout({ node: { left: node.left + o.shiftX, right: node.right + o.shiftX, top: node.top + o.shiftY, bottom: node.bottom + o.shiftY } });
  check('左侧：应用平移后再次计算位移为 0（幂等）', o2.shiftX === 0 && o2.shiftY === 0, o2);
}
// 3. 节点贴右：最小左移
{
  const node = { left: 1260, top: 225, right: 1420, bottom: 404 };
  const o = layout({ node });
  check('右侧：保持正下方居中，不因右侧助手栏压窄', o.width === 640 && o.left + o.width <= 1432 + 0.01 && centerDiff(o, { left: node.left + o.shiftX, right: node.right + o.shiftX }) <= 0.01, o);
  check('右侧：向最小幅度左移（不超过安全右缘）', near(o.left + o.width, 1432), { left: o.left, right: o.left + o.width, shiftX: o.shiftX });
  const o2 = layout({ node: { ...node, left: node.left + o.shiftX, right: node.right + o.shiftX } });
  check('右侧：二次计算位移为 0', o2.shiftX === 0, o2.shiftX);
}
// 4. 节点靠近底部：先限高，再最小上移，保证最小可读高度
{
  const node = { left: 512, top: 620, right: 675, bottom: 800 };
  const o = layout({ node });
  check('底部：仍为正下方且间距 14', o.mode === 'below' && near(o.top - (node.bottom + o.shiftY), 14), o);
  check('底部：可视高度 ≥ 最小可读高度', o.maxHeight >= L.PANEL_MIN_READABLE - 0.01, o.maxHeight);
  check('底部：面板底边不越过安全底边', o.top + o.maxHeight <= 760 + 0.01, { top: o.top, maxHeight: o.maxHeight });
  check('底部：节点被最小上移后仍完整可见', node.top + o.shiftY >= 62 - 0.01 && node.bottom + o.shiftY <= 760 + 0.01, node);
  check('底部：平移幅度最小（只补到最小可读高度）', near(o.shiftY, -(800 + 14 + L.PANEL_MIN_READABLE - 760)), o.shiftY);
  const o2 = layout({ node: { ...node, top: node.top + o.shiftY, bottom: node.bottom + o.shiftY } });
  check('底部：二次计算位移为 0', o2.shiftX === 0 && o2.shiftY === 0, o2);
}
// 5. 低高度（底部工具栏更低）：限高优先，不到万不得已不平移
{
  const o = layout({ stage: { width: 1280, height: 800 }, safe: { top: 62, bottom: 660, left: 76, right: 8 }, node: { left: 500, top: 200, right: 660, bottom: 380 } });
  check('1280×800：限高到安全底边，面板底边 ≤ 可用底边', o.top + o.maxHeight <= 660 + 0.01 && o.maxHeight === 660 - o.top, o);
  check('1280×800：居中且无平移', o.shiftX === 0 && o.shiftY === 0 && centerDiff(o, { left: 500, right: 660 }) <= 2, o);
}
// 6. 窄舞台：按安全区收窄（不是按左侧剩余空间）
{
  const o = layout({ stage: { width: 520, height: 900 }, safe: { top: 62, bottom: 760, left: 76, right: 8 } });
  check('窄舞台：宽度 = 安全区宽度（不再出现 422 之类按左侧空间挤窄）', o.width === 520 - 76 - 8 && o.width < 640, o.width);
  check('窄舞台：面板落在安全区左右边界内', o.left >= 76 - 0.01 && o.left + o.width <= 512 + 0.01, o);
}
// 7. 顶部越界节点：下移最小量，使节点与面板都在安全区内
{
  const node = { left: 512, top: 10, right: 675, bottom: 190 };
  const o = layout({ node });
  check('顶部：最小下移使节点回到安全区', near(o.shiftY, 62 - 10), o.shiftY);
  check('顶部：面板仍在节点下 14px', near(o.top - (node.bottom + o.shiftY), 14), o);
}
// 8. 极端小舞台 / 节点超高：不产生 NaN、面板在舞台内、仍保底可读高度
{
  for (const c of [
    { stage: { width: 320, height: 420 }, safe: { top: 40, bottom: 360, left: 8, right: 8 }, node: { left: 60, top: 60, right: 260, bottom: 200 } },
    { stage: { width: 1440, height: 900 }, safe: { top: 62, bottom: 760, left: 76, right: 8 }, node: { left: 300, top: 100, right: 900, bottom: 900 } },
  ]) {
    const o = layout(c);
    const finite = [o.left, o.top, o.width, o.maxHeight, o.shiftX, o.shiftY].every(Number.isFinite);
    check('极端：所有输出有限且高度 > 0', finite && o.width > 0 && o.maxHeight > 0, o);
    check('极端：面板不超出舞台左右 / 底部', o.left >= 0 && o.left + o.width <= c.stage.width + 0.01 && o.top + o.maxHeight <= c.stage.height + 0.01, o);
  }
}
// 9. 三段重拍纸条高度计入间距
{
  const o = layout({ stripH: 46 });
  check('附加条：面板 top = 节点底 + 间距 + 条高', near(o.top - 404, 14 + 46), o.top - 404);
  check('附加条：水平居中不受影响', centerDiff(o, { left: 512, right: 675 }) <= 0.01, o);
}
// 10. gap 被限制在 12–16（不允许离得很远）
{
  check('间距下限 12', L.layoutPanelBelow({ stage: { width: 1440, height: 900 }, node: { left: 500, top: 200, right: 700, bottom: 400 }, safe: { top: 60, bottom: 760, left: 8, right: 8 }, gap: 0 }).gap === 12);
  check('间距上限 16', L.layoutPanelBelow({ stage: { width: 1440, height: 900 }, node: { left: 500, top: 200, right: 700, bottom: 400 }, safe: { top: 60, bottom: 760, left: 8, right: 8 }, gap: 99 }).gap === 16);
}
// 11. 三视口常用值：宽度 640 / 安全底边内 / 居中
{
  for (const [w, h, safeB] of [[1280, 800, 660], [1440, 900, 760], [1920, 1080, 940]]) {
    const node = { left: w / 2 - 80, top: 200, right: w / 2 + 80, bottom: 380 };
    const o = layout({ stage: { width: w, height: h }, safe: { top: 62, bottom: safeB, left: 76, right: 8 }, node });
    check(w + '×' + h + '：正下方、居中、底边在安全区、按钮区未被占用', o.mode === 'below' && near(o.top - node.bottom, 14) && centerDiff(o, node) <= 2 && o.top + o.maxHeight <= safeB + 0.01 && o.left >= 76 && o.left + o.width <= w - 8, o);
  }
}
// 12. 拖动期间 noShift：仍在节点正下方居中，但不主动平移视口、不做越界修正
{
  const node = { left: 1260, top: 620, right: 1420, bottom: 800 };
  const o = L.layoutPanelBelow({ stage: { width: 1440, height: 900 }, node, safe: { top: 62, bottom: 760, left: 76, right: 8 }, naturalWidth: 640, gap: 14, noShift: true });
  check('拖动 noShift：不产生视口平移', o.shiftX === 0 && o.shiftY === 0, o);
  check('拖动 noShift：仍在节点正下方居中且宽度 640', near(o.left + o.width / 2, (node.left + node.right) / 2) && near(o.top - node.bottom, 14) && o.width === 640, o);
}
// 13. 碰撞检测（纯几何）：与邻近交互区域矩形相交即命中，边界不误报
{
  const panel = { left: 100, top: 100, right: 740, bottom: 440 };
  const targets = [
    { id: 'a', kind: 'script', label: '节点 脚本（继续编辑）', rect: { left: 40, top: 120, right: 160, bottom: 160 }, controls: ['继续编辑'] },
    { id: 'b', kind: 'image', label: '节点 结果', rect: { left: 760, top: 110, right: 940, bottom: 340 } },
    { id: 'c', kind: 'video', label: '节点 结果下缘', rect: { left: 700, top: 438, right: 900, bottom: 600 }, controls: ['播放'] },
  ];
  const hit = A.collisionsFromTargets(panel, targets);
  check('碰撞：覆盖上游「继续编辑」与下缘播放都命中', hit.length === 2 && hit[0].id === 'a' && hit[1].id === 'c', hit.map((x) => x.id));
  check('碰撞：面板右侧之外的节点不误报', !hit.some((x) => x.id === 'b'), hit.map((x) => x.id));
  check('碰撞：零面积面板不产生碰撞', A.collisionsFromTargets({ left: 0, top: 0, right: 0, bottom: 0 }, targets).length === 0);
  check('碰撞：描述输出包含目标与控件数', A.describeCollisions(hit).includes('节点 脚本（继续编辑）') && A.describeCollisions(hit).includes('播放'), A.describeCollisions(hit));
}
// 14. 新生成结果自动放置：面板足迹按当前缩放换算世界坐标，优先保持右侧结果列
{
  const node = { x: 470, y: 0, w: 240, h: 240 };
  const k = 0.68;
  const right = R.panelFootprintRightWorld({ node, view: { k }, panelWidthPx: 640, gapPx: 20 });
  const center = node.x + node.w / 2;
  check('排布：结果列右边界 = 节点中心 + (640/2 + 间距)/缩放', near(right, center + (320 + 20) / k), { right, center });
  check('排布：结果列在节点右侧并与展开面板保持安全间距', right > node.x + node.w && near((right - center) * k - 320, 20), right);
  const right100 = R.panelFootprintRightWorld({ node, view: { k: 1 }, panelWidthPx: 640, gapPx: 20 });
  check('排布：100% 缩放与 68% 缩放按世界坐标正确换算', near(right100, center + 340) && right > right100, { right, right100 });
  const small = R.panelFootprintRightWorld({ node, view: { k }, panelWidthPx: 420, gapPx: 20 });
  check('排布：窄舞台面板收窄后结果列同步收窄安全间距', near(small, center + (210 + 20) / k), small);
  const reserve = R.reserveBottomBelowPanel({ node, view: { k, x: 0, y: 0 }, safeBottomPx: 900, panelHeightPx: 400, gapPx: 14, marginPx: 20 });
  check('预留区：世界坐标底边随缩放换算且大于节点底边', reserve > node.y + 24 + node.h && near(reserve, node.y + 24 + node.h + (14 + 400 + 20) / k), reserve);
}
console.log('\n[PASS] 浮动编辑器固定下方定位：' + passed + ' 条通过' + (fails.length ? '，' + fails.length + ' 条失败' : ''));
if (fails.length) { console.log(fails.join('\n')); process.exit(1); }
