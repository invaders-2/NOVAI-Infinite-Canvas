#!/usr/bin/env node
'use strict';
// Codex 组件元数据的唯一入口：只从 server/agent_engine/component.py 的
// CODEX_COMPONENT_VERSION / COMPONENT_ARTIFACTS 取版本与哈希，打包脚本里不再抄第二份。
// 打包机必须能跑 Python（CI 与本地都满足）；找不到解释器时抛错，绝不回落默认值。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const DESKTOP = path.resolve(__dirname, '..');
const REPO = path.resolve(DESKTOP, '..');

// 生产只认 python3（任务约定）；Windows 上 python3 常不存在，才退到 python。
// 可用 NOVAI_PYTHON 显式指定解释器（与 desktop/main.js 的后端解释器变量同名同义）。
const PYTHON_CANDIDATES = ['python3', 'python'];

const PY_SNIPPET = "import json;from server.agent_engine import component as c;"
    + "print(json.dumps({'version': c.CODEX_COMPONENT_VERSION, 'artifacts': c.COMPONENT_ARTIFACTS}))";

function pythonCandidates() {
    const explicit = String(process.env.NOVAI_PYTHON || '').trim();
    return explicit ? [explicit] : PYTHON_CANDIDATES.slice();
}

// 返回 { version, artifacts: { platform: { sha256, size } } }。
function readComponentMeta() {
    const errors = [];
    for (const python of pythonCandidates()) {
        try {
            const out = execFileSync(python, ['-c', PY_SNIPPET], {
                cwd: REPO,
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            const doc = JSON.parse(String(out).trim());
            const version = String(doc.version || '').trim();
            const artifacts = doc.artifacts;
            if (!version) throw new Error('component.py 的 CODEX_COMPONENT_VERSION 是空的');
            if (!artifacts || typeof artifacts !== 'object' || Array.isArray(artifacts)) {
                throw new Error('component.py 的 COMPONENT_ARTIFACTS 不是对象');
            }
            const table = {};
            for (const key of Object.keys(artifacts)) {
                const row = artifacts[key] || {};
                const sha256 = String(row.sha256 || '').trim().toLowerCase();
                const size = Number(row.size);
                if (!/^[0-9a-f]{64}$/.test(sha256) || !Number.isInteger(size) || size <= 0) {
                    throw new Error('COMPONENT_ARTIFACTS[' + key + '] 的 sha256/size 不合法');
                }
                table[key] = { sha256: sha256, size: size };
            }
            if (!Object.keys(table).length) throw new Error('COMPONENT_ARTIFACTS 是空的');
            return { version: version, artifacts: table, python: python };
        } catch (err) {
            const detail = String((err && err.stderr) || (err && err.message) || err).trim();
            errors.push(python + ': ' + detail.split(/\r?\n/).slice(-3).join(' | '));
        }
    }
    throw new Error('读不到 server/agent_engine/component.py 的组件元数据（需要可用的 python3）：\n  '
        + errors.join('\n  '));
}

function supportedPlatforms(meta) {
    return Object.keys(meta.artifacts);
}

function codexBinaryName(platformKey) {
    return String(platformKey || '').indexOf('win32') === 0 ? 'codex.exe' : 'codex';
}

function sha256File(file) {
    const hash = crypto.createHash('sha256');
    const fd = fs.openSync(file, 'r');
    try {
        const buffer = Buffer.allocUnsafe(1024 * 1024);
        let read = 0;
        while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
            hash.update(buffer.subarray(0, read));
        }
    } finally {
        fs.closeSync(fd);
    }
    return hash.digest('hex');
}

function fileSize(file) {
    return fs.statSync(file).size;
}

module.exports = {
    REPO,
    DESKTOP,
    readComponentMeta,
    supportedPlatforms,
    codexBinaryName,
    sha256File,
    fileSize,
};
