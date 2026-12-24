#!/usr/bin/env node
/* Shotpad 官方横版组合字标（Shotpad-Horizontal）回归：
 * - 官方原版 viewBox / path / transform 未改（与 Downloads 素材逐字一致）
 * - 客户端品牌位不再用系统字体 <span>Shotpad</span> 拼装
 * - Vue 组件 / canvas-ui React 组件 / splash / static 页面 / 静态图引用一致
 * - desktop/icons 仍是 348fbbd0 的无厚度流光版（本轮不得覆盖）
 * 跑法：node tests/test_shotpad_wordmark.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const OFFICIAL_LOCAL = '/Users/wepingli/Downloads/Shotpad-Codex-v4/02-Logos/Shotpad-Horizontal-White.svg';
const OFFICIAL_REPO = path.join(root, 'static', 'images', 'logo-horizontal.svg');
const official = fs.readFileSync(fs.existsSync(OFFICIAL_LOCAL) ? OFFICIAL_LOCAL : OFFICIAL_REPO, 'utf8').trim();
const officialPath = official.match(/<path\b[^>]*\/>/)[0];
const officialD = officialPath.match(/\bd="([^"]+)"/)[1];

function sha(rel) { return crypto.createHash('sha1').update(fs.readFileSync(path.join(root, rel))).digest('hex'); }

// 1. 官方原件特征
assert.ok(official.includes('viewBox="0 0 1135 200"'));
const vue = read('web/src/components/ShotpadWordmark.vue');
const tsx = read('novai-canvas-ui/src/canvas/canvas-next/ui/ShotpadWordmark.tsx');
for (const [name, src] of [['Vue', vue], ['React', tsx]]) {
    assert.ok(src.includes('viewBox="0 0 1135 200"'), name + ' 字标 viewBox 必须 1135×200');
    assert.ok(src.includes(officialD), name + ' 字标 path 必须与官方原件逐字一致');
    assert.ok(src.includes('transform="translate(-271 -384)"'), name + ' 原版 transform 保留');
    assert.ok(src.includes('fill="currentColor"'), name + ' 用 currentColor 自动适配深浅色');
    assert.ok(/aspect-ratio\s*:\s*1135\s*\/\s*200/.test(src) || /aspectRatio\s*:\s*["']1135\s*\/\s*200["']/.test(src), name + ' 保持 1135/200 比例');
}
assert.strictEqual(read('static/images/logo-horizontal.svg'), official, 'static/images/logo-horizontal.svg 必须是官方 White 原件');

// 1b. 2026-12-24 光学字阶统一：18 / 17 / 24 / 26·20（14 / 18·15 的顶栏、画布列表与 176 的 splash 不动）
const opticalWordmark = [
    ['web/src/shell/Sidebar.vue', '.sidebar-wordmark { display: none; height: 18px; width: auto; flex: none; color: var(--sb-text); }', 'Sidebar 字标 18px'],
    ['static/index.html', '.sidebar-wordmark { display: none; height: 18px; width: auto; flex-shrink: 0; color: var(--text); }', '旧外壳侧栏字标 18px'],
    ['static/css/share.css', '.share-brand-wordmark { display: block; height: 18px; width: auto; flex: none; }', '分享页字标 18px'],
    ['static/account.html', '.brand-wordmark { display: block; height: 18px; width: auto; }', 'account 页字标 18px'],
    ['static/admin.html', '.brand-wordmark { display: block; height: 18px; width: auto; }', 'admin 页字标 18px'],
    ['web/src/shell/settings/AboutPanel.vue', '.about-wordmark { height: 17px; width: auto; color: var(--ink); }', '关于卡片字标 17px'],
    ['static/login.html', '.brand-wordmark { display: block; height: 24px; width: auto; }', '登录页字标 24px'],
    ['static/reset.html', '.brand-wordmark { display: block; height: 24px; width: auto; }', '重置页字标 24px'],
    ['web/src/shell/CloudLoginGate.vue', '.clg-mark.lg .clg-mark-motion { width: 56px; height: 56px; }', '登录门禁主视图动态 V6 Logo 56px'],
    ['web/src/shell/CloudLoginGate.vue', '.clg-mark.sm .clg-mark-motion { width: 44px; height: 44px; }', '登录门禁次视图动态 V6 Logo 44px'],
];
for (const [file, needle, label] of opticalWordmark) {
    assert.ok(read(file).includes(needle), label);
}
assert.ok(read('desktop/splash.html').includes('width: 176px;') && read('desktop/splash.html').includes('max-width: 52vw;'), 'splash .wordmark-svg 仍为 176px / 52vw');

// 2. 各品牌位已改用 ShotpadWordmark，而不是系统字体
const titlebar = read('web/src/shell/Titlebar.vue');
assert.ok(titlebar.includes('<ShotpadWordmark'), 'Titlebar 用 ShotpadWordmark');
assert.ok(!/<span>Shotpad<\/span>/.test(titlebar) && !titlebar.includes('<NvLogo'), 'Titlebar 不再 Logo+系统字体拼装');
assert.ok(titlebar.includes('.tb-brand :deep(.shotpad-wordmark) { height: 14px; width: auto; }'), 'Titlebar 字标高度 14px（约 79px 宽）');
const sidebar = read('web/src/shell/Sidebar.vue');
assert.ok(sidebar.includes('<ShotpadWordmark'), 'Sidebar 展开态用 ShotpadWordmark');
assert.ok(sidebar.includes('sidebar-logo-symbol'), 'Sidebar 折叠态保留 Symbol 独立图形');
assert.ok(!/>Shotpad</.test(sidebar), 'Sidebar 不再用系统字体 Shotpad');
const auth = read('web/src/shell/AuthDialog.vue');
assert.ok(auth.includes('<ShotpadWordmark') && !auth.includes('<span>Shotpad</span>'), 'AuthDialog 换字标');
const clg = read('web/src/shell/CloudLoginGate.vue');
assert.ok(clg.includes('shotpad-canvas-morph-v6.svg'), 'CloudLoginGate 引用官方 V6 动态 Logo');
assert.strictEqual((clg.match(/class="clg-mark-motion"/g) || []).length, 3, 'CloudLoginGate 三个 .clg-mark 使用动态 V6 Logo');
assert.strictEqual((clg.match(/<NvLogo class="clg-mark-static"\s*\/>/g) || []).length, 3, 'CloudLoginGate 三个 .clg-mark 均配静态减弱动效回退');
assert.ok(!clg.includes('<ShotpadWordmark'), 'CloudLoginGate 不再叠加横版字标造成两个 Shotpad');
assert.ok(clg.includes('<h1>欢迎使用 Shotpad！</h1>'), 'CloudLoginGate Step 1 标题为「欢迎使用 Shotpad！」');
assert.ok(clg.includes('<h2>邮箱登录</h2>'), 'CloudLoginGate Step 2 标题为「邮箱登录」');
assert.ok(!clg.includes('<h2>登录 Shotpad</h2>'), 'CloudLoginGate 不再有「登录 Shotpad」重复标题');
assert.ok(auth.includes("login: '登录账号'"), 'AuthDialog 登录标题为「登录账号」');
assert.ok(!auth.includes("login: '登录 Shotpad'"), 'AuthDialog 不再有「登录 Shotpad」重复标题');
const about = read('web/src/shell/settings/AboutPanel.vue');
assert.ok(about.includes('<ShotpadWordmark') && about.includes('#title'), 'AboutPanel 通过 title slot 显示官方字标');
assert.ok(read('web/src/shell/settings/SetCard.vue').includes('<slot name="title">'), 'SetCard 支持 title slot');

// 3. splash 内联官方 Horizontal（不用系统字体 .wordmark）
const splash = read('desktop/splash.html');
assert.ok(splash.includes('viewBox="0 0 1135 200"') && splash.includes(officialD), 'splash 内联官方横版 SVG path');
assert.ok(!/<div class="wordmark">Shotpad<\/div>/.test(splash) && !/class="logo"/.test(splash), 'splash 删掉图形+系统字体 wordmark');
assert.ok(splash.includes('currentColor') && splash.includes('var(--bg)'), 'splash 随深浅色主题');

// 4. static 页
for (const f of ['login.html', 'reset.html', 'account.html', 'admin.html']) {
    const src = read('static/' + f);
    assert.ok(src.includes('logo-horizontal.svg') && src.includes('class="brand-wordmark"'), f + ' 用官方横版组合字标');
    assert.ok(!/<span class="brand-name">Shotpad<\/span>/.test(src) && !/<b>Shotpad<\/b>/.test(src), f + ' 不再系统字体拼装');
    assert.ok(src.includes('filter: invert(1)'), f + ' 浅色用 invert(1)');
}
const share = read('static/share.html');
assert.ok(share.includes('share-brand-wordmark') && share.includes('logo-horizontal.svg'), 'share.html 用官方横版字标');
assert.ok(!share.includes('share-brand-mark') && !share.includes('share-brand-name">Shotpad'), 'share.html 去掉标记字母/N 和系统字体');
const index = read('static/index.html');
assert.ok(index.includes('titlebar-wordmark') && index.includes('sidebar-wordmark'), 'index 顶栏与侧栏用官方字标');
assert.ok(/\.titlebar-logo \.titlebar-wordmark\s*\{\s*height:\s*14px;/.test(index), 'index 顶栏字标高度 14px');
const listCss = read('novai-canvas-ui/src/canvas/canvas-next/ui/list.css');
assert.ok(listCss.includes('.cn-root .lp2-brand .lp2-wordmark{height:18px;width:auto;flex:none;color:var(--fg);}'), '画布列表字标默认 18px');
assert.ok(listCss.includes('.cn-root .lp2-wordmark{height:15px;}'), '画布列表窄屏字标 15px');
assert.ok(index.includes(officialD), 'index 内联官方原版 path');
assert.ok(!/<span>Shotpad<\/span>/.test(index) && !/<span class="logo-text-label">Shotpad<\/span>/.test(index), 'index 无系统字体字标残留');

// 5. canvas-ui 顶栏 / 列表品牌
const entry = read('novai-canvas-ui/src/canvas/canvas-next/entry.tsx');
assert.ok(entry.includes('<ShotpadWordmark') && !entry.includes('<b>Shotpad</b>'), 'canvas-ui 列表页用横版字标');
const chrome = read('novai-canvas-ui/src/canvas/canvas-next/ui/Chrome.tsx');
const logoImg = '<img className="brand-logo" src="/static/images/logo.svg" alt="" draggable={false} />';
assert.ok(chrome.includes('{ctl.host.backToList'), 'Chrome #tl Logo 有 backToList 条件分支');
assert.ok(chrome.includes('<button type="button" className="logo ib tipB" data-tip="返回画布列表" aria-label="返回画布列表" onClick={() => ctl.host.backToList!()}>' + logoImg + '</button>'), 'Chrome #tl Logo 在 ctl.host.backToList 存在时是可点击按钮 + 返回画布列表提示');
assert.ok(chrome.includes(': <span className="logo">' + logoImg + '</span>}'), 'Chrome #tl Logo 无 backToList 时退回静态 span（纯图形，不放 Shotpad 字）');
assert.ok(chrome.includes('{ctl.host.backToList ? <button className="mi" onClick={() => { close(); ctl.host.backToList!(); }}>'), '下拉菜单里的返回画布列表保留');
assert.ok(chrome.includes('<span className="ic"><Logo /></span><span>Shotpad 助手<span className="d">右侧面板，可直接改画布</span></span>'), 'connectAgentPop 恢复 Logo + Shotpad 助手 原样');
assert.ok(!chrome.includes('tb-wordmark') && !chrome.includes('mi-wordmark'), 'Chrome 不含 tb-wordmark / mi-wordmark');
assert.ok(!chrome.includes('ShotpadWordmark'), 'Chrome 不再引用 ShotpadWordmark');
const canvasCss = read('novai-canvas-ui/src/canvas/canvas-next/ui/canvas-next.css');
assert.ok(canvasCss.includes('.cn-root #tl .logo{width:28px;height:28px;border-radius:8px;display:grid;place-items:center;flex:none;padding:0;border:0;background:none}'), '#tl .logo 28×28 同尺寸 / 无默认边框背景');
assert.ok(canvasCss.includes('.cn-root #tl button.logo:hover{background:var(--hover)}'), '#tl Logo 按钮悬停显示 var(--hover) 软底');
assert.ok(!canvasCss.includes('tb-wordmark'), 'canvas-next.css 删掉 tb-wordmark');
const focusCss = read('novai-canvas-ui/src/canvas/canvas-next/ui/focus-ring.css');
assert.ok(focusCss.includes('.cn-root #tl .logo img.brand-logo { display: block; width: 20px; height: 20px; object-fit: contain; border-radius: 6px; }'), 'focus-ring.css 恢复 20×20 图形 Logo');
assert.ok(focusCss.includes('.cn-root[data-theme="dark"] #tl .logo img.brand-logo { filter: invert(1); }'), '深色主题 invert(1) 恢复');
assert.ok(focusCss.includes(':root:not([data-input="pointer"]) .cn-root :is(button, a, summary, [role="button"]):focus-visible'), '键盘焦点仍用全局 focus-visible 描边');
assert.ok(!focusCss.includes('tb-wordmark'), 'focus-ring.css 删掉 tb-wordmark');

// 6. desktop/icons 仍是 348fbbd0 的版本（禁止覆盖）
assert.strictEqual(sha('desktop/icons/icon.png'), '849ce7a2050ac8ab9d93257c2f29f80a88c56d16', 'desktop/icons/icon.png 未改');
assert.strictEqual(sha('desktop/icons/icon.icns'), 'bf858920d94c6b256fc4aea8bf75c3c7ccac9cd3', 'desktop/icons/icon.icns 未改');
assert.strictEqual(sha('desktop/icons/icon.ico'), '061f3d57444d06295a14260d0743d8c44904ebbe', 'desktop/icons/icon.ico 未改');

console.log('[PASS] Shotpad 官方横版组合字标：viewBox 1135×200 / 原版 path / currentColor / 各处无系统字体拼装 / desktop/icons 未动 全部通过');
