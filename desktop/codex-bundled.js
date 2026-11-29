'use strict';
// 随包 Codex（构建时按平台/架构只带一份，见 desktop/scripts/prepare-codex.js）在桌面壳侧的注入。
// 有 <Resources>/codex/codex(.exe) 才注入 NOVAI_CODEX_BUNDLED（绝对路径）——这是与后端约定的
// 唯一变量名；NOVAI_CODEX_BIN 是用户/在线组件优先级更高的覆盖口，这里不碰。版本号取同目录
// codex-bundle.json 的 version，缺省/坏文件就不注入 NOVAI_CODEX_BUNDLED_VERSION（后端状态显示会退回未知）。
//
// 目录名 / 清单名 / 二进制名 / 环境变量名全部来自 server/agent_engine/codex-bundle-spec.json，
// 传统安装包的 launcher.py 读的是同一份：Electron 壳与 PyInstaller 壳不许各写一套命名。
const fs = require('fs');
const path = require('path');

const SPEC_NAME = 'codex-bundle-spec.json';
const SPEC_ENV = 'NOVAI_CODEX_BUNDLE_SPEC';
let warnedMissingSpec = false;

// 规则文件的查找顺序：显式环境变量（测试 / 排查）> 仓库开发态 > 打包后的 extraResources。
function specCandidates(resourcesPath) {
    const list = [];
    const explicit = String(process.env[SPEC_ENV] || '').trim();
    if (explicit) list.push(explicit);
    list.push(path.join(__dirname, '..', 'server', 'agent_engine', SPEC_NAME));
    if (resourcesPath) list.push(path.join(resourcesPath, 'backend', 'server', 'agent_engine', SPEC_NAME));
    return list;
}

function readBundleSpec(resourcesPath) {
    for (const file of specCandidates(resourcesPath)) {
        let doc = null;
        try {
            doc = JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch (_) {
            continue;
        }
        if (!doc || typeof doc !== 'object' || !doc.bundleDir || !doc.manifest
            || !doc.binary || !doc.env || !doc.env.bin) {
            continue;
        }
        return { spec: doc, file: file };
    }
    if (!warnedMissingSpec) {
        warnedMissingSpec = true;
        console.warn('[codex-bundled] 找不到随包规则 ' + SPEC_NAME + '，不注入随包 Codex（候选：'
            + specCandidates(resourcesPath).join('、') + '）');
    }
    return null;
}

// 平台 → 二进制文件名（win32* → codex.exe，其余 default）。规则由共享 spec 给出。
function binaryName(spec, platform) {
    const key = String(platform || process.platform || '').toLowerCase();
    for (const name of Object.keys(spec.binary)) {
        if (name === 'default') continue;
        if (key.indexOf(String(name).toLowerCase()) === 0) return spec.binary[name];
    }
    return spec.binary.default;
}

function resolveBundledCodex(platform, resourcesPath) {
    const root = resourcesPath === undefined ? process.resourcesPath : resourcesPath;
    if (!root) return null;
    const found = readBundleSpec(root);
    if (!found) return null;
    const spec = found.spec;
    const dir = path.join(root, String(spec.roots.electron || '.'), spec.bundleDir);
    const bin = path.join(dir, binaryName(spec, platform));
    try {
        if (!fs.existsSync(bin)) return null;
        let version = '';
        try {
            const meta = JSON.parse(fs.readFileSync(path.join(dir, spec.manifest), 'utf8'));
            version = String((meta && meta.version) || '').trim();
        } catch (_) {
            version = '';
        }
        return { bin: bin, dir: dir, version: version, spec: spec, specFile: found.file };
    } catch (_) {
        return null;
    }
}

function applyBundledCodexEnv(backendEnv, platform, resourcesPath) {
    const bundled = resolveBundledCodex(platform, resourcesPath);
    if (!bundled) return null;
    backendEnv[bundled.spec.env.bin] = bundled.bin;
    if (bundled.version) backendEnv[bundled.spec.env.version] = bundled.version;
    return bundled;
}

module.exports = { resolveBundledCodex, applyBundledCodexEnv, readBundleSpec, binaryName, SPEC_NAME };
