#!/usr/bin/env node
/*
 * 独立更新窗口（desktop/update-helper）的纯逻辑单测：不启动 Electron、不开窗口、不跑真安装器。
 *
 *   node --test desktop/__tests__/test_update_helper.js
 *
 * 覆盖：阶段推进与进度归一化、状态文件必需字段、等主应用退出（退出/超时/无 pid）、
 *       版本轮询与成功/失败判定、NSIS 安装器参数组装、运行时复制的硬链接/克隆回退分支、
 *       mac install.log 解析、userData/updater 状态文件读写与运行时复用。
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const core = require('../update-helper/core');
const host = require('../update-helper-host');

const createdDirs = [];
function tmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), (prefix || 'novai-helper-') + '-'));
    createdDirs.push(dir);
    return dir;
}

test.after(() => {
    createdDirs.forEach((dir) => {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    });
});

function fakeClock() {
    let current = 1000;
    return {
        now: () => current,
        sleep: async (ms) => { current += Number(ms) || 0; },
        advance: (ms) => { current += ms; },
    };
}

test('阶段推进：每一步的 step/percent/标题都按协议给', () => {
    const waiting = core.progressFor('waiting');
    assert.equal(waiting.phase, 'waiting');
    assert.equal(waiting.step, 0);
    assert.equal(waiting.percent, null);
    assert.equal(waiting.error, '');

    const preparing = core.progressFor('preparing');
    assert.equal(preparing.step, 0);

    const replacing = core.progressFor('replacing');
    assert.equal(replacing.step, 1);
    assert.equal(replacing.percent, null);

    // verifying 仍停在第二步（页面上显示「校验中」），不是第三步。
    const verifying = core.progressFor('verifying');
    assert.equal(verifying.step, 1);
    assert.equal(verifying.percent, null);

    const done = core.progressFor('done');
    assert.equal(done.step, 2);
    assert.equal(done.percent, 100);
    assert.match(done.title, /更新已完成|正在打开/);

    const error = core.progressFor('error', { step: 1, message: '', error: '安装失败' });
    assert.equal(error.phase, 'error');
    assert.equal(error.step, 1);
    assert.equal(error.error, '安装失败');
    assert.match(error.title, /更新没有完成，已回到上一版本/);
});

test('进度归一化：未知阶段回 waiting，step/percent/非法值都被夹住', () => {
    const fallback = core.normalizeProgress({ phase: 'nope', step: 9, percent: 999 });
    assert.equal(fallback.phase, 'waiting');
    assert.equal(fallback.step, 2);
    assert.equal(fallback.percent, 100);

    const negative = core.normalizeProgress({ phase: 'replacing', step: -3, percent: -20 });
    assert.equal(negative.step, 0);
    assert.equal(negative.percent, 0);

    const nullPercent = core.normalizeProgress({ phase: 'replacing', percent: null });
    assert.equal(nullPercent.percent, null);

    const text = core.normalizeProgress({ phase: 'error', title: '  ', message: ' x ', error: ' boom ' });
    assert.equal(text.title, '更新没有完成，已回到上一版本');
    assert.equal(text.message, 'x');
    assert.equal(text.error, 'boom');
});

test('状态文件：按协议字段构建，缺字段要能被 helper 识别', () => {
    const state = core.buildState({
        schema: 1,
        mode: 'nsis',
        fromVersion: 'v2.0.32',
        toVersion: '2.0.33',
        appPid: 4321,
        installDir: 'C:\\NOVAI',
        installerPath: 'C:\\cache\\NOVAI-Electron-Setup-2.0.33.exe',
        installerArgs: ['--updated', '/S', '--force-run', '/D=C:\\NOVAI'],
        versionFile: 'C:\\NOVAI\\resources\\backend\\VERSION',
        exePath: 'C:\\NOVAI\\NOVAI.exe',
        helperLog: 'C:\\data\\updater\\helper.log',
        startedAt: 1700000000000,
    });
    assert.equal(state.schema, 1);
    assert.equal(state.fromVersion, '2.0.32');
    assert.equal(state.toVersion, '2.0.33');
    assert.equal(state.appPid, 4321);
    assert.deepEqual(state.installerArgs, ['--updated', '/S', '--force-run', '/D=C:\\NOVAI']);
    assert.ok(core.normalizeState(state).ok);

    const broken = core.normalizeState({ schema: 1, mode: 'nsis', toVersion: '2.0.33' });
    assert.equal(broken.ok, false);
    assert.ok(broken.missing.includes('appPid'));
    assert.ok(broken.missing.includes('installerPath'));
    assert.ok(broken.missing.includes('installDir'));
    assert.ok(broken.missing.includes('versionFile'));
    assert.ok(broken.missing.includes('exePath'));

    const wrongSchema = core.normalizeState({ schema: 9, mode: 'nsis' });
    assert.equal(wrongSchema.ok, false);
    assert.equal(wrongSchema.missing[0], 'schema');

    const mac = core.normalizeState({
        mode: 'install-script', toVersion: '2.0.33', appPid: 1,
        installLog: '/data/updates/install.log',
        versionFile: '/A/NOVAI.app/Contents/Info.plist',
        exePath: '/A/NOVAI.app/Contents/MacOS/NOVAI',
    });
    assert.ok(mac.ok, 'mac 模式不需要 installerPath/installDir');
});

test('mac 改名升级状态：versionFile / launchApp 盯最终 Shotpad.app，appBundlePath 留旧版兜底', () => {
    const state = core.buildState({
        mode: 'install-script', toVersion: '2.0.39', appPid: 1,
        installLog: '/data/updates/install.log',
        versionFile: '/Applications/Shotpad.app/Contents/Info.plist',
        exePath: '/Applications/NOVAI.app/Contents/MacOS/NOVAI',
        appBundlePath: '/Applications/NOVAI.app',
        launchApp: '/Applications/Shotpad.app',
    });
    assert.equal(state.versionFile, '/Applications/Shotpad.app/Contents/Info.plist');
    assert.equal(state.launchApp, '/Applications/Shotpad.app');
    assert.equal(state.appBundlePath, '/Applications/NOVAI.app');
    assert.ok(core.normalizeState(state).ok);
    assert.equal(core.normalizeState({ ...state, launchApp: '' }).state.launchApp, '');

    const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    const macState = source.slice(source.indexOf('async function startHelperForMacUpdate'), source.indexOf('async function applyUpdateNow'));
    assert.match(macState, /versionFile: path\.join\(destApp, 'Contents', 'Info\.plist'\)/);
    assert.match(macState, /launchApp: destApp/);
    assert.match(macState, /appBundlePath: targetApp/);

    const helperSource = fs.readFileSync(path.join(__dirname, '..', 'update-helper', 'main.js'), 'utf8');
    assert.ok(helperSource.includes('[state.launchApp, state.appBundlePath]'), 'helper 重开候选优先 launchApp（最终 Shotpad.app）');
    assert.ok(helperSource.includes('candidates.find((item) => { try { return fs.existsSync(item); } catch (_) { return false; } })'), 'helper 选中当前确实存在的 .app');
});

test('NSIS 安装器参数：照抄 electron-updater 的顺序和形式', () => {
    assert.deepEqual(
        core.installerArgsFor({ installDir: 'D:\\NOVAI', packageFile: 'C:\\cache\\package-2.0.33.7z' }),
        ['--updated', '/S', '--force-run', '/D=D:\\NOVAI', '--package-file=C:\\cache\\package-2.0.33.7z'],
    );
    // 完整 NSIS 包没有 package 文件，就不带 --package-file。
    assert.deepEqual(
        core.installerArgsFor({ installDir: 'C:\\NOVAI' }),
        ['--updated', '/S', '--force-run', '/D=C:\\NOVAI'],
    );
    assert.deepEqual(
        core.installerArgsFor({ silent: false, forceRun: false }),
        ['--updated'],
    );
});

test('等主应用退出：等到退出、超时、没有 pid 三种结果', async () => {
    const clock = fakeClock();
    let aliveChecks = 0;
    const exited = await core.waitForProcessExit({
        pid: 123,
        timeoutMs: 10000,
        intervalMs: 250,
        probe: () => { aliveChecks += 1; return aliveChecks < 3; },
        sleep: clock.sleep,
        now: clock.now,
    });
    assert.equal(exited.exited, true);
    assert.equal(exited.timedOut, false);
    assert.equal(aliveChecks, 3);

    const clock2 = fakeClock();
    const timedOut = await core.waitForProcessExit({
        pid: 456,
        timeoutMs: 1000,
        intervalMs: 250,
        probe: () => true,
        sleep: clock2.sleep,
        now: clock2.now,
    });
    assert.equal(timedOut.exited, false);
    assert.equal(timedOut.timedOut, true);
    assert.ok(timedOut.waitedMs >= 1000);

    const noPid = await core.waitForProcessExit({ pid: 0 });
    assert.equal(noPid.exited, true);
    assert.equal(noPid.reason, 'no-pid');
});

test('版本轮询：读到目标版本才算成功，超时带最后看到的版本', async () => {
    const clock = fakeClock();
    let reads = 0;
    const ok = await core.pollForVersion({
        expected: '2.0.33',
        timeoutMs: 5000,
        intervalMs: 500,
        read: () => { reads += 1; return reads < 3 ? '2.0.32' : '2.0.33\n'; },
        sleep: clock.sleep,
        now: clock.now,
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.version, '2.0.33');

    const clock2 = fakeClock();
    const failed = await core.pollForVersion({
        expected: '2.0.33',
        timeoutMs: 2000,
        intervalMs: 500,
        read: () => '2.0.32',
        sleep: clock2.sleep,
        now: clock2.now,
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.version, '2.0.32');
    assert.equal(failed.timedOut, true);

    const clock3 = fakeClock();
    const unreadable = await core.pollForVersion({
        expected: '2.0.33',
        timeoutMs: 500,
        intervalMs: 200,
        read: () => { throw new Error('ENOENT'); },
        sleep: clock3.sleep,
        now: clock3.now,
    });
    assert.equal(unreadable.ok, false);
});

test('成功判定：以「新版本号落地」为硬证据，退出码只用来解释失败', () => {
    assert.deepEqual(
        core.decideInstallOutcome({ exitCode: 0, versionMatched: true }),
        { ok: true, reason: '' },
    );
    // 有的静默安装器装完返回非 0（要求重启），但文件确实换了 → 仍算成功。
    assert.equal(core.decideInstallOutcome({ exitCode: 1, versionMatched: true }).ok, true);

    const exitFailure = core.decideInstallOutcome({ exitCode: 1, versionMatched: false, versionSeen: '2.0.32' });
    assert.equal(exitFailure.ok, false);
    assert.equal(exitFailure.reason, 'installer-exit');
    assert.match(exitFailure.error, /退出码 1/);

    const spawnFailure = core.decideInstallOutcome({ spawnError: 'spawn EACCES', exitCode: null, versionMatched: false });
    assert.equal(spawnFailure.ok, false);
    assert.equal(spawnFailure.reason, 'spawn-failed');
    assert.match(spawnFailure.error, /EACCES/);

    const mismatch = core.decideInstallOutcome({ exitCode: 0, versionMatched: false, versionSeen: '2.0.32' });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.reason, 'version-mismatch');
    assert.match(mismatch.error, /2\.0\.32/);

    const unknown = core.decideInstallOutcome({ exitCode: 0, versionMatched: false });
    assert.match(unknown.error, /找不到新版本号/);
});

test('版本号比较：补零与展示版本等价，前缀 v 不影响', () => {
    assert.equal(core.versionsEqual('2.0.07', '2.0.7'), true);
    assert.equal(core.versionsEqual('v2.0.33', '2.0.33'), true);
    assert.equal(core.versionsEqual('2.0.33', '2.0.34'), false);
    assert.equal(core.versionsEqual('2.0.33-beta.1', '2.0.33'), false);
    assert.equal(core.versionsEqual('', '2.0.33'), false);
    assert.equal(core.readVersionText('\uFEFF2.0.33\r\n'), '2.0.33');
    assert.equal(core.readMacPlistVersion('<key>CFBundleShortVersionString</key>\n<string>2.0.33</string>'), '2.0.33');
});

test('mac install.log：start/备份/done/回滚分别映射到阶段', () => {
    const start = core.parseInstallLog('[x] install start: pid=1 target=/A.app');
    assert.equal(start.started, true);
    assert.equal(start.done, false);

    const backup = core.parseInstallLog('[x] 旧版本已备份：/A.app.old-1');
    assert.equal(core.macProgressFromLog('[x] 旧版本已备份：/A.app.old-1').phase, 'replacing');
    assert.equal(backup.backupDone, true);

    const verifying = core.macProgressFromLog('[x] install done');
    assert.equal(verifying.phase, 'verifying');

    const rolled = core.macProgressFromLog('[x] 回滚完成');
    assert.equal(rolled.phase, 'error');

    assert.equal(core.macProgressFromLog(''), null);
    assert.equal(core.macProgressFromLog('随便一行'), null);
});

test('运行时复制：硬链接失败回退复制，两边都失败才算失败', () => {
    const linked = core.copyFilePreferLink({
        src: 'a', dest: 'b', mode: 'link',
        link: () => {},
        copy: () => { throw new Error('不该走到这里'); },
    });
    assert.deepEqual(linked, { ok: true, strategy: 'link' });

    const fallback = core.copyFilePreferLink({
        src: 'a', dest: 'b', mode: 'link',
        link: () => { const err = new Error('EXDEV: cross-device link not permitted'); throw err; },
        copy: () => {},
    });
    assert.equal(fallback.ok, true);
    assert.equal(fallback.strategy, 'copy');
    assert.match(fallback.linkError, /EXDEV/);

    const bothFail = core.copyFilePreferLink({
        src: 'a', dest: 'b', mode: 'link',
        link: () => { throw new Error('link boom'); },
        copy: () => { throw new Error('copy boom'); },
    });
    assert.equal(bothFail.ok, false);
    assert.match(bothFail.error, /copy boom/);

    const plainCopy = core.copyFilePreferLink({
        src: 'a', dest: 'b', mode: 'copy',
        link: () => { throw new Error('不该硬链接'); },
        copy: () => {},
    });
    assert.equal(plainCopy.strategy, 'copy');
});

test('mac .app 复制：cp -c 克隆失败回退 fs.cp', () => {
    const cloned = core.cloneAppPreferClone({ src: '/A.app', dest: '/B.app', clone: () => {}, copy: () => { throw new Error('nope'); } });
    assert.equal(cloned.strategy, 'clone');

    const fallback = core.cloneAppPreferClone({
        src: '/A.app', dest: '/B.app',
        clone: () => { throw new Error('cp: -c not supported'); },
        copy: () => {},
    });
    assert.equal(fallback.ok, true);
    assert.equal(fallback.strategy, 'copy');
    assert.match(fallback.cloneError, /-c not supported/);

    const failed = core.cloneAppPreferClone({
        src: '/A.app', dest: '/B.app',
        clone: () => { throw new Error('clone boom'); },
        copy: () => { throw new Error('copy boom'); },
    });
    assert.equal(failed.ok, false);
});

test('Windows 运行时计划：exe 改名、拒收主应用 app.asar/backend、dll 走复制', () => {
    const items = core.windowsRuntimePlan({
        installDir: 'C:\\NOVAI',
        exeName: 'Shotpad.exe',
        topLevel: ['Shotpad.exe', 'ffmpeg.dll', 'resources.pak', 'LICENSE', 'novai-electron.log', 'unins000.exe'],
        resources: ['app.asar', 'app.asar.unpacked', 'app', 'backend', 'app-update.yml', 'icons'],
        locales: ['en-US.pak', 'zh-CN.pak'],
    });
    const names = items.map((item) => item.to);
    assert.ok(names.includes('NOVAI-Updater.exe'), 'exe 必须改名成异名，NSIS 的 taskkill 打不到');
    assert.ok(!names.includes('Shotpad.exe'));
    assert.ok(!names.includes(path.join('resources', 'app.asar')), '不能带主应用代码');
    assert.ok(!names.includes(path.join('resources', 'backend')), 'backend 对 helper 没用');
    assert.ok(!names.includes(path.join('resources', 'app')), '主应用的 resources/app 不能被带进副本');
    assert.ok(!names.includes('unins000.exe'));
    assert.ok(!names.includes('novai-electron.log'));
    assert.ok(names.includes('locales/en-US.pak'));
    assert.ok(names.includes(path.join('resources', 'icons')));

    const byName = new Map(items.map((item) => [item.to, item]));
    assert.equal(byName.get('NOVAI-Updater.exe').mode, 'copy');
    assert.equal(byName.get('ffmpeg.dll').mode, 'copy');
    assert.equal(byName.get('resources.pak').mode, 'copy');
    assert.equal(byName.get('LICENSE').mode, 'link');
});

test('状态文件读写：helper 的 state/progress 落在 <userData>/updater 下', () => {
    const userData = tmpDir('novai-userdata');
    const paths = host.helperPaths(userData);
    assert.equal(paths.dir, path.join(userData, 'updater'));
    assert.equal(paths.statePath, path.join(userData, 'updater', 'helper-state.json'));
    assert.equal(paths.progressPath, path.join(userData, 'updater', 'helper-progress.json'));
    assert.equal(paths.logPath, path.join(userData, 'updater', 'helper.log'));

    host.writeHelperState(paths, {
        mode: 'nsis', fromVersion: '2.0.32', toVersion: '2.0.33', appPid: 99,
        installDir: 'C:\\NOVAI', installerPath: 'C:\\x.exe', installerArgs: ['/S'],
        versionFile: 'C:\\NOVAI\\resources\\backend\\VERSION',
        exePath: 'C:\\NOVAI\\NOVAI.exe',
    });
    const saved = JSON.parse(fs.readFileSync(paths.statePath, 'utf8'));
    assert.equal(saved.toVersion, '2.0.33');
    assert.equal(saved.appPid, 99);

    host.resetHelperProgress(paths, core.progressFor('replacing'));
    const progress = host.readHelperProgress(paths);
    assert.equal(progress.phase, 'replacing');
    assert.equal(progress.step, 1);
});

test('运行时复用：标记匹配且文件齐全时不再重做副本', () => {
    const userData = tmpDir('novai-runtime');
    const paths = host.helperPaths(userData);
    const exe = host.runtimeExecutable('win32', paths.runtimeDir, 'C:\\NOVAI\\NOVAI.exe');
    fs.mkdirSync(path.join(paths.runtimeDir, 'resources', 'app'), { recursive: true });
    fs.writeFileSync(exe, 'fake');
    fs.chmodSync(exe, 0o755);
    fs.writeFileSync(path.join(paths.runtimeDir, 'resources', 'app', 'package.json'), '{}');
    host.writeJsonAtomic(paths.markerPath, { runtimeVersion: core.RUNTIME_VERSION, platform: 'win32' });

    const result = host.ensureHelperRuntime({ platform: 'win32', execPath: 'C:\\NOVAI\\NOVAI.exe', userData });
    assert.equal(result.ok, true);
    assert.equal(result.strategy, 'reused');
    assert.equal(result.runtimeExe, exe);
});

test('运行时准备失败：不是从 .app 里跑（mac）时给出可读错误，不抛', () => {
    const userData = tmpDir('novai-runtime-fail');
    const result = host.ensureHelperRuntime({ platform: 'darwin', execPath: '/usr/local/bin/electron', userData });
    assert.equal(result.ok, false);
    assert.match(result.error, /不是从 \.app 里运行/);
});

test('运行时准备失败：Windows 安装目录里没有 Electron 文件时不抛', () => {
    const userData = tmpDir('novai-runtime-win');
    const installDir = tmpDir('novai-win-install');
    const result = host.ensureHelperRuntime({ platform: 'win32', execPath: path.join(installDir, 'Shotpad.exe'), userData });
    assert.equal(result.ok, false);
    assert.match(result.error, /运行时/);
});

test('helper 启动参数：固定 --novai-helper 与状态目录，且拿不到可执行文件时直接失败', () => {
    const userData = tmpDir('novai-spawn');
    const paths = host.helperPaths(userData);
    const missing = host.spawnHelper({ runtimeExe: path.join(paths.runtimeDir, 'nope.exe'), stateDir: paths.dir });
    assert.equal(missing.ok, false);
    assert.match(missing.error, /不存在或不可执行/);

    const noDir = host.spawnHelper({ runtimeExe: process.execPath, stateDir: '' });
    assert.equal(noDir.ok, false);

    if (process.platform !== 'win32') {
        const binDir = tmpDir('novai-spawn-bin');
        const fake = path.join(binDir, 'fake-helper.sh');
        fs.writeFileSync(fake, '#!/bin/sh\nexit 0\n');
        fs.chmodSync(fake, 0o755);
        const spawned = host.spawnHelper({ runtimeExe: fake, stateDir: paths.dir });
        assert.equal(spawned.ok, true);
        assert.deepEqual(spawned.args, ['--novai-helper', '--novai-helper-state=' + paths.dir]);
    }
});

test('主题归一化：只认 dark/light，大小写与空白容错，其它值丢弃', () => {
    assert.equal(core.normalizeTheme('dark'), 'dark');
    assert.equal(core.normalizeTheme(' light '), 'light');
    assert.equal(core.normalizeTheme('LIGHT'), 'light');
    assert.equal(core.normalizeTheme(''), '');
    assert.equal(core.normalizeTheme(null), '');
    assert.equal(core.normalizeTheme(undefined), '');
    assert.equal(core.normalizeTheme('blue'), '');
    assert.equal(core.normalizeTheme(1), '');
    assert.equal(core.normalizeTheme({ theme: 'dark' }), '');
    assert.deepEqual(core.THEMES, ['dark', 'light']);
});

test('主题色兜底表：深色 #0c0c0c/#141416、浅色 #f5f5f7/#ffffff（与 App.vue 一致）', () => {
    assert.deepEqual(core.THEME_PALETTE.dark, { bg: '#0c0c0c', panel: '#141416' });
    assert.deepEqual(core.THEME_PALETTE.light, { bg: '#f5f5f7', panel: '#ffffff' });
    assert.deepEqual(core.themePalette('dark'), { bg: '#0c0c0c', panel: '#141416' });
    assert.deepEqual(core.themePalette('light'), { bg: '#f5f5f7', panel: '#ffffff' });
    // 主题为空/非法时按兜底主题（dark）给固定表。
    assert.deepEqual(core.themePalette(''), { bg: '#0c0c0c', panel: '#141416' });
});

test('颜色归一化：只接受不透明 #rrggbb / #rgb / rgb() / rgba(...,1)，其余丢弃', () => {
    assert.equal(core.normalizeColor('#0C0C0C'), '#0c0c0c');
    assert.equal(core.normalizeColor(' #141416 '), '#141416');
    assert.equal(core.normalizeColor('#fff'), '#ffffff');
    assert.equal(core.normalizeColor('rgb(12, 12, 12)'), '#0c0c0c');
    assert.equal(core.normalizeColor('rgba(20,20,22,1)'), '#141416');
    assert.equal(core.normalizeColor('rgb(255,0,128)'), '#ff0080');
    assert.equal(core.normalizeColor('rgba(0, 0, 0, 0)'), '', '透明不能当底色');
    assert.equal(core.normalizeColor('rgba(12,12,12,0.5)'), '', '半透明会算错合成色');
    assert.equal(core.normalizeColor('transparent'), '');
    assert.equal(core.normalizeColor('#12345'), '');
    assert.equal(core.normalizeColor('var(--shell-bg)'), '');
    assert.equal(core.normalizeColor(''), '');
    assert.equal(core.normalizeColor(null), '');
});

test('渲染进程取色表达式：读 .shell/.stage 的 --shell-bg/--stage-bg 与 localStorage 主题', () => {
    const script = core.THEME_PROBE_SCRIPT;
    assert.match(script, /--shell-bg/);
    assert.match(script, /--stage-bg/);
    assert.match(script, /\.shell/);
    assert.match(script, /\.stage/);
    assert.match(script, /backgroundColor/);
    assert.match(script, /studio_theme/);
    assert.match(script, /canvas_theme/);
    assert.match(script, /getComputedStyle/);
});

test('取色解析：合法值原样取，缺主题/坏颜色回退固定表（旧状态/取不到都不崩）', () => {
    const dark = core.parseThemeProbe('{"theme":"dark","bg":"#0c0c0c","panel":"#141416"}');
    assert.deepEqual(dark, { theme: 'dark', bg: '#0c0c0c', panel: '#141416' });

    const light = core.parseThemeProbe('{"theme":"LIGHT","bg":"rgb(245, 245, 247)","panel":"#ffffff"}');
    assert.deepEqual(light, { theme: 'light', bg: '#f5f5f7', panel: '#ffffff' });

    // 主题合法但颜色读不到 → 该主题固定表。
    assert.deepEqual(core.parseThemeProbe('{"theme":"light"}'), { theme: 'light', bg: '#f5f5f7', panel: '#ffffff' });
    // 取色脚本返回空串 / 坏 JSON / 半透明色 → 全部回退固定表。
    assert.deepEqual(core.parseThemeProbe(''), { theme: 'dark', bg: '#0c0c0c', panel: '#141416' });
    assert.deepEqual(core.parseThemeProbe('not json', 'dark'), { theme: 'dark', bg: '#0c0c0c', panel: '#141416' });
    assert.deepEqual(core.parseThemeProbe('{"theme":"dark","bg":"rgba(0,0,0,0)","panel":"rgba(1,2,3,.4)"}'),
        { theme: 'dark', bg: '#0c0c0c', panel: '#141416' });
    // 主题读不到（当空）时用系统主题当默认。
    assert.deepEqual(core.parseThemeProbe('{"bg":"#101010"}', 'light'), { theme: 'light', bg: '#101010', panel: '#ffffff' });
    assert.deepEqual(core.parseThemeProbe(null, 'light'), { theme: 'light', bg: '#f5f5f7', panel: '#ffffff' });
});

test('状态文件主题：合法值保留，非法/缺省为空串且不影响必需字段校验', () => {
    const light = core.buildState({ theme: 'light', themeBg: '#F5F5F7', themePanel: 'rgb(255,255,255)' });
    assert.equal(light.theme, 'light');
    assert.equal(light.themeBg, '#f5f5f7');
    assert.equal(light.themePanel, '#ffffff');
    assert.equal(core.buildState({ theme: ' Dark ' }).theme, 'dark');
    assert.equal(core.buildState({ theme: 'sepia' }).theme, '');
    assert.equal(core.buildState({}).theme, '');
    assert.equal(core.buildState({ themeBg: 'rgba(0,0,0,0)' }).themeBg, '');
    // 主题/颜色缺失不能让状态文件变成不可用（老版本写出来的状态没有这几个字段）。
    const state = {
        mode: 'nsis', toVersion: '2.0.33', appPid: 9, installDir: 'C:\\N',
        installerPath: 'C:\\x.exe', installerArgs: ['/S'],
        versionFile: 'C:\\N\\VERSION', exePath: 'C:\\N\\NOVAI.exe',
    };
    const legacy = core.normalizeState(state);
    assert.equal(legacy.ok, true);
    assert.equal(legacy.state.theme, '');
    assert.equal(legacy.state.themeBg, '');
    assert.equal(legacy.state.themePanel, '');
    assert.equal(core.normalizeState(Object.assign({}, state, { theme: 'light', themeBg: '#f5f5f7' })).state.themeBg, '#f5f5f7');
});

test('进度主题：render(state) 兜底切换用，缺省为空串', () => {
    assert.equal(core.progressFor('waiting', { theme: 'light', themeBg: '#f5f5f7', themePanel: '#ffffff' }).theme, 'light');
    assert.equal(core.progressFor('waiting', { themeBg: '#0C0C0C' }).themeBg, '#0c0c0c');
    assert.equal(core.progressFor('waiting').theme, '');
    assert.equal(core.normalizeProgress({ phase: 'replacing', theme: 'LIGHT' }).theme, 'light');
    assert.equal(core.normalizeProgress({ phase: 'replacing', theme: 'x' }).theme, '');
    assert.equal(core.normalizeProgress({ phase: 'replacing' }).theme, '');
    assert.equal(core.normalizeProgress({ phase: 'replacing', themeBg: '#141416' }).themeBg, '#141416');
});

test('状态文件往返：theme/themeBg/themePanel 原样落盘并被 helper 读回', () => {
    const userData = tmpDir('novai-theme');
    const paths = host.helperPaths(userData);
    const cases = [
        { theme: 'dark', themeBg: '#0c0c0c', themePanel: '#141416' },
        { theme: 'light', themeBg: '#f5f5f7', themePanel: '#ffffff' },
    ];
    for (const item of cases) {
        host.writeHelperState(paths, {
            mode: 'nsis', toVersion: '2.0.33', appPid: 1, installDir: 'C:\\N',
            installerPath: 'C:\\x.exe', installerArgs: ['/S'],
            versionFile: 'C:\\N\\VERSION', exePath: 'C:\\N\\NOVAI.exe',
            theme: item.theme, themeBg: item.themeBg, themePanel: item.themePanel,
        });
        const saved = JSON.parse(fs.readFileSync(paths.statePath, 'utf8'));
        assert.equal(saved.theme, item.theme);
        assert.equal(saved.themeBg, item.themeBg);
        assert.equal(saved.themePanel, item.themePanel);
    }
});

test('main.js：主题取自 localStorage，底色取 core 的取色表达式，回退固定表并写进状态', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    assert.match(source, /nativeTheme\.shouldUseDarkColors/);
    assert.match(source, /executeJavaScript\(updateHelperCore\.THEME_PROBE_SCRIPT\)/);
    assert.match(source, /updateHelperCore\.parseThemeProbe\(/);
    assert.match(source, /themeBg: themeInfo\.bg/);
    assert.match(source, /themePanel: themeInfo\.panel/);
    const coreSource = fs.readFileSync(path.join(__dirname, '..', 'update-helper', 'core.js'), 'utf8');
    assert.match(coreSource, /studio_theme/);
    assert.match(coreSource, /canvas_theme/);
    // 两个写状态的地方都要带上主题与两个颜色。
    const windowsState = source.slice(source.indexOf('async function startHelperForWindowsUpdate'), source.indexOf('// mac：install.sh'));
    assert.match(windowsState, /await resolveUpdateHelperTheme\(\)/);
    assert.match(windowsState, /theme: themeInfo\.theme/);
    const macState = source.slice(source.indexOf('async function startHelperForMacUpdate'), source.indexOf('async function applyUpdateNow'));
    assert.match(macState, /await resolveUpdateHelperTheme\(\)/);
    assert.match(macState, /theme: themeInfo\.theme/);
});

test('helper 主进程：窗口底色取 state 的真实壳底色，缺省回退固定表，不出现纯黑', () => {
    const helperSource = fs.readFileSync(path.join(__dirname, '..', 'update-helper', 'main.js'), 'utf8');
    assert.match(helperSource, /backgroundColor: helperColors\.bg/);
    assert.match(helperSource, /core\.themePalette\(theme\)/);
    assert.match(helperSource, /core\.normalizeColor\(bg\) \|\| palette\.bg/);
    assert.ok(!/'#000000'/.test(helperSource), '深色不是纯黑，不能再出现 #000000');
    assert.ok(!/#060709/i.test(helperSource), '窗口底色不应再有旧的 #060709');
    assert.match(helperSource, /'--novai-helper-bg=' \+ helperColors\.bg/);
    assert.match(helperSource, /'--novai-helper-panel=' \+ helperColors\.panel/);
    assert.match(helperSource, /themeBg: helperColors\.bg/);
    assert.match(helperSource, /themePanel: helperColors\.panel/);
    const preloadSource = fs.readFileSync(path.join(__dirname, '..', 'update-helper', 'preload.js'), 'utf8');
    assert.match(preloadSource, /--novai-helper-theme=/);
    assert.match(preloadSource, /--novai-helper-bg=/);
    assert.match(preloadSource, /--novai-helper-panel=/);
    assert.match(preloadSource, /exposeInMainWorld\('novaiHelperTheme'/);
    assert.match(preloadSource, /exposeInMainWorld\('novaiHelperBg'/);
    assert.match(preloadSource, /exposeInMainWorld\('novaiHelperPanel'/);
    assert.match(preloadSource, /'#0c0c0c'/, 'preload 的兜底底板是 #0c0c0c');
    // 兜底页也跟随主题色与两个暴露值，且在首帧前生效。
    const fallbackSource = fs.readFileSync(path.join(__dirname, '..', 'update-helper', 'fallback.html'), 'utf8');
    assert.match(fallbackSource, /background: var\(--bg, #0c0c0c\)/);
    assert.match(fallbackSource, /novaiHelperTheme/);
    assert.match(fallbackSource, /novaiHelperBg/);
    assert.match(fallbackSource, /novaiHelperPanel/);
    assert.ok(!/#060709/i.test(fallbackSource), '兜底页不应再有旧的 #060709');
    assert.ok(!/background: #000000/i.test(fallbackSource), '兜底页深色不再是纯黑');
});

test('main.js：helper 分流在 requestSingleInstanceLock 之前，且入口指向 update-helper/main.js', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    const branchAt = source.indexOf("process.argv.indexOf('--novai-helper')");
    const lockAt = source.indexOf('app.requestSingleInstanceLock()');
    assert.ok(branchAt > 0, 'main.js 里没有 helper 分流');
    assert.ok(lockAt > branchAt, 'helper 分流必须在拿单实例锁之前，否则会抢主应用的锁');
    assert.match(source, /require\('\.\/update-helper\/main\.js'\)\.start\(process\.argv\)/);
    assert.match(source, /startHelperForWindowsUpdate\(version\)/);
    assert.match(source, /autoUpdater\.autoInstallOnAppQuit = false/);
});

test('打包配置：helper 页面进 extraResources，主进程能 require 的模块进 files', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    assert.ok(pkg.build.files.includes('update-helper-host.js'), 'main.js require 的 host 必须随包');
    assert.ok(pkg.build.files.includes('update-helper/**'), 'helper 主进程/页面要能进 asar（--novai-helper 分流用）');
    assert.ok(
        pkg.build.extraResources.some((item) => item.from === 'update-helper' && item.to === 'update-helper'),
        '便携运行时副本要把 update-helper 作为 resources/app，必须走 extraResources 出包',
    );
});

test('isPidAlive：不存在的 pid 返回 false，自己返回 true', () => {
    assert.equal(host.isPidAlive(0), false);
    assert.equal(host.isPidAlive(process.pid), true);
    assert.equal(host.isPidAlive(999999999), false);
});

/* 回归 2.0.35 / 2.0.36：两次真机升级都报「没有 helper 可执行文件」。
   原因：后台预准备成功后，第二次调用（点「立即重启」）的缓存分支只返回 { ok: true, cached: true }，
   丢了 runtimeExe。这里把 main.js 的 helper 运行时准备整段放进 vm 真跑，复现真实调用顺序。 */
function loadHelperRuntimeGate(ensureHelperRuntime) {
    const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    const start = source.indexOf('let helperRuntimeReady');
    const end = source.indexOf('function resolveUpdateHelperTheme', start);
    assert.ok(start > 0 && end > start, 'main.js 里应能定位 helper 运行时准备段');
    const sandbox = {
        app: { getPath: () => '/tmp/novai-helper-test-userdata', getVersion: () => '2.0.37' },
        process: {
            platform: 'darwin',
            execPath: '/Applications/NOVAI.app/Contents/MacOS/NOVAI',
            resourcesPath: '/Applications/NOVAI.app/Contents/Resources',
        },
        clog: () => {},
        updateHelperHost: { ensureHelperRuntime },
    };
    vm.createContext(sandbox);
    vm.runInContext(
        source.slice(start, end) + '\nglobalThis.__prepareHelperRuntimeInBackground = prepareHelperRuntimeInBackground;',
        sandbox,
    );
    return sandbox.__prepareHelperRuntimeInBackground;
}

test('helper 运行时准备：后台已就绪后，点重启的再次调用仍要带上 runtimeExe', async () => {
    const runtimeExe = '/tmp/novai-helper-test/NOVAI-Updater.app/Contents/MacOS/NOVAI';
    let ensureCalls = 0;
    const prepare = loadHelperRuntimeGate(async () => {
        ensureCalls += 1;
        return { ok: true, strategy: 'reused', runtimeExe, durationMs: 1 };
    });

    const first = await prepare('package-ready');
    assert.equal(first.ok, true);
    assert.equal(first.runtimeExe, runtimeExe);

    // 真实顺序：下载完成先 package-ready，用户点「立即重启」再 mac-apply-now。
    const second = await prepare('mac-apply-now');
    assert.equal(second.ok, true, '缓存分支要返回 ok:true');
    assert.equal(second.runtimeExe, runtimeExe, '缓存命中时不能丢 runtimeExe（否则 spawnHelper 报「没有 helper 可执行文件」）');
    assert.equal(ensureCalls, 1, '缓存命中不该重复准备运行时');
});

test('helper 运行时准备：上次失败后下一次会重试，不会卡在失败缓存', async () => {
    let ensureCalls = 0;
    const prepare = loadHelperRuntimeGate(async () => {
        ensureCalls += 1;
        if (ensureCalls === 1) return { ok: false, error: '模拟失败' };
        return { ok: true, strategy: 'copy', runtimeExe: '/tmp/novai-helper-test/runtime/NOVAI-Updater' };
    });

    const first = await prepare('package-ready');
    assert.equal(first.ok, false);
    const second = await prepare('mac-apply-now');
    assert.equal(second.ok, true);
    assert.equal(second.runtimeExe, '/tmp/novai-helper-test/runtime/NOVAI-Updater');
    assert.equal(ensureCalls, 2);
});

