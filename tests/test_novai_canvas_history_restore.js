#!/usr/bin/env node
/* K2：线程历史还原思考 / 时长 / 自检 / 待生成卡片（刷新页面后卡片还在、时长不是 0.0s）
   跑法：node tests/test_novai_canvas_history_restore.js（run-all 会自动带上） */
'use strict';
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
const { historyMessage } = load('novai-canvas-ui/src/canvas/canvas-next/agent/state.ts');
const { canUndoRun, showDoneLine } = load('novai-canvas-ui/src/canvas/tapnow/agentDone.ts');

/** 历史消息 → 面板上那条完成行 / 撤销入口的判定（和 AgentPanel 里传给纯函数的参数一致） */
const doneRowOf = (msg, isLastAssistant = true) => {
    const taskStatus = String((msg.task && msg.task.status) || '');
    const settled = !msg.task || ['SUCCEEDED', 'COMPLETED', 'FAILED', 'CANCELLED', 'STOPPED', 'BLOCKED'].includes(taskStatus);
    const args = { stopped: false, pendingPlan: false, undo: msg.undo, taskStatus };
    return {
        showDone: showDoneLine({ isLastAssistant, taskSettled: settled, live: false, stopped: false, waitingQa: false, pendingPlan: false, took: msg.took, credits: msg.credits, taskStatus }),
        canUndo: canUndoRun(args),
        showQaUndo: false,
        args,
    };
};

/* 1) 思考内容 + 时长：刷新后仍是 12.6s，不是 0.0s */
const thinking = historyMessage({
    role: 'assistant', content: '节点已经建好', at: 1700000000, took: 12.6,
    think: { lines: ['先看画布', '再建节点'], kinds: ['thought', 'roadmap'], secs: '12.6' },
}, 0);
assert.strictEqual(thinking.took, 12.6, '思考时长要还原');
assert.deepStrictEqual(thinking.think.lines, ['先看画布', '再建节点'], '思考内容要还原');
assert.deepStrictEqual(thinking.think.kinds, ['thought', 'roadmap'], '反思/方案标记要还原');
assert.strictEqual(thinking.think.live, false, '历史里的思考不是进行中');
assert.strictEqual(thinking.think.secs, '12.6');

/* 2) 自检结果（含 pending 待核对项） */
const checked = historyMessage({
    role: 'assistant', content: '已完成', took: 3.2,
    self_check: { round: 2, passed: false, items: [
        { text: '字数：要求不超过 30 字，实际 50 字', ok: false },
        { text: '阶段验收：风格统一（待核对）', ok: false, status: 'pending' },
    ] },
}, 1);
assert.strictEqual(checked.selfCheck.passed, false);
assert.strictEqual(checked.selfCheck.items.length, 2);
assert.strictEqual(checked.selfCheck.items[1].status, 'pending', '待核对项的状态要保留');

/* 3) 待生成卡片：刷新后还在，taskId 指向原 run（点「执行生成」复用同一份方案） */
const plan = {
    kind: 'generation', requires_confirmation: true, summary: '待生成 1 张',
    steps: [{ tool: 'run_generation', args: { node_id: 'n1' } }],
    nodes: [{ node_id: 'n1', title: '图片1', kind: 'image', prompt: '白底产品图' }],
};
const pending = historyMessage({ role: 'assistant', content: '待生成', run_id: 'run_abc', plan }, 2);
assert.ok(pending.task, '有持久化方案就要还原出任务卡');
assert.strictEqual(pending.task.status, 'SUCCEEDED', '历史方案是已结束状态，卡片才会渲染');
assert.strictEqual(pending.task.taskId, 'run_abc', '「执行生成」要打回原 run');
assert.strictEqual(pending.task.plan.kind, 'generation');
assert.strictEqual(pending.task.plan.nodes[0].prompt, '白底产品图', '卡片里的提示词要能改');

/* 4) 已批准 / 已执行的方案不再给执行入口 */
const approved = historyMessage({ role: 'assistant', content: '已执行', run_id: 'run_abc', plan, plan_status: 'approved' }, 3);
assert.strictEqual(approved.task.plan, null, '已批准的方案不能重复执行');

/* 5) 老数据 / 用户消息：不长出空壳 */
const plain = historyMessage({ role: 'assistant', content: '旧消息' }, 4);
assert.strictEqual(plain.think, undefined);
assert.strictEqual(plain.selfCheck, undefined);
assert.strictEqual(plain.task, undefined);
assert.strictEqual(plain.undo, undefined, '没有 run_id 的旧消息不给撤销');
assert.strictEqual(historyMessage({ role: 'user', content: '记住：主色是墨绿色' }, 5).think, undefined);

/* 6) 普通 run（没有方案卡）：刷新 / 重新加载线程后任务要长回来，「撤销这次的全部改动」入口不能丢 */
const plainRun = historyMessage({ role: 'assistant', content: '已经帮你把主图重新生成了，画布上第 3 个节点', run_id: 'run_plain', took: 8.2 }, 6);
assert.ok(plainRun.task, '有 run_id 就要还原出任务（不依赖 plan）');
assert.strictEqual(plainRun.task.taskId, 'run_plain', '撤销要打回原 run');
assert.strictEqual(plainRun.task.status, 'COMPLETED', '历史 run 是已结束状态');
assert.strictEqual(plainRun.task.plan, undefined, '没有方案卡就不该长出方案卡');
assert.strictEqual(plainRun.undo, true, '历史 run 允许尝试撤销（后端没记录时点击 toast 失败即可）');
const plainDone = doneRowOf(plainRun);
assert.strictEqual(plainDone.showDone, true, '完成行要显示（撤销入口挂在完成行里）');
assert.strictEqual(plainDone.canUndo, true, '撤销入口必须出现');

/* 7) 用户消息带 run_id 也不加任务；审核过的方案这次也带撤销 */
const userRun = historyMessage({ role: 'user', content: '帮我生成一张主图', run_id: 'run_plain' }, 7);
assert.strictEqual(userRun.task, undefined, 'user 消息不加 task');
assert.strictEqual(userRun.undo, undefined, 'user 消息不给撤销');
assert.strictEqual(approved.undo, true, '已批准的方案同样能撤销');
assert.strictEqual(doneRowOf(approved).canUndo, true);

console.log('history-restore ok：7 组断言通过');
