#!/usr/bin/env node
/*
 * desktop/codex-component.js 的纯 Node 单测（不启动 Electron、不联网）。
 *
 *   node --test desktop/__tests__/test_codex_component.js
 *
 * 覆盖：平台映射、清单解析与版本锁、落点路径、已装二进制的便宜校验（版本/平台/大小/穿越），
 *       以及「JS 里的版本号必须等于 Python 的 CODEX_COMPONENT_VERSION」。
 */
'use strict';

const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const component = require('../codex-component.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function tempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function installFake(dataDir, overrides) {
    const opts = Object.assign({
        version: component.CODEX_COMPONENT_VERSION,
        platform: 'darwin-arm64',
        payload: Buffer.from('fake-codex-binary'),
        mode: 0o755,
    }, overrides || {});
    const dir = component.componentDir(dataDir, opts.version, opts.platform);
    fs.mkdirSync(dir, { recursive: true });
    const binary = path.join(dir, component.codexBinaryName(opts.platform));
    fs.writeFileSync(binary, opts.payload);
    fs.chmodSync(binary, opts.mode);
    const root = component.componentRoot(dataDir);
    const state = {
        version: opts.version,
        platform: opts.platform,
        bin: [opts.version, opts.platform, component.codexBinaryName(opts.platform)].join('/'),
        size: opts.payload.length,
        sha256: 'a'.repeat(64),
    };
    fs.writeFileSync(path.join(root, component.ACTIVE_NAME), JSON.stringify(state));
    return { binary: binary, state: state, dir: dir, root: root };
}

test('平台映射与 Python 口径一致', () => {
    assert.strictEqual(component.componentPlatformKey('darwin', 'arm64'), 'darwin-arm64');
    assert.strictEqual(component.componentPlatformKey('darwin', 'x64'), 'darwin-x64');
    assert.strictEqual(component.componentPlatformKey('win32', 'x64'), 'win32-x64');
    assert.strictEqual(component.componentPlatformKey('win32', 'arm64'), '');
    assert.strictEqual(component.componentPlatformKey('linux', 'x64'), '');
});

test('落点路径与文件名', () => {
    const dir = component.componentDir('/data', '0.139.0', 'win32-x64');
    assert.strictEqual(dir, path.join('/data', 'components', 'codex', '0.139.0', 'win32-x64'));
    assert.strictEqual(component.codexBinaryName('win32-x64'), 'codex.exe');
    assert.strictEqual(component.codexBinaryName('darwin-arm64'), 'codex');
    assert.strictEqual(component.componentRoot(''), '');
});

test('清单解析：成功、版本锁、平台缺失、重复、url/sha/size 非法', () => {
    const good = {
        version: component.CODEX_COMPONENT_VERSION,
        files: [{
            platform: 'darwin-arm64', url: 'https://example.com/a.tar.gz',
            sha256: 'b'.repeat(64), size: 1024,
        }],
    };
    const parsed = component.parseManifest(JSON.stringify(good));
    assert.strictEqual(parsed.version, component.CODEX_COMPONENT_VERSION);
    assert.strictEqual(parsed.files['darwin-arm64'].size, 1024);

    assert.throws(() => component.parseManifest(Object.assign({}, good, { version: '0.1.0' })),
        (err) => err.code === 'version_mismatch');
    assert.throws(() => component.selectEntry(parsed, 'darwin-x64'),
        (err) => err.code === 'platform_unavailable' && /darwin-arm64/.test(err.message));
    const dup = { version: good.version, files: [good.files[0], good.files[0]] };
    assert.throws(() => component.parseManifest(dup), (err) => err.code === 'duplicate_platform');
    const ftp = { version: good.version, files: [{ platform: 'darwin-arm64', url: 'ftp://e/a', sha256: 'b'.repeat(64), size: 1 }] };
    assert.throws(() => component.parseManifest(ftp), (err) => err.code === 'url_scheme');
    const badSha = { version: good.version, files: [{ platform: 'darwin-arm64', url: 'https://e/a', sha256: 'zz', size: 1 }] };
    assert.throws(() => component.parseManifest(badSha), (err) => err.code === 'manifest_invalid');
    const badSize = { version: good.version, files: [{ platform: 'darwin-arm64', url: 'https://e/a', sha256: 'b'.repeat(64), size: 0 }] };
    assert.throws(() => component.parseManifest(badSize), (err) => err.code === 'manifest_invalid');
});

test('已装组件：版本/平台/大小都对才返回路径', () => {
    const dataDir = tempDir('novai-codex-desktop-');
    try {
        const installed = installFake(dataDir);
        const found = component.resolveInstalledBin(dataDir, { platform: 'darwin-arm64', arch: 'arm64' });
        assert.strictEqual(found, fs.realpathSync(installed.binary));
        // 版本不符（比如锁定版本 bump 了）→ 不注入，交给引擎回落
        assert.strictEqual(component.resolveInstalledBin(dataDir,
            { platform: 'darwin-arm64', arch: 'arm64', version: '0.0.1' }), '');
        // 平台不符
        assert.strictEqual(component.resolveInstalledBin(dataDir,
            { platform: 'darwin', arch: 'x64' }), '');
        // 大小被改（截断/写坏）→ 不注入
        fs.writeFileSync(installed.binary, Buffer.from('broken'));
        assert.strictEqual(component.resolveInstalledBin(dataDir,
            { platform: 'darwin-arm64', arch: 'arm64' }), '');
    } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('已装组件：缺 active.json / 缺文件 / 路径穿越都不注入', () => {
    const dataDir = tempDir('novai-codex-desktop-bad-');
    try {
        assert.strictEqual(component.resolveInstalledBin(dataDir), '');
        const installed = installFake(dataDir);
        const stateFile = path.join(installed.root, component.ACTIVE_NAME);
        const original = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        const cases = [
            { bin: '../escape/codex' },
            { bin: '/tmp/abs-codex' },
            { bin: '0.139.0/darwin-arm64/missing-codex' },
        ];
        cases.forEach((patch) => {
            fs.writeFileSync(stateFile, JSON.stringify(Object.assign({}, original, patch)));
            assert.strictEqual(component.resolveInstalledBin(dataDir,
                { platform: 'darwin-arm64', arch: 'arm64' }), '', JSON.stringify(patch));
        });
        fs.writeFileSync(stateFile, '{not json');
        assert.strictEqual(component.resolveInstalledBin(dataDir,
            { platform: 'darwin-arm64', arch: 'arm64' }), '');
    } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('JS 版本号必须等于 Python 的 CODEX_COMPONENT_VERSION', () => {
    const pyPath = path.join(REPO_ROOT, 'server', 'agent_engine', 'component.py');
    const text = fs.readFileSync(pyPath, 'utf8');
    const match = text.match(/^CODEX_COMPONENT_VERSION\s*=\s*"([^"]+)"/m);
    assert.ok(match, 'component.py 里找不到 CODEX_COMPONENT_VERSION');
    assert.strictEqual(component.CODEX_COMPONENT_VERSION, match[1],
        '桌面壳与 Python 的组件版本号不一致，改版本时要两边一起改');
});
