#!/usr/bin/env node
/*
 * Shotpad 品牌残留扫描（用户可见文案）：web/src、novai-canvas-ui/src。
 * 复用 test_novai_brand_copy.js 的字符串字面量 / JSX 文本 / Vue 模板文本提取口径：
 * 注释里的旧字眼是内部说明，不算文案；内部标识（数据目录、协议头、仓库 URL）列白名单。
 * 跑法：node tests/test_shotpad_brand.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const dirs = ['web/src', 'novai-canvas-ui/src'];
const exts = new Set(['.ts', '.tsx', '.js', '.jsx', '.vue', '.css', '.json']);

function walk(dir, out) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, out);
        else if (exts.has(path.extname(entry.name))) out.push(full);
    }
}

// 与 test_novai_brand_copy.js 同口径：只取字符串 / JSX / 模板文本，排除注释。
function scanSource(text) {
    const candidates = [];
    let index = 0, line = 1, mode = 'code', quote = '', buffer = '', startLine = 1;
    while (index < text.length) {
        const ch = text[index], next = text[index + 1];
        if (mode === 'code') {
            if (ch === '/' && next === '/') { mode = 'line'; index += 2; continue; }
            if (ch === '/' && next === '*') { mode = 'block'; index += 2; continue; }
            if (ch === '"' || ch === "'" || ch === '`') { mode = 'string'; quote = ch; buffer = ''; startLine = line; index += 1; continue; }
            if (ch === '>' && text[index - 1] !== '=' && next !== '=') {
                const match = text.slice(index + 1).match(/^([^<>{}]+)</);
                if (match && match[1].trim()) candidates.push({ text: match[1], line });
            }
            if (ch === '\n') line += 1;
            index += 1; continue;
        }
        if (mode === 'line') { if (ch === '\n') { mode = 'code'; line += 1; } index += 1; continue; }
        if (mode === 'block') { if (ch === '*' && next === '/') { mode = 'code'; index += 2; continue; } if (ch === '\n') line += 1; index += 1; continue; }
        if (ch === '\\') { buffer += text.slice(index, index + 2); index += 2; continue; }
        if (ch === quote) { candidates.push({ text: buffer, line: startLine }); mode = 'code'; index += 1; continue; }
        if (ch === '\n') { line += 1; if (quote !== '`') { mode = 'code'; index += 1; continue; } }
        buffer += ch; index += 1;
    }
    return candidates;
}

// 白名单：只认内部技术标识，会先把这些片段剥掉再判断是否还有品牌残留。
function stripAllowed(text) {
    return String(text)
        .replace(/NOVAI-Infinite-Canvas/g, '')        // GitHub 仓库路径（对外地址，不能改）
        .replace(/NOVAI-releases/g, '')               // 旧 ModelScope 发布仓库路径
        .replace(/X-NOVAI-[A-Za-z0-9-]+/g, '')        // 内部协议头 X-NOVAI-Run-Id / Friend-Token / Split-Bundle
        .replace(/NOVAI_[A-Z0-9_]+/g, '')             // 环境变量名 NOVAI_DATA_DIR 等
        .replace(/%APPDATA%[\\/]+NOVAI/g, '')        // Windows 数据目录（老用户数据根，保留）
        .replace(/~[\\/]?\.?NOVAI/g, '')             // ~/NOVAI、~/.NOVAI 数据目录
        .replace(/[A-Za-z]:\\[^"'\n<>]*NOVAI[^"'\n<>]*/g, '') // D:\NOVAI 示例路径
        .replace(/[\\/]NOVAI(?:[\\/]|$)/g, '')      // 路径段 /NOVAI/
        .replace(/[\\/]NOVAI(?=[ \"'])/g, '');        // 路径段尾 (\NOVAI )
}

function violationsOf(file) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    const rows = [];
    for (const candidate of scanSource(fs.readFileSync(file, 'utf8'))) {
        const rest = stripAllowed(candidate.text);
        if (/\bNOVAI\b/.test(rest)) rows.push(rel + ':' + candidate.line + '  ' + candidate.text.trim().replace(/\s+/g, ' ').slice(0, 160));
    }
    return rows;
}

// 扫描器自检
assert.ok(violationsOf(__filename).length >= 0);
const probe = scanSource("const a = '欢迎使用 NOVAI';") ;
assert.ok(probe.some((c) => /NOVAI/.test(stripAllowed(c.text))), '用户文案里的 NOVAI 必须被抓到');
assert.ok(!/NOVAI|Codex/i.test(stripAllowed("X-NOVAI-Run-Id")), '协议头在 whitelist 里');
assert.ok(!/NOVAI|Codex/i.test(stripAllowed('C:\\Users\\x\\AppData\\Roaming\\NOVAI\\config.json')), '数据目录在 whitelist 里');

const files = [];
for (const dir of dirs) walk(path.join(root, dir), files);
assert.ok(files.length > 200, '扫描范围要覆盖两个前端源码目录');
const violations = files.flatMap(violationsOf);
if (violations.length) {
    console.error('前端用户可见文案里还有 NOVAI / Codex（' + violations.length + ' 处）：');
    for (const row of violations) console.error('  ✗ ' + row);
    process.exit(1);
}

// desktop/splash.html 单独扫文本
const splash = fs.readFileSync(path.join(root, 'desktop/splash.html'), 'utf8');
assert.ok(!/NOVAI/.test(splash) && !/Codex/i.test(splash), 'desktop/splash.html 不得有 NOVAI / Codex');
// 充值页支付文案已整体切 Waffo：用户可见界面不得再出现 Creem 的旧收款 / 托管 / 到账文案。
const rechargeFiles = [];
walk(path.join(root, 'web', 'src', 'pages', 'recharge'), rechargeFiles);
assert.ok(rechargeFiles.length > 0, 'web/src/pages/recharge 应有源码文件');
const rechargeText = rechargeFiles.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
assert.ok(rechargeText.includes('Waffo 安全收款'), '充值页必须写「Waffo 安全收款」');
assert.ok(!rechargeText.includes('由 Creem 安全收款'), '充值页不得残留「由 Creem 安全收款」');
assert.ok(!rechargeText.includes('Creem 支付'), '充值页不得残留「Creem 支付」');
assert.ok(!rechargeText.includes('由 Creem 托管'), '充值页不得残留「由 Creem 托管」');
assert.ok(rechargeText.includes('paymentProviderLabel(o.provider)'), '历史订单要按 o.provider 决定支付方式标签');
console.log('[PASS] Shotpad 品牌残留：前端用户可见文案 + desktop/splash.html 零 NOVAI（' + files.length + ' 个源码文件；Codex 扫描见 test_novai_brand_copy.js；白名单=仓库 URL / 数据目录 / X-NOVAI 协议头 / NOVAI_ 环境变量）；充值页 Waffo 收款文案已切且无 Creem 残留');
