#!/usr/bin/env node
/*
 * Codex 随包链路（desktop/scripts/prepare-codex.js + verify-codex-bundle.js）的纯 Node 单测。
 *
 *   node --test desktop/__tests__/test_codex_bundling.js
 *
 * 覆盖：哈希唯一真源（component.py）与 JS 镜像一致、平台白名单、离线缓存校验失败必须非 0 退出、
 *       vendor 清单字段/LICENSE/NOTICE 追加内容、verify 脚本正负例（临时目录造假文件）、
 *       以及 notarize 的凭证判定。
 */
'use strict';

const test = require('node:test');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const artifacts = require('../scripts/codex-artifacts.js');
const prepare = require('../scripts/prepare-codex.js');
const verify = require('../scripts/verify-codex-bundle.js');
const notarize = require('../scripts/notarize.js');
const component = require('../codex-component.js');

const DESKTOP = path.resolve(__dirname, '..');
const meta = artifacts.readComponentMeta();

function tempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

function runCli(script, args, options) {
    const opts = options || {};
    try {
        const stdout = execFileSync(process.execPath, [path.join(DESKTOP, 'scripts', script)].concat(args), {
            cwd: DESKTOP,
            encoding: 'utf8',
            env: Object.assign({}, process.env, opts.env || {}),
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        return { status: 0, stdout: stdout, stderr: '' };
    } catch (err) {
        return {
            status: typeof err.status === 'number' ? err.status : 1,
            stdout: String(err.stdout || ''),
            stderr: String(err.stderr || ''),
        };
    }
}

test('哈希唯一真源：component.py 的版本/三平台哈希与 codex-component.js 镜像一致', () => {
    assert.strictEqual(meta.version, component.CODEX_COMPONENT_VERSION);
    assert.deepStrictEqual(artifacts.supportedPlatforms(meta).sort(),
        component.SUPPORTED_PLATFORMS.slice().sort());
    for (const platform of component.SUPPORTED_PLATFORMS) {
        assert.strictEqual(meta.artifacts[platform].sha256, component.COMPONENT_ARTIFACTS[platform].sha256);
        assert.strictEqual(meta.artifacts[platform].size, component.COMPONENT_ARTIFACTS[platform].size);
    }
});

test('平台白名单：不支持的平台直接拒绝（非 0 退出码 3）', () => {
    assert.throws(() => prepare.resolveTargetPlatform(meta, 'linux-x64'), (err) => {
        assert.strictEqual(err.exitCode, prepare.EXIT_UNSUPPORTED);
        assert.match(err.message, /只支持/);
        return true;
    });
    // 不传平台时回落本机平台（由 codex-component.js 的平台映射决定，可能是空串=不支持）
    assert.strictEqual(prepare.resolveTargetPlatform(meta, 'darwin-arm64'), 'darwin-arm64');
    const host = component.componentPlatformKey();
    if (host) assert.strictEqual(prepare.resolveTargetPlatform(meta, ''), host);
});

test('CLI：平台不支持时非 0 退出并列出支持平台', () => {
    const result = runCli('prepare-codex.js', ['--platform', 'linux-x64']);
    assert.notStrictEqual(result.status, 0);
    assert.match(result.stderr + result.stdout, /linux-x64/);
    assert.match(result.stderr + result.stdout, /darwin-arm64/);
});

test('CLI：缓存里的二进制哈希不符 → 非 0 退出，打印期望值与实际值', () => {
    const cache = tempDir('novai-codex-cache-');
    const out = tempDir('novai-codex-out-');
    const entry = path.join(cache, 'darwin-arm64', meta.version);
    fs.mkdirSync(entry, { recursive: true });
    const payload = Buffer.from('not-the-real-codex-binary');
    fs.writeFileSync(path.join(entry, 'codex'), payload);
    fs.writeFileSync(path.join(entry, 'source.json'), JSON.stringify({ version: meta.version }));
    const result = runCli('prepare-codex.js', ['--platform', 'darwin-arm64', '--offline',
        '--cache', cache, '--out', out]);
    assert.notStrictEqual(result.status, 0, '哈希不符必须让构建失败');
    const text = result.stdout + result.stderr;
    assert.match(text, new RegExp(meta.artifacts['darwin-arm64'].sha256));
    assert.match(text, new RegExp(sha256(payload)));
    assert.strictEqual(fs.existsSync(path.join(out, 'darwin-arm64', 'codex')), false);
});

test('CLI：--offline 且没有缓存 → 非 0 退出（不偷偷联网）', () => {
    const result = runCli('prepare-codex.js', ['--platform', 'win32-x64', '--offline',
        '--cache', tempDir('novai-codex-empty-'), '--out', tempDir('novai-codex-out-')]);
    assert.notStrictEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /--offline|缓存不可用/);
});

test('vendor 落盘：二进制 + LICENSE.txt + NOTICE.txt + codex-bundle.json 字段', () => {
    const out = tempDir('novai-codex-vendor-');
    const work = tempDir('novai-codex-work-');
    const payload = Buffer.from('stub-codex-for-manifest-test');
    const binary = path.join(work, 'codex');
    fs.writeFileSync(binary, payload);
    const notice = fs.readFileSync(path.join(DESKTOP, '..', 'server', 'agent_engine', 'components', 'NOTICE'), 'utf8');
    const license = fs.readFileSync(path.join(DESKTOP, '..', 'server', 'agent_engine', 'components', 'LICENSE'), 'utf8');
    const bundle = prepare.writeBundleFiles({
        platform: 'darwin-arm64',
        version: meta.version,
        binaryPath: binary,
        sha256: sha256(payload),
        size: payload.length,
        source: prepare.sourceLabel('darwin-arm64', meta.version),
        outDir: path.join(out, 'darwin-arm64'),
    });
    assert.deepStrictEqual(Object.keys(bundle).sort(),
        ['bin', 'platform', 'sha256', 'size', 'source', 'version'].sort());
    assert.strictEqual(bundle.bin, 'codex');
    assert.strictEqual(bundle.platform, 'darwin-arm64');
    assert.strictEqual(bundle.version, meta.version);
    assert.strictEqual(bundle.source, 'npm:@openai/codex@' + meta.version + '-darwin-arm64');
    const saved = JSON.parse(fs.readFileSync(path.join(out, 'darwin-arm64', 'codex-bundle.json'), 'utf8'));
    assert.deepStrictEqual(saved, bundle);
    assert.strictEqual(fs.readFileSync(path.join(out, 'darwin-arm64', 'LICENSE.txt'), 'utf8'), license);
    const savedNotice = fs.readFileSync(path.join(out, 'darwin-arm64', 'NOTICE.txt'), 'utf8');
    assert.ok(savedNotice.startsWith(notice.trimEnd()), 'NOTICE 必须是上游原文开头');
    assert.match(savedNotice, /版本：0\.139\.0/);
    assert.match(savedNotice, /平台：darwin-arm64/);
    assert.match(savedNotice, /来源包：npm:@openai\/codex@0\.139\.0-darwin-arm64/);
    assert.match(savedNotice, new RegExp(sha256(payload)));
    assert.match(savedNotice, new RegExp('大小：' + payload.length + ' 字节'));
    if (process.platform !== 'win32') {
        assert.ok((fs.statSync(path.join(out, 'darwin-arm64', 'codex')).mode & 0o777) === 0o755);
    }
});

test('vendor 落盘：期望哈希不符时抛错（exitCode 5）', () => {
    const out = tempDir('novai-codex-vendor-bad-');
    const work = tempDir('novai-codex-work-bad-');
    const binary = path.join(work, 'codex');
    const payload = Buffer.from('another-stub');
    fs.writeFileSync(binary, payload);
    assert.throws(() => prepare.writeBundleFiles({
        platform: 'darwin-x64',
        version: meta.version,
        binaryPath: binary,
        sha256: 'f'.repeat(64),
        size: payload.length,
        source: 'npm:x',
        outDir: path.join(out, 'darwin-x64'),
    }), (err) => {
        assert.strictEqual(err.exitCode, prepare.EXIT_MISMATCH);
        assert.match(err.message, /期望 sha256/);
        return true;
    });
});

function makePackedResources(platform, payload) {
    const resources = tempDir('novai-packed-resources-');
    const dir = path.join(resources, 'codex');
    fs.mkdirSync(dir, { recursive: true });
    const bin = path.join(dir, artifacts.codexBinaryName(platform));
    fs.writeFileSync(bin, payload);
    fs.chmodSync(bin, 0o755);
    fs.writeFileSync(path.join(dir, 'LICENSE.txt'), 'license');
    fs.writeFileSync(path.join(dir, 'NOTICE.txt'), 'notice');
    fs.writeFileSync(path.join(dir, 'codex-bundle.json'), JSON.stringify({
        version: meta.version,
        platform: platform,
        bin: artifacts.codexBinaryName(platform),
        sha256: sha256(payload),
        size: payload.length,
        source: 'npm:@openai/codex@' + meta.version + '-' + platform,
    }, null, 2));
    return { resources: resources, dir: dir, bin: bin };
}

test('verify：正例（用注入的期望值，不依赖 200MB 真二进制）', () => {
    const payload = Buffer.from('fake-codex-positive');
    const packed = makePackedResources('darwin-arm64', payload);
    const result = verify.verifyPackedBundle({
        platform: 'darwin-arm64',
        resourcesDir: packed.resources,
        expected: { sha256: sha256(payload), size: payload.length },
    });
    assert.deepStrictEqual(result.errors, []);
    assert.ok(result.ok);
    assert.ok(result.checks.length >= 12);
    assert.ok(result.checks.every((check) => check.ok));
});

test('verify：负例（哈希不符 / 缺少文件 / 多平台副本 / 清单平台不符）', () => {
    const payload = Buffer.from('fake-codex-negative');
    const packed = makePackedResources('darwin-arm64', payload);
    const pinned = { sha256: meta.artifacts['darwin-arm64'].sha256, size: meta.artifacts['darwin-arm64'].size };
    const mismatch = verify.verifyPackedBundle({
        platform: 'darwin-arm64', resourcesDir: packed.resources, expected: pinned,
    });
    assert.strictEqual(mismatch.ok, false);
    assert.ok(mismatch.errors.some((line) => /sha256/.test(line)));

    const missing = tempDir('novai-packed-missing-');
    const absent = verify.verifyPackedBundle({
        platform: 'darwin-arm64', resourcesDir: missing, expected: pinned,
    });
    assert.strictEqual(absent.ok, false);
    assert.ok(absent.errors.some((line) => /随包目录存在/.test(line)));

    const foreign = path.join(packed.resources, 'nested', 'darwin-x64');
    fs.mkdirSync(foreign, { recursive: true });
    fs.writeFileSync(path.join(foreign, 'codex'), 'other-platform');
    const extra = verify.verifyPackedBundle({
        platform: 'darwin-arm64', resourcesDir: packed.resources,
        expected: { sha256: sha256(payload), size: payload.length },
    });
    assert.strictEqual(extra.ok, false);
    assert.ok(extra.errors.some((line) => /别的平台 codex 副本/.test(line)));

    const wrongPlatform = makePackedResources('win32-x64', payload);
    const wrong = verify.verifyPackedBundle({
        platform: 'darwin-arm64', resourcesDir: wrongPlatform.resources,
        expected: { sha256: sha256(payload), size: payload.length },
    });
    assert.strictEqual(wrong.ok, false);
    assert.ok(wrong.errors.some((line) => /清单 platform|文件名匹配平台/.test(line)));
});

test('verify CLI：构造的假产物校验失败 → 退出码 1', () => {
    const packed = makePackedResources('darwin-arm64', Buffer.from('cli-fake-codex'));
    const result = runCli('verify-codex-bundle.js', ['--platform', 'darwin-arm64',
        '--resources', packed.resources]);
    assert.strictEqual(result.status, verify.EXIT_FAIL);
    assert.match(result.stdout + result.stderr, /sha256/);
});

test('verify：electron-builder context 的 arch/平台映射', () => {
    assert.strictEqual(verify.archName({ arch: 1 }), 'x64');
    assert.strictEqual(verify.archName({ arch: 3 }), 'arm64');
    assert.strictEqual(verify.archName({ arch: 'x64' }), 'x64');
    assert.strictEqual(verify.platformKeyFor('darwin', 'arm64'), 'darwin-arm64');
    assert.strictEqual(verify.platformKeyFor('darwin', 'x64'), 'darwin-x64');
    assert.strictEqual(verify.platformKeyFor('win32', 'x64'), 'win32-x64');
    assert.strictEqual(verify.platformKeyFor('linux', 'x64'), '');
});

test('main.js：随包 codex 存在才注入 NOVAI_CODEX_BUNDLED / NOVAI_CODEX_BUNDLED_VERSION', () => {
    const bundledMod = require('../codex-bundled.js');
    const main = { applyBundledCodexEnv: bundledMod.applyBundledCodexEnv };
    const resources = tempDir('novai-main-resources-');
    const dir = path.join(resources, 'codex');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'codex'), 'stub');
    fs.writeFileSync(path.join(dir, 'codex-bundle.json'), JSON.stringify({
        version: meta.version, platform: 'darwin-arm64', bin: 'codex',
    }));
    const env = { NOVAI_CODEX_BIN: '/user/override/codex' };
    const applied = main.applyBundledCodexEnv(env, 'darwin', resources);
    assert.strictEqual(applied.bin, path.join(dir, 'codex'));
    assert.strictEqual(env.NOVAI_CODEX_BUNDLED, path.join(dir, 'codex'));
    assert.strictEqual(env.NOVAI_CODEX_BUNDLED_VERSION, meta.version);
    assert.strictEqual(env.NOVAI_CODEX_BIN, '/user/override/codex', '不许动用户的 NOVAI_CODEX_BIN');

    const winResources = tempDir('novai-main-win-');
    fs.mkdirSync(path.join(winResources, 'codex'), { recursive: true });
    fs.writeFileSync(path.join(winResources, 'codex', 'codex.exe'), 'stub');
    const winEnv = {};
    main.applyBundledCodexEnv(winEnv, 'win32', winResources);
    assert.strictEqual(winEnv.NOVAI_CODEX_BUNDLED, path.join(winResources, 'codex', 'codex.exe'));
    assert.strictEqual(winEnv.NOVAI_CODEX_BUNDLED_VERSION, undefined, '没有清单就不注入版本');

    const emptyEnv = {};
    assert.strictEqual(main.applyBundledCodexEnv(emptyEnv, 'darwin', tempDir('novai-main-empty-')), null);
    assert.strictEqual(emptyEnv.NOVAI_CODEX_BUNDLED, undefined);
});


test('共享规则：prepare / verify / codex-bundled 从同一份 codex-bundle-spec.json 取名字', () => {
    const spec = artifacts.readBundleSpec();
    assert.strictEqual(artifacts.BUNDLE_SPEC_FILE,
        path.join(DESKTOP, '..', 'server', 'agent_engine', 'codex-bundle-spec.json'));
    assert.strictEqual(spec.bundleDir, 'codex');
    assert.strictEqual(spec.manifest, 'codex-bundle.json');
    assert.strictEqual(spec.license, 'LICENSE.txt');
    assert.strictEqual(spec.notice, 'NOTICE.txt');
    assert.strictEqual(artifacts.codexBinaryName('win32-x64'), spec.binary.win32);
    assert.strictEqual(artifacts.codexBinaryName('darwin-arm64'), spec.binary.default);
    assert.strictEqual(artifacts.codexBinaryName('linux-x64'), spec.binary.default);
    assert.strictEqual(artifacts.codexBinaryName(''), spec.binary.default);

    const bundled = require('../codex-bundled.js');
    const found = bundled.readBundleSpec();
    assert.ok(found && found.spec, 'codex-bundled 必须能读到同一份规则');
    assert.strictEqual(found.spec.bundleDir, spec.bundleDir);
    assert.strictEqual(found.spec.env.bin, spec.env.bin);
    assert.strictEqual(bundled.binaryName(spec, 'win32'), spec.binary.win32);
    assert.strictEqual(bundled.binaryName(spec, 'darwin'), spec.binary.default);
});

test('prepare --stage：按安装布局落盘（codex/ + 清单 + 许可证）并清掉旧平台文件', () => {
    const out = tempDir('novai-codex-vendor-stage-');
    const work = tempDir('novai-codex-work-stage-');
    const payload = Buffer.from('stage-layout-stub');
    const binary = path.join(work, 'codex');
    fs.writeFileSync(binary, payload);
    const bundle = prepare.writeBundleFiles({
        platform: 'darwin-arm64',
        version: meta.version,
        binaryPath: binary,
        sha256: sha256(payload),
        size: payload.length,
        source: prepare.sourceLabel('darwin-arm64', meta.version),
        outDir: path.join(out, 'darwin-arm64'),
    });

    const stage = tempDir('novai-install-stage-');
    // 上一次装的是 Windows 包时留在同目录的旧文件必须被清掉
    fs.mkdirSync(path.join(stage, 'codex'), { recursive: true });
    fs.writeFileSync(path.join(stage, 'codex', 'codex.exe'), 'stale-win32');

    const staged = prepare.stageBundle(path.join(out, 'darwin-arm64'), stage);
    assert.strictEqual(staged.dir, path.join(stage, 'codex'));
    assert.deepStrictEqual(fs.readdirSync(staged.dir).sort(),
        ['LICENSE.txt', 'NOTICE.txt', 'codex', 'codex-bundle.json'].sort());
    const saved = JSON.parse(fs.readFileSync(path.join(staged.dir, 'codex-bundle.json'), 'utf8'));
    assert.deepStrictEqual(saved, bundle);
    if (process.platform !== 'win32') {
        assert.strictEqual(fs.statSync(path.join(staged.dir, 'codex')).mode & 0o777, 0o755);
    }
    // 按注入的期望值验一遍落盘结果（不依赖 200MB 真二进制）
    const checked = verify.verifyPackedBundle({
        platform: 'darwin-arm64',
        resourcesDir: stage,
        expected: { sha256: sha256(payload), size: payload.length },
    });
    assert.deepStrictEqual(checked.errors, []);
    assert.ok(checked.ok);
});

test('prepare --stage：缺清单 / 缺二进制时拒绝装进安装包', () => {
    const vendor = tempDir('novai-codex-vendor-broken-');
    const stage = tempDir('novai-install-stage-broken-');
    assert.throws(() => prepare.stageBundle(vendor, stage), (err) => {
        assert.strictEqual(err.exitCode, prepare.EXIT_MISMATCH);
        assert.match(err.message, /codex-bundle\.json/);
        return true;
    });
    fs.writeFileSync(path.join(vendor, 'codex-bundle.json'), JSON.stringify({
        version: meta.version, platform: 'darwin-arm64', bin: 'codex',
        sha256: sha256(Buffer.from('x')), size: 1,
    }));
    assert.throws(() => prepare.stageBundle(vendor, stage), (err) => {
        assert.strictEqual(err.exitCode, prepare.EXIT_MISMATCH);
        assert.match(err.message, /没有二进制/);
        return true;
    });
});

test('verify --dir：传统安装目录（<dir>/codex）直接认，缺件时失败', () => {
    const payload = Buffer.from('traditional-install-stub');
    const base = tempDir('novai-traditional-base-');
    const dir = path.join(base, 'codex');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'codex'), payload);
    fs.chmodSync(path.join(dir, 'codex'), 0o755);
    fs.writeFileSync(path.join(dir, 'LICENSE.txt'), 'license');
    fs.writeFileSync(path.join(dir, 'NOTICE.txt'), 'notice');
    fs.writeFileSync(path.join(dir, 'codex-bundle.json'), JSON.stringify({
        version: meta.version, platform: 'darwin-arm64', bin: 'codex',
        sha256: sha256(payload), size: payload.length,
    }, null, 2));
    assert.strictEqual(verify.resolveResourcesDir({ dir: base }), base, 'Windows 传统布局：$INSTDIR/codex');

    const ok = verify.verifyPackedBundle({
        platform: 'darwin-arm64', resourcesDir: base,
        expected: { sha256: sha256(payload), size: payload.length },
    });
    assert.deepStrictEqual(ok.errors, []);

    const empty = tempDir('novai-traditional-empty-');
    const missing = verify.verifyPackedBundle({
        platform: 'darwin-arm64', resourcesDir: empty,
        expected: { sha256: sha256(payload), size: payload.length },
    });
    assert.strictEqual(missing.ok, false);
    assert.ok(missing.errors.some((line) => /随包目录存在/.test(line)));
});

test('verify：--platform 省略时按本机平台（与 prepare 同一映射）', () => {
    assert.strictEqual(verify.hostPlatform(), component.componentPlatformKey());
    const host = component.componentPlatformKey();
    if (!host) {
        // 本机不在支持范围时不猜平台：必须报 usage 错误（而不是随便挑一个）
        assert.throws(() => verify.main(['--resources', tempDir('novai-verify-host-')]),
            (err) => err.exitCode === verify.EXIT_USAGE);
    }
});

test('notarize：凭证组合判定', () => {
    assert.strictEqual(notarize.readCredentials({}).kind, '');
    const partial = notarize.readCredentials({ APPLE_ID: 'a@b.c' });
    assert.strictEqual(partial.kind, '');
    assert.ok(partial.missing.indexOf('APPLE_APP_SPECIFIC_PASSWORD') >= 0);
    const password = notarize.readCredentials({
        APPLE_ID: 'a@b.c', APPLE_APP_SPECIFIC_PASSWORD: 'p', APPLE_TEAM_ID: 'T',
    });
    assert.strictEqual(password.kind, 'apple-id');
    assert.strictEqual(password.options.tool, 'notarytool');
    const apiKey = notarize.readCredentials({
        APPLE_API_KEY: '/tmp/AuthKey.p8', APPLE_API_KEY_ID: 'K', APPLE_API_ISSUER: 'I',
    });
    assert.strictEqual(apiKey.kind, 'api-key');
    assert.strictEqual(apiKey.options.appleApiKeyId, 'K');
    assert.strictEqual(notarize.hasDeveloperIdentity({ CSC_NAME: 'Developer ID Application: X' }), true);
    assert.strictEqual(notarize.hasDeveloperIdentity({}), false);
});
