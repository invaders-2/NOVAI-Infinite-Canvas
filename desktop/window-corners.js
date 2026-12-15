// Windows 无边框主窗口的圆角形状。
// 背景：Windows 的窗口圆角只画给「带系统边框」的窗口；主窗口是自绘标题栏的无边框窗口
//（Electron 在 Windows 上把 titleBarStyle:'hidden' 直接当成 frame:false），系统不给圆角，四角一直是方的。
// Electron 没有 Windows 圆角开关，只能把窗口裁成圆角矩形（win.setShape）。
// 抽成独立模块：形状计算是纯函数，能在 node 单测里验证；main.js require 它，打包时记得列进 build.files。

// DIP。跟 Windows 11 系统圆角同档（系统 8，这里略大一点更明显）。
const WINDOW_CORNER_RADIUS = 10;

// 圆角矩形拆成一排 1 DIP 高的行：setShape 的 region 没有抗锯齿，行数越多阶梯越细。
// 上下各 radius 行收边，中间一整块。半径超过短边一半时按一半收，避免形状自交。
function roundedWindowRects(width, height, radius) {
  const w = Math.round(Number(width) || 0);
  const h = Math.round(Number(height) || 0);
  if (w <= 0 || h <= 0) return [];
  const r = Math.max(0, Math.min(Math.round(Number(radius) || 0), Math.floor(Math.min(w, h) / 2)));
  if (!r) return [{ x: 0, y: 0, width: w, height: h }];
  const rects = [];
  // 圆方程：行中心到圆心的距离 dy，收入量 r - sqrt(r² - dy²)
  const insetAt = (dy) => Math.round(r - Math.sqrt(Math.max(0, r * r - dy * dy)));
  for (let y = 0; y < r; y += 1) {
    const inset = insetAt(r - y - 0.5);
    if (w - inset * 2 > 0) rects.push({ x: inset, y, width: w - inset * 2, height: 1 });
  }
  if (h - r * 2 > 0) rects.push({ x: 0, y: r, width: w, height: h - r * 2 });
  for (let y = 0; y < r; y += 1) {
    const inset = insetAt(y + 0.5);
    if (w - inset * 2 > 0) rects.push({ x: inset, y: h - r + y, width: w - inset * 2, height: 1 });
  }
  return rects;
}

// 把形状套到窗口上：最大化 / 全屏时恢复整块矩形（否则四角会把屏幕边切掉）。
// 不支持的平台或接口异常一律静默跳过——圆角是装饰，不能影响开窗。
function applyWindowShape(win, radius) {
  if (!win || (typeof win.isDestroyed === "function" && win.isDestroyed())) return false;
  if (typeof win.setShape !== "function") return false;
  try {
    if (win.isMaximized() || win.isFullScreen()) {
      win.setShape([]);
      return true;
    }
    const size = win.getContentSize();
    const width = Array.isArray(size) ? size[0] : size && size.width;
    const height = Array.isArray(size) ? size[1] : size && size.height;
    const rects = roundedWindowRects(width, height, radius);
    win.setShape(rects);
    return true;
  } catch (_) {
    return false;
  }
}

// Win11 的 DWM 自带系统圆角和投影，setShape 反而会把它们换成锯齿直边，还会削掉四角拉伸热区。
// 只在 Win10（build < 22000）启用；release 畸形时返回 false，不抛异常。
function shouldRoundCorners(platform, release) {
  if (platform !== "win32" || typeof release !== "string") return false;
  const parts = release.trim().split(".");
  if (parts.length < 3 || !parts.every((part) => /^\d+$/.test(part))) return false;
  return Number(parts[2]) < 22000;
}

module.exports = { WINDOW_CORNER_RADIUS, roundedWindowRects, applyWindowShape, shouldRoundCorners };
