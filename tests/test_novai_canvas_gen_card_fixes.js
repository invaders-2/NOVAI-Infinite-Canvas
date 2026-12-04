#!/usr/bin/env node
/*
 * 待生成卡片两处修复的回归（不跑真实生成）：
 *   1) 生成卡默认展开：历史消息首次渲染展开、用户手动收起后保持收起、方案卡保持原来的默认收起；
 *   2) 卡片选「原图比例」（自适应）后不被夹成 1:1：
 *      卡片行 ratio=自适应 + 2048×1536 参考图 → 执行的 settings 仍是原图比例
 *      → 套进节点后 engine 按参考图真实像素算 sourceSize（2K → 2048×1536，4:3）当比例备忘；
 *      图片请求发 size=auto（后端按参考图算像素）、有档位能力时再按 resolution 档位换算，不是 1024×1024 方图；
 *      视频首帧同理：比例保持 adaptive（跟随首帧），比例备忘按首帧 4:3 记进 sourceSize。
 *   node tests/test_novai_canvas_gen_card_fixes.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const root = path.join(__dirname, '..');
function load(entry) {
    const result = esbuild.buildSync({ entryPoints: [path.join(root, entry)], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
    const module = { exports: {} };
    new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, require);
    return module.exports;
}
const planParams = load('novai-canvas-ui/src/canvas/canvas-next/agent/planParams.ts');
const planFold = load('novai-canvas-ui/src/canvas/canvas-next/agent/planFold.ts');
const engine = load('novai-canvas-ui/src/canvas/canvas-next/engine.ts');
const model = load('novai-canvas-ui/src/canvas/canvas-next/model.ts');

/* ---------------- 1. 折叠状态 ---------------- */
{
    // 历史消息里已经有生成卡：首次渲染展开
    let state = planFold.planFoldInitial('generation');
    assert.deepStrictEqual(state, { open: true, touched: false }, '生成卡首次渲染默认展开');
    assert.strictEqual(planFold.nextPlanFold(state, 'generation').open, true, '重渲染 / 任务状态刷新保持展开');

    // 用户手动收起：之后任何重算都不能再弹开
    state = planFold.togglePlanFold(state);
    assert.deepStrictEqual(state, { open: false, touched: true }, '点「收起」后记录用户手动折叠');
    assert.strictEqual(planFold.nextPlanFold(state, 'generation').open, false, '用户收起后不再强行展开');
    assert.strictEqual(planFold.nextPlanFold(state, undefined).open, false, '方案被清掉也不改折叠状态');
    assert.strictEqual(planFold.nextPlanFold(state, 'generation').touched, true, 'touched 一直保留');

    // 流式消息：先没有方案，方案后到 → 展开一次
    let late = planFold.planFoldInitial(undefined);
    assert.strictEqual(late.open, false, '还没有方案时不展开');
    late = planFold.nextPlanFold(late, 'generation');
    assert.deepStrictEqual(late, { open: true, touched: false }, '后到的生成卡默认展开');
    assert.strictEqual(planFold.nextPlanFold(late, 'generation').open, true, '之后不再变化');

    // 方案卡（kind!==generation）保持现状：默认收起，用户点开就开着
    let planCard = planFold.planFoldInitial('plan');
    assert.strictEqual(planCard.open, false, '方案卡保持默认收起');
    assert.strictEqual(planFold.nextPlanFold(planCard, 'plan').open, false, '方案卡不会自动展开');
    planCard = planFold.togglePlanFold(planCard);
    assert.strictEqual(planCard.open, true, '方案卡用户点开后保持展开');
    assert.strictEqual(planFold.nextPlanFold(planCard, 'plan').open, true, '重渲染保持用户展开的形态');

    // 组件接线：消息自己的 state 读 planFoldInitial，toggle 走 togglePlanFold（不是全局变量 / 每次强制 setOpen）
    const panel = fs.readFileSync(path.join(root, 'novai-canvas-ui/src/canvas/tapnow/AgentPanel.tsx'), 'utf8');
    assert.ok(panel.includes('planFoldInitial(m.task?.plan?.kind)'), 'AgentPanel 用这条消息自己的 plan.kind 初始化折叠状态');
    assert.ok(panel.includes('nextPlanFold(planFold.current, planKind)'), '方案出现时用 nextPlanFold 决定是否展开');
    assert.ok(panel.includes('togglePlanFold(planFold.current)'), '手动折叠记进 touched');
    assert.ok(panel.includes('data-plan-kind={m.task.plan.kind'), '折叠行带上方案类型，便于验收定位');
    assert.ok(!panel.includes('const [planOpen, setPlanOpen] = useState(false)'), '不再固定从「收起」开始');
}

/* ---------------- 2. 原图比例：卡片 → settings → 节点 → 请求 ---------------- */
// 两个图片模型：一个清单写 auto，一个不声明原图比例（第一档是 1:1 —— 最容易被夹成方图的那种）
const imageSpecAuto = model.specFor({
    configId: 'comfly::gpt-image-2', label: 'gpt-image-2', vendor: 'comfly', kind: 'image',
    ui: { ratios: ['auto', '1:1', '4:3', '3:4', '16:9'], sizes: ['1K', '2K', '4K'], batch: [1], maxRefs: 4, i2i: true }, specSource: 'spec',
});
const imageSpecFixed = model.specFor({
    configId: 'comfly::seedream', label: 'seedream', vendor: 'comfly', kind: 'image',
    ui: { ratios: ['1:1', '4:3', '3:4', '16:9'], sizes: ['1K', '2K'], batch: [1], maxRefs: 4, i2i: true }, specSource: 'spec',
});
const videoSpec = model.specFor({
    configId: 'comfly::seedance', label: 'seedance', vendor: 'comfly', kind: 'video',
    ui: { ratios: ['16:9', '9:16', '1:1'], modes: ['首帧', '文生视频'], res: ['720p'], durs: [5], times: [1], maxRefs: 2 }, specSource: 'spec',
});

/** 卡片一行的最小结构（和 GenerationCard 的 Row 同键） */
function cardRow(over) {
    return {
        on: true, modelId: '', ratio: '', resolution: '', count: 1, duration: 5, mode: '', audio: false,
        prompt: '', editing: false, open: false, quality: '', thinking: 'default', outputFormat: '',
        background: false, search: false, style: '无', times: 1, genMode: '', turbo: false, draft: false,
        multiShot: false, output: 'text', think: '', audioKind: '', audioDur: '', ...(over || {}),
    };
}
// 助手建好的待生成节点：_agent_beat_gen_settings 给的卡片初始 settings（原图比例时 ratio=自适应）
const imageStep = { tool: 'run_generation', args: { canvas_id: 'c1', node_id: 'n1', type: 'image', settings: { ratio: '自适应', resolution: '2k', count: 1 } }, description: '生成「封面」' };
const imageNodes = [{ node_id: 'n1', title: '封面', kind: 'image', prompt: '' }];
// 参考图节点：真实像素 2048×1536（4:3）
const refNode = { id: 'u1', kind: 'image', x: 0, y: 0, w: 240, h: 180, data: { gen: { title: '参考图', prompt: '', params: { model: imageSpecAuto.id, ratio: '1:1', size: '2K', count: 1 }, hist: [{ url: 'novai-asset:ref', w: 2048, h: 1536 }], hi: 0 } } };
const genNode = (params) => ({ id: 'n1', kind: 'image', x: 400, y: 0, w: 240, h: 180, data: { gen: { title: '封面', prompt: '做一张海报', params, hist: [], hi: -1 } } });
const docOf = (ref, gen, extra) => ({ nodes: [ref, gen, ...((extra && extra.nodes) || [])], edges: [{ id: 'e1', from: ref.id, to: gen.id }, ...((extra && extra.edges) || [])] });
const storeOf = (doc, spec) => ({ state: { doc, canvasId: 'c1', runtime: {} }, modelOf: () => spec, node: (id) => doc.nodes.find((n) => n.id === id) });

/** 后端 _agent_classic_apply_settings 的等价写入（只覆盖本用例涉及的键） */
function applyImageSettings(settings, base) {
    const params = { ...base };
    if (settings.ratio) params.ratio = settings.ratio;
    if (settings.resolution) params.size = String(settings.resolution).toUpperCase();
    if (settings.count) params.count = Number(settings.count);
    if (settings.model) params.model = settings.provider ? settings.provider + '::' + settings.model : settings.model;
    return params;
}
function applyVideoSettings(settings, base) {
    const params = { ...base };
    if (settings.ratio) params.ratio = settings.ratio;
    if (settings.resolution) params.res = String(settings.resolution).toLowerCase();
    if (settings.duration) params.dur = Number(settings.duration);
    if (settings.model) params.model = settings.provider ? settings.provider + '::' + settings.model : settings.model;
    // _agent_classic_apply_settings：mode 接口值 → 中文方式
    if (settings.mode === 'image_to_video') params.mode = '首帧';
    else if (settings.mode === 'start_end_to_video') params.mode = '首尾帧';
    return params;
}
const isAdaptive = (value) => /^(自适应|自动|auto|adaptive|source)$/i.test(String(value || '').trim());

// 2a) 卡片行「原图比例」不会被夹成 1:1：模型清单不声明原图比例也保留 user 的选择
{
    const approved = planParams.buildGenerationApproveSteps([imageStep], [cardRow({ modelId: imageSpecFixed.id, ratio: '自适应', resolution: '2K' })], [imageSpecFixed], imageNodes);
    assert.strictEqual(approved.length, 1);
    assert.ok(isAdaptive(approved[0].args.settings.ratio), '清单没写原图比例也不能夹成 1:1，实际：' + approved[0].args.settings.ratio);
    assert.strictEqual(approved[0].args.settings.size, undefined, '图片按档位换算，不写死像素尺寸');
}
// 2b) 清单写 auto、节点写「自适应」：归一成 auto（卡片高亮 / 写回同一个值）
{
    const approved = planParams.buildGenerationApproveSteps([imageStep], [cardRow({ modelId: imageSpecAuto.id, ratio: '自适应', resolution: '2K' })], [imageSpecAuto], imageNodes);
    assert.strictEqual(approved[0].args.settings.ratio, 'auto', '「自适应」归一成清单里的 auto');
    // 卡片里换模型（换成不声明原图比例的同类模型）也不能把选择收回 1:1
    const switched = planParams.clampRowParams('image', cardRow({ modelId: imageSpecAuto.id, ratio: 'auto' }), imageSpecFixed);
    assert.ok(switched.ratio === undefined || isAdaptive(switched.ratio), '换到不声明原图比例的模型后仍是原图比例，实际：' + switched.ratio);
    const normalized = planParams.readPlanParams({ ...imageStep, args: { ...imageStep.args, settings: { ...imageStep.args.settings, ratio: '自适应' } } }, 'image', [imageSpecAuto]);
    assert.strictEqual(normalized.ratio, 'auto', '读节点参数时把「自适应」归一成 auto');
}

// 2c) 套进节点后 engine 按参考图真实像素算比例备忘（2K 档 4:3 → 2048×1536）；请求 size 保持档位串
{
    const approved = planParams.buildGenerationApproveSteps([imageStep], [cardRow({ modelId: imageSpecAuto.id, ratio: '自适应', resolution: '2K' })], [imageSpecAuto], imageNodes);
    const params = applyImageSettings(approved[0].args.settings, { model: imageSpecAuto.id, ratio: '1:1', size: '2K', count: 1 });
    assert.strictEqual(params.ratio, 'auto', '节点上是原图比例（不是 1:1）');
    const gen = genNode(params);
    const req = engine.buildRequest(storeOf(docOf(refNode, gen), imageSpecAuto), gen);
    assert.ok(req, '能组装请求');
    assert.strictEqual(req.params.sourceSize, '2048x1536', '按参考图 4:3 算 2K 比例备忘尺寸（面板 / 预览按它算比例，不是 1024×1024）');
    assert.strictEqual(req.params.size, '2K', '请求 size 保持档位串（2K）：档位改走 resolution 字段、像素由后端换算，前端不再反推 WxH（c74a0398）');
    assert.notStrictEqual(req.params.ratio, '1:1', '原图比例不回落 1:1 方图');
}

// 2d) 节点上残留旧 sourceSize（上一次 1:1）也要按这一版参考图重算
{
    const gen = genNode({ model: imageSpecAuto.id, ratio: 'auto', size: '2K', count: 1, sourceSize: '1024x1024' });
    const req = engine.buildRequest(storeOf(docOf(refNode, gen), imageSpecAuto), gen);
    assert.strictEqual(req.params.sourceSize, '2048x1536', '旧 sourceSize 不能盖过当前参考图');
}

// 2e) 参考图装在分组里（生成请求会展开分组）：也要量到组内的真实像素
{
    const inner = { ...refNode, id: 'u2' };
    const group = { id: 'g1', kind: 'group', x: 0, y: 0, w: 300, h: 300, children: ['u2'], text: '' };
    const gen = genNode({ model: imageSpecAuto.id, ratio: 'auto', size: '2K', count: 1 });
    const doc = { nodes: [inner, group, gen], edges: [{ id: 'e1', from: 'g1', to: 'n1' }] };
    const req = engine.buildRequest(storeOf(doc, imageSpecAuto), gen);
    assert.strictEqual(req.params.sourceSize, '2048x1536', '分组里的参考图也能量到 4:3');
    assert.strictEqual(req.inputs.filter((x) => x.kind === 'image').length, 1, '分组展开后参考图照常发送');
}

// 2f) 视频首帧：原图比例 = 跟随首帧，不发固定比例；显式尺寸按首帧记进 sourceSize
{
    const videoStep = { tool: 'run_generation', args: { canvas_id: 'c1', node_id: 'n1', type: 'video', settings: { ratio: 'adaptive', duration: 5, mode: 'image_to_video' } }, description: '生成「镜头」' };
    const nodes = [{ node_id: 'n1', title: '镜头', kind: 'video', prompt: '' }];
    const approved = planParams.buildGenerationApproveSteps([videoStep], [cardRow({ modelId: videoSpec.id, ratio: '自适应', resolution: '720p', duration: 5, mode: 'image_to_video' })], [videoSpec], nodes);
    assert.strictEqual(approved[0].args.settings.ratio, 'adaptive', '视频原图比例写成 adaptive（接口值）');
    assert.strictEqual(approved[0].args.settings.size, undefined, '视频不写死像素尺寸');
    const params = applyVideoSettings(approved[0].args.settings, { model: videoSpec.id, mode: '首帧', ratio: 'adaptive', res: '720p', dur: 5, sound: false, times: 1 });
    assert.strictEqual(params.mode, '首帧', '方式落到节点上是首帧');
    const vref = { ...refNode, id: 'u1' };
    const vgen = { id: 'n1', kind: 'video', x: 400, y: 0, w: 240, h: 180, data: { gen: { title: '镜头', prompt: '镜头推进', params, hist: [], hi: -1 } } };
    const req = engine.buildRequest(storeOf(docOf(vref, vgen), videoSpec), vgen);
    assert.strictEqual(req.params.ratio, 'adaptive', '视频保持 adaptive（不让上游按 1:1 / 16:9 出）');
    assert.strictEqual(req.params.sourceSize, '1024x768', '首帧 4:3 记进 sourceSize（视频没有像素 size 字段，跟随首帧）');
    assert.deepStrictEqual(req.inputs.filter((x) => x.kind === 'image').map((x) => x.role), ['first_frame'], '首帧图按 first_frame 发');
}

// 2g) 视频卡的行比例「自适应」在换模型时也保持 adaptive，不被收成 16:9 / 1:1
{
    const switched = planParams.clampRowParams('video', cardRow({ modelId: videoSpec.id, ratio: '自适应' }), videoSpec);
    assert.ok(switched.ratio === undefined || switched.ratio === 'adaptive', '视频换模型仍保持原图比例，实际：' + switched.ratio);
}

// 2h) 最终请求口径：novaiBackend 的原图比例一律发 auto（后端按参考图算像素），视频 body 发 params.ratio
{
    const backend = fs.readFileSync(path.join(root, 'novai-canvas-ui/src/novaiBackend.ts'), 'utf8');
    assert.ok(backend.includes('if (/auto|自适应|source/i.test(params.ratio)) return "auto";'), '原图比例一律发 auto：像素交给后端按参考图真实比例算（前端不再转发显式 WxH）');
    assert.ok(!backend.includes('params.sourceSize'), '请求组装不再读取 sourceSize（sourceSize 只剩前端比例备忘）');
    assert.ok(backend.includes('aspect_ratio: params.ratio'), '视频请求的比例字段用节点参数（adaptive = 跟首帧）');
}

console.log('[PASS] 待生成卡片：默认展开/收起保持 9 条 + 原图比例 settings/节点/请求 全部通过');
