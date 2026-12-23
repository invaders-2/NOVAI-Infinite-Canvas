#!/usr/bin/env node
'use strict';
/*
 * 断言「已打包目录里恰好带了本平台那一份引擎」：
 *   ① 只有一个 novai-agent / novai-agent.exe 可执行文件；
 *   ② 它的 sha256 与字节数等于 server/agent_engine/component.py 的锁定值；
 *   ③ 没有别的平台副本（别的资源目录里不许再出现同名的随包可执行文件）。
 *
 *   node scripts/verify-codex-bundle.js --platform darwin-arm64 --dir release/mac-arm64
 *   node scripts/verify-codex-bundle.js --platform win32-x64    --dir release/win-unpacked
 *
 * 同时作为 electron-builder 的 afterPack 断言（desktop/scripts/adhoc-sign.js 调用
 * assertPackedCodex）：缺件、串平台、哈希不符都会让构建直接失败。
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const artifacts = require('./codex-artifacts.js');

// 目录名 / 清单名 / 许可证名与 Electron 壳、launcher.py 共用一份规则，不在这里另写一套。
const bundleSpec = artifacts.readBundleSpec();

// 用 Developer ID 重签后字节会变；只有清单里记了 signed_sha256/signed_size 且签名本身有效时才认。
function hasValidCodeSignature(binary) {
    if (process.platform !== 'darwin') return false;
    try {
        execFileSync('codesign', ['--verify', '--strict', '--verbose=2', binary], {
            stdio: ['ignore', 'ignore', 'pipe'],
        });
        return true;
    } catch (_) {
        return false;
    }
}

const EXIT_FAIL = 1;
const EXIT_USAGE = 2;

class VerifyError extends Error {
    constructor(exitCode, message) {
        super(message);
        this.exitCode = exitCode;
    }
}

function walkFiles(dir, out) {
    let entries = [];
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
        return out;
    }
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkFiles(full, out);
        else if (entry.isFile()) out.push(full);
    }
    return out;
}

function archName(context) {
    const arch = context && context.arch;
    if (typeof arch === 'string') return arch;
    try {
        const { Arch } = require('builder-util');
        const name = Arch[arch];
        if (name) return name;
    } catch (_) {
        // 独立运行（不经过 electron-builder）时 builder-util 可能不可用，用固定枚举兜底
    }
    // electron-builder 的 Arch 枚举：0=ia32 1=x64 2=armv7l 3=arm64 4=universal
    return { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' }[arch] || '';
}

// electron-builder 的 electronPlatformName（darwin/win32/linux/mas）→ 组件平台名。
function platformKeyFor(electronPlatformName, arch) {
    const system = String(electronPlatformName || '').toLowerCase();
    const rawArch = String(arch || '').toLowerCase();
    let normalized = '';
    if (rawArch === 'arm64' || rawArch === 'aarch64') normalized = 'arm64';
    else if (rawArch === 'x64' || rawArch === 'x86_64' || rawArch === 'amd64') normalized = 'x64';
    if (system === 'darwin' || system === 'mas') return normalized ? 'darwin-' + normalized : '';
    if (system === 'win32' || system === 'win') return normalized === 'x64' ? 'win32-x64' : '';
    return '';
}

function resolveResourcesDir(options) {
    const explicit = String(options.resources || '').trim();
    if (explicit) {
        const dir = path.resolve(explicit);
        if (!fs.existsSync(dir)) throw new VerifyError(EXIT_USAGE, '资源目录不存在：' + dir);
        return dir;
    }
    const appDir = String(options.dir || '').trim();
    if (!appDir) throw new VerifyError(EXIT_USAGE, '需要 --dir <打包输出目录> 或 --resources <资源目录>');
    const base = path.resolve(appDir);
    if (!fs.existsSync(base)) throw new VerifyError(EXIT_USAGE, '打包输出目录不存在：' + base);
    // 传统安装包：Windows 是 $INSTDIR\novai-agent，所以 --dir 直接就是 dist-desktop 这类安装根目录
    if (fs.existsSync(path.join(base, bundleSpec.bundleDir))) return base;
    const direct = path.join(base, 'Contents', 'Resources');
    if (fs.existsSync(direct)) return direct;
    const apps = fs.readdirSync(base).filter((name) => /\.app$/.test(name));
    if (apps.length === 1) return path.join(base, apps[0], 'Contents', 'Resources');
    if (apps.length > 1) {
        throw new VerifyError(EXIT_USAGE, '目录里有多个 .app，请用 --resources 指定：' + apps.join('、'));
    }
    const winResources = path.join(base, 'resources');
    if (fs.existsSync(winResources)) return winResources;
    throw new VerifyError(EXIT_USAGE, '找不到资源目录（既没有 .app/Contents/Resources，也没有 resources/）：' + base);
}

function verifyPackedBundle(options) {
    const platform = String(options.platform || '').trim();
    if (!platform) throw new VerifyError(EXIT_USAGE, '必须给 --platform');
    const meta = options.meta || artifacts.readComponentMeta();
    const expected = (options.expected || meta.artifacts[platform]);
    if (!expected) {
        throw new VerifyError(EXIT_USAGE, '不支持的目标平台 ' + platform + '（只支持 '
            + artifacts.supportedPlatforms(meta).join('、') + '）');
    }
    const binName = artifacts.codexBinaryName(platform);
    const resourcesDir = path.resolve(options.resourcesDir);
    const bundleRoot = path.join(resourcesDir, bundleSpec.bundleDir);
    const errors = [];
    const checks = [];
    const add = (name, ok, detail) => {
        checks.push({ name: name, ok: !!ok, detail: String(detail || '') });
        if (!ok) errors.push(name + '：' + detail);
    };

    add('随包目录存在', fs.existsSync(bundleRoot), bundleRoot);
    let bundle = null;
    const bundleFile = path.join(bundleRoot, bundleSpec.manifest);
    try {
        bundle = JSON.parse(fs.readFileSync(bundleFile, 'utf8'));
    } catch (err) {
        bundle = null;
    }
    add('清单可读', !!bundle, bundleFile);
    if (bundle) {
        add('清单 version', String(bundle.version || '') === meta.version,
            '清单 ' + bundle.version + ' / 锁定 ' + meta.version);
        add('清单 platform', String(bundle.platform || '') === platform,
            '清单 ' + bundle.platform + ' / 期望 ' + platform);
        add('清单 bin', String(bundle.bin || '') === binName, '清单 ' + bundle.bin + ' / 期望 ' + binName);
        add('清单 sha256', String(bundle.sha256 || '').toLowerCase() === expected.sha256,
            '清单 ' + bundle.sha256 + ' / 锁定 ' + expected.sha256);
        add('清单 size', Number(bundle.size) === Number(expected.size),
            '清单 ' + bundle.size + ' / 锁定 ' + expected.size);
    }

    const bundledFiles = fs.existsSync(bundleRoot) ? walkFiles(bundleRoot, []) : [];
    const binaryNames = Object.keys(bundleSpec.binary).map((key) => bundleSpec.binary[key]);
    const bundledBins = bundledFiles.filter((file) => {
        return binaryNames.indexOf(path.basename(file)) >= 0;
    });
    add('随包引擎恰好一个', bundledBins.length === 1, '找到 ' + bundledBins.length + ' 个：'
        + (bundledBins.join('、') || '无'));
    if (bundledBins.length === 1) {
        const binary = bundledBins[0];
        add('文件名匹配平台', path.basename(binary) === binName,
            path.basename(binary) + ' / 期望 ' + binName);
        const actualSha = artifacts.sha256File(binary);
        const actualSize = artifacts.fileSize(binary);
        const upstreamOk = actualSha === expected.sha256 && actualSize === Number(expected.size);
        const recordedSha = bundle ? String(bundle.signed_sha256 || '').toLowerCase() : '';
        const recordedSize = bundle ? Number(bundle.signed_size) : 0;
        const resignedOk = !upstreamOk && /^[0-9a-f]{64}$/.test(recordedSha) && recordedSize > 0
            && actualSha === recordedSha && actualSize === recordedSize && hasValidCodeSignature(binary);
        add('sha256 与锁定值一致', upstreamOk || resignedOk, upstreamOk
            ? '上游原字节 ' + actualSha
            : (resignedOk
                ? 'Developer ID 重签后的字节（清单 signed_sha256=' + recordedSha + '，签名有效）'
                : '实际 ' + actualSha + ' / 期望 ' + expected.sha256));
        add('大小与锁定值一致', upstreamOk || resignedOk, upstreamOk
            ? '上游原字节 ' + actualSize
            : (resignedOk ? '重签后 ' + actualSize : '实际 ' + actualSize + ' / 期望 ' + expected.size));
        // 许可/清单按随包根目录 + spec 里的相对路径找（新版收进 THIRD_PARTY_NOTICES/），
        // 不再假设它们和二进制同目录。
        add('随包根目录有 ' + bundleSpec.license,
            fs.existsSync(path.join(bundleRoot, bundleSpec.license)),
            path.join(bundleRoot, bundleSpec.license));
        add('随包根目录有 ' + bundleSpec.notice,
            fs.existsSync(path.join(bundleRoot, bundleSpec.notice)),
            path.join(bundleRoot, bundleSpec.notice));
    }

    // ③ 别的平台副本：整个 Resources 里除随包目录之外不许有同名可执行文件，
    // 也不许出现别的平台的 bundle 清单（例如误把 darwin-x64 塞进 arm64 包）。
    const foreign = walkFiles(resourcesDir, []).filter((file) => {
        if (binaryNames.indexOf(path.basename(file)) < 0) return false;
        return file.indexOf(bundleRoot + path.sep) !== 0;
    });
    add('没有别的平台引擎副本', foreign.length === 0, foreign.length
        ? '多出来的：' + foreign.join('、') : '只找到本平台一份');
    const foreignManifests = walkFiles(resourcesDir, []).filter((file) => {
        if (path.basename(file) !== bundleSpec.manifest) return false;
        return file !== bundleFile;
    });
    add('没有别的平台清单', foreignManifests.length === 0, foreignManifests.length
        ? '多出来的：' + foreignManifests.join('、') : '只有一份');

    return {
        ok: errors.length === 0,
        errors: errors,
        checks: checks,
        resourcesDir: resourcesDir,
        platform: platform,
        version: meta.version,
        expected: expected,
        bundle: bundle,
    };
}

function printResult(result) {
    console.log('[verify-codex-bundle] 资源目录：' + result.resourcesDir);
    console.log('[verify-codex-bundle] 平台：' + result.platform + '，锁定版本：' + result.version);
    for (const check of result.checks) {
        console.log('  ' + (check.ok ? '✓' : '✗') + ' ' + check.name
            + (check.ok ? '' : ' → ' + check.detail));
    }
    if (result.ok) {
        console.log('[verify-codex-bundle] OK ' + result.platform + ' sha256='
            + result.expected.sha256 + ' size=' + result.expected.size);
    } else {
        console.error('[verify-codex-bundle] 失败 ' + result.platform + '：\n  ' + result.errors.join('\n  '));
    }
}

// afterPack 用：把 electron-builder 的 context 翻成资源目录 + 平台，缺件/串平台直接抛错让构建失败。
function assertPackedCodex(context) {
    const electronPlatformName = String(context.electronPlatformName || '');
    if (electronPlatformName === 'linux') {
        console.log('[verify-codex-bundle] linux 不随包分发 Codex（只支持 darwin-arm64 / darwin-x64 / win32-x64），跳过');
        return null;
    }
    const platform = platformKeyFor(electronPlatformName, archName(context));
    if (!platform) {
        throw new Error('[verify-codex-bundle] 无法识别打包平台：electronPlatformName='
            + electronPlatformName + ' arch=' + archName(context) + '（context.arch=' + context.arch + '）');
    }
    const productFilename = context.packager && context.packager.appInfo
        ? context.packager.appInfo.productFilename : 'Shotpad';
    const resourcesDir = electronPlatformName === 'darwin' || electronPlatformName === 'mas'
        ? path.join(context.appOutDir, productFilename + '.app', 'Contents', 'Resources')
        : path.join(context.appOutDir, 'resources');
    const result = verifyPackedBundle({ platform: platform, resourcesDir: resourcesDir });
    printResult(result);
    if (!result.ok) {
        throw new Error('[verify-codex-bundle] 打包产物缺少/带错 Codex（platform=' + platform + '）：'
            + result.errors.join('；'));
    }
    return result;
}

function hostPlatform() {
    return require('../codex-component.js').componentPlatformKey();
}

function parseArgs(argv) {
    const opts = { platform: String(process.env.NOVAI_CODEX_TARGET || '').trim(), dir: '', resources: '' };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '-h' || arg === '--help') {
            opts.help = true;
        } else if (arg === '--platform' || arg === '--dir' || arg === '--resources') {
            const value = argv[i + 1];
            if (!value || value.indexOf('--') === 0) throw new VerifyError(EXIT_USAGE, arg + ' 需要跟一个值');
            i += 1;
            if (arg === '--platform') opts.platform = String(value).trim();
            else if (arg === '--dir') opts.dir = value;
            else opts.resources = value;
        } else {
            throw new VerifyError(EXIT_USAGE, '不认识的参数：' + arg);
        }
    }
    return opts;
}

function main(argv) {
    const opts = parseArgs(argv);
    if (opts.help) {
        console.log('用法：node scripts/verify-codex-bundle.js --platform <darwin-arm64|darwin-x64|win32-x64>'
            + ' --dir release/mac-arm64（或 --resources <资源目录>）'
            + '\n      传统安装包传安装目录：--dir dist-desktop（Windows）/ --dir dist-desktop（含 Shotpad.app 的 mac）');
        return 0;
    }
    // 省略平台时按本机判定（与 prepare-codex 同一映射）：CI 上构建出的就是本机平台那一份。
    if (!opts.platform) opts.platform = hostPlatform();
    if (!opts.platform) throw new VerifyError(EXIT_USAGE, '必须给 --platform（或 NOVAI_CODEX_TARGET）');
    const resourcesDir = resolveResourcesDir(opts);
    const result = verifyPackedBundle({ platform: opts.platform, resourcesDir: resourcesDir });
    printResult(result);
    return result.ok ? 0 : EXIT_FAIL;
}

module.exports = {
    verifyPackedBundle,
    resolveResourcesDir,
    hostPlatform,
    platformKeyFor,
    archName,
    assertPackedCodex,
    parseArgs,
    main,
    VerifyError,
    EXIT_FAIL,
    EXIT_USAGE,
};

if (require.main === module) {
    try {
        process.exitCode = main(process.argv.slice(2));
    } catch (err) {
        console.error('[verify-codex-bundle] 失败：' + ((err && err.message) || err));
        process.exitCode = err && err.exitCode ? err.exitCode : EXIT_FAIL;
    }
}
