#!/usr/bin/env node
/*
 * 「以问答卡结束的一轮也要有撤销入口」纯函数单测。
 *
 * 判定逻辑在 novai-canvas-ui/src/canvas/tapnow/agentDone.ts（AgentPanel 与这份测试共用一份），
 * 这里逐条断言三种显示条件：完成行 / 撤销能力 / 问答卡下面那条撤销行。
 * 直接跑：node tests/test_agent_undo_entry.js
 */
'use strict';

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

let showDoneLine;
let canUndoRun;
let showQaUndoRow;

/** 读 agentDone.ts：Node 22+ 能直接 import .ts；CI 固定 Node 20（对齐 Electron 33），
 *  不认 .ts，于是用画布自带的 esbuild 现场转成 ESM 再 import（同一份源码，不复制逻辑）。 */
async function loadAgentDone(file) {
    try {
        return await import(pathToFileURL(file).href);
    } catch (error) {
        if (!/Unknown file extension|ERR_UNKNOWN_FILE_EXTENSION/.test(String((error && error.message) || error))) throw error;
    }
    const esbuild = require(path.join(__dirname, '..', 'novai-canvas-ui', 'node_modules', 'esbuild'));
    const source = fs.readFileSync(file, 'utf8');
    const { code } = await esbuild.transform(source, { loader: 'ts', format: 'esm', target: 'node20' });
    return import('data:text/javascript;base64,' + Buffer.from(code, 'utf8').toString('base64'));
}

before(async () => {
    const file = path.join(__dirname, '..', 'novai-canvas-ui', 'src', 'canvas', 'tapnow', 'agentDone.ts');
    const mod = await loadAgentDone(file);
    ({ showDoneLine, canUndoRun, showQaUndoRow } = mod);
});

/** 一条「做完了」的消息（最后一条助手消息、COMPLETED、用时 4.2 分） */
function doneMsg(over) {
    return {
        isLastAssistant: true,
        taskSettled: true,
        live: false,
        stopped: false,
        waitingQa: false,
        pendingPlan: false,
        took: 4.2,
        credits: undefined,
        taskStatus: 'COMPLETED',
        ...over,
    };
}

test('完成行：正常结束后显示，用时/积分/终态任一有证据即可', () => {
    assert.equal(showDoneLine(doneMsg()), true);
    assert.equal(showDoneLine(doneMsg({ taskStatus: 'SUCCEEDED', took: 0 })), true);
    assert.equal(showDoneLine(doneMsg({ taskStatus: '', took: 0, credits: 12 })), true);
    assert.equal(showDoneLine(doneMsg({ taskStatus: '', took: 0, credits: null })), false);
});

test('完成行：问答卡还开着时不显示（这一轮在等用户回答，不是完成）', () => {
    assert.equal(showDoneLine(doneMsg({ waitingQa: true, taskStatus: 'COMPLETED' })), false);
});

test('完成行：运行中 / 已停止 / 待确认方案 / 非最后一条都不显示', () => {
    assert.equal(showDoneLine(doneMsg({ live: true })), false);
    assert.equal(showDoneLine(doneMsg({ stopped: true })), false);
    assert.equal(showDoneLine(doneMsg({ pendingPlan: true })), false);
    assert.equal(showDoneLine(doneMsg({ isLastAssistant: false })), false);
    assert.equal(showDoneLine(doneMsg({ taskSettled: false, taskStatus: 'RUNNING' })), false);
});

test('撤销能力：终态 COMPLETED / SUCCEEDED 或有明确 undo=true 才有', () => {
    assert.equal(canUndoRun({ stopped: false, pendingPlan: false, taskStatus: 'COMPLETED' }), true);
    assert.equal(canUndoRun({ stopped: false, pendingPlan: false, taskStatus: 'SUCCEEDED' }), true);
    assert.equal(canUndoRun({ stopped: false, pendingPlan: false, taskStatus: 'RUNNING', undo: true }), true);
    assert.equal(canUndoRun({ stopped: false, pendingPlan: false, taskStatus: 'RUNNING' }), false);
    assert.equal(canUndoRun({ stopped: false, pendingPlan: false, taskStatus: '' }), false);
});

test('撤销能力：停止 / 待确认方案 / 后端说不可撤销都不显示', () => {
    assert.equal(canUndoRun({ stopped: true, pendingPlan: false, taskStatus: 'COMPLETED' }), false);
    assert.equal(canUndoRun({ stopped: false, pendingPlan: true, taskStatus: 'COMPLETED' }), false);
    assert.equal(canUndoRun({ stopped: false, pendingPlan: false, taskStatus: 'COMPLETED', undo: false }), false);
    assert.equal(canUndoRun({ stopped: false, pendingPlan: false, taskStatus: 'STOPPED', undo: true }), false);
});

/** 问答卡收尾：任务 COMPLETED、问答卡 open、本轮有 run id */
function qaDoneMsg(over) {
    return {
        waitingQa: true,
        isLastAssistant: true,
        taskSettled: true,
        live: false,
        stopped: false,
        pendingPlan: false,
        taskStatus: 'COMPLETED',
        undo: true,
        hasRunId: true,
        ...over,
    };
}

test('问答卡结束：有 run id + COMPLETED 时出现撤销行', () => {
    assert.equal(showQaUndoRow(qaDoneMsg()), true);
    assert.equal(showQaUndoRow(qaDoneMsg({ undo: undefined })), true);
    assert.equal(showQaUndoRow(qaDoneMsg({ taskStatus: 'SUCCEEDED', undo: undefined })), true);
});

test('问答卡结束：没有 run id（撤销无对象）不出现', () => {
    assert.equal(showQaUndoRow(qaDoneMsg({ hasRunId: false })), false);
});

test('问答卡结束：运行中 / 正在流式 / 已停止 / 待确认方案都不出现', () => {
    assert.equal(showQaUndoRow(qaDoneMsg({ taskSettled: false, taskStatus: 'RUNNING', undo: undefined })), false);
    assert.equal(showQaUndoRow(qaDoneMsg({ live: true })), false);
    assert.equal(showQaUndoRow(qaDoneMsg({ stopped: true })), false);
    assert.equal(showQaUndoRow(qaDoneMsg({ pendingPlan: true })), false);
    assert.equal(showQaUndoRow(qaDoneMsg({ undo: false })), false);
    assert.equal(showQaUndoRow(qaDoneMsg({ isLastAssistant: false })), false);
});

test('问答卡结束：问答卡没开着时交给完成行走（不重复渲染两条）', () => {
    assert.equal(showQaUndoRow(qaDoneMsg({ waitingQa: false })), false);
});
