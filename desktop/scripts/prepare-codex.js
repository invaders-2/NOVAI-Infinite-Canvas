#!/usr/bin/env node
'use strict';
/*
 * 构建前把 OpenAI Codex CLI 落到 desktop/vendor/novai-agent/<platform>/，随安装包只带本平台那一份。
 *
 *   node scripts/prepare-codex.js --platform darwin-arm64   （或 NOVAI_CODEX_TARGET=darwin-arm64）
 *
 * 流程：npm view 摸出真实平台包名 → npm pack → 解出 vendor/<triple>/bin/codex(.exe)
 *       → 与 server/agent_engine/component.py 的 COMPONENT_ARTIFACTS 比 sha256 + size
 *       → 缓存进 desktop/.cache/novai-agent/<platform>/<version>/（命中也要重新算 sha256）
 *       → 写到 desktop/vendor/novai-agent/<platform>/（二进制 + 清单 + THIRD_PARTY_NOTICES/ 下的许可）
 *
 * 校验不通过一律非 0 退出（构建必须失败）：期望值与实际值都会打印。
 * 缓存与 vendor 都在 .gitignore 里，二进制绝不进 git。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const artifacts = require('./codex-artifacts.js');

const DESKTOP = artifacts.DESKTOP;
const REPO = artifacts.REPO;
const DEFAULT_CACHE = path.join(DESKTOP, '.cache', 'novai-agent');
const DEFAULT_OUT = path.join(DESKTOP, 'vendor', 'novai-agent');
const LICENSE_SRC = path.join(REPO, 'server', 'agent_engine', 'components', 'LICENSE');
const NOTICE_SRC = path.join(REPO, 'server', 'agent_engine', 'components', 'NOTICE');
const NPM_PACKAGE = '@openai/codex';
// 目录名 / 清单名 / 许可证名都来自共享规则（server/agent_engine/codex-bundle-spec.json）
const bundleSpec = artifacts.readBundleSpec();

const EXIT_USAGE = 2;
const EXIT_UNSUPPORTED = 3;
const EXIT_FETCH = 4;
const EXIT_MISMATCH = 5;

class PrepareError extends Error {
    constructor(exitCode, message) {
        super(message);
        this.exitCode = exitCode;
    }
}

function log(message) {
    console.log('[prepare-codex] ' + message);
}

function warn(message) {
    console.warn('[prepare-codex] 警告：' + message);
}

function usageText() {
    let platforms = '<darwin-arm64|darwin-x64|win32-x64>';
    try {
        platforms = artifacts.supportedPlatforms(artifacts.readComponentMeta()).join('|');
    } catch (_) {
        // 没 Python 时仍给出用法提示（真正执行 prepare 时会报错退出）
    }
    return [
        '用法：node scripts/prepare-codex.js --platform <' + platforms + '>',
        '      平台也可用环境变量 NOVAI_CODEX_TARGET 指定；省略时取本机平台。',
        '可选：--cache <dir>（默认 desktop/.cache/novai-agent）、--out <dir>（默认 desktop/vendor/novai-agent）、',
        '      --stage <dir>（按安装布局复制到 <dir>/novai-agent/：build-all.py 传 dist-desktop，',
        '                    build-mac.py 传 Shotpad.app/Contents/Resources）、',
        '      --offline（只准用缓存，缺件直接失败，测试用）。',
    ].join('\n');
}

function parseArgs(argv) {
    const opts = {
        platform: String(process.env.NOVAI_CODEX_TARGET || '').trim(),
        cache: DEFAULT_CACHE,
        out: DEFAULT_OUT,
        stage: '',
        offline: false,
        help: false,
    };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--help' || arg === '-h') {
            opts.help = true;
        } else if (arg === '--offline') {
            opts.offline = true;
        } else if (arg === '--platform' || arg === '--cache' || arg === '--out' || arg === '--stage') {
            const value = argv[i + 1];
            if (!value || value.indexOf('--') === 0) {
                throw new PrepareError(EXIT_USAGE, arg + ' 需要跟一个值');
            }
            i += 1;
            if (arg === '--platform') opts.platform = String(value).trim();
            else if (arg === '--cache') opts.cache = path.resolve(value);
            else if (arg === '--stage') opts.stage = path.resolve(value);
            else opts.out = path.resolve(value);
        } else {
            throw new PrepareError(EXIT_USAGE, '不认识的参数：' + arg + '\n' + usageText());
        }
    }
    return opts;
}

function currentPlatform() {
    return require('../codex-component.js').componentPlatformKey();
}

function resolveTargetPlatform(meta, requested) {
    const key = String(requested || currentPlatform() || '').trim();
    const supported = artifacts.supportedPlatforms(meta);
    if (!key) {
        throw new PrepareError(EXIT_UNSUPPORTED, '当前系统不在 Codex 支持范围（只支持 '
            + supported.join('、') + '），请用 --platform 指定');
    }
    if (supported.indexOf(key) < 0) {
        throw new PrepareError(EXIT_UNSUPPORTED, '不支持的目标平台 ' + key + '（只支持 '
            + supported.join('、') + '）');
    }
    return key;
}

// 组件版本（meta.version）与上游 npm 版本分开：0.139.1 只改落盘名，二进制仍是上游 0.139.0 那份。
// 上游版本只写进共享规则，绝不拿组件版本去 npm 查（上游没有那个版本，会 E404）。
function upstreamVersion() {
    const version = String(bundleSpec.upstreamVersion || '').trim();
    if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
        throw new PrepareError(EXIT_USAGE, '随包规则缺少合法的 upstreamVersion（上游 npm 版本不能猜）：'
            + (version || '空'));
    }
    return version;
}

function sourceLabel(platform, npmVersion) {
    // npm 的平台包真实名字是 @openai/codex@<上游版本>-<platform>（以 @openai/codex-<platform> 别名暴露）
    return 'npm:' + NPM_PACKAGE + '@' + npmVersion + '-' + platform;
}

// npm 平台包里是上游的 codex / codex.exe，改名成随包的 novai-agent 发生在 writeBundleFiles。
// 解包找文件必须用上游名，缓存与安装布局用 spec 的名字，两者不能混用。
function upstreamBinaryName(platform) {
    return String(platform).indexOf('win32') === 0 ? 'codex.exe' : 'codex';
}

function bundleLocationLabel(platform) {
    return String(platform).indexOf('win32') === 0
        ? 'resources/novai-agent/（Windows：<安装目录>/resources/novai-agent/）'
        : 'Shotpad.app/Contents/Resources/novai-agent/（macOS）';
}

// spec 里的 license / notice 是相对随包目录的路径（新版收进 THIRD_PARTY_NOTICES/），
// 落盘前先建父目录；清理旧文件时按第一层名字保留整个子目录。
function bundleRelativePath(baseDir, relative) {
    return path.join.apply(path, [baseDir].concat(String(relative).split('/')));
}

function bundleTopLevelName(relative) {
    return String(relative).split('/')[0];
}

function noticeAppendix(meta) {
    const platform = meta.platform;
    const lines = [
        '',
        '-------------------------------------------------------------------------------',
        '随包分发信息（由 desktop/scripts/prepare-codex.js 自动生成）',
        '版本：' + meta.version,
        '平台：' + platform,
        '来源包：' + meta.source,
        'sha256：' + meta.sha256,
        '大小：' + meta.size + ' 字节',
        '随包路径：' + bundleLocationLabel(platform) + artifacts.codexBinaryName(platform),
        '随包目录内的许可与清单：' + bundleSpec.license + '（Apache-2.0 全文）、'
            + bundleSpec.notice + '（本文件）、' + bundleSpec.manifest + '（清单）',
        '',
    ];
    return lines.join('\n');
}

function writeBundleFiles(options) {
    const platform = options.platform;
    const binName = artifacts.codexBinaryName(platform);
    const outDir = options.outDir;
    const sha256 = String(options.sha256).toLowerCase();
    const size = Number(options.size);
    if (!/^[0-9a-f]{64}$/.test(sha256) || !Number.isInteger(size) || size <= 0) {
        throw new PrepareError(EXIT_MISMATCH, '写清单时 sha256/size 不合法：' + sha256 + ' / ' + size);
    }
    fs.mkdirSync(outDir, { recursive: true });

    const targetBin = path.join(outDir, binName);
    fs.copyFileSync(options.binaryPath, targetBin);
    fs.chmodSync(targetBin, 0o755);
    // 同一个目录里不允许再躺另一个平台的文件名（novai-agent 与 novai-agent.exe 二选一）
    const staleName = artifacts.codexBinaryName(platform === 'win32-x64' ? 'darwin-arm64' : 'win32-x64');
    const stale = path.join(outDir, staleName);
    if (fs.existsSync(stale)) fs.rmSync(stale, { force: true });

    const meta = {
        version: String(options.version),
        platform: platform,
        bin: binName,
        sha256: sha256,
        size: size,
        source: String(options.source),
    };
    const licenseFile = bundleRelativePath(outDir, bundleSpec.license);
    const noticeFile = bundleRelativePath(outDir, bundleSpec.notice);
    for (const file of [licenseFile, noticeFile]) fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(options.licenseSrc || LICENSE_SRC, licenseFile);
    const notice = fs.readFileSync(options.noticeSrc || NOTICE_SRC, 'utf8')
        .replace(/\s+$/, '\n');
    fs.writeFileSync(noticeFile, notice + noticeAppendix(meta));
    fs.writeFileSync(path.join(outDir, bundleSpec.manifest), JSON.stringify(meta, null, 2) + '\n');

    const staged = path.join(outDir, binName);
    const actualSha = artifacts.sha256File(staged);
    const actualSize = artifacts.fileSize(staged);
    if (actualSha !== sha256 || actualSize !== size) {
        throw new PrepareError(EXIT_MISMATCH, '写到 vendor 后校验失败：' + staged
            + '\n  期望 sha256=' + sha256 + ' size=' + size
            + '\n  实际 sha256=' + actualSha + ' size=' + actualSize);
    }
    return meta;
}

// 按「装进安装目录后的布局」复制：<stage>/<bundleDir>/。
// Windows 传统安装包装到 $INSTDIR\novai-agent，mac 放 Shotpad.app/Contents/Resources/novai-agent，
// 与 Electron 的 Resources/novai-agent 同名同内容——launcher.py 只认这一处规则。
function stageBundle(sourceDir, stageRoot) {
    const target = path.join(path.resolve(stageRoot), bundleSpec.bundleDir);
    const manifestFile = path.join(sourceDir, bundleSpec.manifest);
    let manifest = null;
    try {
        manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    } catch (err) {
        throw new PrepareError(EXIT_MISMATCH, 'vendor 里没有可读的 ' + bundleSpec.manifest + '：' + sourceDir);
    }
    const binName = String((manifest && manifest.bin) || '').trim() || artifacts.codexBinaryName(manifest.platform);
    const binPath = path.join(sourceDir, binName);
    if (!fs.existsSync(binPath)) {
        throw new PrepareError(EXIT_MISMATCH, 'vendor 里没有二进制 ' + binPath + '，拒绝装进安装包');
    }
    fs.mkdirSync(target, { recursive: true });
    // 换平台 / 换版本重新打包时，目标目录里上一次留下的文件（差异平台的二进制等）必须清掉；
    // 新布局的许可在 THIRD_PARTY_NOTICES/ 子目录里，按第一层名字整体保留。
    const keep = [bundleSpec.manifest, bundleTopLevelName(bundleSpec.license),
        bundleTopLevelName(bundleSpec.notice), binName];
    for (const name of fs.readdirSync(target)) {
        if (keep.indexOf(name) >= 0) continue;
        fs.rmSync(path.join(target, name), { recursive: true, force: true });
    }
    const staged = path.join(target, binName);
    fs.copyFileSync(binPath, staged);
    fs.chmodSync(staged, 0o755);
    for (const rel of [bundleSpec.license, bundleSpec.notice, bundleSpec.manifest]) {
        const dest = bundleRelativePath(target, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(bundleRelativePath(sourceDir, rel), dest);
    }

    // 复制后复算一次：安装包里的那份必须还是清单里的字节（也是 launcher 侧认的版本号来源）
    const actualSha = artifacts.sha256File(staged);
    const actualSize = artifacts.fileSize(staged);
    if (actualSha !== String(manifest.sha256 || '').toLowerCase()
        || actualSize !== Number(manifest.size)) {
        throw new PrepareError(EXIT_MISMATCH, '复制进安装包后校验失败：' + staged
            + '\n  期望 sha256=' + manifest.sha256 + ' size=' + manifest.size
            + '\n  实际 sha256=' + actualSha + ' size=' + actualSize);
    }
    log('安装布局：' + staged + '（' + manifest.version + ' / ' + manifest.platform + '）');
    return { dir: target, bin: staged, manifest: manifest };
}

/** cmd.exe 里带空格 / 特殊字符的参数要加引号（CI 路径可能有空格） */
function quoteCmdArg(value) {
    const text = String(value);
    return /[\s"&|<>^()]/.test(text) ? '"' + text.replace(/"/g, '\\"') + '"' : text;
}

function runNpm(args, options) {
    // Windows 上直接 spawn npm.cmd 会被 Node 判 EINVAL（新版 Node 不再隐式走 shell），统一走 cmd /c
    const windows = process.platform === 'win32';
    const file = windows ? (process.env.ComSpec || 'cmd.exe') : 'npm';
    const argv = windows ? ['/d', '/s', '/c', 'npm ' + args.map(quoteCmdArg).join(' ')] : args;
    try {
        return execFileSync(file, argv, Object.assign({
            cwd: REPO,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            env: process.env,
            maxBuffer: 64 * 1024 * 1024,
        }, options || {}));
    } catch (err) {
        const detail = String((err && err.stderr) || (err && err.message) || err).trim();
        throw new PrepareError(EXIT_FETCH, 'npm ' + args.join(' ') + ' 失败：\n' + detail);
    }
}

// 先问 npm 真实平台包名（任务要求），再拿它去 pack。
function resolvePlatformPackage(version, platform) {
    const out = runNpm(['view', NPM_PACKAGE + '@' + version, 'optionalDependencies', '--json']);
    let deps = null;
    try {
        deps = JSON.parse(String(out).trim());
    } catch (_) {
        throw new PrepareError(EXIT_FETCH, 'npm view 输出的 optionalDependencies 不是合法 JSON');
    }
    const aliasKey = NPM_PACKAGE + '-' + platform;
    const alias = deps && typeof deps === 'object' ? deps[aliasKey] : '';
    if (!alias) {
        throw new PrepareError(EXIT_FETCH, NPM_PACKAGE + '@' + version + ' 的 optionalDependencies 里没有 '
            + aliasKey + '（实际有：' + Object.keys(deps || {}).join('、') + '）');
    }
    const spec = String(alias).replace(/^npm:/, '').trim();
    if (spec.indexOf(NPM_PACKAGE + '@') !== 0) {
        throw new PrepareError(EXIT_FETCH, aliasKey + ' 的 npm 别名不是 ' + NPM_PACKAGE + '@...：' + alias);
    }
    return { spec: spec, alias: String(alias) };
}

function walkFiles(dir, out) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkFiles(full, out);
        else if (entry.isFile()) out.push(full);
    }
    return out;
}

function findVendorBinary(extractDir, binName) {
    const hits = walkFiles(extractDir, []).filter((file) => {
        const parts = file.split(path.sep);
        return parts[parts.length - 1] === binName
            && parts.indexOf('vendor') >= 0
            && parts[parts.length - 2] === 'bin';
    });
    if (hits.length !== 1) {
        throw new PrepareError(EXIT_FETCH, '平台包里应该恰好有一个 vendor/*/bin/' + binName
            + '，实际找到 ' + hits.length + ' 个：' + hits.join(', '));
    }
    return hits[0];
}

function readCacheSource(entryDir) {
    try {
        const doc = JSON.parse(fs.readFileSync(path.join(entryDir, 'source.json'), 'utf8'));
        return doc && typeof doc === 'object' ? doc : {};
    } catch (_) {
        return {};
    }
}

function obtainFromCache(entryDir, binName, expected) {
    const binPath = path.join(entryDir, binName);
    if (!fs.existsSync(binPath)) return null;
    log('缓存命中：' + binPath + '，重新计算 sha256 校验…');
    const actualSha = artifacts.sha256File(binPath);
    const actualSize = artifacts.fileSize(binPath);
    if (actualSha === expected.sha256 && actualSize === expected.size) {
        return { binaryPath: binPath, cached: true, source: readCacheSource(entryDir) };
    }
    warn('缓存文件与锁定值不一致，删除后重新获取\n  期望 sha256=' + expected.sha256 + ' size=' + expected.size
        + '\n  实际 sha256=' + actualSha + ' size=' + actualSize);
    fs.rmSync(entryDir, { recursive: true, force: true });
    return null;
}

/* tar 的调用形态（Windows 上的坑）：build-electron 的步骤跑在 bash 里，PATH 里是 Git for Windows
 * 的 GNU tar，它会把「C:」当成远程主机，所以 -xzf / -C 一律只给 packDir 内的相对名，cwd 设为 packDir。
 * 任何平台都不向 tar 传带盘符的绝对路径。 */
function tarExtractCommand(packDir, extractDir, tarballName) {
    const name = String(tarballName || '').trim();
    if (!name || path.isAbsolute(name) || /[\\/]/.test(name)) {
        throw new PrepareError(EXIT_FETCH, 'tar 只接受 packDir 里的文件名，收到：' + name);
    }
    const target = path.relative(packDir, extractDir).split(path.sep).join('/');
    if (!target || path.isAbsolute(target) || /^[A-Za-z]:/.test(target) || target.split('/').indexOf('..') >= 0) {
        throw new PrepareError(EXIT_FETCH, 'tar 的解压目录必须是 packDir 内的相对路径，收到：' + target);
    }
    return {
        file: 'tar',
        args: ['-xzf', name, '-C', target],
        options: { cwd: packDir, stdio: ['ignore', 'pipe', 'pipe'] },
    };
}

function downloadToCache(options) {
    const { version, platform, cacheDir } = options;
    const npmVersion = String(options.upstreamVersion || '').trim();
    if (!npmVersion) {
        throw new PrepareError(EXIT_FETCH, '下载时缺少 upstreamVersion，拒绝拿组件版本去 npm 猜');
    }
    const binName = artifacts.codexBinaryName(platform);
    const sourceBinName = upstreamBinaryName(platform);
    const entryDir = path.join(cacheDir, platform, version);
    const resolved = resolvePlatformPackage(npmVersion, platform);
    log('下载 ' + resolved.spec + '（npm pack）…');

    const packDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novai-codex-pack-'));
    // 解压目录放在 packDir 里面：tar 的 -C 才能是纯相对名（见 tarExtractCommand）。
    const extractDir = fs.mkdtempSync(path.join(packDir, 'extract-'));
    try {
        runNpm(['pack', resolved.spec, '--pack-destination', packDir]);
        const tarballs = fs.readdirSync(packDir).filter((name) => /\.tgz$/.test(name));
        if (tarballs.length !== 1) {
            throw new PrepareError(EXIT_FETCH, 'npm pack 应该产出一个 .tgz，实际：'
                + (tarballs.join('、') || '无'));
        }
        const tgz = path.join(packDir, tarballs[0]);
        log('解压 ' + tarballs[0] + '（' + fs.statSync(tgz).size + ' 字节）…');
        const tarCommand = tarExtractCommand(packDir, extractDir, tarballs[0]);
        execFileSync(tarCommand.file, tarCommand.args, tarCommand.options);
        const vendorBin = findVendorBinary(extractDir, sourceBinName);
        log('平台包内二进制：' + path.relative(extractDir, vendorBin));

        fs.mkdirSync(entryDir, { recursive: true });
        const cacheBin = path.join(entryDir, binName);
        const tempBin = cacheBin + '.tmp-' + process.pid;
        fs.copyFileSync(vendorBin, tempBin);
        fs.chmodSync(tempBin, 0o755);
        fs.renameSync(tempBin, cacheBin);
        fs.writeFileSync(path.join(entryDir, 'source.json'), JSON.stringify({
            version: version,
            upstreamVersion: npmVersion,
            platform: platform,
            package: resolved.spec,
            npmAlias: resolved.alias,
            tarball: tarballs[0],
            tarballSize: fs.statSync(tgz).size,
            fetchedAt: new Date().toISOString(),
        }, null, 2) + '\n');
        return { binaryPath: cacheBin, cached: false, source: { package: resolved.spec } };
    } finally {
        fs.rmSync(packDir, { recursive: true, force: true });
        fs.rmSync(extractDir, { recursive: true, force: true });
    }
}

function prepare(options, meta) {
    const platform = options.platform;
    const version = meta.version;
    const npmVersion = upstreamVersion();
    const expected = meta.artifacts[platform];
    const binName = artifacts.codexBinaryName(platform);
    const cacheDir = options.cache;
    const entryDir = path.join(cacheDir, platform, version);

    log('目标 ' + platform + '，组件版本 ' + version + '，上游 npm ' + npmVersion
        + '（sha256 ' + expected.sha256 + '，' + expected.size + ' 字节）');

    let got = obtainFromCache(entryDir, binName, expected);
    if (!got) {
        if (options.offline) {
            throw new PrepareError(EXIT_FETCH, '缓存不可用且指定了 --offline，拒绝联网：' + entryDir);
        }
        got = downloadToCache({ version: version, upstreamVersion: npmVersion,
            platform: platform, cacheDir: cacheDir });
    }

    const actualSha = artifacts.sha256File(got.binaryPath);
    const actualSize = artifacts.fileSize(got.binaryPath);
    if (actualSha !== expected.sha256 || actualSize !== expected.size) {
        throw new PrepareError(EXIT_MISMATCH, '二进制与 COMPONENT_ARTIFACTS 不一致，构建失败：\n  ' + got.binaryPath
            + '\n  期望 sha256=' + expected.sha256 + ' size=' + expected.size
            + '\n  实际 sha256=' + actualSha + ' size=' + actualSize);
    }

    const source = sourceLabel(platform, npmVersion);
    const outDir = path.join(options.out, platform);
    const bundle = writeBundleFiles({
        platform: platform,
        version: version,
        binaryPath: got.binaryPath,
        sha256: expected.sha256,
        size: expected.size,
        source: source,
        outDir: outDir,
    });
    log((got.cached ? '缓存复用' : '已下载') + '，落盘：' + path.join(outDir, binName));
    log('随包清单：' + path.join(outDir, bundleSpec.manifest) + ' = ' + JSON.stringify(bundle));
    if (options.stage) {
        stageBundle(outDir, options.stage);
    }
    log('OK ' + platform + ' 组件 ' + version + ' / 上游 ' + npmVersion + ' ' + expected.sha256);
    return bundle;
}

function main(argv) {
    const opts = parseArgs(argv);
    if (opts.help) {
        console.log(usageText());
        return 0;
    }
    const meta = artifacts.readComponentMeta();
    opts.platform = resolveTargetPlatform(meta, opts.platform);
    prepare(opts, meta);
    return 0;
}

module.exports = {
    parseArgs,
    resolveTargetPlatform,
    stageBundle,
    resolvePlatformPackage,
    writeBundleFiles,
    sourceLabel,
    upstreamVersion,
    upstreamBinaryName,
    obtainFromCache,
    tarExtractCommand,
    noticeAppendix,
    prepare,
    main,
    EXIT_USAGE,
    EXIT_UNSUPPORTED,
    EXIT_FETCH,
    EXIT_MISMATCH,
};

if (require.main === module) {
    try {
        process.exitCode = main(process.argv.slice(2));
    } catch (err) {
        console.error('[prepare-codex] 失败：' + ((err && err.message) || err));
        process.exitCode = err && err.exitCode ? err.exitCode : 1;
    }
}
