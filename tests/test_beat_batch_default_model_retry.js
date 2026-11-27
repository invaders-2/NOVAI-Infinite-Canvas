#!/usr/bin/env node
/* 「多维表格 + 批量」默认模型与限流重试回归（静态断言，不联网）：
   R1. 后端把批量默认模型解析成「设置 > 主用平台 > 有 key 的平台」，不再按平台清单第一个（ModelScope 免费档）；
   R2. 画布 autorun 读 agentRun.model，且用户在这张画布显式选过的默认模型排在最前；
   R3. 批量行遇到上游 429 会退避重试并把后面的行放慢（不再一行撞 429 整批复跑失败）；
   R4. 每行 task_id 落进 journal 与 agentDone.rows，助手能看到「第几行 / 哪个任务 / 为什么失败」。
   跑法：node tests/test_beat_batch_default_model_retry.js */
'use strict';
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');

let pass = 0;
const fails = [];
const ok = (cond, label) => { if (cond) pass += 1; else fails.push(label); };

const mainSrc = read('main.py');
const autorunSrc = read('novai-canvas-ui/src/canvas/canvas-next/agent/autorun.ts');
const engineSrc = read('novai-canvas-ui/src/canvas/canvas-next/engine.ts');
const tableSrc = read('novai-canvas-ui/src/canvas/canvas-next/table.ts');
const canvasJs = read('static/novai-canvas/canvas.js');

console.log('[R1] 后端批量默认模型解析');
ok(/def _agent_beat_default_media_model\(/.test(mainSrc), '有批量默认模型解析函数');
ok(/for provider in providers:\s*\n\s*pid = str\(provider.get\("id"\) or ""\).strip\(\)\s*\n\s*if pid and provider.get\("primary"\)/.test(mainSrc),
   '主用平台（primary）优先，不按清单第一个');
ok(/_agent_beat_default_media_model\(field="image_models"\)/.test(mainSrc), '默认值字段可切图片 / 视频');
ok(/def _agent_beat_batch_run_flag\(/.test(mainSrc), '有把默认模型写进 agentRun 标记的函数');
ok(/_agent_beat_batch_run_flag\(args\["media"\], params\)/.test(mainSrc), 'batch_generate 用同一套标记');
ok(/_agent_beat_batch_run_flag\(media, _agent_beat_gen\(node\).get\("params"\) or \{\}\)/.test(mainSrc), 'run_batch 也带默认模型');
ok(/if not str\(\(params or \{\}\).get\("model"\) or ""\).strip\(\):/.test(mainSrc), '只在节点没写死模型时才塞默认值');

console.log('[R2] 画布 autorun 的取值顺序');
ok(/const flags = new Map<string, Flag>\(\)/.test(autorunSrc), '清标记前留一份 agentRun');
ok(/flags\.set\(n\.id, flag \|\| \{\}\)/.test(autorunSrc), '标记按节点缓存');
ok(/function agentModelFor\(store: CanvasStore, kind: GenKind, flagModel: string\)/.test(autorunSrc), '有统一的模型取值函数');
ok(/if \(explicitId\) return \{ spec: store\.defaultModel\(kind\), source: "canvas-default" \};/.test(autorunSrc), '用户画布默认排第一');
ok(/if \(flagged\) return \{ spec: flagged, source: "agent-flag" \};/.test(autorunSrc), '后端给的默认排第二');
ok(/source: "list-first"/.test(autorunSrc), '列表第一个只做兜底');
ok(/ensureAgentModel\(store, id, flags\.get\(id\)\)/.test(autorunSrc), '批量 / 单节点都在执行前补模型');
ok(/function ensureAgentModel\(store: CanvasStore, id: string, flag: Flag \| undefined\)/.test(autorunSrc), '补模型函数按节点 flag 取值');
ok(/if \(data\.agentRun \|\| \(Array\.isArray\(data\.agentRunQueue\)/.test(read('novai-canvas-ui/src/canvas/canvas-next/model.ts')),
   '旧画布迁移不再抢在 autorun 前面把 agentRun 节点的模型写死');

console.log('[R3] 429 退避重试 + 限并发');
ok(/const RATE_LIMIT_RETRIES = 2;/.test(engineSrc), '每行最多重试 2 次');
ok(/const rateLimited = \(node: CanvasNode \| undefined\) =>/.test(engineSrc), '有 429 / 限流判定');
ok(/nextStartAt = Math\.max\(nextStartAt, Date\.now\(\) \+ waitMs\(\)\)/.test(engineSrc), '命中限流后把后面的行放慢');
ok(/while \(!ok && attempts < RATE_LIMIT_RETRIES/.test(engineSrc), '失败行在限流时重试');
ok(/被上游限流，.*秒后重试/.test(engineSrc), '重试有用户可见提示');
ok(/if \(e\.runId && batchRow\) opts\.onStart\?\.\(e\.runId\)/.test(engineSrc), '批量行把 task_id 交回 journal');

console.log('[R4] 每行 task_id / 失败原因可见');
ok(/taskId\?: string/.test(tableSrc), 'journal 行有 taskId 字段');
ok(/retry\?: number/.test(tableSrc), 'journal 行有重试次数');
ok(/const rowDetail = \(rows: JournalRow\[\]\)/.test(autorunSrc), 'agentDone 带每行明细');
ok(/rows: rowDetail\(rows\)/.test(autorunSrc), '成功 / 失败都带 rows');
ok(/task_id=\$\{r\.taskId\}/.test(autorunSrc), '失败摘要里带 task_id');
ok(/def _agent_beat_done_row_lines\(done\):/.test(mainSrc), '后端把 rows 渲染成每行一句');
ok(/"rows": done\.get\("rows"\) or \[\]/.test(mainSrc), 'wait_canvas_results 把 rows 交给工具结果');

console.log('[B] 构建产物里真的带上这些行为');
ok(/agent-flag/.test(canvasJs), 'canvas.js 含 agent-flag 分支');
ok(/被上游限流/.test(canvasJs), 'canvas.js 含限流重试提示');
ok(/RATE_LIMITED/.test(canvasJs), 'canvas.js 含 RATE_LIMITED 判定');
ok(/taskId/.test(canvasJs), 'canvas.js 的 journal 行带 taskId');

if (fails.length) {
  console.error('FAIL ' + fails.length + ' / pass ' + pass);
  for (const f of fails) console.error(' - ' + f);
  process.exit(1);
}
console.log('OK ' + pass + ' checks');
