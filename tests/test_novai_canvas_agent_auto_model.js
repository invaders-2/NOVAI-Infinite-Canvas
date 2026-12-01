#!/usr/bin/env node
/* 画布助手「自动」模型（第二十二轮：菜单精简）：
   1) taskModelUsed 读 done.model_route.note，空就不出现；
   2) AgentPanel 源码契约：自动行只有「自动」和对勾、子行「轻任务 / 复杂任务」、下拉第一项「自动」、
      「已跳过 N 个」入口 + 二级菜单（reason_short 作 title）、开发者详情无说明、成功不 toast / 失败带原因；
   3) novaiBridge 把 modelConfigId="auto" 翻成 provider "" / model "auto"；
   4) 纯函数 modelRouteHint / parseModelRoute（含 reason_short）的边界。 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

function load(entry) {
    const result = esbuild.buildSync({ entryPoints: [path.join(root, entry)], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
    const module = { exports: {} };
    new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, require);
    return module.exports;
}

// ---- 1. taskModelUsed：note 有就读，空 / 缺省时字段不存在（不破坏原有完成行契约） ----
const task = load('novai-canvas-ui/src/canvas/canvas-next/agent/task.ts');
const snap = (events) => ({ events, status: 'SUCCEEDED', artifacts: [] });
const done = (safePayload) => snap([{ eventType: 'done', safePayload }]);
const route = (extra) => Object.assign({ enabled: true, tier: 'strong', model: 'apimart::gpt-5.4' }, extra || {});

const withNote = task.taskModelUsed(done({ model: 'apimart::gpt-5.4', model_route: route({ note: '只有 apimart::gpt-5.4 可用，不自动切换' }) }));
assert.strictEqual(withNote.note, '只有 apimart::gpt-5.4 可用，不自动切换', 'done.model_route.note 要读出来');
assert.strictEqual(withNote.tier, 'strong', 'note 不影响 tier');
assert.strictEqual(withNote.auto, true, 'note 不影响 auto');

const noNote = task.taskModelUsed(done({ model: 'apimart::gpt-5.4', model_route: route() }));
assert.ok(!('note' in noNote), 'note 缺省时不要带空字段（完成行不会多一个「 · 」）');
assert.deepStrictEqual(noNote, { model: 'apimart::gpt-5.4', auto: true, tier: 'strong' }, '老响应行为完全不变');

const emptyNote = task.taskModelUsed(done({ model: 'apimart::gpt-5.4', model_route: route({ note: '   ' }) }));
assert.ok(!('note' in emptyNote), '空白 note 也当没有');

const payloadNote = task.taskModelUsed(snap([{ eventType: 'done', payload: { model: 'apimart::gpt-5.4', model_route: route({ note: '只有轻模型' }) } }]));
assert.strictEqual(payloadNote.note, '只有轻模型', '老服务端只给 payload 时也能读 note');

assert.deepStrictEqual(
    task.taskModelUsed(done({ model_route: { enabled: true, tier: 'strong', chosen: 'strong', model: 'apimart::picked' } })),
    { model: 'apimart::picked', auto: true, tier: 'strong' },
    'done 只给 model_route 时用 route.model 兜底；chosen 是档位名，不能当模型'
);
assert.strictEqual(task.taskModelUsed(done({ text: '完了' })), null, 'done 里没有模型信息仍然是 null');
const taskSrc = read('novai-canvas-ui/src/canvas/canvas-next/agent/task.ts');
assert.ok(!/textOf\(route\?\.chosen\)/.test(taskSrc), 'chosen 是档位名（cheap/strong），源码里不能拿它兜底模型名');

// ---- 2. AgentPanel 源码契约（菜单精简） ----
const panel = read('novai-canvas-ui/src/canvas/tapnow/AgentPanel.tsx');
const routeSrc = read('novai-canvas-ui/src/canvas/canvas-next/agent/modelRoute.ts');
const menuStart = panel.indexOf('function AgentModelMenu(');
const menuEnd = panel.indexOf('function SeenMark(');
assert.ok(menuStart > 0 && menuEnd > menuStart, 'AgentModelMenu 还在');
const menu = panel.slice(menuStart, menuEnd);

assert.ok(menu.includes('data-agent-model="auto"'), '菜单有「自动」行');
const autoRowAt = menu.indexOf('data-agent-model="auto"');
const defaultRowAt = menu.indexOf('data-agent-model="default"');
assert.ok(autoRowAt > 0 && defaultRowAt > autoRowAt, '自动排在默认对话模型之前');
const autoTag = menu.slice(menu.lastIndexOf('<button', autoRowAt), menu.indexOf('</button>', autoRowAt));
assert.ok(autoTag.includes('setPicked(AUTO_MODEL_ID)'), '自动行点一下就选中');
assert.ok(!autoTag.includes('close()'), '点击自动不关闭菜单');
assert.ok(menu.includes('aria-pressed={autoOn}'), '自动行有选中态');

// 1) 自动行只写「自动」+ 对勾，下面不再有灰字（对勾由 .mi.on:after 画）
assert.ok(autoTag.includes('<span>自动</span>'), '自动行只写「自动」');
assert.ok(!/className="d"/.test(autoTag), '自动行不再有 .d 灰字');
assert.ok(!menu.includes('autoHint') && !menu.includes('modelRouteHint(route)'), '菜单不再拼灰字说明句');
assert.ok(!menu.includes('轻任务与复杂任务自动选择模型'), '没有兜底说明句');
assert.ok(routeSrc.includes('export function modelRouteHint'), '灰字函数留在 modelRoute.ts（测试 / 其它地方仍可用）');
assert.ok(routeSrc.includes('kind: item.kind === "provider" ? "provider" : "model"'), 'unfit kind 解析（缺省按模型行）');
assert.ok(routeSrc.includes('label: textOf(item.label).trim() || modelRefName(id)'), 'unfit label 解析（缺省用 id 短名兜底）');

// 2) 子行文案「轻任务」「复杂任务」，右侧模型名 + 下拉箭头；第一项只写「自动」
assert.ok(menu.includes('"轻任务"') && menu.includes('"复杂任务"'), '两档子行文案是「轻任务」「复杂任务」');
assert.ok(!menu.includes('轻任务用') && !menu.includes('复杂任务用'), '不再写「轻任务用 / 复杂任务用」');
assert.ok(menu.includes('className="ap2-mr-tier-l"'), '子行左侧文案');
assert.ok(menu.includes('className="nm">{tierLabel(key)}') && menu.includes('<Icon name="down" size="xs" />'), '子行右侧是模型名 + 下拉箭头');
assert.ok(menu.includes('<span className="nm">自动</span>'), '子行下拉第一项只写「自动」');
assert.ok(!menu.includes('自动（'), '不要「自动（当前识别结果）」');
assert.ok(menu.includes('const tierLabel =') && menu.includes('const tierResolved ='), '右侧显示实际会用的模型名（含自动识别结果）');
assert.ok(menu.includes('{!tierValue(tierOpen) && tierResolved(tierOpen) ?'), '第一项选中时右侧显示识别出来的模型名');

// 3) 单模型 / 缺一档时不写说明句；候选里也不再有「没有可自动调用的模型」
assert.ok(!menu.includes('没有可自动调用的模型'), '边界情况不写说明句');
assert.ok(!menu.includes('自动切换'), '边界情况不写说明句');

// 4) 「已跳过」收进二级菜单：主菜单一行入口 + 点进去每行一个名字 + 恢复，原因只在 title 用短词
assert.ok(menu.includes('data-agent-unfit-entry'), '主菜单有「已跳过」入口');
// 第三十二轮：条目 = 结构性用不了的模型（协议 / 非对话 / 停用，带原因）+ 历史软黑名单
assert.ok(menu.includes('已跳过 {skippedCount} 个'), '入口写「已跳过 N 个」（结构性 + 历史软黑名单）');
assert.ok(menu.includes('const skippedCount = unsupported.length + (route?.unfit.length || 0)'),
  '计数把「协议接不上 / 非对话模型」也算进去');
assert.ok(!menu.includes('data-model-auto-unfit') && !menu.includes('ap2-mr-unfit'), '旧的「已跳过」整段已从主菜单移走');
assert.ok(menu.indexOf('data-agent-unfit-entry') < menu.indexOf('model-providers'), '入口在供应商列表上方');
assert.ok(menu.includes('ap2-mr-skip-row') && menu.includes('title={row.reasonShort || "不可用"}'), '二级菜单每行一个名字，原因只在 title 里用短词');
assert.ok(menu.includes('<span className="nm">{row.label}</span>'), '二级菜单显示后端给的 label（模型短名 / 平台显示名）');
assert.ok(menu.includes('data-skip-kind={row.kind}') && menu.includes('title={row.reason}'),
  '结构性原因（协议接不上 / 非对话模型 / 平台停用）每行都写出来，不再静默消失');
assert.ok(menu.includes('skipKindLabel(row.kind)'), '结构性原因有一个短词给行右侧');
assert.ok(menu.includes('onClick={() => void restoreUnfit(row.id)}'), '恢复仍按 id');
assert.ok(menu.includes('className="ap2-mr-restore"'), '二级菜单每行右侧「恢复」');
assert.ok(/skippedCount \?/.test(menu), '没有跳过项时这一行不出现');
assert.ok(menu.includes('aria-expanded={active?.kind === "unfit"}'), '入口有展开态');

// 4b) 第三十二轮：失败只标记、不拉黑
assert.ok(menu.includes('data-agent-failed-entry'), '主菜单有「上次在助手里失败 N 个」入口');
assert.ok(menu.includes('上次在助手里失败 {failedRows.length} 个'), '入口写清数量');
assert.ok(menu.includes('const failedRows = Object.values(healthMap).filter((row) => row.failed)'),
  '失败行来自 /api/agent/model-route 的 health（7 天过期）');
assert.ok(menu.includes('data-fail-mark={m.id}') && menu.includes('ap2-mr-faildot'),
  '供应商二级菜单里失败的模型旁边有小点（悬停看原因与时间）');
assert.ok(menu.includes('onClick={() => void clearHealth(row.id)}'), '每条失败标记旁边能「清除」');
assert.ok(menu.includes('全部清除'), '也能一次清全部');
assert.ok(menu.includes('"/api/agent/model-health/clear"'), '清除走固定接口');
assert.ok(menu.includes('renderItem={(m) => <><VendorLogo'), '模型行照常渲染：失败标记不影响能不能选');
assert.ok(!menu.includes('filter((m) => !healthMap') && !menu.includes('healthMap[m.id]?.failed ? null'),
  '没有任何地方把失败模型从列表里过滤掉');

// 5) 开发者详情：只留标题和开关，没有说明小字
assert.ok(menu.includes('<span className="nm">开发者详情</span>'), '开发者详情不再有小字说明');
assert.ok(!menu.includes('过程里展开参数与返回'), '描述句已删');
assert.ok(menu.includes('role="switch"') && menu.includes('ap2-dev-switch'), '开关还在');

// 6) 改档成功不弹「已保存」；失败才 toast，带原因
assert.ok(!menu.includes('onToast("已保存"'), '改档成功不弹「已保存」');
assert.ok(!menu.includes('onToast("已恢复"'), '恢复成功不弹成功 toast（行消失就是反馈）');
assert.ok(menu.includes('onToast("保存失败："'), '保存失败仍 toast');
assert.ok(menu.includes('onToast("恢复失败："'), '恢复失败仍 toast');
assert.ok(menu.includes('"保存失败：" + (error instanceof Error ? error.message : "未知错误")'), '失败 toast 带原因');

// 7) 供应商行右侧「N 个模型」保留；触发器自动时只显示「自动」
assert.ok(menu.includes('{options.length} 个模型'), '供应商行右侧「N 个模型」');
assert.ok(panel.includes('const modelLabel = autoModel ? "自动"'), '触发器在自动时只显示「自动」');

// 保存 / 恢复接口约束
assert.ok(panel.includes('"/api/agent/model-route"'), '走固定接口路径');
assert.ok(panel.includes('method: "PUT"'), '变更即 PUT');
assert.ok(panel.includes('unfit_restore'), '软黑名单恢复带 unfit_restore');
assert.ok(menu.includes('const next = { auto: route.auto'), 'PUT 时带当前 auto/strong/light');

// 发送接线
assert.ok(panel.includes('(autoModel ? AUTO_MODEL_ID : activeModelId)'), '发送时 auto 走哨兵值');
assert.ok(panel.includes('(!debugSimMs() && !activeModelId && !autoModel'), '排队自动发送不因「没有具体模型」被拦');
assert.ok(panel.includes('if (id === AUTO_MODEL_ID) { store.toast'), '选自动不写服务端默认模型');
assert.ok(panel.includes('setDefaultChatModel?.(id)'), '具体模型仍照旧记默认');
assert.ok(panel.includes('import "./agent-panel-model-route.css";'), '新 CSS 已 import');
assert.ok(panel.includes('void fetchModelRoute().then((route) => { if (route) setModelRoute(route); })'), '每次打开模型菜单都先刷新 route（软黑名单跑完两轮要能看到）');
assert.ok(menu.includes('void fetchModelRoute().then((next) => { if (live && next) { setRoute(next); onRouteSaved(next); } })'), '弹层打开时自己拉最新两档 / 已跳过');
assert.ok(menu.includes('useEffect(() => setRoute(modelRoute), [modelRoute])'), '弹层在父层 route 变化时同步，且只在变化时覆盖');

// 完成行：只有真退档时 backend 给 note，沿用现在的写法
assert.ok(panel.includes('m.modelUsed.note ? " · " + m.modelUsed.note : ""'), '完成行追加 note');
assert.ok(panel.includes('className="ap2-mr-done"'), '完成行 note 用新类控制单行省略');

// 新 CSS：黑白灰、无卡片、一行一项、去竖线、focus-visible
const css = read('novai-canvas-ui/src/canvas/tapnow/agent-panel-model-route.css');
assert.ok(css.includes('.ap2-mr-tier') && css.includes('.ap2-mr-skip') && css.includes('.ap2-mr-skip-list') && css.includes('.ap2-mr-skip-row'), 'CSS 覆盖两档 / 已跳过入口 / 二级菜单');
assert.ok(!/border-left/.test(css), '去掉左侧竖线，靠缩进对齐');
assert.ok(/\.ap2-mr-tiers \{[^}]*padding: 0 8px 2px 30px/.test(css), '两档靠 30px 缩进和「自动」的文字对齐（8 + 14 图标 + 8 间距）');
assert.ok(/\.ap2-mr-opts \{[^}]*margin: 0 0 3px; padding: 1px 0 2px/.test(css), '候选挂在缩进内，不再额外左缩进');
assert.ok(css.includes(':focus-visible'), '键盘焦点可见');
assert.ok(css.includes('var(--fg3)') && css.includes('var(--fg2)') && css.includes('var(--sunken)'), '只用现有主题变量（黑白灰）');
assert.ok(css.includes('white-space: nowrap'), '一行一项，不折行');
assert.ok(!/box-shadow/.test(css), '不加卡片阴影');
assert.ok(!/\.ap2-msg|\.ap2-done\s*\{/.test(css), '不改消息区已有类（只加 .ap2-mr-*）');

// ---- 3. novaiBridge：auto 映射 ----
const bridge = read('novai-canvas-ui/src/novaiBridge.ts');
assert.ok(bridge.includes('const autoPick = configId === "auto";'), 'task/run 识别 auto');
assert.ok(bridge.includes('const provider = autoPick ? "" :'), 'auto 时 provider 置空');
assert.ok(bridge.includes('const model = autoPick ? "auto" :'), 'auto 时 model = auto');
assert.ok(bridge.includes('ms_model: provider === "modelscope" ? model : ""'), 'auto 时 ms_model 为空');
const backend = read('novai-canvas-ui/src/novaiBackend.ts');
assert.ok(backend.includes('req.configId === "auto" ? "" : req.configId'), '老对话兜底不把 auto 当模型名发出去');

// ---- 4. 纯函数：modelRouteHint / parseModelRoute ----
const mr = load('novai-canvas-ui/src/canvas/canvas-next/agent/modelRoute.ts');
assert.strictEqual(mr.AUTO_MODEL_ID, 'auto', '哨兵值');

const fake = (over) => Object.assign({
    auto: true, strong: '', light: '', models: [], unfit: [],
    resolved: { light: '', strong: '', lightLabel: '', strongLabel: '', lightSource: 'auto', strongSource: 'auto', note: '', count: 2 },
}, over || {});

assert.strictEqual(mr.modelRouteHint(null), '', '还没拉到 route：空串（调用方兜底）');
assert.strictEqual(
    mr.modelRouteHint(fake({ resolved: Object.assign(fake().resolved, { lightLabel: '小模型', strongLabel: '大模型', note: '只有小模型可用，不自动切换' }) })),
    '只有小模型可用，不自动切换',
    'note 优先于两档文案'
);
assert.strictEqual(
    mr.modelRouteHint(fake({ resolved: Object.assign(fake().resolved, { lightLabel: '小模型', strongLabel: '大模型' }) })),
    '轻任务 小模型 · 复杂任务 大模型',
    '没有 note 时拼两档'
);
assert.strictEqual(
    mr.modelRouteHint(fake({ resolved: Object.assign(fake().resolved, { lightLabel: '同一个', strongLabel: '同一个' }) })),
    '轻任务与复杂任务都用 同一个',
    '单模型（两档相同）'
);
assert.strictEqual(
    mr.modelRouteHint(fake({ resolved: Object.assign(fake().resolved, { strongLabel: '大模型' }) })),
    '复杂任务 大模型',
    '没有轻模型时只说复杂任务'
);
assert.strictEqual(
    mr.modelRouteHint(fake({ resolved: Object.assign(fake().resolved, { lightLabel: '小模型' }) })),
    '轻任务 小模型',
    '没有强模型时只说轻任务'
);
assert.strictEqual(
    mr.modelRouteHint(fake({ resolved: Object.assign(fake().resolved, { light: 'p::m1', strong: 'p::m2' }) })),
    '轻任务 m1 · 复杂任务 m2',
    'labels 缺省时用 provider::model 的短名'
);
assert.strictEqual(mr.modelRouteHint(fake({ resolved: Object.assign(fake().resolved, { note: '  ' }) })), '', '空白 note 不显示');

const parsed = mr.parseModelRoute({
    auto: true, strong: 'p::big', light: 'p::small',
    models: [{ id: 'p::small', provider: 'p', model: 'small', supports_tools: true, supports_vision: false, context_window: 128000, context_window_estimated: true }],
    resolved: { light: 'p::small', strong: 'p::big', light_label: 'small', strong_label: 'big', light_source: 'manual', strong_source: 'auto', note: '备注', count: 3 },
    unfit: [{ id: 'p::bad', model: 'bad', reason: '连续 2 次该调用工具却没有调用', at: 123 }],
});
assert.deepStrictEqual(parsed.light, 'p::small', 'light 解析');
assert.deepStrictEqual(parsed.strong, 'p::big', 'strong 解析');
assert.strictEqual(parsed.models[0].supportsTools, true, 'supports_tools → supportsTools');
assert.strictEqual(parsed.models[0].contextWindowEstimated, true, 'context_window_estimated → contextWindowEstimated');
assert.strictEqual(parsed.resolved.note, '备注', 'resolved.note');
assert.strictEqual(parsed.resolved.lightLabel, 'small', 'resolved.light_label');
assert.strictEqual(parsed.unfit[0].reason, '连续 2 次该调用工具却没有调用', 'unfit.reason');
assert.strictEqual(parsed.unfit[0].reasonShort, '', '没有 reason_short 时是空串（菜单 title 兜底「不可用」）');
assert.strictEqual(parsed.unfit[0].at, 123, 'unfit.at');
assert.strictEqual(parsed.auto, true, 'auto 布尔');

assert.strictEqual(parsed.unfit[0].kind, 'model', '没有 kind 时按模型行（兼容旧后端）');
assert.strictEqual(parsed.unfit[0].label, 'bad', '没有 label 时用 id 的短名兜底（兼容旧后端）');

const parsedShort = mr.parseModelRoute({ unfit: [{ id: 'p::noauth', model: 'noauth', reason: '上游 401，没配 key', reason_short: '无权限', at: 1 }] });
assert.strictEqual(parsedShort.unfit[0].reasonShort, '无权限', 'reason_short 短词解析（二级菜单 title 用）');
assert.strictEqual(parsedShort.unfit[0].reason, '上游 401，没配 key', '原句 reason 仍保留（只给排查看）');

const parsedLabel = mr.parseModelRoute({ unfit: [
    { id: 'modelscope::Shanghai_AI_Laboratory/Intern-S1-mini', model: 'Shanghai_AI_Laboratory/Intern-S1-mini', kind: 'model', label: 'Intern-S1-mini', reason: '连续 2 次该调用工具却没有调用', reason_short: '不调工具', at: 2 },
    { id: 'volcengine', model: 'volcengine', kind: 'provider', label: '火山引擎', reason: '平台欠费', reason_short: '欠费', at: 3 },
] });
assert.strictEqual(parsedLabel.unfit[0].label, 'Intern-S1-mini', '模型行 label 是短名（不是完整 id）');
assert.strictEqual(parsedLabel.unfit[0].kind, 'model', '模型行 kind');
assert.strictEqual(parsedLabel.unfit[0].id, 'modelscope::Shanghai_AI_Laboratory/Intern-S1-mini', '恢复用的 id 不变');
assert.strictEqual(parsedLabel.unfit[1].label, '火山引擎', '平台行 label 是显示名');
assert.strictEqual(parsedLabel.unfit[1].kind, 'provider', '平台行 kind');
assert.strictEqual(parsedLabel.unfit[1].id, 'volcengine', '平台行 id 不变');

assert.strictEqual(mr.parseModelRoute(null), null, '空响应 → null');
assert.strictEqual(mr.parseModelRoute('nope'), null, '形状不对 → null');
assert.strictEqual(mr.parseModelRoute({}).auto, false, '缺 auto 时 false');
assert.strictEqual(mr.parseModelRoute({ strong: '', resolved: { strong: 'p::r' } }).strong, '', '顶层 strong 空就是没手动指定，不能拿 resolved 兜底（否则 PUT 会把它写成手动）');
assert.strictEqual(mr.parseModelRoute({ strong: 'p::m', resolved: { strong: 'p::r' } }).strong, 'p::m', '手动指定的 strong 原样保留');

console.log('[PASS] 自动模型：note 读取 / 菜单精简契约 / auto 映射 / 两档灰字与解析');
