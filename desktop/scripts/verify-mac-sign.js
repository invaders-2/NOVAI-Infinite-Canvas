#!/usr/bin/env node
'use strict';
/*
 * macOS 签名/公证体检：把 codesign / spctl / stapler 的原始输出打出来，便于 CI 与人工核对。
 *
 *   node scripts/verify-mac-sign.js --app release/mac-arm64/NOVAI.app
 *   node scripts/verify-mac-sign.js            （自动在 release/mac* 里找 .app）
 *
 * 退出码：codesign --verify --deep --strict 失败 → 1；spctl / stapler 不通过只打印
 * 「未通过/不适用」（ad-hoc 签名本来就过不了 Gatekeeper 评估，也没有公证票据）。
 * 加 --require-notarization 时 stapler 校验失败也判失败（有证书的正式发版用）。
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const EXIT_FAIL = 1;
const EXIT_USAGE = 2;

function findApp(dir) {
    let entries = [];
    try {
        entries = fs.readdirSync(dir);
    } catch (_) {
        return '';
    }
    const apps = entries.filter((name) => /\.app$/.test(name));
    return apps.length === 1 ? path.join(dir, apps[0]) : '';
}

function autoDetectApp() {
    const release = path.resolve(__dirname, '..', 'release');
    let entries = [];
    try {
        entries = fs.readdirSync(release);
    } catch (_) {
        return '';
    }
    for (const name of entries) {
        const full = path.join(release, name);
        if (!fs.statSync(full).isDirectory()) continue;
        if (name === 'mac' || name.indexOf('mac-') === 0 || name === 'mac-arm64' || name === 'mac-x64') {
            const app = findApp(full);
            if (app) return app;
        }
    }
    return '';
}

function run(command, args) {
    console.log('\n$ ' + [command].concat(args).join(' '));
    // codesign -dv 把信息写到 stderr：必须同时收 stdout/stderr，否则结论里的 flags/时间戳会误判成「无」。
    const result = spawnSync(command, args, { encoding: 'utf8' });
    const stdout = String(result.stdout || '');
    const stderr = String(result.stderr || '');
    process.stdout.write(stdout);
    process.stderr.write(stderr);
    return { ok: result.status === 0, output: stdout + stderr };
}

function main(argv) {
    let appPath = '';
    let requireNotarization = false;
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--app') {
            appPath = String(argv[i + 1] || '').trim();
            i += 1;
        } else if (arg === '--require-notarization') {
            requireNotarization = true;
        } else if (arg === '-h' || arg === '--help') {
            console.log('用法：node scripts/verify-mac-sign.js [--app <X.app>] [--require-notarization]');
            return 0;
        } else {
            console.error('不认识的参数：' + arg);
            return EXIT_USAGE;
        }
    }
    if (!appPath) appPath = autoDetectApp();
    if (!appPath) {
        console.error('[verify-mac-sign] 没找到 .app，请用 --app 指定');
        return EXIT_USAGE;
    }
    const app = path.resolve(appPath);
    if (!fs.existsSync(app)) {
        console.error('[verify-mac-sign] .app 不存在：' + app);
        return EXIT_USAGE;
    }
    console.log('[verify-mac-sign] 目标：' + app);

    const verify = run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app]);
    const details = run('codesign', ['-dv', '--verbose=4', app]);
    const gatekeeper = run('spctl', ['-a', '-vv', '--type', 'execute', app]);
    const staple = run('xcrun', ['stapler', 'validate', app]);

    const flags = /flags=[^(\n]*\(runtime\)/.test(details.output)
        || /flags=0x[0-9a-f]+\([^)]*runtime[^)]*\)/.test(details.output);
    const timestamp = /Timestamp=/.test(details.output);
    console.log('\n[verify-mac-sign] 结论：');
    console.log('  codesign --verify --deep --strict: ' + (verify.ok ? '通过' : '失败'));
    console.log('  hardened runtime（flags 含 runtime）: ' + (flags ? '有' : '无'));
    console.log('  Developer ID 时间戳: ' + (timestamp ? '有' : '无'));
    console.log('  spctl Gatekeeper 评估: ' + (gatekeeper.ok ? '通过' : '未通过（ad-hoc 签名属正常）'));
    console.log('  stapler 公证票据: ' + (staple.ok ? '有效' : '没有（未公证）'));

    if (!verify.ok) return EXIT_FAIL;
    if (requireNotarization && !staple.ok) {
        console.error('[verify-mac-sign] 要求公证但 stapler validate 未通过');
        return EXIT_FAIL;
    }
    return 0;
}

module.exports = { main, autoDetectApp, findApp };

if (require.main === module) {
    process.exitCode = main(process.argv.slice(2));
}
