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
    const dir = component.componentDir('/data', '0.139.1', 'win32-x64');
    assert.strictEqual(dir, path.join('/data', 'components', 'novai-agent', '0.139.1', 'win32-x64'));
    assert.strictEqual(component.codexBinaryName('win32-x64'), 'novai-agent.exe');
    assert.strictEqual(component.codexBinaryName('darwin-arm64'), 'novai-agent');
    assert.strictEqual(component.componentRoot(''), '');
});

test('清单解析：成功、版本锁、平台缺失、重复、url/sha/size 非法', () => {
    const pinned = component.COMPONENT_ARTIFACTS['darwin-arm64'];
    const good = {
        version: component.CODEX_COMPONENT_VERSION,
        files: [{
            platform: 'darwin-arm64', url: 'https://example.com/a.tar.gz',
            sha256: pinned.sha256, size: pinned.size,
        }],
    };
    const parsed = component.parseManifest(JSON.stringify(good));
    assert.strictEqual(parsed.version, component.CODEX_COMPONENT_VERSION);
    assert.strictEqual(parsed.files['darwin-arm64'].size, pinned.size);
    assert.strictEqual(parsed.files['darwin-arm64'].sha256, pinned.sha256);

    assert.throws(() => component.parseManifest(Object.assign({}, good, { version: '0.1.0' })),
        (err) => err.code === 'version_mismatch');
    assert.throws(() => component.selectEntry(parsed, 'darwin-x64'),
        (err) => err.code === 'platform_unavailable' && /darwin-arm64/.test(err.message));
    const dup = { version: good.version, files: [good.files[0], good.files[0]] };
    assert.throws(() => component.parseManifest(dup), (err) => err.code === 'duplicate_platform');
    const shaTampered = { version: good.version, files: [Object.assign({}, good.files[0], { sha256: 'c'.repeat(64) })] };
    assert.throws(() => component.parseManifest(shaTampered), (err) => err.code === 'sha256_mismatch');
    const noHash = { version: good.version, files: [{ platform: 'darwin-arm64', url: 'https://example.com/a.tar.gz' }] };
    const parsedNoHash = component.parseManifest(noHash);
    assert.strictEqual(parsedNoHash.files['darwin-arm64'].sha256, pinned.sha256);
    assert.strictEqual(parsedNoHash.files['darwin-arm64'].size, pinned.size);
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

test('清单 url：只允许 https；http 仅限 127.0.0.1 / localhost / ::1', () => {
    const pinned = component.COMPONENT_ARTIFACTS['darwin-arm64'];
    const base = {
        version: component.CODEX_COMPONENT_VERSION,
        files: [{
            platform: 'darwin-arm64', url: 'http://127.0.0.1:3937/a.tar.gz',
            sha256: pinned.sha256, size: pinned.size,
        }],
    };
    assert.ok(component.parseManifest(JSON.stringify(base)).files['darwin-arm64'].url);
    ['http://localhost:9/a', 'http://[::1]:9/a'].forEach((url) => {
        const doc = JSON.parse(JSON.stringify(base));
        doc.files[0].url = url;
        assert.doesNotThrow(() => component.parseManifest(doc), url);
    });
    ['http://evil.example/a', 'http://127.0.0.1.evil.example/a', 'http://192.168.1.2/a'].forEach((url) => {
        const doc = JSON.parse(JSON.stringify(base));
        doc.files[0].url = url;
        assert.throws(() => component.parseManifest(doc), (err) => err.code === 'url_scheme', url);
    });
});

test('清单 urls：优先、顺序、url 保留为第一个，老 url 照常', () => {
    const pinned = component.COMPONENT_ARTIFACTS['darwin-arm64'];
    const first = 'https://modelscope.example/codex.tar.gz';
    const second = 'https://github.example/codex.tar.gz';
    const doc = {
        version: component.CODEX_COMPONENT_VERSION,
        files: [{
            platform: 'darwin-arm64', url: 'https://legacy.example/codex.tar.gz',
            urls: [first, second], sha256: pinned.sha256, size: pinned.size,
        }],
    };
    const entry = component.parseManifest(doc).files['darwin-arm64'];
    assert.deepStrictEqual(entry.urls, [first, second]);
    assert.strictEqual(entry.url, first);
    assert.deepStrictEqual(component.selectEntry({ files: { 'darwin-arm64': entry } }, 'darwin-arm64').urls,
        [first, second]);

    const legacyDoc = {
        version: component.CODEX_COMPONENT_VERSION,
        files: [{ platform: 'darwin-arm64', url: 'https://example.com/only.tar.gz' }],
    };
    const legacy = component.parseManifest(legacyDoc).files['darwin-arm64'];
    assert.deepStrictEqual(legacy.urls, ['https://example.com/only.tar.gz']);
    assert.strictEqual(legacy.url, 'https://example.com/only.tar.gz');
});

test('清单 urls：空数组 / 非数组 / 含非字符串都报 manifest_invalid', () => {
    const pinned = component.COMPONENT_ARTIFACTS['darwin-arm64'];
    const base = { platform: 'darwin-arm64', sha256: pinned.sha256, size: pinned.size };
    [[], 'https://e/a', [''], [123]].forEach((urls) => {
        const doc = {
            version: component.CODEX_COMPONENT_VERSION,
            files: [Object.assign({ urls: urls }, base)],
        };
        assert.throws(() => component.parseManifest(doc),
            (err) => err.code === 'manifest_invalid', JSON.stringify(urls));
    });
});

test('清单 urls：每一项都过 URL 校验', () => {
    const pinned = component.COMPONENT_ARTIFACTS['darwin-arm64'];
    const doc = {
        version: component.CODEX_COMPONENT_VERSION,
        files: [{
            platform: 'darwin-arm64',
            urls: ['https://example.com/ok.tar.gz', 'ftp://example.com/bad.tar.gz'],
            sha256: pinned.sha256, size: pinned.size,
        }],
    };
    assert.throws(() => component.parseManifest(doc),
        (err) => err.code === 'url_scheme' && /urls\[1\]/.test(err.message));
});

test('按顺序试地址：第一个 404，第二个成功', async () => {
    const pinned = component.COMPONENT_ARTIFACTS['darwin-arm64'];
    const entry = {
        platform: 'darwin-arm64',
        urls: ['https://one.example/missing.tar.gz', 'https://two.example/codex.tar.gz'],
    };
    const seen = [];
    const result = await component.attemptUrls(entry, async (url) => {
        seen.push(url);
        if (url === entry.urls[0]) {
            const err = new Error('HTTP 404: Not Found');
            err.code = 'download_failed';
            throw err;
        }
        return { sha256: pinned.sha256, size: pinned.size, path: '/tmp/codex' };
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.url, entry.urls[1]);
    assert.deepStrictEqual(seen, entry.urls);
    assert.strictEqual(result.attempts.length, 1);
    assert.strictEqual(result.attempts[0].url, entry.urls[0]);
    assert.strictEqual(result.attempts[0].code, 'download_failed');
    assert.ok(/404/.test(result.attempts[0].detail));
});

test('按顺序试地址：第一个哈希不对，第二个成功', async () => {
    const pinned = component.COMPONENT_ARTIFACTS['darwin-arm64'];
    const entry = {
        platform: 'darwin-arm64',
        urls: ['https://one.example/tampered.tar.gz', 'https://two.example/codex.tar.gz'],
    };
    const result = await component.attemptUrls(entry, async (url) => {
        if (url === entry.urls[0]) return { sha256: '0'.repeat(64), size: pinned.size };
        return { sha256: pinned.sha256, size: pinned.size };
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.url, entry.urls[1]);
    assert.strictEqual(result.attempts[0].code, 'sha256_mismatch');
});

test('按顺序试地址：全失败时带每个地址的原因', async () => {
    const pinned = component.COMPONENT_ARTIFACTS['darwin-arm64'];
    const entry = {
        platform: 'darwin-arm64',
        urls: ['https://one.example/missing-a.tar.gz', 'https://two.example/wrong-size.tar.gz'],
    };
    const result = await component.attemptUrls(entry, async (url) => {
        if (url === entry.urls[0]) {
            const err = new Error('HTTP 404: Not Found');
            err.code = 'download_failed';
            throw err;
        }
        return { sha256: pinned.sha256, size: pinned.size - 1 };
    });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.attempts.length, 2);
    assert.deepStrictEqual(result.attempts.map((row) => row.code),
        ['download_failed', 'size_mismatch']);
    entry.urls.forEach((url) => assert.ok(result.detail.indexOf(url) >= 0, url));
    assert.strictEqual(result.code, 'size_mismatch');
});

test('三平台写死哈希/size 与 Python COMPONENT_ARTIFACTS 一致', () => {
    const pyPath = path.join(REPO_ROOT, 'server', 'agent_engine', 'component.py');
    const pyText = fs.readFileSync(pyPath, 'utf8');
    const block = pyText.match(/COMPONENT_ARTIFACTS\s*=\s*\{([\s\S]*?)\n\}/);
    assert.ok(block, 'component.py 里找不到 COMPONENT_ARTIFACTS');
    const rows = {};
    const re = /"([a-z0-9-]+)"\s*:\s*\{\s*"sha256"\s*:\s*"([0-9a-f]{64})"\s*,\s*"size"\s*:\s*(\d+)/g;
    let hit = null;
    while ((hit = re.exec(block[1])) !== null) {
        rows[hit[1]] = { sha256: hit[2], size: Number(hit[3]) };
    }
    component.SUPPORTED_PLATFORMS.forEach((key) => {
        assert.ok(rows[key], 'component.py 缺少平台 ' + key);
        assert.deepStrictEqual(component.COMPONENT_ARTIFACTS[key], rows[key],
            '桌面壳与 Python 的 ' + key + ' 哈希/size 不一致，改版本时两边一起改');
    });
});

test('JS 版本号必须等于 Python 的 CODEX_COMPONENT_VERSION', () => {
    const pyPath = path.join(REPO_ROOT, 'server', 'agent_engine', 'component.py');
    const text = fs.readFileSync(pyPath, 'utf8');
    const match = text.match(/^CODEX_COMPONENT_VERSION\s*=\s*"([^"]+)"/m);
    assert.ok(match, 'component.py 里找不到 CODEX_COMPONENT_VERSION');
    assert.strictEqual(component.CODEX_COMPONENT_VERSION, match[1],
        '桌面壳与 Python 的组件版本号不一致，改版本时要两边一起改');
});

test('组件名与 Python COMPONENT_NAME / 许可文件常量一致', () => {
    const pyPath = path.join(REPO_ROOT, 'server', 'agent_engine', 'component.py');
    const text = fs.readFileSync(pyPath, 'utf8');
    const read = (name) => {
        const match = text.match(new RegExp('^' + name + '\\s*=\\s*"([^"]+)"', 'm'));
        assert.ok(match, 'component.py 里找不到 ' + name);
        return match[1];
    };
    assert.strictEqual(component.COMPONENT_NAME, read('COMPONENT_NAME'));
    assert.strictEqual(component.NOTICES_DIRNAME, read('NOTICES_DIRNAME'));
    assert.strictEqual(component.LICENSE_FILE_NAME, read('LICENSE_FILE_NAME'));
    assert.strictEqual(component.NOTICE_FILE_NAME, read('NOTICE_FILE_NAME'));
});
