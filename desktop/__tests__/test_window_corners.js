// Windows 窗口圆角形状：纯函数单测（no Electron）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { roundedWindowRects, applyWindowShape, shouldRoundCorners, WINDOW_CORNER_RADIUS } = require('../window-corners');

function area(rects) {
  return rects.reduce((sum, r) => sum + r.width * r.height, 0);
}

test('圆角矩形：中间一整块 + 上下收边行，行覆盖不重叠', () => {
  const rects = roundedWindowRects(1000, 700, 10);
  assert.ok(rects.length > 0);
  // 中间大块：整宽整高（高度 > 1 的那一块）
  const middle = rects.find((r) => r.height > 1);
  assert.ok(middle, '缺少中间整块矩形');
  assert.equal(middle.x, 0);
  assert.equal(middle.width, 1000);
  assert.equal(middle.height, 700 - 20);
  // 每一行的 y 都不重复（没有重叠行）
  const ys = rects.map((r) => r.y);
  assert.equal(new Set(ys).size, ys.length);
  // 所有矩形都在窗口内
  for (const r of rects) {
    assert.ok(r.x >= 0 && r.y >= 0 && r.width > 0 && r.height > 0);
    assert.ok(r.x + r.width <= 1000);
    assert.ok(r.y + r.height <= 700);
  }
});

test('圆角矩形：四角被切掉，面积小于整窗', () => {
  const rects = roundedWindowRects(1000, 700, 10);
  const full = 1000 * 700;
  // 四角各切掉约 (1 - π/4) * r² ≈ 21 DIP²
  const expectedCut = 4 * ((1 - Math.PI / 4) * 10 * 10);
  assert.ok(full - area(rects) > expectedCut * 0.5, '切角太小，形状可能还是矩形');
  assert.ok(full - area(rects) < expectedCut * 2, '切角过大，半径可能被放大');
});

test('圆角矩形：上方首行与下方末行比中间窄', () => {
  const rects = roundedWindowRects(800, 600, 10);
  const top = rects.find((r) => r.y === 0);
  const bottom = rects.find((r) => r.y === 599);
  assert.ok(top && bottom);
  assert.ok(top.width < 800);
  assert.equal(top.width, bottom.width);
});

test('圆角矩形：半径超过短边一半时收敛，不退化成空形状', () => {
  const rects = roundedWindowRects(20, 20, 100);
  assert.ok(rects.length > 0);
  assert.ok(area(rects) > 0);
});

test('圆角矩形：尺寸非法返回空数组，半径 0 返回整块矩形', () => {
  assert.deepEqual(roundedWindowRects(0, 700, 10), []);
  assert.deepEqual(roundedWindowRects(1000, -1, 10), []);
  assert.deepEqual(roundedWindowRects(300, 200, 0), [{ x: 0, y: 0, width: 300, height: 200 }]);
});

test('applyWindowShape：最大化 / 全屏恢复整块矩形', () => {
  const calls = [];
  const win = {
    isDestroyed: () => false,
    isMaximized: () => true,
    isFullScreen: () => false,
    getContentSize: () => [1000, 700],
    setShape: (rects) => calls.push(rects),
  };
  assert.equal(applyWindowShape(win, WINDOW_CORNER_RADIUS), true);
  assert.deepEqual(calls[0], []);
  win.isMaximized = () => false;
  assert.equal(applyWindowShape(win, WINDOW_CORNER_RADIUS), true);
  assert.ok(calls[1].length > 0);
  assert.equal(calls[1][0].x >= 0, true);
});

test('applyWindowShape：没有 setShape 的旧 Electron / 已销毁窗口直接跳过', () => {
  assert.equal(applyWindowShape(null, 10), false);
  assert.equal(applyWindowShape({ isDestroyed: () => true }, 10), false);
  assert.equal(applyWindowShape({ isDestroyed: () => false, isMaximized: () => false, isFullScreen: () => false, getContentSize: () => [10, 10] }, 10), false);
});

test('shouldRoundCorners：Win10 build < 22000 启用，Win11 和 darwin 不启用', () => {
  assert.equal(shouldRoundCorners('win32', '10.0.19045'), true);
  assert.equal(shouldRoundCorners('win32', '10.0.22631'), false);
  assert.equal(shouldRoundCorners('darwin', '10.0.19045'), false);
});

test('shouldRoundCorners：畸形 release 不抛异常，返回 false', () => {
  for (const release of [undefined, null, '', '10', '10.0', '10.0.x', '10..19045', {}, 19045]) {
    assert.doesNotThrow(() => shouldRoundCorners('win32', release));
    assert.equal(shouldRoundCorners('win32', release), false);
  }
  assert.equal(shouldRoundCorners('linux', '6.1.0'), false);
});
