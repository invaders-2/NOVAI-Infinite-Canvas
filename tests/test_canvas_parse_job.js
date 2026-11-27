#!/usr/bin/env node
/* 解析任务可停、可恢复：
   1) data.parseJob 的生命周期（开始 → 停止 / 页面重开中断 → 同一模板重新解析 → 成功 / 失败清除）；
   2) 前端 storyboardTable.ts 与后端 main.py 的建表口径（标题 / 列 / 起止 roles=skip / 首帧 view=card）同一套；
   3) parseMedia.ts / TableNode.tsx 的落点（AbortController、停止 / 重新解析按钮只给视频解析表）。
   纯函数用 canvas 的 TypeScript 编译器转成 CJS 后直接跑，其余用源码断言，不依赖真实模型。 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
// 纯函数模块没有 import：用 canvas 的 TypeScript 编译器就地转成 CJS，CI 的 Node 20 也能 require
const ts = require(path.join(root, 'novai-canvas-ui/node_modules/typescript'));
const loadTs = (rel) => {
    const out = ts.transpileModule(read(rel), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const mod = { exports: {} };
    new Function('exports', 'module', 'require', out)(mod.exports, mod, require);
    return mod.exports;
};

(async () => {
    const jobs = loadTs('novai-canvas-ui/src/canvas/canvas-next/parseJob.ts');
    const board = loadTs('novai-canvas-ui/src/canvas/canvas-next/storyboardTable.ts');
    const allowed = ['storyboard', 'ecom', 'lite'];

    // ---- 1. parseJob：开始 ----
    const started = jobs.makeParseJob('ecom', 1700000000000);
    assert.deepStrictEqual(started, { startedAt: 1700000000000, template: 'ecom' }, '开始：记录开始时间和模板');
    let data = jobs.withParseJob({ table: { title: '解析 · 分镜表' } }, started);
    assert.deepStrictEqual(data.table, { title: '解析 · 分镜表' }, '写 parseJob 不能动 data.table');
    assert.deepStrictEqual(data.parseJob, started);

    // ---- 2. 进行中 ----
    const running = jobs.parseJobOf(data, allowed, 'storyboard');
    assert.deepStrictEqual(running, started, '进行中：从 data.parseJob 读回');
    assert.strictEqual(jobs.parseJobState(running, true, false), 'running');
    assert.strictEqual(jobs.parseElapsedSeconds(running.startedAt, running.startedAt + 4200), 4, '标题旁「解析中 · Ns」按 startedAt 算');

    // ---- 3. 页面重开：文档里的残留 job + 这次会话没在跑 = 中断 ----
    const reloaded = JSON.parse(JSON.stringify(data));
    const residual = jobs.parseJobOf(reloaded, allowed, 'storyboard');
    assert.deepStrictEqual(residual, started, '重开后 parseJob 仍在（跟着画布文档）');
    assert.strictEqual(jobs.parseJobState(residual, false, false), 'interrupted', '没在跑 + 有残留 = 解析中断');

    // ---- 4. 停止：abort 后清 parseJob，模板留到重新解析 ----
    const stoppedData = jobs.withParseJob(reloaded, null);
    assert.strictEqual('parseJob' in stoppedData, false, '停止 / 成功 / 失败都要把 parseJob 清掉');
    assert.strictEqual(jobs.parseJobOf(stoppedData, allowed, 'storyboard'), null);
    assert.strictEqual(jobs.parseJobState(null, false, true), 'stopped', '停止后 parseJob 已清，仍要显示「解析已停止」');

    // ---- 5. 重新解析：同一模板再跑一次 ----
    const resumed = jobs.makeParseJob(started.template, 1700000005000);
    const resumedData = jobs.withParseJob(stoppedData, resumed);
    assert.deepStrictEqual(jobs.parseJobOf(resumedData, allowed, 'storyboard'), resumed);
    assert.strictEqual(resumed.template, 'ecom', '重新解析沿用同一模板');
    assert.strictEqual(jobs.parseJobTemplate(resumed, undefined, 'lite'), 'ecom', '有 job 就用 job 的模板');
    assert.strictEqual(jobs.parseJobTemplate(null, 'lite', 'storyboard'), 'lite', '停止后从「刚停止」的模板接着跑');
    assert.strictEqual(jobs.parseJobTemplate(null, undefined, 'storyboard'), 'storyboard', '都没有才用本机当前设置');
    assert.strictEqual(jobs.parseJobState(resumed, true, false), 'running');
    assert.strictEqual('parseJob' in jobs.withParseJob(resumedData, null), false, '成功 / 失败后再次清除');

    // ---- 6. 脏数据：缺时间 / 时间非法当没有；模板不认识回退默认 ----
    assert.strictEqual(jobs.normalizeParseJob({ template: 'ecom' }, allowed, 'storyboard'), null);
    assert.strictEqual(jobs.normalizeParseJob({ startedAt: 0 }, allowed, 'storyboard'), null);
    assert.strictEqual(jobs.normalizeParseJob('x', allowed, 'storyboard'), null);
    assert.deepStrictEqual(jobs.normalizeParseJob({ startedAt: 1, template: 'nope' }, allowed, 'storyboard'),
        { startedAt: 1, template: 'storyboard' });
    assert.strictEqual(jobs.parseElapsedSeconds(0), 0);

    // ---- 7. 建表口径：标题 / 模板列 / 起止 skip / 首帧默认卡片视图 ----
    assert.strictEqual(board.TABLE_TITLE, '解析 · 分镜表');
    assert.deepStrictEqual([...board.PARSE_TEMPLATE_IDS], allowed);
    for (const tpl of board.PARSE_TEMPLATES) {
        const table = board.storyboardTableData(tpl.columns, [['1']]);
        assert.strictEqual(table.title, board.TABLE_TITLE);
        assert.deepStrictEqual(table.columns, tpl.columns);
        assert.deepStrictEqual(table.roles, tpl.columns.map((c) => (c === '起止' ? 'skip' : '')), tpl.id + '：只有起止列 skip');
        assert.strictEqual(table.view, 'card', tpl.id + '：带首帧默认创意视图');
        assert.strictEqual(table.rows.length, 1);
    }
    const legacy = board.storyboardTableData(['镜号', '画面描述'], [['1', 'a']]);
    assert.strictEqual('roles' in legacy, false, '没有起止列就不写 roles');
    assert.strictEqual('view' in legacy, false, '没有首帧列就不写 view');
    const rangeOnly = board.storyboardTableData(['镜号', '起止', '画面描述'], [['1', '0.0–1.0s', 'a']]);
    assert.deepStrictEqual(rangeOnly.roles, ['', 'skip', '']);
    assert.strictEqual('view' in rangeOnly, false);
    assert.deepStrictEqual(board.storyboardRoles(['镜号', '起止']), ['', 'skip']);
    assert.deepStrictEqual(board.storyboardTableData(['镜号', '首帧', '起止'], [['1', 'x', '0–1s']]).view, 'card');

    // ---- 8. 后端同口径（标题 / 起止 / 首帧 + 占位表先落再调模型） ----
    const mainSrc = read('main.py');
    assert(mainSrc.includes('CANVAS_ANALYZE_STORYBOARD_TITLE = "解析 · 分镜表"'));
    assert(mainSrc.includes('CANVAS_ANALYZE_STORYBOARD_SKIP_COLUMNS = ("起止",)'));
    assert(mainSrc.includes('def canvas_analyze_storyboard_meta(columns, title=None):'));
    assert(mainSrc.includes('def canvas_analyze_storyboard_table(columns, rows, title=None):'));
    const parseAt = mainSrc.indexOf('async def _canvas_action_parse(args):');
    assert(parseAt > 0, '找得到 _canvas_action_parse');
    const parseBlock = mainSrc.slice(parseAt, mainSrc.indexOf('async def _agent_tool_canvas_action_run', parseAt));
    assert(parseBlock.includes('canvas_analyze_storyboard_table(table_columns, rows, title)'), '占位 / 补建都走同一 helper');
    assert(parseBlock.includes('node = _add_table(canvas, columns, [], x, y)'), '占位表是空 rows');
    assert(parseBlock.includes('node["data"]["table"] = canvas_analyze_storyboard_table(columns, rows, title)'), '填表也走同一 helper');
    assert(parseBlock.indexOf('_agent_mutate_canvas(args["canvas_id"], _place)') < parseBlock.indexOf('await canvas_analyze_media('),
        '先落占位表再调模型');
    assert(parseBlock.indexOf('await canvas_analyze_media(') < parseBlock.indexOf('_agent_mutate_canvas(args["canvas_id"], _fill)'),
        '模型返回后再填表');

    // ---- 9. 前端落点：parseJob / AbortController / 停止 / 中断重解析 ----
    const media = read('novai-canvas-ui/src/canvas/canvas-next/ui/parseMedia.ts');
    const tableNode = read('novai-canvas-ui/src/canvas/canvas-next/ui/TableNode.tsx');
    const css = read('novai-canvas-ui/src/canvas/canvas-next/ui/canvas-next.css');

    assert(media.includes('const parseJobs = new Map<string, { controller: AbortController; canceled: boolean; template: ParseTemplate }>();'), '按表格节点记 AbortController + 模板');
    assert(media.includes('export const tableParseJob = (node: CanvasNode): ParseJob<ParseTemplate> | null => parseJobOf(node.data, PARSE_TEMPLATE_IDS, "storyboard");'));
    assert(media.includes('export const tableParseStopped = (tableId: string): boolean => stoppedTables.has(tableId);'));
    assert(media.includes('function writeParseJob(store: CanvasStore, tableId: string, job: ParseJob<ParseTemplate> | null): void'));
    assert(media.includes('withParseJob(n.data, job)'), 'parseJob 写在节点 data（跟着画布文档保存）');

    const stopAt = media.indexOf('export function stopTableParse');
    assert(stopAt > 0, '找得到 stopTableParse');
    const stopBlock = media.slice(stopAt, media.indexOf('/** 重新解析', stopAt));
    assert(stopBlock.includes('running.canceled = true;'));
    assert(stopBlock.includes('running.controller.abort();'), '停止要 abort 正在进行的 fetch');
    assert(stopBlock.includes('stoppedTables.set(tableId, running.template);'), '停止后仍记得这次用的模板');
    assert(stopBlock.includes('writeParseJob(store, tableId, null);'), '停止清除 parseJob');
    assert(stopBlock.includes('store.toast("已停止解析");'));

    const reAt = media.indexOf('export async function reparseTable');
    assert(reAt > 0, '找得到 reparseTable');
    const reBlock = media.slice(reAt, media.indexOf('/** 素材库页', reAt));
    assert(reBlock.includes('const template = parseJobTemplate(job, stoppedTables.get(tableId), getParseSettings().template);'), '重新解析优先用残留 / 停止时的模板');
    assert(reBlock.includes('runVideoParse(ctl, src, { table, template })'), '重新解析写回同一张表');
    assert(reBlock.includes('stoppedTables.delete(tableId);'));

    const vfAt = media.indexOf('async function runVideoParse');
    assert(vfAt > 0, '找得到 runVideoParse');
    const videoFlow = media.slice(vfAt, media.indexOf('/** 点「解析」', vfAt));
    assert(videoFlow.includes('writeParseJob(store, table.id, makeParseJob(template));'), '开始：写入 startedAt / template');
    assert(videoFlow.includes('signal: running.controller.signal'), '停止信号接进 requestParse 的 fetch');
    assert(videoFlow.includes('if (running.canceled) return;'), '停止后不再落结果 / 不再写失败');
    assert(videoFlow.includes('writeParseJob(store, table.id, null);'), '成功 / 失败 finally 清除 parseJob');
    assert(videoFlow.includes('writeTableFailure(store, table.id, reason);'), '失败保留原因');
    assert(videoFlow.indexOf('writeParseJob(store, table.id, makeParseJob(template));') < videoFlow.indexOf('store.setUI({ parsing: new Set([...store.state.ui.parsing, table.id]) });'),
        '先记 parseJob 再置「解析中」');
    assert(videoFlow.indexOf('createVideoTable(store, src, template)') < videoFlow.indexOf('store.setUI({ parsing: new Set([...store.state.ui.parsing, table.id]) });'),
        '先建占位表再置「解析中」');
    assert(!videoFlow.includes('removeNodes('), '停止 / 失败都不删表');

    // 图片解析（runParse）不改：没有 parseJob / 停止逻辑（切到视频流程的文档注释之前）
    const textFlow = media.slice(media.indexOf('async function runParse'), media.indexOf('/**\n * 视频解析专用流程'));
    assert(!textFlow.includes('parseJob'), '图片解析没有 parseJob');
    assert(!textFlow.includes('stopTableParse'), '图片解析没有停止按钮');

    assert(tableNode.includes('const parseJob = tableParseJob(node);'));
    assert(tableNode.includes('const parseState = parseJobState(parseJob, parsing, tableParseStopped(node.id));'));
    assert(tableNode.includes('data-parse-stop'), '标题旁有「停止」按钮');
    assert(tableNode.includes('解析已停止 · 重新解析'), '停止后显示「解析已停止 · 重新解析」');
    assert(tableNode.includes('解析中断 · 重新解析'), '重开页面显示「解析中断 · 重新解析」');
    assert(tableNode.includes('stopTableParse(ctl.store, nodeId)'));
    assert(tableNode.includes('void reparseTable(ctl, nodeId)'));
    assert(css.includes('.cn-root .tparse-stop,.cn-root .tparse-retry'), '停止 / 重新解析按钮有样式（软底，不描边）');

    console.log('[parse-job] 全部通过（parseJob 开始 → 停止 / 中断 → 同一模板重新解析 → 清除；前后端建表口径一致；停止只作用于视频解析表）');
})().catch((error) => { console.error(error); process.exit(1); });
