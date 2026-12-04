/* 设置 → API：去掉「推荐 API」与 ModelScope / RunningHub / 火山引擎 / Lovart 四个平台。
   钉死：前端不再引用推荐视图与新手指引；平台切换里没有推荐入口；常量表只剩在用的协议与内置平台；
   被删组件确实不存在；static/v2 构建产物里不再出现推荐 / 新手引导文案。
   跑法：node tests/test_settings_trim.js */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const exists = p => fs.existsSync(path.join(root, p));

const panel = read('web/src/shell/settings/ApiSettingsPanel.vue');
const store = read('web/src/shell/settings/api/core/useApiStore.js');
const constants = read('web/src/shell/settings/api/core/constants.js');
const switcher = read('web/src/shell/settings/api/parts/PlatformSwitcher.vue');

let pass = 0;
const fails = [];
const ok = (cond, label) => { if (cond) pass += 1; else fails.push(label); };

console.log('[1] 设置面板不再挂推荐视图，默认落在平台详情');
ok(!/RecommendView/.test(panel), 'ApiSettingsPanel.vue 不再 import / 渲染 RecommendView');
ok(!/S\.view\s*===\s*'recommend'/.test(panel), '面板里没有 recommend 视图分支');
ok(!/S\.view\s*=\s*'recommend'/.test(store), 'useApiStore.js 不再把 view 赋成 recommend');
ok(/view:\s*'provider'/.test(store), 'store 初始 view 仍是 provider');
ok(!/recommend/.test(panel) && !/recommend/.test(store), '面板与 store 里都不剩 recommend 字样');
ok(/还没有 API 平台/.test(panel) && /store\.addProvider\(\)/.test(panel) && /openCloudLogin/.test(panel), '平台为空时有「还没有 API 平台」空状态 + 新增平台 / 登录 NOVAI');

console.log('[2] 平台切换里没有推荐入口');
ok(!/推荐API/.test(switcher), 'PlatformSwitcher.vue 没有「推荐API」按钮');
ok(!/从推荐 API 选择/.test(switcher), 'PlatformSwitcher.vue 没有「从推荐 API 选择」菜单项');
ok(!/FIXED_PILL/.test(switcher), 'PlatformSwitcher.vue 的 FIXED_PILL 平台标签已删（不再有 modelscope / runninghub / volcengine）');
ok(!/openRecommend|closeRecommend/.test(switcher), '平台切换不再调用 openRecommend');

console.log('[3] 常量表只剩在用的协议与内置平台');
ok(!/RECOMMENDED_APIS/.test(constants), 'constants.js 没有 RECOMMENDED_APIS');
ok(!/RECOMMEND_GROUPS|RECOMMEND_CAPS|LOCKED_RECOMMENDED_PROTOCOL_IDS/.test(constants), '推荐分组 / 能力 / 锁定协议常量已删');
ok(!/ONBOARDING_GUIDES|RH_KEY_LINKS/.test(constants), '新手引导与 RH Key 链接常量已删');
const protocols = (constants.match(/export const API_PROTOCOLS = \[([^\]]*)\]/) || [])[1] || '';
ok(protocols.length > 0, 'API_PROTOCOLS 还在');
['modelscope', 'runninghub', 'volcengine', 'lovart'].forEach(id => ok(!protocols.includes(id), 'API_PROTOCOLS 不含 ' + id));
['openai', 'apimart', 'gemini', 'jimeng', 'codex', 'gemini-cli'].forEach(id => ok(protocols.includes("'" + id + "'"), 'API_PROTOCOLS 保留 ' + id));
const fixed = (constants.match(/FIXED_PROTOCOL_PROVIDER_IDS = new Set\(\[([^\]]*)\]\)/) || [])[1] || '';
ok(/^\s*'jimeng'\s*,?\s*$/.test(fixed), 'FIXED_PROTOCOL_PROVIDER_IDS 只剩 jimeng');
const builtin = (constants.match(/BUILTIN_IDS = new Set\(\[([^\]]*)\]\)/) || [])[1] || '';
ok(/'comfly'/.test(builtin) && /'jimeng'/.test(builtin) && !/modelscope|runninghub|volcengine|lovart/.test(builtin), 'BUILTIN_IDS 只剩 comfly / jimeng');
const labels = (constants.match(/PROTOCOL_LABELS = \{([^}]*)\}/) || [])[1] || '';
ok(!/volcengine|runninghub|lovart/.test(labels), 'PROTOCOL_LABELS 不含这四个协议');

console.log('[4] 被删的推荐 / 新手引导 / RH / Lovart 组件确实不存在');
['web/src/shell/settings/api/parts/RecommendView.vue',
 'web/src/shell/settings/api/parts/RecommendCard.vue',
 'web/src/shell/settings/api/RunningHubPanel.vue',
 'web/src/shell/settings/api/LovartPanel.vue',
 'web/src/shell/settings/api/parts/OnboardingCard.vue',
 'web/src/shell/settings/api/parts/LoraBlock.vue'].forEach(p => ok(!exists(p), p.replace('web/src/shell/settings/', '') + ' 已删除'));
ok(!exists('web/src/shell/settings/api/rh'), 'api/rh 目录已删除');

console.log('[5] 构建产物里的 JS / CSS 存在，且不再出现推荐 / 新手引导文案');
const indexHtml = read('static/v2/index.html');
const jsSrc = (indexHtml.match(/src="(\/static\/v2\/assets\/[^"]+\.js)"/) || [])[1];
const cssHref = (indexHtml.match(/href="(\/static\/v2\/assets\/[^"]+\.css)"/) || [])[1];
ok(!!jsSrc && exists(jsSrc.replace(/^\//, '')), 'static/v2/index.html 引用的构建 JS 存在');
ok(!!cssHref && exists(cssHref.replace(/^\//, '')), 'static/v2/index.html 引用的构建 CSS 存在');
if (jsSrc) {
    const js = read(jsSrc.replace(/^\//, ''));
    ['推荐API', '从推荐 API 选择', 'ModelScope 新手引导', 'RunningHub 新手引导', 'Lovart 设计代理'].forEach(s => {
        ok(!js.includes(s), '构建 JS 不含已删界面的专属文案「' + s + '」');
    });
    ok(js.includes('ModelScope 下载源'), '构建 JS 仍保留「ModelScope 下载源」这类在用文案（没有误删）');
}

console.log('');
if (fails.length) {
    console.error('失败 ' + fails.length + ' 项：');
    fails.forEach(f => console.error('  ✗ ' + f));
    console.error('通过 ' + pass + ' 项');
    process.exit(1);
}
console.log('全部通过（' + pass + ' 项）');
