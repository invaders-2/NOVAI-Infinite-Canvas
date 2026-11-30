// Codex 组件（按需下载）在桌面壳侧的落点与解析。
//
// 分工：真正的下载/校验/解压全在 Python 侧（server/agent_engine/component.py）——那里有
// sha256 + size 校验、路径穿越防护和原子落盘；桌面壳只读 <dataDir>/components/novai-agent/active.json
// 把已装好的二进制注入 NOVAI_CODEX_BIN（没装就什么都不做，引擎继续沿用原顺序）。
// 旧目录 components/codex 由后端启动时改名（config.ensure_home → component.migrate_legacy_component）。
//
// 这里不做哈希：启动路径上别为 200MB 二进制做 sha256，省下的时间给启动动画。
// 版本号与三个平台的 sha256/size 必须与 Python 的 CODEX_COMPONENT_VERSION /
// COMPONENT_ARTIFACTS 一致（tests 里读了 .py 对比，漂了就红）。
// 清单只给下载地址；清单里带的 sha256/size 只用来跟写死值核对，不一致直接拒绝。
'use strict';

const fs = require('fs');
const path = require('path');

// 0.139.0-r2：r2 只是重新打包的修订号（只改目录名 / 二进制名），二进制内容不变
// （哈希仍是 0.139.0 那组）；比较时 -r2 依附同一上游版本（0.139.0-r2 > 0.139.0）。
const CODEX_COMPONENT_VERSION = '0.139.0-r2';
const COMPONENT_DIRNAME = 'components';
const COMPONENT_NAME = 'novai-agent';
const ACTIVE_NAME = 'active.json';
// 与 Python 的 NOTICES_DIRNAME / LICENSE_FILE_NAME / NOTICE_FILE_NAME 一致
const NOTICES_DIRNAME = 'THIRD_PARTY_NOTICES';
const LICENSE_FILE_NAME = 'novai-agent-LICENSE.txt';
const NOTICE_FILE_NAME = 'novai-agent-NOTICE.txt';
const SUPPORTED_PLATFORMS = ['darwin-arm64', 'darwin-x64', 'win32-x64'];
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;

// 与 server/agent_engine/component.py 的 COMPONENT_ARTIFACTS 逐项一致（二进制口径）。
// 来源：npm 包 @openai/codex@0.139.0-<平台> 的 vendor 目录，换版本时两边一起重算。
const COMPONENT_ARTIFACTS = {
    'darwin-arm64': { sha256: 'c6ede9ef9b672ef5a99384e507bec5476cbb60934c03f19cbd0355d9fdd83915', size: 212170720 },
    'darwin-x64': { sha256: '185ba5d0277e8b10f1af4d8cf26f0ee2c34df16318351755a592c2410b12ab26', size: 238873392 },
    'win32-x64': { sha256: '77a84f8078400467ade4301d827b8bcea2d29b6838c9cd162bf3573b7ef97e10', size: 278610224 },
};
// http 仅限本机回环（本地测试）；file 只给本机测试用。
const LOCAL_HTTP_HOSTS = ['127.0.0.1', 'localhost', '::1'];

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
    return String(platformKey || '').indexOf('win32') === 0 ? 'novai-agent.exe' : 'novai-agent';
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

function normalizeHost(hostname) {
    return String(hostname || '').replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
}

// URL 口径与 Python _check_url 一致：https 之外只放行本机 http；file 只给本机测试。
function checkUrl(rawUrl, field) {
    const url = String(rawUrl === undefined || rawUrl === null ? '' : rawUrl).trim();
    if (!url) throw componentError('manifest_invalid', '清单里的 ' + field + ' 为空');
    let parsed = null;
    try {
        parsed = new URL(url);
    } catch (_) {
        throw componentError('manifest_invalid', field + ' 不是完整 URL：' + url);
    }
    const scheme = String(parsed.protocol || '').replace(/:$/, '').toLowerCase();
    if (['https', 'http', 'file'].indexOf(scheme) < 0) {
        throw componentError('url_scheme', field + ' 只允许 https/http(仅本机)/file，收到 ' + url);
    }
    if (scheme === 'http' && LOCAL_HTTP_HOSTS.indexOf(normalizeHost(parsed.hostname)) < 0) {
        throw componentError('url_scheme',
            field + ' 只允许 https；http 仅限本机测试（127.0.0.1/localhost/::1），收到 ' + url);
    }
    return url;
}

function artifactSpec(platformKey) {
    const key = String(platformKey || '').trim();
    const row = COMPONENT_ARTIFACTS[key];
    if (!row) {
        throw componentError('platform_unsupported', '没有 ' + (key || '?') + ' 的内置哈希（只支持 '
            + SUPPORTED_PLATFORMS.join('、') + '）');
    }
    return { sha256: row.sha256, size: row.size };
}

// 清单解析：字段口径与 Python parse_manifest 相同（版本锁定、平台白名单、url/urls、
// 可选的 sha256/size 只能与写死值一致）。每个平台的地址可以是 "url"（老格式，单地址）或
// "urls"（数组，按顺序回落），两者都有时 urls 优先，url 保留为 urls[0]。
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
        let urls = [];
        const rawUrls = item.urls;
        if (rawUrls !== undefined && rawUrls !== null) {
            if (!Array.isArray(rawUrls) || !rawUrls.length) {
                throw componentError('manifest_invalid', platformKey + ' 的 urls 必须是非空数组');
            }
            urls = rawUrls.map((candidate, index) => {
                if (typeof candidate !== 'string' || !candidate.trim()) {
                    throw componentError('manifest_invalid',
                        platformKey + '.urls[' + index + '] 必须是非空字符串');
                }
                return checkUrl(candidate, platformKey + '.urls[' + index + ']');
            });
        }
        if (!urls.length) urls = [checkUrl(item.url, platformKey + '.url')];
        const url = urls[0];
        const pinned = artifactSpec(platformKey);
        // sha256/size 可选：只用于核对写死值，校验与下载一律用 pinned。
        const declaredSha = item.sha256;
        const hasSha = declaredSha !== undefined && declaredSha !== null && String(declaredSha).trim() !== '';
        let sha256 = '';
        if (hasSha) {
            sha256 = String(declaredSha).trim().toLowerCase();
            if (!SHA256_RE.test(sha256)) {
                throw componentError('manifest_invalid', platformKey + ' 的 sha256 必须是 64 位十六进制');
            }
        }
        const declaredSize = item.size;
        const hasSize = declaredSize !== undefined && declaredSize !== null;
        if (hasSize) {
            if (typeof declaredSize !== 'number' || !Number.isInteger(declaredSize) || declaredSize <= 0) {
                throw componentError('manifest_invalid', platformKey + ' 的 size 必须是正整数');
            }
            if (declaredSize > MAX_ARCHIVE_BYTES) {
                throw componentError('archive_too_large', platformKey + ' 的 size 超过上限');
            }
        }
        // 先做格式校验再比对，和 Python 保持同一错误口径。
        if (hasSha && sha256 !== pinned.sha256) {
            throw componentError('sha256_mismatch', platformKey
                + ' 的清单 sha256 与程序锁定值不一致（清单只给地址，哈希以代码为准，已拒绝安装）');
        }
        if (hasSize && declaredSize !== pinned.size) {
            throw componentError('size_mismatch', platformKey
                + ' 的清单 size 与程序锁定值不一致（清单 ' + declaredSize + ' 字节，锁定 '
                + pinned.size + ' 字节，已拒绝安装）');
        }
        table[platformKey] = {
            platform: platformKey, url: url, urls: urls,
            sha256: pinned.sha256, size: pinned.size,
        };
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
    const entry = Object.assign({}, files[key]);
    if (!Array.isArray(entry.urls) || !entry.urls.length) {
        entry.urls = entry.url ? [entry.url] : [];
    }
    return entry;
}

function entryUrls(entry) {
    if (entry && Array.isArray(entry.urls) && entry.urls.length) return entry.urls.slice();
    if (entry && entry.url) return [entry.url];
    return [];
}

// 按清单顺序试每个下载地址。attempt(url) 负责下载 + 解压到临时位置，返回 {sha256, size, ...}
// （二进制口径）；本函数只负责顺序、写死值校验和失败聚合（与 Python ensure_component 同口径）。
// 桌面壳目前不在 Electron 里下载（下载/安装都在 Python 侧），这个函数是给需要自行下载的
// 调用方用的同一套试错口径，测试用注入的 attempt 覆盖 404 / 哈希不符 / 全失败。
async function attemptUrls(entry, attempt, options) {
    const opts = options || {};
    const urls = entryUrls(entry);
    if (!urls.length) throw componentError('manifest_invalid', '清单里没有可用下载地址');
    if (typeof attempt !== 'function') throw componentError('install_failed', '缺少下载实现');
    const pinned = opts.pinned || artifactSpec(entry && entry.platform);
    const attempts = [];
    let lastError = null;
    for (let index = 0; index < urls.length; index += 1) {
        const url = urls[index];
        try {
            const got = await attempt(url);
            const sha = String((got && got.sha256) || '').trim().toLowerCase();
            const size = got && got.size;
            if (!SHA256_RE.test(sha) || !Number.isInteger(size) || size <= 0) {
                throw componentError('install_failed', '下载结果缺少 sha256/size：' + url);
            }
            if (size !== pinned.size) {
                throw componentError('size_mismatch',
                    '解压出的 novai-agent 大小不符：锁定 ' + pinned.size + ' 字节，实际 ' + size + ' 字节');
            }
            if (sha !== pinned.sha256) {
                throw componentError('sha256_mismatch',
                    '解压出的 novai-agent sha256 不符：锁定 ' + pinned.sha256 + '，实际 ' + sha);
            }
            return { ok: true, url: url, result: got, attempts: attempts };
        } catch (err) {
            const code = (err && err.code) || 'download_failed';
            const detail = (err && err.message) || String(err);
            attempts.push({ url: url, code: code, detail: detail });
            lastError = { code: code, detail: detail };
            if (typeof opts.log === 'function') {
                opts.log('第 ' + (index + 1) + ' 个下载地址失败：' + url + '（' + detail + '），'
                    + (index + 1 < urls.length ? '继续试下一个' : '没有更多地址'));
            }
        }
    }
    return {
        ok: false,
        code: lastError.code,
        detail: '所有下载地址都失败（' + attempts.length + ' 个）：'
            + attempts.map(function (row) {
                return row.url + ' → ' + row.detail;
            }).join('；'),
        attempts: attempts,
    };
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
    NOTICES_DIRNAME,
    LICENSE_FILE_NAME,
    NOTICE_FILE_NAME,
    SUPPORTED_PLATFORMS,
    COMPONENT_ARTIFACTS,
    LOCAL_HTTP_HOSTS,
    checkUrl,
    artifactSpec,
    componentPlatformKey,
    componentRoot,
    componentDir,
    codexBinaryName,
    activeStatePath,
    readActiveState,
    parseManifest,
    selectEntry,
    entryUrls,
    attemptUrls,
    resolveInstalledBin,
};
