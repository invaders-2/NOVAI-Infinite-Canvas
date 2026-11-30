#!/usr/bin/env node
/*
 * 画布助手面板截图（手动跑，不进 tests/run-all.js）。
 *
 * 用途：给画布助手面板的视觉验收产出「画布 + 右侧面板」整屏图（1440×900，与
 * docs/助手界面原型-v2.html 同视角），产品页与原型各一套，亮/暗两套主题。
 *
 * 用法：
 *   node tests/agent_ui_shots.cjs
 *   node tests/agent_ui_shots.cjs --out /tmp/agent-ui-shots-baseline --theme both
 *   node tests/agent_ui_shots.cjs --product empty,slash --source product
 *   node tests/agent_ui_shots.cjs --product run,ask,done   # 等产品加完 debugAgentUi 再跑
 *
 * 参数（都有同名环境变量，见 DEFAULTS）：
 *   --out <dir>          输出目录，默认 /tmp/agent-ui-shots
 *   --url <url>          画布地址；不传就自己起一个验收后端（见下）
 *   --python <path>      起验收后端用的解释器，默认 python3
 *   --serve-timeout <ms> 等验收后端起来的上限，默认 90000
 *   --proto <file>       原型文件，默认 docs/助手界面原型-v2.html
 *   --theme <light|dark|both>
 *   --source <product|proto|both>
 *   --product <状态,…>   产品状态：run/ask/ask_done/done/slash/empty，默认 empty,slash
 *   --proto-states <状态,…>  原型状态，默认 run,ask,done,slash,empty
 *   --debug-param <名>   产品 debug 参数名，默认 debugAgentUi（拼到画布 URL 上）
 *   --keep-proto-bar     保留原型的状态切换条（默认隐藏，免得进交付图）
 *   --headed             有头模式（调试用）
 *   --timeout <ms>       单页导航超时，默认 60000
 *   --strict-product     产品状态缺证据时算失败（默认记为 pending-product 跳过）
 *
 * 产品页主题：画布在 NOVAI 宿主里固定跟随「软件主题」，主题偏好键
 * （novai-canvas-theme / canvas-next:ui.themePref）在这个页面不生效。最稳的是
 * 载入前写 localStorage 的 studio_theme + canvas_theme（canvas.html 首帧脚本和
 * canvas.js 的 NS()/applyShellTheme 都按它渲染），截前再核对 .cn-root[data-theme]，
 * 不符就点 #themeBtn 兜一次。novai-canvas-theme 也会一起写，仅为兼容非宿主场景。
 *
 * 原型页主题：原型自己把深浅色写在 .cn-root[data-theme]，直接把属性改成 light/dark，
 * 状态用 window.__show('run'|'ask'|'done'|'slash'|'empty')。
 *
 * 产品页 / 命令面板：点 #orb 开面板 → 点 #aiInput 打「/」，等 #pop [data-slash-palette]。
 * 运行中 / 问答 / 完成 / 空状态：走 ?debugAgentUi=<state>（产品侧的只读注入）。run / done
 * 截前会把消息视口 .ap2-viewport 滚到底、等 200ms，再核对滚到位且面板没动；证据不到就记
 * pending-product 跳过，不产出误导性的图。
 * 每个状态还会校验关键内容（agent 两行 / 预算卡 / 清单一行灰字 / 排队 / 停止键 / 问答选项 /
 * 完成行「用时 · 撤销」（不出现积分）/ 3 条建议 / 命令与技能 / 4 条建议），结果记进 manifest 的 checks。
 *
 * 验收后端：不传 --url 时，脚本自己起一个（python3 main.py，NOVAI_PORT 随机端口、
 * NOVAI_DATA_DIR 临时目录），并在它的数据目录里建好两条「我的技能」fixture
 * （Photoshop 一键去背 / 动作复刻换产品，/ 面板的技能断言靠它们），再建一张空画布给页面用。
 * 跑完关后端、删临时数据目录。注意：起 main.py 会把仓库里 static/*.html 的 ?v= 刷成当前值，
 * 所以只想截图、不想动工作树时请传 --url 连一个已在跑的后端。
 *
 * 收尾：每次跑用独立临时 user-data-dir（不复用 Chrome 配置），结束关浏览器并删除；
 * 日志写到 --log（默认 /tmp/agent-ui-shots.log），每张图的尺寸/像素统计/断言结果
 * 记进 <out>/manifest.json。
 */
'use strict';

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');

const { chromium } = (() => {
    try {
        return require('playwright');
    } catch (error) {
        console.error('找不到 playwright：' + error.message);
        process.exit(1);
    }
})();

const REPO = path.resolve(__dirname, '..');
const DEFAULTS = {
    out: process.env.AGENT_UI_OUT || '/tmp/agent-ui-shots',
    // 不传就自己起验收后端（见 startFixtureServer）；传了就连已跑着的那个
    url: process.env.AGENT_UI_URL || '',
    python: process.env.AGENT_UI_PYTHON || 'python3',
    serveTimeout: Number(process.env.AGENT_UI_SERVE_TIMEOUT || 90000),
    proto: process.env.AGENT_UI_PROTO || path.join(REPO, 'docs', '助手界面原型-v2.html'),
    theme: process.env.AGENT_UI_THEME || 'both',
    source: process.env.AGENT_UI_SOURCE || 'both',
    product: process.env.AGENT_UI_PRODUCT_STATES || 'empty,slash',
    protoStates: process.env.AGENT_UI_PROTO_STATES || 'run,ask,done,slash,empty',
    debugParam: process.env.AGENT_UI_DEBUG_PARAM || 'debugAgentUi',
    log: process.env.AGENT_UI_LOG || '/tmp/agent-ui-shots.log',
    chrome: process.env.AGENT_UI_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    timeout: Number(process.env.AGENT_UI_TIMEOUT || 60000),
};
const PRODUCT_STATES = ['run', 'ask', 'ask_done', 'done', 'slash', 'empty'];
const PROTO_STATES = ['run', 'ask', 'done', 'slash', 'empty'];
const VIEWPORT = { width: 1440, height: 900 };
const SLASH_SELECTOR = '#pop [data-slash-palette]';
const SEL = { root: '.cn-root', agent: '#agent', orb: '#orb', themeBtn: '#themeBtn', input: '#aiInput' };

let LOGGING_PATH = DEFAULTS.log;

function log(line) {
    const stamped = '[' + new Date().toISOString().slice(11, 19) + '] ' + line;
    console.log(stamped);
    try {
        fs.appendFileSync(LOGGING_PATH, stamped + '\n');
    } catch { /* 日志写不进不影响截图 */ }
}

const HELP = [
    '用法：node tests/agent_ui_shots.cjs [--out DIR] [--url URL] [--proto FILE]',
    '       [--theme light|dark|both] [--source product|proto|both]',
    '       [--product empty,slash,run,ask,ask_done,done] [--proto-states run,ask,done,slash,empty]',
    '       [--debug-param debugAgentUi] [--keep-proto-bar] [--headed] [--timeout MS]',
    '       [--strict-product] [--log FILE] [--python PATH] [--serve-timeout MS]',
    '不传 --url 时自己起验收后端（随机端口 + 临时 NOVAI_DATA_DIR + 两条技能 fixture + 一张空画布）。',
].join('\n');

function parseArgs(argv) {
    const opts = { ...DEFAULTS, keepProtoBar: false, headed: false, strictProduct: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const next = () => {
            const value = argv[++i];
            if (value == null) throw new Error(arg + ' 缺少取值');
            return value;
        };
        switch (arg) {
            case '--out': opts.out = next(); break;
            case '--url': opts.url = next(); break;
            case '--proto': opts.proto = next(); break;
            case '--theme': opts.theme = next(); break;
            case '--source': opts.source = next(); break;
            case '--product': opts.product = next(); break;
            case '--proto-states': opts.protoStates = next(); break;
            case '--debug-param': opts.debugParam = next(); break;
            case '--log': opts.log = next(); break;
            case '--chrome': opts.chrome = next(); break;
            case '--python': opts.python = next(); break;
            case '--serve-timeout': opts.serveTimeout = Number(next()); break;
            case '--timeout': opts.timeout = Number(next()); break;
            case '--keep-proto-bar': opts.keepProtoBar = true; break;
            case '--headed': opts.headed = true; break;
            case '--strict-product': opts.strictProduct = true; break;
            case '--help': case '-h': opts.help = true; break;
            default: throw new Error('未知参数：' + arg);
        }
    }
    return opts;
}

function csv(value, allowed, label) {
    const list = String(value).split(',').map((s) => s.trim()).filter(Boolean);
    if (list.includes('all')) return allowed.slice();
    for (const item of list) {
        if (!allowed.includes(item)) throw new Error(label + ' 不认识的状态：' + item + '（可选 ' + allowed.join('/') + '）');
    }
    return list;
}

function parseThemes(value) {
    if (value === 'both') return ['light', 'dark'];
    if (value === 'light' || value === 'dark') return [value];
    throw new Error('--theme 只支持 light / dark / both，收到：' + value);
}

function parseSources(value) {
    if (value === 'both') return ['product', 'proto'];
    if (value === 'product' || value === 'proto') return [value];
    throw new Error('--source 只支持 product / proto / both，收到：' + value);
}

function addDebugState(rawUrl, param, state) {
    const url = new URL(rawUrl);
    url.searchParams.set(param, state);
    return url.toString();
}

/** 验收后端自带的两条「我的技能」：/ 面板的技能断言靠它们，不依赖谁本机数据目录里装了什么 */
const FIXTURE_SKILLS = [
    { id: 'ps-cutout', name: 'Photoshop 一键去背', category: '图像处理', description: '把商品图去背景，导出透明 PNG' },
    { id: 'action-replace', name: '动作复刻换产品', category: '视频创作', description: '照参考视频的动作复刻到自家产品上' },
];

function freePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const port = server.address().port;
            server.close(() => resolve(port));
        });
    });
}

/** 字段照 server/skills/registry.py 的契约写；enabled=true、skill_type=mine 才会出现在 / 面板的技能组 */
function seedFixtureSkills(dataDir) {
    const dir = path.join(dataDir, 'data', 'skills');
    fs.mkdirSync(dir, { recursive: true });
    for (const skill of FIXTURE_SKILLS) {
        const row = {
            id: skill.id, kind: 'skill', name: skill.name, category: skill.category, icon: 'sparkle',
            description: skill.description, tags: [], input_schema: {}, deliverables: [],
            skill_prompt: '截图验收用的占位技能（tests/agent_ui_shots.cjs 自建 fixture）',
            enabled: true, available: true, skill_type: 'mine', source: 'mine',
        };
        fs.writeFileSync(path.join(dir, skill.id + '.json'), JSON.stringify(row, null, 2) + '\n');
    }
    return dir;
}

function tailFile(file, count = 8) {
    try {
        const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
        return lines.slice(-count).join('\n');
    } catch {
        return '';
    }
}

/**
 * 自己起一个验收后端：随机端口 + 临时 NOVAI_DATA_DIR + 两条技能 fixture + 一张空画布。
 * 不依赖任何本机数据目录，跑完 stop() 关进程并删临时目录。
 */
async function startFixtureServer(opts) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ui-shots-data-'));
    seedFixtureSkills(dataDir);
    const port = await freePort();
    const serverLog = path.join(dataDir, 'server.log');
    const out = fs.openSync(serverLog, 'a');
    const child = spawn(opts.python, ['main.py'], {
        cwd: REPO,
        env: { ...process.env, NOVAI_PORT: String(port), NOVAI_DATA_DIR: dataDir },
        stdio: ['ignore', out, out],
    });
    const base = 'http://127.0.0.1:' + port;
    const deadline = Date.now() + Math.max(5000, opts.serveTimeout);
    let lastError = '等待超时';
    while (Date.now() < deadline) {
        if (child.exitCode !== null) { lastError = '进程已退出（exit ' + child.exitCode + '）'; break; }
        try {
            const res = await fetch(base + '/api/canvases');
            if (res.ok) { lastError = ''; break; }
            lastError = 'HTTP ' + res.status;
        } catch (error) {
            lastError = String((error && error.message) || error);
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (lastError) {
        child.kill('SIGKILL');
        throw new Error('验收后端起不来（' + lastError + '），日志 ' + serverLog + '：\n' + tailFile(serverLog));
    }
    const created = await fetch(base + '/api/canvases', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '消息区截图验收' }),
    });
    const payload = await created.json().catch(() => null);
    const canvasId = (payload && ((payload.canvas && payload.canvas.id) || payload.id)) || '';
    if (!canvasId) throw new Error('验收后端没建出画布：' + JSON.stringify(payload).slice(0, 200));
    const url = base + '/static/canvas.html?canvas=' + encodeURIComponent(canvasId);
    log('fixture 后端：' + base + ' 数据目录 ' + dataDir + ' 画布 ' + canvasId);
    return {
        url,
        port,
        dataDir,
        canvasId,
        skills: FIXTURE_SKILLS.map((skill) => skill.name),
        async stop() {
            if (child.exitCode === null) {
                child.kill('SIGTERM');
                await new Promise((resolve) => {
                    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } resolve(); }, 3000);
                    child.once('exit', () => { clearTimeout(timer); resolve(); });
                });
            }
            try { fs.closeSync(out); } catch { /* 已关 */ }
            fs.rmSync(dataDir, { recursive: true, force: true });
        },
    };
}

/**
 * 画布产物（static/novai-canvas/canvas.js）的身份：产品改完会重新构建。
 * 同一轮截图里产物变过，亮/暗两套就不是同一个版本，得让调用方知道。
 */
function bundleInfo() {
    const file = path.join(REPO, 'static', 'novai-canvas', 'canvas.js');
    try {
        const stat = fs.statSync(file);
        return { file, size: stat.size, mtime: stat.mtime.toISOString() };
    } catch {
        return { file, missing: true };
    }
}

function sameBundle(a, b) {
    return a && b && a.size === b.size && a.mtime === b.mtime && !a.missing && !b.missing;
}

/** 从 PNG 里解出像素统计，用来判断「不是白屏」——退回不支持的格式就返回 null。 */
function pngStats(buffer) {
    if (buffer.length < 8 || buffer.readUInt32BE(0) !== 0x89504e47) return null;
    let offset = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    let interlace = 0;
    const idat = [];
    while (offset + 8 <= buffer.length) {
        const length = buffer.readUInt32BE(offset);
        const type = buffer.toString('ascii', offset + 4, offset + 8);
        const body = buffer.subarray(offset + 8, offset + 8 + length);
        if (type === 'IHDR') {
            width = body.readUInt32BE(0);
            height = body.readUInt32BE(4);
            bitDepth = body[8];
            colorType = body[9];
            interlace = body[12];
        } else if (type === 'IDAT') {
            idat.push(body);
        } else if (type === 'IEND') {
            break;
        }
        offset += 12 + length;
    }
    if (bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) return null;
    const channels = colorType === 6 ? 4 : 3;
    const raw = zlib.inflateSync(Buffer.concat(idat));
    const stride = width * channels;
    const pixels = Buffer.alloc(stride * height);
    let prev = Buffer.alloc(stride);
    for (let y = 0; y < height; y++) {
        const filter = raw[y * (stride + 1)];
        const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
        const cur = pixels.subarray(y * stride, (y + 1) * stride);
        for (let x = 0; x < stride; x++) {
            const a = x >= channels ? cur[x - channels] : 0;
            const b = prev[x];
            const c = x >= channels ? prev[x - channels] : 0;
            let value = line[x];
            if (filter === 1) value = (value + a) & 255;
            else if (filter === 2) value = (value + b) & 255;
            else if (filter === 3) value = (value + ((a + b) >> 1)) & 255;
            else if (filter === 4) {
                const p = a + b - c;
                const pa = Math.abs(p - a);
                const pb = Math.abs(p - b);
                const pc = Math.abs(p - c);
                value = (value + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
            } else if (filter !== 0) return null;
            cur[x] = value;
        }
        prev = cur;
    }
    const colors = new Set();
    let lumaSum = 0;
    let white = 0;
    let count = 0;
    for (let y = 0; y < height; y += 3) {
        for (let x = 0; x < width; x += 3) {
            const i = y * stride + x * channels;
            const r = pixels[i];
            const g = pixels[i + 1];
            const b = pixels[i + 2];
            lumaSum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
            if (r > 250 && g > 250 && b > 250) white++;
            count++;
            if (colors.size < 120000) colors.add((r << 16) | (g << 8) | b);
        }
    }
    return {
        width,
        height,
        uniqueColors: colors.size,
        meanLuma: Math.round((lumaSum / count) * 10) / 10,
        nearWhiteFrac: Math.round((white / count) * 1000) / 1000,
    };
}

async function settle(page, waitMs) {
    await page.evaluate(async () => {
        try { await document.fonts?.ready; } catch { /* 忽略 */ }
        await Promise.all([...document.images].map((img) => (img.complete
            ? null
            : new Promise((resolve) => {
                img.addEventListener('load', resolve, { once: true });
                img.addEventListener('error', resolve, { once: true });
            }))));
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await page.waitForTimeout(waitMs);
}

async function capture(page, outDir, source, state, theme, extraProblems) {
    const file = path.join(outDir, source + '-' + state + '-' + theme + '.png');
    const buffer = await page.screenshot({ path: file, animations: 'disabled', caret: 'hide' });
    const stats = pngStats(buffer);
    const problems = extraProblems.slice();
    if (!stats) problems.push('截图不是可解析的 PNG（8bit RGB/RGBA）');
    else {
        if (stats.width !== VIEWPORT.width || stats.height !== VIEWPORT.height) {
            problems.push('尺寸 ' + stats.width + '×' + stats.height + '，期望 ' + VIEWPORT.width + '×' + VIEWPORT.height);
        }
        if (stats.uniqueColors < 300) problems.push('颜色种类只有 ' + stats.uniqueColors + '，疑似白屏/纯色');
        if (stats.nearWhiteFrac > 0.985) problems.push('近白像素占 ' + (stats.nearWhiteFrac * 100) + '%，疑似白屏');
    }
    return {
        file,
        source,
        state,
        theme,
        bytes: buffer.length,
        stats,
        problems,
        status: problems.length ? 'failed' : 'ok',
    };
}

function assertProduct(dom, state, theme) {
    const problems = [];
    if (dom.theme !== theme) problems.push('主题不符：期望 ' + theme + '，实际 ' + dom.theme);
    if (dom.agentClosed) problems.push('右侧面板处于关闭状态');
    if (!dom.agentRect || dom.agentRect.width < 300) problems.push('面板不可见或宽度异常');
    if (dom.agentRect && (dom.agentRect.right > dom.inner.width + 2 || dom.agentRect.bottom > dom.inner.height + 2)) {
        problems.push('面板超出视口');
    }
    if (state === 'empty') {
        if (dom.msgCount > 0) problems.push('画布已有 ' + dom.msgCount + ' 条消息，不是空对话');
        if (!dom.hiVisible) problems.push('空状态首屏（Hi…）没出现');
    }
    if (state === 'slash') {
        if (!dom.slashOpen) problems.push('/ 命令面板未打开');
        if (dom.slashItems < 1) problems.push('/ 面板里没有条目');
    }
    if (state === 'run' && !dom.busy) problems.push('运行中状态没有 data-busy 证据');
    if (state === 'ask' && !dom.qaCard) problems.push('问答状态没有问答卡');
    if (state === 'done' && (dom.msgCount === 0 || dom.busy)) problems.push('完成状态没有消息或仍在运行');
    if (state === 'ask_done' && !dom.qaCard) problems.push('问答结束态没有问答卡');
    return problems;
}

function collectProductDom(page) {
    return page.evaluate(() => {
        const slashSelector = '#pop [data-slash-palette]';
        const value = (el) => (el ? (el.textContent || '').replace(/\s+/g, ' ').trim() : '');
        const root = document.querySelector('.cn-root');
        const agent = document.getElementById('agent');
        const rect = agent ? agent.getBoundingClientRect() : null;
        const hi = document.querySelector('#agent .ap2-hi');
        const hiRect = hi ? hi.getBoundingClientRect() : null;
        const style = root ? getComputedStyle(root) : null;
        return {
            theme: root ? root.getAttribute('data-theme') : null,
            background: style ? style.backgroundColor : null,
            htmlDark: document.documentElement.classList.contains('dark'),
            shellTheme: document.documentElement.dataset.shellTheme || null,
            agentClosed: !!agent && agent.classList.contains('closed'),
            agentRect: rect ? {
                x: Math.round(rect.x), y: Math.round(rect.y),
                width: Math.round(rect.width), height: Math.round(rect.height),
                right: Math.round(rect.right), bottom: Math.round(rect.bottom),
            } : null,
            msgCount: document.querySelectorAll('#agent .ap2-item[data-msg-id]').length,
            busy: !!agent && agent.getAttribute('data-busy') === '1',
            qaCard: !!document.querySelector('#agent .qa-questionnaire, #agent .qa-badge'),
            hiVisible: !!hiRect && hiRect.width > 100 && hiRect.height > 20,
            slashOpen: !!document.querySelector(slashSelector),
            slashItems: document.querySelectorAll(slashSelector + ' .mi, ' + slashSelector + ' button').length,
            agentHasWorkerWord: /工人/.test(value(agent)),
            workers: {
                count: document.querySelectorAll('#agent .ap2-subagent').length,
                names: [...document.querySelectorAll('#agent .ap2-subagent-name')].map(value),
                lines: [...document.querySelectorAll('#agent .ap2-subagent-line')].map(value),
                states: [...document.querySelectorAll('#agent .ap2-subagent-state')].map(value),
            },
            budget: { count: document.querySelectorAll('#agent .ap2-budget').length, text: value(document.querySelector('#agent .ap2-budget')) },
            checklist: {
                count: document.querySelectorAll('#agent .checklist-bar').length,
                text: value(document.querySelector('#agent .checklist-bar')),
                head: value(document.querySelector('#agent .checklist-bar-count')),
                hint: value(document.querySelector('#agent .checklist-bar-hint')),
                hasTitle: !!document.querySelector('#agent .checklist-bar-title'),
            },
            queue: {
                present: !!document.querySelector('#agent #aQueue'),
                lead: value(document.querySelector('#agent #aQueue .ap2-queue-lead')),
                text: value(document.querySelector('#agent #aQueue .ap2-queue-text')),
                rows: document.querySelectorAll('#agent #aQueue .ap2-queue-row').length,
            },
            stop: (() => {
                const button = document.querySelector('#agent #aSend');
                return { present: !!button, busy: !!button && button.classList.contains('busy'), title: button ? (button.getAttribute('title') || '') : '' };
            })(),
            qaOptions: [...document.querySelectorAll('#agent [data-qa-option]')].map(value),
            qaDescs: [...document.querySelectorAll('#agent .ap2-qa-opt-d')].map(value),
            qaOther: (() => {
                const input = document.querySelector('#agent input.ap2-qa-other');
                return { present: !!input, placeholder: input ? (input.getAttribute('placeholder') || '') : '' };
            })(),
            hasLegacyQaHint: /或者直接在下面打字/.test(document.getElementById('agent')?.textContent || ''),
            done: {
                text: value(document.querySelector('#agent .ap2-done')),
                link: value(document.querySelector('#agent .ap2-done-link')),
                linkTitle: (() => { const el = document.querySelector('#agent .ap2-done-link'); return el ? (el.getAttribute('title') || '') : ''; })(),
                attr: (() => { const el = document.querySelector('#agent .ap2-done'); return el ? (el.getAttribute('data-done') || '') : null; })(),
                qaRow: !!document.querySelector('#agent .ap2-done[data-done="qa"] .ap2-done-link'),
            },
            suggestTitle: value(document.querySelector('#agent [data-suggestions] .ap2-sugs-hd')),
            suggestions: [...document.querySelectorAll('#agent [data-suggestions] .ap2-sug-text')].map(value),
            emptySuggestions: [...document.querySelectorAll('#agent .ap2-sug')].map(value),
            flow: {
                budgetInViewport: !!document.querySelector('.ap2-viewport .ap2-budget, .ap2-viewport .ap2-budget-row'),
                budgetInComposer: !!document.querySelector('.ap2-composer .ap2-budget, .ap2-composer-float .ap2-budget, #aiBox .ap2-budget'),
                budgetParents: (() => {
                    const budget = document.querySelector('#agent .ap2-budget');
                    if (!budget) return [];
                    const chain = [];
                    let node = budget.parentElement;
                    while (node && node.id !== 'agent' && chain.length < 5) {
                        chain.push((node.id ? '#' + node.id : '') + '.' + String(node.className || '').split(' ').slice(0, 3).join('.'));
                        node = node.parentElement;
                    }
                    return chain;
                })(),
                aboveInput: (() => {
                    const box = document.getElementById('aiBox');
                    if (!box) return [];
                    const blocks = [];
                    let node = box.previousElementSibling;
                    while (node && blocks.length < 6) {
                        blocks.unshift({ cls: String(node.className || '').slice(0, 48), text: value(node).slice(0, 32) });
                        node = node.previousElementSibling;
                    }
                    return blocks;
                })(),
                composerFloat: [...document.querySelectorAll('#agent .ap2-composer-float > *')].map((el) => String(el.className || '').slice(0, 48)),
            },
            paletteText: value(document.querySelector(slashSelector)),
            slashLayout: (() => {
                const pop = document.getElementById('pop');
                const palette = document.querySelector(slashSelector);
                if (!pop || !palette) return null;
                const rectOf = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height), right: Math.round(r.right), bottom: Math.round(r.bottom) }; };
                const list = palette.querySelector('.ap2-mp-list');
                const foot = palette.querySelector('.ap2-slash-foot');
                const skillRows = [...palette.querySelectorAll('.ap2-mp-item')]
                    .filter((el) => /Photoshop 一键去背|动作复刻换产品/.test(el.textContent || ''));
                const popRect = rectOf(pop);
                const paletteRect = rectOf(palette);
                const listRect = list ? rectOf(list) : null;
                const footRect = foot ? rectOf(foot) : null;
                return {
                    popRect, paletteRect, listRect, footRect,
                    footText: value(foot),
                    skillRects: skillRows.map(rectOf),
                    paletteClipped: paletteRect.bottom > popRect.bottom + 1 || paletteRect.right > popRect.right + 1,
                    footFullyVisible: !!footRect && footRect.top >= popRect.y - 1 && footRect.bottom <= popRect.bottom + 1 && footRect.bottom <= innerHeight,
                    skillsFullyVisible: !!listRect && skillRows.length === 2 && skillRows.every((el) => {
                        const r = el.getBoundingClientRect();
                        return r.top >= listRect.y - 1 && r.bottom <= listRect.y + listRect.height + 1;
                    }),
                    paletteInsideViewport: paletteRect.bottom <= innerHeight && paletteRect.right <= innerWidth,
                };
            })(),
            draft: (document.getElementById('aiInput') || {}).textContent || '',
            inner: { width: innerWidth, height: innerHeight },
        };
    });
}

/**
 * 每个状态必须看得见的关键内容（Boss 逐条列的验收点）。
 * 只做正向校验：缺一个就记失败，不会因为文案微调就误判。
 */
function stateChecks(dom, state) {
    const checks = [];
    const add = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: detail == null ? '' : String(detail).slice(0, 120) });
    if (state === 'run') {
        add('agent 两行', dom.workers.count === 2, dom.workers.count);
        add('agent 名字是「agent N」', dom.workers.names.length === 2 && dom.workers.names.every((name, index) => name === 'agent ' + (index + 1)), dom.workers.names.join(' / '));
        add('不出现「工人」', dom.agentHasWorkerWord === false, 'agentHasWorkerWord=' + dom.agentHasWorkerWord);
        add('agent 文案', dom.workers.lines.length === 2 && dom.workers.lines.every(Boolean), dom.workers.lines.join(' / '));
        add('预算确认卡', dom.budget.count === 1 && /还要再出 6 张图/.test(dom.budget.text) && !/积分/.test(dom.budget.text), dom.budget.text);
        add('任务清单一整行灰字', dom.checklist.count >= 1 && /^第 \d+\/\d+ 步$/.test(dom.checklist.head) && !!dom.checklist.hint && dom.checklist.hasTitle === false,
            dom.checklist.head + ' · ' + dom.checklist.hint);
        add('排队行', dom.queue.present && /排队 1 条/.test(dom.queue.lead) && !!dom.queue.text, dom.queue.lead + dom.queue.text);
        add('停止键', dom.stop.present && dom.stop.busy && /停止/.test(dom.stop.title), dom.stop.title);
        add('预算卡在消息流内', dom.flow.budgetInViewport && !dom.flow.budgetInComposer,
            'inViewport=' + dom.flow.budgetInViewport + ' inComposer=' + dom.flow.budgetInComposer + ' parents=' + JSON.stringify(dom.flow.budgetParents));
        const above = dom.flow.aboveInput || [];
        const aboveHasChecklist = above.some((block) => /checklist-bar/.test(block.cls));
        const aboveHasQueue = above.some((block) => /ap2-queue/.test(block.cls));
        const aboveHasBudget = above.some((block) => /budget|ap2-confirm/.test(block.cls));
        add('输入框上方只有清单+排队', aboveHasChecklist && aboveHasQueue && !aboveHasBudget && !dom.flow.budgetInComposer,
            JSON.stringify(above));
        add('消息区滚到底', !!dom.scroll && dom.scroll.scrolled && dom.scroll.atBottom, dom.scroll ? JSON.stringify(dom.scroll) : '没有滚动信息');
    }
    if (state === 'ask') {
        add('问答 3 个选项', dom.qaOptions.length === 3, dom.qaOptions.join(' | '));
        add('选项小字', dom.qaDescs.length === 3 && dom.qaDescs.every(Boolean), dom.qaDescs.join(' | '));
        add('其他（可不填）输入框', dom.qaOther.present && /其他（可不填）/.test(dom.qaOther.placeholder), dom.qaOther.placeholder);
        add('无「或者直接在下面打字」', dom.hasLegacyQaHint === false, 'hasLegacyQaHint=' + dom.hasLegacyQaHint);
    }
    if (state === 'ask_done') {
        add('问答卡仍在', dom.qaCard, dom.qaCard ? '有' : '无');
        add('撤销入口', dom.done.link === '撤销' && dom.done.linkTitle === '撤销这次的全部改动', dom.done.link + ' / title=' + dom.done.linkTitle);
        add('撤销行独立于完成行', dom.done.qaRow === true && dom.done.attr === 'qa', 'data-done=' + dom.done.attr);
        add('消息区滚到底', !dom.scroll || !dom.scroll.overflow || (dom.scroll.scrolled && dom.scroll.atBottom), dom.scroll ? JSON.stringify(dom.scroll) : '没有滚动信息');
    }
    if (state === 'done') {
        add('用时', /^用时 \d+ 分 \d+ 秒/.test(dom.done.text), dom.done.text);
        add('完成行没有积分', !/积分/.test(dom.done.text), dom.done.text);
        add('撤销入口', dom.done.link === '撤销' && dom.done.linkTitle === '撤销这次的全部改动', dom.done.link + ' / title=' + dom.done.linkTitle);
        add('下一步建议标题', /下一步建议/.test(dom.suggestTitle), dom.suggestTitle);
        add('3 条纯文字建议', dom.suggestions.length === 3, dom.suggestions.join(' | '));
        add('消息区滚到底', !dom.scroll || !dom.scroll.overflow || (dom.scroll.scrolled && dom.scroll.atBottom), dom.scroll ? JSON.stringify(dom.scroll) : '没有滚动信息');
    }
    if (state === 'slash') {
        const names = ['解析分镜', '做主图', '详情页', '整理画布', '清空上下文'];
        add('5 条命令', names.every((name) => dom.paletteText.includes(name)), names.join('/'));
        const skills = ['Photoshop 一键去背', '动作复刻换产品'];
        add('2 个已启用技能', skills.every((name) => dom.paletteText.includes(name)), skills.join('/'));
        const layout = dom.slashLayout || {};
        add('底部联网行可见', /联网搜索/.test(layout.footText || '') && /↑↓/.test(layout.footText || '') && /Esc/.test(layout.footText || '') && layout.footFullyVisible === true,
            (layout.footText || '') + ' footRect=' + JSON.stringify(layout.footRect));
        add('弹出面板纵向没被裁', !!layout.paletteRect && !!layout.popRect && layout.paletteRect.bottom <= layout.popRect.bottom + 1 && layout.paletteRect.bottom <= dom.inner.height,
            'pop=' + JSON.stringify(layout.popRect) + ' palette=' + JSON.stringify(layout.paletteRect));
    }
    if (state === 'empty') {
        add('4 条建议', dom.emptySuggestions.length === 4, dom.emptySuggestions.join(' | '));
    }
    return checks;
}

/**
 * 布局上的残留问题（不影响上面「关键内容在不在」的判定，单独记进 manifest 的 warnings）：
 * 例如 / 面板比 #pop 宽、技能组最后一行被列表内滚动裁掉一截。
 */
function stateWarnings(dom, state) {
    const warnings = [];
    if (state !== 'slash' || !dom.slashLayout) return warnings;
    const layout = dom.slashLayout;
    const pop = layout.popRect;
    const palette = layout.paletteRect;
    if (pop && palette && (palette.right > pop.right + 1 || palette.width > pop.width + 1)) {
        warnings.push('/ 面板 ' + palette.width + '×' + palette.height + ' 比 #pop ' + pop.width + '×' + pop.height
            + ' 宽，右侧说明被 pop 裁掉 ' + Math.max(0, palette.right - pop.right) + 'px');
    }
    if (layout.skillsFullyVisible !== true && layout.listRect && layout.skillRects && layout.skillRects.length === 2) {
        const row = layout.skillRects[1];
        const hidden = Math.max(0, row.bottom - (layout.listRect.bottom || layout.listRect.y + layout.listRect.height));
        warnings.push('技能组第二行被列表裁掉 ' + hidden + 'px（列表可视 ' + layout.listRect.height + '，内容 ' + (layout.listRect.height + hidden) + '）');
    }
    return warnings;
}

/** run / done：把消息视口滚到底，等 200ms 再看有没有滚到位、面板有没有跟着动 */
async function scrollMessagesToBottom(page) {
    const before = await page.evaluate(() => {
        const viewport = document.querySelector('.ap2-viewport') || document.getElementById('aScroll');
        const panel = document.getElementById('agent');
        const rectOf = (el) => (el ? {
            x: Math.round(el.getBoundingClientRect().x), y: Math.round(el.getBoundingClientRect().y),
            width: Math.round(el.getBoundingClientRect().width), height: Math.round(el.getBoundingClientRect().height),
        } : null);
        if (!viewport) return { found: false, panelBefore: rectOf(panel) };
        const scrollHeight = viewport.scrollHeight;
        const clientHeight = viewport.clientHeight;
        const overflow = scrollHeight > clientHeight + 1;
        const scrollTopBefore = Math.round(viewport.scrollTop);
        viewport.scrollTop = scrollHeight;
        return { found: true, overflow, scrollTopBefore, scrollHeight, clientHeight, panelBefore: rectOf(panel) };
    });
    await page.waitForTimeout(200);
    const after = await page.evaluate(() => {
        const viewport = document.querySelector('.ap2-viewport') || document.getElementById('aScroll');
        const panel = document.getElementById('agent');
        const rectOf = (el) => (el ? {
            x: Math.round(el.getBoundingClientRect().x), y: Math.round(el.getBoundingClientRect().y),
            width: Math.round(el.getBoundingClientRect().width), height: Math.round(el.getBoundingClientRect().height),
        } : null);
        if (!viewport) return { panelAfter: rectOf(panel) };
        return {
            scrollTop: Math.round(viewport.scrollTop),
            scrollHeight: viewport.scrollHeight,
            clientHeight: viewport.clientHeight,
            atBottom: viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 2,
            panelAfter: rectOf(panel),
        };
    });
    const moved = JSON.stringify(before.panelBefore) !== JSON.stringify(after.panelAfter);
    return {
        ...before,
        ...after,
        scrolled: !!after.scrollTop && after.scrollTop > 0,
        panelMoved: moved,
        atBottom: after.atBottom === true,
    };
}

function productEvidence(dom, state) {
    switch (state) {
        case 'empty': return dom.msgCount === 0 && dom.hiVisible;
        case 'slash': return dom.slashOpen;
        case 'run': return dom.busy;
        case 'ask': return dom.msgCount > 0 && dom.qaCard;
        case 'ask_done': return dom.msgCount > 0 && dom.qaCard;
        case 'done': return dom.msgCount > 0 && !dom.busy;
        default: return false;
    }
}

/** ask_done 的撤销入口挂的是 debug 数据：点一下必须只弹提示、不发 /api/agent/undo
 *  （真发就撤到别的画布去了）。截图之后再点，免得提示条混进交付图。 */
async function checkDebugUndoClick(page) {
    const posts = [];
    const listener = (request) => {
        if (request.method() === 'POST' && request.url().includes('/api/agent/undo')) posts.push(request.url());
    };
    page.on('request', listener);
    let text = '';
    let error = '';
    try {
        await page.locator('#agent .ap2-done[data-done="qa"] .ap2-done-link').click({ timeout: 5000 });
        await page.waitForTimeout(700);
        text = await page.evaluate(() => document.body.innerText || '');
    } catch (err) {
        error = err.message;
    } finally {
        page.off('request', listener);
    }
    const toast = /调试数据不执行撤销/.test(text);
    return {
        name: 'debug 撤销不真发',
        ok: !error && posts.length === 0 && toast,
        detail: 'posts=' + posts.length + ' toast=' + (toast ? '有' : '无') + (error ? ' error=' + error : ''),
    };
}

async function waitPaletteStable(page, timeoutMs = 6000) {
    const started = Date.now();
    let signature = '';
    let since = 0;
    while (Date.now() - started < timeoutMs) {
        const current = await page.evaluate(() => {
            const palette = document.querySelector('#pop [data-slash-palette]');
            if (!palette) return '';
            const rect = palette.getBoundingClientRect();
            return [Math.round(rect.height), palette.querySelectorAll('.mi, button').length,
                (palette.textContent || '').length].join('|');
        });
        if (current && current === signature) {
            if (Date.now() - since >= 600) return true;
        } else {
            signature = current;
            since = Date.now();
        }
        await page.waitForTimeout(150);
    }
    return false;
}

async function openAgentPanel(page) {
    if (!(await page.locator('#agent.closed').count())) return 'already-open';
    const orb = page.locator('#orb');
    await orb.waitFor({ state: 'attached', timeout: 15000 });
    try {
        await orb.click({ force: true, timeout: 5000 });
    } catch { /* 球被提示气泡盖住时退回 DOM click */ }
    const opened = await page.waitForFunction(
        () => !document.getElementById('agent')?.classList.contains('closed'),
        null,
        { timeout: 4000 },
    ).then(() => true, () => false);
    if (opened) return 'click #orb';
    await page.evaluate(() => document.getElementById('orb')?.click());
    await page.waitForFunction(
        () => !document.getElementById('agent')?.classList.contains('closed'),
        null,
        { timeout: 8000 },
    );
    return 'dom click #orb';
}

async function ensureProductTheme(page, theme) {
    const read = () => page.evaluate(() => {
        const root = document.querySelector('.cn-root');
        return root ? root.getAttribute('data-theme') : null;
    });
    if (await read() === theme) return;
    if (await page.locator(SEL.themeBtn).count()) {
        await page.locator(SEL.themeBtn).click();
        await page.waitForTimeout(600);
    }
    const after = await read();
    if (after !== theme) throw new Error('主题切不过去：期望 ' + theme + '，实际 ' + after);
}

function newPersistentContext(opts, theme) {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ui-shots-'));
    return chromium.launchPersistentContext(userDataDir, {
        executablePath: opts.chrome,
        headless: !opts.headed,
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        colorScheme: theme,
        locale: 'zh-CN',
        timezoneId: 'Asia/Shanghai',
    }).then((context) => ({ context, userDataDir }));
}

async function runProductStates(context, opts, theme, states, records) {
    for (const state of states) {
        const page = await context.newPage();
        const pageErrors = [];
        page.on('pageerror', (error) => pageErrors.push(String(error)));
        try {
            const url = addDebugState(opts.url, opts.debugParam, state);
            log('product/' + state + '/' + theme + ' → ' + url);
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: opts.timeout });
            await page.waitForSelector(SEL.root, { timeout: 30000 });
            await settle(page, 1500);
            await ensureProductTheme(page, theme);
            const openedVia = await openAgentPanel(page);
            log('panel open: ' + openedVia);
            await settle(page, 500);

            if (state === 'slash') {
                // 输入框在消息区里，有时正跟着滚动/入场动画，点击会等不到稳定：退回 DOM 聚焦
                await page.locator(SEL.input).click({ timeout: 8000 }).catch(async () => {
                    await page.evaluate(() => document.getElementById('aiInput')?.focus());
                });
                await page.keyboard.type('/');
                const palette = await page.waitForSelector(SLASH_SELECTOR, { timeout: 8000 }).then(() => true, () => false);
                if (!palette) log('product/slash/' + theme + '：等不到 / 面板（' + SLASH_SELECTOR + '）');
                // 面板里的命令 / 技能是异步出来的：内容稳定 600ms 再截，否则会拍到只有插件的中间态
                const stable = await waitPaletteStable(page);
                if (!stable) log('product/slash/' + theme + '：/ 面板内容 6 秒内没稳定下来');
                await settle(page, 400);
            }

            let scrollInfo = null;
            if (state === 'run' || state === 'done' || state === 'ask_done') {
                scrollInfo = await scrollMessagesToBottom(page);
                if (!scrollInfo.found) log('product/' + state + '/' + theme + '：找不到消息滚动容器');
                else log('scroll ' + state + '/' + theme + ' overflow=' + scrollInfo.overflow + ' scrollTop=' + scrollInfo.scrollTop
                    + '/' + (scrollInfo.scrollHeight - scrollInfo.clientHeight) + ' atBottom=' + scrollInfo.atBottom
                    + ' panelMoved=' + scrollInfo.panelMoved);
            }

            const dom = await collectProductDom(page);
            dom.openedVia = openedVia;
            dom.scroll = scrollInfo;
            if (!productEvidence(dom, state)) {
                const reason = '产品侧没有 ' + opts.debugParam + '=' + state + ' 的注入结果（缺 debug 数据），未截图';
                log('SKIP product/' + state + '/' + theme + '：' + reason);
                records.push({ source: 'product', state, theme, status: 'pending-product', reason, dom });
                if (opts.strictProduct) throw new Error('product/' + state + '/' + theme + '：' + reason);
                continue;
            }
            const checks = stateChecks(dom, state);
            const problems = assertProduct(dom, state, theme);
            for (const check of checks) {
                if (!check.ok) problems.push('关键内容缺失：' + check.name + (check.detail ? '（' + check.detail + '）' : ''));
            }
            if (scrollInfo && scrollInfo.panelMoved) problems.push('滚动后右侧面板位置变了');
            if (pageErrors.length) problems.push('页面报错：' + pageErrors.slice(0, 3).join(' | '));
            const warnings = stateWarnings(dom, state);
            if (warnings.length) log('WARN 布局 ' + state + '/' + theme + '：' + warnings.join('；'));
            const record = await capture(page, opts.out, 'product', state, theme, problems);
            record.dom = dom;
            record.checks = checks;
            record.warnings = warnings;
            if (state === 'ask_done') {
                const click = await checkDebugUndoClick(page);
                record.checks.push(click);
                if (!click.ok) {
                    record.problems.push('关键内容缺失：' + click.name + '（' + click.detail + '）');
                    record.status = 'failed';
                }
                record.log = 'debug click → ' + click.detail;
            }
            records.push(record);
            log('SHOT ' + path.basename(record.file) + ' ' + record.stats.width + '×' + record.stats.height
                + ' ' + record.bytes + 'B colors=' + record.stats.uniqueColors
                + ' luma=' + record.stats.meanLuma + ' theme=' + dom.theme
                + (record.problems.length ? ' PROBLEMS: ' + record.problems.join('; ') : ' ok'));
        } finally {
            await page.close();
        }
    }
}

function assertProto(dom, state, theme) {
    const problems = [];
    if (dom.theme !== theme) problems.push('主题不符：期望 ' + theme + '，实际 ' + dom.theme);
    if (!dom.agentRect || dom.agentRect.width < 300) problems.push('原型右侧面板不可见或宽度异常');
    if (dom.agentRect && (dom.agentRect.right > dom.inner.width + 2 || dom.agentRect.bottom > dom.inner.height + 2)) {
        problems.push('面板超出视口');
    }
    if (state === 'empty') {
        if (dom.items > 0) problems.push('空状态还有 ' + dom.items + ' 条消息');
        if (!dom.hi) problems.push('空状态首屏没出现');
    } else {
        if (dom.items === 0) problems.push('没有消息内容');
        if (state === 'slash' && !dom.slashPop) problems.push('/ 命令面板没出现');
    }
    return problems;
}

function collectProtoDom(page) {
    return page.evaluate(() => {
        const root = document.querySelector('.cn-root');
        const agent = document.getElementById('agent');
        const rect = agent ? agent.getBoundingClientRect() : null;
        return {
            theme: root ? root.getAttribute('data-theme') : null,
            agentRect: rect ? {
                x: Math.round(rect.x), y: Math.round(rect.y),
                width: Math.round(rect.width), height: Math.round(rect.height),
                right: Math.round(rect.right), bottom: Math.round(rect.bottom),
            } : null,
            items: document.querySelectorAll('#aBody .ap2-item').length,
            hi: !!document.querySelector('#aBody .ap2-hi'),
            slashPop: !!document.querySelector('.x-slashpop'),
            barVisible: (() => {
                const bar = document.querySelector('.x-bar');
                return !!bar && getComputedStyle(bar).display !== 'none';
            })(),
            showHook: typeof window.__show,
            inner: { width: innerWidth, height: innerHeight },
        };
    });
}

async function runProtoStates(context, opts, theme, states, records) {
    if (!fs.existsSync(opts.proto)) throw new Error('找不到原型文件：' + opts.proto);
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(String(error)));
    try {
        const url = pathToFileURL(opts.proto).href;
        log('proto/' + theme + ' → ' + url);
        await page.goto(url, { waitUntil: 'load', timeout: opts.timeout });
        await page.waitForFunction(() => typeof window.__show === 'function', null, { timeout: 30000 });
        await page.waitForSelector(SEL.root, { timeout: 30000 });
        if (!opts.keepProtoBar) await page.addStyleTag({ content: '.x-bar{display:none !important}' });
        await page.evaluate((value) => document.querySelector('.cn-root')?.setAttribute('data-theme', value), theme);
        await settle(page, 1200);

        for (const state of states) {
            await page.evaluate(() => {
                document.querySelectorAll('.x-slashpop').forEach((node) => node.remove());
            });
            await page.evaluate((value) => window.__show(value), state);
            const after = await page.evaluate(() => document.querySelector('.cn-root')?.getAttribute('data-theme'));
            if (after !== theme) {
                await page.evaluate((value) => document.querySelector('.cn-root')?.setAttribute('data-theme', value), theme);
            }
            await settle(page, 700);
            const dom = await collectProtoDom(page);
            const problems = assertProto(dom, state, theme);
            if (pageErrors.length) log('proto/' + state + '/' + theme + ' 页面报错：' + pageErrors.slice(0, 3).join(' | '));
            const record = await capture(page, opts.out, 'proto', state, theme, problems);
            record.dom = dom;
            records.push(record);
            log('SHOT ' + path.basename(record.file) + ' ' + record.stats.width + '×' + record.stats.height
                + ' ' + record.bytes + 'B colors=' + record.stats.uniqueColors
                + ' luma=' + record.stats.meanLuma + ' theme=' + dom.theme
                + (record.problems.length ? ' PROBLEMS: ' + record.problems.join('; ') : ' ok'));
        }
    } finally {
        await page.close();
    }
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
        console.log(HELP);
        return;
    }
    LOGGING_PATH = opts.log;
    const themes = parseThemes(opts.theme);
    const sources = parseSources(opts.source);
    const productStates = csv(opts.product, PRODUCT_STATES, '--product');
    const protoStates = csv(opts.protoStates, PROTO_STATES, '--proto-states');
    if (!fs.existsSync(opts.chrome)) throw new Error('找不到 Chrome：' + opts.chrome);
    fs.mkdirSync(opts.out, { recursive: true });
    fs.mkdirSync(path.dirname(opts.log), { recursive: true });
    // 每次运行覆盖日志：同一目录反复跑时，旧的 SHOT 行会和新图混在一起，没法当证据
    fs.writeFileSync(opts.log, '');
    const bundleBefore = bundleInfo();
    log('bundle=' + (bundleBefore.missing ? '缺失' : bundleBefore.size + 'B @ ' + bundleBefore.mtime));
    log('=== agent_ui_shots ===');
    log('out=' + opts.out + ' url=' + opts.url + ' themes=' + themes.join(',') + ' sources=' + sources.join(',')
        + ' product=' + productStates.join(',') + ' proto=' + protoStates.join(',') + ' debugParam=' + opts.debugParam);

    const records = [];
    let fixture = null;
    try {
        if (sources.includes('product') && !opts.url) {
            fixture = await startFixtureServer(opts);
            opts.url = fixture.url;
        }
        for (const theme of themes) {
            const { context, userDataDir } = await newPersistentContext(opts, theme);
            try {
                await context.addInitScript((value) => {
                    try {
                        localStorage.setItem('studio_theme', value);
                        localStorage.setItem('canvas_theme', value);
                        localStorage.setItem('novai-canvas-theme', value);
                    } catch { /* 无存储时页面仍会按默认主题渲染 */ }
                }, theme);
                context.setDefaultTimeout(20000);
                if (sources.includes('product')) await runProductStates(context, opts, theme, productStates, records);
                if (sources.includes('proto')) await runProtoStates(context, opts, theme, protoStates, records);
            } finally {
                await context.close();
                fs.rmSync(userDataDir, { recursive: true, force: true });
                log('context closed (' + theme + ')');
            }
        }
    } finally {
        if (fixture) await fixture.stop();
    }

    const bundleAfter = bundleInfo();
    const bundleStable = sameBundle(bundleBefore, bundleAfter);
    if (!bundleStable) {
        log('WARN 截图期间 static/novai-canvas 被重新构建（' + bundleBefore.mtime + ' → ' + bundleAfter.mtime
            + '），亮/暗可能不是同一个产品版本，建议等构建停下重跑');
    } else {
        log('bundle 未变（' + bundleAfter.mtime + '）');
    }
    const manifest = {
        generatedAt: new Date().toISOString(),
        out: opts.out,
        bundle: { before: bundleBefore, after: bundleAfter, stable: bundleStable },
        viewport: VIEWPORT,
        url: opts.url,
        fixture: fixture ? { port: fixture.port, canvasId: fixture.canvasId, skills: fixture.skills } : null,
        proto: opts.proto,
        themes,
        source: sources,
        debugParam: opts.debugParam,
        records,
    };
    fs.writeFileSync(path.join(opts.out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    const ok = records.filter((record) => record.status === 'ok').length;
    const failed = records.filter((record) => record.status === 'failed').length;
    const pending = records.filter((record) => record.status === 'pending-product').length;
    log('=== 完成：ok=' + ok + ' failed=' + failed + ' pending-product=' + pending + ' → ' + opts.out + ' ===');
    for (const record of records) {
        if (record.status === 'ok') continue;
        log((record.status === 'failed' ? 'FAIL ' : 'PENDING ') + record.source + '/' + record.state + '/' + record.theme
            + '：' + (record.problems && record.problems.length ? record.problems.join('; ') : record.reason));
    }
    if (failed) process.exitCode = 1;
}

main().catch((error) => {
    log('FAILED ' + (error && error.stack ? error.stack : error));
    process.exitCode = 1;
});
