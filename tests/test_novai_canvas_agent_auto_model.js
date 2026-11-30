#!/usr/bin/env node
/* 画布助手「自动」模型（第二十一轮）：
   1) taskModelUsed 读 done.model_route.note，空就不出现；
   2) AgentPanel 源码契约：菜单第一项「自动」、两档灰字、轻/复杂任务候选、PUT 接口、unfit_restore、
      「具体模型时不显示自动灰字」的分隔分支、发送走 auto、完成行带 note；
   3) novaiBridge 把 modelConfigId="auto" 翻成 provider "" / model "auto"；
   4) 纯函数 modelRouteHint / parseModelRoute 的边界。 */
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

// ---- 2. AgentPanel 源码契约 ----
const panel = read('novai-canvas-ui/src/canvas/tapnow/AgentPanel.tsx');
const routeSrc = read('novai-canvas-ui/src/canvas/canvas-next/agent/modelRoute.ts');

assert.ok(panel.includes('data-agent-model="auto"'), '菜单有「自动」行');
const autoRowAt = panel.indexOf('data-agent-model="auto"');
const defaultRowAt = panel.indexOf('data-agent-model="default"');
assert.ok(autoRowAt > 0 && defaultRowAt > autoRowAt, '自动排在默认对话模型之前');
const autoTag = panel.slice(panel.lastIndexOf('<button', autoRowAt), panel.indexOf('\n', autoRowAt));
assert.ok(autoTag.includes('onClick') && autoTag.includes('setPicked(AUTO_MODEL_ID)'), '自动行点一下就选中');
assert.ok(!autoTag.includes('close()'), '点击自动不关闭菜单');
assert.ok(panel.includes('aria-pressed={autoOn}'), '自动行有选中态');

// 灰字：两档模板在 modelRoute.ts，AgentPanel 的表兜底文案同时含「轻任务」「复杂任务」
assert.ok(panel.includes('modelRouteHint(route)'), '灰字读 modelRouteHint');
assert.ok(/轻任务/.test(panel) && /复杂任务/.test(panel), '灰字模板同时含「轻任务」「复杂任务」');
assert.ok(routeSrc.includes('轻任务 ') && routeSrc.includes('复杂任务 '), '纯函数拼「轻任务 xxx · 复杂任务 yyy」');
assert.ok(panel.includes('{autoOn ? <span className="d" title={modelRouteHint(route)}>'), '具体模型时不显示自动灰字的分支；灰字 title 给完整识别结果');
assert.ok(panel.includes('const modelLabel = autoModel ? "自动"'), '触发器在自动时显示「自动」');

// 子选项 + 两档候选
assert.ok(panel.includes('轻任务用') && panel.includes('复杂任务用'), '两档子选项文案');
assert.ok(panel.includes('"自动（"'), '第一项是「自动（识别结果）」');
assert.ok(panel.includes('tierOpen') && panel.includes('route.models.map'), '候选来自 route.models，没有写死模型名');

// 保存 / 恢复
assert.ok(panel.includes('"/api/agent/model-route"'), '走固定接口路径');
assert.ok(panel.includes('method: "PUT"'), '变更即 PUT');
assert.ok(panel.includes('unfit_restore'), '软黑名单恢复带 unfit_restore');
assert.ok(panel.includes('已跳过'), 'unfit 区标题「已跳过」');
assert.ok(panel.includes('已保存'), '保存成功 toast');
assert.ok(panel.includes('const next = { auto: route.auto'), 'PUT 时带当前 auto/strong/light');

// 发送接线
assert.ok(panel.includes('(autoModel ? AUTO_MODEL_ID : activeModelId)'), '发送时 auto 走哨兵值');
assert.ok(panel.includes('(!debugSimMs() && !activeModelId && !autoModel'), '排队自动发送不因「没有具体模型」被拦');
assert.ok(panel.includes('if (id === AUTO_MODEL_ID) { store.toast'), '选自动不写服务端默认模型');
assert.ok(panel.includes('setDefaultChatModel?.(id)'), '具体模型仍照旧记默认');
assert.ok(panel.includes('import "./agent-panel-model-route.css";'), '新 CSS 已 import');
assert.ok(panel.includes('void fetchModelRoute().then((route) => { if (route) setModelRoute(route); })'), '每次打开模型菜单都先刷新 route（软黑名单跑完两轮要能看到）');
assert.ok(panel.includes('void fetchModelRoute().then((next) => { if (live && next) { setRoute(next); onRouteSaved(next); } })'), '弹层打开时自己拉最新两档 / 已跳过');
assert.ok(panel.includes('useEffect(() => setRoute(modelRoute), [modelRoute])'), '弹层在父层 route 变化时同步，且只在变化时覆盖');

// 完成行
assert.ok(panel.includes('m.modelUsed.note ? " · " + m.modelUsed.note : ""'), '完成行追加 note');
assert.ok(panel.includes('className="ap2-mr-done"'), '完成行 note 用新类控制单行省略');

// 新 CSS：只加前缀类，不动消息区已有类
const css = read('novai-canvas-ui/src/canvas/tapnow/agent-panel-model-route.css');
assert.ok(css.includes('.ap2-mr-done') && css.includes('.ap2-mr-tier') && css.includes('.ap2-mr-unfit'), 'CSS 覆盖自动行 / 两档 / 已跳过');
assert.ok(/\.ap2-mr-unfit-row \.nm \{[^}]*-webkit-line-clamp:\s*2/.test(css), '已跳过的原因最多两行换行（长模型名不再把原因截掉）');
assert.ok(/\.ap2-mr-unfit-row \{[^}]*min-height: 22px[^}]*padding: 1px 8px/.test(css), '已跳过行 min-height 22px、上下 1px 内距');
assert.ok(css.includes(':focus-visible'), '键盘焦点可见');
assert.ok(/-webkit-line-clamp:\s*2/.test(css) && css.includes('line-height: 15px'), '灰字最多两行（15px 行高），不再单行截断');
assert.ok(css.includes('var(--fg3)') && css.includes('var(--sunken)'), '只用现有主题变量');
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
assert.strictEqual(parsed.unfit[0].at, 123, 'unfit.at');
assert.strictEqual(parsed.auto, true, 'auto 布尔');
assert.strictEqual(mr.parseModelRoute(null), null, '空响应 → null');
assert.strictEqual(mr.parseModelRoute('nope'), null, '形状不对 → null');
assert.strictEqual(mr.parseModelRoute({}).auto, false, '缺 auto 时 false');
assert.strictEqual(mr.parseModelRoute({ strong: '', resolved: { strong: 'p::r' } }).strong, '', '顶层 strong 空就是没手动指定，不能拿 resolved 兜底（否则 PUT 会把它写成手动）');
assert.strictEqual(mr.parseModelRoute({ strong: 'p::m', resolved: { strong: 'p::r' } }).strong, 'p::m', '手动指定的 strong 原样保留');

console.log('[PASS] 自动模型：note 读取 / 菜单与发送契约 / auto 映射 / 两档灰字与解析');
