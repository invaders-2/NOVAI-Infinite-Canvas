#!/usr/bin/env node
/*
 * 节点编辑器展开弹窗（canvas-next）静态验收。
 *   node tests/test_canvas_prompt_expand.js
 * 只读源码，不改任何文件。覆盖：展开壳复用 GenPanel / 独立 portal / 层级阶梯 /
 * 发送校验与自动收起 / 需要看画布的动作先收起 / 上传保持展开 / Esc 与遮罩优先级 /
 * 草稿写回与焦点归还 / 节点切换与删除退出 / 旧实现清理。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const UI = 'novai-canvas-ui/src/canvas/canvas-next/ui/';
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const panel = read(UI + 'GenPanel.tsx');
const preview = read(UI + 'PromptPreview.tsx');
const css = read(UI + 'prompt-preview.css');
const icon = read(UI + 'PromptPreviewIcon.tsx');
const editor = read(UI + 'PromptEditor.tsx');
const baseCss = read(UI + 'canvas-next.css');
const builtCss = read('static/novai-canvas/canvas.css');
const builtJs = read('static/novai-canvas/canvas.js');

let n = 0;
const ok = (cond, msg) => { n += 1; assert.ok(cond, msg); };
const section = (name) => console.log('\n── ' + name + ' ──');

section('1. 展开壳复用 GenPanel 同一份四类节点 UI，经 createPortal 挂 .cn-root');
ok(panel.includes('const [expanded, setExpanded] = useState(false)'), 'GenPanel 自己维护 expanded 状态');
ok(panel.includes('import { createPortal } from "react-dom"'), 'GenPanel 引入 createPortal');
ok(/const wrapPanel = \(ui: React\.ReactNode, video: boolean\) => \{/.test(panel), 'GenPanel 用 wrapPanel(ui, video) 统一包展开壳');
ok(panel.includes('if (!expanded) return ui;'), '未展开时仍渲染回原处（#gp 内）');
ok(panel.includes('document.querySelector(".cn-root")'), 'portal 宿主是 .cn-root');
ok(/return createPortal\(\s*<PromptExpandShell video=\{video\} camOpen=\{camOpen\} styleOpen=\{styleOpen\} onClose=\{closeExpanded\}>\{ui\}<\/PromptExpandShell>,\s*host,?\s*\)/.test(panel), 'expanded 时 createPortal(<PromptExpandShell onClose={closeExpanded}>{ui}</PromptExpandShell>, host)');
ok(panel.includes('onClose={closeExpanded}'), '展开壳关闭回调是 closeExpanded');
ok((panel.match(/return wrapPanel\(<>/g) || []).length === 2, 'GenPanel 两条分支（video / 非 video）都 return wrapPanel(<>…');
ok(panel.includes('</>, true);') && panel.includes('</>, false);'), 'video 分支传 true、非 video 分支传 false');
ok((panel.match(/<div className="gp-mid">/g) || []).length === 2, '两条分支都有自己的 gp-mid 中间区');
ok((panel.match(/tables\.length \? <BatchPanel node=\{node\} \/> : null/g) || []).length === 2, '两条分支都在 gp-mid 里渲染 BatchPanel');
ok((panel.match(/<PromptEditor ref=\{edRef\}/g) || []).length === 2, '两条分支都复用同一个 PromptEditor');
ok(!preview.includes('PromptEditor'), 'PromptPreview.tsx 不自己渲染 PromptEditor');
ok(!preview.includes('openModal') && !preview.includes('ModalHead'), 'PromptPreview.tsx 不再用 openModal / ModalHead 做展开层');
ok(!panel.includes('openPromptPreview') && !preview.includes('openPromptPreview'), '旧的 openPromptPreview 入口已删除');
ok(panel.includes('import { PromptCollapseIcon, PromptFullscreenIcon } from "./PromptPreviewIcon"'), 'GenPanel 引入新的展开 / 收起图标');

section('2. 独立 .gp-exp-bg portal 容器与 dialog 语义');
ok(preview.includes('export function PromptExpandShell'), 'PromptPreview.tsx 导出 PromptExpandShell');
ok(preview.includes('className="gp-exp-bg"') && preview.includes('data-gp-expanded="1"'), '外层 .gp-exp-bg 带 data-gp-expanded=1');
ok(preview.includes('className={"gp-exp-panel" + (video ? " gp-video" : "")}'), '内层 .gp-exp-panel，video 追加 .gp-video');
ok(/role="dialog" aria-modal="true" aria-label="展开节点编辑器"/.test(preview), 'role=dialog aria-modal=true aria-label=展开节点编辑器');
ok(!preview.includes('<ModalHead') && !preview.includes('openModal'), '展开层完全不占用全局 openModal / #modal 槽位');
ok(!preview.includes('pvPrompt') && !preview.includes('pv-ttl') && !preview.includes('pv-body'), 'PromptPreview 没有旧「提示词」标题栏标识');
ok(!builtCss.includes('pv-ttl') && !builtCss.includes('pv-body') && !builtJs.includes('pvPrompt'), '打包产物里也没有旧 pv 标题栏 / pvPrompt 残留');

section('3. z-index 阶梯与 :has 规则');
ok(/\.cn-root \.gp-exp-bg\{[^}]*z-index:66/.test(css), '.gp-exp-bg z-index 66');
ok(css.includes('.cn-root:has(.gp-exp-bg) #pop{z-index:68}'), ':has(.gp-exp-bg) #pop 抬到 68');
ok(css.includes('.cn-root:has(.gp-exp-bg) .pm-menu{z-index:68}'), '.pm-menu 在展开态是 68');
ok(css.includes('.cn-root:has(.gp-exp-bg) .model-flyout.model-flyout-portal{z-index:69}'), '.model-flyout-portal 在展开态是 69');
ok(css.includes('.cn-root:has(.gp-exp-bg) .pm-prev{z-index:69}'), '.pm-prev 在展开态是 69');
ok(/\.cn-root \.modal-bg\{[^}]*z-index:70/.test(baseCss), '#modal 基础层级保持 70 未改');
ok(!css.includes(':has(#modal)') && !baseCss.includes(':has(#modal)'), '旧的 :has(#modal) 抬层规则不存在');
ok(!/z-index:\s*(96|97)\b/.test(css) && !/z-index:\s*(96|97)\b/.test(baseCss), '旧 96 / 97 抬层数字不再出现');
ok(/\.cn-root:has\(\.gp-exp-bg\) #gp \{ visibility: hidden; pointer-events: none; \}/.test(css), '展开时原 #gp visibility hidden + pointer-events none');
ok(css.includes('.cn-root #gp>.gp-mid{display:contents}'), '未展开时 gp-mid 不产生盒子（display:contents）');
ok(css.includes('.cn-root .gp-exp-panel>.gp-mid{display:block;flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain}'), '展开时 gp-mid 独立纵向滚动');
ok(/\.cn-root \.gp-exp-panel\{[^}]*width:min\(1120px,calc\(100vw - 48px\)\);height:min\(80vh,880px\)[^}]*border:0[^}]*backdrop-filter:var\(--glass-blur\)[^}]*box-shadow:var\(--glass-shadow\)/.test(css), '面板 1120 宽 / 80vh 高、无边框、磨砂玻璃');
ok(builtCss.includes('gp-exp-bg') && builtCss.includes('gp-exp-panel') && builtCss.includes('z-index:66'), '最新打包产物 static/novai-canvas/canvas.css 已包含展开层样式');

section('4. 发送校验与真正 runNode 前自动 closeExpanded');
const sendStart = panel.indexOf('const send = () => {');
const runAt = panel.indexOf('runNode(store, node.id, runOpts)', sendStart);
const sendSrc = panel.slice(sendStart, runAt);
ok(sendStart > 0 && runAt > sendStart, '找到 send 函数与 runNode 调用');
ok(sendSrc.includes('if (kind === "video" && !draft.trim() && !tables.length && !promptOnlyModel(m)) { store.toast("视频需要一句提示词"); return; }'), '保留 video 无提示词校验（toast + return，未收起）');
ok(sendSrc.includes('if (cloudBlockReason) { store.toast(cloudBlockReason); return; }'), '保留 cloudBlockReason 校验（toast + return）');
ok(sendSrc.includes('commitPrompt(draft);'), '发送前写回草稿');
ok(sendSrc.includes('if (beforeSend && !beforeSend()) return;'), '保留 beforeSend 校验');
ok(sendSrc.includes('if (segRetakeOf(node) && !segRetakeReady(store, node.id)) return;'), '保留 segRetakeReady 校验');
const closeAt = sendSrc.indexOf('if (expanded) closeExpanded();');
ok(closeAt > sendSrc.indexOf('segRetakeReady'), 'closeExpanded 在全部校验之后');
ok(closeAt > 0 && closeAt < sendSrc.length && runAt > sendStart, 'closeExpanded 在真正 runNode 之前自动触发');
const sendCloseOnly = (sendSrc.match(/closeExpanded\(\)/g) || []).length;
ok(sendCloseOnly === 1, 'send 里只有校验通过后这一处 closeExpanded');

section('5. 需要画布 / 侧栏 / 选图的入口先自动收起；上传保持展开；预设先 commitPrompt');
ok((panel.match(/if \(expanded\) closeExpanded\(\);/g) || []).length >= 12, '至少 12 处入口先收起展开层');
const pickBtn = panel.split('\n').filter((l) => l.includes('data-p="pick"'));
ok(pickBtn.length === 1 && pickBtn[0].includes('if (expanded) closeExpanded();'), '图片 / 文本顶部吸管 pick 先 closeExpanded');
const vpickBtn = panel.split('\n').filter((l) => l.includes('data-p="vpick"'));
ok(vpickBtn.length === 1 && vpickBtn[0].includes('if (expanded) closeExpanded();'), '视频顶部吸管 vpick 先 closeExpanded');
const chooseCanvas = panel.split('\n').filter((l) => l.includes('从画布选择'));
ok(chooseCanvas.length >= 2 && chooseCanvas.every((l) => l.includes('if (expanded) closeExpanded();')), 'addin 菜单「从画布选择」和吸管一样先 closeExpanded');
const libLines = panel.split('\n').filter((l) => l.includes('从素材库选择'));
ok(libLines.length === 2 && libLines.every((l) => l.includes('if (expanded) closeExpanded();') && l.includes('drawer: "assets"')), '「从素材库选择」先收起再打开 assets 抽屉');
const locateLines = panel.split('\n').filter((l) => l.includes('在画布中定位'));
ok(locateLines.length >= 3 && locateLines.every((l) => l.includes('if (expanded) closeExpanded();')), '芯片菜单 / 首尾帧菜单的「在画布中定位」先收起');
ok(panel.includes('if (!x) { if (expanded) closeExpanded(); store.setUI({ pick: node.id });'), '视频空首 / 尾帧槽位先收起去选图');
const uploadLines = panel.split('\n').filter((l) => l.includes('上传图片') && l.includes('cn:upload'));
ok(uploadLines.length === 2, '图片 / 文本与视频 addin 菜单都有「上传图片」');
ok(uploadLines.every((l) => !l.includes('closeExpanded')), '「上传图片」菜单项不得 closeExpanded（保持展开）');
ok((panel.match(/commitPrompt\(draft\); togglePromptPresets\(ctl, node\.id, e\.currentTarget\);/g) || []).length === 2, '两条分支点预设前都先 commitPrompt(draft)');
ok((panel.match(/data-p="presets"/g) || []).length === 2, '图片 / 文本 .mic 与视频 .vp-audio 都有 data-p=presets');
ok((panel.match(/data-p="stop"/g) || []).length === 2 && (panel.match(/data-p="send"/g) || []).length === 2, 'run 为真时展开态（同一份 UI）渲染 data-p=stop，否则 data-p=send');
ok(panel.includes('data-p="vswap"') && panel.includes('data-fram={key}') && panel.includes('slot("first", "首帧", first)') && panel.includes('slot("last", "尾帧", last)'), '视频顶部有首帧 / 尾帧槽位与交换按钮');

section('6. Esc 与空白遮罩优先让位二级浮层；草稿 / 焦点 / 退出');
ok(preview.includes('if (e.key !== "Escape" || e.defaultPrevented) return;'), 'Esc 先看 defaultPrevented');
ok(preview.includes('document.querySelector(".cn-root .pm-menu") || !!document.querySelector(".cn-root .pm-prev.open")'), 'layerOpen 只认钉住的分组预览 .pm-prev.open（普通悬停卡不再拦 Esc / 遮罩）');
ok(!preview.includes('.cn-root .pm-prev")'), '不再裸查 .pm-prev（普通悬停预览卡 180ms 残留会误拦）');
ok(preview.split('if (layerOpen()) return;').length - 1 === 3, 'tryEscape / onKeyDown / onClick 都统一调用 layerOpen()');
ok(!preview.includes('popOpen() || modalOpen() || camOpen || styleOpen'), 'onKeyDown / onClick 不再残留手写的重复条件');
ok(preview.includes('document.addEventListener("pointerdown", onDown, true)'), 'mount 时就登记 document pointerdown capture 快照');
ok(preview.includes('if (e.target !== bgRef.current) { skipClickRef.current = false; return; }'), 'pointerdown 快照只在指到遮罩自身时生效');
ok(preview.includes('skipClickRef.current = layerOpen();'), '按下遮罩那一刻记录二级浮层是否还开着');
ok(preview.includes('if (e.target !== e.currentTarget) return;'), 'click 仅在 target===currentTarget（遮罩空白）时处理');
ok(preview.includes('if (skipClickRef.current) { skipClickRef.current = false; return; }'), 'overlay 先关 pop 后的那次 click 不连展开层一起收');
ok(preview.includes('document.addEventListener("keydown", onKey)'), '焦点不在编辑区时 document 上也能 Esc 收起');
ok(preview.includes('document.getElementById("gpPrompt")') && preview.includes('el.focus({ preventScroll: true })'), '展开后聚焦 #gpPrompt');
ok((panel.match(/onEscape=\{expanded \? closeExpanded : \(\) => store\.setUI\(\{ sel: new Set\(\), pick: null \}\)\}/g) || []).length === 2, 'PromptEditor 展开态 onEscape 走 closeExpanded（两条分支）');
ok((panel.match(/onLocate=\{expanded \? \(id\) => \{ closeExpanded\(\); ctl\.focusNode\(id\); \} : undefined\}/g) || []).length === 2, '两条分支展开态都透传 onLocate（先 closeExpanded 再 focusNode）');
ok(editor.includes('onLocate?: (id: string) => void'), 'PromptEditor 新增 onLocate prop');
ok(editor.includes('if (propsRef.current.onLocate) propsRef.current.onLocate(c.dataset.ref!); else ctl.focusNode(c.dataset.ref!);'), '双击 @ 胶囊优先走 onLocate');
const closeStart = panel.indexOf('const closeExpanded = () => {');
const closeEnd = panel.indexOf('};', closeStart);
const closeSrc = panel.slice(closeStart, closeEnd + 2);
const closeSteps = ['commitPrompt(draft)', 'closePop()', 'setCamOpen(false)', 'setStyleOpen(false)', 'setExpanded(false)'];
let prevAt = -1, ordered = closeStart > 0;
for (const step of closeSteps) { const at = closeSrc.indexOf(step); if (at < 0 || at <= prevAt) ordered = false; prevAt = at; }
ok(ordered, 'closeExpanded 顺序：commitPrompt(draft) → closePop() → 清 cam/style → setExpanded(false)');
ok(closeSrc.includes('requestAnimationFrame') && closeSrc.includes('expandBtnRef.current') && closeSrc.includes('btn.focus({ preventScroll: true })'), '主动收起后 rAF 把焦点还给展开按钮');
ok(/\.cn-root:has\(\.gp-exp-bg\) #pop\{z-index:68\}/.test(css), '展开态 #pop 位于遮罩之上');
ok(/useEffect\(\(\) => \{ setExpanded\(false\); \}, \[node\.id\]\)/.test(panel), '切换选中节点时自动退出展开态');
ok(panel.includes('if (!expanded || doc.nodes.some((n) => n.id === node.id)) return;'), '节点被删除 / 撤销时自动退出展开态');

section('7. 文件范围与旧实现清理');
ok(!panel.includes('openPromptPreview') && !preview.includes('openPromptPreview') && !editor.includes('openPromptPreview'), 'GenPanel / PromptPreview / PromptEditor 都没有 openPromptPreview');
for (const token of ['pvPrompt', 'pv-ttl', 'pv-body']) {
  ok(!preview.includes(token) && !panel.includes(token) && !editor.includes(token) && !css.includes(token), '旧标识 ' + token + ' 已不存在');
  ok(!builtJs.includes(token) && !builtCss.includes(token), '打包产物里也没有 ' + token);
}
ok(/export function PromptCollapseIcon\(\{ size = 16 \}/.test(icon) && /PromptCollapseIcon[\s\S]*currentColor/.test(icon), 'PromptCollapseIcon 存在，默认 size=16，用 currentColor');
ok((panel.match(/<PromptCollapseIcon size=\{16\} \/>/g) || []).length === 2, '两条分支展开态都显示 PromptCollapseIcon');
ok(icon.includes('M469.333333 853.333333v-256') && icon.includes('554.666667 170.666667z') && (icon.match(/<path /g) || []).length === 2, '收起图标已换成用户 2026-12-17 给的新 SVG path（viewBox 1024，单 path）');
ok(!icon.includes('M200 200L440 440') && !icon.includes('strokeWidth="84"'), '旧的两支箭头路径已移除');
ok(builtJs.includes('M469.333333 853.333333v-256'), '打包产物 canvas.js 已含新收起图标 path');
ok((panel.match(/aria-label="收起节点编辑器"/g) || []).length === 2 && (panel.match(/aria-label="展开节点编辑器"/g) || []).length === 2, '展开态按钮 aria-label=收起节点编辑器、未展开=展开节点编辑器');
ok(editor.includes('onLocate?: (id: string) => void'), 'PromptEditor 暴露 onLocate');
ok(builtJs.includes('gp-exp-bg') && builtJs.includes('PromptExpandShell'.slice(0, 4)) && builtJs.includes('gp-exp-panel'), '打包产物 canvas.js 已是最新（含 gp-exp-bg / gp-exp-panel）');

section('8. 统一 24/20 展开态网格：顶栏 / 正文 / 提示 · 批量 / 底栏同一条 24px 左缘');
ok(/\.cn-root \.gp-exp-panel\{--exp-px:24px;--exp-py:20px;/.test(css), '展开面板定义 --exp-px:24px / --exp-py:20px 网格变量');
ok(/@media \(max-width:720px\)\{[\s\S]*?\.cn-root \.gp-exp-panel\{--exp-px:16px;--exp-py:16px;/.test(css), '≤720px 窄屏把网格收窄为 16px / 16px');
ok(css.includes('.cn-root .gp-exp-panel.gp-video{padding:0}'), '展开态 gp-video 面板 padding:0（取消未展开共用的 10px）');
ok(css.includes('.cn-root .gp-exp-panel>.gp-in,.cn-root .gp-exp-panel>.vp-top{position:relative;z-index:2;gap:8px;padding:var(--exp-py) 108px 14px var(--exp-px)}'), '顶部 gp-in / vp-top 统一 padding（右 108 留给工具组）+ gap 8 + z-index 2');
ok(css.includes('.cn-root .gp-exp-panel .pm-ed{flex:1 0 auto;min-height:0;padding:4px var(--exp-px) 16px;') && css.includes('.cn-root .gp-exp-panel #gpPrompt.pm-ed{flex:1 0 auto;min-height:0;padding:4px var(--exp-px) 16px;'), '编辑器中段（含 #gpPrompt / .vp-prompt）统一 4px var(--exp-px) 16px');
ok(css.includes('.cn-root .gp-exp-panel .gp-mid>.gp-note,') && css.includes('.cn-root .gp-exp-panel .gp-mid>.gp-warn,') && css.includes('.cn-root .gp-exp-panel .gp-mid>.gp-batch{margin-left:var(--exp-px);margin-right:var(--exp-px)}'), 'gp-mid 直接子卡 gp-note / gp-warn / gp-batch 左右齐边');
ok(css.includes('.cn-root .gp-exp-panel>.gp-foot,.cn-root .gp-exp-panel>.vp-foot{padding:12px var(--exp-px) var(--exp-py)}'), '底栏 gp-foot / vp-foot 统一 12px var(--exp-px) var(--exp-py)');
ok(!css.includes('.closing') && !css.includes('fadeOut'), '删掉了从未挂类的 .closing 死 CSS（含 dlgOut / fadeOut）');

section('9. 展开态右上角「复制」+「收起」工具组');
ok((panel.match(/data-p="copy-prompt"/g) || []).length === 2, '两条分支（video / 非 video）都渲染 data-p=copy-prompt 复制按钮');
ok((panel.match(/expanded \? \(\s*<div className="gp-exp-tools">/g) || []).length === 2, '复制按钮只在 expanded 的 .gp-exp-tools 里渲染（未展开不渲染）');
ok((panel.match(/className="pv-open tipB" data-p="copy-prompt"/g) || []).length === 2, '复制按钮复用 .pv-open 无框样式且用 tipB 向下');
ok((panel.match(/\{copiedPrompt \? <Icon name="check" size="s" \/> : <Icon name="copy" size="s" \/>\}/g) || []).length === 2, '复制默认线性 copy 图标、成功后短暂切 check 图标');
ok(css.includes('.cn-root .gp-exp-tools{position:absolute;top:var(--exp-py);right:var(--exp-px);display:flex;align-items:center;gap:8px}'), '展开态右上角 .gp-exp-tools 水平按钮组（top/right 用网格变量）');
ok(css.includes('.cn-root .gp-exp-tools .pv-open[data-tip]:after{left:auto;right:0;transform:none}'), '工具组两颗按钮的 tooltip 伪元素靠右对齐');
ok(/import \{[^}]*plainPrompt[^}]*\} from "\.\.\/mentions"/.test(panel), 'GenPanel 从 mentions 导入 plainPrompt');
ok(panel.includes('navigator.clipboard.writeText(plainPrompt(draft, doc))'), '复制内容用 plainPrompt(draft, doc) 把 @{id} 还原为 @节点名');
ok(panel.includes('if (!draft.trim()) { store.toast("提示词为空，暂无可复制内容"); return; }'), '空提示词不写剪贴板，toast「提示词为空，暂无可复制内容」');
ok(panel.includes('store.toast("已复制提示词")') && panel.includes('catch { store.toast("剪贴板不可用"); }'), '复制成功 toast 已复制提示词；剪贴板异常 toast 剪贴板不可用');
ok(panel.includes('window.setTimeout(() => setCopiedPrompt(false), 1500)'), '复制成功后 1.5s 自动把 check 切回复原');

section('10. 展开态底栏放大（36px 圆钮）与视频 / 音频参数同步');
ok(css.includes('.cn-root .gp-exp-panel .gp-line{font-size:13.5px;gap:4px}'), '图片 / 文本 gp-line 13.5px / gap 4');
ok(css.includes('.cn-root .gp-exp-panel .gp-seg{font-size:13.5px;padding:4px 6px;border-radius:7px}'), 'gp-seg 13.5px / 4px 6px / 7px');
ok(css.includes('.cn-root .gp-exp-panel .gp-seg.model{padding-left:0;font-weight:500}'), '第一颗 gp-seg.model 左侧去内边距，左缘与 24px 基准线齐平');
ok(css.includes('.cn-root .gp-exp-panel .gp-bar{height:14px;margin:0 8px}') && css.includes('.cn-root .gp-exp-panel .gp-dot{margin:0 3px}'), 'gp-bar / gp-dot 间距同步放大');
ok(css.includes('.cn-root .gp-exp-panel .gp-chip{height:28px;padding:0 10px;font-size:13px}'), 'gp-chip 28px / 0 10px / 13px');
ok(css.includes('.cn-root .gp-exp-panel .gp-act{gap:10px;margin-left:12px}'), 'gp-act gap 10 / margin-left 12');
ok(/\.cn-root \.gp-exp-panel \.gp-act \.mic,\n\.cn-root \.gp-exp-panel \.gp-act \.send\{width:36px;height:36px;min-width:36px;min-height:36px\}/.test(css), '图片 / 文本 / 音频的 .mic 与 .send 放大到 36×36');
ok(css.includes('.cn-root .gp-exp-panel .gp-act .mic svg{width:16px;height:16px}'), '展开态 .mic 内图标 16px（覆盖 OptimizeButton 的 14px）');
ok(css.includes('.cn-root .gp-exp-panel .gp-opts .pill{height:34px;padding:0 10px;font-size:13.5px;gap:6px;border-radius:9px}') && css.includes('.cn-root .gp-exp-panel .vline{height:16px;margin:0 4px}'), '音频 .pill 34px / 13.5px 与 vline 16px 同步');
ok(css.includes('.cn-root .gp-exp-panel .vp-foot{gap:10px}') && css.includes('.cn-root .gp-exp-panel .vp-model{font-size:13.5px;max-width:260px}'), '视频 vp-foot gap 10 / vp-model 13.5px / max-width 260px');
ok(css.includes('.cn-root .gp-exp-panel .vp-between{height:14px;margin:0 4px}') && css.includes('.cn-root .gp-exp-panel .vp-vals{font-size:13.5px;gap:5px;padding:4px 6px;border-radius:7px}') && css.includes('.cn-root .gp-exp-panel .vp-times{font-size:13.5px;padding:4px 8px;border-radius:7px}'), 'vp-between / vp-vals / vp-times 同步放大');
ok(css.includes('.cn-root .gp-exp-panel .vp-audio,') && css.includes('.cn-root .gp-exp-panel .vp-send{width:36px;height:36px;min-width:36px;min-height:36px}') && css.includes('.cn-root .gp-exp-panel .vp-audio>svg{width:16px;height:16px}'), '视频 vp-audio / vp-send 36×36（vp-audio 内图标 16px）');
ok((panel.match(/<AiContentGeneratorIcon size=\{expanded \? 16 : 14\} \/>/g) || []).length === 2 && (panel.match(/<AnimatedSendIcon size=\{expanded \? 17 : 16\} \/>/g) || []).length === 2, '展开态 AiContentGeneratorIcon 16px / AnimatedSendIcon 17px，未展开保持 14 / 16');


section('11. 顶栏气泡方向防裁切（第三轮）');
const toolsBlocks = panel.match(/<div className="gp-exp-tools">[\s\S]*?<\/div>/g) || [];
ok(toolsBlocks.length === 2 && toolsBlocks.every((b) => !b.includes('tipT') && (b.match(/tipB/g) || []).length >= 2), '展开态两块 .gp-exp-tools 的复制 / 收起按钮都用 tipB（向下，与视频分支一致）');
ok((panel.match(/className="pv-open tipB" data-p="copy-prompt"/g) || []).length === 2, '两条分支的复制按钮都是 pv-open tipB');
ok((panel.match(/className="pv-open tipB" data-p="preview"/g) || []).length === 3 && (panel.match(/className="pv-open tipT" data-p="preview"/g) || []).length === 1, '展开态三颗收起按钮都 tipB；仅剩一颗未展开 tipT 展开按钮');
ok((panel.split('\n').find((l) => l.includes('className="pv-open tipT" data-p="preview"')) || '').includes('data-tip="展开节点编辑器"'), '未展开态那颗 tipT 展开按钮保持不动');
ok(css.includes('.cn-root .gp-exp-panel>.gp-in,.cn-root .gp-exp-panel>.vp-top{position:relative;z-index:2;gap:8px;padding:var(--exp-py) 108px 14px var(--exp-px)}'), '展开态顶栏 gp-in / vp-top 增加 z-index:2，避免向下气泡被 .gp-mid 压住');
ok(css.includes('.cn-root .gp-exp-panel>.gp-in .tipT[data-tip]:after{top:calc(100% + 8px);bottom:auto}'), '展开态 .gp-in 内所有 tipT 气泡统一向下（top calc(100%+8px) / bottom auto）');
ok(css.includes('.cn-root .gp-exp-panel>.gp-in>[data-p="pick"][data-tip]:after,') && css.includes('.cn-root .gp-exp-panel>.vp-top>[data-p="vpick"][data-tip]:after{left:0;transform:none}'), '展开态最左吸管 pick / vpick 气泡 left:0 / transform:none 左对齐，不向左溢出面板');

section('12. 视频未展开态「展开节点编辑器」固定顶栏右上角');
ok(css.includes('.cn-root .vp-top>.pv-open{align-self:flex-start;margin:-4px -4px 0 auto;flex:0 0 auto}'), '视频未展开态的 .vp-top>.pv-open 用 margin-left:auto 贴右上角（复用 -4px 贴角）');
ok(!css.includes('.cn-root .vp-top .pv-open{'), '不用后代选择器：只作用于 .vp-top 的直接子按钮，不误伤展开态 .gp-exp-tools 里的复制 / 收起');
const vidBranch = panel.slice(panel.indexOf('if (kind === "video") {'), panel.indexOf('const pill = (k: string'));
const vTop = vidBranch.slice(vidBranch.indexOf('<div className="vp-top">'), vidBranch.indexOf('<div className="gp-mid">'));
ok(vTop.indexOf('data-p="object-replace"') >= 0 && vTop.indexOf('data-p="object-replace"') < vTop.indexOf('{peekView}') && vTop.indexOf('{peekView}') < vTop.indexOf('{expanded ? ('), '视频顶栏顺序：+ 号 → 对象替换 → peek → expanded 条件（展开按钮在行末）');
ok(/\)\}\s*<\/div>\s*$/.test(vTop), '视频顶栏以 expanded 条件收尾：展开按钮之后不再有流内按钮，固定在最右');

section('13. 视频顶栏缩略图条：10 张全图 + 第 11 张半张渐隐 + 横向滚动');
ok(panel.includes('className={"vp-strip" + (hasLast ? " has-swap" : "") + (stripFade.left ? " is-fade-left" : "") + (stripFade.right ? " is-fade-right" : "")}') && panel.includes('ref={stripRef}') && panel.includes('onScroll={syncStripFade}'), '视频缩略图条 .vp-strip 带左右渐隐 class、ref、onScroll');
ok(panel.includes('const syncStripFade = () => {') && panel.includes('el.scrollWidth - el.clientWidth - el.scrollLeft > 1') && panel.includes('const left = el.scrollLeft > 1;'), 'syncStripFade 按实际可滚动方向切左右渐隐');
ok(panel.includes('el.addEventListener("wheel", onWheel, { passive: false })') && panel.includes('el.scrollLeft += e.deltaY'), '鼠标纵向滚轮转成缩略图条横向滑动');
ok(baseCss.includes('.cn-root .vp-strip{display:flex;align-items:center;gap:4px;flex:0 1 auto;min-width:0;max-width:465px;padding:5px 5px 0;margin:-5px 0 0 -5px;overflow-x:auto;') && baseCss.includes('.cn-root .vp-strip.has-swap{max-width:493px}'), '未展开缩略图条 max-width 465 / 493（padding 5 留出圆圈数字 ≤ 5px 的溢出；可见仍是 10 张全图 + 20px 半张，gap 4）');
ok(baseCss.includes('.cn-root .vp-strip::-webkit-scrollbar{display:none}') && baseCss.includes('scrollbar-width:none'), '缩略图条隐藏滚动条，横向可滚动');
ok(baseCss.includes('.cn-root .vp-strip.is-fade-right{-webkit-mask-image:linear-gradient(to right,#000 calc(100% - 20px),transparent);mask-image:linear-gradient(to right,#000 calc(100% - 20px),transparent)}'), '右侧 20px 渐隐遮罩（第 11 张半张）');
ok(css.includes('.cn-root .gp-exp-panel>.vp-top>.vp-strip{gap:6.75px;max-width:none}') && !css.includes('max-width:532px'), '展开态缩略图条放宽到右上角复制按钮前：max-width:none（不再吃 10 张上限）');
ok(css.includes('.cn-root .gp-exp-panel>.vp-top{flex-wrap:nowrap}'), '展开态顶栏不换行，溢出交给缩略图条内部滚动');
const stripAt = vTop.indexOf('<div className={"vp-strip"');
ok(stripAt > 0 && vTop.indexOf('data-p="vpick"') < stripAt && stripAt < vTop.indexOf('className="vp-add tipB"'), 'vp-strip 位于取图按钮与 + 之间，+ / 全屏按钮在滚动区外');

section('14. 图片 / 文本 / 音频（gp-in）也共用 vp-strip 缩略图条');
ok((panel.match(/vp-strip/g) || []).length === 2 && (panel.match(/onScroll=\{syncStripFade\}/g) || []).length === 2, '视频 vp-top 与图片 / 文本 / 音频 gp-in 两条分支各有一个 vp-strip + onScroll');
const gpInStart = panel.indexOf('<div className="gp-in">');
const gpInBlock = panel.slice(gpInStart, panel.indexOf('<div className="gp-mid">', gpInStart));
ok(gpInBlock.includes('className={"vp-strip"') && gpInBlock.indexOf('data-p="pick"') < gpInBlock.indexOf('className={"vp-strip"') && gpInBlock.indexOf('className={"vp-strip"') < gpInBlock.indexOf('data-p="addin"'), 'gp-in 的 vp-strip 位于取图按钮与 + 之间，包住所有输入 chip-in');
ok(css.includes('.cn-root .gp-exp-panel>.gp-in{flex-wrap:nowrap}') && css.includes('.cn-root .gp-exp-panel>.gp-in>.vp-strip{gap:8px;max-width:none}'), '展开态 gp-in 顶栏不换行、缩略图条放宽到复制 icon 前（gap 8 → 18 全张 + 第 19 张半张）');
ok((panel.match(/<div className="gp-in">/g) || []).length === 1, 'gp-in 是图片 / 文本 / 音频共用的唯一顶栏分支');

console.log('\n[test_canvas_prompt_expand] 通过 ' + n + ' 项；全部通过 ✓');
