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
const layerCond = 'popOpen() || modalOpen() || camOpen || styleOpen || document.querySelector(".cn-root .pm-menu") || document.querySelector(".cn-root .pm-prev")';
ok(preview.split(layerCond).length - 1 >= 2, 'Esc / 遮罩点击都检查 pop/modal/cam/style/.pm-menu/.pm-prev 二级浮层');
ok(preview.includes('return popOpen() || modalOpen() || !!s.camOpen || !!s.styleOpen') && preview.includes('!!document.querySelector(".cn-root .pm-menu") || !!document.querySelector(".cn-root .pm-prev")'), 'layerOpen() 快照覆盖 pop / modal / cam / style / pm-menu / pm-prev');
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
ok(panel.includes('aria-label={expanded ? "收起节点编辑器" : "展开节点编辑器"}'), '收起按钮带 aria-label=收起节点编辑器');
ok(editor.includes('onLocate?: (id: string) => void'), 'PromptEditor 暴露 onLocate');
ok(builtJs.includes('gp-exp-bg') && builtJs.includes('PromptExpandShell'.slice(0, 4)) && builtJs.includes('gp-exp-panel'), '打包产物 canvas.js 已是最新（含 gp-exp-bg / gp-exp-panel）');

console.log('\n[test_canvas_prompt_expand] 通过 ' + n + ' 项；全部通过 ✓');
