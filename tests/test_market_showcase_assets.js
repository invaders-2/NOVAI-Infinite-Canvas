#!/usr/bin/env node
'use strict';
/*
 * 应用市场「最新模型」轮播素材守卫（2026-12-15）：
 *  - showcase.js 固定 7 个当前在架的模型（换下已不在架的 MiniMax H3-Image / Kling 4.0 / Gemini Omni 1.2 Flash）；
 *  - 每张封面都是 1920×1080 JPG，每个视频都是 1920×1080 的 mp4 且 dur 与实际时长一致；
 *  - 轮播引用的素材都在 static/images/market/ 里，带 ?v= 缓存号。
 * 运行：node tests/test_market_showcase_assets.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
let pass = 0; const ok = (c, label) => { assert.ok(c, label); pass += 1; };

const src = read('web/src/pages/market/showcase.js');
const items = [...src.matchAll(/\{ id: '([^']+)', title: '([^']+)', maker: '([^']+)', desc: '([^']+)', tag: '([^']+)', icon: '([^']+)', cover: '([^']+)'(?:, video: '([^']+)', dur: ([0-9.]+))?, to: '([^']+)' \},?/g)]
    .map(m => ({ id: m[1], title: m[2], maker: m[3], desc: m[4], tag: m[5], icon: m[6], cover: m[7], video: m[8] || '', dur: m[9] ? Number(m[9]) : 0, to: m[10] }));

const WANT = ['nanobanana3', 'gpt26', 'seedream', 'klingimage4', 'happywan', 'seedance', 'magi2'];
ok(items.length === 7, 'showcase.js 应能解析出 7 条轮播');
ok(JSON.stringify(items.map(i => i.id)) === JSON.stringify(WANT), '轮播 7 个模型按约定顺序：' + WANT.join(' / '));
ok(!/minimax|kling 4\.0|gemini omni/i.test(src.replace(/\/\/.*$/gm, '')), '已下架模型不能再出现在轮播里');
ok(items.every(i => i.to === 'canvas'), '每条「立即体验」都去画布');
ok(items.filter(i => i.tag === '图像').length === 4 && items.filter(i => i.tag === '视频').length === 3, '4 个图像 + 3 个视频');

function jpegSize(buf) {
    let i = 2;
    while (i < buf.length) {
        if (buf[i] !== 0xFF) { i += 1; continue; }
        const m = buf[i + 1];
        if (m >= 0xD0 && m <= 0xD9) { i += 2; continue; }
        const len = buf.readUInt16BE(i + 2);
        if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) {
            return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
        }
        i += 2 + len;
    }
    throw new Error('no JPEG SOF');
}
function mp4Duration(buf) {
    const i = buf.indexOf('mvhd');
    if (i < 0) throw new Error('no mvhd');
    const v = buf[i + 4];
    if (v === 1) {
        const timescale = buf.readUInt32BE(i + 24);
        return Number(buf.readBigUInt64BE(i + 28)) / timescale;
    }
    return buf.readUInt32BE(i + 20) / buf.readUInt32BE(i + 16);
}
function mp4VideoSize(buf) {
    // tkhd 的 width/height 是 16.16 定点（最后 8 字节）
    let i = buf.indexOf('tkhd');
    if (i < 0) throw new Error('no tkhd');
    const v = buf[i + 4];
    const end = i + (v === 1 ? 100 : 88);
    return { width: buf.readUInt32BE(end - 8) / 65536, height: buf.readUInt32BE(end - 4) / 65536 };
}

let videos = 0;
for (const it of items) {
    ok(/^\/static\/images\/market\/showcase-[a-z0-9]+\.jpg\?v=\d{8}$/.test(it.cover), it.id + ' cover 路径带缓存号');
    const coverFile = path.join(ROOT, it.cover.replace(/^\//, '').split('?')[0]);
    ok(fs.existsSync(coverFile), it.id + ' 封面文件存在');
    const cs = jpegSize(fs.readFileSync(coverFile));
    ok(cs.width === 1920 && cs.height === 1080, it.id + ' 封面 1920×1080（实际 ' + cs.width + '×' + cs.height + '）');
    if (it.video) {
        videos += 1;
        ok(/^\/static\/images\/market\/showcase-[a-z0-9]+\.mp4\?v=\d{8}$/.test(it.video), it.id + ' video 路径带缓存号');
        const vf = path.join(ROOT, it.video.replace(/^\//, '').split('?')[0]);
        ok(fs.existsSync(vf), it.id + ' 视频文件存在');
        const buf = fs.readFileSync(vf);
        const d = mp4Duration(buf);
        ok(Math.abs(d - it.dur) < 0.15, it.id + ' 视频时长 ' + d.toFixed(2) + 's 与 dur ' + it.dur + ' 一致');
        const sz = mp4VideoSize(buf);
        ok(sz.width === 1920 && sz.height === 1080, it.id + ' 视频 1920×1080（实际 ' + sz.width + '×' + sz.height + '）');
    } else {
        ok(!it.dur, it.id + ' 无视频就不该有 dur');
    }
}
ok(videos === 4, '应正好 4 条带官方视频（nanobanana3 / happywan / seedance / magi2）');
ok(read('tools/market-art/videos.sh').includes('1920:1080') && read('tools/market-art/videos.sh').includes('clip happywan') && read('tools/market-art/videos.sh').includes('clip magi2'), 'videos.sh 已更新到 1080p 与新模型');
ok(read('static/images/market/SOURCES.md').includes('HappyWan') && read('static/images/market/SOURCES.md').includes('Kling Image 4.0') && read('static/images/market/SOURCES.md').includes('MAGI-2'), 'SOURCES.md 记了三个新模型的来源');

console.log('[test_market_showcase_assets] 通过 ' + pass + ' 项；全部通过 ✓');
