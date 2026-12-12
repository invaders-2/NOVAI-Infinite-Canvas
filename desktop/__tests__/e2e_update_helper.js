#!/usr/bin/env node
/*
 * 端到端自测：用假安装器 / 假 install.log 把 helper 的四种结局跑通，不碰真实安装包和安装目录。
 *
 *   node desktop/__tests__/e2e_update_helper.js
 *
 * 场景：
 *   success        NSIS 模式，假安装器写 VERSION → 退出码 0
 *   failure        NSIS 模式，假安装器不改 VERSION → 退出码 1
 *   mac-success    install-script 模式，install.log 先 start/备份、后 install done，Info.plist 变成目标版本
 *   mac-rollback   install-script 模式，install.log 出现「回滚完成」
 * 每个场景都断言 helper-progress.json 的最终 phase，并截一张窗口图留证。
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const core = require('../update-helper/core');
const host = require('../update-helper-host');

const ROOT = process.env.NOVAI_E2E_ROOT || path.join(os.tmpdir(), 'novai-update-helper-e2e');
const TARGET_VERSION = '2.0.33';
const FROM_VERSION = '2.0.32';
const electronBinary = require('electron');

function mkdirp(dir) {
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function writeFile(file, body, mode) {
    mkdirp(path.dirname(file));
    fs.writeFileSync(file, body, mode ? { mode } : undefined);
    if (mode) fs.chmodSync(file, mode);
    return file;
}

function prepareNsis(dir, outcome) {
    const installDir = mkdirp(path.join(dir, 'install'));
    const versionFile = path.join(installDir, 'resources', 'backend', 'VERSION');
    writeFile(versionFile, FROM_VERSION + '\n');
    const argsLog = path.join(dir, 'installer-args.log');
    const installer = path.join(dir, 'fake-installer.js');
    const body = [
        '#!/usr/bin/env node',
        "'use strict';",
        'const fs = require("fs");',
        'fs.appendFileSync(' + JSON.stringify(argsLog) + ', JSON.stringify(process.argv.slice(2)) + "\\n");',
        outcome === 'success'
            ? 'fs.mkdirSync(' + JSON.stringify(path.dirname(versionFile)) + ', { recursive: true });\n' +
              'fs.writeFileSync(' + JSON.stringify(versionFile) + ', ' + JSON.stringify(TARGET_VERSION + '\n') + ');\n' +
              'process.exit(0);'
            : 'process.exit(1);',
        '',
    ].join('\n');
    writeFile(installer, body, 0o755);
    const reopenedLog = path.join(dir, 'reopened.log');
    const exePath = writeFile(path.join(dir, 'fake-app.sh'), '#!/bin/sh\necho reopened >> ' + JSON.stringify(reopenedLog) + '\nexit 0\n', 0o755);
    const state = {
        mode: 'nsis',
        fromVersion: FROM_VERSION,
        toVersion: TARGET_VERSION,
        // 主应用早已退出：用一个不可能存在的 pid，helper 会立刻进入下一步。
        appPid: 999999,
        installDir,
        installerPath: installer,
        installerArgs: core.installerArgsFor({ installDir }),
        versionFile,
        exePath,
    };
    return {
        state,
        versionFile,
        reopened: reopenedLog,
        installerArgsSeen: () => (fs.existsSync(argsLog) ? fs.readFileSync(argsLog, 'utf8').trim() : ''),
    };
}

function prepareMac(dir, outcome) {
    // exePath 故意不带 .app：失败态的「重新打开」在测试里不应该弹出 Finder，只验证错误态本身。
    const exePath = writeFile(path.join(dir, 'fake-novai'), '#!/bin/sh\nexit 0\n', 0o755);
    const appPath = path.join(dir, 'Fake.app');
    const plistPath = path.join(appPath, 'Contents', 'Info.plist');
    writeFile(plistPath, [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<plist version="1.0"><dict>',
        '<key>CFBundleShortVersionString</key><string>' + FROM_VERSION + '</string>',
        '</dict></plist>',
        '',
    ].join('\n'));
    const installLog = path.join(dir, 'updates', 'install.log');
    writeFile(installLog, '[' + new Date().toISOString() + '] 安装脚本已生成，等待进程 1 退出\n'
        + '[' + new Date().toISOString() + '] install start: pid=1 target=' + appPath + '\n'
        + '[' + new Date().toISOString() + '] 旧版本已备份：' + appPath + '.old-1\n');
    if (outcome === 'success') {
        setTimeout(() => {
            fs.writeFileSync(installLog, fs.readFileSync(installLog, 'utf8') + '[' + new Date().toISOString() + '] install done\n');
            fs.writeFileSync(plistPath, [
                '<?xml version="1.0" encoding="UTF-8"?>',
                '<plist version="1.0"><dict>',
                '<key>CFBundleShortVersionString</key><string>' + TARGET_VERSION + '</string>',
                '</dict></plist>',
                '',
            ].join('\n'));
        }, 1500).unref();
    } else {
        setTimeout(() => {
            fs.writeFileSync(installLog, fs.readFileSync(installLog, 'utf8') + '[' + new Date().toISOString() + '] 回滚完成\n');
        }, 1200).unref();
    }
    const state = {
        mode: 'install-script',
        fromVersion: FROM_VERSION,
        toVersion: TARGET_VERSION,
        appPid: 999999,
        installDir: path.dirname(appPath),
        installLog,
        versionFile: plistPath,
        exePath,
        appBundlePath: '',
    };
    return { state, versionFile: plistPath, reopened: '', installerArgsSeen: () => '' };
}

function scenario(name) {
    const dir = mkdirp(path.join(ROOT, name));
    for (const entry of fs.readdirSync(dir)) fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
    return dir;
}

function waitForFile(file, timeoutMs) {
    return new Promise((resolve) => {
        const startedAt = Date.now();
        const timer = setInterval(() => {
            let size = 0;
            try { size = fs.statSync(file).size; } catch (_) { size = 0; }
            if (size > 0) {
                clearInterval(timer);
                resolve(true);
                return;
            }
            if (Date.now() - startedAt >= timeoutMs) {
                clearInterval(timer);
                resolve(false);
            }
        }, 100);
    });
}

function waitForFinalProgress(progressPath, child, timeoutMs) {
    return new Promise((resolve, reject) => {
        const startedAt = Date.now();
        let exited = null;
        child.on('exit', (code) => { exited = code; });
        const timer = setInterval(() => {
            let progress = null;
            try { progress = host.readHelperProgress({ progressPath: progressPath }); } catch (_) {}
            const final = progress && (progress.phase === 'done' || progress.phase === 'error');
            if (final) {
                clearInterval(timer);
                const finish = () => resolve({ progress, exited });
                if (progress.phase === 'done') setTimeout(finish, 2200);
                else finish();
                return;
            }
            if (Date.now() - startedAt >= timeoutMs) {
                clearInterval(timer);
                reject(new Error('等待 helper 结束超时，最后进度=' + JSON.stringify(progress) + '，child exit=' + exited));
            }
        }, 150);
    });
}

async function runScenario(name, setup, expectedPhase) {
    const dir = scenario(name);
    const prepared = setup(dir);
    const userData = path.join(dir, 'userData');
    const paths = host.helperPaths(userData);
    host.writeHelperState(paths, core.buildState(prepared.state));
    host.resetHelperProgress(paths, core.progressFor('waiting'));
    const out = fs.openSync(path.join(dir, 'helper-stdout.log'), 'w');
    const child = spawn(electronBinary, [path.join(__dirname, '..'), '--novai-helper', '--novai-helper-state=' + paths.dir], {
        env: Object.assign({}, process.env, {
            ELECTRON_RUN_AS_NODE: undefined,
            NOVAI_HELPER_APP_EXIT_TIMEOUT_MS: '3000',
            NOVAI_HELPER_INSTALLER_TIMEOUT_MS: '5000',
            NOVAI_HELPER_VERSION_TIMEOUT_MS: '4000',
            NOVAI_HELPER_SCRIPT_TIMEOUT_MS: '8000',
            NOVAI_HELPER_SCREENSHOT: path.join(ROOT, name + '.png'),
            NOVAI_HELPER_SCREENSHOT_DELAY: expectedPhase === 'error' ? '4500' : '2200',
        }),
        stdio: ['ignore', out, out],
        detached: false,
    });
    const result = await waitForFinalProgress(paths.progressPath, child, 25000);
    await waitForFile(path.join(ROOT, name + '.png'), 6000);
    await new Promise((resolve) => setTimeout(resolve, 500));
    try { child.kill('SIGTERM'); } catch (_) {}
    fs.closeSync(out);
    const summary = {
        scenario: name,
        phase: result.progress.phase,
        step: result.progress.step,
        title: result.progress.title,
        message: result.progress.message,
        error: result.progress.error,
        expectedPhase,
        version: fs.existsSync(prepared.versionFile) ? fs.readFileSync(prepared.versionFile, 'utf8').replace(/\s+/g, ' ').slice(0, 120) : '',
        installerArgsSeen: prepared.installerArgsSeen(),
        reopened: prepared.reopened && fs.existsSync(prepared.reopened) ? fs.readFileSync(prepared.reopened, 'utf8').trim() : '(没有重新打开)',
        helperLog: paths.logPath,
        screenshot: path.join(ROOT, name + '.png'),
        exited: result.exited,
    };
    fs.writeFileSync(path.join(ROOT, name + '-result.json'), JSON.stringify(summary, null, 2));
    console.log(JSON.stringify(summary, null, 2));
    if (summary.phase !== expectedPhase) {
        throw new Error('场景 ' + name + ' 期望 ' + expectedPhase + '，实际 ' + summary.phase);
    }
    return summary;
}

(async () => {
    mkdirp(ROOT);
    const results = [];
    results.push(await runScenario('success', (dir) => prepareNsis(dir, 'success'), 'done'));
    results.push(await runScenario('failure', (dir) => prepareNsis(dir, 'failure'), 'error'));
    results.push(await runScenario('mac-success', (dir) => prepareMac(dir, 'success'), 'done'));
    results.push(await runScenario('mac-rollback', (dir) => prepareMac(dir, 'rollback'), 'error'));
    console.log('\n四种结局都符合预期：success/mac-success → done，failure/mac-rollback → error。');
    process.exit(0);
})().catch((err) => {
    console.error('端到端自测异常: ' + (err && err.stack || err));
    process.exit(1);
});
