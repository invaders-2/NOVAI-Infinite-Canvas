#!/usr/bin/env node
'use strict';
/**
 * 三个编辑器弹窗的窗口 chrome 安全区回归（无损改图 / 调色 / 拆分图层·编辑）：
 *   · .ie-scrim 顶部按 --cn-chrome-top 让位（mac 红绿灯 12 + 画布顶栏 40 + 8 缝 = 60）
 *   · 三个对话框共用一档 1280×800 上限，不再 100vw / 100vh 贴边铺满；refine 不再整屏
 *   · 1680×963 的 mac 窗口：dialog top 落在红绿灯（20,20 → bottom 32）和顶栏（bottom 52）下面，不重叠
 * 只读源码 / 构建产物，不需要跑浏览器。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const ui = 'novai-canvas-ui/src/canvas/canvas-next/ui';
const css = read(ui + '/editors/editors.css');
const cnCss = read(ui + '/canvas-next.css');
const built = read('static/novai-canvas/canvas.css');
const se = read(ui + '/editors/SplitEditor.tsx');
const bridge = read('web/src/lib/bridge.js');
const mainJs = read('desktop/main.js');

/* ---------- 安全区数值的出处：bridge.js 的 mac chrome insets + main.js 的红绿灯位置 ---------- */
const macInset = bridge.match(/if \(state\.desktop === 'mac'\) return \{ left: (\d+), right: (\d+), top: (\d+) \};/);
assert(macInset, 'bridge.js 里有 mac 画布 chrome 安全区');
const MAC_LEFT = Number(macInset[1]); const MAC_TOP = Number(macInset[3]);
assert.strictEqual(MAC_LEFT, 84, 'mac 画布左侧让出 84 给红绿灯');
assert.strictEqual(MAC_TOP, 12, 'mac 画布 chrome top 12 是对话框顶部 padding 的基数');
assert(/if \(state\.desktop === 'windows'\) return \{ left: 0, right: 112, top: 16 \};/.test(bridge), 'Windows 的 chrome 安全区是 right 112 / top 16');
assert(/chrome\.trafficLightPosition = \{ x: 20, y: 20 \}/.test(mainJs), 'mac 红绿灯位置 x20 y20（按钮 12 高）');
const TB_LIGHT_BOTTOM = 20 + 12;
const TOPBAR_BOTTOM = MAC_TOP + 40; // #tl / #tr 的 top + 40 高

/* ---------- scrim 顶部让位公式 ---------- */
const scrim = (css.match(/\.cn-root \.ie-scrim\{[^}]*\}/) || [''])[0];
assert(scrim, 'editors.css 有共用 .ie-scrim');
const pad = scrim.match(/padding:calc\(var\(--cn-chrome-top,16px\) \+ (\d+)px \+ env\(safe-area-inset-top,0px\)\) (\d+)px calc\((\d+)px \+ env\(safe-area-inset-bottom,0px\)\)/);
assert(pad, 'scrim 顶部跟着 --cn-chrome-top 让位（并带 safe-area-inset-top）');
const GAP_BELOW_CHROME = Number(pad[1]); const PAD_X = Number(pad[2]); const PAD_BOTTOM = Number(pad[3]);
assert.strictEqual(GAP_BELOW_CHROME, 48, '48 = 40 顶栏高 + 8 缝（不只要躲红绿灯，顶栏那排也别压）');

/* ---------- 四个对话框同一档上限（共用一条规则，含剪辑时间线） ---------- */
const sizeRule = css.match(/\.cn-root \.ie-dialog\.le,\n\.cn-root \.ie-dialog\.ca,\n\.cn-root \.ie-dialog\.split,\n\.cn-root \.ie-dialog\.tl\{width:min\((\d+)px,100%\);height:min\((\d+)px,100%\);\}/);
assert(sizeRule, 'le / ca / split / tl 四条选择器共用同一档限宽限高');
const MAX_W = Number(sizeRule[1]); const MAX_H = Number(sizeRule[2]);
assert.deepStrictEqual([MAX_W, MAX_H], [1280, 800], '对话框上限 1280×800（原先是 100vw-32 × 100vh-32 铺满）');
assert(!css.includes('100vw - 32px') && !css.includes('100vh - 32px'), '旧的 100vw / 100vh 铺满尺寸已删');
assert(!/\.ie-dialog\.split\.full\b/.test(css) && !/\.ie-scrim\.full\b/.test(css) && !/\.ie-load\.full\b/.test(css), 'refine 不再整屏：旧 .full 覆盖样式已删');
assert(!se.includes('" full"'), 'SplitEditor 渲染不再追加 full 整屏类');
assert(se.includes('className="ie-scrim" data-split-editor="1"') && se.includes('className="ie-dialog split" role="dialog"'), '拆分与 refine 共用同一套限宽限高外壳');
assert(built.includes('.cn-root .ie-dialog.le,.cn-root .ie-dialog.ca,.cn-root .ie-dialog.split,.cn-root .ie-dialog.tl{width:min(1280px,100%);height:min(800px,100%)}'), '构建产物 CSS 带新尺寸（含时间线弹窗）');
assert(built.includes('padding:calc(var(--cn-chrome-top,16px) + 48px + env(safe-area-inset-top,0px)) 32px'), '构建产物 CSS 带顶部让位 padding');
assert(!built.includes('.ie-dialog.split.full'), '构建产物 CSS 不再有 refine 整屏');

/* ---------- 剪辑时间线弹窗：同一套壳、层级仍在 #pop / 重拍弹窗之下 ---------- */
const tleSrc = read(ui + '/TimelineEditor.tsx');
assert(tleSrc.includes('className="ie-scrim tle-scrim"') && tleSrc.includes('className="ie-dialog tl"'), '时间线复用 ie-scrim + ie-dialog.tl 壳');
assert(tleSrc.includes('aria-modal="true"') && tleSrc.includes('aria-label="剪辑时间线"'), '时间线弹窗是带 aria 的模态框');
assert(tleSrc.includes('data-tl="fullmode" data-tip="关闭（Esc）"'), '弹窗顶栏最左是关闭按钮（data-tl=fullmode，title 关闭（Esc））');
assert(tleSrc.includes('剪辑时间线</span>'), '弹窗顶栏有「剪辑时间线」标题');
assert(tleSrc.includes('正在弹窗中剪辑'), '节点占位文案改为「正在弹窗中剪辑」');
assert(!/\btle-full\b/.test(tleSrc), '旧的 .tle-full 全屏类不再被引用（占位 .tle-fullph 保留）');
assert(!/\.tle-full(?![\w-])/.test(cnCss) && !/\.tle-full(?![\w-])/.test(built), '旧的 .tle-full 全屏样式已删（源码 + 构建产物；.tle-fullph 占位保留）');
const zScrim = Number((cnCss.match(/\.cn-root \.ie-scrim\.tle-scrim\{z-index:(\d+)\}/) || [])[1]);
const zPop = Number((cnCss.match(/\.cn-root #pop,.*?\{position:fixed;z-index:(\d+)/) || [])[1]);
const zModal = Number((cnCss.match(/\.cn-root \.modal-bg\{position:fixed;inset:0;z-index:(\d+)/) || [])[1]);
assert.strictEqual(zScrim, 50, 'tle-scrim z-index = 50（与旧全屏同层）');
assert(zScrim < zPop && zPop < zModal, 'tle-scrim 低于 #pop 和重拍弹窗（modal-bg）');
assert(cnCss.includes('.cn-root .ie-dialog.tl .tle-lanes{max-height:42cqh;overflow-y:auto;min-height:0}'), '轨道区 max-height 用 42cqh（容器高度）');
assert(cnCss.includes('.cn-root .ie-dialog.tl .tle-mon{min-height:clamp(110px,26cqh,240px)}'), '弹窗预览最小高改成响应式 clamp(110px,26cqh,240px)，不再写死 240px');
assert(cnCss.includes('.cn-root .ie-dialog.tl .tle-main,\n.cn-root .ie-dialog.tl .tle-stage{min-height:0;overflow:hidden}'), 'main / stage min-height:0 + overflow:hidden，防止小窗撑破重叠');
assert(tleSrc.includes('import { closePop, modalOpen, openModal, openPop, popOpen } from "./overlay";'), 'TimelineEditor 从 overlay 引入 modalOpen');
assert(tleSrc.includes('if (modalOpen() || tg?.closest?.("#modal, .modal-bg")) return;'), 'onWinKey：系统 modal 开着时（含 focus 在 modal 内）先让路，不抢 Esc / 空格 / Delete');
assert(tleSrc.includes('|| modalOpen();'), 'onWinDown 把 modalOpen() 也计入 menuWasOpen，点 modal 外部不连带关时间线');
assert(cnCss.includes('.cn-root .tle{container-type:size;'), '.tle 自带 container-type:size，42cqh 按它算');

/* ---------- 1680×963：算出来弹窗落在红绿灯 & 顶栏下面 ---------- */
function layout(viewport, top) {
  const padTop = top + GAP_BELOW_CHROME;
  const cw = viewport.w - PAD_X * 2; const ch = viewport.h - padTop - PAD_BOTTOM;
  const w = Math.min(MAX_W, cw); const h = Math.min(MAX_H, ch);
  return { x: PAD_X + (cw - w) / 2, y: padTop + (ch - h) / 2, w, h };
}
const mac = layout({ w: 1680, h: 963 }, MAC_TOP);
assert.strictEqual(mac.w, 1280); assert.strictEqual(mac.h, 800);
assert(mac.y > TB_LIGHT_BOTTOM, '1680×963 mac 窗口：dialog 顶边在红绿灯下（' + mac.y + ' > ' + TB_LIGHT_BOTTOM + '）');
assert(mac.y >= TOPBAR_BOTTOM + 8, 'dialog 顶边离画布顶栏至少 8px（' + mac.y + ' >= ' + (TOPBAR_BOTTOM + 8) + '）');
assert(mac.x > 84 + 40, 'dialog 左边也不压红绿灯 / 左侧工具条（' + mac.x + '）');
const browser = layout({ w: 1680, h: 963 }, 16); // 没收到外壳消息时的默认 --cn-chrome-top=16
assert(browser.y > TB_LIGHT_BOTTOM && browser.y >= TOPBAR_BOTTOM + 8, '默认 chrome top 16 时也让开红绿灯与顶栏');
const small = layout({ w: 900, h: 600 }, 16); // 窗口最小尺寸：对话框缩到可用区，仍不压顶部 chrome
assert(small.w <= 900 - PAD_X * 2 && small.h <= 600 - 64 - PAD_BOTTOM, '小窗口里按可用区收缩（不溢出）');
assert(small.y >= TOPBAR_BOTTOM + 8, '小窗口也让开顶栏');
const oldTop = 16; // 改动前：scrim padding 16、dialog 100vh-32 → 贴到窗口顶
assert(oldTop < TB_LIGHT_BOTTOM, '对照：改动前 dialog top=16 会压在红绿灯上');

/* ---------- Windows 1080p @150% → 1280×720，@125% → 1536×864 ---------- */
const win150 = layout({ w: 1280, h: 720 }, 16);
assert.deepStrictEqual(win150, { x: 32, y: 64, w: 1216, h: 628 }, '1280×720（150%）：dialog 32,64 1216×628 不贴顶不出界');
assert(win150.y >= 16 + 40 + 8, '1280×720：dialog 顶边在 Windows 画布顶栏 + 8px 缝之下（64 ≥ 64）');
assert(win150.y + win150.h === 720 - 28, '1280×720：底边保留 28px 安全留白');
const win125 = layout({ w: 1536, h: 864 }, 16);
assert.deepStrictEqual(win125, { x: 128, y: 64, w: 1280, h: 772 }, '1536×864（125%）：dialog 128,64 1280×772 走 1280×800 上限');
assert(win125.y >= 16 + 40 + 8, '1536×864：dialog 顶边仍在 Windows 画布顶栏下方（64）');
assert(win125.x >= 32 && win125.y + win125.h <= 864 - 28, '1536×864：左右 128 / 底 28 留白，不裁切');

console.log('[PASS] 编辑器弹窗缩小 + 避开红绿灯：共用 1280×800 上限，顶部按 --cn-chrome-top 让位，refine 不再整屏，1680×963 实测几何不重叠；Windows 1280×720 / 1536×864 也全部通过');