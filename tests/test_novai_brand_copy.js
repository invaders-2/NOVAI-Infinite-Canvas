#!/usr/bin/env node
/*
 * 对外品牌扫描：用户可见文案里不能再出现 Codex。
 * 扫 novai-canvas-ui/src 与 web/src 的字符串字面量 / JSX 文本 / Vue 模板文本；
 * 没有文件例外：设置 › 关于 已删掉「开源许可」卡片，AboutPanel.vue 与其它源码同口径（2026-12-03）。
 * 注释、协议 id、接口路径、本机配置文件路径、命令行名属于内部实现，不当作文案。
 * 第 5 段扫后端 Python 的 detail / message 文案；第 6 段扫 print 到控制台的字面文案；
 * 第 7 段另外扫打包产物的安装/组件布局路径，排除随包复刻的后端源码树（见那段注释）。
 * 跑法：node tests/test_novai_brand_copy.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const dirs = ['novai-canvas-ui/src', 'web/src'];
// 设置 › 关于 已删掉「开源许可」卡片，没有文件再需要豁免；机制留着，以后真有例外再加。
const skiplist = new Set();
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

// ---- 3. 设置 › 关于 不再展示第三方开源许可 ----
// 卡片已删：设置页不列 Codex CLI，也不给许可原文入口；「许可在文档里」这类替代文案也不许加回来。
const about = fs.readFileSync(path.join(root, 'web/src/shell/settings/AboutPanel.vue'), 'utf8');
assert.ok(!about.includes('开源许可'), '设置 › 关于 不再有「开源许可」卡片');
assert.ok(!/codex/i.test(about), '设置 › 关于 里不再出现 Codex');
// 界面不展示不等于许可义务没了：安装包内仍随附 LICENSE / NOTICE，约定来源是唯一规则文件（打包脚本按它落盘）。
const bundleSpec = JSON.parse(fs.readFileSync(path.join(root, 'server/agent_engine/codex-bundle-spec.json'), 'utf8'));
const licensePath = String(bundleSpec.license || '');
const noticePath = String(bundleSpec.notice || '');
assert.ok(licensePath.startsWith('THIRD_PARTY_NOTICES/') && licensePath.endsWith('LICENSE.txt'), '随包许可原文约定仍在：' + licensePath);
assert.ok(noticePath.startsWith('THIRD_PARTY_NOTICES/') && noticePath.endsWith('NOTICE.txt'), '随包归属声明约定仍在：' + noticePath);
assert.ok(fs.existsSync(path.join(root, 'server/agent_engine/components/LICENSE')), '许可原文源文件还在仓库里');
assert.ok(fs.existsSync(path.join(root, 'server/agent_engine/components/NOTICE')), '归属声明源文件还在仓库里');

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

console.log('[PASS] 对外品牌：界面文案里没有 Codex（设置 › 关于 也没有许可卡片），扫描 ' + files.length + ' 个源码文件');

// ---- 5. 后端 Python：用户可见的 detail / message 里不能再出现品牌 Codex ----
// 只扫 HTTPException 的 detail= 与 dict 的 "message":（f-string 只看字面部分）；
// 允许的技术 token：带路径/扩展名的脚本、配置文件（install_openai_codex_cli.bat、
// ~/.codex/config.toml 这类）与 CODEX_ 开头的 env 标识；NOTICE/许可正文不在 detail/message 里。
const BACKEND_ROOT_FILES = [path.join(root, 'main.py')];
const BACKEND_SKIP_DIRS = new Set(['__pycache__', 'node_modules', 'tests']);

function walkPython(dir, out) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const rel = path.relative(root, full).split(path.sep).join('/');
        if (entry.isDirectory()) {
            if (BACKEND_SKIP_DIRS.has(entry.name) || rel.startsWith('desktop/release/')) continue;
            walkPython(full, out);
        } else if (entry.name.endsWith('.py')) {
            out.push(full);
        }
    }
}
walkPython(path.join(root, 'server'), BACKEND_ROOT_FILES);

/** 读一段 Python 字符串字面量：返回 { value, end }；不是字符串返回 null */
function readPythonString(text, start) {
    let prefixLen = 0;
    while (prefixLen < 2 && /[rRbBuUfF]/.test(text[start + prefixLen] || '')) prefixLen += 1;
    const quoteAt = start + prefixLen;
    const quote = text[quoteAt];
    if (quote !== '"' && quote !== "'") return null;
    const triple = text.slice(quoteAt, quoteAt + 3) === quote.repeat(3);
    const delimiter = triple ? quote.repeat(3) : quote;
    let index = quoteAt + delimiter.length;
    let value = '';
    while (index < text.length) {
        if (text.slice(index, index + delimiter.length) === delimiter) {
            if (/f/i.test(text.slice(start, quoteAt))) value = value.replace(/\{[^{}]*\}/g, '');
            return { value, end: index + delimiter.length };
        }
        const ch = text[index];
        if (ch === '\\') { value += text.slice(index, index + 2); index += 2; continue; }
        if (!triple && ch === '\n') return null;
        value += ch;
        index += 1;
    }
    return null;
}

/** 注释与字符串占的区间：marker 落在里面说明是说明文字，不是真的 detail / message */
function pythonNonCodeSpans(text) {
    const spans = [];
    let index = 0;
    while (index < text.length) {
        const ch = text[index];
        if (ch === '#') {
            const end = text.indexOf('\n', index);
            const stop = end < 0 ? text.length : end;
            spans.push([index, stop]);
            index = stop;
            continue;
        }
        let prefixLen = 0;
        if (!/[A-Za-z0-9_]/.test(text[index - 1] || '')) {
            while (prefixLen < 2 && /[rRbBuUfF]/.test(text[index + prefixLen] || '')) prefixLen += 1;
        }
        const quoteAt = index + prefixLen;
        if (text[quoteAt] === '"' || text[quoteAt] === "'") {
            const literal = readPythonString(text, index);
            if (literal) {
                spans.push([index, literal.end]);
                index = literal.end;
                continue;
            }
        }
        index += 1;
    }
    return spans;
}

/** marker 之后只取「值本身」的字面量：直接字符串、括号内的字符串拼接、同一行的隐式拼接 */
function literalStringsAfter(text, start) {
    const values = [];
    let index = start;
    const skip = (allowNewline) => {
        while (index < text.length) {
            const ch = text[index];
            if (ch === ' ' || ch === '\t' || (allowNewline && /\s/.test(ch))) index += 1;
            else break;
        }
    };
    skip(true);
    if (text[index] === '(') {
        let depth = 1;
        index += 1;
        while (index < text.length && depth > 0) {
            const literal = readPythonString(text, index);
            if (literal) {
                values.push(literal.value);
                index = literal.end;
                continue;
            }
            if (text[index] === '(') depth += 1;
            else if (text[index] === ')') depth -= 1;
            index += 1;
        }
        return values;
    }
    while (index < text.length) {
        const literal = readPythonString(text, index);
        if (!literal) break;
        values.push(literal.value);
        index = literal.end;
        skip(false);
        if (text[index] === '+') { index += 1; skip(true); continue; }
        let nextQuote = index;
        while (nextQuote < index + 2 && /[rRbBuUfF]/.test(text[nextQuote] || '')) nextQuote += 1;
        if (text[nextQuote] !== '"' && text[nextQuote] !== "'") break;
    }
    return values;
}

/** 去掉允许的技术 token（脚本/配置文件名、路径、CODEX_ env），剩下的才算文案品牌 */
function stripAllowedBackendTokens(text) {
    return String(text || '')
        .replace(/\b[A-Z0-9_]*CODEX_[A-Z0-9_]*\b/g, '')
        .replace(/[\w.\-/\\~]*codex[\w.\-/\\~]*\.(?:bat|cmd|sh|ps1|toml|json|ya?ml|exe)\b/gi, '')
        .replace(/(?:~[\\/]|[A-Za-z]:[\\/]|\/)[^\s"'，。：；、（）()]*codex[^\s"'，。：；、（）()]*/gi, '');
}

function backendCopyViolations(source, rel) {
    const rows = [];
    const spans = pythonNonCodeSpans(source);
    // 只认调用参数 detail= 与 dict 的 "message":；局部变量 / 属性赋值（detail =、self.detail =）不算
    const marker = /(?:[(,]\s*detail\s*=)|(?:"message"\s*:)|(?:'message'\s*:)/g;
    let match;
    let spanIndex = 0;
    let lineCursor = 0;
    let line = 1;
    while ((match = marker.exec(source)) !== null) {
        while (spanIndex < spans.length && spans[spanIndex][1] <= match.index) spanIndex += 1;
        // "message" 这个键本身就是字符串，span 起点等于 match.index 时放行；更早的才是注释/docstring
        if (spanIndex < spans.length && spans[spanIndex][0] < match.index) continue;
        for (; lineCursor < match.index; lineCursor += 1) {
            if (source[lineCursor] === '\n') line += 1;
        }
        for (const value of literalStringsAfter(source, marker.lastIndex)) {
            if (/codex/i.test(stripAllowedBackendTokens(value))) {
                rows.push(rel + ':' + line + '  ' + value.trim().replace(/\s+/g, ' ').slice(0, 120));
            }
        }
    }
    return rows;
}

// 自检：品牌文案要被抓到；脚本文件名 / env 标识不许误报
const probeDetail = backendCopyViolations('raise HTTPException(status_code=400, detail="未找到 OpenAI Codex CLI。")\n', 'probe.py');
assert.ok(probeDetail.length === 1, 'detail 里的品牌 Codex 文案要被抓到');
const probeMessage = backendCopyViolations('payload = {"message": "OpenAI Codex CLI 可用"}\n', 'probe.py');
assert.ok(probeMessage.length === 1, 'dict message 里的品牌 Codex 文案要被抓到');
const probeScript = backendCopyViolations('raise HTTPException(status_code=400, detail="未找到 GPT CLI。请先运行 CLI/windows/openai/install_openai_codex_cli.bat")\n', 'probe.py');
assert.ok(probeScript.length === 0, '带扩展名的脚本文件名不算品牌文案');
const probeEnv = backendCopyViolations('raise HTTPException(status_code=504, detail="GPT CLI 执行超时。可设置 CODEX_CLI_TIMEOUT 增大等待时间。")\n', 'probe.py');
assert.ok(probeEnv.length === 0, 'CODEX_ env 标识不算品牌文案');

const backendViolations = BACKEND_ROOT_FILES.flatMap((file) =>
    backendCopyViolations(fs.readFileSync(file, 'utf8'),
        path.relative(root, file).split(path.sep).join('/')));
if (backendViolations.length) {
    console.error('后端用户可见文案里还有 Codex（' + backendViolations.length + ' 处）：');
    for (const row of backendViolations) console.error('  ✗ ' + row);
    process.exit(1);
}
console.log('[PASS] 后端文案：detail / message 里没有 Codex，扫描 ' + BACKEND_ROOT_FILES.length
    + ' 个 Python 文件（脚本名 / 配置路径 / CODEX_ env 除外）');

// ---- 6. 后端 Python：print(...) 打到控制台的文案里不能再出现品牌 Codex ----
// 只认 print 调用内部的字符串字面量；多行调用、隐式拼接都算，f-string 只看字面部分
// （{...} 里的表达式不展开）。logging / 日志文件属于内部记录，保留原文不扫。
const PRINT_ROOT_FILES = [path.join(root, 'main.py'), path.join(root, 'launcher.py')];
walkPython(path.join(root, 'server'), PRINT_ROOT_FILES);

/** 把注释与字符串区间抹成空格（保留换行），只在剩下的代码里找 print( */
function maskPythonNonCode(source, spans) {
    const chars = source.split('');
    for (const [start, stop] of spans) {
        for (let index = start; index < stop; index += 1) {
            if (chars[index] !== '\n') chars[index] = ' ';
        }
    }
    return chars.join('');
}

function pythonLineStarts(source) {
    const starts = [0];
    for (let index = 0; index < source.length; index += 1) {
        if (source[index] === '\n') starts.push(index + 1);
    }
    return starts;
}

function pythonLineAt(starts, index) {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
        const mid = (low + high + 1) >> 1;
        if (starts[mid] <= index) low = mid;
        else high = mid - 1;
    }
    return low + 1;
}

/** 从 print 的左括号开始，收集这次调用里的所有字符串字面量 */
function printCallLiterals(source, openIndex) {
    const literals = [];
    let index = openIndex + 1;
    let depth = 1;
    while (index < source.length && depth > 0) {
        const ch = source[index];
        if (ch === '#') {
            const end = source.indexOf('\n', index);
            index = end < 0 ? source.length : end;
            continue;
        }
        const literal = readPythonString(source, index);
        if (literal) {
            literals.push({ value: literal.value, index });
            index = literal.end;
            continue;
        }
        if (ch === '(') depth += 1;
        else if (ch === ')') depth -= 1;
        index += 1;
    }
    return literals;
}

function printCopyViolations(source, rel) {
    const rows = [];
    const masked = maskPythonNonCode(source, pythonNonCodeSpans(source));
    const starts = pythonLineStarts(source);
    const pattern = /\bprint\s*\(/g;
    let match;
    while ((match = pattern.exec(masked)) !== null) {
        const openIndex = match.index + match[0].length - 1;
        for (const literal of printCallLiterals(source, openIndex)) {
            if (!/codex/i.test(literal.value)) continue;
            rows.push(rel + ':' + pythonLineAt(starts, literal.index) + '  '
                + literal.value.trim().replace(/\s+/g, ' ').slice(0, 120));
        }
    }
    return rows;
}

// 自检：print 里的品牌要被抓到；NOVAI agent、logging、f-string 表达式都不许误报
const probePrintBrand = printCopyViolations('print("后台补下载 Codex 组件")\n', 'probe.py');
assert.ok(probePrintBrand.length === 1, 'print 里的品牌 Codex 文案要被抓到');
const probePrintAgent = printCopyViolations('print("[Agent] NOVAI agent 就绪")\n', 'probe.py');
assert.ok(probePrintAgent.length === 0, 'print 里的 NOVAI agent 不算违规');
const probePrintLogging = printCopyViolations('logging.warning("Codex ...")\n', 'probe.py');
assert.ok(probePrintLogging.length === 0, 'logging 里的 Codex 不属于 print，不抓');
const probePrintMultiline = printCopyViolations('print("[Agent] 启动清理旧 "\n      "Codex 令牌痕迹")\n', 'probe.py');
assert.ok(probePrintMultiline.length === 1, '多行 / 隐式拼接的 print 文案要被抓到');
const probePrintFstring = printCopyViolations('print(f"[Codex] {name} 就绪")\n', 'probe.py');
assert.ok(probePrintFstring.length === 1, 'f-string 的字面部分也要抓');
const probePrintFstringExpr = printCopyViolations('print(f"[Agent] {codex_name} 就绪")\n', 'probe.py');
assert.ok(probePrintFstringExpr.length === 0, 'f-string 表达式里的变量名不算字面文案');

const printViolations = PRINT_ROOT_FILES.flatMap((file) =>
    printCopyViolations(fs.readFileSync(file, 'utf8'),
        path.relative(root, file).split(path.sep).join('/')));
assert.ok(PRINT_ROOT_FILES.length > 100, '扫描范围要覆盖 main.py / launcher.py 与 server 源码');
if (printViolations.length) {
    console.error('print 到控制台的文案里还有 Codex（' + printViolations.length + ' 处）：');
    for (const row of printViolations) console.error('  ✗ ' + row);
    process.exit(1);
}
console.log('[PASS] 后端 print：控制台文案里没有 Codex，扫描 ' + PRINT_ROOT_FILES.length
    + ' 个 Python 文件（print 内字符串字面量，f-string 只看字面部分）');

// ---- 7. 打包产物里，安装/组件布局路径与用户可见路径不能出现 codex 段 ----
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
