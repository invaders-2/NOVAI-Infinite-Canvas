#!/usr/bin/env node
'use strict';
/**
 * 「拆分图层」首次使用提示 + 设置里「自带 Key」页（前端契约）：
 *   · 只弹一次：localStorage 键 novai.split.firstRun.v1，展示即标记，第二次不再弹；
 *   · 「去设置填 Key」走外壳现成的 open-settings 消息，tab 必须是 own-key；
 *   · 没积分也没 Key 时主按钮「用积分继续」置灰并说明（带「设置 → 通用 → 自带 Key」指路）；
 *   · 「自带 Key」已并入「设置 → 通用」的底部一段；侧栏不再有独立 tab；
 *   · 旧深链接 open-settings tab:'own-key' 落到「通用」并滚动 / 高亮这一段；
 *   · 工具条置灰原因带「设置 → 通用 → 自带 Key」指引。
 * splitFirstRun 的行为用画布自带 esbuild 打成临时 bundle 跑；其余读源码 / 构建产物。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const esbuild = require('../novai-canvas-ui/node_modules/esbuild');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

async function loadFirstRun() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'split-first-run-'));
    const entry = path.join(tmp, 'entry.ts');
    const mod = path.join(root, 'novai-canvas-ui/src/canvas/canvas-next/splitFirstRun.ts').replace(/\\/g, '/');
    fs.writeFileSync(entry, 'import * as fr from ' + JSON.stringify(mod) + ';\nexport { fr };\n', 'utf8');
    const built = await esbuild.build({
        entryPoints: [entry],
        bundle: true, platform: 'node', format: 'cjs', target: 'node20', write: false, logLevel: 'silent',
    });
    const box = { exports: {} };
    new Function('module', 'exports', 'require', built.outputFiles[0].text)(box, box.exports, require);
    fs.rmSync(tmp, { recursive: true, force: true });
    return box.exports.fr;
}

function memoryStore() {
    const map = new Map();
    return {
        getItem: (key) => (map.has(key) ? map.get(key) : null),
        setItem: (key, value) => { map.set(key, String(value)); },
        dump: () => new Map(map),
    };
}

function v2HasNeedle(needle) {
    const base = path.join(root, 'static', 'v2');
    const stack = [base];
    while (stack.length) {
        const dir = stack.pop();
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const item of entries) {
            const full = path.join(dir, item.name);
            if (item.isDirectory()) { stack.push(full); continue; }
            if (!/\.(js|css|html)$/.test(item.name)) continue;
            try { if (fs.readFileSync(full, 'utf8').includes(needle)) return true; } catch { /* 跳过读不到的文件 */ }
        }
    }
    return false;
}

async function main() {
    const fr = await loadFirstRun();

    /* ---------- 只弹一次（本地标记） ---------- */
    assert.strictEqual(fr.SPLIT_FIRST_RUN_KEY, 'novai.split.firstRun.v1', '本地标记键固定为 novai.split.firstRun.v1');
    const store = memoryStore();
    assert.strictEqual(fr.splitFirstRunSeen(store), false, '第一次没标记 → 要弹说明卡');
    fr.markSplitFirstRunSeen(store);
    assert.strictEqual(store.getItem('novai.split.firstRun.v1'), '1', '点击后写标记');
    assert.strictEqual(fr.splitFirstRunSeen(store), true, '标记后不再弹');
    fr.markSplitFirstRunSeen(store);
    assert.strictEqual(store.dump().get('novai.split.firstRun.v1'), '1', '重复标记保持幂等');
    const badStore = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
    assert.strictEqual(fr.splitFirstRunSeen(badStore), false, '隐私模式读不了标记时按「没弹过」处理');
    fr.markSplitFirstRunSeen(badStore); // 写失败不能把拆分拦下来

    /* ---------- 「去设置」消息带 own-key ---------- */
    const sent = [];
    fr.openSplitOwnKeySettings((msg) => sent.push(msg));
    assert.deepStrictEqual(sent, [{ type: 'open-settings', tab: 'own-key' }], '去设置 = 外壳现成的 open-settings 消息，tab=own-key');

    /* ---------- 只对未登录用户弹；已登录直接开拆，不打扰 ---------- */
    assert.strictEqual(fr.shouldShowSplitFirstRun(false, false), true, '未登录、没提示过 → 要弹');
    assert.strictEqual(fr.shouldShowSplitFirstRun(true, false), false, '已登录 → 不弹，直接开拆');
    assert.strictEqual(fr.shouldShowSplitFirstRun(false, true), false, '未登录但提示过 → 不再弹');
    assert.strictEqual(fr.shouldShowSplitFirstRun(true, true), false, '已登录且提示过 → 不弹');

    const copy = fr.splitFirstRunCopy();
    assert.strictEqual(copy.loginLabel, '登录用积分', '未登录主按钮「登录用积分」');
    assert.strictEqual(copy.keyLabel, '用自己的 Key', '未登录次按钮「用自己的 Key」');
    assert.ok(!('primaryDisabled' in copy) && !('primaryHint' in copy), '不再放一个点不动的「用积分继续」');
    assert.strictEqual(copy.footer, '只提示这一次', '底部小字「只提示这一次」');
    assert.ok(copy.intro.includes('$0.17–0.28'), '说明卡写清一张约 $0.17–0.28');
    assert.ok(copy.creditsTitle.includes('NOVAI 积分') && copy.ownKeyTitle.includes('自己的 Key'), '两种付法都写出来');
    assert.ok(copy.ownKeyDesc.includes('中转站') && copy.ownKeyDesc.includes('设置 → 通用 → 自带 Key'), '说明卡写清生成服务 / 中转站以及新设置路径');

    /* ---------- 工具条接上登录判定 + 首次提示 ---------- */
    const gen = read('novai-canvas-ui/src/canvas/canvas-next/ui/GenPanel.tsx');
    assert.ok(gen.includes('import { openSplitFirstRun } from "./SplitFirstRun";'), 'GenPanel 引入说明卡');
    assert.ok(gen.includes('import { shouldShowSplitFirstRun, splitFirstRunSeen } from "../splitFirstRun";'), 'GenPanel 引入登录判定与只弹一次');
    assert.ok(gen.includes('getCloudAccount') && gen.includes('refreshCloudAccount'), '用画布现有登录态（cloudState）判断，不另存状态');
    assert.ok(gen.includes('async function splitWithFirstRun') && gen.includes('shouldShowSplitFirstRun(loggedIn, splitFirstRunSeen())'), '只有未登录才弹说明卡');
    assert.ok(gen.includes('void splitWithFirstRun(store, node.id, () => startAutoSplit(store, node.id))'), '工具条走登录判定后开拆');

    const card = read('novai-canvas-ui/src/canvas/canvas-next/ui/SplitFirstRun.tsx');
    assert.ok(card.includes('markSplitFirstRunSeen();'), '说明卡展示即写本地标记（Esc / 点遮罩关掉也不再弹）');
    assert.ok(card.includes('openSplitOwnKeySettings()'), '「用自己的 Key」接 openSplitOwnKeySettings');
    assert.ok(card.includes('openShellLogin()'), '「登录用积分」打开现有登录门槛');
    assert.ok(card.includes('copy.loginLabel') && card.includes('copy.keyLabel'), '两个按钮都用未登录文案');
    assert.ok(!card.includes('primaryDisabled') && !card.includes('用积分继续'), '不再有置灰的「用积分继续」');
    const css = read('novai-canvas-ui/src/canvas/canvas-next/ui/split-first-run.css');
    assert.ok(css.includes('.cn-root .modal.split-first-run'), '说明卡有自己的弹层尺寸');
    assert.ok(css.includes('-webkit-app-region: no-drag'), '说明卡声明 no-drag（Electron 里按钮可点）');
    assert.ok(!/border\s*:\s*1px|outline\s*:\s*1px|inset 0 0 0 1px/.test(css), '说明卡不画 1px 描边（遵守设计约束）');
    assert.ok(card.includes('openModal(') && card.includes('"split-first-run"'), '说明卡用画布统一弹层（磨砂底 / 入场动效）');

    /* ---------- 置灰原因带「设置 → 通用 → 自带 Key」 ---------- */
    const cloud = read('novai-canvas-ui/src/canvas/canvas-next/splitCloud.ts');
    assert.ok(cloud.includes('设置 → 通用 → 自带 Key'), 'SPLIT_NEED_CREDITS / 悬停原因带「设置 → 通用 → 自带 Key」');
    assert.ok(cloud.includes('也可在「设置 → 通用 → 自带 Key」填一把能调 gemini-nano-banana-3 的 Key'), '后端 reason 没带指路时由 splitReason 补上');
    assert.ok(cloud.includes('ownKeySettingsPath') && cloud.includes('replace(/设置\\s*→\\s*自带\\s*Key/g'), '后端旧路径自动归一');

    /* ---------- 设置侧栏：不再有独立「自带 Key」 ---------- */
    const modal = read('web/src/shell/SettingsModal.vue');
    assert.ok(!modal.includes("id: 'own-key'"), 'GROUPS 里删掉独立「自带 Key」tab');
    assert.ok(!modal.includes('SplitOwnKeyPanel'), '设置弹窗不再直接挂自带 Key 面板（移进通用页）');
    assert.ok(modal.includes('TABS.filter(x => x.id !== \'api-settings\')'), '可见性仍只过滤管理员页 api-settings');

    /* ---------- 通用页底部：自带 Key 段 + 深链接滚动 / 高亮 ---------- */
    const general = read('web/src/shell/settings/GeneralPanel.vue');
    assert.ok(general.includes("import SplitOwnKeyPanel from './SplitOwnKeyPanel.vue';"), '通用页引入自带 Key 段');
    assert.ok(general.includes('<SplitOwnKeyPanel />'), '通用页底部渲染自带 Key 段');
    assert.ok(general.includes('id="settings-own-key"') && general.includes('ownkey-anchor'), '通用页给这一段留了锚点');
    assert.ok(general.includes('revealOwnKeySection') && general.includes("scrollIntoView({ block: 'end'"), '深链接落到通用后滚到这一段');
    assert.ok(general.includes('ownKeyFocus') && general.includes('is-focus'), '滚到这一段后给一次短暂高亮');
    assert.ok(general.includes('settingsFocus') && general.includes('settingsFocusSeq'), '消费深链接标记，正常打开设置不重复高亮');

    const bridge = read('web/src/lib/bridge.js');
    const storeJs = read('web/src/lib/store.js');
    assert.ok(bridge.includes('openSettingsTab(typeof d.tab'), '外壳 open-settings 走统一入口');
    assert.ok(storeJs.includes('export function openSettingsTab') && storeJs.includes("raw === 'own-key'"), 'own-key 深链接在统一入口里映射');
    assert.ok(storeJs.includes("state.settingsTab = ownKey ? 'general' : raw") && storeJs.includes('settingsFocusSeq += 1'), 'own-key 落到「通用」并触发一次高亮');

    const panel = read('web/src/shell/settings/SplitOwnKeyPanel.vue');
    for (const needle of ['/api/canvas/split/own-key', "API + '/test'", "method: 'POST'", "method: 'DELETE'", '服务地址', 'API Key', '识别模型', '模型名', 'splitModel', '测试连接', '保存', '清除', 'keyPreview']) {
        assert.ok(panel.includes(needle), '设置面板包含 ' + needle);
    }
    assert.ok(panel.includes('title="自带 Key · 拆分图层"'), '通用页里这一段的标题是「自带 Key · 拆分图层」');
    assert.ok(panel.includes('只要你的 Key 能调 gemini-nano-banana-3 就行'), '说明区写清「能调这个模型就行」（APIMart 或兼容 OpenAI 图片接口的中转站）');
    assert.ok(panel.includes('调不到这个模型的服务拆不了'), '说明区列出拆不了的平台');
    assert.ok(panel.includes('可填生成服务地址或你自己的中转站地址'), '服务地址可填生成服务或中转站');
    assert.ok(panel.includes('图片和 Key 会直接发到你填的这个地址，我们不经手'), '填自定义地址时讲明图片和 Key 直发中转站');
    assert.ok(panel.includes('modelsAvailable') && panel.includes('无法预检模型列表') && panel.includes('保存后可以直接试拆一张'), '测试连接区分「无法预检」并提示保存后可试拆');
    assert.ok(panel.includes("probeState === 'missing'") && panel.includes('这把 Key 调不到 '), '测试连接区分「调不到这个模型」');
    assert.ok(panel.includes("probeState === 'ready'") && panel.includes('可以拆'), '测试连接在模型列表命中时显示「可以拆」');
    assert.ok(panel.includes('还没有 Key：到你的生成服务控制台注册充值后建一个') && panel.includes('本机只存 Key，不上传'), 'API Key 旁有获取指引与本地存储说明');
    assert.ok(panel.includes("placeholder=\"https://your-api-host/v1\""), '服务地址 placeholder 用中性示例，不写上游品牌');
    assert.ok(!panel.includes('apimart.ai') && !panel.includes('apib.ai'), '面板不再出现上游品牌地址');
    assert.ok(!/const\s+DEFAULT_BASE\s*=\s*'https?:/.test(panel), '不再默认填上游地址');
    assert.ok(/baseUrl: ''/.test(panel) && /form\.baseUrl = info\.baseUrl \|\| ''/.test(panel), '新建 / 未配置时地址输入框空白，已保存地址照原样回填');
    assert.ok(panel.includes('v-if="!info.configured" class="sok-guide"'), '获取指引只在未配置时出现（已配置不再自相矛盾）');
    assert.ok(panel.includes('中转站上模型名不一样就改成实际的名字'), '模型名字段说明中转站模型名不一样时改名');
    assert.ok(modal.includes('-webkit-app-region: no-drag'), '设置弹层声明 no-drag（Electron 顶部 52px 拖动区不吃点击）');
    assert.ok(!/type="password"[^>]*:value=/.test(panel), 'API Key 输入不回填完整 Key（只用 keyPreview 占位）');

    /* ---------- 构建产物 ---------- */
    const built = read('static/novai-canvas/canvas.js');
    for (const needle of ['novai.split.firstRun.v1', '登录用积分', '用自己的 Key', '只提示这一次', '设置 → 通用 → 自带 Key', '中转站']) {
        assert.ok(built.includes(needle), '画布构建产物包含「' + needle + '」');
    }
    assert.ok(!built.includes('用积分继续'), '画布构建产物不再有「用积分继续」');
    assert.ok(v2HasNeedle('自带 Key · 拆分图层') && v2HasNeedle('/api/canvas/split/own-key'), 'V2 通用页构建产物包含「自带 Key · 拆分图层」段与接口');

    /* ---------- 仓库规则补例外 ---------- */
    assert.ok(read('AGENTS.md').includes('仅用于拆分图层的 Key（APIMart 官方或兼容 OpenAI 图片接口的中转站）'), 'AGENTS.md 记下「只用于拆分图层」的例外');

    console.log('[PASS] 拆分首次提示：只对未登录弹一次（localStorage）+ 登录用积分 / 用自己的 Key；深链接 tab=own-key 落到设置→通用并高亮；自带 Key 已并入通用页，构建产物与 AGENTS 例外都在');
}

main().catch((err) => { console.error(err); process.exit(1); });
