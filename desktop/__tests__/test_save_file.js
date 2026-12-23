#!/usr/bin/env node
/*
 * desktop/main.js 保存文件的纯函数单测（不启动 Electron、不弹系统对话框）。
 *
 *   node desktop/__tests__/test_save_file.js
 *
 * 覆盖：按真实媒体类型生成 filters（视频/音频/图片优先，其它只给全部文件）、
 *       保存面板追加后缀后的路径纠正、mp3/png 这类正常文件名不被误伤；
 *       Windows 下载落盘的文件名净化（非法字符/末尾点号空格/保留设备名/超长截断）、
 *       重名自动 (1)(2) 不覆盖、下载目录可写探测、本机下载链接识别。
 */
'use strict';

const assert = require('assert');
const os = require('os');
const path = require('path');

// 让 main.js 只导出纯函数，不走 Electron 生命周期（见 main.js 里的同名开关）。
process.env.NOVAI_MAIN_LIB_ONLY = '1';
const {
    saveDialogFilters, correctSavedFilePath, sanitizeDownloadFilename,
    resolveSafeDownloadPath, buildSaveDialogDefaultPath, isLocalDownloadUrl, isDirWritable,
} = require('../main.js');

const ALL_FILES = { name: '全部文件', extensions: ['*'] };

let passed = 0;
function check(name, fn) {
    fn();
    passed += 1;
    console.log('  ok - ' + name);
}

console.log('[save-file] saveDialogFilters');

check('视频文件名：第一项是「视频」，mp4 排首位', () => {
    const filters = saveDialogFilters('video_52480844dd.mp4', 'data:video/mp4;base64,AAA');
    assert.strictEqual(filters[0].name, '视频');
    assert.deepStrictEqual(filters[0].extensions, ['mp4', 'webm', 'mov', 'm4v', 'mkv', 'avi']);
});

check('只有 mime 是 video/* 也走视频', () => {
    const filters = saveDialogFilters('', 'data:video/webm;base64,AAA');
    assert.strictEqual(filters[0].name, '视频');
});

check('文件名视频扩展名优先于其它 mime（保存面板按文件名判断补不补后缀）', () => {
    const filters = saveDialogFilters('clip.mkv', 'data:video/mp4;base64,AAA');
    assert.strictEqual(filters[0].name, '视频');
});

check('音频：第一项是「音频」', () => {
    const filters = saveDialogFilters('a.mp3', 'data:audio/mpeg;base64,AAA');
    assert.strictEqual(filters[0].name, '音频');
    assert.deepStrictEqual(filters[0].extensions, ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac']);
    assert.strictEqual(saveDialogFilters('x', 'data:audio/wav;base64,AAA')[0].name, '音频');
});

check('图片：第一项是「图片」，png 排首位', () => {
    const filters = saveDialogFilters('b.png', 'data:image/png;base64,AAA');
    assert.strictEqual(filters[0].name, '图片');
    assert.deepStrictEqual(filters[0].extensions, ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp']);
});

check('压缩包：zip 文件名第一项是「压缩包」，扩展名含 zip', () => {
    const filters = saveDialogFilters('Shotpad-20261208-150000.zip', 'application/zip');
    assert.strictEqual(filters[0].name, '压缩包');
    assert.ok(filters[0].extensions.indexOf('zip') >= 0);
    assert.deepStrictEqual(filters[1], ALL_FILES);
});

check('文档：md 文件名第一项是「文档」，text/markdown 也认', () => {
    const filters = saveDialogFilters('Shotpad-notes.md', 'text/markdown');
    assert.strictEqual(filters[0].name, '文档');
    assert.ok(filters[0].extensions.indexOf('md') >= 0);
    assert.strictEqual(saveDialogFilters('a.txt', 'text/plain')[0].name, '文档');
});

check('其它类型只给「全部文件」', () => {
    assert.deepStrictEqual(saveDialogFilters('doc.pdf', 'data:application/pdf;base64,AAA'), [ALL_FILES]);
    assert.deepStrictEqual(saveDialogFilters('', ''), [ALL_FILES]);
});

check('每种情况最后一项都是「全部文件」', () => {
    ['x.mp4', 'x.mp3', 'x.png', 'x.pdf'].forEach((name) => {
        const filters = saveDialogFilters(name, '');
        assert.deepStrictEqual(filters[filters.length - 1], ALL_FILES);
    });
});

console.log('[save-file] correctSavedFilePath');

check('面板追加的后缀被剥掉：video_52480844dd.mp4.png → .mp4', () => {
    assert.strictEqual(
        correctSavedFilePath('/Users/x/Downloads/video_52480844dd.mp4.png', 'video_52480844dd.mp4'),
        '/Users/x/Downloads/video_52480844dd.mp4'
    );
    assert.strictEqual(correctSavedFilePath('video_52480844dd.mp4.png', 'video_52480844dd.mp4'), 'video_52480844dd.mp4');
});

check('a.mp3 / b.png 不误伤', () => {
    assert.strictEqual(correctSavedFilePath('/tmp/a.mp3', 'a.mp3'), '/tmp/a.mp3');
    assert.strictEqual(correctSavedFilePath('/tmp/b.png', 'b.png'), '/tmp/b.png');
});

check('大小写不同但扩展名一致时不改路径', () => {
    assert.strictEqual(correctSavedFilePath('/tmp/a.MP4', 'a.mp4'), '/tmp/a.MP4');
});

check('用户把扩展名改成别的类型，按原始扩展名纠正', () => {
    assert.strictEqual(correctSavedFilePath('/tmp/holiday.jpg', 'x.mp4'), '/tmp/holiday.mp4');
});

check('保存面板完全没带扩展名时补回原始扩展名', () => {
    assert.strictEqual(correctSavedFilePath('/tmp/clip', 'x.mp4'), '/tmp/clip.mp4');
});

check('多层后缀只保留到原始扩展名：a.mp4.jpg.png → a.mp4', () => {
    assert.strictEqual(correctSavedFilePath('/tmp/a.mp4.jpg.png', 'x.mp4'), '/tmp/a.mp4');
});

check('原始文件名没有扩展名时原样返回', () => {
    assert.strictEqual(correctSavedFilePath('/tmp/download.png', 'download'), '/tmp/download.png');
    assert.strictEqual(correctSavedFilePath('', 'x.mp4'), '');
});

check('目录里的点号不会被当成扩展名', () => {
    assert.strictEqual(correctSavedFilePath('/Users/me/my.folder/clip.mp4', 'x.mp4'), '/Users/me/my.folder/clip.mp4');
    assert.strictEqual(correctSavedFilePath('/Users/me/my.folder/clip', 'x.mp4'), '/Users/me/my.folder/clip.mp4');
});

console.log('[save-file] sanitizeDownloadFilename');

check('Windows 非法字符换成下划线（路径分隔符也算）', () => {
    assert.strictEqual(sanitizeDownloadFilename('a\\b/c:d*e?f"g<h>i|j.mp4'), 'a_b_c_d_e_f_g_h_i_j.mp4');
    assert.strictEqual(sanitizeDownloadFilename('bad\x00name\x1f.png'), 'bad_name_.png');
});

check('末尾点号与空格被去掉', () => {
    assert.strictEqual(sanitizeDownloadFilename('clip.mp4...'), 'clip.mp4');
    assert.strictEqual(sanitizeDownloadFilename('clip.mp4. . '), 'clip.mp4');
    assert.strictEqual(sanitizeDownloadFilename('video  '), 'video');
});

check('Windows 保留设备名前面加下划线（忽略大小写与后缀）', () => {
    assert.strictEqual(sanitizeDownloadFilename('CON.mp4'), '_CON.mp4');
    assert.strictEqual(sanitizeDownloadFilename('nul.png'), '_nul.png');
    assert.strictEqual(sanitizeDownloadFilename('LPT9'), '_LPT9');
    assert.strictEqual(sanitizeDownloadFilename('COM1.tar.gz'), '_COM1.tar.gz');
});

check('正常文件名不被误伤', () => {
    assert.strictEqual(sanitizeDownloadFilename('video_52480844dd.mp4'), 'video_52480844dd.mp4');
    assert.strictEqual(sanitizeDownloadFilename('console.mp4'), 'console.mp4');
    assert.strictEqual(sanitizeDownloadFilename('a.b.mp4'), 'a.b.mp4');
});

check('超长中文名截断到 120 字符并保住扩展名', () => {
    const safe = sanitizeDownloadFilename('超长文件名'.repeat(40) + '.mp4');
    assert.ok(safe.endsWith('.mp4'), safe);
    assert.strictEqual(safe.length, 124);
    assert.strictEqual(safe, safe.replace(/[\\/:*?"<>|]/g, '_'));
    assert.strictEqual(sanitizeDownloadFilename('长'.repeat(200) + '.m4a').slice(-4), '.m4a');
});

check('空名字回退默认名', () => {
    assert.strictEqual(sanitizeDownloadFilename(''), 'Shotpad-download');
    assert.strictEqual(sanitizeDownloadFilename('   '), 'Shotpad-download');
    assert.strictEqual(sanitizeDownloadFilename(null, 'fallback.png'), 'fallback.png');
});

console.log('[save-file] buildSaveDialogDefaultPath');

check('上次保存目录可写时优先用它', () => {
    assert.strictEqual(
        buildSaveDialogDefaultPath('/last', 'a.mp4', '/downloads', (dir) => dir === '/last'),
        path.join('/last', 'a.mp4')
    );
});

check('上次保存目录不可写时回落到系统下载目录', () => {
    assert.strictEqual(
        buildSaveDialogDefaultPath('/last', 'a.mp4', '/downloads', (dir) => dir === '/downloads'),
        path.join('/downloads', 'a.mp4')
    );
});

check('两个目录都不可用时只返回安全文件名', () => {
    assert.strictEqual(buildSaveDialogDefaultPath('/last', 'a.mp4', '/downloads', () => false), 'a.mp4');
    assert.strictEqual(buildSaveDialogDefaultPath('', 'a.mp4', '', () => true), 'a.mp4');
    assert.strictEqual(buildSaveDialogDefaultPath('', 'a.mp4', '/downloads', (dir) => dir === '/downloads'), path.join('/downloads', 'a.mp4'));
});

console.log('[save-file] resolveSafeDownloadPath');

check('重名自动 (1) / (2)，扩展名保留在最后', () => {
    assert.strictEqual(resolveSafeDownloadPath('/d', 'file.mp4', () => false), '/d/file.mp4');
    assert.strictEqual(resolveSafeDownloadPath('/d', 'file.mp4', (p) => p === '/d/file.mp4'), '/d/file (1).mp4');
    assert.strictEqual(
        resolveSafeDownloadPath('/d', 'file.mp4', (p) => p === '/d/file.mp4' || p === '/d/file (1).mp4'),
        '/d/file (2).mp4'
    );
});

check('落盘文件名同样净化，不能穿越目录', () => {
    assert.strictEqual(resolveSafeDownloadPath('/d', '../../x.mp4', () => false), '/d/.._.._x.mp4');
    assert.strictEqual(resolveSafeDownloadPath('/d', 'CON.mp4', () => false), '/d/_CON.mp4');
});

check('目录可写探测不抛异常', () => {
    assert.strictEqual(isDirWritable(os.tmpdir()), true);
    assert.strictEqual(isDirWritable('/definitely/not/here-' + process.pid), false);
    assert.strictEqual(isDirWritable(''), false);
});

console.log('[save-file] isLocalDownloadUrl');

check('本机 /api/download-output 与 /api/backup/download/ 算本机下载', () => {
    assert.strictEqual(isLocalDownloadUrl('http://127.0.0.1:3000/api/download-output?url=x', 'http://127.0.0.1:3000'), true);
    assert.strictEqual(isLocalDownloadUrl('http://localhost:3000/api/download-output?url=x', ''), true);
    assert.strictEqual(isLocalDownloadUrl('http://localhost:3000/api/backup/download/a.zip', 'http://127.0.0.1:3000'), true);
});

check('画布素材下载文件（带 token）算本机下载', () => {
    assert.strictEqual(
        isLocalDownloadUrl('http://127.0.0.1:3000/api/canvas-assets/download-file/abc', 'http://127.0.0.1:3000'),
        true
    );
});

check('外链拼同一个路径不算本机下载（token 不能带 Cookie 外发）', () => {
    assert.strictEqual(
        isLocalDownloadUrl('https://evil.example.com/api/canvas-assets/download-file/abc', 'http://127.0.0.1:3000'),
        false
    );
});

check('外链 / 别的路径 / 非法值都不算本机下载', () => {
    assert.strictEqual(isLocalDownloadUrl('https://evil.example.com/api/download-output?url=x', 'http://127.0.0.1:3000'), false);
    assert.strictEqual(isLocalDownloadUrl('http://127.0.0.1:3000/api/other', 'http://127.0.0.1:3000'), false);
    assert.strictEqual(isLocalDownloadUrl('javascript:alert(1)', 'http://127.0.0.1:3000'), false);
    assert.strictEqual(isLocalDownloadUrl('', 'http://127.0.0.1:3000'), false);
});

console.log('');
console.log('[save-file] ' + passed + ' 项断言全部通过');
