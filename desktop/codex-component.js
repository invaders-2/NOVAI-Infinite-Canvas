// Codex 组件（按需下载）在桌面壳侧的落点与解析。
//
// 分工：真正的下载/校验/解压全在 Python 侧（server/agent_engine/component.py）——那里有
// sha256 + size 校验、路径穿越防护和原子落盘；桌面壳只读 <dataDir>/components/codex/active.json
// 把已装好的二进制注入 NOVAI_CODEX_BIN（没装就什么都不做，引擎继续沿用原顺序）。
//
// 这里不做哈希：启动路径上别为 200MB 二进制做 sha256，省下的时间给启动动画。
// 版本号必须与 Python 的 CODEX_COMPONENT_VERSION 一致（tests 里读了 .py 对比，漂了就红）。
'use strict';

const fs = require('fs');
const path = require('path');

const CODEX_COMPONENT_VERSION = '0.139.0';
const COMPONENT_DIRNAME = 'components';
const COMPONENT_NAME = 'codex';
const ACTIVE_NAME = 'active.json';
const SUPPORTED_PLATFORMS = ['darwin-arm64', 'darwin-x64', 'win32-x64'];
const SHA256_RE = /^[0-9a-f]{64}$/;

function componentError(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
}

// sys.platform / process.arch 口径与 Python current_platform 一致。
function componentPlatformKey(platform, arch) {
    const system = String(platform === undefined || platform === null ? process.platform : platform).toLowerCase();
    const rawArch = String(arch === undefined || arch === null ? process.arch : arch).toLowerCase();
    let normalized = '';
    if (rawArch === 'arm64' || rawArch === 'aarch64') normalized = 'arm64';
    else if (rawArch === 'x64' || rawArch === 'x86_64' || rawArch === 'amd64') normalized = 'x64';
    if (system.indexOf('darwin') === 0) {
        return normalized ? 'darwin-' + normalized : '';
    }
    if (system.indexOf('win') === 0) {
        return normalized === 'x64' ? 'win32-x64' : '';
    }
    return '';
}

function componentRoot(dataDir) {
    const root = String(dataDir === undefined || dataDir === null ? '' : dataDir).trim();
    if (!root) return '';
    return path.join(root, COMPONENT_DIRNAME, COMPONENT_NAME);
}

function componentDir(dataDir, version, platformKey) {
    const root = componentRoot(dataDir);
    if (!root) return '';
    return path.join(root, String(version || CODEX_COMPONENT_VERSION),
        String(platformKey || componentPlatformKey()));
}

function codexBinaryName(platformKey) {
    return String(platformKey || '').indexOf('win32') === 0 ? 'codex.exe' : 'codex';
}

function activeStatePath(dataDir) {
    const root = componentRoot(dataDir);
    return root ? path.join(root, ACTIVE_NAME) : '';
}

function readActiveState(dataDir) {
    const file = activeStatePath(dataDir);
    if (!file) return {};
    try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch (_) {
        return {};
    }
}

// 清单解析：字段口径与 Python parse_manifest 相同（版本锁定、平台白名单、sha256、size）。
function parseManifest(payload, expectedVersion) {
    let doc = payload;
    if (typeof doc === 'string' || Buffer.isBuffer(doc)) {
        try {
            doc = JSON.parse(String(doc));
        } catch (_) {
            throw componentError('manifest_invalid', '清单不是合法 JSON');
        }
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
        throw componentError('manifest_invalid', '清单必须是 JSON 对象');
    }
    const want = String(expectedVersion || CODEX_COMPONENT_VERSION);
    const version = String(doc.version || '').trim();
    if (!version) throw componentError('manifest_invalid', '清单缺少 version');
    if (version !== want) {
        throw componentError('version_mismatch',
            '清单版本 ' + version + ' 与锁定的组件版本 ' + want + ' 不一致');
    }
    if (!Array.isArray(doc.files) || !doc.files.length) {
        throw componentError('manifest_invalid', '清单缺少 files 列表');
    }
    const table = {};
    doc.files.forEach((item) => {
        if (!item || typeof item !== 'object') throw componentError('manifest_invalid', 'files 里每一项必须是对象');
        const platformKey = String(item.platform || '').trim();
        if (!platformKey) throw componentError('manifest_invalid', 'files 里缺 platform');
        if (SUPPORTED_PLATFORMS.indexOf(platformKey) < 0) {
            throw componentError('platform_unsupported', '清单声明了不支持的平台 ' + platformKey);
        }
        if (table[platformKey]) throw componentError('duplicate_platform', '清单里 ' + platformKey + ' 出现了多次');
        const url = String(item.url || '').trim();
        if (!/^https?:\/\/./i.test(url)) throw componentError('url_scheme', platformKey + ' 的 url 只允许 http(s)');
        const sha256 = String(item.sha256 || '').trim().toLowerCase();
        if (!SHA256_RE.test(sha256)) throw componentError('manifest_invalid', platformKey + ' 的 sha256 必须是 64 位十六进制');
        const size = Number(item.size);
        if (!Number.isInteger(size) || size <= 0) throw componentError('manifest_invalid', platformKey + ' 的 size 必须是正整数');
        table[platformKey] = { platform: platformKey, url: url, sha256: sha256, size: size };
    });
    return { version: version, files: table };
}

function selectEntry(manifest, platformKey) {
    const key = String(platformKey || componentPlatformKey());
    if (!key) throw componentError('platform_unsupported', '当前系统不在组件支持范围');
    const files = manifest && manifest.files ? manifest.files : {};
    if (!files[key]) {
        throw componentError('platform_unavailable', '组件清单里没有 ' + key + '（清单只有：'
            + (Object.keys(files).join('、') || '无') + '）');
    }
    return files[key];
}

// 已装好、版本/平台/大小都对得上才返回路径；否则 ''（引擎继续按 env > PATH 找）。
function resolveInstalledBin(dataDir, options) {
    const opts = Object.assign({ version: CODEX_COMPONENT_VERSION }, options || {});
    const root = componentRoot(dataDir);
    if (!root || !fs.existsSync(root)) return '';
    const state = readActiveState(dataDir);
    if (String(state.version || '') !== String(opts.version)) return '';
    const platformKey = componentPlatformKey(opts.platform, opts.arch);
    if (!platformKey) return '';
    if (String(state.platform || '') !== platformKey) return '';
    const rel = String(state.bin || '').replace(/\\/g, '/').trim();
    if (!rel || rel.charAt(0) === '/' || /^[A-Za-z]:/.test(rel)) return '';
    if (rel.split('/').indexOf('..') >= 0) return '';
    const rootReal = fs.realpathSync(root);
    const binPath = path.resolve(rootReal, rel);
    if (binPath !== rootReal && binPath.indexOf(rootReal + path.sep) !== 0) return '';
    let stat = null;
    try {
        stat = fs.statSync(binPath);
    } catch (_) {
        return '';
    }
    if (!stat.isFile()) return '';
    if (Number.isInteger(state.size) && state.size > 0 && stat.size !== state.size) return '';
    try {
        fs.accessSync(binPath, fs.constants.X_OK);
    } catch (_) {
        return '';
    }
    return binPath;
}

module.exports = {
    CODEX_COMPONENT_VERSION,
    COMPONENT_DIRNAME,
    COMPONENT_NAME,
    ACTIVE_NAME,
    SUPPORTED_PLATFORMS,
    componentPlatformKey,
    componentRoot,
    componentDir,
    codexBinaryName,
    activeStatePath,
    readActiveState,
    parseManifest,
    selectEntry,
    resolveInstalledBin,
};
