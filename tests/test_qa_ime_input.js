#!/usr/bin/env node
/* 助手卡片中文输入法（IME）回归 + 云端 caps 联动产物检查（纯 node，不开浏览器、不启后端）：
   A. agentMsgSig：m.qa.other 等长替换（"ni" → "你好"）签名必须变化（只比长度会漏更新 → 受控输入框回写拼音）；
   B. QaCard「其他」输入框：组字期不外发父级 onChange、compositionEnd 才一次性同步；组字期 Enter 不提交，
      非组字期 Enter 正常提交；setOther 长度不足时补空串；
   C. MentionPalette / RecallPanel / SlashPalette 的 Enter 前都有 isComposing / keyCode 229 保护；
   D. static/novai-canvas 产物已重建（含 IME 保护代码，且不早于源码）。
   跑法：node tests/test_qa_ime_input.js */
'use strict';
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { checkStaticCacheVersions } = require('./static-cache-version');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const esbuild = require(path.join(root, 'novai-canvas-ui/node_modules/esbuild'));

let pass = 0;
const fails = [];
const ok = (cond, label) => { if (cond) pass += 1; else fails.push(label); };

/** 把 TypeScript 模块打成 CJS 直接 require（仓库 tests/ 里的既有做法） */
function loadTs(rel) {
  const result = esbuild.buildSync({
    entryPoints: [path.join(root, rel)],
    bundle: true, platform: 'node', format: 'cjs', target: 'node20', write: false,
  });
  const loaded = new Module('novai-test-' + rel.replace(/[^a-z0-9]+/gi, '-'));
  loaded.paths = Module._nodeModulePaths(root);
  loaded._compile(result.outputFiles[0].text, 'novai-test.cjs');
  return loaded.exports;
}

// ── A. agentMsgSig：等长替换必须换签名 ────────────────────────────────────
console.log('[A] agentMsgSig 的 m.qa.other 比真实内容');
const { agentMsgSig } = loadTs('novai-canvas-ui/src/canvas/tapnow/agentMsgSig.ts');

const baseMsg = (other) => ({
  role: 'assistant', text: '已收到', streaming: false,
  qa: { status: 'open', goal: '做一张封面', picks: [['小红书封面']], other },
});
const sigOf = (msg) => agentMsgSig(msg, false, false);
const sigNi = sigOf(baseMsg(['ni']));
const sigHello = sigOf(baseMsg(['你好']));
ok(sigNi !== sigHello, '"ni" → "你好"（等长）签名必须变化');
ok(sigNi === sigOf(baseMsg(['ni'])), '内容没变时签名稳定（不能每次都变化）');
ok(sigOf(baseMsg(['ni', 'wo'])) !== sigOf(baseMsg(['ni', '我的'])), '第二题等长替换同样要变签名');

// ── B. QaCard「其他」输入框的 IME 行为 ───────────────────────────────────
console.log('[B] QaCard 组字期不外发 / Enter 不提交');
const qaInput = loadTs('novai-canvas-ui/src/canvas/canvas-next/agent/qaOtherInput.ts');

function harness() {
  const composing = { current: false };
  const state = { drafts: [], committed: [], submits: 0 };
  const handlers = qaInput.qaOtherInputHandlers({
    composing,
    writeDraft: (value) => { state.drafts.push(value); },
    commit: (value) => { state.committed.push(value); },
    submit: () => { state.submits += 1; },
  });
  return { composing, state, handlers };
}
const keyEvent = (key, extra) => {
  const calls = { prevented: 0, stopped: 0 };
  const event = {
    key,
    preventDefault: () => { calls.prevented += 1; },
    stopPropagation: () => { calls.stopped += 1; },
    ...(extra || {}),
  };
  return { event, calls };
};

{
  const { composing, state, handlers } = harness();
  handlers.onCompositionStart();
  ok(composing.current === true, 'compositionStart 后进入组字态');
  handlers.onChange('n', { isComposing: true });
  handlers.onChange('ni', { isComposing: true });
  ok(state.committed.length === 0, '组字期 onChange 不调用父级 onChange（拼音不外发）');
  ok(state.drafts.join(',') === 'n,ni', '组字期本地 draft 照常更新（输入框能看到拼音）');
  handlers.onCompositionEnd('你好');
  ok(state.committed.join(',') === '你好', 'compositionEnd 一次性同步「你好」');
  ok(composing.current === false, 'compositionEnd 后退出组字态');

  const enterDuring = keyEvent('Enter', { isComposing: true, keyCode: 229 });
  ok(handlers.onKeyDown(enterDuring.event) === false, '组字期 Enter 不算提交');
  ok(enterDuring.calls.prevented === 0, '组字期 Enter 不 preventDefault（交给输入法选词）');
  ok(enterDuring.calls.stopped === 1, '组字期 Enter 仍要 stopPropagation（不冒泡到画布快捷键）');
  ok(state.submits === 0, '组字期 Enter 不触发提交 / 切题');

  const enterComposingFlag = keyEvent('Enter', { isComposing: true });
  ok(handlers.onKeyDown(enterComposingFlag.event) === false && state.submits === 0,
    '只有 nativeEvent.isComposing 也要拦住');
  const enter229 = keyEvent('Enter', { keyCode: 229 });
  ok(handlers.onKeyDown(enter229.event) === false && state.submits === 0,
    '只有 keyCode 229 也要拦住');

  const plainEnter = keyEvent('Enter');
  ok(handlers.onKeyDown(plainEnter.event) === true, '非组字期 Enter 正常提交');
  ok(plainEnter.calls.prevented === 1, '非组字期 Enter 要 preventDefault（不回显换行）');
  ok(state.submits === 1, '非组字期 Enter 触发一次提交');

  const otherKey = keyEvent('a');
  ok(handlers.onKeyDown(otherKey.event) === false && otherKey.calls.stopped === 1,
    '普通按键只 stopPropagation，不拦不提交');
}

{
  // 长度不足 / 老卡片：other 比题数短要补空串
  const card = { goal: 'g', questions: [{ q: 'q1', options: [] }, { q: 'q2', options: [] }], picks: [[], []], other: [], status: 'open' };
  const next = qaInput.withOtherValue(card, 1, '我的');
  ok(Array.isArray(next.other) && next.other.length === 2, 'other 长度不足时补齐到 index+1');
  ok(next.other[0] === '' && next.other[1] === '我的', '补齐的是空串，index 位置写入新值');
  ok(next !== card && card.other.length === 0, '不改原对象（父级 state 不就地变更）');
  const padded = qaInput.withOtherValue(card, 0, 'x', 2);
  ok(padded.other.length === 2, '按 Math.max(total, 现有长度) 补齐到题数（不等长切片）');
  const merged = qaInput.withDraftMerged(card, 0, '');
  ok(merged === card, 'draft 与父级一致时不制造新对象');
  const merged2 = qaInput.withDraftMerged(card, 0, '刚打完的字');
  ok(merged2.other[0] === '刚打完的字', 'draft 有未同步内容时合并进卡片');
}

// ── C. 三个 palette 的 Enter 保护 ────────────────────────────────────────
console.log('[C] palette 的 isComposing / 229 保护');
const palettes = [
  ['novai-canvas-ui/src/canvas/canvas-next/agent/MentionPalette.tsx', 'MentionPalette'],
  ['novai-canvas-ui/src/canvas/canvas-next/agent/RecallPanel.tsx', 'RecallPanel'],
  ['novai-canvas-ui/src/canvas/canvas-next/agent/SlashPalette.tsx', 'SlashPalette'],
];
for (const [rel, name] of palettes) {
  const src = read(rel);
  ok(/nativeEvent\.isComposing/.test(src), name + ' 有 nativeEvent.isComposing 判断');
  ok(/keyCode === 229/.test(src), name + ' 有 keyCode === 229 判断');
  ok(/stopPropagation\(\)/.test(src), name + ' 仍然 stopPropagation（不冒泡到画布快捷键）');
}

// ── D. 构建产物 ──────────────────────────────────────────────────────────
console.log('[D] static/novai-canvas 产物');
const bundlePath = path.join(root, 'static/novai-canvas/canvas.js');
const bundle = read('static/novai-canvas/canvas.js');
ok((bundle.match(/keyCode===229/g) || []).length >= 3, '产物里 3 处 palette/输入框的 229 保护都在');
ok(bundle.includes('isComposing'), '产物里保留 isComposing 判断');
ok(bundle.includes('"novai-cloud"'), '产物里带上 novaiBackend 的云端 caps 缺条重拉（novai-cloud 判定）');
const sourceFiles = [
  'novai-canvas-ui/src/canvas/canvas-next/agent/QaCard.tsx',
  'novai-canvas-ui/src/canvas/canvas-next/agent/qaOtherInput.ts',
  'novai-canvas-ui/src/canvas/tapnow/agentMsgSig.ts',
  'novai-canvas-ui/src/canvas/tapnow/AgentPanel.tsx',
  'novai-canvas-ui/src/novaiBackend.ts',
];
const newestSource = Math.max(...sourceFiles.map((rel) => fs.statSync(path.join(root, rel)).mtimeMs));
const buildMtime = fs.statSync(bundlePath).mtimeMs;
ok(buildMtime >= newestSource, 'canvas.js 不早于本次改动的源码（产物已重建）');
const cache = checkStaticCacheVersions({ root, page: 'static/canvas.html' });
ok(cache.ok, 'canvas.html 的 ?v= 满足缓存规范' + (cache.problems.length ? '：' + cache.problems.join('；') : ''));
ok(cache.refs.has('/static/novai-canvas/canvas.js'), 'canvas.js 带 ?v= 缓存号');

// ── 汇总 ────────────────────────────────────────────────────────────────
console.log('');
if (fails.length) {
  console.error('失败 ' + fails.length + ' 项：');
  fails.forEach((f) => console.error('  ✗ ' + f));
  console.error('通过 ' + pass + ' 项');
  process.exit(1);
}
console.log('全部通过（' + pass + ' 项）');
