// 老用户 userData 目录兼容（NOVAI → Shotpad）纯函数单测，不需要 Electron。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { planUserDataDir, CURRENT_NAME, LEGACY_NAME } = require('../user-data-compat.js');

function tempAppData() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'shotpad-userdata-'));
}

test('旧 NOVAI 目录有数据、新 Shotpad 目录不存在 → 继续用旧目录', () => {
    const appDataDir = tempAppData();
    const legacy = path.join(appDataDir, LEGACY_NAME);
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'Preferences'), '{}');
    const plan = planUserDataDir({ appDataDir });
    assert.equal(plan.action, 'inherit-legacy');
    assert.equal(plan.dir, legacy);
});

test('新 Shotpad 目录已初始化 → 用新目录，不动旧数据', () => {
    const appDataDir = tempAppData();
    const legacy = path.join(appDataDir, LEGACY_NAME);
    const current = path.join(appDataDir, CURRENT_NAME);
    fs.mkdirSync(legacy, { recursive: true });
    fs.mkdirSync(current, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'Preferences'), '{}');
    fs.writeFileSync(path.join(current, 'Preferences'), '{}');
    const plan = planUserDataDir({ appDataDir });
    assert.equal(plan.action, 'current');
    assert.equal(plan.dir, current);
});

test('新 Shotpad 目录只是空壳（尚未初始化）→ 仍然继承旧目录', () => {
    const appDataDir = tempAppData();
    const legacy = path.join(appDataDir, LEGACY_NAME);
    const current = path.join(appDataDir, CURRENT_NAME);
    fs.mkdirSync(legacy, { recursive: true });
    fs.mkdirSync(current, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'Local Storage'), 'x');
    assert.equal(planUserDataDir({ appDataDir }).action, 'inherit-legacy');
});

test('两者都没有 → 用新 Shotpad 默认目录', () => {
    const appDataDir = tempAppData();
    const plan = planUserDataDir({ appDataDir });
    assert.equal(plan.action, 'default');
    assert.equal(plan.dir, path.join(appDataDir, CURRENT_NAME));
});

test('旧目录只有空壳 → 按默认新目录，不把空目录锁定成 userData', () => {
    const appDataDir = tempAppData();
    fs.mkdirSync(path.join(appDataDir, LEGACY_NAME), { recursive: true });
    const plan = planUserDataDir({ appDataDir });
    assert.equal(plan.action, 'default');
    assert.equal(plan.dir, path.join(appDataDir, CURRENT_NAME));
});

test('main.js 在 app.whenReady() 之前接 userData 兼容，并把模块打进包', () => {
    const root = path.join(__dirname, '..');
    const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
    const hookAt = main.indexOf("app.setPath('userData'");
    const readyAt = main.indexOf('app.whenReady().then');
    assert.ok(hookAt > 0 && readyAt > 0 && hookAt < readyAt, 'setPath(userData) 必须早于 app.whenReady()');
    assert.ok(main.includes("require('./user-data-compat')"), 'main.js 要 require user-data-compat');
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.ok((pkg.build.files || []).includes('user-data-compat.js'), 'user-data-compat.js 要进 electron-builder files');
    const scripts = pkg.scripts || {};
    assert.ok(String(scripts.test || '').includes('test_user_data_compat.js'), 'npm test 要带 userData 兼容单测');
    assert.ok(String(scripts.test || '').includes('test_deep_link_protocols.js'), 'npm test 要带 deep-link 双协议单测');
});
