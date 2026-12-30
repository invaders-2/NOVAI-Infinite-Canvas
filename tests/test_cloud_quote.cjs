#!/usr/bin/env node
'use strict';
/** cloudQuote 纯函数与缓存/竞态/失败策略回归：报价只发服务端契约支持的参数，mock fetch，无真实请求。 */
const path = require('path');
const assert = require('assert');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');
const root = path.join(__dirname, '..');

function load(entry) {
    const result = esbuild.buildSync({ entryPoints: [path.join(root, entry)], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
    const module = { exports: {} };
    new Function('module', 'exports', 'require', result.outputText || result.outputFiles[0].text)(module, module.exports, require);
    return module.exports;
}
const cq = load('novai-canvas-ui/src/canvas/canvas-next/cloudQuote.ts');
let count = 0;
const ok = (v, msg) => { assert.ok(v, msg); count++; };
const eq = (a, b, msg) => { assert.deepStrictEqual(a, b, msg); count++; };
const ALLOWED_QUERY_KEYS = new Set(['kind', 'model', ...cq.QUOTE_PARAM_KEYS]);
const FORBIDDEN_QUERY_KEYS = ['mode', 'generate_audio', 'sound', 'images', 'videos', 'audios', 'seed', 'aspect_ratio', 'dur', 'res', 'ratio', 'count', 'times', 'provider_id', 'canvas_id', 'node_id', 'watermark', 'draft'];

function fakeRes(body, okFlag = true, status = 200) {
    return { ok: okFlag, status, json: async () => body };
}

async function main() {
console.log('[1] quoteModelOf / quoteParamsOf：契约字段与别名归一');
{
    eq(cq.quoteModelOf('novai-cloud::seedance-2.0-mini'), 'seedance-2.0-mini', 'provider::model 只留模型名');
    eq(cq.quoteModelOf('  MiniMax-M4  '), 'MiniMax-M4', '模型名去空白');
    eq(cq.quoteParamsOf({ model: 'x', mode: '首帧', ratio: '21:9', res: '480P', dur: 5, sound: false, times: 1, multiShot: false }),
        { duration: 5, n: 1, resolution: '480p', aspect: '21:9' }, '视频有效参数只取 duration/n/resolution/aspect，res 小写归一');
    eq(cq.quoteParamsOf({ size: '1K', quality: 'high', resolution: '1K', ratio: '1:1', count: 2, search: false }),
        { size: '1K', quality: 'high', n: 2, resolution: '1k', aspect: '1:1' }, '图片有效参数映射 count→n、ratio→aspect，resolution 小写归一');
    eq(cq.quoteParamsOf({ duration: '10', dur: 5, n: '3', count: 9, resolution: ' 720P ', aspect_ratio: '16:9', ratio: '1:1', prompt_length: '128' }),
        { duration: 10, n: 3, resolution: '720p', aspect: '16:9', prompt_length: 128 }, '规范字段优先于别名，数字字符串可归一');
    eq(cq.quoteParamsOf({ duration: '', dur: 8, n: 0, count: 4, resolution: '   ', res: '480p', prompt_length: -1 }),
        { duration: 8, n: 4, resolution: '480p' }, '空串跳过、无效 n<1/prompt_length<0 丢弃、回落下一个别名');
    eq(cq.quoteParamsOf({ duration: true, n: false, resolution: {}, aspect: [], size: '  ' }), {}, '布尔/对象/数组/空串不被当成有效参数');
    eq(cq.quoteParamsOf(null), {}, 'null 有效参数安全返回空对象');
}

console.log('[2] 四种视频输入模式：期望参数 vs 实际请求（只发契约键）');
{
    const samples = [
        {
            name: '文生视频',
            effective: { model: 'novai-cloud::seedance-2.0-mini', mode: '文生视频', ratio: '21:9', res: '480p', dur: 5, sound: true, times: 1, multiShot: false, images: [], videos: [], audios: [] },
            request: { model: 'seedance-2.0-mini', mode: 'text_to_video', duration: 5, aspect_ratio: '21:9', resolution: '480p', seed: 1001, images: [], videos: [], audios: [], generate_audio: true },
            expectedEffective: { duration: 5, n: 1, resolution: '480p', aspect: '21:9' },
            expectedRequest: { duration: 5, resolution: '480p', aspect: '21:9' },
        },
        {
            name: '图片首帧',
            effective: { model: 'novai-cloud::seedance-2.0-mini', mode: '首帧', ratio: '21:9', res: '480p', dur: 5, sound: false, times: 1, images: [{ url: '/assets/output/online_0af309e0bc.jpg', role: 'first_frame' }], videos: [], audios: [] },
            request: { model: 'seedance-2.0-mini', mode: 'image_to_video', duration: 5, aspect_ratio: '21:9', resolution: '480p', seed: 2009116970, images: [{ url: '/assets/output/online_0af309e0bc.jpg' }], videos: [], audios: [], generate_audio: false },
            expectedEffective: { duration: 5, n: 1, resolution: '480p', aspect: '21:9' },
            expectedRequest: { duration: 5, resolution: '480p', aspect: '21:9' },
        },
        {
            name: '首尾帧',
            effective: { model: 'novai-cloud::seedance-2.0-mini', mode: '首尾帧', ratio: '16:9', res: '720p', dur: 8, sound: true, times: 1, images: [{ url: '/first.jpg', role: 'first_frame' }, { url: '/last.jpg', role: 'last_frame' }] },
            request: { model: 'seedance-2.0-mini', mode: 'first_last_frame', duration: 8, aspect_ratio: '16:9', resolution: '720p', seed: 2002, images: [{ url: '/first.jpg', role: 'first_frame' }, { url: '/last.jpg', role: 'last_frame' }], videos: [], audios: [], generate_audio: true },
            expectedEffective: { duration: 8, n: 1, resolution: '720p', aspect: '16:9' },
            expectedRequest: { duration: 8, resolution: '720p', aspect: '16:9' },
        },
        {
            name: '真实视频参考',
            effective: { model: 'novai-cloud::seedance-2.0-mini', mode: '参考视频生视频', ratio: '16:9', res: '720p', dur: 10, sound: false, times: 1, images: [], videos: [{ url: '/ref.mp4', role: 'reference_video' }], audios: [] },
            request: { model: 'seedance-2.0-mini', mode: 'reference_video_to_video', duration: 10, aspect_ratio: '16:9', resolution: '720p', seed: 3003, images: [], videos: [{ url: '/ref.mp4', role: 'reference_video' }], audios: [], generate_audio: false },
            expectedEffective: { duration: 10, n: 1, resolution: '720p', aspect: '16:9' },
            expectedRequest: { duration: 10, resolution: '720p', aspect: '16:9' },
        },
    ];
    for (const s of samples) {
        eq(cq.quoteParamsOf(s.effective), s.expectedEffective, s.name + '：有效参数只保留契约字段');
        eq(cq.quoteParamsOf(s.request), s.expectedRequest, s.name + '：实际请求体映射到同一契约');
        const q1 = cq.quoteQueryOf('video', s.effective.model, s.effective);
        const q2 = cq.quoteQueryOf('video', s.request.model, s.request);
        eq(q1.kind, 'video', s.name + '：kind=video');
        eq(q1.model, 'seedance-2.0-mini', s.name + '：模型名归一');
        eq(q2.model, 'seedance-2.0-mini', s.name + '：请求体模型名归一');
        for (const key of Object.keys(q1)) ok(ALLOWED_QUERY_KEYS.has(key), s.name + '：查询不含非契约键 ' + key);
        for (const key of Object.keys(q2)) ok(ALLOWED_QUERY_KEYS.has(key), s.name + '：请求体查询不含非契约键 ' + key);
        for (const key of FORBIDDEN_QUERY_KEYS) {
            ok(!(key in q1) && !(key in q2), s.name + '：不得发送 ' + key);
        }
        for (const key of ['duration', 'resolution', 'aspect']) eq(q1[key], String(s.expectedEffective[key]), s.name + '：' + key + ' 与有效参数一致');
    }
}

console.log('[3] 音频开关 / 时长 / 分辨率变化与缓存键隔离');
{
    const baseParams = { mode: '首帧', ratio: '21:9', res: '480p', dur: 5, sound: false, times: 1, images: [{ url: '/f.jpg', role: 'first_frame' }], videos: [] };
    const k0 = cq.quoteCacheKeyOf('video', 'seedance-2.0-mini', baseParams);
    const kSound = cq.quoteCacheKeyOf('video', 'seedance-2.0-mini', { ...baseParams, sound: true });
    ok(k0 !== kSound, '音频开关不同 → 缓存键不同（报价就绪后不得复用旧开关的结果）');
    ok(cq.quoteCacheKeyOf('video', 'seedance-2.0-mini', { ...baseParams, dur: 10 }) !== k0, '时长变化 → 缓存键不同');
    ok(cq.quoteCacheKeyOf('video', 'seedance-2.0-mini', { ...baseParams, res: '720p' }) !== k0, '分辨率变化 → 缓存键不同');
    ok(cq.quoteCacheKeyOf('video', 'seedance-2.0-mini', { ...baseParams, mode: '文生视频', images: [] }) !== k0, '模式/输入集合变化 → 缓存键不同');
    ok(cq.quoteCacheKeyOf('video', 'seedance-2.0-pro', baseParams) !== k0, '模型变化 → 缓存键不同');
    eq(cq.quoteCacheKeyOf('video', 'seedance-2.0-mini', { ...baseParams, res: ' 480p ', dur: '5' }),
        cq.quoteCacheKeyOf('video', 'seedance-2.0-mini', baseParams), '空白与数字字符串规范化后同键');
    eq(cq.quoteQueryOf('video', 'seedance-2.0-mini', { ...baseParams, sound: true }),
        cq.quoteQueryOf('video', 'seedance-2.0-mini', baseParams), '报价契约无法表达音频开关：查询相同');
    const qA = cq.quoteQueryOf('video', 'seedance-2.0-mini', { ...baseParams, sound: true });
    const qB = cq.quoteQueryOf('video', 'seedance-2.0-mini', { ...baseParams, sound: false });
    eq(qA, qB, '音频开/关不发送 generate_audio/sound');
    eq(cq.quoteQueryOf('video', 'seedance-2.0-mini', { ...baseParams, dur: 10 }).duration, '10', '时长变化反映在查询');
    eq(cq.quoteQueryOf('video', 'seedance-2.0-mini', { ...baseParams, res: '720P' }).resolution, '720p', '分辨率变化并小写归一');
}

console.log('[4] creditsQuote：mock fetch、请求 URL、缓存命中/隔离');
{
    cq.clearCreditsQuoteCache();
    const calls = [];
    global.fetch = async (url) => { calls.push(String(url)); return fakeRes({ credits: 2 }); };
    const q1 = await cq.creditsQuote('text', 'novai-cloud::MiniMax-M4');
    eq(q1, 2, '文本模型报价返回 2');
    eq(calls.length, 1, '首次请求 1 次 fetch');
    const q2 = await cq.creditsQuote('text', 'MiniMax-M4');
    eq(q2, 2, '同模型（带/不带 provider 前缀）命中缓存');
    eq(calls.length, 1, '缓存命中不再 fetch');
    ok(calls[0] === '/api/cloud/quote?kind=text&model=MiniMax-M4', '文本报价 URL 与旧调用兼容: ' + calls[0]);

    const videoParams = { mode: '首帧', ratio: '21:9', res: '480p', dur: 5, sound: false, times: 1, images: [{ url: '/f.jpg' }], videos: [], generate_audio: false };
    cq.clearCreditsQuoteCache(); calls.length = 0;
    global.fetch = async (url) => { calls.push(String(url)); return fakeRes({ credits: 8 }); };
    await cq.creditsQuote('video', 'seedance-2.0-mini', videoParams);
    const parsed = new URL('http://x' + calls[0]).searchParams;
    eq(parsed.get('kind'), 'video', '视频报价 kind');
    eq(parsed.get('model'), 'seedance-2.0-mini', '视频报价 model');
    eq(parsed.get('duration'), '5', '视频报价 duration');
    eq(parsed.get('resolution'), '480p', '视频报价 resolution');
    eq(parsed.get('aspect'), '21:9', '视频报价 aspect');
    eq(parsed.get('n'), '1', '视频报价 times→n');
    for (const key of FORBIDDEN_QUERY_KEYS) ok(!parsed.has(key), '视频报价 URL 不含 ' + key);
    for (const key of parsed.keys()) ok(ALLOWED_QUERY_KEYS.has(key), '视频报价 URL 只含契约键: ' + key);
    await cq.creditsQuote('video', 'seedance-2.0-mini', videoParams);
    eq(calls.length, 1, '同有效参数二次调用命中缓存');
    await cq.creditsQuote('video', 'seedance-2.0-mini', { ...videoParams, sound: true });
    eq(calls.length, 2, '只切音频开关时缓存键不同会重新请求（查询相同）');
    eq(new URL('http://x' + calls[1]).searchParams.toString(), parsed.toString(), '重新请求的查询参数仍只含契约字段');
    await cq.creditsQuote('video', 'seedance-2.0-mini', { ...videoParams, dur: 10 });
    eq(calls.length, 3, '时长变化重新请求');
    ok(calls[2].includes('duration=10'), '时长变化 URL 带新 duration');
    await cq.creditsQuote('video', 'seedance-2.0-mini', { ...videoParams, res: '720p' });
    eq(calls.length, 4, '分辨率变化重新请求');
    ok(calls[3].includes('resolution=720p'), '分辨率变化 URL 带新 resolution');
    await cq.creditsQuote('video', 'seedance-2.0-mini', { ...videoParams, mode: '文生视频', images: [] });
    eq(calls.length, 5, '模式/输入变化即使查询相同也重新请求，不复用旧报价');
    await cq.creditsQuote('video', 'seedance-2.0-pro', videoParams);
    eq(calls.length, 6, '模型变化重新请求');
    cq.clearCreditsQuoteCache();
    await cq.creditsQuote('text', 'MiniMax-M4');
    eq(calls.length, 7, 'clearCreditsQuoteCache 后重新请求');
}

console.log('[5] 失败 / 404 / 5xx / 超时 / 异常响应：返回 null 且不污染缓存');
{
    const params = { mode: '首帧', ratio: '21:9', res: '480p', dur: 5, sound: false, times: 1 };
    async function runFailureCase(name, firstResponsePromise, retryCredits = 5) {
        cq.clearCreditsQuoteCache();
        let calls = 0;
        global.fetch = async () => {
            calls++;
            if (calls === 1) return firstResponsePromise();
            return fakeRes({ credits: retryCredits });
        };
        const first = await cq.creditsQuote('video', 'seedance-2.0-mini', params, { timeoutMs: 30 });
        eq(first, null, name + '：首次返回 null');
        const second = await cq.creditsQuote('video', 'seedance-2.0-mini', params, { timeoutMs: 30 });
        eq(second, retryCredits, name + '：失败不写缓存，重试能拿到新报价');
        eq(calls, 2, name + '：失败后确实重新 fetch');
    }
    await runFailureCase('404', async () => fakeRes({ detail: 'cloud_quote_unavailable' }, false, 404));
    await runFailureCase('500', async () => fakeRes({ detail: 'error' }, false, 500));
    await runFailureCase('200 但 credits 非正/非法', async () => fakeRes({ credits: 0 }));
    await runFailureCase('网络异常', async () => { throw new Error('network down'); });

    // 超时：fetch 永不 resolve，只监听 abort；Promise.race 必须也在 timeoutMs 后返回 null
    cq.clearCreditsQuoteCache();
    let timedFetch = 0; let aborted = false;
    global.fetch = (url, init) => {
        timedFetch++;
        if (timedFetch === 1) {
            return new Promise((_, reject) => {
                init.signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); });
            });
        }
        return Promise.resolve(fakeRes({ credits: 7 }));
    };
    const timed = await cq.creditsQuote('video', 'seedance-2.0-mini', params, { timeoutMs: 25 });
    eq(timed, null, '超时返回 null');
    ok(aborted, '超时时 AbortController 已 abort fetch');
    const afterTimeout = await cq.creditsQuote('video', 'seedance-2.0-mini', params, { timeoutMs: 25 });
    eq(afterTimeout, 7, '超时不缓存，之后重试成功');
    eq(timedFetch, 2, '超时后重试重新 fetch');

    // 忽略 abort 的挂起 fetch 也必须被 Promise.race 超时兜住
    cq.clearCreditsQuoteCache();
    let forever = 0;
    global.fetch = () => { forever++; return new Promise(() => {}); };
    const hung = await cq.creditsQuote('video', 'seedance-2.0-mini', params, { timeoutMs: 20 });
    eq(hung, null, 'fetch 不响应 abort 时仍按超时返回 null');
    eq(forever, 1, '挂起请求只发起一次');
}

console.log('[6] 乱序响应 / 同键合并 / clear 使在途旧响应作废');
{
    cq.clearCreditsQuoteCache();
    const pending = [];
    global.fetch = (url) => new Promise((resolve) => pending.push({ url: String(url), resolve }));
    const pSlow = cq.creditsQuote('video', 'model-a', { duration: 5, resolution: '480p' });
    const pFast = cq.creditsQuote('video', 'model-b', { duration: 5, resolution: '480p' });
    eq(pending.length, 2, '两个不同模型各自发请求');
    const idxB = pending.findIndex((x) => x.url.includes('model=model-b'));
    const idxA = pending.findIndex((x) => x.url.includes('model=model-a'));
    ok(idxA >= 0 && idxB >= 0, '请求 URL 带各自模型');
    pending[idxB].resolve(fakeRes({ credits: 5 }));
    eq(await pFast, 5, '后发先至的新模型报价先返回 5');
    pending[idxA].resolve(fakeRes({ credits: 3 }));
    eq(await pSlow, 3, '旧模型迟到响应返回 3，不覆盖新模型');
    let fetchCalls = 0;
    global.fetch = async () => { fetchCalls++; return fakeRes({ credits: 99 }); };
    eq(await cq.creditsQuote('video', 'model-b', { duration: 5, resolution: '480p' }), 5, 'model-b 缓存仍是 5');
    eq(await cq.creditsQuote('video', 'model-a', { duration: 5, resolution: '480p' }), 3, 'model-a 缓存是 3');
    eq(fetchCalls, 0, '乱序完成后两模型都命中各自缓存');

    // 同键并发只发一次 fetch，多个调用方共享结果
    cq.clearCreditsQuoteCache();
    let sameKeyFetch = 0;
    global.fetch = () => { sameKeyFetch++; return new Promise((resolve) => { setTimeout(() => resolve(fakeRes({ credits: 4 })), 10); }); };
    const [a, b] = await Promise.all([
        cq.creditsQuote('image', 'flux-3-image-klein', { resolution: '1K', n: 1 }),
        cq.creditsQuote('image', 'flux-3-image-klein', { resolution: '1K', n: 1 }),
    ]);
    eq([a, b], [4, 4], '同键并发共享同一报价');
    eq(sameKeyFetch, 1, '同键并发只发一次 fetch');

    // clear 时仍在途的响应不得写回缓存，旧调用返回 null
    cq.clearCreditsQuoteCache();
    let staleResolve;
    global.fetch = () => new Promise((resolve) => { staleResolve = resolve; });
    const stalePromise = cq.creditsQuote('video', 'seedance-2.0-mini', { duration: 5, resolution: '480p' });
    cq.clearCreditsQuoteCache();
    staleResolve(fakeRes({ credits: 6 }));
    eq(await stalePromise, null, 'clear 后在途旧响应作废并返回 null');
    let freshCalls = 0;
    global.fetch = async () => { freshCalls++; return fakeRes({ credits: 8 }); };
    eq(await cq.creditsQuote('video', 'seedance-2.0-mini', { duration: 5, resolution: '480p' }), 8, 'clear 后新请求拿到新价');
    eq(freshCalls, 1, '旧响应未写缓存，新请求确实 fetch');
}

console.log('[7] 不支持参数不发送且不改变查询（属性检查）');
{
    const effective = {
        model: 'novai-cloud::seedance-2.0-mini', mode: '参考视频生视频', ratio: '21:9', res: '480p', dur: 5, sound: true, times: 2,
        generate_audio: true, images: [{ url: '/first.jpg' }], videos: [{ url: '/ref.mp4' }], audios: ['/a.mp3'], seed: 42,
        multiShot: true, watermark: false, draft: true, draftTaskId: 't1', provider_id: 'novai-cloud', canvas_id: 'c1', node_id: 'n1',
        prompt: '不应进入报价查询的长提示词', prompt_length: 123,
    };
    const params = cq.quoteParamsOf(effective);
    eq(params, { duration: 5, n: 2, resolution: '480p', aspect: '21:9', prompt_length: 123 }, '只提取契约支持的参数');
    const q = cq.quoteQueryOf('video', effective.model, effective);
    for (const key of Object.keys(q)) ok(ALLOWED_QUERY_KEYS.has(key), '查询键在白名单内: ' + key);
    for (const key of FORBIDDEN_QUERY_KEYS) ok(!(key in q), '不发送不支持参数: ' + key);
    ok(!JSON.stringify(q).includes('prompt='), '不把长提示词本身塞进查询');
    eq(q.prompt_length, '123', 'prompt_length 是契约参数，保留');
    ok(q.aspect === '21:9' && !('aspect_ratio' in q), '客户端 aspect_ratio/ratio 统一成契约键 aspect');

    cq.clearCreditsQuoteCache();
    const seen = [];
    global.fetch = async (url) => { seen.push(String(url)); return fakeRes({ credits: 1 }); };
    await (async () => {
        await cq.creditsQuote('video', effective.model, effective);
        const parsed = new URL('http://x' + seen[0]).searchParams;
        for (const key of FORBIDDEN_QUERY_KEYS) ok(!parsed.has(key), '实际 fetch URL 不含 ' + key);
        ok(parsed.has('aspect') && !parsed.has('aspect_ratio'), '实际 URL 用契约键 aspect');
    })();
}
}
main().then(() => { console.log('[PASS] test_cloud_quote: ' + count + ' assertions'); }).catch((e) => { console.error('[FAIL] test_cloud_quote:', e); process.exit(1); });
