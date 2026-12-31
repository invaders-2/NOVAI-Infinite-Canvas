#!/usr/bin/env node
'use strict';
/**
 * 节点工具栏（选中节点上方的 #ntb）Floating Dock + 磨砂玻璃 V2：玻璃胶囊（默认 / 深色 #111 74% + 6% 白雾，
 * 深色再加深成 #1c1c1e 80% + 4% 白雾；浅色主题 96% 白实底 + 深色图标）+ blur(44px) saturate(190%) + 圆角 14 + padding 7 + gap 4 + 高 50；
 * 固定按钮，名称在独立胶囊中显示。
 * 五处工具栏（#ntb / #multibar / 分组 GroupTools / 堆叠 stack-tools / 空图片节点的单按钮条）共用 float-menu.css 这一层。
 * 只读源码 / 构建产物断言，不需要跑浏览器。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { checkStaticCacheVersions } = require('./static-cache-version');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

/** 去掉空白再比对：源码写得松、构建产物被压过，数值本身不变 */
const flat = (s) => s.replace(/\s+/g, '');
/** 玻璃 V2：一层白雾 linear-gradient 叠在 color-mix 底色之上（构建产物会把 rgba(255,255,255,.06) 压成 #ffffff0f） */
const GLASS_LIGHT = /background:\s*linear-gradient\((?:rgba\(255,\s*255,\s*255,\s*\.06\)|#ffffff0f)\s*,\s*(?:rgba\(255,\s*255,\s*255,\s*\.06\)|#ffffff0f)\),\s*color-mix\(in srgb,\s*(?:#111|rgb\(\s*17,\s*17,\s*17\))\s*74%,\s*transparent\)/;
const GLASS_DARK = /background:\s*linear-gradient\((?:rgba\(255,\s*255,\s*255,\s*\.04\)|#ffffff0a)\s*,\s*(?:rgba\(255,\s*255,\s*255,\s*\.04\)|#ffffff0a)\),\s*color-mix\(in srgb,\s*#1c1c1e\s*80%,\s*transparent\)/;

/** 取一个选择器的规则体：源码写成「sel {」、压缩产物写成「sel{」，两种都试 */
function ruleOf(sel, src) {
    for (const head of [sel + '{', sel + ' {', sel + '\n{']) {
        const start = src.indexOf(head);
        if (start < 0) continue;
        const end = src.indexOf('}', start);
        // 规则里的注释（解释为什么这么写）不参与数值断言：先剥掉，免得注释里的「1px」被当成描边
        return end < 0 ? '' : src.slice(start, end + 1).replace(/\/\*[\s\S]*?\*\//g, '');
    }
    return '';
}

const ui = 'novai-canvas-ui/src/canvas/canvas-next/ui/';
const fmCss = read(ui + 'float-menu.css');
const css = read(ui + 'canvas-next.css');
const fmJs = read(ui + 'FloatMenu.tsx');
const tooltip = read(ui + 'CanvasTooltip.tsx');
function glassRules(src, theme = '') {
    return ruleOf('.cn-root' + theme + ' :is(.cn-fm,.cn-fm-tip)', src.replace(/, \.cn-fm-tip/g, ',.cn-fm-tip'));
}
const genPanel = read(ui + 'GenPanel.tsx');
const chrome = read(ui + 'Chrome.tsx');
const legacy = read(ui + 'LegacyNodes.tsx');
const stack = read(ui + 'StackNode.tsx');

/* ---------- 1. dock 容器（float-menu.css 是唯一皮肤来源） ---------- */
const dock = ruleOf('.cn-root .cn-fm', fmCss) + glassRules(fmCss);
assert(dock, 'float-menu.css 有 .cn-fm 规则');
const dockBody = flat(dock);
assert(dockBody.includes('gap:4px'), '.cn-fm gap 4');
assert(dockBody.includes('padding:7px'), '.cn-fm padding 7');
assert(dockBody.includes('height:50px'), '.cn-fm 高 50');
assert(dockBody.includes('border-radius:14px'), '.cn-fm 圆角 14');
assert(dockBody.includes('width:min-content'), '.cn-fm 宽 min-content');
assert(dockBody.includes('border:0'), '.cn-fm 不画边框');
assert(dockBody.includes(flat('--fm-bg: color-mix(in srgb, rgb(17, 17, 17) 74%, transparent)')) && dockBody.includes(flat('--fm-fog: rgba(255, 255, 255, .06)')), '.cn-fm 默认皮肤：6% 白雾 + color-mix(#111 74%)（写成变量）');
assert(dockBody.includes('background:linear-gradient(var(--fm-fog),var(--fm-fog)),var(--fm-bg)'), '.cn-fm 底色 / 雾面都读变量，两套主题在一处切换');
assert(!/color-mix\(in srgb,\s*(#111|rgb\(17,\s*17,\s*17\))\s*78%/.test(dock), '.cn-fm 不再用旧的 78% 底色');
assert((dock.match(/backdrop-filter:\s*blur\(44px\) saturate\(190%\)/g) || []).length === 2, '.cn-fm 带 -webkit-backdrop-filter 与标准 backdrop-filter blur(44px) saturate(190%)');
assert(dockBody.includes(flat('--fm-shadow: 0 24px 64px rgba(0, 0, 0, .16), 0 8px 20px rgba(0, 0, 0, .10)')) && dockBody.includes('box-shadow:var(--fm-shadow)'), '.cn-fm 沿用两层柔和投影（变量化）');
assert(!dockBody.includes('1px'), '.cn-fm 不写 1px 描边 / 高光');

const dockDark = ruleOf('.cn-root[data-theme="dark"] .cn-fm', fmCss);
assert(dockDark, '暗色有 .cn-fm 覆盖');
assert(GLASS_DARK.test(glassRules(fmCss, '[data-theme="dark"]')), '暗色 dock 玻璃 V2：4% 白雾渐变 + color-mix(#1c1c1e 80%)（纯黑底上 74% 会糊）');
assert(flat(dockDark).includes('024px64pxrgba(0,0,0,.32)') && flat(dockDark).includes('08px20pxrgba(0,0,0,.18)'), '暗色投影加重到 .32 / .18');

const dockLight = ruleOf('.cn-root[data-theme="light"] .cn-fm', fmCss);
assert(dockLight, '浅色有 .cn-fm 覆盖');
const dockLightBody = flat(dockLight + glassRules(fmCss, '[data-theme="light"]'));
assert(dockLightBody.includes('--fm-bg:rgba(255,255,255,.96)'), '浅色 dock 是 96% 白实底（小工具条盖在图片上，不靠 blur 也要读得清）');
assert(dockLightBody.includes('--fm-fg:rgba(0,0,0,.62)') && dockLightBody.includes('--fm-fg-hi:var(--fg)'), '浅色图标 rgba(0,0,0,.62)、hover / 展开用 var(--fg)');
assert(dockLightBody.includes('--fm-hl:rgba(0,0,0,.06)') && dockLightBody.includes('--fm-primary:rgba(0,0,0,.08)') && dockLightBody.includes('--fm-dim:rgba(0,0,0,.5)'), '浅色滑块 / 主操作底 / 计数文字都换成深色系');
assert(dockLightBody.includes('--fm-shadow:024px64pxrgba(0,0,0,.14),08px20pxrgba(0,0,0,.10)'), '浅色投影收浅一档');
assert(!flat(dockLight).includes('border'), '浅色覆盖不加边框 / 发丝线');

/* ---------- 2. 固定按钮与独立提示 ---------- */
const btnBody = flat(ruleOf('.cn-root .cn-fm-btn', fmCss));
assert(btnBody.includes('width:38px') && btnBody.includes('height:36px'), '固定按钮尺寸');
assert(btnBody.includes('padding:0') && btnBody.includes('border:0'), '按钮无额外内距和描边');
assert(!fmCss.includes('.is-open') && !fmCss.includes('cn-fm-label'), '悬停和聚焦不再撑开工具栏');
assert(fmCss.includes(':is(:hover,:focus-visible):enabled') && fmCss.includes('background: var(--fm-hl)'), '指针与键盘用原位高亮');
assert(flat(ruleOf('.cn-root .cn-fm .cn-fm-btn svg.i', fmCss)).includes('width:16px'), '图标 16px');
assert(fmCss.includes('scale: .88') && fmCss.includes('data-fm-danger'), '按压反馈及危险操作提示');
assert(glassRules(fmCss).includes('background: linear-gradient') && css.includes('.cn-fm-tip[data-stack]'), '提示复用工具栏和堆叠的底色');
assert(flat(ruleOf('.cn-root .cn-fm-tip::after', fmCss)).includes('background:inherit'), '尖角沿用胶囊底色');
const tip = flat(ruleOf('.cn-root .cn-fm-tip', fmCss));
assert(tip.includes('pointer-events:none') && tip.includes('border-radius:15px'), '胶囊不拦截点击');
assert(glassRules(fmCss).includes('backdrop-filter: blur(44px)') && tip.includes('drop-shadow('), '磨砂与轮廓投影');
assert(fmCss.includes('[data-side="bottom"]::after') && fmCss.includes('--arrow-x'), '尖角支持翻转与偏移');
assert(!css.includes('content:attr(data-tip)') && tooltip.includes('el.title = ""'), '避免重复的浏览器和伪元素提示');

/* ---------- 5. 数量 / 生成中文字 / 小标 ---------- */
const count = flat(ruleOf('.cn-root .cn-fm-count', fmCss));
assert(count.includes('color:var(--fm-dim)') && count.includes('font-size:13px'), '多选计数读 --fm-dim（默认 rgba(255,255,255,.62)）/ 13px');
const est = flat(ruleOf('.cn-root .cn-fm .est', fmCss));
assert(est.includes('color:var(--fm-dim)') && est.includes('font-size:12px'), '生成中文字读 --fm-dim（默认 rgba(255,255,255,.62)）/ 12px');
assert(flat(ruleOf('.cn-root .cn-fm .bgdot', fmCss)).includes('width:10px') && flat(ruleOf('.cn-root .cn-fm .bgdot', fmCss)).includes('height:10px') && flat(ruleOf('.cn-root .cn-fm .bgdot', fmCss)).includes('border-radius:50%'), 'bgdot 10×10 圆');
const tagmini = flat(ruleOf('.cn-root .cn-fm .tagmini', fmCss));
assert(tagmini.includes('position:absolute') && tagmini.includes('right:3px') && tagmini.includes('bottom:3px') && tagmini.includes('width:7px'), 'tagmini 绝对定位到右下角 7×7');

/* ---------- 6. 定位微调 + 移动端 + 降低动态 ---------- */
assert(flat(ruleOf('.cn-root .cn-fm-anchored', fmCss)).includes('top:-58px'), '.cn-fm-anchored top -58（50 高 dock + 8 间距）');
const mobile = fmCss.slice(fmCss.indexOf('@media (max-width: 760px)'), fmCss.indexOf('@media (prefers-reduced-motion'));
assert(mobile, '有 ≤760px 媒体查询');
assert(flat(mobile).includes('padding:6px') && flat(mobile).includes('border-radius:13px'), '移动端容器 padding 6 / 圆角 13');
assert(flat(mobile).includes('.cn-root.cn-fm-btn{width:32px;height:32px'), '窄屏按钮 32×32');
assert(fmCss.includes('@media (prefers-reduced-motion: reduce)') && fmCss.includes('transition: none;'), '减少动态时不做过渡');
assert(!fmCss.includes('#ntb.cn-fm'), 'float-menu.css 不再有 #ntb.cn-fm 的重复覆盖');
assert(fmCss.includes('backdrop-filter: blur(44px) saturate(190%)') && fmCss.includes('-webkit-backdrop-filter: blur(44px) saturate(190%)'), 'float-menu.css 含完整玻璃配方（标准 + -webkit-）');
assert(fmCss.includes('--fm-bg: color-mix(in srgb, rgb(17, 17, 17) 74%, transparent)') && fmCss.includes('--fm-fog: rgba(255, 255, 255, .06)') && fmCss.includes('background: linear-gradient(rgba(255, 255, 255, .04), rgba(255, 255, 255, .04)), color-mix(in srgb, #1c1c1e 80%, transparent)'), 'float-menu.css 默认（= 原浅色玻璃）/ 深色两套玻璃 V2 都在');

/* ---------- 7. canvas-next.css：旧 #ntb 玻璃规则已清 ---------- */
const ntb = ruleOf('.cn-root #ntb', css);
assert(ntb, 'canvas-next.css 仍有 #ntb 规则');
const ntbBody = flat(ntb);
assert(ntbBody.includes('z-index:25'), '#ntb 层级不变（25）');
assert(!ntbBody.includes('background') && !ntbBody.includes('backdrop-filter') && !ntbBody.includes('border-radius') && !ntbBody.includes('box-shadow'), '#ntb 不再自带底色 / 模糊 / 圆角 / 投影（交给 .cn-fm）');
assert(!ruleOf('.cn-root[data-theme="dark"] #ntb', css), '文件末尾的暗色 #ntb 玻璃底覆盖已删除');
assert(!css.includes('.cn-root #ntb .lab{'), '旧的 .lab 标签规则已删');
const vsep = flat(ruleOf('.cn-root #ntb .vsep', css));
assert(vsep.includes('width:6px') && !vsep.includes('background:var(--line)'), '#ntb 里 .vsep 改成 6px 空白间隔（不画发丝线）');

/* ---------- 8. 空图片节点：同一套 dock 容器 + 单颗 36 高按钮 ---------- */
const empty = flat(ruleOf('.cn-root #ntb.ntb-empty-upload', css));
assert(empty.includes('padding:7px') && empty.includes('height:50px') && empty.includes('border-radius:14px'), '空图片节点容器同 dock（padding 7 / 高 50 / 圆角 14）');
assert(GLASS_LIGHT.test(ruleOf('.cn-root #ntb.ntb-empty-upload', css)), '空图片节点容器同款玻璃 V2（6% 白雾 + 74% 底色）');
assert((ruleOf('.cn-root #ntb.ntb-empty-upload', css).match(/backdrop-filter:blur\(44px\) saturate\(190%\)/g) || []).length === 2, '空图片节点容器带 blur(44px) saturate(190%)（标准 + -webkit-）');
assert(!empty.includes('border:1px'), '空图片节点容器无描边');
const emptyDark = flat(ruleOf('.cn-root[data-theme=dark] #ntb.ntb-empty-upload', css));
assert(GLASS_DARK.test(ruleOf('.cn-root[data-theme=dark] #ntb.ntb-empty-upload', css)), '空图片节点容器暗色 80% 玻璃 + 4% 白雾');
const emptyBtn = ruleOf('.cn-root #ntb.ntb-empty-upload .ib', css);
assert(/height:\s*36px/.test(emptyBtn) && /padding:\s*0 12px/.test(emptyBtn) && /border-radius:\s*8px/.test(emptyBtn), '空图片节点按钮高 36 / padding 0 12 / 圆角 8');
assert(emptyBtn.includes('font-size:13px') && emptyBtn.includes('color:#fff'), '「上传」13px 白字');
assert(flat(ruleOf('.cn-root #ntb.ntb-empty-upload .ib:hover', css)).includes('background:rgba(255,255,255,.12)'), 'hover 时白 12% 滑块铺满这颗按钮');
assert(flat(ruleOf('.cn-root #ntb.ntb-empty-upload .ib svg.i', css)).includes('width:15px'), '上传图标 15px');

/* ---------- 9. 提示交互 ---------- */
assert(tooltip.includes('pointerover') && !tooltip.includes('setTimeout') && tooltip.includes('.cn-fm button:disabled'), '悬停即显示，禁用工具按钮除外');
assert(!/animation:|transition:/.test(tip), '提示不等待淡入动画');
assert(read(ui + '../CanvasApp.tsx').includes('{children}<CanvasTooltip />') && tooltip.includes('getBoundingClientRect()'), '提示位于画布根层');
assert(['pointerleave', 'focusout', 'Escape', 'pointerdown'].every(k => tooltip.includes(k)), '离开、失焦、点击和 Escape 收起');
assert(!fmJs.includes('marginLeft') && !fmJs.includes('maxWidth'), '不移动工具栏或按钮');
/* ---------- 10. 五处工具栏都复用同一层，e2e 钩子全在 ---------- */
assert(genPanel.includes('id="ntb"') && genPanel.includes('<FloatMenuBar id="ntb"'), '#ntb 仍走 FloatMenuBar ');
assert(genPanel.includes('className="float enter ntb-empty-upload"'), '空图片节点仍是单独的单按钮条');
assert(genPanel.includes('const ty = nodeRect.top - 60;'), '#ntb 顶部偏移改成 -60（50 高 dock）');
assert(chrome.includes('id="multibar"'), '#multibar 保留');
assert(legacy.includes('<FloatMenu ref={barRef} show={visible} data={{ "data-gt-tools": node.id }}>'), '分组工具条仍用 FloatMenu（974c717f 起挂 barRef 做屏幕常量尺寸定位）');
assert(legacy.includes('dockFloatingToolbar(host, store.state.view.k)'), '分组工具条按屏幕常量尺寸贴边 / 贴顶翻转，不随画布缩放变小');
assert(stack.includes('className="stack-tools"'), '.stack-tools 保留');
for (const hook of ['"data-tb"', '"data-tip"']) assert(genPanel.includes(hook), '#ntb 保留 ' + hook);
assert(chrome.includes('"data-mb"'), '#multibar 保留 data-mb');
assert(legacy.includes('"data-gt"'), '分组保留 data-gt');
assert(stack.includes('"data-st"'), '堆叠保留 data-st');
for (const cls of ['cn-fm', 'cn-fm-btn']) assert(fmJs.includes(cls), 'FloatMenu.tsx 保留 class ' + cls);
assert(fmJs.includes('"data-fm-primary": "1"') && fmJs.includes('"data-fm-danger": "1"'), '保留 data-fm-primary / data-fm-danger');
assert(fmJs.includes('aria-label={label}') && !fmJs.includes('title={title'), '保留无障碍名称，避免浏览器原生提示重叠');
assert(chrome.includes('cn-fm-count') && legacy.includes('cn-fm-count'), 'cn-fm-count 钩子保留');

/* ---------- 11. 构建产物 ---------- */
const built = read('static/novai-canvas/canvas.css');
const builtDock = flat(ruleOf('.cn-root .cn-fm', built));
assert(builtDock, '构建产物 CSS 有 .cn-fm 规则');
assert(builtDock.includes('gap:4px') && builtDock.includes('padding:7px') && builtDock.includes('height:50px') && builtDock.includes('border-radius:14px'), '构建产物 dock：gap 4 / padding 7 / 高 50 / 圆角 14');
assert(flat(glassRules(built)).includes(flat('--fm-bg: color-mix(in srgb, rgb(17, 17, 17) 74%, transparent)')) && flat(glassRules(built)).includes(flat('--fm-fog: rgba(255, 255, 255, .06)')), '构建产物 dock 默认皮肤变量（6% 白雾 + 74% 底色）');
assert((glassRules(built).match(/backdrop-filter:blur\(44px\) saturate\(190%\)/g) || []).length === 2, '构建产物 dock 带 blur(44px) saturate(190%)（标准 + -webkit-）');
assert(GLASS_DARK.test(glassRules(built, '[data-theme=dark]')), '构建产物含暗色 80% 玻璃 + 4% 白雾覆盖');
assert(flat(glassRules(built, '[data-theme=light]')).includes('--fm-bg:rgba(255,255,255,.96)'), '构建产物含浅色 96% 白实底覆盖');
assert(GLASS_LIGHT.test(ruleOf('.cn-root #ntb.ntb-empty-upload', built)), '构建产物空图片节点容器也是同款玻璃 V2');
assert(flat(ruleOf('.cn-root .cn-fm-tip', built)).includes('pointer-events:none'), '构建产物含胶囊提示');
assert(flat(ruleOf('.cn-root .cn-fm', built)).includes('--fm-hl:rgba(255,255,255,.12)') || flat(ruleOf('.cn-root .cn-fm', built)).includes('--fm-hl:#ffffff1f'), '构建产物滑块默认白 12%（走 --fm-hl）');
assert(flat(ruleOf('.cn-root .cn-fm-btn', built)).includes('height:36px'), '构建产物按钮 36 高');
assert(flat(ruleOf('.cn-root .cn-fm-anchored', built)).includes('top:-58px'), '构建产物 .cn-fm-anchored top -58');
assert(flat(ruleOf('.cn-root #ntb', built)) === '.cn-root#ntb{z-index:25}', '构建产物 #ntb 只剩层级');
const builtJs = read('static/novai-canvas/canvas.js');
assert(builtJs.includes('cn-fm-tip'), '构建产物包含新提示');

/* ---------- 12. 入口版本号两处一致 ---------- */
const html = read('static/canvas.html');
const vers = [...html.matchAll(/novai-canvas\/(?:canvas\.css|canvas\.js)\?v=([0-9.]+)/g)].map((m) => m[1]);
assert.strictEqual(vers.length, 2, 'canvas.html 里 css / js 各一处 ?v=');
const cache = checkStaticCacheVersions({ root, page: 'static/canvas.html' });
assert.ok(cache.ok, 'canvas.html 的 ?v= 满足：VERSION 前缀 / 10 位 mtime / 无裸链接 / 多处一致' + (cache.problems.length ? '：' + cache.problems.join('；') : ''));
assert.ok(cache.refs.has('/static/novai-canvas/canvas.css') && cache.refs.has('/static/novai-canvas/canvas.js'), 'css / js 两处 ?v= 都在：' + vers.join(' / '));

/* ---------- 13. 固定按钮 + 再来一张两步确认 ---------- */
assert(genPanel.includes('const tw = tbEl.offsetWidth') && !fmJs.includes('compensateFor'), '工具栏使用实际宽度，无位移补偿');
assert(fmJs.includes('aria-label={armed ? confirmLabel : label}') && fmJs.includes('armed ? <span>确认</span>'), '确认反馈不改变按钮宽度');
assert(fmJs.includes('export const FloatMenuConfirmButton') && genPanel.includes('FloatMenuConfirmButton') && genPanel.includes('确认生成'), '再来一张走 FloatMenuConfirmButton 两步确认');
assert(fmCss.includes('.cn-root .cn-fm-btn[data-confirm="1"]'), '确认态有 --fm-primary 浅底样式');
assert(fmJs.includes('now - armedAtRef.current < 300'), '第一次点后 300ms 内点击忽略（双击不能直接生成）');
assert(fmJs.includes('window.setTimeout(() => { timerRef.current = null; setArmed(false); }, 3000)'), '3 秒超时恢复');
assert(builtJs.includes('data-confirm') && builtJs.includes('确认生成'), '构建产物含两步确认');

console.log('[PASS] 节点、多选、分组、堆叠工具栏固定按钮和磨砂胶囊提示');
