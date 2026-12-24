#!/usr/bin/env node
/* macOS 自替换更新器回归（纯 node，不启动 Electron）：
   E1. latest-mac.yml 解析：拿到 arm64 zip 的 url / sha512；
   E2. sha512 校验：正确通过、错误拒绝；
   E3. install.sh 内容：等 PID、备份、ditto、xattr、codesign、open、回滚；
   E4. 真跑安装脚本：假 .app + sleep 进程模拟 PID，断言替换成功且旧目录被清理；
   E5. 真跑回滚：新版本不存在时 ditto 失败，旧版本必须还在；
   E6. 主进程 / preload / update.js 的接线（darwin 分支、进度事件、测试钩子）。
   跑法：node tests/test_desktop_mac_updater.js */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const { spawn, execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const mac = require(path.join(root, 'desktop/mac-updater.js'));

let pass = 0;
const fails = [];
const ok = (cond, label) => { if (cond) pass += 1; else fails.push(label); };

function writeInfoPlist(appPath, version, bundleId) {
    const plist = '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
        '<plist version="1.0"><dict>' +
        '<key>CFBundleIdentifier</key><string>' + (bundleId || 'com.novai.desktop') + '</string>' +
        '<key>CFBundleShortVersionString</key><string>' + version + '</string>' +
        '</dict></plist>\n';
    fs.mkdirSync(path.join(appPath, 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(appPath, 'Contents', 'Info.plist'), plist, 'utf8');
}

function makeFakeApp(dir, version, marker) {
    writeInfoPlist(dir, version);
    fs.writeFileSync(path.join(dir, 'Contents', marker), marker, 'utf8');
    return dir;
}

const workDirs = [];
function tmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    workDirs.push(dir);
    return dir;
}

function makeStubBin(dir) {
    fs.mkdirSync(dir, { recursive: true });
    ['open', 'codesign'].forEach((name) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, '#!/bin/sh\nprintf "[stub] ' + name + ' %s\\n" "$*" >> "' + path.join(dir, 'stub.log') + '"\nexit 0\n', 'utf8');
        fs.chmodSync(file, 0o755);
    });
    return dir;
}

const SAMPLE_YML = [
    'version: 2.0.3',
    'files:',
    '  - url: NOVAI-2.0.3-x64-mac.zip',
    '    sha512: x64SHA==',
    '    size: 111',
    '  - url: NOVAI-2.0.3-arm64-mac.zip',
    '    sha512: arm64SHA==',
    '    size: 222',
    'path: NOVAI-2.0.3-arm64-mac.zip',
    'sha512: arm64SHA==',
    "releaseDate: '2026-11-07T13:10:06.877Z'",
    '',
].join('\n');

console.log('[1] latest-mac.yml 解析');
const parsed = mac.parseLatestMacYml(SAMPLE_YML);
ok(parsed.version === '2.0.3', '解析 version');
ok(Array.isArray(parsed.files) && parsed.files.length === 2, '解析 files 两条');
const armZip = mac.pickMacZipFile(parsed.files);
ok(armZip && armZip.url === 'NOVAI-2.0.3-arm64-mac.zip', '优先取 arm64 zip');
ok(armZip && armZip.sha512 === 'arm64SHA==', 'arm64 zip 带 sha512');
ok(parsed.path === 'NOVAI-2.0.3-arm64-mac.zip' && parsed.sha512 === 'arm64SHA==', '解析顶层 path/sha512');
const absUrl = mac.resolveMacZipUrl('https://example.com/a/NOVAI-2.0.3-arm64-mac.zip', '2.0.3');
ok(absUrl === 'https://example.com/a/NOVAI-2.0.3-arm64-mac.zip', '绝对 https 地址原样使用');
const relUrl = mac.resolveMacZipUrl('NOVAI-2.0.3-arm64-mac.zip', '2.0.3');
ok(relUrl === 'https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases/download/v2.0.3/NOVAI-2.0.3-arm64-mac.zip', '相对地址拼到 Release 下载目录');
const tagUrl = mac.resolveMacZipUrl('NOVAI-2.0.3-arm64-mac.zip', '2.0.3', 'v2.0.03');
ok(tagUrl === 'https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases/download/v2.0.03/NOVAI-2.0.3-arm64-mac.zip', '带真实 tag 时优先用 tag（v2.0.03），不拼 yml 里的 2.0.3');
const tagNoV = mac.resolveMacZipUrl('NOVAI-2.0.3-arm64-mac.zip', '2.0.3', '2.0.03');
ok(tagNoV === tagUrl, 'tag 不带 v 时自动补 v');
const tagEmpty = mac.resolveMacZipUrl('NOVAI-2.0.3-arm64-mac.zip', '2.0.3', '');
ok(tagEmpty === 'https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases/download/v2.0.3/NOVAI-2.0.3-arm64-mac.zip', 'tag 为空回退旧行为（v<version>）');
ok(mac.releaseTagFromVersion('2.0.3') === 'v2.0.03' && mac.releaseTagFromVersion('1.0.143') === 'v1.0.143', '兜底 tag 按展示版本补零（2.0.3 → v2.0.03）');
let httpRejected = false;
try { mac.resolveMacZipUrl('http://example.com/a.zip', '2.0.3'); } catch (_) { httpRejected = true; }
ok(httpRejected, '拒绝非 https 地址');
ok(mac.appBundleFromExe('/Applications/NOVAI.app/Contents/MacOS/NOVAI') === '/Applications/NOVAI.app', '从 exe 反推 .app');
ok(mac.appBundleFromExe('/usr/local/bin/NOVAI') === '', '非 .app 内运行返回空串');
ok(mac.versionFromZipName('/x/NOVAI-2.0.3-arm64-mac.zip') === '2.0.3', '从 zip 名解析版本');
ok(mac.versionFromZipName('/x/NOVAI-2.0.3-beta.1-arm64-mac.zip') === '2.0.3-beta.1', '预发布版本也解析正确');

console.log('[2.5] NOVAI.app → Shotpad.app 改名安装目标');
ok(mac.resolveInstallDestination('/Applications/NOVAI.app', '/tmp/x/Shotpad.app') === '/Applications/Shotpad.app', 'NOVAI.app 升级 Shotpad.app：落点为同目录 Shotpad.app');
ok(mac.resolveInstallDestination('/Applications/novai.APP', '/tmp/x/shotpad.app') === '/Applications/shotpad.app', '改名判定大小写不敏感（保留新包名大小写）');
ok(mac.resolveInstallDestination('/Applications/Shotpad.app', '/tmp/x/Shotpad.app') === '/Applications/Shotpad.app', 'Shotpad.app 自身升级不改路径');
ok(mac.resolveInstallDestination('/Applications/NOVAI.app', '/tmp/x/NOVAI.app') === '/Applications/NOVAI.app', '同名 NOVAI 升级不改路径');
ok(mac.resolveInstallDestination('/Applications/Shotpad.app', '/tmp/x/NOVAI.app') === '/Applications/Shotpad.app', '不会从 Shotpad.app 改回 NOVAI.app');

console.log('[2] sha512 校验');
const hashDir = tmpDir('novai-sha512-');
const hashFile = path.join(hashDir, 'payload.bin');
fs.writeFileSync(hashFile, Buffer.from('novai-self-update-fixture'));
const goodSha = crypto.createHash('sha512').update(fs.readFileSync(hashFile)).digest('base64');
(async () => {
    ok(await mac.verifySha512(hashFile, goodSha), '正确的 sha512 通过');
    ok(!(await mac.verifySha512(hashFile, 'AAAA' + goodSha.slice(4))), '错误的 sha512 被拒绝');
    ok(!(await mac.verifySha512(path.join(hashDir, 'missing.bin'), goodSha)), '文件不存在时拒绝');

    console.log('[3] install.sh 内容');
    const scriptDir = tmpDir('novai-script-');
    const script = mac.buildInstallScript({
        pid: 4321,
        targetApp: path.join(scriptDir, 'NOVAI.app'),
        newApp: path.join(scriptDir, 'new', 'NOVAI.app'),
        tmpDir: scriptDir,
        logPath: path.join(scriptDir, 'install.log'),
        waitSeconds: 2,
    });
    ok(script.startsWith('#!/bin/sh'), '脚本带 shebang');
    ok(/WAIT_ATTEMPTS=4/.test(script), '等待超时按秒数换算成 0.5s 次数');
    ok(/while kill -0 "\$PID" 2>\/dev\/null; do/.test(script), '等待进程退出（kill -0 PID）');
    ok(/mv "\$TARGET" "\$BACKUP"/.test(script), 'mv 备份旧版本');
    ok(/ditto "\$NEW_APP" "\$TARGET"/.test(script), 'ditto 复制新版本');
    ok(/xattr -dr com\.apple\.quarantine "\$TARGET"/.test(script), '清 quarantine');
    ok(/codesign --force --deep --sign - "\$TARGET"/.test(script), 'ad-hoc 重签');
    ok(/open "\$TARGET"/.test(script), '重新打开');
    ok(/mv "\$BACKUP" "\$TARGET"/.test(script), 'ditto 失败时回滚分支');
    ok(/rm -rf "\$BACKUP"/.test(script) && /rm -rf "\$TMP_DIR"/.test(script), '成功后清理备份与解压目录');
    ok(!/^TARGET=\$/m.test(script), '路径变量用 shell 引号包裹');

    console.log('[3.5] NOVAI.app → Shotpad.app 改名 install.sh');
    const renameScript = mac.buildInstallScript({
        pid: 4325,
        targetApp: path.join(scriptDir, 'NOVAI.app'),
        newApp: path.join(scriptDir, 'new', 'Shotpad.app'),
        destApp: mac.resolveInstallDestination(path.join(scriptDir, 'NOVAI.app'), path.join(scriptDir, 'new', 'Shotpad.app')),
        tmpDir: scriptDir,
        logPath: path.join(scriptDir, 'install.log'),
        waitSeconds: 2,
    });
    ok(renameScript.includes("DEST='" + path.join(scriptDir, 'Shotpad.app') + "'"), '改名脚本 DEST 指向同目录 Shotpad.app');
    ok(/DEST_BACKUP="\$DEST\.old-\$PID"/.test(renameScript), 'DEST 原位置也备份为 DEST_BACKUP');
    ok(/if \[ -d "\$DEST" \]; then/.test(renameScript), 'DEST 已存在时先备份');
    ok(/ditto "\$NEW_APP" "\$DEST"/.test(renameScript), 'ditto 到 DEST 而不是旧 TARGET');
    ok(/if \[ ! -f "\$DEST\/Contents\/Info\.plist" \]; then/.test(renameScript), '校验 DEST 的 Info.plist');
    ok(/xattr -dr com\.apple\.quarantine "\$DEST"/.test(renameScript) && /codesign --force --deep --sign - "\$DEST"/.test(renameScript), '对 DEST 清 quarantine 与重签');
    ok(/open -a "\$DEST"/.test(renameScript), 'open -a 重启新版 Shotpad.app');
    ok(/rollback\(\)/.test(renameScript) && /\$BACKUP" "\$TARGET"/.test(renameScript) && /\$DEST_BACKUP" "\$DEST"/.test(renameScript), '失败时完整回滚 TARGET 与 DEST');
    ok(/rm -rf "\$DEST_BACKUP"/.test(renameScript), '成功后清理 DEST_BACKUP');
    ok(!/ditto "\$NEW_APP" "\$TARGET"/.test(renameScript), '改名场景不能把新包 ditto 进旧 NOVAI.app');
    ok(!/^TARGET=\$/m.test(renameScript), '改名路径变量同样用 shell 引号包裹');

    // 真跑安装脚本依赖 macOS 的 ditto / xattr / codesign / open（CI 的 ubuntu runner 没有）。
    if (process.platform === 'darwin') {
    console.log('[4] 真跑安装脚本：替换 + 清理');
    const runDir = tmpDir('novai-run-');
    const targetApp = makeFakeApp(path.join(runDir, 'target', 'NOVAI.app'), '2.0.2', 'old-marker');
    const newApp = makeFakeApp(path.join(runDir, 'staging', 'NOVAI.app'), '2.0.3', 'new-marker');
    const extractDir = tmpDir('novai-extract-');
    const runLog = path.join(runDir, 'install.log');
    const sleepProc = spawn('sleep', ['30'], { stdio: 'ignore' });
    let runOk = true;
    try {
        const runScript = mac.buildInstallScript({
            pid: sleepProc.pid,
            targetApp,
            newApp,
            tmpDir: extractDir,
            logPath: runLog,
            waitSeconds: 2,
        });
        const scriptPath = path.join(runDir, 'install.sh');
        fs.writeFileSync(scriptPath, runScript, { encoding: 'utf8', mode: 0o755 });
        const stubBin = makeStubBin(path.join(runDir, 'bin'));
        const startedAt = Date.now();
        execFileSync('/bin/sh', [scriptPath], {
            timeout: 30000,
            stdio: 'ignore',
            env: Object.assign({}, process.env, { PATH: stubBin + ':' + process.env.PATH }),
        });
        const elapsed = Date.now() - startedAt;
        ok(fs.existsSync(path.join(targetApp, 'Contents', 'new-marker')), '目标 .app 已替换成新版本');
        ok(!fs.existsSync(path.join(targetApp, 'Contents', 'old-marker')), '旧版本文件已被覆盖');
        ok(!fs.existsSync(targetApp + '.old-' + sleepProc.pid), '旧版本备份目录已清理');
        ok(!fs.existsSync(extractDir), '解压目录已清理');
        ok(elapsed >= 1500, '脚本确实等过进程（超时分支生效）');
        const runLogText = fs.readFileSync(runLog, 'utf8');
        ok(runLogText.includes('install done'), 'install.log 记录安装完成');
    } catch (err) {
        runOk = false;
        console.error('  替换脚本执行失败：', err && err.message);
    } finally {
        try { sleepProc.kill('SIGKILL'); } catch (_) {}
    }
    ok(runOk, '安装脚本正常退出');

    console.log('[5] 真跑安装脚本：ditto 失败自动回滚');
    const rollbackDir = tmpDir('novai-rollback-');
    const rollbackTarget = makeFakeApp(path.join(rollbackDir, 'target', 'NOVAI.app'), '2.0.2', 'keep-marker');
    const missingNewApp = path.join(rollbackDir, 'staging', 'NOVAI.app');
    const rollbackLog = path.join(rollbackDir, 'install.log');
    const sleepProc2 = spawn('sleep', ['30'], { stdio: 'ignore' });
    let rollbackExit = 0;
    try {
        const rollbackScript = mac.buildInstallScript({
            pid: sleepProc2.pid,
            targetApp: rollbackTarget,
            newApp: missingNewApp,
            tmpDir: tmpDir('novai-rollback-extract-'),
            logPath: rollbackLog,
            waitSeconds: 1,
        });
        const rollbackScriptPath = path.join(rollbackDir, 'install.sh');
        fs.writeFileSync(rollbackScriptPath, rollbackScript, { encoding: 'utf8', mode: 0o755 });
        const stubBin = makeStubBin(path.join(rollbackDir, 'bin'));
        try {
            execFileSync('/bin/sh', [rollbackScriptPath], {
                timeout: 30000,
                stdio: 'ignore',
                env: Object.assign({}, process.env, { PATH: stubBin + ':' + process.env.PATH }),
            });
        } catch (err) {
            rollbackExit = err && typeof err.status === 'number' ? err.status : 1;
        }
        ok(rollbackExit !== 0, 'ditto 失败时脚本以非零退出');
        ok(fs.existsSync(path.join(rollbackTarget, 'Contents', 'keep-marker')), '回滚后旧版本内容还在');
        ok(!fs.existsSync(rollbackTarget + '.old-' + sleepProc2.pid), '回滚后备份目录已挪回（不再残留）');
        const rollbackLogText = fs.readFileSync(rollbackLog, 'utf8');
        ok(rollbackLogText.includes('回滚完成') || rollbackLogText.includes('回滚'), 'install.log 记录回滚');
    } finally {
        try { sleepProc2.kill('SIGKILL'); } catch (_) {}
    }
    console.log('[5b] 真跑改名安装：NOVAI.app → Shotpad.app');
    const renameRunDir = tmpDir('novai-rename-run-');
    const renameTarget = makeFakeApp(path.join(renameRunDir, 'target', 'NOVAI.app'), '2.0.37', 'old-novai');
    const renameNew = makeFakeApp(path.join(renameRunDir, 'staging', 'Shotpad.app'), '2.0.38', 'new-shotpad');
    const renameDest = path.join(renameRunDir, 'target', 'Shotpad.app');
    const renameSleep = spawn('sleep', ['30'], { stdio: 'ignore' });
    try {
        const scriptText = mac.buildInstallScript({
            pid: renameSleep.pid,
            targetApp: renameTarget,
            newApp: renameNew,
            tmpDir: tmpDir('novai-rename-extract-'),
            logPath: path.join(renameRunDir, 'install.log'),
            waitSeconds: 1,
        });
        const renameScriptPath = path.join(renameRunDir, 'install.sh');
        fs.writeFileSync(renameScriptPath, scriptText, { encoding: 'utf8', mode: 0o755 });
        const renameStubBin = makeStubBin(path.join(renameRunDir, 'bin'));
        execFileSync('/bin/sh', [renameScriptPath], {
            timeout: 30000,
            stdio: 'ignore',
            env: Object.assign({}, process.env, { PATH: renameStubBin + ':' + process.env.PATH }),
        });
        ok(fs.existsSync(path.join(renameDest, 'Contents', 'new-shotpad')), '新包落在同目录 Shotpad.app');
        ok(!fs.existsSync(renameTarget), '旧 NOVAI.app 已移除（不再按旧目录名显示）');
        ok(!fs.existsSync(renameTarget + '.old-' + renameSleep.pid), '旧 NOVAI 备份已清理');
        const renameLogText = fs.readFileSync(path.join(renameRunDir, 'install.log'), 'utf8');
        ok(renameLogText.includes('install done'), '改名安装日志记录 install done');
        const renameStubLog = fs.readFileSync(path.join(renameStubBin, 'stub.log'), 'utf8');
        ok(renameStubLog.includes('-a ' + renameDest), '用 open -a 重启新版 Shotpad.app');
    } finally {
        try { renameSleep.kill('SIGKILL'); } catch (_) {}
    }

    console.log('[5c] 真跑改名安装：已有 Shotpad.app 先备份再替换');
    const bothDir = tmpDir('novai-rename-both-');
    const bothTarget = makeFakeApp(path.join(bothDir, 'target', 'NOVAI.app'), '2.0.37', 'old-novai');
    const bothDest = makeFakeApp(path.join(bothDir, 'target', 'Shotpad.app'), '2.0.36', 'old-shotpad');
    const bothNew = makeFakeApp(path.join(bothDir, 'staging', 'Shotpad.app'), '2.0.38', 'new-shotpad');
    const bothSleep = spawn('sleep', ['30'], { stdio: 'ignore' });
    try {
        const bothScript = mac.buildInstallScript({
            pid: bothSleep.pid,
            targetApp: bothTarget,
            newApp: bothNew,
            tmpDir: tmpDir('novai-rename-both-extract-'),
            logPath: path.join(bothDir, 'install.log'),
            waitSeconds: 1,
        });
        const bothScriptPath = path.join(bothDir, 'install.sh');
        fs.writeFileSync(bothScriptPath, bothScript, { encoding: 'utf8', mode: 0o755 });
        const bothStubBin = makeStubBin(path.join(bothDir, 'bin'));
        execFileSync('/bin/sh', [bothScriptPath], {
            timeout: 30000,
            stdio: 'ignore',
            env: Object.assign({}, process.env, { PATH: bothStubBin + ':' + process.env.PATH }),
        });
        ok(fs.existsSync(path.join(bothDest, 'Contents', 'new-shotpad')), '已有 Shotpad.app 被新版本替换');
        ok(!fs.existsSync(path.join(bothDest, 'Contents', 'old-shotpad')), '旧 Shotpad.app 内容不残留');
        ok(!fs.existsSync(bothTarget), '旧 NOVAI.app 已移除');
        ok(!fs.existsSync(bothDest + '.old-' + bothSleep.pid), 'DEST_BACKUP 已清理');
    } finally {
        try { bothSleep.kill('SIGKILL'); } catch (_) {}
    }

    console.log('[5d] 真跑改名回滚：缺 Info.plist 时 TARGET 与 DEST 都恢复');
    const rbDir = tmpDir('novai-rename-rollback-');
    const rbTarget = makeFakeApp(path.join(rbDir, 'target', 'NOVAI.app'), '2.0.37', 'old-novai');
    const rbDest = makeFakeApp(path.join(rbDir, 'target', 'Shotpad.app'), '2.0.36', 'old-shotpad');
    const rbNew = path.join(rbDir, 'staging', 'Shotpad.app');
    fs.mkdirSync(path.join(rbNew, 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(rbNew, 'Contents', 'half-written'), 'partial', 'utf8');
    const rbSleep = spawn('sleep', ['30'], { stdio: 'ignore' });
    let rbStatus = 0;
    try {
        const rbScript = mac.buildInstallScript({
            pid: rbSleep.pid,
            targetApp: rbTarget,
            newApp: rbNew,
            tmpDir: tmpDir('novai-rename-rollback-extract-'),
            logPath: path.join(rbDir, 'install.log'),
            waitSeconds: 1,
        });
        const rbScriptPath = path.join(rbDir, 'install.sh');
        fs.writeFileSync(rbScriptPath, rbScript, { encoding: 'utf8', mode: 0o755 });
        const rbStubBin = makeStubBin(path.join(rbDir, 'bin'));
        try {
            execFileSync('/bin/sh', [rbScriptPath], {
                timeout: 30000,
                stdio: 'ignore',
                env: Object.assign({}, process.env, { PATH: rbStubBin + ':' + process.env.PATH }),
            });
        } catch (err) {
            rbStatus = err && typeof err.status === 'number' ? err.status : 1;
        }
        ok(rbStatus !== 0, '缺 Info.plist 时改名脚本非零退出');
        ok(fs.existsSync(path.join(rbTarget, 'Contents', 'old-novai')), '回滚后旧 NOVAI.app 内容恢复');
        ok(fs.existsSync(path.join(rbDest, 'Contents', 'old-shotpad')), '回滚后原 Shotpad.app 内容恢复');
        ok(!fs.existsSync(path.join(rbDest, 'Contents', 'half-written')), '半成品已清理');
        ok(!fs.existsSync(rbTarget + '.old-' + rbSleep.pid), '回滚后 TARGET 备份不残留');
        ok(!fs.existsSync(rbDest + '.old-' + rbSleep.pid), '回滚后 DEST 备份不残留');
        ok(fs.readFileSync(path.join(rbDir, 'install.log'), 'utf8').includes('回滚完成'), 'install.log 记录回滚完成');
    } finally {
        try { rbSleep.kill('SIGKILL'); } catch (_) {}
    }
    } else {
        console.log('[4][5] 跳过真跑安装脚本：非 macOS（CI ubuntu runner）没有 ditto / codesign / open');
    }

    console.log('[6] 主进程 / preload / update.js 接线');
    const main = read('desktop/main.js');
    const preload = read('desktop/preload.js');
    const updateJs = read('web/src/lib/update.js');
    ok(/const macUpdater = require\('\.\/mac-updater'\)/.test(main), '主进程 require mac-updater');
    ok(!/showMacUpdateAvailablePrompt/.test(main), 'mac 原生更新确认框已移除（旧行为）');
    const availableAt = main.indexOf("autoUpdater.on('update-available'");
    const availableBlock = availableAt >= 0 ? main.slice(availableAt, main.indexOf("autoUpdater.on('download-progress'", availableAt)) : '';
    ok(!!availableBlock && !/dialog\.showMessageBox|showMacUpdateAvailablePrompt/.test(availableBlock), 'update-available 在 darwin 也不弹窗');
    ok(/startUpdateDownload\(info\)/.test(availableBlock), 'update-available 直接走静默下载（mac 内部转 startMacSilentDownload）');
    ok(/function startMacSilentDownload/.test(main) && /await prepareMacUpdate\(info\)/.test(main), 'mac 静默下载只下 zip 并校验，不退出应用');
    ok(/net\.request\(\{ url: url, method: 'GET', redirect: 'follow' \}\)/.test(main), '下载使用 Electron net（跟随 302）');
    ok(/createHash\('sha512'\)/.test(main) && /sha512 校验失败/.test(main), '下载同时校验 sha512');
    ok(/runCommand\('ditto', \['-x', '-k'/.test(main), 'ditto 解压');
    ok(/validateAppBundle\(newApp/.test(main), '解压后校验 .app（bundle id / 版本）');
    ok(/appBundleFromExe\(app\.getPath\('exe'\)\)/.test(main), '目标路径由 app.getPath(exe) 反推');
    ok(/buildInstallScript\(/.test(main) && /install\.sh/.test(main), '生成 install.sh');
    ok(/spawn\('\/bin\/sh', \[scriptPath\], \{ detached: true, stdio: 'ignore' \}\)/.test(main), '分离启动安装脚本');
    ok(/stopBackendForUpdate\(\)\.then\(\(\) => \{ app\.quit\(\); \}\)/.test(main), '先停后端再 app.quit（不用 app.exit）');
    ok(/NOVAI_UPDATE_ZIP/.test(main) && /NOVAI_UPDATE_TARGET/.test(main), '保留离线测试钩子（zip / target）');
    ok(/const updateTag = info && info\.tag/.test(main), '从 updateInfo.tag 取真实 Release tag');
    ok(/macUpdater\.resolveMacZipUrl\(zipFile\.url, githubVersion, updateTag\)/.test(main), '解析下载地址时把 tag 传进去');
    ok(/releaseTagFromVersion\(githubVersion\)/.test(main) && /altUrls\.push\(altUrl\)/.test(main), '非 2xx 时用补零 tag 再试一次');
    ok(/改用备用地址重试/.test(main) && /下载失败\(/.test(main), '两次尝试都写日志');
    ok(/novai:update-progress/.test(main) && /sendUpdateProgress/.test(main), '主进程发进度事件');
    ok(/onProgress: \(cb\) =>/.test(preload) && /novai:update-progress/.test(preload), 'preload 暴露 onProgress 订阅');
    ok(/desktop\.onProgress\(/.test(updateJs) && /upd\.progress = \{/.test(updateJs), 'update.js 把进度写进 upd.progress');
    ok(/installing: '正在替换安装'/.test(updateJs), '进度阶段文案包含替换安装');
    const pkg = JSON.parse(read('desktop/package.json'));
    ok(Array.isArray(pkg.build.files) && pkg.build.files.includes('mac-updater.js'), '打包 files 里包含 mac-updater.js');
    ok(pkg.build.mac && pkg.build.mac.extendInfo && pkg.build.mac.extendInfo.CFBundleDisplayName === 'Shotpad', 'mac 包显式 CFBundleDisplayName=Shotpad');
    const ipcInstall = (main.match(/ipcMain\.handle\('novai:update-install'[\s\S]*?\n  \}\);/g) || [''])[0];
    ok(/process\.platform === 'darwin'\) \{/.test(ipcInstall) && /applyUpdateNow\(\)/.test(ipcInstall), 'renderer 点「立即重启」在 darwin 走自替换安装');
    ok(/MAC_UPDATE_ZIP_OVERRIDE/.test(ipcInstall) && /startMacSelfUpdate\(null, true\)/.test(ipcInstall), '离线测试钩子仍直接走自替换');
    const downloadedAt = main.indexOf("autoUpdater.on('update-downloaded'");
    const downloadedBlock = downloadedAt >= 0 ? main.slice(downloadedAt, main.indexOf("autoUpdater.on('error'", downloadedAt)) : '';
    ok(!/showUpdateInstallPrompt|dialog\.showMessageBox/.test(downloadedBlock), 'darwin 不再弹旧的「手动覆盖安装」对话框');
    ok(/onUpdatePackageReady\(version, info\)/.test(downloadedBlock), 'darwin 下载完成同样推 downloaded 事件');

    const installMacBlock = main.slice(main.indexOf('async function installMacPreparedUpdate'), main.indexOf('// 显式安装（前端「一键更新」/托盘操作）'));
    ok(installMacBlock.includes('const destApp = macUpdater.resolveInstallDestination(targetApp, newApp);'), 'mac 安装前解析最终安装目录（NOVAI.app → Shotpad.app）');
    ok(/buildInstallScript\(\{[\s\S]*?destApp: destApp/.test(installMacBlock), 'buildInstallScript 传入 destApp');
    ok(/startHelperForMacUpdate\(\{[^}]*destApp: destApp/.test(installMacBlock), 'startHelperForMacUpdate 传入 destApp');
    const helperMacBlock = main.slice(main.indexOf('async function startHelperForMacUpdate'), main.indexOf('async function applyUpdateNow'));
    ok(helperMacBlock.includes("const destApp = String(info.destApp || '') || macUpdater.resolveInstallDestination(targetApp, '');"), 'helper 状态解析最终 destApp');
    ok(helperMacBlock.includes("versionFile: path.join(destApp, 'Contents', 'Info.plist')"), 'helper versionFile 盯最终 Shotpad.app 的 Info.plist');
    ok(helperMacBlock.includes('launchApp: destApp'), 'helper launchApp 指向最终 Shotpad.app');
    ok(helperMacBlock.includes('appBundlePath: targetApp'), '失败回滚后重新打开旧 .app 的 appBundlePath 仍保留 targetApp');

    console.log('[6] 镜像 latest-mac.yml 解析与「镜像失败回退 GitHub」');
    function mainFunction(name) {
        const lines = read('desktop/main.js').split('\n');
        const start = lines.findIndex((line) => line.startsWith('function ' + name + '(') || line.startsWith('async function ' + name + '('));
        if (start < 0) return '';
        for (let i = start + 1; i < lines.length; i += 1) {
            if (lines[i] === '}') return lines.slice(start, i + 1).join('\n');
        }
        return '';
    }
    const mirrorBase = 'https://mirror.example/electron-release';
    const helperSrc = ['compareUpdateVersions', 'parseMirrorMacManifest', 'resolveMirrorAssetUrl', 'pickMirrorMacUpdate']
        .map(mainFunction)
        .join('\n');
    const helper = vm.runInNewContext(helperSrc + '\n;({ compareUpdateVersions, parseMirrorMacManifest, resolveMirrorAssetUrl, pickMirrorMacUpdate })', { macUpdater: mac });
    const mirrorYml = [
        'version: 2.0.5',
        'files:',
        '  - url: NOVAI-2.0.5-arm64-mac.zip',
        '    sha512: mirrorSHA==',
        '    size: 333',
        'path: NOVAI-2.0.5-arm64-mac.zip',
        'sha512: mirrorSHA==',
        "releaseDate: '2026-11-08T03:00:00.000Z'",
        '',
    ].join('\n');
    const mirrorCandidate = helper.pickMirrorMacUpdate(mirrorYml, '2.0.4', mirrorBase);
    ok(mirrorCandidate.ok === true && mirrorCandidate.version === '2.0.5', '镜像 manifest 解析出版本');
    ok(mirrorCandidate.url === mirrorBase + '/NOVAI-2.0.5-arm64-mac.zip', '镜像相对路径补成完整地址');
    ok(mirrorCandidate.sha512 === 'mirrorSHA==' && mirrorCandidate.size === 333, '带出 sha512 / size');
    ok(helper.pickMirrorMacUpdate(mirrorYml, '2.0.5', mirrorBase).ok === false, '版本相等时不走镜像');
    ok(helper.pickMirrorMacUpdate(mirrorYml, '2.0.6', mirrorBase).ok === false, '当前版本更新时不走镜像');
    ok(helper.pickMirrorMacUpdate('files:\n  - url: NOVAI-2.0.5-arm64-mac.zip\n', '2.0.4', mirrorBase).reason === 'manifest-without-version', '缺 version 明确失败');
    ok(helper.pickMirrorMacUpdate('version: 2.0.5\n', '2.0.4', mirrorBase).reason === 'manifest-without-zip', '缺 files/zip 明确失败');
    const noHash = helper.pickMirrorMacUpdate('version: 2.0.5\nfiles:\n  - url: NOVAI-2.0.5-arm64-mac.zip\n', '2.0.4', mirrorBase);
    ok(noHash.ok === true && noHash.sha512 === '' && noHash.size === 0, '缺 sha512 / size 仍可用');
    ok(helper.pickMirrorMacUpdate('version: 2.0.5\nfiles:\n  - url: https://cdn.example/NOVAI-2.0.5-arm64-mac.zip\n', '2.0.4', mirrorBase).url === 'https://cdn.example/NOVAI-2.0.5-arm64-mac.zip', '绝对 https 地址原样用');
    ok(helper.compareUpdateVersions('2.0.10', '2.0.9') === 1 && helper.compareUpdateVersions('2.0.5-beta.1', '2.0.5') === -1 && helper.compareUpdateVersions('2.0.5', '2.0.5') === 0, '版本比较');

    const fallbackLogs = [];
    const withSource = vm.runInNewContext(mainFunction('withMacUpdateSource') + '\nwithMacUpdateSource', {
        clog: (area, msg) => fallbackLogs.push(area + ':' + msg),
    });
    const attempt = (source, run) => ({ source: source, label: source, run: run });
    let gatewayCalls = 0;
    let githubCalls = 0;
    const mirrorOk = await withSource([
        attempt('modelscope', async () => ({ ok: true, source: 'modelscope', version: '2.0.5', zipPath: '/tmp/m.zip' })),
        attempt('gateway', async () => { gatewayCalls += 1; throw new Error('不该走网关'); }),
        attempt('github', async () => { githubCalls += 1; throw new Error('不该走 GitHub'); }),
    ]);
    ok(mirrorOk.source === 'modelscope' && mirrorOk.version === '2.0.5' && gatewayCalls === 0 && githubCalls === 0, '魔搭可用时不回退网关/GitHub');
    const notNewer = await withSource([
        attempt('modelscope', async () => ({ ok: false, reason: 'modelscope-not-newer: 2.0.5 <= 2.0.5' })),
        attempt('gateway', async () => { gatewayCalls += 1; return { ok: true, source: 'gateway', version: '2.0.5', zipPath: '/tmp/gw.zip' }; }),
        attempt('github', async () => { githubCalls += 1; throw new Error('不该走 GitHub'); }),
    ]);
    ok(notNewer.source === 'gateway' && gatewayCalls === 1 && githubCalls === 0, '魔搭不可用时切到自建网关');
    const threw = await withSource([
        attempt('modelscope', async () => { throw new Error('HTTP 404'); }),
        attempt('gateway', async () => { throw new Error('HTTP 500'); }),
        attempt('github', async () => { githubCalls += 1; return { ok: true, source: 'github', version: '2.0.5', zipPath: '/tmp/g.zip' }; }),
    ]);
    ok(threw.source === 'github' && githubCalls === 1, '两个镜像都失败后回退 GitHub');
    ok(fallbackLogs.some((m) => m.indexOf('modelscope 更新不可用') >= 0) && fallbackLogs.some((m) => m.indexOf('gateway 更新不可用') >= 0), '每个失败的源都写日志');
    let githubError = '';
    try {
        await withSource([
            attempt('modelscope', async () => ({ ok: false, reason: 'manifest 404' })),
            attempt('gateway', async () => ({ ok: false, reason: 'manifest 404' })),
            attempt('github', async () => { throw new Error('GitHub reset'); }),
        ]);
    } catch (err) { githubError = err.message; }
    ok(githubError === 'GitHub reset', 'GitHub 也失败时把 GitHub 错误抛给上层（走原有失败提示）');

    const prepareFn = mainFunction('prepareMacUpdate');
    ok(/withMacUpdateSource\(attempts\)/.test(prepareFn), 'prepareMacUpdate 依次尝试镜像与 GitHub');
    ok(/updateMirrorSources\('darwin'\)/.test(prepareFn), 'macOS 按魔搭 → 自建网关构造镜像源');
    ok(/resolveMirrorMacUpdate\(app\.getVersion\(\), mirror\)/.test(prepareFn), '镜像 manifest 用当前版本判断');
    ok(/source: mirror\.source/.test(prepareFn) && /source: 'github'/.test(prepareFn), '镜像与 GitHub 来源都传给 prepareMacZip');
    ok(/本次 macOS 更新源=/.test(prepareFn), '日志记录最终使用的更新源');
    const startFn = mainFunction('startMacSelfUpdate');
    ok(/prepareMacUpdate\(info \|\| pendingUpdateInfo\)/.test(startFn) && /installMacPreparedUpdate\(prepared/.test(startFn), 'startMacSelfUpdate 复用已下载 zip 并走两阶段安装');
    ok(/macPreparedUpdate/.test(startFn), '已下载好的 zip 不会重复下载');
    const prepFn = mainFunction('prepareMacZip');
    ok(/downloadMacUpdateZip\(attemptUrls\[attempt\], zipPath, expectedSha, expectedSize\)/.test(prepFn), '镜像和 GitHub 复用 downloadMacUpdateZip');
    ok(/verifySha512\(zipPath, expectedSha\)/.test(prepFn) && /大小校验失败/.test(prepFn), '下载后校验 sha512 / size');
    const mainSrc = read('desktop/main.js');
    ok(/MODELSCOPE_MIRROR_URL = 'https:\/\/modelscope\.cn\/models\/bllack\/NOVAI-releases\/resolve\/master\/electron-release'/.test(mainSrc), '魔搭镜像地址已定义');
    ok(/GATEWAY_MIRROR_URL = 'https:\/\/api\.shotpad\.cn\/updates'/.test(mainSrc), '自建网关镜像地址已定义');
    ok(/mirrorManifestUrl\(base\)/.test(mainSrc), '镜像 manifest 地址由 mirrorManifestUrl 拼出');

    console.log('');
    if (fails.length) {
        console.error('失败 ' + fails.length + ' 项：');
        fails.forEach((f) => console.error('  ✗ ' + f));
        console.error('通过 ' + pass + ' 项');
        process.exit(1);
    }
    console.log('全部通过（' + pass + ' 项）');
})().catch((err) => {
    console.error('测试异常：', err && err.stack || err);
    process.exit(1);
}).finally(() => {
    workDirs.forEach((dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} });
});
