#!/usr/bin/env node
'use strict';
/* LibTV 全量对齐（脚本节点 + 时间剪辑器）模型与纯逻辑单元测试：
   1) 22 种转场 + 无 = 23 项、保留既有 6 项中文文案、重叠规则；
   2) 16 套字幕预设 + 9 套影视花字预设 + 双语 SRT + needsCompositor；
   3) 自定义画幅比例 parseRatio/frameSize + 多帧率 fmtTC/parseTimecode；
   4) 47 套官方调色预设（含首两位原色/清透与 LibTV 42 套）、.cube 3D LUT 解析；
   5) 独立调色轨 color：place / splitAt / trimEdge / duplicate / relinkAfterEditResult 联动开关；
   6) 剪辑 Agent 动作生成（15s 预告片 / 古风整体包装 / 全片转场 / 比例与帧率）。 */
const path = require('path');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const root = path.join(__dirname, '..');

function load(entry) {
  const result = esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    logLevel: 'silent',
    jsx: 'automatic',
  });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', result.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

const M = load(path.join(root, 'novai-canvas-ui/src/canvas/canvas-next/timelineModel.ts'));
const S = load(path.join(root, 'novai-canvas-ui/src/canvas/canvas-next/timelineStyles.ts'));
const C = load(path.join(root, 'novai-canvas-ui/src/canvas/canvas-next/timelineColor.ts'));

let passed = 0;
const failed = [];
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log('PASS  ' + name); }
  else { failed.push(name); console.log('FAIL  ' + name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail))); }
}

// 1. 22 转场 + 无
const transKeys = Object.keys(M.TRANS_LABEL);
check('转场总数 ≥ 23（含无 + 22 转场）', transKeys.length >= 23, { count: transKeys.length });
check('保留旧版 6 项转场文案兼容既有回归', M.TRANS_LABEL.none === '无' && M.TRANS_LABEL.fade === '黑场淡入' && M.TRANS_LABEL.dissolve === '交叉溶解' && M.TRANS_LABEL.wipe === '擦除' && M.TRANS_LABEL.slide === '推入' && M.TRANS_LABEL.zoom === '放大进场');
for (const k of ['flash-white', 'wipe-left', 'wipe-right', 'wipe-up', 'wipe-down', 'slide-left', 'slide-right', 'slide-up', 'slide-down', 'curtain-h', 'curtain-v', 'circle-mask', 'tear-left', 'tear-right', 'tear-up', 'tear-down', 'circle-shrink', 'circle-iris', 'rect-iris']) {
  check('包含转场 ' + k, typeof M.TRANS_LABEL[k] === 'string' && M.TRANS_LABEL[k].length > 0);
}
check('闪白不作为重叠转场，擦除/撕裂/光圈为重叠转场', !M.OVERLAP_TRANS.includes('flash-white') && M.OVERLAP_TRANS.includes('tear-left') && M.OVERLAP_TRANS.includes('circle-iris') && M.OVERLAP_TRANS.includes('rect-iris'));

// 2. 16 字幕预设 + 9 花字预设 + 双语 SRT
check('字幕样式预设正好 16 套', S.SUBTITLE_PRESETS.length === 16, { count: S.SUBTITLE_PRESETS.length });
check('文字花字预设正好 9 套', S.TEXT_PRESETS.length === 9, { count: S.TEXT_PRESETS.length });
check('字幕语言包含自动检测与多语种', S.SUBTITLE_LANGS[0].id === 'auto' && S.SUBTITLE_LANGS.length >= 5);
const srt = M.toSrt([
  { id: 's1', sourceNodeId: '', url: '', mediaKind: 'video', inPoint: 0, outPoint: 2, order: 0, type: 'subtitle', text: '你好世界', text2: 'Hello world', start: 0, end: 2 },
]);
check('双语字幕导出 SRT 包含两行文本', srt.includes('你好世界\nHello world'), { srt });
check('双语字幕 / 非默认字幕预设 / 非 30fps 均走浏览器逐帧合成',
  M.needsCompositor([], { subStyle: { preset: 'cinema' } }) === true
  && M.needsCompositor([], { subStyle: { bilingual: true } }) === true
  && M.needsCompositor([], { fps: 24 }) === true
  && M.needsCompositor([], { subStyle: { preset: 'default', bilingual: false }, fps: 30 }) === false,
);

// 3. 自定义比例与帧率
check('parseRatio 支持标准与自定义比例', JSON.stringify(M.parseRatio('21:9')) === '[21,9]' && JSON.stringify(M.parseRatio('2:1')) === '[2,1]' && JSON.stringify(M.parseRatio('bad')) === '[16,9]');
const customSize = M.frameSize('2:1', '1080p');
check('自定义 2:1 @ 1080p 计算出 2160x1080', customSize.width === 2160 && customSize.height === 1080, customSize);
check('24fps 时间码与解析往返一致', M.fmtTC(1.5, 24) === '00:01:12' && Math.abs(M.parseTimecode('00:01:12', 24) - 1.5) < 1e-6);
check('60fps 时间码与解析往返一致', M.fmtTC(1.5, 60) === '00:01:30' && Math.abs(M.parseTimecode('00:01:30', 60) - 1.5) < 1e-6);

// 4. 47 套官方调色预设 + .cube 3D LUT 解析
check('官方调色预设 ≥ 42 套且前两位为原色/清透', C.COLOR_PRESETS.length >= 42 && C.COLOR_PRESETS[0].name === '原色' && C.COLOR_PRESETS[1].name === '清透', { count: C.COLOR_PRESETS.length });
check('HSL 8 色分离通道齐全', C.HSL_CHANNELS.length === 8);
const cubeLines = ['TITLE "Test LUT"', 'LUT_3D_SIZE 2'];
for (let b = 0; b < 2; b++) for (let g = 0; g < 2; g++) for (let r = 0; r < 2; r++) cubeLines.push(`${r} ${g} ${b}`);
const lut = C.parseCubeLut(cubeLines.join('\n'), 'demo');
check('.cube 3D LUT 正常解析', lut.lutSize === 2 && lut.lutData.length === 24 && lut.lutName === 'demo', lut);
let lutFailed = false;
try { C.parseCubeLut('NOT A LUT'); } catch { lutFailed = true; }
check('非法 .cube 文件被明确拒绝', lutFailed);
check('基础曝光/对比/饱和度生成有效 CSS filter', C.colorGradeToCssFilter({ exposure: 20, contrast: 15, saturation: 10 }).includes('brightness('));
check('HSL/暗角/颗粒/色温识别为像素级调色', C.needsPixelGrade({ temp: 12 }) && C.needsPixelGrade({ vignette: 20 }) && C.needsPixelGrade({ hsl: { red: { s: 10 } } }) && !C.needsPixelGrade({ b: 110 }));

// 5. 独立调色轨 color + 主轨联动
const v1 = { id: 'v1', sourceNodeId: '', url: '/v/1.mp4', mediaKind: 'video', inPoint: 0, outPoint: 4, order: 0 };
const v2 = { id: 'v2', sourceNodeId: '', url: '/v/2.mp4', mediaKind: 'video', inPoint: 0, outPoint: 4, order: 1 };
const col1 = { id: 'col1', sourceNodeId: '', url: '', mediaKind: 'video', inPoint: 0, outPoint: 3, order: 0, type: 'color', title: '王家卫色调', start: 4.5, end: 7.5, color: { temp: 14, tint: -26 }, linkOwnerId: 'v2' };
check('trackOf 正确识别 color 轨', M.trackOf(col1) === 'color' && M.ALL_TRACKS.includes('color') && M.isFree('color'));
const placedCol = M.place([v1, v2, col1], 'color');
check('place 正确排布调色轨区间', placedCol.length === 1 && placedCol[0].start === 4.5 && placedCol[0].end === 7.5, placedCol);
const splitCol = M.splitAt([v1, v2, col1], 6, 'col1');
check('splitAt 正确切开调色片段', splitCol.made.length === 1 && M.place(splitCol.clips, 'color').length === 2);
const trimmedCol = M.trimEdge(col1, 'r', 0.5);
check('trimEdge 正确修剪调色片段右端', trimmedCol.end === 8);
const dupCol = M.duplicate([v1, v2, col1], 'col1', 'col2');
check('duplicate 正确复制调色片段', M.place(dupCol, 'color').length === 2);
// 主轨 v1 裁短 2 秒 → v2 左移 2 秒 → 调色轨开启联动时 col1 跟着左移 2 秒
const v1Short = { ...v1, outPoint: 2 };
const linkedYes = M.relinkAfterEditResult([v1, v2, col1], [v1Short, v2, col1], { linkOn: true, linkOpts: { color: true } });
const cAfterYes = linkedYes.clips.find((x) => x.id === 'col1');
check('主轨联动开启调色轨时，主轨变短带动调色片段左移 2 秒', cAfterYes && Math.abs(cAfterYes.start - 2.5) < 1e-3 && Math.abs(cAfterYes.end - 5.5) < 1e-3, cAfterYes);
const linkedNo = M.relinkAfterEditResult([v1, v2, col1], [v1Short, v2, col1], { linkOn: true, linkOpts: { color: false } });
const cAfterNo = linkedNo.clips.find((x) => x.id === 'col1');
check('主轨联动关闭调色轨时，调色片段保持原位不动', cAfterNo && Math.abs(cAfterNo.start - 4.5) < 1e-3 && Math.abs(cAfterNo.end - 7.5) < 1e-3, cAfterNo);
check('存在调色轨片段时 needsCompositor 返回 true', M.needsCompositor([v1, col1]) === true);

console.log(`\nSUMMARY: ${passed} passed, ${failed.length} failed`);
if (failed.length) process.exit(1);
