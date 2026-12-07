#!/usr/bin/env node
/*
 * desktop/main.js 的跨版本 HTTP 缓存清理单测（不启动 Electron、不清真实缓存）。
 *
 *   node --test desktop/__tests__/test_http_cache_version.js
 *
 * 覆盖：版本变化 / 首次安装（没有版本文件）时清一次 cache 并写入新版本；
 *       同版本二次启动不重复清；只调用注入的 clearCache（等于 session.defaultSession.clearCache），
 *       不碰 cookies / localStorage；清缓存失败时不写版本文件、异常向上抛。
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

process.env.NOVAI_MAIN_LIB_ONLY = '1';
const { shouldClearHttpCache, clearHttpCacheIfVersionChanged } = require('../main.js');

function tempVersionFile() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'novai-http-cache-'));
    return path.join(dir, 'last-http-cache-version.txt');
}

test('shouldClearHttpCache：没记录 / 版本不同才清', () => {
    assert.equal(shouldClearHttpCache('2.0.27', ''), true);
    assert.equal(shouldClearHttpCache('2.0.27', undefined), true);
    assert.equal(shouldClearHttpCache('2.0.27', ' 2.0.26\n'), true);
    assert.equal(shouldClearHttpCache('2.0.27', '2.0.27'), false);
    assert.equal(shouldClearHttpCache('2.0.27', '2.0.27\n'), false);
    // 拿不到当前版本号就什么都不做（不能靠空串把用户缓存全清一遍）
    assert.equal(shouldClearHttpCache('', '2.0.26'), false);
});

test('版本变化：清一次 HTTP 缓存并写入新版本文件', async () => {
    const file = tempVersionFile();
    fs.writeFileSync(file, '2.0.26\n', 'utf8');
    let clears = 0;
    const cleared = await clearHttpCacheIfVersionChanged({
        version: '2.0.27',
        file,
        clearCache: async () => { clears += 1; },
    });
    assert.equal(cleared, true);
    assert.equal(clears, 1);
    assert.equal(fs.readFileSync(file, 'utf8').trim(), '2.0.27');
});

test('首次安装（没有版本文件）：清一次并落版本号', async () => {
    const file = tempVersionFile();
    let clears = 0;
    const cleared = await clearHttpCacheIfVersionChanged({
        version: '2.0.27',
        file,
        clearCache: async () => { clears += 1; },
    });
    assert.equal(cleared, true);
    assert.equal(clears, 1);
    assert.equal(fs.readFileSync(file, 'utf8').trim(), '2.0.27');
});

test('同版本二次启动：不重复清缓存', async () => {
    const file = tempVersionFile();
    let clears = 0;
    const clearCache = async () => { clears += 1; };
    await clearHttpCacheIfVersionChanged({ version: '2.0.27', file, clearCache });
    const again = await clearHttpCacheIfVersionChanged({ version: '2.0.27', file, clearCache });
    assert.equal(again, false);
    assert.equal(clears, 1);
});

test('清缓存抛错：不写版本文件，异常向上抛（启动方只记日志）', async () => {
    const file = tempVersionFile();
    fs.writeFileSync(file, '2.0.26\n', 'utf8');
    await assert.rejects(
        () => clearHttpCacheIfVersionChanged({
            version: '2.0.27',
            file,
            clearCache: async () => { throw new Error('cache boom'); },
        }),
        /cache boom/,
    );
    assert.equal(fs.readFileSync(file, 'utf8').trim(), '2.0.26');
});

test('没给 clearCache / 版本号：直接跳过，不抛异常', async () => {
    const file = tempVersionFile();
    assert.equal(await clearHttpCacheIfVersionChanged({ version: '2.0.27', file }), false);
    assert.equal(await clearHttpCacheIfVersionChanged({ version: '', file, clearCache: async () => {} }), false);
    assert.equal(fs.existsSync(file), false);
});
