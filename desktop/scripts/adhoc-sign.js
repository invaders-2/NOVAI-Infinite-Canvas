/* afterPack 钩子（mac/win/linux 都会跑）：
   1) 断言打包产物里恰好带本平台那一份 Codex —— 缺件 / 串平台 / 哈希不符直接抛错，让构建失败。
   2) macOS 由内到外签名：Resources/<bundleDir>/<binary>（随包引擎）→ 各嵌套 framework / helper → app 主二进制 → .app。
      不再对整个 .app 用 codesign --deep --sign -：那样会覆盖嵌套引擎的签名，公证也不可能。
      有 CSC_NAME（或 CSC_LINK 且 keychain 里能识别出身份）时用 Developer ID 签，带
      --options runtime --timestamp；没有身份时退回 ad-hoc（保持「下载后不报已损坏」的效果）。
   3) 没有身份时签名失败只告警不阻断（与 build-mac.py 的策略一致）；有身份时签名/校验失败
      抛错，避免发出一个签坏的安装包。 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const verify = require('./verify-codex-bundle.js');
const artifacts = require('./codex-artifacts.js');

// 随包目录 / 清单 / 二进制名都来自 server/agent_engine/codex-bundle-spec.json，不在这里写死。
const bundleSpec = artifacts.readBundleSpec();

const MACHO_MAGIC = ['cffaedfe', 'cefaedfe', 'cafebabe', 'cafebabf', 'bebafeca', 'bfbafeca'];

function isMachO(file) {
    try {
        const st = fs.lstatSync(file);
        if (!st.isFile()) return false;
        const fd = fs.openSync(file, 'r');
        try {
            const buffer = Buffer.alloc(4);
            const read = fs.readSync(fd, buffer, 0, 4, 0);
            if (read < 4) return false;
            return MACHO_MAGIC.indexOf(buffer.toString('hex')) >= 0;
        } finally {
            fs.closeSync(fd);
        }
    } catch (_) {
        return false;
    }
}

// 只收普通文件（不跟符号链接，框架里的 Versions/Current 是链接）
function collectMachOFiles(dir, out) {
    let entries = [];
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
        return out;
    }
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) collectMachOFiles(full, out);
        else if (entry.isFile() && isMachO(full)) out.push(full);
    }
    return out;
}

function depthOf(file) {
    return file.split(path.sep).length;
}

function resolveSigningIdentity(env) {
    const vars = env || process.env;
    const name = String(vars.CSC_NAME || '').trim();
    if (name) return { identity: name, source: 'CSC_NAME' };
    const link = String(vars.CSC_LINK || '').trim();
    if (link) {
        const detected = detectDeveloperIdentity();
        if (detected) return { identity: detected, source: 'CSC_LINK（keychain 识别：' + detected + '）' };
        return { identity: '', source: 'CSC_LINK（但 keychain 里没有可用签名身份）' };
    }
    return { identity: '', source: '没有 CSC_NAME / CSC_LINK' };
}

// CSC_LINK 只给了 .p12 路径/内容，身份名仍要从 keychain 里认；优先 Developer ID Application。
function detectDeveloperIdentity() {
    try {
        const out = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        const developer = out.match(/"(Developer ID Application: [^"]+)"/);
        if (developer) return developer[1];
        const any = out.match(/"([^"]+)"/);
        return any ? any[1] : '';
    } catch (_) {
        return '';
    }
}

function codesignArgs(identity, target, options) {
    const opts = options || {};
    const args = ['--force', '--sign', identity || '-'];
    if (identity) {
        args.push('--options', 'runtime', '--timestamp');
    }
    if (opts.entitlements) {
        args.push('--entitlements', opts.entitlements, '--generate-entitlement-der');
    }
    args.push(target);
    return args;
}

function signTarget(identity, target, options) {
    execFileSync('codesign', codesignArgs(identity, target, options), { stdio: ['ignore', 'inherit', 'inherit'] });
}

// 用 Developer ID 重签随包引擎后字节会变，把真实哈希写进随包清单，verify-codex-bundle 才能
// 区分「上游原字节」与「本团队重签后的字节」（CI 无证书时走的是前者）。
function recordSignedEngine(resources, engineBin) {
    const metaFile = path.join(resources, bundleSpec.bundleDir, bundleSpec.manifest);
    try {
        const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
        meta.signed_sha256 = artifacts.sha256File(engineBin);
        meta.signed_size = artifacts.fileSize(engineBin);
        meta.signed_at = new Date().toISOString();
        fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2) + '\n');
    } catch (err) {
        console.warn('[adhoc-sign] 记录随包引擎重签哈希失败（不影响签名）：'
            + ((err && err.message) || err));
    }
}

// PyInstaller 后端（Resources/backend）：二进制 + 一堆 .dylib/.so 默认都没有签名。
// 由内到外逐个签；主二进制带上 entitlements（disable-library-validation）——按需下载到
// <数据目录>/pydeps 的 onnxruntime/cv2 .so 不是安装包签过的，没有这条会被 hardened runtime 拒载。
// 收集 Mach-O 文件，但跳过 .framework 目录（它的内部由 codesign 按 bundle 一次签）。
function collectMachOFilesOutsideFrameworks(dir, out) {
    let entries = [];
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
        return out;
    }
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
            if (/\.framework$/.test(entry.name)) continue;
            collectMachOFilesOutsideFrameworks(full, out);
        } else if (entry.isFile() && isMachO(full)) {
            out.push(full);
        }
    }
    return out;
}

function collectFrameworks(dir, out) {
    let entries = [];
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
        return out;
    }
    for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        const full = path.join(dir, entry.name);
        if (/\.framework$/.test(entry.name)) {
            out.push(full);
            continue;
        }
        collectFrameworks(full, out);
    }
    return out;
}

// PyInstaller 后端（Resources/backend）：二进制 + 一堆 .dylib/.so 默认都没有签名。
// 由内到外逐个签；主二进制带上 entitlements（disable-library-validation）——按需下载到
// <数据目录>/pydeps 的 onnxruntime/cv2 .so 不是安装包签过的，没有这条会被 hardened runtime 拒载。
function signBackendTree(resources, identity, entitlements, signed) {
    const backend = path.join(resources, 'backend');
    if (!fs.existsSync(backend)) return;
    const binaryName = 'Shotpad';
    const mainBinary = path.join(backend, binaryName);
    const files = collectMachOFilesOutsideFrameworks(backend, []).sort((a, b) => depthOf(b) - depthOf(a));
    for (const file of files) {
        const options = (file === mainBinary && entitlements) ? { entitlements: entitlements } : {};
        signTarget(identity, file, options);
        signed.push(file);
    }
    // Python.framework 是标准 bundle（根上的 Python / Resources 是相对软链接）：整包签一次，
    // codesign --deep 校验才认；逐个签里面的文件会报 bundle format is ambiguous。
    const bundles = collectFrameworks(backend, []).sort((a, b) => depthOf(b) - depthOf(a));
    bundles.forEach((bundle) => {
        signTarget(identity, bundle, {});
        signed.push(bundle);
    });
}

function signMacAppInsideOut(appPath, identity, options) {
    const opts = options || {};
    const contents = path.join(appPath, 'Contents');
    const resources = path.join(contents, 'Resources');
    const frameworks = path.join(contents, 'Frameworks');
    const signed = [];

    // ① 随包引擎最先签：后面签 .app 时它的哈希才会被正确封进资源清单。
    //    没有开发者身份时不重签：ad-hoc 重签会改写 Mach-O 签名段（实测 sha256/size 随之变化），
    //    既破坏上游的 Developer ID 签名，也让「随包二进制 sha256 必须等于 COMPONENT_ARTIFACTS」
    //    这条打包断言失效。原签名本身有效（Developer ID + runtime + timestamp），留着即可。
    const engineBin = path.join(resources, bundleSpec.bundleDir, bundleSpec.binary.default);
    if (fs.existsSync(engineBin)) {
        if (identity) {
            signTarget(identity, engineBin, {});
            signed.push(engineBin);
            recordSignedEngine(resources, engineBin);
        } else {
            console.log('[adhoc-sign] 没有开发者身份，保留随包引擎的上游 Developer ID 签名，不重签：'
                + engineBin);
        }
    }

    // ①-2 PyInstaller 后端：Resources/backend 下的二进制与 .so/.dylib 全部由内到外先签。
    //     顺序要在签 .app 之前，否则资源封条里是未签名的嵌套代码，--deep 校验不过。
    signBackendTree(resources, identity, opts.entitlements, signed);

    // ② 嵌套代码：helper .app 的内部可执行文件 → helper.app；framework 内部 Mach-O → framework。
    let entries = [];
    try {
        entries = fs.readdirSync(frameworks);
    } catch (_) {
        entries = [];
    }
    for (const name of entries) {
        const full = path.join(frameworks, name);
        if (/\.app$/.test(name)) {
            const inner = collectMachOFiles(path.join(full, 'Contents', 'MacOS'), []);
            inner.sort((a, b) => depthOf(b) - depthOf(a)).forEach((file) => {
                signTarget(identity, file, {});
                signed.push(file);
            });
            signTarget(identity, full, {});
            signed.push(full);
        } else if (/\.(framework|dylib)$/.test(name)) {
            const inner = collectMachOFiles(full, []);
            inner.sort((a, b) => depthOf(b) - depthOf(a)).forEach((file) => {
                signTarget(identity, file, {});
                signed.push(file);
            });
            signTarget(identity, full, {});
            signed.push(full);
        }
    }

    // ③ app 主二进制，最后 ④ 整个 .app（不带 --deep，嵌套已按顺序签完）。
    const productName = path.basename(appPath).replace(/\.app$/, '');
    const mainBinary = path.join(contents, 'MacOS', productName);
    if (fs.existsSync(mainBinary)) {
        signTarget(identity, mainBinary, { entitlements: opts.entitlements });
        signed.push(mainBinary);
    }
    signTarget(identity, appPath, { entitlements: opts.entitlements });
    signed.push(appPath);
    return signed;
}

function printVerification(appPath) {
    try {
        execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath],
            { stdio: ['ignore', 'inherit', 'inherit'] });
        console.log('[adhoc-sign] 签名校验通过：' + appPath);
        return true;
    } catch (err) {
        console.warn('[adhoc-sign] 签名校验失败：' + ((err && err.message) || err));
        return false;
    }
}

module.exports = async function afterPack(context) {
    // ① 随包 Codex 已移除（2026-12）：安装包不再内置 vendor/novai-agent，组件改由运行时按需。
    //    只有在产物里确实带了随包引擎（例如手工放回）时才校验缺件/串平台/哈希，避免误伤。
    const bundledCandidates = [
        path.join(context.appOutDir, 'Contents', 'Resources', bundleSpec.bundleDir),
        path.join(context.appOutDir, 'resources', bundleSpec.bundleDir),
    ];
    if (bundledCandidates.some((dir) => fs.existsSync(dir))) {
        verify.assertPackedCodex(context);
    } else {
        console.log('[adhoc-sign] 未随包 Codex（已改为运行时按需），跳过随包引擎校验');
    }

    if (process.platform !== 'darwin') return;
    if (context.electronPlatformName !== 'darwin' && context.electronPlatformName !== 'mas') return;

    const productFilename = context.packager && context.packager.appInfo
        ? context.packager.appInfo.productFilename : 'Shotpad';
    const appPath = path.join(context.appOutDir, productFilename + '.app');
    const identityInfo = resolveSigningIdentity();
    const identity = identityInfo.identity;
    const entitlementsFile = path.join(__dirname, 'entitlements.mac.plist');
    const entitlements = fs.existsSync(entitlementsFile) ? entitlementsFile : '';
    console.log('[adhoc-sign] 签名身份：' + (identity || 'ad-hoc (-)') + '（来源：' + identityInfo.source + '）');

    try {
        const signed = signMacAppInsideOut(appPath, identity, { entitlements: entitlements });
        console.log('[adhoc-sign] 由内到外签了 ' + signed.length + ' 个对象，最后一个：' + signed[signed.length - 1]);
        const ok = printVerification(appPath);
        if (!ok && identity) {
            throw new Error('有开发者身份但签名校验失败，构建失败：' + appPath);
        }
        if (ok) {
            console.log('[adhoc-sign] ' + (identity ? 'Developer ID 签名' : 'ad-hoc 签名') + '完成');
        }
    } catch (err) {
        if (identity) throw err;
        console.warn('[adhoc-sign] ad-hoc 签名失败（不阻断构建）：' + ((err && err.message) || err));
    }
};

module.exports.resolveSigningIdentity = resolveSigningIdentity;
module.exports.signMacAppInsideOut = signMacAppInsideOut;
module.exports.isMachO = isMachO;
