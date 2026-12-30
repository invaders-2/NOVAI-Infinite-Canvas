#!/usr/bin/env node
'use strict';
/** 确认镜头表格：推荐列宽 / 弹性分配 / 最小宽度与横滚 / 手动列宽持久化 / 拖动与双击恢复 / 长文编辑器尺寸纯函数回归。 */
const path = require('path');
const assert = require('assert');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const root = path.join(__dirname, '..');
function load(entry) {
  const result = esbuild.buildSync({ entryPoints: [path.join(root, entry)], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
  const module = { exports: {} };
  new Function('module', 'exports', 'require', result.outputText || result.outputFiles[0].text)(module, module.exports, require);
  return module.exports;
}
const L = load('novai-canvas-ui/src/canvas/canvas-next/ui/scriptTableLayout.ts');
let passed = 0;
const ok = (v, msg) => { passed += 1; assert.ok(v, msg); };
const eq = (a, b, msg) => { passed += 1; assert.deepStrictEqual(a, b, msg); };
const sumWidths = (widths) => L.SCRIPT_TABLE_COLUMNS.reduce((n, c) => n + widths[c.key], 0);

console.log('[1] 推荐列宽与列定义');
{
  eq(L.SCRIPT_TABLE_COLUMNS.map((c) => c.key), ['shotNo', 'duration', 'description', 'shotSize', 'lighting', 'dialogue', 'sound', 'camera', 'promptState', 'ops'], '列顺序与表头一致');
  const rec = L.SCRIPT_TABLE_RECOMMENDED_WIDTHS;
  eq([rec.shotNo, rec.duration, rec.shotSize, rec.lighting, rec.dialogue, rec.sound, rec.camera, rec.promptState, rec.ops], [52, 64, 86, 150, 150, 120, 170, 84, 44], '推荐宽度符合规格');
  eq(rec.description, 260, '画面描述推荐宽度即最小弹性宽度 260');
  eq(sumWidths(rec), 1180, '推荐总宽 1180');
  ok(rec.camera >= 150 && rec.camera <= 200, '运镜推荐宽度在 150–200');
  for (const c of L.SCRIPT_TABLE_COLUMNS) {
    ok(c.min <= c.recommended && c.recommended <= c.max, c.key + ' min ≤ recommended ≤ max');
    eq(rec[c.key], c.recommended, c.key + ' 推荐宽度与列定义一致');
  }
  eq(L.SCRIPT_TABLE_ROW_HEIGHT, 72, '常规行高 72 在 64–80');
}

console.log('[2] 默认布局与弹性分配');
{
  let l = L.computeScriptTableLayout({});
  eq(l.totalWidth, 1180, '未测量宽度时按推荐总宽渲染');
  eq(l.scrollable, false, '未测量时不标记横滚');
  eq(l.widths.description, 260, '描述列默认 260');
  eq(l.widths.camera, 170, '运镜默认 170');
  eq(l.widths.lighting, 150, '光影默认 150');
  eq(l.widths.dialogue, 150, '对白默认 150');
  eq(l.widths.sound, 120, '音效默认 120');

  l = L.computeScriptTableLayout({ availableWidth: 1224 }); // 1280 视口，sc-scroll 左右 28 边距
  eq(l.totalWidth, 1224, '表格铺满可用宽度');
  eq(l.scrollable, false, '1280 宽不横滚');
  eq(l.widths.description, 304, '余量 44 全给描述列（260 + 44）');
  eq(l.widths.camera, 170, '运镜不被压缩');

  l = L.computeScriptTableLayout({ availableWidth: 1384 }); // 1440 视口
  eq(l.totalWidth, 1384, '1440 宽铺满');
  eq(l.widths.description, 464, '1440 宽描述列 464');
  eq(l.scrollable, false, '1440 宽不横滚');

  l = L.computeScriptTableLayout({ availableWidth: 1560 }); // 1920 视口，step-body 上限 1560
  eq(l.totalWidth, 1560, '1920 视口步进体上限 1560');
  eq(l.widths.description, 640, '大屏余量 380 给描述列');
  eq(l.widths.camera, 170, '运镜保持 170');

  // 1440 视口 @125% 缩放约 1152 CSS px（内容宽约 1096）：先缩到最小，再把余量补回列宽，不能留右侧空白
  for (const avail of [1070, 1096, 1120, 1150, 1180]) {
    const mid = L.computeScriptTableLayout({ availableWidth: avail });
    eq(mid.totalWidth, avail, '可用宽度 ' + avail + '：表格仍铺满容器');
    eq(mid.scrollable, false, '可用宽度 ' + avail + '：不出现横滚');
    eq(mid.widths.description, 260, '可用宽度 ' + avail + '：描述列不低于最小 260');
    eq(mid.widths.camera, 170, '可用宽度 ' + avail + '：运镜维持 170');
  }
}

console.log('[3] 内容驱动列宽（光影 / 对白 / 音效按内容分配）');
{
  const empty = L.computeScriptTableLayout({ availableWidth: 1384 });
  const longDialogue = L.computeScriptTableLayout({ availableWidth: 1384, content: { dialogue: ['这是一段很长的对白或旁白，用来验证对白列会按内容分配更多宽度，而不是挤压画面描述或运镜。'.repeat(2)] } });
  ok(longDialogue.widths.dialogue > empty.widths.dialogue, '长对白比对白空内容分配更多宽度');
  eq(longDialogue.widths.dialogue, 320, '对白列按内容分配并封顶 320');
  ok(longDialogue.widths.description < empty.widths.description, '对白变宽时描述列让出空间');
  eq(longDialogue.totalWidth, 1384, '内容分配后仍铺满可用宽度');

  const longLighting = L.computeScriptTableLayout({ availableWidth: 1384, content: { lighting: ['冷色雨夜霓虹打在湿漉漉的街角，路灯与红伞形成很强的明暗对比'.repeat(3)] } });
  ok(longLighting.widths.lighting > empty.widths.lighting, '长光影分配更多宽度');
  eq(longLighting.widths.lighting, 260, '光影列按内容分配并封顶 260');
  eq(longLighting.scrollable, false, '内容列加宽后仍不横滚');

  const longSound = L.computeScriptTableLayout({ availableWidth: 1384, content: { sound: ['连续不断的雨声、远处车流声与脚步声逐渐靠近'.repeat(4)] } });
  ok(longSound.widths.sound > empty.widths.sound, '长音效分配更多宽度');
  eq(longSound.widths.sound, 220, '音效列按内容分配并封顶 220');

  const shortContent = L.computeScriptTableLayout({ availableWidth: 1384, content: { lighting: ['雨'], dialogue: ['好'], sound: ['滴'] } });
  eq(shortContent.widths.lighting, 150, '短内容在宽屏仍抬回推荐宽度 150');
  eq(shortContent.widths.dialogue, 150, '短内容对白抬回推荐宽度 150');
  eq(shortContent.widths.sound, 120, '短内容音效抬回推荐宽度 120');
  eq(shortContent.totalWidth, 1384, '短内容余量仍归描述列');

  const longDesc = L.computeScriptTableLayout({ availableWidth: 1384, content: { description: ['长中文画面描述：'.repeat(30) + '雨夜街角的路灯把红伞的影子拉长。'] } });
  eq(longDesc.totalWidth, 1384, '长描述仍铺满 1440 可用宽度');
  ok(longDesc.widths.description >= 260 && longDesc.widths.description <= 640, '长描述自动分配在 260–640 之间');
  eq(longDesc.scrollable, false, '自动缩列后 1440 不横滚');
  eq(longDesc.widths.lighting, 110, '宽度紧张时光影先缩到最小 110');
  eq(longDesc.widths.dialogue, 110, '宽度紧张时对白先缩到最小 110');
  eq(longDesc.widths.sound, 90, '宽度紧张时音效先缩到最小 90');
}

console.log('[4] 最小宽度与表格内横滚');
{
  let l = L.computeScriptTableLayout({ availableWidth: 968 }); // 1024 视口
  ok(l.scrollable, '1024 视口：表格内需要横滚');
  eq(l.widths.description, 260, '宽度不足时描述列保持最小 260');
  eq(l.widths.lighting, 110, '光影缩到最小 110');
  eq(l.widths.dialogue, 110, '对白缩到最小 110');
  eq(l.widths.sound, 90, '音效缩到最小 90');
  eq(l.totalWidth, 1070, '最小总宽 1070，table min-width 取列宽之和');
  ok(l.widths.camera >= 150 && l.widths.camera <= 200, '横滚时运镜仍在 150–200');
  eq(l.widths.camera, 170, '横滚时运镜保持推荐值不被压扁');

  l = L.computeScriptTableLayout({ availableWidth: 500 });
  ok(l.scrollable, '极窄容器只在表内横滚');
  eq(l.totalWidth, 1070, '极窄容器列宽不再继续压缩，保持最小总宽');
  eq(l.widths.description, 260, '极窄容器描述仍 ≥ 260');

  const manual = L.computeScriptTableLayout({ availableWidth: 800, manualWidths: { description: 420 } });
  ok(manual.scrollable, '手动加宽描述列超过容器时横滚');
  eq(manual.widths.description, 420, '手动描述列不被自动缩回');
  eq(manual.totalWidth, sumWidths(manual.widths), '总宽等于列宽之和');

  const content = {
    description: ['长中文画面描述：'.repeat(20)],
    lighting: ['冷色雨夜霓虹'.repeat(4)],
    dialogue: ['对白'.repeat(30)],
    sound: ['雨声'.repeat(20)],
  };
  for (const avail of [0, 360, 500, 968, 1024, 1100, 1224, 1384, 1560, 1920, 2400]) {
    const lay = L.computeScriptTableLayout({ availableWidth: avail, content });
    eq(lay.totalWidth, sumWidths(lay.widths), '可用宽度 ' + avail + '：总宽等于列宽之和');
    for (const c of L.SCRIPT_TABLE_COLUMNS) ok(lay.widths[c.key] >= c.min && lay.widths[c.key] <= c.max, '可用宽度 ' + avail + '：' + c.key + ' 在 min/max 内');
    eq(lay.scrollable, avail > 0 && lay.totalWidth > avail + 0.5, '可用宽度 ' + avail + '：scrollable 与总宽一致');
    ok(lay.widths.camera >= 150 && lay.widths.camera <= 200, '可用宽度 ' + avail + '：运镜 150–200');
    ok(lay.widths.description >= 260, '可用宽度 ' + avail + '：描述 ≥ 260');
  }
}

console.log('[5] 手动列宽：拖动、钳制与双击恢复');
{
  eq(L.dragColumnWidth('description', 300, 50), 350, '向右拖动增加宽度');
  eq(L.dragColumnWidth('description', 300, -500), 260, '描述列拖动下限 260');
  eq(L.dragColumnWidth('camera', 170, 100), 200, '运镜拖动上限 200');
  eq(L.dragColumnWidth('camera', 170, -100), 150, '运镜拖动下限 150');
  eq(L.dragColumnWidth('ops', 44, 100), 64, '操作列拖动上限 64');
  eq(L.dragColumnWidth('sound', 120, Number.NaN), 120, '非法位移保持原宽');

  let l = L.computeScriptTableLayout({ availableWidth: 1384, manualWidths: { description: 420 } });
  eq(l.widths.description, 420, '手动描述列宽生效');
  eq(l.widths.lighting, 194, '手动描述列固定后余量分给光影列');
  eq(l.totalWidth, 1384, '手动列宽仍铺满可用宽度');

  l = L.computeScriptTableLayout({ availableWidth: 1600, manualWidths: { camera: 999, description: 10, ops: 999, lighting: 1 } });
  eq(l.widths.camera, 200, '运镜手动超上限钳制到 200');
  eq(l.widths.description, 260, '描述手动低于下限钳制到 260');
  eq(l.widths.ops, 64, '操作手动超上限钳制到 64');
  eq(l.widths.lighting, 110, '光影手动低于下限钳制到 110');

  const manual = { description: 420, camera: 190 };
  const reset = L.resetScriptColumnWidth(manual, 'description');
  eq(reset, { camera: 190 }, '双击只移除该列手动宽度');
  eq(manual, { description: 420, camera: 190 }, '重置不改原对象');
  const before = L.computeScriptTableLayout({ availableWidth: 1384, manualWidths: manual });
  eq(before.widths.description, 420, '重置前描述列固定 420');
  const after = L.computeScriptTableLayout({ availableWidth: 1384, manualWidths: reset });
  ok(after.widths.description > 420, '双击恢复推荐后描述列重新弹性分配');
  eq(after.widths.camera, 190, '双击恢复一列不影响其它手动列');
  const atZero = L.computeScriptTableLayout({ availableWidth: 0, manualWidths: reset });
  eq(atZero.widths.description, L.SCRIPT_TABLE_RECOMMENDED_WIDTHS.description, '无余量时双击恢复为推荐宽度 260');
}

console.log('[6] 手动列宽按节点持久化（key / 读写 / 容错）');
{
  const keyA = L.scriptTableStorageKey('node-a');
  eq(keyA, L.scriptTableStorageKey('node-a'), '同一节点 key 稳定');
  ok(keyA !== L.scriptTableStorageKey('node-b'), '不同节点的 key 不同');
  ok(keyA.startsWith(L.SCRIPT_TABLE_WIDTHS_STORAGE_PREFIX), 'key 带命名空间前缀');
  ok(keyA.includes(':v1:'), 'key 带版本号');
  ok(keyA.endsWith('node-a'), 'key 带节点标识');

  const mem = new Map();
  const storage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, v); },
    removeItem: (k) => { mem.delete(k); },
  };
  eq(L.readStoredColumnWidths('node-a', storage), {}, '无记录返回空对象');
  ok(L.writeStoredColumnWidths('node-a', { description: 420, camera: 999, unknown: 123 }, storage), '写入返回成功');
  eq(L.readStoredColumnWidths('node-a', storage), { description: 420, camera: 200 }, '读回手动列宽并钳制范围、忽略未知列');
  eq(L.readStoredColumnWidths('node-b', storage), {}, '不同节点互不影响');
  ok(String(mem.get(keyA)).includes('"v":1'), '存储内容带版本号');
  ok(L.writeStoredColumnWidths('node-a', null, storage), '清空手动列宽返回成功');
  eq(mem.has(keyA), false, '无手动列宽时删除存储项');
  eq(L.readStoredColumnWidths('node-a', storage), {}, '删除后读到空对象');

  storage.setItem(keyA, '{broken');
  eq(L.readStoredColumnWidths('node-a', storage), {}, '损坏 JSON 安全回退空对象');
  storage.setItem(keyA, JSON.stringify({ v: 1, widths: { description: 'x', lighting: 180, unknown: 99 } }));
  eq(L.readStoredColumnWidths('node-a', storage), { lighting: 180 }, '忽略非法类型与未知字段');
  eq(L.parseStoredColumnWidths('{"description":300}'), { description: 300 }, '兼容无包装的旧映射');
  eq(L.parseStoredColumnWidths(null), {}, 'null 读为空对象');
  const badStorage = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
  eq(L.readStoredColumnWidths('node-a', badStorage), {}, '存储读取异常安全回退');
  eq(L.writeStoredColumnWidths('node-a', { description: 300 }, badStorage), false, '存储写入异常返回 false');
  eq(L.readStoredColumnWidths('node-a', null), {}, '无 storage 时返回空对象');
  eq(L.writeStoredColumnWidths('node-a', { description: 300 }, null), false, '无 storage 时写入返回 false');

  // 按节点保存后切 stage 再回来仍保留：同一节点读回相同手动宽度
  ok(L.writeStoredColumnWidths('node-c', { dialogue: 230 }, storage), '节点 c 保存对白列宽');
  eq(L.readStoredColumnWidths('node-c', storage), { dialogue: 230 }, '节点 c 切回后读回列宽');
  eq(L.readStoredColumnWidths('node-b', storage), {}, '节点 b 不串用节点 c 列宽');
  eq(L.readStoredColumnWidths('node-a', storage), { lighting: 180 }, '节点 a 保留自己的有效列宽');
}

console.log('[7] 就近编辑器：长文 420–600 宽 / 4–8 行 / 超长滚动');
{
  eq(L.anchoredEditorWidth(true, 170, 1280), 420, '长文编辑器最小宽度 420');
  eq(L.anchoredEditorWidth(true, 700, 1280), 600, '长文编辑器最大宽度 600');
  eq(L.anchoredEditorWidth(true, 500, 1280), 500, '长文编辑器在范围内跟随锚点宽度');
  eq(L.anchoredEditorWidth(true, 170, 400), 384, '窄视口不超过视口减 16');
  eq(L.anchoredEditorWidth(false, 60, 1280), 300, '短编辑器最小 300');
  eq(L.anchoredEditorWidth(false, 700, 1280), 430, '短编辑器最大 430');
  eq(L.anchoredEditorRows('短文本', 420), 4, '长文编辑器至少 4 行');
  eq(L.anchoredEditorRows([ '一'.repeat(40), '一'.repeat(40), '一'.repeat(40) ].join('\n'), 420), 6, '多行长文按行数给 6 行');
  eq(L.anchoredEditorRows('长文本'.repeat(400), 420), 8, '超长文本最多 8 行（超出滚动）');
}

console.log('\n[PASS] 确认镜头表格布局纯函数回归：' + passed + ' 条断言全部通过');
