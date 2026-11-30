#!/usr/bin/env node
/*
 * 对外品牌扫描：用户可见文案里不能再出现 Codex。
 * 扫 novai-canvas-ui/src 与 web/src 的字符串字面量 / JSX 文本 / Vue 模板文本；
 * 关于 › 开源许可的 Apache-2.0 原文例外（AboutPanel.vue）。
 * 注释、协议 id、接口路径、本机配置文件路径、命令行名属于内部实现，不当作文案。
 * 第 5 段另外扫打包产物的安装/组件布局路径，排除随包复刻的后端源码树（见那段注释）。
 * 跑法：node tests/test_novai_brand_copy.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const dirs = ['novai-canvas-ui/src', 'web/src'];
const skiplist = new Set(['web/src/shell/settings/AboutPanel.vue']);
const exts = new Set(['.ts', '.tsx', '.js', '.jsx', '.vue', '.css', '.json']);

function walk(dir, out) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, out);
        else if (exts.has(path.extname(entry.name))) out.push(full);
    }
}

/** 去掉注释，同时收集字符串与 JSX / 模板文本；注释里的 Codex 是内部说明，不算文案 */
function scanSource(text) {
    const candidates = [];
    let index = 0;
    let line = 1;
    let mode = 'code';
    let quote = '';
    let buffer = '';
    let startLine = 1;
    while (index < text.length) {
        const ch = text[index];
        const next = text[index + 1];
        if (mode === 'code') {
            if (ch === '/' && next === '/') { mode = 'line'; index += 2; continue; }
            if (ch === '/' && next === '*') { mode = 'block'; index += 2; continue; }
            if (ch === '"' || ch === "'" || ch === '`') {
                mode = 'string'; quote = ch; buffer = ''; startLine = line; index += 1; continue;
            }
            if (ch === '>' && text[index - 1] !== '=' && next !== '=') {
                const match = text.slice(index + 1).match(/^([^<>{}]+)</);
                if (match && match[1].trim()) candidates.push({ text: match[1], line });
            }
            if (ch === '\n') line += 1;
            index += 1; continue;
        }
        if (mode === 'line') {
            if (ch === '\n') { mode = 'code'; line += 1; }
            index += 1; continue;
        }
        if (mode === 'block') {
            if (ch === '*' && next === '/') { mode = 'code'; index += 2; continue; }
            if (ch === '\n') line += 1;
            index += 1; continue;
        }
        if (ch === '\\') { buffer += text.slice(index, index + 2); index += 2; continue; }
        if (ch === quote) { candidates.push({ text: buffer, line: startLine }); mode = 'code'; index += 1; continue; }
        if (ch === '\n') {
            line += 1;
            if (quote !== '`') { mode = 'code'; index += 1; continue; }
        }
        buffer += ch; index += 1;
    }
    return candidates;
}

/** 这段候选更像代码（属性里的内联调用 / 箭头函数），不是文案 */
function looksLikeCode(text) {
    if (/[=;{}]|=>|\bconst\b|\breturn\b|\bfunction\b/.test(text)) return true;
    return /[()[\]]/.test(text) && /["']/.test(text);
}

/** 内部标识符 / 路径 / 接口 / 命令行名：不是给用户看的品牌文案 */
function isTechnical(text) {
    const value = String(text || '').trim();
    if (!value || looksLikeCode(value)) return true;
    if (/[\u4e00-\u9fff]/.test(value)) return false;
    if (/^(?:\.{0,2}\/|~\/|[A-Za-z]:\\|\/|https?:\/\/)/.test(value)) return true;
    if (/^[a-z0-9_.:-]+$/.test(value)) return true;
    if (/^[A-Z0-9_]+$/.test(value)) return true;
    if (/^[a-z][A-Za-z0-9_]*$/.test(value)) return true;
    return false;
}

function violationsIn(file) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    if (skiplist.has(rel)) return [];
    const rows = [];
    for (const candidate of scanSource(fs.readFileSync(file, 'utf8'))) {
        if (!/codex/i.test(candidate.text) || isTechnical(candidate.text)) continue;
        rows.push(rel + ':' + candidate.line + '  ' + candidate.text.trim().replace(/\s+/g, ' ').slice(0, 120));
    }
    return rows;
}

// ---- 1. 扫描器自检：能抓到文案，不误伤注释 / 路径 / id ----
const probeCopy = scanSource('const label = "OpenAI Codex CLI 帮助";\n');
assert.ok(probeCopy.some((row) => /Codex/i.test(row.text) && !isTechnical(row.text)), '字符串里的 Codex 文案要被抓到');
const probeJsx = scanSource('return <span>Codex</span>;\n');
assert.ok(probeJsx.some((row) => /Codex/i.test(row.text) && !isTechnical(row.text)), 'JSX 文本里的 Codex 文案要被抓到');
const probeComment = scanSource('// Codex 的内部说明\nconst x = 1;\n');
assert.ok(!probeComment.some((row) => /Codex/i.test(row.text) && !isTechnical(row.text)), '注释里的 Codex 不算文案');
const probeInternal = scanSource('const p = "~/.codex/config.toml"; const id = "codex"; const api = "/api/codex/status";\n');
assert.ok(!probeInternal.some((row) => /Codex/i.test(row.text) && !isTechnical(row.text)), '路径 / id / 接口不算文案');

// ---- 2. 全量扫两个前端源码目录 ----
const files = [];
for (const dir of dirs) walk(path.join(root, dir), files);
assert.ok(files.length > 200, '扫描范围要覆盖两个前端源码目录');

const violations = files.flatMap(violationsIn);
if (violations.length) {
    console.error('用户可见文案里还有 Codex（' + violations.length + ' 处）：');
    for (const row of violations) console.error('  ✗ ' + row);
    process.exit(1);
}

// ---- 3. 许可页的 Apache-2.0 原文保留 ----
const about = fs.readFileSync(path.join(root, 'web/src/shell/settings/AboutPanel.vue'), 'utf8');
assert.ok(about.includes('Codex CLI（codex-cli'), '关于 › 开源许可里的组件名保留原文');
assert.ok(about.includes('Apache-2.0'), 'Apache-2.0 声明保留原文');

// ---- 4. 已知对外位置确实改成了产品名 ----
const connect = fs.readFileSync(path.join(root, 'novai-canvas-ui/src/canvas/canvas-next/ui/AgentConnect.tsx'), 'utf8');
assert.ok(connect.includes('name: "GPT CLI"'), 'MCP 中心的外部队列显示 GPT CLI');
assert.ok(!/name: "Codex"/.test(connect), 'MCP 中心不再把 Codex 当外部队列名');
const cliAccount = fs.readFileSync(path.join(root, 'web/src/shell/settings/api/cli/CliAccount.vue'), 'utf8');
assert.ok(cliAccount.includes("title: 'GPT CLI 账户'"), '设置页 CLI 账户标题用 GPT CLI');
assert.ok(cliAccount.includes("helpTitle: 'GPT CLI 帮助'"), '设置页 CLI 帮助标题里没有 Codex');
const constants = fs.readFileSync(path.join(root, 'web/src/shell/settings/api/core/constants.js'), 'utf8');
assert.ok(constants.includes("codex: 'GPT CLI'"), '协议标签用 GPT CLI');
const errorText = fs.readFileSync(path.join(root, 'novai-canvas-ui/src/canvas/canvas-next/errorText.ts'), 'utf8');
assert.ok(errorText.includes('export function brandNeutralText'), '动态报错有统一的品牌名兜底');
const agentPanel = fs.readFileSync(path.join(root, 'novai-canvas-ui/src/canvas/tapnow/AgentPanel.tsx'), 'utf8');
assert.ok(agentPanel.includes('brandNeutralText(m.error)'), '面板错误条展示前过一遍品牌名兜底');

console.log('[PASS] 对外品牌：界面文案里没有 Codex（许可页除外），扫描 ' + files.length + ' 个源码文件');

// ---- 5. 打包产物里，安装/组件布局路径与用户可见路径不能出现 codex 段 ----
// 只扫"用户看得到的路径"：安装/组件布局（Resources/novai-agent、dist-desktop/novai-agent、
// resources/novai-agent）、app 包内目录、分发包文件名。
// 明确排除随包复刻的后端源码树（backend/、backend/server/、agent_engine/、__pycache__/）与
// 源码文件（.py/.pyc/.pyo/.pyd/.pyi/.spec/*-spec.json）：那里的 codex 是仓库源码文件名/函数名，
// 不是安装路径也不是组件名，不属于本轮品牌口径。许可/声明正文同样不读。
const artifactRoots = ['desktop/release', 'dist-desktop', 'NOVAI.app', 'desktop/NOVAI.app'];
const CODE_SEGMENT = /codex/i;
const SOURCE_TREE_SEGMENTS = new Set(['backend', 'server', 'agent_engine', '__pycache__']);
const SOURCE_FILE_EXTS = new Set(['.py', '.pyc', '.pyo', '.pyd', '.pyi', '.spec']);

function hasCodexSegment(relPath) {
    return relPath.split('/').some((part) => part && CODE_SEGMENT.test(part));
}

function isSourceCopy(relPath, isDir) {
    const parts = relPath.split('/');
    if (parts.some((part) => SOURCE_TREE_SEGMENTS.has(part))) return true;
    if (isDir) return false;
    if (SOURCE_FILE_EXTS.has(path.extname(relPath).toLowerCase())) return true;
    return /-spec\.json$/i.test(relPath);
}

// 自检：口径要能区分"安装路径里的 codex"（要红）和"源码副本里的 codex"（不在范围内）
assert.ok(hasCodexSegment('NOVAI.app/Contents/Resources/codex/novai-agent'), '旧组件资源目录要判红');
assert.ok(hasCodexSegment('desktop/release/mac/NOVAI.app/Contents/Resources/codex-bundle.json'),
    '安装布局里带 codex 的文件名也要判红');
assert.ok(!isSourceCopy('NOVAI.app/Contents/Resources/novai-agent/novai-agent', false), '新组件目录不是源码副本');
assert.ok(!hasCodexSegment('NOVAI.app/Contents/Resources/novai-agent/novai-agent'), '新组件目录放行');
assert.ok(!hasCodexSegment('dist-desktop/novai-agent/novai-agent'), 'dist-desktop 的新布局放行');
// 这三类就是本次误报的来源：仓库源码文件名，不属于安装路径/组件名
const backendPy = 'NOVAI.app/Contents/Resources/backend/server/agent_engine/codex.py';
const backendSpec = 'NOVAI.app/Contents/Resources/backend/server/agent_engine/codex-bundle-spec.json';
const backendPyc = 'NOVAI.app/Contents/Resources/backend/server/agent_engine/__pycache__/codex.cpython-312.pyc';
for (const sample of [backendPy, backendSpec, backendPyc]) {
    assert.ok(hasCodexSegment(sample), '这几条本来就含 codex 段：' + sample);
    assert.ok(isSourceCopy(sample, false), '但它们是随包复刻的后端源码，扫描要排除：' + sample);
}
assert.ok(hasCodexSegment('NOVAI.app/Contents/Resources/backend/codex-tool.py') === true
    && isSourceCopy('NOVAI.app/Contents/Resources/backend/codex-tool.py', false),
    'backend/ 整棵树都不扫');

const presentArtifacts = artifactRoots.filter((rel) => fs.existsSync(path.join(root, rel)));
if (!presentArtifacts.length) {
    // 没有产物时如实说"没跑"，不能当成通过
    console.log('[SKIP] 打包产物路径扫描：' + artifactRoots.join('、')
        + ' 都不存在（本轮没有打包产物，这条没验证）');
    process.exit(0);
}

const badArtifactPaths = [];
let scannedEntries = 0;
let excludedEntries = 0;
const MAX_ENTRIES = 400000;
function scanArtifactPaths(relDir, depth) {
    if (depth > 24 || scannedEntries > MAX_ENTRIES) return;
    const absDir = path.join(root, relDir);
    let entries;
    try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch (err) {
        badArtifactPaths.push(relDir + '/  （读不了：' + (err && err.message) + '）');
        return;
    }
    for (const entry of entries) {
        const rel = relDir + '/' + entry.name;
        const isDir = entry.isDirectory();
        if (isSourceCopy(rel, isDir)) {
            excludedEntries += 1;
            continue;
        }
        scannedEntries += 1;
        if (hasCodexSegment(entry.name)) badArtifactPaths.push(rel);
        if (isDir && !entry.isSymbolicLink()) scanArtifactPaths(rel, depth + 1);
    }
}
for (const rel of presentArtifacts) scanArtifactPaths(rel, 1);

if (badArtifactPaths.length) {
    console.error('打包产物路径里还有 codex（' + badArtifactPaths.length + ' 处）：');
    for (const rel of badArtifactPaths.slice(0, 50)) {
        console.error('  ✗ ' + path.join(root, rel) + '  （' + rel + '）');
    }
    if (badArtifactPaths.length > 50) console.error('  … 其余 ' + (badArtifactPaths.length - 50) + ' 处省略');
    process.exit(1);
}
if (scannedEntries > MAX_ENTRIES) {
    console.error('打包产物条目超过 ' + MAX_ENTRIES + '，扫描没跑完（已扫描部分无 codex）');
    process.exit(1);
}

console.log('[PASS] 打包产物路径：' + presentArtifacts.join('、') + ' 共扫 ' + scannedEntries
    + ' 个条目，跳过 ' + excludedEntries + ' 个后端源码副本条目，没有 codex 路径段'
    + '（源码文件名与许可/声明正文不在扫描范围）');
