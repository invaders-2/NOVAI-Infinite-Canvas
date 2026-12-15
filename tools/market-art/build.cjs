#!/usr/bin/env node
// 应用市场「最新上线」封面：官方模型示例图（统一 1920×1080）
//
//   node tools/market-art/build.cjs
//
// 每张图固定输出 static/images/market/showcase-<id>.jpg，1920×1080，JPG 质量 90。
// 流程：取源（curl 下载官方示例图）
//      → 按 crop 裁 16:9 → 等比放大到覆盖 1920×1080 → 居中裁到 1920×1080 → 存 JPG。
// 带官方视频的模型（Nano Banana 3 / HappyWan / Seedance 2.5 / MAGI-2）由 videos.sh 出封面帧。
// 来源与授权说明见 static/images/market/SOURCES.md。
// 历史：MiniMax H3-Image / Kling 4.0 / Gemini Omni 1.2 Flash 已在网关下架，旧封面留作来源记录，不再进轮播。
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const OUT = path.join(ROOT, 'static', 'images', 'market');
const TMP = path.join(ROOT, '_tmp', 'market-art', 'src');
const W = 1920, H = 1080, Q = 90;

// crop = [x, y, w, h]（源图像素）；null 表示不裁、整张用
// 带官方视频的 4 个模型（Nano Banana 3 / HappyWan / Seedance 2.5 / MAGI-2）由 tools/market-art/videos.sh 出 mp4 + 封面帧
const SHOTS = [
    {
        id: 'gpt26',
        source: { kind: 'url', file: 'gpt-image-2.6-whale.png', url: 'https://images.ctfassets.net/kftzwdyauwt9/5g2ztPz3EqktNQwQWa7Al8/d42c517c10fcbcb3c0da00bd5fe6b26e/picsart-glass-whale.png' },
        crop: null,
        note: 'GPT Image 2.6 官方发布页示例图（OpenAI，PicsArt 创作）：暮色群山上的玻璃鲸鱼 + 石砌小教堂',
    },
    {
        id: 'seedream',
        source: { kind: 'url', file: 'sd55-006-22d1692c.webp', url: 'https://lf3-static.bytednsdoc.com/obj/eden-cn/bdeh7uhpsuht/sd55-006-22d1692c-l.webp' },
        crop: [0, 125, 2512, 1413],
        note: 'Seedream 5.5 官网示例图（字节 Seed）：夜晚酒吧吧台上的白猫',
    },
    {
        id: 'klingimage4',
        source: { kind: 'url', file: 'kling-image4-official.png', url: 'https://p2-kling.klingai.com/bs2/upload-ylab-stunt/kling-userdoc/file/b428f85315ad3f74325f60e3cd2a97bbe68a85fa2d88a16d10aa4e8decd2f66e.png' },
        crop: null,
        note: 'Kling Image 4.0 官方发布页示例图（可灵）：暮色城市街头，倒悬楼群',
    },
];

function exists(file) { try { return fs.statSync(file).size > 0; } catch (e) { return false; } }

async function source(shot) {
    const s = shot.source;
    if (s.kind === 'local') return path.join(ROOT, s.file);
    const dest = path.join(TMP, s.file);
    if (!exists(dest)) {
        console.log('[fetch] ' + s.url);
        execFileSync('curl', ['-fsSL', '-A', 'Mozilla/5.0'].concat(process.env.ART_PROXY ? ['-x', process.env.ART_PROXY] : []).concat(['-o', dest, s.url]));
    }
    return dest;
}

(async () => {
    fs.mkdirSync(OUT, { recursive: true });
    fs.mkdirSync(TMP, { recursive: true });
    const jobs = [];
    for (const shot of SHOTS) jobs.push({ id: shot.id, src: await source(shot), crop: shot.crop, quality: shot.quality });
    const script = path.join(TMP, '_build.py');
    fs.writeFileSync(script, [
        'import json, sys',
        'from PIL import Image',
        'jobs = json.loads(sys.argv[1])',
        'W, H, Q = int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])',
        'out = sys.argv[5]',
        'for j in jobs:',
        '    im = Image.open(j["src"]).convert("RGB")',
        '    c = j["crop"]',
        '    if c: im = im.crop((c[0], c[1], c[0] + c[2], c[1] + c[3]))',
        '    s = max(W / im.width, H / im.height)',
        '    nw, nh = max(W, round(im.width * s)), max(H, round(im.height * s))',
        '    im = im.resize((nw, nh), Image.LANCZOS)',
        '    left, top = (nw - W) // 2, (nh - H) // 2',
        '    im = im.crop((left, top, left + W, top + H))',
        '    dst = f"{out}/showcase-{j[\'id\']}.jpg"',
        '    im.save(dst, "JPEG", quality=j.get("quality") or Q, optimize=True, progressive=True)',
        '    print(f"[ok] showcase-{j[\'id\']}.jpg  {im.width}x{im.height}  {round(__import__(\'os\').path.getsize(dst)/1024)} KB")',
    ].join('\n'));
    execFileSync('python3', [script, JSON.stringify(jobs), String(W), String(H), String(Q), OUT], { stdio: 'inherit' });
})().catch(err => { console.error(err); process.exit(1); });

