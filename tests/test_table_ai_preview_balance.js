#!/usr/bin/env node
/*
 * 选区批量改（TableAiToolbar.openPreview）的余额刷新 + 修复不带图：
 * 用 esbuild 把真实的 TableAi.tsx 打出来，React 换成极简替身（只跑组件函数拿元素树，不渲染 DOM），
 * 找到「生成预览」按钮点下去，跑真实的 openPreview 流程。
 *
 *   node tests/test_table_ai_preview_balance.js
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');

const ROOT = path.join(__dirname, '..');
const UI = path.join(ROOT, 'novai-canvas-ui', 'src');
const NEXT = path.join(UI, 'canvas', 'canvas-next');
const STUB = path.join(os.tmpdir(), 'novai-react-stub-' + process.pid + '.mjs');
// 极简 React 替身：只给「把组件函数跑一遍、拿到元素树」用（没有 DOM / 没有真实渲染）。
// useState 的初值按 globalThis.__reactStubStates 队列给，便于测试把输入框状态填好。
fs.writeFileSync(STUB, [
    'export function useState(initial) {',
    '    const values = globalThis.__reactStubStates || [];',
    '    const at = globalThis.__reactStubCursor || 0;',
    '    globalThis.__reactStubCursor = at + 1;',
    '    const value = at < values.length ? values[at] : (typeof initial === "function" ? initial() : initial);',
    '    return [value, () => {}];',
    '}',
    'export function useRef(value) { return { current: value === undefined ? null : value }; }',
    'export function useCallback(fn) { return fn; }',
    'export function useMemo(fn) { return fn(); }',
    'export function useEffect() {}',
    'export function useLayoutEffect() {}',
    'export function useSyncExternalStore(_sub, get) { return get(); }',
    'export function useReducer(reducer, initial) { return [initial, () => {}]; }',
    'export function memo(component) { return component; }',
    'export function forwardRef(component) { return component; }',
    'export function createContext(defaultValue) { return { Provider: "Provider", Consumer: "Consumer", _currentValue: defaultValue }; }',
    'export function useContext(ctx) { return ctx ? ctx._currentValue : undefined; }',
    'export const Children = {',
    '    toArray: (c) => (Array.isArray(c) ? c : c === null || c === undefined ? [] : [c]),',
    '    map: (c, fn) => (Array.isArray(c) ? c : c === null || c === undefined ? [] : [c]).map(fn),',
    '    count: (c) => (Array.isArray(c) ? c.length : c === null || c === undefined ? 0 : 1),',
    '    only: (c) => c,',
    '};',
    'export function cloneElement(el, props, ...children) {',
    '    const next = { ...(el || {}), props: { ...((el && el.props) || {}), ...(props || {}) } };',
    '    if (children.length) next.props.children = children.length === 1 ? children[0] : children;',
    '    return next;',
    '}',
    'export function isValidElement(el) { return Boolean(el) && typeof el === "object" && "type" in el; }',
    'export const Fragment = Symbol.for("react.fragment");',
    'export function jsx(type, props, key) { return { type, props: props || {}, key }; }',
    'export const jsxs = jsx;',
    'export const jsxDEV = jsx;',
    'export default { useState, useRef, useCallback, useMemo, useEffect, useLayoutEffect, useSyncExternalStore, memo, createContext, useContext, Children, cloneElement, isValidElement, Fragment, jsx, jsxs };',
].join(String.fromCharCode(10)));

function loadUi() {
    const entry = path.join(os.tmpdir(), 'novai-table-ai-preview-entry-' + process.pid + '.ts');
    fs.writeFileSync(entry, 'export * as TableAi from ' + JSON.stringify(path.join(NEXT, 'ui', 'TableAi.tsx')) + ';'
        + String.fromCharCode(10)
        + 'export * as storeMod from ' + JSON.stringify(path.join(NEXT, 'store.ts')) + ';'
        + String.fromCharCode(10)
        + 'export * as model from ' + JSON.stringify(path.join(NEXT, 'model.ts')) + ';'
        + String.fromCharCode(10)
        + 'export * as table from ' + JSON.stringify(path.join(NEXT, 'table.ts')) + ';');
    try {
        const result = esbuild.buildSync({
            entryPoints: [entry],
            bundle: true,
            platform: 'node',
            format: 'cjs',
            write: false,
            logLevel: 'silent',
            alias: { react: STUB, 'react/jsx-runtime': STUB, 'react/jsx-dev-runtime': STUB, 'react-dom': STUB, 'react-dom/client': STUB },
        });
        const loaded = { exports: {} };
        new Function('module', 'exports', 'require', result.outputFiles[0].text)(loaded, loaded.exports, require);
        return loaded.exports;
    } finally {
        fs.unlinkSync(entry);
    }
}

const mod = loadUi();
const { TableAi, storeMod, model, table } = mod;

const TXT = model.specFor({ configId: 'comfly::test-chat', label: 'test-chat', vendor: 'ComFly', kind: 'text', specSource: 'spec', vision: true });

function aiTableDoc() {
    return {
        nodes: [{
            id: 'tt1', kind: 'table', x: 0, y: 0, w: 520, h: 320, text: '多维表格',
            data: {
                table: {
                    kind: 'table', version: 1, title: '多维表格', columns: ['提示词', '场景'], roles: ['prompt', ''],
                    rows: [['猫', '窗边的猫'], ['狗', '草地上的狗'], ['鸟', '树上的鸟']],
                },
                gen: { title: '多维表格', prompt: '', params: {}, hist: [], hi: 0, order: [] },
            },
        }],
        edges: [], comments: [],
    };
}
function aiBackend() {
    return {
        kind: 'bridge', available: () => true, listModels: async () => [TXT],
        loadDoc: async () => ({ doc: aiTableDoc(), version: 1, source: 'bridge' }),
        saveDoc: async (_c, _d, version) => ({ ok: true, version: (version || 0) + 1 }),
        generate: async () => { throw new Error('选区改写不该走 generate'); },
        editImage: async () => { throw new Error('不该走 editImage'); },
        importAsset: async (_c, url) => url, importRemote: async (_c, url) => url, resolveAsset: async (ref) => ref,
        cancelTask: async () => undefined, listCanvasTasks: async () => [], resumeTask: async () => { throw new Error('不该续任务'); },
    };
}

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check, label, ms = 3000) {
    const started = Date.now();
    while (Date.now() - started < ms) { if (check()) return; await tick(10); }
    throw new Error('等待超时：' + label);
}

function findByButton(node, predicate) {
    if (!node || typeof node !== 'object') return null;
    if (node.type === 'button' && node.props && predicate(node.props)) return node;
    const children = node.props ? node.props.children : null;
    const list = Array.isArray(children) ? children : children === undefined || children === null ? [] : [children];
    for (const child of list) {
        const hit = findByButton(child, predicate);
        if (hit) return hit;
    }
    return null;
}

function textOfChildren(node) {
    const children = node && node.props ? node.props.children : null;
    const list = Array.isArray(children) ? children : [children];
    return list.map((c) => (typeof c === 'string' ? c : '')).join('');
}

async function openPreviewWith(handler) {
    const posts = [];
    const toasts = [];
    let cloudFetches = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
        const href = String(url);
        posts.push({ url: href, init });
        if (href.startsWith('/api/cloud/me')) { cloudFetches += 1; return { ok: false, status: 500, json: async () => ({}) }; }
        return handler(href, init);
    };
    const store = new storeMod.CanvasStore(aiBackend(), 'canvas-ai-preview-ui', '选区改写');
    store.set({ doc: aiTableDoc(), loaded: true, models: [TXT] });
    const originalToast = store.toast.bind(store);
    store.toast = (html, ms) => { toasts.push(String(html)); originalToast(html, ms); };
    const node = store.node('tt1');
    globalThis.__reactStubStates = ['把颜色写得更暖', false];
    globalThis.__reactStubCursor = 0;
    const tree = TableAi.TableAiToolbar({
        store, nodeId: 'tt1', table: table.tableOf(node),
        sel: { r0: 0, c0: 1, r1: 0, c1: 1 },
        rootRef: { current: null }, gridRef: { current: null }, busy: false, onClear: () => undefined,
    });
    const button = findByButton(tree, (props) => String(props.title || '').includes('按这句要求生成改动预览'));
    assert.ok(button, '要能找到「生成预览」按钮（找不到说明替身渲染失败）');
    assert.ok(textOfChildren(button).includes('生成预览'), '按钮文案是生成预览');
    button.props.onClick();
    return { posts, toasts, store, cloudFetches: () => cloudFetches, restore: () => { globalThis.fetch = originalFetch; } };
}

(async () => {
    // ── 成功路径：修复 1 次（不带图）、openPreview 的 finally 刷余额 ───────────────────────
    {
        const run = await openPreviewWith((url, init) => {
            const body = JSON.parse(String(init.body));
            const repair = /上一次的输出无法解析/.test(String(body.message));
            return { ok: true, status: 200, json: async () => ({ text: repair ? '{"values":[{"row":1,"col":2,"value":"暖光下的猫"}]}' : '坏输出' }) };
        });
        await waitFor(() => run.posts.filter((p) => p.url.startsWith('/api/canvas-llm')).length === 2 && run.cloudFetches() > 0, 'openPreview 发完请求并刷余额');
        const llm = run.posts.filter((p) => p.url.startsWith('/api/canvas-llm')).map((p) => JSON.parse(String(p.init.body)));
        assert.equal(llm.length, 2, '解析失败只补发 1 次修复（实际 ' + llm.length + ' 次）');
        assert.ok(/上一次的输出无法解析/.test(String(llm[1].message)), '第 2 次是修复');
        assert.deepEqual(llm[1].images, [], '选区修复显式不带图');
        assert.equal(llm[0].max_tokens, 8192, '非流式请求带 max_tokens');
        assert.ok(run.cloudFetches() > 0, 'openPreview 结束时必须刷新云端余额（finally）');
        assert.equal(run.toasts.length, 0, '成功路径不该有错误 toast：' + run.toasts.join(' | '));
        run.restore();
    }

    // ── 失败路径：模型两次都解析不出来 → 报错 toast，但 finally 仍刷余额 ────────────────────
    {
        const run = await openPreviewWith(() => ({ ok: true, status: 200, json: async () => ({ text: '始终不是 JSON' }) }));
        await waitFor(() => run.cloudFetches() > 0 && run.toasts.length > 0, '失败路径结束');
        const llm = run.posts.filter((p) => p.url.startsWith('/api/canvas-llm'));
        assert.equal(llm.length, 2, '失败也只补发 1 次修复（实际 ' + llm.length + ' 次）');
        assert.ok(run.toasts.some((t) => /JSON|解析/.test(t)), '失败要提示用户：' + run.toasts.join(' | '));
        assert.ok(run.cloudFetches() > 0, '失败路径也要刷新余额');
        run.restore();
    }

    console.log('table-ai-preview ok：openPreview 的请求 / 修复不带图 / 余额刷新断言通过');
})().catch((error) => {
    console.error(error && error.stack || error);
    process.exit(1);
});
