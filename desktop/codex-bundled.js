'use strict';
// 随包 Codex（构建时按平台/架构只带一份，见 desktop/scripts/prepare-codex.js）在桌面壳侧的注入。
// 有 Resources/codex/codex(.exe) 才注入 NOVAI_CODEX_BUNDLED（绝对路径）——这是与后端约定的唯一变量名；
// NOVAI_CODEX_BIN 是用户/在线组件优先级更高的覆盖口，这里不碰。版本号取同目录 codex-bundle.json
// 的 version，缺省/坏文件就不注入 NOVAI_CODEX_BUNDLED_VERSION（后端状态显示会退回未知）。
const fs = require('fs');
const path = require('path');

function resolveBundledCodex(platform, resourcesPath) {
    const root = resourcesPath === undefined ? process.resourcesPath : resourcesPath;
    if (!root) return null;
    const dir = path.join(root, 'codex');
    const bin = path.join(dir, (platform || process.platform) === 'win32' ? 'codex.exe' : 'codex');
    try {
        if (!fs.existsSync(bin)) return null;
        let version = '';
        try {
            const meta = JSON.parse(fs.readFileSync(path.join(dir, 'codex-bundle.json'), 'utf8'));
            version = String((meta && meta.version) || '').trim();
        } catch (_) {
            version = '';
        }
        return { bin, dir, version };
    } catch (_) {
        return null;
    }
}

function applyBundledCodexEnv(backendEnv, platform, resourcesPath) {
    const bundled = resolveBundledCodex(platform, resourcesPath);
    if (!bundled) return null;
    backendEnv.NOVAI_CODEX_BUNDLED = bundled.bin;
    if (bundled.version) backendEnv.NOVAI_CODEX_BUNDLED_VERSION = bundled.version;
    return bundled;
}

module.exports = { resolveBundledCodex, applyBundledCodexEnv };
