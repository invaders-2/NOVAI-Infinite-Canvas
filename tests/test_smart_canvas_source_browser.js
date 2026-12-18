#!/usr/bin/env node
/* 素材浏览器回归（左侧边栏 + 原生视图坐标 + 拖拽落地）：
   A. 面板是左侧边栏（贴画布左缘、顶到底、只留右侧圆角），开合给 body 加 class 并向父窗口 postMessage；
   B. 内容区用 #sourceBrowserView 量「父窗口坐标系」矩形（frameElement 偏移 + 祖先 scale 补偿 + 可视区夹取），
      通知主进程叠 WebContentsView；形变期间挪出窗口，落定后 open/setBounds；resize/尺寸变化重发；
   C. 外部拖拽落地：候选 URL 优先「像媒体」的，逐个 import-urls 落地；页面链接（text/html）
      回退 POST /api/local-assets/import-from-page 解析图片；失败不建节点并 toast。
   跑法：node tests/test_smart_canvas_source_browser.js */
'use strict';
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const html = read('static/canvas.html');
const js = read('static/js/source-browser.js');
const css = read('static/css/source-browser.css');
const i18n = read('static/js/i18n/canvas.js');

let pass = 0;
const fails = [];
const ok = (cond, label) => { if(cond) pass += 1; else fails.push(label); };
const count = (src, re) => (src.match(re) || []).length;
const SOURCES = ['pinterest', 'huaban', 'xiaohongshu', 'custom'];
function topLevelFunction(src, name){
    const lines = src.split('\n');
    const start = lines.findIndex(line => line.startsWith('function ' + name + '(') || line.startsWith('async function ' + name + '('));
    if(start < 0) return '';
    for(let i = start + 1; i < lines.length; i += 1){
        if(lines[i] === '}') return lines.slice(start, i + 1).join('\n');
    }
    return '';
}

console.log('[2] 面板结构');
const panelIdx = html.indexOf('id="sourceBrowserPanel"');
ok(panelIdx > html.indexOf('id="assetPanel"'), '面板排在 #assetPanel 之后');
const panelHtml = panelIdx > 0
    ? html.slice(html.lastIndexOf('<aside', panelIdx), html.indexOf('</aside>', panelIdx) + '</aside>'.length)
    : '';
ok(/class="source-browser-panel"/.test(panelHtml), '面板是独立侧边栏容器');
ok(panelHtml.includes('id="sourceBrowserTabs"') && panelHtml.includes('role="tablist"'), '有 tab 条');
ok(count(panelHtml, /class="source-browser-tab"/g) === 4, '四个来源 tab（含自定义）');
ok(panelHtml.includes('id="sourceBrowserCustomBar"') && panelHtml.includes('id="sourceBrowserCustomUrl"'), '自定义网页地址栏');
ok(panelHtml.includes('id="sourceBrowserBottomResize"'), '底边高度拖拽把手');
SOURCES.forEach(key => ok(panelHtml.includes('data-source-key="' + key + '"'), 'tab 含 ' + key));
ok(panelHtml.includes('id="sourceBrowserStage"'), '有形变舞台');
ok(panelHtml.includes('id="sourceBrowserMorph"'), '有共享形变块');
ok(panelHtml.includes('id="sourceBrowserSurface"'), '有内容区容器');
ok(!html.includes('<webview'), '内容区不再放 <webview> 标签');
ok(/<div id="sourceBrowserView" class="source-browser-view"/.test(panelHtml), '#sourceBrowserView 是占位锚点 div');
ok(panelHtml.includes('id="sourceBrowserStatus"') && panelHtml.includes('id="sourceBrowserStatusText"'), '有加载/失败状态区');
ok(panelHtml.includes('id="sourceBrowserRetryBtn"'), '有重试按钮');
ok(panelHtml.includes('id="sourceBrowserPlaceholder"'), '有占位层（加载/空态文案）');
ok(panelHtml.includes('id="sourceBrowserUnsupported"') && panelHtml.includes('网页版暂不支持内嵌浏览器'), '有网页版不支持提示');
ok(panelHtml.includes('把图片从当前浏览器拖进画布'), '空态说明拖图操作');

console.log('[2b] 头部小按钮：刷新 / 在系统浏览器打开');
ok(panelHtml.includes('class="source-browser-head-actions"'), '头部右侧有按钮组');
ok(/<button id="sourceBrowserReloadBtn"[^>]*hidden/.test(panelHtml), '刷新按钮默认隐藏（没有 reload_source_view 时）');
ok(/<i data-lucide="refresh-cw"><\/i>/.test(panelHtml), '刷新按钮用线性 refresh-cw 图标');
ok(panelHtml.includes('data-i18n-title="source.reload"'), '刷新按钮文案走 i18n');
ok(/<button id="sourceBrowserExternalBtn"[^>]*data-i18n-title="source\.openExternal"/.test(panelHtml), '系统浏览器按钮带 i18n 提示');
ok(/<i data-lucide="external-link"><\/i>/.test(panelHtml), '系统浏览器按钮用线性 external-link 图标');
ok(panelHtml.includes('class="source-browser-mini-btn"'), '两个小按钮复用 mini 按钮类');
ok(/typeof api\.source_reload === 'function'/.test(js) && /typeof api\.reload_source_view === 'function'/.test(js) && /reload\.call\(api\)/.test(js), '刷新优先 source_reload()，兼容 reload_source_view()');
ok(/reloadBtn\.hidden = !\(api && \(typeof api\.source_reload === 'function' \|\| typeof api\.reload_source_view === 'function'\)\)/.test(js), '没有刷新能力时隐藏刷新按钮');
ok(/window\.open\(url, '_blank'\)/.test(js), '在系统浏览器打开走 window.open(..., "_blank")');
ok(/const SOURCE_URLS = \{/.test(js) && /pinterest: 'https:\/\/www\.pinterest\.com\/'/.test(js), '三个来源的系统浏览器兜底地址齐全');

console.log('[2b2] 前进/后退 + tab 等宽 + header 右侧留白');
ok(/id="sourceBrowserBack"/.test(panelHtml) && /id="sourceBrowserForward"/.test(panelHtml), '前进/后退按钮存在');
ok(/function refreshNavState\(/.test(js) && /get_source_view_state/.test(js) && /canGoBack/.test(js) && /canGoForward/.test(js), '状态读 get_source_view_state 的 canGoBack/canGoForward');
ok(/source_go_back/.test(js) && /source_go_forward/.test(js) && /source-nav|set_source_nav|source_nav/.test(js), '点击走 source-nav IPC');
ok(/event\.key === 'ArrowLeft'/.test(js) && /event\.key === 'ArrowRight'/.test(js), 'Cmd/Ctrl + ←/→ 键盘支持');
ok(/navGroupEl\.hidden = false/.test(js) && /navBackBtn\.disabled = true/.test(js), '前进后退始终显示，无 IPC 时置灰');
ok(/\.source-browser-tab \{[^}]*flex: 1 1 0;/.test(css), '四个 tab 等宽 flex');
ok(/\.source-browser-head-actions \{[^}]*gap: 2px;/.test(css), 'header 图标间距');

console.log('[2c] 三站品牌 logo');
const tabMarkup = [...panelHtml.matchAll(/<button class="source-browser-tab"[\s\S]*?<\/button>/g)].map(m => m[0]);
ok(tabMarkup.length === 4, '4 个 tab 各自独立');
const BRAND_LOGOS = [
    ['pinterest', '/static/images/brands/pinterest.svg'],
    ['huaban', '/static/images/brands/huaban.svg'],
    ['xiaohongshu', '/static/images/brands/xiaohongshu.png']
];
BRAND_LOGOS.forEach(([key, src]) => {
    const tab = tabMarkup.find(item => item.includes('data-source-key="' + key + '"')) || '';
    ok(tab.includes('<img class="source-browser-logo" src="' + src + '" alt="" draggable="false" loading="lazy">'), 'tab ' + key + ' 用品牌 logo');
    ok(fs.existsSync(path.join(root, src.replace(/^\//, ''))), '品牌资源存在：' + src);
    ok(/<span data-i18n="source\./.test(tab), 'tab ' + key + ' 保留文案 data-i18n');
    ok(/role="tab"/.test(tab) && /aria-selected=/.test(tab), 'tab ' + key + ' 保留 role/tab 语义');
});
ok(tabMarkup.filter(tab => !tab.includes('data-source-key="custom"')).every(tab => !/data-lucide=/.test(tab)), '老 tab 不残留通用 lucide 图标');
ok(tabMarkup.some(tab => tab.includes('data-source-key="custom"') && /data-lucide="earth"/.test(tab)), '自定义 tab 用 earth 图标');
ok(tabMarkup.every(tab => !/data-lucide="(image|layout-grid|bookmark-plus)"/.test(tab)), '已无 image / layout-grid / bookmark-plus 残留');

console.log('[2d] 浮层形态（全窗口关闭）');
ok(/const FULLSCREEN_MODE = false/.test(js), 'FULLSCREEN_MODE 关闭');
ok(/is-fallback/.test(js), '降级 fallback 状态保留');
ok(/window\.__novaSourceBrowserClose = function/.test(js) && /novai:source-view-close/.test(js), '主进程 × 关闭回调');
ok(/if\(!FULLSCREEN_MODE\)\{[\s\S]*?loadPanelWidth\(\);[\s\S]*?bindPanelResize\(\);[\s\S]*?bindPanelHeightResize\(\);[\s\S]*?bindPanelCornerResize\(\)/.test(js), '浮层下恢复宽高/角落拖拽');
ok(/pendingOpenTimer = setTimeout/.test(js), '等位移动画落定后再量 view rect');
ok(/openNativeView\(selectedKey\)/.test(js) && /scheduleSyncBounds/.test(js), '打开/变换后同步 view bounds');

console.log('[2e] 主进程关闭事件订阅');
ok(/api\.on_source_view_closed\(payload =>/.test(js), '订阅 on_source_view_closed');
ok(/payload && payload\.open === true\) return;[\s\S]*?closePanel\(\)/.test(js), 'open=false 时 closePanel');
ok(/bindSourceViewClosedSubscription\(\)/.test(js), 'init 里调用订阅');
ok(/let closeSubscribed = false/.test(js) && /if\(closeSubscribed \|\|/.test(js), '订阅只注册一次（防重复关闭）');
ok(/pywebviewready[\s\S]*?bindSourceViewClosedSubscription/.test(js), 'pywebviewready 后补订阅');
ok(/function closePanel\(\)\{[\s\S]*?if\(!panel\) return;[\s\S]*?const wasOpen = panelOpen;[\s\S]*?if\(!wasOpen\) return;/.test(js), 'closePanel 幂等：UI 只收一次，原生视图每次都发关闭');
ok(/classList\.remove\('source-fullscreen'\)/.test(js), '关闭移除 body.source-fullscreen');

console.log('[2f] 面板内工具栏');
ok(/navGroupEl\.hidden = false/.test(js), '前进后退常显');
ok(/typeof api\.source_reload === 'function'/.test(js) && /reload\.call\(api\)/.test(js), '刷新接 source_reload');
ok(/switch_source_site/.test(js) && /openNativeView\(key\)/.test(js), '站点切换接 switch_source_site/open_source_view');
ok(/source_go_back/.test(js) && /source_go_forward/.test(js) && /set_source_zoom/.test(js), '返回/前进/缩放接现有 IPC');

console.log('[2g] 注入 × 事件别名');
ok(/novai:source-view-closed/.test(js) && /source-view-closed/.test(js), '兼容 novai:source-view-closed');
ok(/closePanel\(\)/.test(js), '收到事件后关闭面板');

console.log('[3] 形变与 tab 切换');
ok(/window\.NovaGlide\.attach\(/.test(js), 'tab 滑块复用 shared/glide.js');
ok(/orientation:\s*'horizontal'/.test(js), 'tab 滑块按水平方向');
ok(/getBoundingClientRect\(\)/.test(js) && /\.animate\(/.test(js), '形变走 getBoundingClientRect + FLIP 动画');
ok(/borderRadius:\s*'999px'/.test(js) && /borderRadius:\s*radius/.test(js), 'border-radius 从胶囊过渡到内容区圆角');
ok(/transform:\s*'translate\(0px, 0px\) scale\(1, 1\)'/.test(js), '位移/尺寸走 transform，不改宽高');
ok(/'--nv-glide-ms'/.test(js) && /getPropertyValue/.test(js), '时长复用 --nv-glide-ms');
ok(/prefers-reduced-motion/.test(js), '尊重 prefers-reduced-motion');
ok(/selectedKey/.test(js) && /aria-selected/.test(js), 'tab 选中态用 aria-selected');

console.log('[3b] 左侧边栏 + 开合联动');
ok(/document\.body\.classList\.add\('source-browser-open'\)/.test(js), '打开时给 body 加 source-browser-open');
ok(/document\.body\.classList\.remove\('source-browser-open'\)/.test(js), '关闭/初始化时移除 source-browser-open');
ok(/postToParent\(\{ type: 'novai:source-browser-panel', open: Boolean\(open\) \}\)/.test(js), '开合向父窗口 postMessage');
ok(/notifyParentOpen\(true\)/.test(js) && /notifyParentOpen\(false\)/.test(js), '打开/关闭各通知一次');
ok(/postToParent\(\{ type: 'novai:request-viewport' \}\)/.test(js), '向父窗口请求可视区尺寸');
ok(/data\.type !== 'novai:viewport'/.test(js) && /parentViewport = \{/.test(js), '接收父窗口回传的 viewport 并缓存');

console.log('[3c] 面板宽度拖拽 + tab 白底对齐');
ok(/id="sourceBrowserResizeHandle"/.test(panelHtml), '面板里有右缘拖拽热区');
ok(/class="source-browser-resize" role="separator" aria-orientation="vertical"/.test(panelHtml), '热区带 separator 语义（透明不画边框）');
ok(/PANEL_WIDTH_KEY = 'novai-source-panel-width'/.test(js), '宽度记忆 key = novai-source-panel-width');
ok(/PANEL_MIN_WIDTH = 380/.test(js) && /PANEL_MAX_WIDTH = 900/.test(js) && /PANEL_MIN_HEIGHT = 400/.test(js), '宽度范围 380~900 / 最小高度 400');
ok(/Math\.min\(PANEL_MAX_WIDTH, width \* 0\.9\)/.test(js), '最大宽度 = min(900px, 90vw)');
ok(/Math\.min\(Math\.max\(Math\.round\(value\), PANEL_MIN_WIDTH\), panelMaxWidth\(\)\)/.test(js), '拖动后的宽度被夹在范围内');
ok(/localStorage\.getItem\(PANEL_WIDTH_KEY\)/.test(js) && /localStorage\.setItem\(PANEL_WIDTH_KEY/.test(js), 'localStorage 读取/记忆宽度');
ok(/style\.setProperty\('--source-browser-width'/.test(js), '宽度写到 --source-browser-width');
ok(/addEventListener\('pointerdown'/.test(js) && /addEventListener\('pointermove'/.test(js) && /addEventListener\('pointerup'/.test(js), 'pointer 事件驱动拖拽');
ok(/setPointerCapture/.test(js), '拖拽时捕获指针');
ok(/drag\.startWidth \+ \(Number\(event\.clientX\) - drag\.startX\)/.test(js), '按鼠标水平位移改宽度');
ok(/applyPanelWidth\(next\);\s*scheduleRealignTabs\(\);\s*syncBounds\(\);/.test(js), '拖动过程中实时更新原生视图 bounds');
ok(/function realignTabs/.test(js) && /glideController\.refresh\(\)/.test(js) && /glideController\.setActive\(active, \{ instant: true \}\)/.test(js), '按最新 tab rect 重算白底滑块');
ok(/document\.fonts\.ready/.test(js), '字体加载完后重新对齐');
ok(/visualViewport/.test(js) && /settleBrowserGeometry/.test(js), 'visualViewport + resize 后延迟补 setBounds');
ok(/resizeObserver\.observe\(panel\)/.test(js) && /scheduleRealignTabs\(\)/.test(js), '面板尺寸变化纳入重算');
ok(/const active = tabEl\(selectedKey\);\s*\n\s*if\(!active\) return;/.test(js) && /tabRect = active\.getBoundingClientRect\(\)/.test(js), '形变起点取当前选中 tab 的实际 rect');

console.log('[4] WebContentsView 叠层接线 + 坐标换算');
ok(/typeof api\.open_source_view === 'function'/.test(js), '按 open_source_view 判断原生视图可用');
ok(/open_source_view\(payload\.source, payload\.rect, payload\.url/.test(js) && /set_source_view_bounds\(payload\.rect\)/.test(js) && /close_source_view\(\)/.test(js), '调用新 preload 四件套（open/setBounds/close）');
ok(/typeof api\.open_source_browser === 'function'/.test(js) && /open_source_browser\(payload && payload\.source\)/.test(js), '旧 preload 只有伴生窗口方法时 polyfill 一层');
ok(/viewOverlay = true;/.test(js) && /viewOverlay = false;/.test(js), '区分叠层 / 伴生窗口两种模式');
ok(/window\.frameElement/.test(js) && /fr\.left \+ r\.left \* scale/.test(js) && /fr\.top \+ r\.top \* scale/.test(js), 'rect 含 frameElement 偏移 + 祖先 scale 补偿');
ok(/fr\.width \/ offsetWidth/.test(js), 'scale = fr.width / frame.offsetWidth');
ok(/r\.width \* scale/.test(js) && /r\.height \* scale/.test(js), '宽高同样乘 scale');
ok(/Math\.round\(box\.left\)/.test(js) && /Math\.round\(box\.width\)/.test(js) && /Math\.round\(box\.height\)/.test(js), 'rect 全部取整');
ok(/function clampViewRect/.test(js) && /viewport\.width - x/.test(js) && /viewport\.height - y/.test(js), 'rect 夹在可视区内（越界收缩宽高）');
ok(/await viewApi\.open\(\{ source: key, rect, url \}\)/.test(js), 'open_source_view({source, rect, url})');
ok(/openCustomUrl/.test(js) && /normalizeHttpUrl/.test(js), '自定义网页地址校验与打开');
ok(/CUSTOM_RECENT_KEY/.test(js) && /localStorage\.setItem\(CUSTOM_RECENT_KEY/.test(js), '最近地址存 localStorage');
ok(/PANEL_HEIGHT_KEY/.test(js) && /bindPanelHeightResize/.test(js), '高度拖拽 + 记忆');
ok(/viewApi\.bounds\(\{ rect \}\)/.test(js), 'setBounds 重新对齐');
ok(/x: -20000/.test(js) && /function hideNativeView/.test(js), '形变期间把原生视图挪出窗口');
ok(/morphBusy = true;\s*if\(viewOverlay && nativeOpen\) hideNativeView\(\);/.test(js), '形变一开始就隐藏原生视图');
ok(/morphTimer = setTimeout\(\(\) => \{[\s\S]*?morphBusy = false;[\s\S]*?onMorphSettled\(\);[\s\S]*?\}, wait \+ 16\);/.test(js), '形变结束（260ms 后）再 open/对齐');
ok(/closeNativeView\(\);[\s\S]{0,400}classList\.remove\('source-browser-open'\)/.test(js), '关闭面板时 close_source_view');
ok(/new ResizeObserver/.test(js) && /window\.addEventListener\('resize'/.test(js), 'ResizeObserver + window resize 重新 setBounds');
ok(/resizeObserver\.observe\(panel\)/.test(js), '面板宽度变化也重新 setBounds');
ok(/rect: \(\) => viewRect\(\)/.test(js), '对外暴露 rect 计算便于校验');
ok(!/loadURL/.test(js) && !/did-fail-load/.test(js), '不再走 <webview> 的 loadURL / 事件');
ok(/setStage\('failed'/.test(js) && /retrySelectedSource/.test(js) && /openNativeView\(selectedKey\)/.test(js), 'open 失败显示文案 + 重试');
ok(/setStage\('unsupported'\)/.test(js), '接口不存在显示网页版不支持');


console.log('[6] 脚本引入顺序');
const scriptTag = html.match(/<script defer src="\/static\/js\/source-browser\.js\?v=[\d.]+"><\/script>/);
ok(Boolean(scriptTag), '新脚本用 defer + ?v= 版本戳引入');
ok(scriptTag && html.indexOf(scriptTag[0]) < html.indexOf('/static/novai-canvas/canvas.js?v='), '面板脚本在画布入口之前加载');
ok(scriptTag && html.indexOf('/static/js/shared/glide.js') > 0 && html.indexOf('/static/js/shared/glide.js') < html.indexOf(scriptTag[0]), 'glide.js 先于面板脚本加载');

console.log('[7] 样式：左侧边栏 + 硬规则');
const cssBlock = css;
ok(cssBlock.length > 500, '样式已更新');
const panelStyle = css.match(/\.source-browser-panel \{[^}]*\}/)[0];
ok(panelStyle.includes('position: fixed') && panelStyle.includes('left: 16px'), '左侧浮层定位');
ok(panelStyle.includes('width: var(--source-browser-width, 520px)'), '宽度可调');
ok(panelStyle.includes('max-width: min(900px, 90vw)'), '上限受屏幕约束');
ok(panelStyle.includes('border-radius: 24px'), '面板圆角');
ok(/transform:\s*translateX\(-100%\)/.test(cssBlock) && /\.source-browser-panel\.open \{[^}]*transform: translateX\(0\)/.test(cssBlock), '从左侧滑入');
ok(/color-mix\(in srgb, var\(--panel\) 78%, transparent\)/.test(cssBlock), '磨砂底色照抄 .asset-panel');
ok(/backdrop-filter:\s*blur\(44px\) saturate\(190%\)/.test(cssBlock), '磨砂 blur(44px) saturate(190%)');
ok(panelStyle.includes('box-shadow: var(--shadow-1), var(--shadow-2)'), '两层柔影');
const borderValues = [...panelStyle.matchAll(/border\s*:\s*([^;{}]+)/g)].map(m => m[1].trim());
ok(borderValues.every(value => /^0(px)?$/.test(value) || value === 'none'), '新样式不画边框（只用 border:0 归零）');
ok(!/inset\s+0\s+0\s+0\s+1px/.test(cssBlock), '不用 inset 1px 发丝描边');
ok(/--nv-glide-bg:/.test(cssBlock), 'tab 选中底复用 --nv-glide-bg');
ok(/\.source-browser-tabs\.nv-glide-host \.nv-glide-pill \{ border-radius: var\(--radius-full\)/.test(cssBlock), '滑块跟着 tab 做成胶囊圆角');
ok(/aria-selected="true"/.test(cssBlock), 'tab 选中态用软底/文字提亮（[aria-selected]）');
ok(/\.source-browser-logo \{[^}]*width: 14px; height: 14px;[^}]*object-fit: contain/.test(cssBlock), '品牌图标尺寸和比例');
ok(!/\.source-browser-tab\[aria-selected="true"\]\s+(?:img|\.source-browser-logo)/.test(cssBlock), '选中态不给品牌 logo 换色');
ok(/\.source-browser-head-actions \{ display: flex/.test(cssBlock), '头部按钮组横排');
ok(/\.source-browser-mini-btn[^{]*\{[^}]*border: 0;/.test(cssBlock), '工具按钮无描边');
ok(/\.source-browser-view \{[\s\S]*?position: absolute/.test(cssBlock) && /pointer-events: none/.test(cssBlock), '原生视图锚点只负责量矩形');
ok(!/has-webview/.test(css), '清掉旧 webview 的 display 状态类');
const mobile = cssBlock.split('@media (max-width: 760px)')[1];
ok(mobile.includes('width: min(520px, 92vw)'), '小屏侧栏宽度限制');
ok(mobile.includes('.source-browser-tab > span { display: none; }'), '小屏隐藏 tab 文字');
ok(!/justify-content:\s*flex-start/.test(cssBlock), 'tab 内容不用 flex-start（保持居中）');
ok(/\.source-browser-resize \{[\s\S]*?position: absolute;[\s\S]*?right: 0;[\s\S]*?width: 6px;[\s\S]*?cursor: col-resize;[\s\S]*?\}/.test(cssBlock), '右缘 6px 透明拖拽热区 + col-resize');
ok(/background: transparent;\s*cursor: col-resize;/.test(cssBlock), '拖拽热区透明、不画可见边框');
ok(/@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.source-browser-morph \{ display: none/.test(cssBlock), 'reduced-motion 关闭形变');

console.log('[8] i18n 中英成对');
const used = new Set();
[...html.matchAll(/data-i18n(?:-title)?="(source\.[a-zA-Z]+)"/g)].forEach(m => used.add(m[1]));
[...js.matchAll(/t\('(source\.[a-zA-Z]+)'/g)].forEach(m => used.add(m[1]));
ok(used.size >= 12, '引用了成套的 source.* key（' + used.size + ' 个）');
const missing = [];
used.forEach(key => {
    const esc = key.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
    const re = new RegExp('"' + esc + '"\\s*:\\s*\\{\\s*zh:\\s*"[^"]+"\\s*,\\s*en:\\s*"[^"]+"');
    if(!re.test(i18n)) missing.push(key);
});
ok(missing.length === 0, '每个 source.* 都有 zh + en 成对文案' + (missing.length ? '（缺：' + missing.join(', ') + '）' : ''));

console.log('');
console.log('素材浏览器回归：' + pass + ' 项通过' + (fails.length ? ('，失败 ' + fails.length + ' 项') : ''));
fails.forEach(f => console.log('  ✗ ' + f));
if(fails.length) process.exit(1);
