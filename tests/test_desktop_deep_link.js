#!/usr/bin/env node
/*
 * 自定义协议 novai://share/<token> 的回归测试（零依赖，不需要 Electron）。
 *
 * 覆盖：
 *   1) 协议解析：合法 token（大小写/末尾斜杠/query）、非法链接一律 null 不抛；
 *   2) argv 里挑链接：首启 / second-instance 用同一个入口；
 *   3) 主进程状态机：handle 记录意图并唤起窗口、flush 投递到渲染进程、take 补取、重复 id 递增；
 *   4) 接线：main.js 的 open-url/second-instance/首启参数、preload 的 NOVAI_DEEP_LINK、
 *      package.json 的 protocols 与 files、web 端 deepLink 接收模块。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const deepLink = require('../desktop/deep-link.js');

const root = path.join(__dirname, '..');
const readText = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const TOKEN = '0123456789abcdef0123456789abcdef';

let pass = 0;
const fails = [];
const ok = (condition, label) => {
    if (condition) pass += 1;
    else fails.push(label);
};

console.log('[1] 协议解析');
ok(deepLink.parseDeepLink('novai://share/' + TOKEN).token === TOKEN, '标准链接解析出 token');
ok(deepLink.parseDeepLink('NOVAI://share/' + TOKEN.toUpperCase()).token === TOKEN, 'scheme/token 大小写归一');
ok(deepLink.parseDeepLink('novai://share/' + TOKEN + '/').token === TOKEN, '末尾斜杠容忍');
ok(deepLink.parseDeepLink('novai://share/' + TOKEN + '?from=qq').token === TOKEN, 'query 容忍');
ok(deepLink.parseDeepLink('novai:share/' + TOKEN).token === TOKEN, 'novai:share/<token> 也识别');
ok(deepLink.parseDeepLink('novai://share/' + TOKEN.slice(0, 31)) === null, '31 位 token 拒绝');
ok(deepLink.parseDeepLink('novai://share/' + TOKEN + 'ff') === null, '33 位 token 拒绝');
ok(deepLink.parseDeepLink('novai://share/not-a-token') === null, '非 hex 拒绝');
ok(deepLink.parseDeepLink('novai://user/' + TOKEN) === null, '非 share 主机拒绝');
ok(deepLink.parseDeepLink('https://example.com/share/' + TOKEN) === null, '其它协议拒绝');
ok(deepLink.parseDeepLink('') === null && deepLink.parseDeepLink(null) === null && deepLink.parseDeepLink(42) === null, '空/非字符串不抛');
ok(deepLink.parseDeepLink('novai://share/' + TOKEN + '/extra') !== null, '多余尾段按首段 token 处理（不崩）');
ok(deepLink.parseDeepLink('shotpad://share/' + TOKEN).token === TOKEN, '新协议 shotpad://share 解析出 token');
ok(deepLink.parseDeepLink('SHOTPAD://share/' + TOKEN.toUpperCase()).token === TOKEN, 'shotpad scheme 大小写归一');
ok(deepLink.parseDeepLink('shotpad://collab/ABCDEF2345').code === 'ABCDEF2345', 'shotpad://collab 邀请码识别');
ok(deepLink.parseDeepLink('shotpad://share/' + TOKEN.slice(0, 31)) === null, 'shotpad 非法 token 拒绝');

console.log('[2] argv 里挑链接');
ok(deepLink.findDeepLinkArg(['/Applications/NOVAI.app/Contents/MacOS/NOVAI', 'novai://share/' + TOKEN]) === 'novai://share/' + TOKEN, '从 second-instance argv 找到链接');
ok(deepLink.findDeepLinkArg(['--flag', 'novai://share/bad', 'novai://share/' + TOKEN]) === 'novai://share/' + TOKEN, '跳过非法链接继续找');
ok(deepLink.findDeepLinkArg(['--foo', 'bar']) === '', '没有链接返回空串');
ok(deepLink.findDeepLinkArg(['x', 'shotpad://share/' + TOKEN]) === 'shotpad://share/' + TOKEN, 'argv 里识别 shotpad:// 链接');
ok(deepLink.findDeepLinkArg(null) === '', 'argv 非数组不抛');

console.log('[3] 主进程状态机（模拟 open-url / second-instance）');
const sent = [];
let focused = 0;
const controller = deepLink.createDeepLinkController({
    send: (channel, payload) => sent.push({ channel, payload }),
    showWindow: () => { focused += 1; },
});
const openUrlIntent = controller.handle('novai://share/' + TOKEN, { source: 'open-url' });
ok(openUrlIntent && openUrlIntent.type === 'share' && openUrlIntent.token === TOKEN, 'open-url 链接记录为 share 意图');
ok(focused === 1, '收到链接会唤起/聚焦窗口');
ok(controller.flush() === true, '渲染进程就绪后可投递');
ok(sent.length === 1 && sent[0].channel === 'novai:deep-link' && sent[0].payload.token === TOKEN, '投递通道与 token 正确');
ok(controller.take() && controller.take().token === TOKEN, 'take() 可补取（防监听注册晚于事件）');
ok(controller.peek().id === openUrlIntent.id, '同一个意图 id 不变（前端按 id 去重）');
const second = controller.handle('novai://share/' + 'f'.repeat(32), { source: 'second-instance' });
ok(second.id === openUrlIntent.id + 1 && second.token === 'f'.repeat(32), 'second-instance 新意图 id 递增、token 更新');
ok(controller.handle('novai://share/nope', { source: 'second-instance' }) === null, '非法链接不覆盖待打开意图');
ok(controller.peek().token === 'f'.repeat(32), '非法链接后原意图仍在');
const dup = controller.handle('novai://share/' + 'f'.repeat(32), { source: 'startup-argv' });
ok(dup.id === second.id, '1.5 秒内同一 token 重复到达不生成新意图（open-url + argv 去重）');
ok(controller.flush() && sent.length === 2, '新意图可再次投递');
const noSend = deepLink.createDeepLinkController({});
ok(noSend.handle('novai://share/' + TOKEN) !== null && noSend.flush() === false, '没有 send 时 flush 返回 false 不抛');
ok(deepLink.createDeepLinkController({ showWindow: () => { throw new Error('boom'); } }).handle('novai://share/' + TOKEN) !== null, 'showWindow 抛错不影响记录意图');

console.log('[4] 接线检查');
const mainJs = readText('desktop/main.js');
for (const token of [
    "app.on('open-url'",
    "app.on('second-instance'",
    'findDeepLinkArg(process.argv)',
    'deepLink.PROTOCOLS',
    'setAsDefaultProtocolClient(scheme)',
    "ipcMain.handle('novai:deep-link-take'",
    'createDeepLinkController',
    'flushDeepLink(',
]) {
    ok(mainJs.indexOf(token) >= 0, 'main.js 含：' + token);
}
ok(/onMainWindowLoaded\(\)[\s\S]{0,120}flushDeepLink/.test(mainJs), 'did-finish-load 后补投递（页面重载也不丢）');
const preload = readText('desktop/preload.js');
ok(preload.indexOf("exposeInMainWorld('NOVAI_DEEP_LINK'") >= 0, 'preload 暴露 NOVAI_DEEP_LINK');
ok(preload.indexOf("ipcRenderer.on('novai:deep-link'") >= 0, 'preload 监听主进程投递');
ok(preload.indexOf('onShareOpen') >= 0 && preload.indexOf('takePending') >= 0, 'onShareOpen + takePending 都有');
ok(preload.indexOf("forwardSourceEvent('novai:deep-link'") >= 0, 'deep link 也广播给 iframe');
const pkg = JSON.parse(readText('desktop/package.json'));
ok(JSON.stringify(pkg.build.protocols || []).indexOf('"novai"') >= 0, 'electron-builder 声明 novai 协议（老链接兼容）');
ok(JSON.stringify(pkg.build.protocols || []).indexOf('"shotpad"') >= 0, 'electron-builder 声明 shotpad 协议');
ok((pkg.build.files || []).indexOf('deep-link.js') >= 0, 'deep-link.js 打进 app');
const web = readText('web/src/lib/deepLink.js');
ok(web.indexOf('__NOVAI_OPEN_CLOUD_SHARE__') >= 0, 'web 端优先走分享客户端钩子');
ok(web.indexOf('/api/cloud/share/') >= 0, 'web 端尝试 /api/cloud/share');
ok(web.indexOf('novai:open-cloud-share') >= 0 && web.indexOf('404') >= 0 && web.indexOf('410') >= 0, '分享失效时广播打开事件并提示');
ok(readText('web/src/App.vue').indexOf('novai:open-cloud-share') >= 0, 'App.vue 接收并打开云端分享');
ok(readText('web/src/App.vue').indexOf('initDeepLink()') >= 0, 'App.vue 启动时挂上接收');
ok(readText('tests/test_desktop_deep_link.js').length > 0, '测试文件存在');

console.log('');
console.log('自定义协议回归：' + pass + ' 项通过' + (fails.length ? ('，失败 ' + fails.length + ' 项') : ''));
fails.forEach((label) => console.log('  ✗ ' + label));
if (fails.length) process.exitCode = 1;
