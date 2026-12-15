#!/usr/bin/env node
'use strict';
/*
 * 新版「智能画布」列表（文件夹优先）布局回归。
 *
 * 背景：2026-12-09 按需求删掉画布列表的 hero / 轮播，根目录先文件夹后画布、
 * 文件夹内部用面包屑；原 tests/test_canvas_carousel_layout.js 断言的
 * .cl-hero / .cl-carousel / .cl-slide 已经不存在，本文件接管它的位置。
 * 2026-12-09 第二轮：新建文件夹 / 新建画布并入工具条（搜索 / 排序 / 批量管理右侧），
 * 文件夹卡整体换成 Rare UI Folder（BASE 321×270）的移植，断言同步换成新结构。
 *
 * 守住：
 *   [1] 源码模板：单一居中 .cl-in；无旧 hero/carousel/slide；标题行只有标题、
 *       工具条含搜索/排序/批量管理/新建文件夹/新建画布（文件夹内部隐藏新建文件夹）
 *   [2] 网格：FolderCard 与 .cl-card 共用同一个 .cl-grid，文件夹在画布前
 *   [3] 容器：.cl 纵向滚动；.cl-in 居中 + 内边距；.cl-top 在卡片之上；搜索离场不等入场动画
 *   [4] 文件夹卡：Rare UI Folder 的背板/前袋/3 张白卡/动画值/计数进 meta/菜单/inline 重命名/无矩形描边
 *   [5] 构建产物 static/v2 与源码同步：有文件夹 UI、容器规则、工具条分组，没有旧 hero/carousel/slide
 *   [6] 本测试不在 tests/known-failures.json 基线里；旧 carousel 测试文件名已退役
 *
 * 跑法：node tests/test_canvas_list_layout.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC_PATH = path.join(ROOT, 'web/src/pages/canvas/CanvasListPage.vue');
const FOLDER_PATH = path.join(ROOT, 'web/src/pages/canvas/FolderCard.vue');
const SRC = fs.readFileSync(SRC_PATH, 'utf8');
const FOLDER = fs.readFileSync(FOLDER_PATH, 'utf8');

let pass = 0;
let fail = 0;
function check(name, cond) {
    if (cond) pass += 1;
    else { fail += 1; console.error('  \u2717 ' + name); }
}
function rule(css, selector) {
    const m = css.match(new RegExp(selector + '\\s*\\{([^}]*)\\}'));
    return m ? m[1] : '';
}
function readAsset(indexHtml, ext) {
    const m = indexHtml.match(new RegExp('assets/(index-[A-Za-z0-9_-]+\\.' + ext + ')'));
    return m ? path.join(ROOT, 'static/v2/assets', m[1]) : '';
}

function extractTemplate(source) {
    const start = source.indexOf('<template>');
    const end = source.lastIndexOf('</template>');
    if (start < 0 || end <= start) return '';
    return source.slice(start + '<template>'.length, end);
}

const tpl = extractTemplate(SRC);
const css = SRC.split('<style scoped>')[1].split('</style>')[0];
const fTpl = extractTemplate(FOLDER);
const fCss = FOLDER.split('<style scoped>')[1].split('</style>')[0];
const headingBlock = tpl.slice(tpl.indexOf('<div class="cl-heading">'), tpl.indexOf('<!-- 云端待恢复提示条'));
const barBlock = tpl.slice(tpl.indexOf('<div class="cl-bar">'), tpl.indexOf('<!-- 批量管理条'));
const toolBlock = (barBlock.match(/<div class="cl-tools">[\s\S]*?<\/div>\s*<\/div>/) || [''])[0] || barBlock;

// [1] 源码模板：只有一个居中容器，旧 hero / 轮播整块不存在
console.log('[1] 模板：单一 .cl-in，无旧 hero / carousel / slide');
check('只有一个 .cl-in 容器', (tpl.match(/class="cl-in nv-enter"/g) || []).length === 1);
check('模板/样式里没有 .cl-hero / .cl-carousel / .cl-slide', !/\bcl-(hero|carousel|slide)\b/.test(tpl + '\n' + css));
check('根目录标题「项目」在', /<h1[^>]*class="display[^"]*cl-h1[^"]*"[^>]*>项目<\/h1>/.test(tpl));
check('面包屑第一段「项目」可返回 + 文件夹内部标题在', /class="cl-crumbs" aria-label="面包屑"/.test(tpl) && /class="cl-crumb" @click="exitFolder">项目<\/button>/.test(tpl) && /class="display cl-h1 cl-crumb-cur"/.test(tpl));
check('工具条：搜索 / 排序 / 批量管理', /class="nv-field cl-search"/.test(tpl) && /v-model="query"/.test(tpl) && /class="cl-sort"/.test(tpl) && /批量管理/.test(tpl));
check('工具条分组 .cl-tools 在 .cl-bar 里', /<div class="cl-tools">/.test(barBlock) && /<div class="cl-bar">/.test(tpl));
check('标题行只留标题 / 面包屑，没有新建 / 批量等操作按钮', /cl-h1/.test(headingBlock) && !/cl-newfolder/.test(headingBlock) && !/nv-btn/.test(headingBlock) && !/批量管理/.test(headingBlock));
check('新建文件夹（folderplus）在工具条里', /class="nv-icon-btn cl-newfolder" aria-label="新建文件夹"/.test(toolBlock) && /name="folderplus"/.test(toolBlock));
check('新建画布在工具条里', /NvIcon name="plus" \/>新建画布/.test(toolBlock));
check('顺序：搜索 → 排序 → 批量管理 → 新建文件夹 → 新建画布',
    toolBlock.indexOf('cl-search') < toolBlock.indexOf('cl-sort')
    && toolBlock.indexOf('cl-sort') < toolBlock.indexOf('批量管理')
    && toolBlock.indexOf('批量管理') < toolBlock.indexOf('cl-newfolder')
    && toolBlock.indexOf('cl-newfolder') < toolBlock.indexOf('新建画布'));
check('文件夹内部只显示新建画布（新建文件夹 v-if="!activeFolder"）',
    /v-if="!activeFolder" type="button" class="nv-icon-btn cl-newfolder"/.test(tpl));
check('空文件夹 / 空列表文案在', /这个文件夹还是空的/.test(tpl) && /点「新建画布」开始/.test(tpl));

// [2] 文件夹卡与画布卡共用网格，文件夹在前
console.log('[2] .cl-grid：FolderCard 与 .cl-card 同网格，文件夹在前');
const gridStart = tpl.indexOf('<TransitionGroup v-else tag="div" :name="skipListAnim ? \'card-skip\' : \'card\'" class="cl-grid"');
const gridEnd = tpl.indexOf('</TransitionGroup>', gridStart);
const folderIdx = tpl.indexOf('<FolderCard');
const cardIdx = tpl.indexOf('class="cl-card"', gridStart);
check('存在 .cl-grid 的 TransitionGroup', gridStart > 0 && gridEnd > gridStart);
check('正常新增/删除卡片仍用 card 动效，筛选切换临时换 card-skip', /:name="skipListAnim \? 'card-skip' : 'card'"/.test(tpl));
check('FolderCard 在 .cl-grid 内', folderIdx > gridStart && folderIdx < gridEnd);
check('画布卡片在 .cl-grid 内', cardIdx > gridStart && cardIdx < gridEnd);
check('文件夹排在画布前', folderIdx > 0 && cardIdx > folderIdx);
check('FolderCard 绑定 folder / thumbs / 时间 / 菜单 / 重命名', /:folder="f"/.test(tpl) && /:thumbs="folderThumbs\(f\)"/.test(tpl) && /:time-text="formatTime\(f.updated_at \|\| f.created_at\)"/.test(tpl) && /:menu-open="folderMenuFor === f.id"/.test(tpl) && /:renaming="!!rename && rename.kind === 'folder' && rename.id === f.id"/.test(tpl));
check('文件夹缩略图走 thumbSrc 缩略接口（最多 3 张）', /function folderThumbs\(f\)/.test(SRC) && /\.slice\(0, 3\)/.test(SRC) && /\.map\(u => thumbSrc\(u\)\)/.test(SRC));
check('文件夹菜单与画布菜单都在', /文件夹操作/.test(fTpl) && /更多操作/.test(tpl) && /移动到文件夹…/.test(tpl));

// [3] 容器形态与交互修复
console.log('[3] .cl / .cl-in / .cl-top 容器');
const clRule = rule(css, '\\.cl');
check('.cl 仍是纵向滚动容器', /position:\s*absolute/.test(clRule) && /inset:\s*0/.test(clRule) && /overflow-y:\s*auto/.test(clRule) && /overflow-x:\s*hidden/.test(clRule));
const inRule = rule(css, '\\.cl-in');
check('.cl-in 宽度 calc(100% - var(--page-gutter) * 2)', /width:\s*calc\(100% - var\(--page-gutter\)\s*\*\s*2\)/.test(inRule));
check('.cl-in 居中（margin:0 auto）', /margin:\s*0 auto/.test(inRule));
check('.cl-in 内边距 calc(var(--tbh, 0px) + 40px) 0 96px', /padding:\s*calc\(var\(--tbh,\s*0px\) \+ 40px\)\s+0\s+96px/.test(inRule));
const topRule = rule(css, '\\.cl-top');
check('.cl-top 在卡片之上（位置上下文 + z-index:20）', /position:\s*relative/.test(topRule) && /z-index:\s*20/.test(topRule));
check('工具条：右侧成组 + 搜索可收缩 + 窄窗整组折行', /\.cl-tools\s*\{[^}]*flex-wrap:\s*nowrap/.test(css) && /\.cl-bar\s*\{[^}]*flex-wrap:\s*wrap/.test(css) && /\.cl-search\s*\{[^}]*flex:\s*0 1 240px/.test(css));
check('文件夹与画布卡同为「槽 + 10px gap + 名称」结构', /\.cl-folder\s*\{[^}]*gap:\s*10px/.test(fCss) && /\.cl-card\s*\{[^}]*gap:\s*10px/.test(css));
check('搜索离场不等卡片入场动画（.card-leave-active animation:none）', /\.card-leave-active\s*\{[^}]*animation:\s*none/.test(css));
check('移动到文件夹二级菜单用 composedPath 防误关', /composedPath\(\)/.test(SRC));

// [4] 文件夹卡自身（Rare UI Folder 移植）
console.log('[4] FolderCard：背板 / 前袋 / 3 张白卡 / 动画 / meta / 菜单 / inline 重命名');
check('缩略槽 16:10，和画布卡同比例', /\.fd\s*\{[^}]*aspect-ratio:\s*16 \/ 10/.test(fCss) && /\.cl-prev\s*\{[^}]*aspect-ratio:\s*16 \/ 10/.test(css));
check('美术在槽内底部对齐、水平居中、按槽高 + 20px 推宽再缩放', /RISE = 20/.test(FOLDER) && /nextH = h \+ RISE/.test(FOLDER) && /artW\.value = nextH \* 321 \/ 270/.test(FOLDER) && /scale\.value = rendered \/ 321/.test(FOLDER) && /artEl\.value\.getBoundingClientRect\(\)\.width/.test(FOLDER) && /\.fd-art\s*\{[^}]*left:\s*50%/.test(fCss) && /\.fd-art\s*\{[^}]*bottom:\s*0/.test(fCss) && /\.fd-stage\s*\{[^}]*transform:\s*scale\(var\(--fd-scale/.test(fCss));
check('文件夹网格给折页留头部与行间空间', /\.cl-grid\.has-folders\s*\{[^}]*margin-top:\s*20px[^}]*row-gap:\s*44px/.test(css) && /'has-folders': !activeFolder && folders\.length/.test(tpl));
check('背板 321×241 + 圆角 25 + 官方黑壳 #000 + 柔和暗投影（无白边/光晕）', /\.fd-back\s*\{[^}]*width:\s*321px[^}]*height:\s*241px/.test(fCss)
    && /\.fd-back\s*\{[^}]*border-radius:\s*25px/.test(fCss) && /\.fd-back\s*\{[^}]*background:\s*#000/.test(fCss)
    && /0 22px 44px -20px rgba\(0, 0, 0, 0\.5\)/.test(fCss) && !/inset 0 0 6px 2px rgba\(255, 255, 255/.test(fCss));
check('前袋 321×241 + 官方 clip-path path 原样', /\.fd-flap\s*\{[^}]*width:\s*321px[^}]*height:\s*241px/.test(fCss)
    && /clip-path:\s*path\('M0 25C0 11\.1929 11\.1929 0 25 0H136\.084/.test(fCss)
    && /-webkit-clip-path:\s*path\('M0 25C0 11\.1929/.test(fCss));
check('前袋官方磨砂：#292929/.25 + #979797 描边 + backdrop blur', /fill="#292929" fill-opacity="0\.25"/.test(fTpl) && /stroke="#979797"/.test(fTpl)
    && /\.fd-flap-fill\s*\{[^}]*fill:\s*#292929[^}]*fill-opacity:\s*0\.25/.test(fCss) && /\.fd-flap-stroke\s*\{[^}]*stroke:\s*#979797/.test(fCss) && /backdrop-filter:\s*blur\(var\(--fd-blur/.test(fCss));
check('盖子：官方 #979797 描边 + 上沿 sheen，无外沿软阴影/无独立顶线', /\.fd-flap-stroke\s*\{[^}]*stroke:\s*#979797/.test(fCss) && /\.fd-flap-sheen\s*\{[^}]*var\(--fd-sheen/.test(fCss) && /class="fd-flap-sheen"/.test(fTpl) && /--fd-sheen/.test(fTpl) && !/\.fd-flap-shadow/.test(fCss) && !/\.fd-flap-top/.test(fCss) && !/class="fd-flap-shadow"/.test(fTpl) && !/class="fd-flap-top"/.test(fTpl) && !/FLAP_TOP/.test(FOLDER));
check('磨砂 blur 按美术缩放补偿（6/scale，clamp 6-16）', /6 \/ Math\.max\(scale\.value, 0\.35\)/.test(FOLDER) && /--fd-blur/.test(fTpl) && /--fd-sheen/.test(fTpl) && /var\(--fd-sheen/.test(fCss) && /backdrop-filter:\s*blur\(var\(--fd-blur/.test(fCss));
check('去掉背景根裁剪：盖子底与背板底完全对齐（255.5，不探出）', /\.fd-clip\s*\{[^}]*clip-path:\s*none/.test(fCss) && /\.fd-flap-clip\s*\{[^}]*margin:\s*-120\.5px 0 0 -160\.5px/.test(fCss) && !/outline:\s*1px/.test(fCss));
check('层级：照片卡 z1 → 磨砂前袋 z2，无矮前唇', /\.fd-cards\s*\{[^}]*z-index:\s*1/.test(fCss) && /\.fd-flap-clip\s*\{[^}]*z-index:\s*2/.test(fCss) && !/\.fd-lip/.test(fCss + fTpl) && /<span class="fd-flap-blur"><\/span>/.test(fTpl));
check('深色壳 #26262a + 柔和暗投影（无白边/外发光）', /:is\(html\.theme-dark, \[data-theme=dark\]\) \.fd-back\s*\{[^}]*background:\s*#26262a/.test(fCss) && /0 18px 36px -18px rgba\(0, 0, 0, 0\.6\)/.test(fCss) && !/inset 0 0 6px 2px rgba\(255, 255, 255/.test(fCss));
check('深色前袋沿用官方 #292929/.25 + #979797（无单独覆盖）', !/:is\(html\.theme-dark, \[data-theme=dark\]\) \.fd-flap-fill/.test(fCss) && /\.fd-flap-fill\s*\{[^}]*fill:\s*#292929[^}]*fill-opacity:\s*0\.25/.test(fCss) && /\.fd-flap-stroke\s*\{[^}]*stroke:\s*#979797/.test(fCss));
check('深色上沿 sheen 减弱（×0.35）', /calc\(var\(--fd-sheen, 0\.2\) \* 0\.35\)/.test(fCss));
check('三张卡用真实缩略图（object-fit cover / 圆角 8 / 失败回退）', /thumbs: \{ type: Array/.test(FOLDER) && /class="fd-card-img"/.test(fTpl) && /object-fit:\s*cover/.test(fCss) && /border-radius:\s*8px/.test(fCss) && /@error="onImageError\(cardImage\(i\)\)"/.test(fTpl) && /<svg v-else width="164" height="214"/.test(fTpl) && /const cardImage = i =>/.test(FOLDER));
check('前袋 perspective 800 + rest rotateX(-15) scaleY(.9) / hover(-45) scaleY(1) + bottom center', /perspective:\s*800px/.test(fCss)
    && /transform:\s*rotateX\(-15deg\) scaleY\(0\.9\)/.test(fCss)
    && /\.fd-flap\s*\{[^}]*transform-origin:\s*bottom center/.test(fCss)
    && /:hover \.fd-flap\s*\{\s*transform:\s*rotateX\(-45deg\) scaleY\(1\)/.test(fCss));
check('三张白卡：SVG 164×214 + 三组静止位/旋转', (fTpl.match(/width="164" height="214"/g) || []).length === 1
    && /v-for="i in 3"/.test(fTpl)
    && /\.fd-card\.c1\s*\{[^}]*--x:\s*40px;[^}]*--y:\s*-10px;[^}]*--r:\s*10deg/.test(fCss)
    && /\.fd-card\.c2\s*\{[^}]*--x:\s*3px;[^}]*--y:\s*-20px;[^}]*--r:\s*2deg/.test(fCss)
    && /\.fd-card\.c3\s*\{[^}]*--x:\s*-40px;[^}]*--y:\s*-22px;[^}]*--r:\s*-5deg/.test(fCss));
check('白卡形状/描边/线条色（#F1F1F1 / #E0E0E0 / #D4D4D4）', /fill="#F1F1F1"/.test(fTpl) && /stroke="#E0E0E0"/.test(fTpl) && /fill="#D4D4D4"/.test(fTpl)
    && /rx="19\.5"/.test(fTpl) && /134\.84/.test(fTpl) && /64\.5183/.test(fTpl));
check('hover 终值 y -30/-35/-44、rotate 14/-1/-9、延迟 120/60/0', /:hover \.fd-card\.c1\s*\{[^}]*--y:\s*-30px;[^}]*--r:\s*14deg;[^}]*--fd-delay:\s*120ms/.test(fCss)
    && /:hover \.fd-card\.c2\s*\{[^}]*--y:\s*-35px;[^}]*--r:\s*-1deg;[^}]*--fd-delay:\s*60ms/.test(fCss)
    && /:hover \.fd-card\.c3\s*\{[^}]*--y:\s*-44px;[^}]*--r:\s*-9deg;[^}]*--fd-delay:\s*0ms/.test(fCss));
check('近 spring 曲线 480ms + reduced-motion 关闭', /transition:\s*transform 480ms cubic-bezier\(0\.22,\s*1\.2,\s*0\.36,\s*1\)/.test(fCss)
    && /prefers-reduced-motion: reduce/.test(fCss) && /\.fd-card,\s*\.fd-flap\s*\{\s*transition:\s*none/.test(fCss));
check('卡片名 / meta：N 个画布 · 更新于', /13px\/18px/.test(fCss) && /\{\{ count \}\} 个画布 · 更新于 \{\{ timeText \}\}/.test(fTpl) && /11px\/16px/.test(fCss));
check('旧的 mini / 点阵 / 计数胶囊已删除', !/\.fd-mini/.test(fCss) && !/\.fd-dots/.test(fCss) && !/\.fd-count/.test(fCss) && !/slice\(0, 3\)/.test(FOLDER));
check('菜单打开 / 重命名 / 删除', /打开<\/button>/.test(fTpl) && /重命名/.test(fTpl) && /删除/.test(fTpl));
check('批量管理态隐藏菜单', /v-if="!manage" class="cl-more-wrap"/.test(fTpl));
check('文件夹卡管理态有同款勾选圈（20px / 10,10 / 选中实心）', /picked: \{ type: Boolean/.test(FOLDER) && /v-if="manage" class="fd-ck"/.test(fTpl) && /\.fd-ck\s*\{[^}]*left:\s*10px[^}]*top:\s*10px[^}]*width:\s*20px[^}]*height:\s*20px/.test(fCss) && /\.fd-ck\.on\s*\{[^}]*background:\s*var\(--accent\)/.test(fCss));
check('文件夹卡管理态点击只勾选不进入（父级 tapFolder）', /@tap="tapFolder\(f\)"/.test(tpl) && /function tapFolder\(f\) \{ if \(manage\.value\) togglePick\(folderKey\(f\.id\)\); else openFolder\(f\); \}/.test(SRC));
check('选择集用 f:/c: 前缀，全选同时覆盖文件夹与画布', /const folderKey = id => 'f:' \+ id/.test(SRC) && /const canvasKey = id => 'c:' \+ id/.test(SRC) && /shownFolders\.value\.every\(f => picked\.value\.has\(folderKey\(f\.id\)\)\)/.test(SRC) && /\.\.\.shownFolders\.value\.map\(f => folderKey\(f\.id\)\)/.test(SRC) && /\.\.\.shown\.value\.map\(c => canvasKey\(c\.id\)\)/.test(SRC));
check('批量删除：文件夹走 canvas-folders DELETE（读 moved），画布走 canvases DELETE + loadAll', /function deleteFolder\(id\)[\s\S]*?\/api\/canvas-folders\//.test(SRC) && /Number\(d\.moved\)/.test(SRC) && /function deleteCanvas\(id\)[\s\S]*?\/api\/canvases\//.test(SRC) && /await loadAll\(\)/.test(SRC) && /30 天内可以恢复/.test(SRC));
check('批量删除确认文案分别说明文件夹（画布回根目录）与画布（回收站）', /将删除 ' \+ nf \+ ' 个文件夹（里面 ' \+ movedPreview \+ ' 个画布回到根目录）和 ' \+ nc \+ ' 个画布（进回收站，30 天内可恢复）。/.test(SRC));
check('批量条全选禁用于无文件夹且无画布', /:disabled="!shownFolders\.length && !shown\.length"/.test(tpl));
check('管理态文件夹卡仍显示名称 / meta / 计数', /class="cl-body"/.test(fTpl) && /\{\{ count \}\} 个画布 · 更新于/.test(fTpl) && /<div v-else class="cl-title">/.test(fTpl));
check('inline 重命名：Enter / Esc / blur', /keydown\.enter/.test(fTpl) && /keydown\.esc/.test(fTpl) && /@blur="emit\('commit-rename'\)"/.test(fTpl));
check('focus-visible 不用矩形描边（outline:none + 剪影柔光 + 标题加重）', /\.fd:focus-visible\s*\{\s*outline:\s*none/.test(fCss) && /\.fd:focus-visible \.fd-back\s*\{[^}]*0 0 18px/.test(fCss) && /\.fd:focus-visible ~ \.cl-body \.cl-title span\s*\{\s*font-weight:\s*600/.test(fCss));
check('新样式没有 1px CSS 边框 / inset 1px 描边', !/border\s*:\s*1px/.test(fCss) && !/inset\s+0\s+0\s+0\s+1px/.test(fCss));

// [5] 构建产物与源码同步
console.log('[5] static/v2 构建产物');
const v2Index = fs.readFileSync(path.join(ROOT, 'static/v2/index.html'), 'utf8');
const cssPath = readAsset(v2Index, 'css');
const jsPath = readAsset(v2Index, 'js');
check('index.html 引用当前 CSS / JS 且文件存在', !!cssPath && !!jsPath && fs.existsSync(cssPath) && fs.existsSync(jsPath));
const builtCss = cssPath ? fs.readFileSync(cssPath, 'utf8') : '';
const builtJs = jsPath ? fs.readFileSync(jsPath, 'utf8') : '';
check('构建 CSS 有 .cl-grid + 232px 列宽', /\.cl-grid\[[^\]]+\]\{[^}]*grid-template-columns:repeat\(auto-fill,minmax\(232px,1fr\)\)/.test(builtCss));
check('构建 CSS 有文件夹卡 .cl-folder / .fd-flap / .fd-art / 16:10 槽', /\.cl-folder\[[^\]]+\]/.test(builtCss) && /\.fd-flap\[[^\]]+\]/.test(builtCss) && /\.fd-art\[[^\]]+\]\{[^}]*bottom:0/.test(builtCss) && /aspect-ratio:16 \/ 10/.test(builtCss));
const builtInRule = (builtCss.match(/\.cl-in\[[^\]]+\]\{[^}]*\}/) || [''])[0];
check('构建 .cl-in 与源码宽度/内边距一致', /width:calc\(100% - var\(--page-gutter\) \* 2\)/.test(builtInRule) && /padding:calc\(var\(--tbh, 0px\) \+ 40px\) 0 96px/.test(builtInRule));
const builtClRule = (builtCss.match(/\.cl\[[^\]]+\]\{[^}]*\}/) || [''])[0];
check('构建 .cl 滚动容器与源码一致', /position:absolute/.test(builtClRule) && /inset:0/.test(builtClRule) && /overflow-y:auto/.test(builtClRule) && /overflow-x:hidden/.test(builtClRule));
check('构建 CSS 有工具条分组 .cl-tools / 搜索可收缩', /\.cl-tools\[[^\]]+\]\{[^}]*flex-wrap:nowrap/.test(builtCss) && /\.cl-search\[[^\]]+\]\{[^}]*flex:0 1 240px/.test(builtCss));
check('构建 CSS 有前袋 backdrop blur，且无白色壳内高光', /backdrop-filter:blur\(var\(--fd-blur/.test(builtCss) && !/inset 0 0 6px 2px #ffffff|inset 0 0 6px 2px rgba\(255, 255, 255/.test(builtCss));
check('构建产物无旧 .cl-hero / .cl-carousel / .cl-slide', !/\bcl-(hero|carousel|slide)\b/.test(builtCss + '\n' + builtJs));
check('构建 JS 有标题 / 工具条 / 文件夹文案', /项目/.test(builtJs) && /批量管理/.test(builtJs) && /这个文件夹还是空的/.test(builtJs) && /移动到文件夹/.test(builtJs) && /新建文件夹/.test(builtJs));
check('构建 JS 不再渲染旧计数胶囊', !/fd-count/.test(builtCss + '\n' + builtJs));

// [6] 拖到文件夹
console.log('[6] 拖到文件夹（Pointer Events）');
check('画布卡可拖（仅根目录）：pointerdown + 6px 阈值 + 重命名/菜单排除', /@pointerdown="onCardPointerDown\(\$event, c\)"/.test(tpl) && /const DRAG_THRESHOLD = 6/.test(SRC) && /if \(rename\.value \|\| activeFolder\.value \|\| e\.button !== 0\) return/.test(SRC) && /closest\('\.cl-more-wrap, \.nv-menu, \.cl-rename, input/.test(SRC));
check('拖动浮层：缩略图 + 标题 + transform 跟手 + body.is-dragging', /cl-drag-ghost/.test(tpl) && /dragThumb/.test(tpl) && /translate3d/.test(SRC) && /document\.body\.classList\.add\('is-dragging'\)/.test(SRC) && /:global\(body\.is-dragging\)/.test(css));
check('根目录文件夹卡投放：drop-target + data-folder-id', /:drop-target="dropFolderId === f\.id"/.test(tpl) && /:data-folder-id="f\.id"/.test(tpl) && /dropTarget: \{ type: Boolean/.test(FOLDER) && /\.cl-folder\.drop-target \.fd-art/.test(fCss));
check('文件夹内部不可拖；托盘/反向拖动状态与模板死代码已清', !/(dragInside|dropBarId|dragOtherFolders|cl-drop-tray|cl-tray|cl-drop|data-drop-id)/.test(SRC + '\n' + tpl + '\n' + css));
check('松手走 POST folder，成功带 5 秒撤销，失败 toast', /async function moveByDrag/.test(SRC) && /assignFolder\(c\.id, folderId \|\| ''\)/.test(SRC) && /showUndoPill/.test(SRC) && /5000/.test(SRC) && /已移动到「/.test(SRC) && /移动失败，请稍后重试/.test(SRC));
check('Esc / pointercancel / pointerleave 收尾 + 抑制一次 click', /onDragKey/.test(SRC) && /pointercancel/.test(SRC) && /pointerleave/.test(SRC) && /swallowNextClick/.test(SRC) && /addEventListener\('click', swallowClickHandler, true\)/.test(SRC));
check('批量拖动：仅已选画布起拖，选中文件夹不参与', /if \(manage\.value\) \{\s*if \(!picked\.value\.has\(canvasKey\(c\.id\)\)\) return;\s*const batch = pickedCanvases\.value\.slice\(\)/.test(SRC) && /const pickedCanvases = computed\(\(\) => canvases\.value\.filter\(c => picked\.value\.has\(canvasKey\(c\.id\)\)\)\)/.test(SRC));
check('批量拖动浮层：堆叠缩略图 + 「N 个画布」', /dragBatchCount/.test(SRC) && /dragBatchThumbs/.test(tpl) && /cl-drag-ghost-batch/.test(tpl) && /cl-drag-ghost-count/.test(tpl) && /个画布/.test(tpl));
check('批量松手逐张 POST + allSettled + 成功/失败汇总 + 清空选择 + loadAll', /async function moveBatchCanvases/.test(SRC) && /Promise\.allSettled\(list\.map\(c => assignFolder\(c\.id, to\)\)\)/.test(SRC) && /已移动 ' \+ ok \+ ' 个画布到/.test(SRC) && /张画布移动失败/.test(SRC) && /picked\.value = new Set\(\)/.test(SRC) && /await loadAll\(\)/.test(SRC));
check('批量条「移动到文件夹」菜单 + 新建文件夹… + 仅选中画布可用', /class="cl-batchmove"/.test(tpl) && /:disabled="!pickedCanvases\.length"/.test(tpl) && /moveBatchCanvases\(f\.id\)/.test(tpl) && /createFolderAndMoveBatch/.test(tpl) && /新建文件夹…/.test(tpl));
check('文件夹内部不启用拖动；文件夹卡本身没有 pointerdown；reduced-motion 保留功能', /if \(rename\.value \|\| activeFolder\.value \|\| e\.button !== 0\) return/.test(SRC) && !/onCardPointerDown/.test(FOLDER) && /prefers-reduced-motion/.test(SRC) && /prefers-reduced-motion: reduce/.test(css));
check('构建产物含拖动浮层 / 批量浮层 / 高亮 / 批量菜单，且无托盘/反向拖动', /cl-drag-ghost/.test(builtCss) && /cl-drag-ghost-batch/.test(builtCss) && /cl-batchmove/.test(builtCss) && /drop-target/.test(builtCss) && /is-dragging/.test(builtCss) && !/cl-drop-tray/.test(builtCss) && !/dragInside|dropBarId/.test(builtJs));

// [7] 基线维护
console.log('[7] 基线：本测试不在 known-failures，旧文件名已退役');
const known = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/known-failures.json'), 'utf8'));
const knownFiles = (known.failures || []).map(item => item.file);
check('本测试不在 known-failures 基线', !knownFiles.includes('test_canvas_list_layout.js'));
check('旧 carousel 测试不在基线、文件也已退役', !knownFiles.includes('test_canvas_carousel_layout.js') && !fs.existsSync(path.join(ROOT, 'tests/test_canvas_carousel_layout.js')));

console.log('画布列表文件夹布局：' + pass + ' 项通过' + (fail ? '，' + fail + ' 项失败' : ''));
if (fail) {
    console.error('画布列表文件夹布局：失败 ' + fail + ' 项');
    process.exit(1);
}
console.log('全部通过');
