#!/usr/bin/env node
/* 个人模板保存/套用：分组与堆叠(Stack) 的容器、children、data 不能丢。
   1) StackNode.subDoc：选中分组/堆叠保留容器本身 + 全部子孙（含嵌套、去重、防环）；只选组员/堆叠成员时自动补上整组（含外层分组），克隆出来和原画布一样；
   2) personalTemplates.templateDocument：group 原样保留 children/data；
   3) Chrome.asTplDoc / createFromTemplate：data 透传、深拷贝、children 重映射到新 id，kind 仍为 group。
   直接 transpile TS/TSX 后执行真实函数；只对无关依赖做 stub。跑法：node tests/test_canvas_template_group_stack.js */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const ts = require(path.join(root, 'novai-canvas-ui/node_modules/typescript'));
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function makeStub() {
    const fn = function () { return proxy; };
    const proxy = new Proxy(fn, {
        get(_target, key) {
            if (key === 'then') return undefined;
            if (key === '__esModule') return true;
            if (key === Symbol.toPrimitive) return () => '';
            return proxy;
        },
        apply() { return proxy; },
        construct() { return {}; },
    });
    return proxy;
}
function withFallback(overrides) {
    return new Proxy(overrides, {
        get(target, key) {
            if (key in target) return target[key];
            if (key === '__esModule') return true;
            if (key === 'then') return undefined;
            if (key === Symbol.toPrimitive) return () => '';
            return makeStub();
        },
    });
}
function loadTs(rel, resolveRequire) {
    const out = ts.transpileModule(read(rel), {
        fileName: rel,
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
    }).outputText;
    const mod = { exports: {} };
    const localRequire = (spec) => resolveRequire ? resolveRequire(spec) : makeStub();
    new Function('exports', 'module', 'require', out)(mod.exports, mod, localRequire);
    return mod.exports;
}

let pass = 0;
const ok = (cond, label) => { assert(cond, label); pass += 1; };
const deep = (a, b, label) => { assert.deepStrictEqual(a, b, label); pass += 1; };

// ---- 真实模块：groupFit（memberIdsDeep）与 StackNode（subDoc） ----
const groupFit = loadTs('novai-canvas-ui/src/canvas/canvas-next/groupFit.ts');
const stackNode = loadTs('novai-canvas-ui/src/canvas/canvas-next/ui/StackNode.tsx', (spec) => {
    if (spec === '../groupFit') return groupFit;
    return makeStub();
});
const personal = loadTs('novai-canvas-ui/src/canvas/canvas-next/personalTemplates.ts', (spec) => {
    if (spec === './model') return { cloneParams: (p) => structuredClone(p) };
    return makeStub();
});

// ---- 真实 Chrome.tsx：只 stub 无关依赖；model 提供 uid / cloneParams / defaultParams ----
let uidSeq = 0;
const modelStub = {
    uid: (prefix) => prefix + (++uidSeq),
    cloneParams: (p) => structuredClone(p),
    defaultParams: () => ({}),
    isGenKind: (k) => ['text', 'image', 'video', 'audio'].includes(k),
    inputsOf: () => [],
    NODE_TAG: {}, TYPE_ICON: {}, TYPE_LABEL: {},
};
const mentionsStub = { MENTION_RE: /@\{([A-Za-z0-9_-]+)(#[^}\n]{1,40})?\}/g, mentionToken: (id, sec) => '@{' + id + (sec || '') + '}', plainPrompt: (p) => p || '' };
const tableStub = {
    emptyTable: () => ({ title: '', columns: ['a'], rows: [['']] }),
    withTable: (node, table) => ({ ...node, data: { ...(node.data || {}), table } }),
};
const chrome = loadTs('novai-canvas-ui/src/canvas/canvas-next/ui/Chrome.tsx', (spec) => {
    if (spec === '../model') return withFallback(modelStub);
    if (spec === '../mentions') return withFallback(mentionsStub);
    if (spec === '../table') return withFallback(tableStub);
    return makeStub();
});

const leaf = (id, extra = {}) => ({ id, kind: 'text', x: 0, y: 0, w: 100, h: 60, text: id, ...extra });
const group = (id, children, extra = {}) => ({ id, kind: 'group', x: 0, y: 0, w: 300, h: 200, text: '分组', children, ...extra });
const edge = (from, to) => ({ id: from + '>' + to, from, to });
const idsOf = (doc) => new Set(doc.nodes.map((n) => n.id));
const sameSet = (actual, expected, label) => {
    assert.deepStrictEqual([...actual].sort(), [...expected].sort(), label);
    pass += 1;
};
const fakeStore = (doc) => ({ state: { doc }, node: (id) => doc.nodes.find((n) => n.id === id) });

// ---- 1. subDoc：普通分组 → 容器 + 全部子孙（含嵌套组） ----
{
    const nodes = [
        leaf('a'), leaf('b'), leaf('c'), leaf('outside'), leaf('z'),
        group('inner', ['b', 'c'], { x: 10, y: 10 }),
        group('outer', ['a', 'inner', 'missing'], { x: 20, y: 20 }),
        group('super', ['outer'], { x: 30, y: 30 }),
    ];
    const edges = [
        edge('a', 'b'), edge('b', 'c'), edge('a', 'outside'), edge('outside', 'c'),
        edge('c', 'a'), edge('outer', 'a'), edge('super', 'a'),
    ];
    const doc = { nodes, edges, comments: [] };
    const sub = stackNode.subDoc(fakeStore(doc), [nodes.find((n) => n.id === 'outer')]);
    sameSet(idsOf(sub), ['super', 'outer', 'a', 'inner', 'b', 'c'], '选中普通组：含 group 本身 + 全部子孙（含嵌套组）+ 外层分组 + 坏 child 不报错');
    ok(!idsOf(sub).has('missing'), '坏 children 引用不存在节点时不产生幽灵节点');
    ok(idsOf(sub).has('super'), '选中的分组本身也在外层组里：把外层整组一起带上');
    ok(!idsOf(sub).has('outside') && !idsOf(sub).has('z'), '未选中的外部节点不进来');
    const kept = sub.nodes.find((n) => n.id === 'outer');
    deep(kept.children, ['a', 'inner', 'missing'], 'group 的 children 顺序原样保留');
    sameSet(sub.edges.map((e) => e.id), ['a>b', 'b>c', 'c>a', 'outer>a', 'super>a'], '只保留两端都在结果里的连线');
    ok(sub.comments.length === 0, 'comments 清空（保持原行为）');
    // 输出按 doc.nodes 原顺序过滤
    deep(sub.nodes.map((n) => n.id), nodes.filter((n) => idsOf(sub).has(n.id)).map((n) => n.id), '节点保持文档顺序');
}

// ---- 2. 只选组员：自动补上所属分组（整个分组 + 容器），套用后和原画布一样 ----
{
    const nodes = [leaf('a'), leaf('b'), group('outer', ['a', 'b'])];
    const doc = { nodes, edges: [edge('a', 'b'), edge('a', 'outer')], comments: [] };
    const sub = stackNode.subDoc(fakeStore(doc), [nodes[0]]);
    sameSet(idsOf(sub), ['a', 'b', 'outer'], '只选分组里的一个组员：整组带进模板（含没被选中的 b 和容器 outer）');
    sameSet(sub.edges.map((e) => e.id), ['a>b', 'a>outer'], '补全后两端都在的连线都保留');
    deep(sub.nodes.find((n) => n.id === 'outer').children, ['a', 'b'], '补进来的分组 children 原样保留');
    // 嵌套：只选内层组员 → 内层 + 外层整组，一直到没有新的分组为止
    const nested = [leaf('a'), leaf('b'), leaf('c'), group('inner', ['b', 'c']), group('outer', ['a', 'inner'])];
    const got = stackNode.subDoc(fakeStore({ nodes: nested, edges: [], comments: [] }), [nested[1]]);
    sameSet(idsOf(got), ['a', 'b', 'c', 'inner', 'outer'], '只选嵌套组员：内层 + 外层整组都补上');
}

// ---- 2b. 完全在分组外的普通节点：仍然只存自己（不受影响） ----
{
    const nodes = [leaf('a'), leaf('outside'), group('outer', ['a'])];
    const doc = { nodes, edges: [edge('outside', 'a')], comments: [] };
    const sub = stackNode.subDoc(fakeStore(doc), [nodes[1]]);
    sameSet(idsOf(sub), ['outside'], '选分组外的自由节点：不会误带无关分组');
    deep(sub.edges, [], '只有一端在结果里的连线丢掉');
}

// ---- 3. 混合选中：分组带子孙 + 普通节点；嵌套成员不双份 ----
{
    const nodes = [
        leaf('a'), leaf('b'), leaf('c'), leaf('outside'),
        group('inner', ['b', 'c']), group('outer', ['a', 'inner']),
    ];
    const doc = { nodes, edges: [edge('a', 'b'), edge('a', 'outside'), edge('outer', 'b')], comments: [] };
    const sub = stackNode.subDoc(fakeStore(doc), [nodes.find((n) => n.id === 'inner'), nodes.find((n) => n.id === 'outside'), nodes.find((n) => n.id === 'c')]);
    sameSet(idsOf(sub), ['inner', 'b', 'c', 'outside', 'outer', 'a'], '混合选中：inner 分组 + 成员 c + 外部节点 → 自动补外层 outer 整组（a 也带上）');
    deep(sub.nodes.length, 6, '混合选中无重复节点');
}

// ---- 4. 堆叠：保留 data.stack 的 group + 全部成员 + children 顺序 ----
{
    const a = leaf('a', { text: 'A' }), b = leaf('b', { text: 'B' }), c = leaf('c', { text: 'C' });
    const s = group('stack1', ['c', 'a', 'b'], { text: '堆叠', data: { stack: true, color: '#3388ff' } });
    const outside = leaf('outside');
    const doc = { nodes: [a, b, c, s, outside], edges: [edge('a', 'b'), edge('b', 'c'), edge('b', 'outside')], comments: [] };
    const sub = stackNode.subDoc(fakeStore(doc), [s]);
    sameSet(idsOf(sub), ['stack1', 'a', 'b', 'c'], '堆叠：容器 group + 全部成员');
    const subMember = stackNode.subDoc(fakeStore(doc), [a]);
    sameSet(idsOf(subMember), ['stack1', 'a', 'b', 'c'], '只选堆叠里一个成员：整个堆叠（data.stack 容器）一起带进模板');
    ok(subMember.nodes.find((n) => n.id === 'stack1').data.stack === true, '补进来的堆叠 data.stack 仍在');
    const got = sub.nodes.find((n) => n.id === 'stack1');
    ok(got.kind === 'group', '堆叠容器在子文档里 kind 仍为 group');
    ok(got.data && got.data.stack === true, '子文档保留 data.stack === true');
    ok(got.data.color === '#3388ff', '子文档保留分组 data 的其它字段');
    deep(got.children, ['c', 'a', 'b'], '堆叠 children 顺序原样保留');
    sameSet(sub.edges.map((e) => e.id), ['a>b', 'b>c'], '堆叠子文档只留成员间连线');
}

// ---- 5. 循环引用 / 自引用安全，不重复 ----
{
    const nodes = [
        leaf('n1'), leaf('n2'), leaf('n3'), leaf('lone'),
        group('A', ['B', 'n1', 'n1', 'ghost', 'A']),
        group('B', ['A', 'n2']),
        group('Self', ['Self', 'n3']),
    ];
    const doc = { nodes, edges: [], comments: [] };
    const subA = stackNode.subDoc(fakeStore(doc), [nodes.find((n) => n.id === 'A')]);
    sameSet(idsOf(subA), ['A', 'B', 'n1', 'n2'], 'A↔B 循环 + 自引用 + 重复 + 坏 child：安全终止、去重、不纳入无关节点');
    const subSelf = stackNode.subDoc(fakeStore(doc), [nodes.find((n) => n.id === 'Self')]);
    sameSet(idsOf(subSelf), ['Self', 'n3'], '自引用分组安全终止');
    const subBoth = stackNode.subDoc(fakeStore(doc), [nodes.find((n) => n.id === 'A'), nodes.find((n) => n.id === 'Self')]);
    sameSet(idsOf(subBoth), ['A', 'B', 'Self', 'n1', 'n2', 'n3'], '多个循环选区一起也安全去重');
    const noChildren = stackNode.subDoc(fakeStore(doc), [{ id: 'empty-group', kind: 'group', x: 0, y: 0, w: 10, h: 10, text: '' }]);
    deep(noChildren.nodes.length, 0, '选中文档里不存在的空分组不报错');
}

// ---- 6. templateDocument：group 保留 children + data（包括 stack / 颜色） ----
{
    const s = group('stack1', ['c', 'a', 'b'], { text: '堆叠', data: { stack: true, color: '#3388ff', meta: { nested: 1 } } });
    const a = leaf('a', { text: 'A', data: { gen: { prompt: 'hello', title: 'A' } } });
    const b = leaf('b'), c = leaf('c');
    const doc = { nodes: [a, b, c, s], edges: [edge('a', 'b'), edge('a', 'ghost')], comments: [{ id: 'cm', text: 'hi', x: 0, y: 0, createdAt: 1, clientId: 'c' }] };
    const saved = personal.templateDocument(doc);
    const g = saved.nodes.find((n) => n.id === 'stack1');
    ok(!!g, 'templateDocument 输出含 group 节点');
    deep(g.children, ['c', 'a', 'b'], 'templateDocument 保留 group children 顺序');
    ok(g.data && g.data.stack === true && g.data.color === '#3388ff' && g.data.meta.nested === 1, 'templateDocument 保留 group data.stack / 颜色等');
    const textNode = saved.nodes.find((n) => n.id === 'a');
    ok(textNode.data && textNode.data.gen && textNode.data.gen.prompt === 'hello', '非分组节点仍按原逻辑产出 data.gen');
    sameSet(saved.edges.map((e) => e.id), ['a>b'], 'templateDocument 只留两端都在的连线');
    const roundtrip = JSON.parse(JSON.stringify(saved));
    const g2 = roundtrip.nodes.find((n) => n.id === 'stack1');
    ok(g2.data.stack === true && Array.isArray(g2.children), 'JSON 序列化往返后 group data/children 仍在');

    // P4：改过名的分组 / 堆叠（名字在 text）保存个人模板时要补 title，且不改 text
    const renamed = group('renamed', ['a'], { text: '主视觉', data: { stack: true } });
    const renamedSaved = personal.templateDocument({ nodes: [a, renamed], edges: [] });
    const rg = renamedSaved.nodes.find((n) => n.id === 'renamed');
    ok(rg.title === '主视觉', 'templateDocument 给 group 补 title（取改名后的 text）');
    ok(rg.text === '主视觉', 'templateDocument 不改 group 的 text');
    const titled = group('titled', ['a'], { text: '旧名', title: '已有标题' });
    const titledSaved = personal.templateDocument({ nodes: [a, titled], edges: [] });
    ok(titledSaved.nodes.find((n) => n.id === 'titled').title === '已有标题', 'group 已有 title 时优先保留');
    const untitled = group('untitled', ['a'], { text: '' });
    const untitledSaved = personal.templateDocument({ nodes: [a, untitled], edges: [] });
    ok(untitledSaved.nodes.find((n) => n.id === 'untitled').title === '', 'group 的 title 与 text 都为空时 title 为空串（预览再接兜底）');
    const renamedJson = JSON.parse(JSON.stringify(renamedSaved));
    ok(renamedJson.nodes.find((n) => n.id === 'renamed').title === '主视觉', '模板 JSON 往返后改名仍在 title');
}

// ---- 7. asTplDoc + createFromTemplate：端到端 subDoc → templateDocument → asTplDoc → 套用 ----
let uidReset = () => { uidSeq = 0; };
function makeCtl() {
    const apps = [];
    const store = {
        state: { doc: { nodes: [], edges: [], comments: [] } },
        defaultModel: () => 'm',
        newNode(kind, x, y, fields) {
            return { kind, x, y, w: fields.w, h: fields.h, text: fields.title || '', ...fields };
        },
        addNodes(nodes, edges) {
            store.state.doc = { nodes: [...store.state.doc.nodes, ...nodes], edges: [...store.state.doc.edges, ...edges], comments: [] };
            apps.push({ nodes: nodes.slice(), edges: edges.slice() });
        },
        node(id) { return store.state.doc.nodes.find((n) => n.id === id); },
        modelOf: () => null,
        patchGen: () => {},
        setUI: () => {},
    };
    const ctl = { store, center: () => ({ x: 500, y: 400 }), fitTo: () => {} };
    return { ctl, store, apps };
}
{
    uidReset();
    const a = leaf('a', { title: 'A' }), b = leaf('b', { title: 'B' }), c = leaf('c', { title: 'C' });
    const s = group('stack1', ['c', 'a', 'b'], { text: '堆叠', title: '我的堆叠', data: { stack: true, color: '#3388ff', meta: { tags: ['x'], palette: { accent: '#f00' } } } });
    const inner = group('inner', ['b'], { text: '', title: '' });
    const outer = group('outer', ['inner', 'c'], { text: '自定义', title: '', data: { color: 'green' } });
    const plain = group('plain', [], { text: '', title: '' });
    const sourceDoc = { nodes: [a, b, c, s, inner, outer, plain], edges: [edge('a', 'b'), edge('c', 'a')], comments: [] };
    const sub = stackNode.subDoc(fakeStore(sourceDoc), [s, inner, outer, plain]);
    sameSet(idsOf(sub), ['stack1', 'a', 'b', 'c', 'inner', 'outer', 'plain'], '端到端：subDoc 保留堆叠 + 嵌套组 + 空组容器');
    const saved = personal.templateDocument(sub);
    const parsed = chrome.asTplDoc(JSON.parse(JSON.stringify(saved)));
    ok(parsed && parsed.nodes.length === saved.nodes.length, 'asTplDoc 接受保存后的模板文档');
    const parsedStack = parsed.nodes.find((n) => n.id === 'stack1');
    ok(parsedStack.data && parsedStack.data.stack === true && parsedStack.data.meta.palette.accent === '#f00', 'asTplDoc 原样透传 group 的 data（stack / 嵌套颜色）');
    deep(parsedStack.children, ['c', 'a', 'b'], 'asTplDoc 保留 children 顺序');

    const tpl = { id: 'tpl1', name: '测试模板', summary: '', tags: [], chips: [], category: '', steps: [], publishedAt: 0, nodes: parsed.nodes.length, edges: parsed.edges.length, doc: parsed };
    const snapshot = JSON.stringify(parsed);
    const { ctl, store, apps } = makeCtl();
    const made = chrome.createFromTemplate(ctl, tpl);
    ok(made.nodes === parsed.nodes.length, 'createFromTemplate 创建的节点数一致');
    ok(made.edges === parsed.edges.length, 'createFromTemplate 创建的连线数一致');
    const first = apps[0];
    const madeById = new Map(first.nodes.map((n) => [n.id, n]));
    const madeStack = first.nodes.find((n) => n.kind === 'group' && n.data && n.data.stack === true);
    ok(!!madeStack, '套用后堆叠 group 仍带 data.stack === true');
    ok(madeStack.kind === 'group', '套用后 kind 仍为 group');
    ok(madeStack !== parsedStack && madeStack.id !== 'stack1', '套用后 group 换成了新节点 / 新 id');
    deep(madeStack.data, parsedStack.data, '套用后 group data 内容完整保留');
    ok(madeStack.data !== parsedStack.data && madeStack.data.meta !== parsedStack.data.meta && madeStack.data.meta.palette !== parsedStack.data.meta.palette, '套用后 group data 深拷贝（不与模板共享引用）');
    ok(madeStack.text === '我的堆叠', '分组文字仍优先 title');
    ok(madeStack.children.length === 3 && madeStack.children.every((id) => madeById.has(id)), '堆叠 children 全部重映射到存在的新节点 id');
    ok(madeStack.children.every((id) => !['a', 'b', 'c'].includes(id)), 'children 不再指向旧 id');
    deep(madeStack.children.map((id) => madeById.get(id).title), ['c', 'a', 'b'], 'children 顺序与模板一致（c,a,b）');
    deep([...new Set(madeStack.children)], madeStack.children, 'children 无重复');

    const groups = first.nodes.filter((n) => n.kind === 'group');
    const madeOuter = groups.find((n) => n.id !== madeStack.id && madeById.get(n.children[0] || '')?.kind === 'group');
    ok(!!madeOuter, '嵌套 group 被建立');
    ok(madeOuter.data && madeOuter.data.color === 'green', '嵌套普通分组保留 data.color');
    deep(madeOuter.children.map((id) => madeById.get(id).kind), ['group', 'text'], '外层 group children 重映射并含嵌套 group');
    const madeInner = madeById.get(madeOuter.children[0]);
    ok(madeInner && madeInner.kind === 'group' && madeInner.children.length === 1 && madeById.has(madeInner.children[0]), '内层 group children 重映射到新节点');
    ok(madeInner.data === undefined, '内层组原本没有 data 时不凭空加 data');
    ok(madeOuter.text === '自定义', 'title 为空时用 text 作为分组文字');
    const emptyGroup = groups.find((n) => n.children.length === 0 && n.id !== madeStack.id);
    ok(emptyGroup && emptyGroup.text === '分组', 'title / text 都为空时仍叫「分组」');
    ok(emptyGroup.data === undefined, '无数据的普通组不凭空加 data');
    deep(first.nodes.map((n) => n.text).filter(Boolean).length, first.nodes.length, '每个节点都有文字');

    // 连线重映射到新 id
    for (const e of first.edges) {
        ok(typeof e.id === 'string' && e.id.length > 0, '新连线有 id');
        ok(madeById.has(e.from) && madeById.has(e.to), '连线两端都指向新节点');
        ok(!['a', 'b', 'c'].includes(e.from) && !['a', 'b', 'c'].includes(e.to), '连线不再指向旧 id');
    }
    ok(first.edges.length === 2, '只保留合法的 2 条连线');
    ok(JSON.stringify(parsed) === snapshot, '套用不修改模板源数据');

    // ---- 8. 同一模板反复套用：两次的 group data / 嵌套对象互不共享 ----
    const made2 = chrome.createFromTemplate(ctl, tpl);
    ok(made2.nodes === parsed.nodes.length, '同一模板第二次套用成功');
    const second = apps[1];
    const stack2 = second.nodes.find((n) => n.kind === 'group' && n.data && n.data.stack === true);
    ok(!!stack2 && stack2.id !== madeStack.id, '第二次套用给新 id');
    ok(stack2.data !== madeStack.data && stack2.data.meta !== madeStack.data.meta && stack2.data.meta.palette !== madeStack.data.meta.palette, '两次套用之间 group data 不共享引用');
    madeStack.data.meta.palette.accent = '#000';
    madeStack.data.stack = false;
    ok(stack2.data.meta.palette.accent === '#f00' && stack2.data.stack === true, '改第一次套用的 data 不影响第二次');
    const parsedAgain = chrome.asTplDoc(JSON.parse(snapshot));
    ok(parsedAgain.nodes.find((n) => n.id === 'stack1').data.meta.palette.accent === '#f00', '改套用结果不影响模板源 data');
}

// ---- 9. 克隆到当前画布（分享预览 / 社区作品共用 cloneWorkflowForImport）：分组重映射、data 保留 ----
{
    let seq = 0;
    const a9 = leaf('a9'), b9 = leaf('b9');
    const g9 = group('g9', ['b9', 'a9'], { text: '我的分组', data: { stack: true, color: '#3388ff' } });
    const src = { nodes: [a9, b9, g9, leaf('out9')], edges: [edge('a9', 'b9'), edge('b9', 'out9')], comments: [] };
    const made = personal.cloneWorkflowForImport(src, { x: 1000, y: 600 }, (p) => p + '_' + (++seq));
    const byNew = new Map(made.nodes.map((n) => [n.id, n]));
    const ng = made.nodes.find((n) => n.kind === 'group');
    ok(!!ng, '克隆到当前画布后有 group 节点');
    ok(ng.id !== 'g9', '克隆后 group 换新 id');
    ok(ng.data && ng.data.stack === true && ng.data.color === '#3388ff', '克隆后 group 的 data / stack 原样保留');
    deep(ng.children.map((id) => byNew.get(id).text), ['b9', 'a9'], '克隆后 children 重映射到新节点，顺序保留');
    ok(ng.children.every((id) => !['a9', 'b9'].includes(id)), 'children 不再指向旧 id');
    ok(made.edges.every((e) => byNew.has(e.from) && byNew.has(e.to)), '克隆后连线都指向新节点');
    ok(made.nodes.some((n) => n.text === 'out9'), '不在分组里的节点也一起克隆');
}

// ---- 10. 端到端：只选组员 → subDoc 自动补组 → templateDocument → asTplDoc → createFromTemplate ----
{
    const a10 = leaf('a10'), b10 = leaf('b10');
    const g10 = group('g10', ['a10', 'b10'], { text: '整组', data: { color: '#abc' } });
    const src10 = { nodes: [a10, b10, g10, leaf('x10')], edges: [edge('a10', 'b10')], comments: [] };
    const sub10 = stackNode.subDoc(fakeStore(src10), [a10]);
    ok(sub10.nodes.some((n) => n.id === 'g10'), '端到端：只选组员时 subDoc 已经带上分组');
    ok(!sub10.nodes.some((n) => n.id === 'x10'), '端到端：不带选区外的自由节点');
    const saved10 = personal.templateDocument(sub10);
    const parsed10 = chrome.asTplDoc(JSON.parse(JSON.stringify(saved10)));
    const tpl10 = { id: 'tpl10', name: '补组模板', summary: '', tags: [], chips: [], category: '', steps: [], publishedAt: 0,
        nodes: parsed10.nodes.length, edges: parsed10.edges.length, doc: parsed10 };
    const made10 = makeCtl();
    chrome.createFromTemplate(made10.ctl, tpl10);
    const out10 = made10.apps[0].nodes;
    const og = out10.find((n) => n.kind === 'group');
    ok(!!og && og.data && og.data.color === '#abc' && og.text === '整组', '端到端：套用模板后分组容器 / data / 名字都在');
    ok(og.children.length === 2 && og.children.every((id) => out10.some((n) => n.id === id)), '端到端：套用后 children 指向新节点');
    ok(out10.length === 3, '端到端：套用出来的节点数 = 分组 + 2 个组员');
}

console.log('');
console.log('模板保存/套用分组堆叠回归：' + pass + ' 项通过');
