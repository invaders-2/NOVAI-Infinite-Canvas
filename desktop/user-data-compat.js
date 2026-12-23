'use strict';
// Electron 的 userData 默认路径跟着 app 的 productName 走。
// productName 从 NOVAI 改成 Shotpad 后，默认目录会从 …/NOVAI 变成 …/Shotpad。
// 老用户的 cookies / localStorage（登录态）、窗口状态、更新状态都在 userData 里：
// 启动早期（app.whenReady 之前）由 main.js 调这里，旧目录有数据、新目录还没初始化时继续用旧目录。
// 纯函数模块，不依赖 electron，node 单测可直接 require。

const fs = require('fs');
const path = require('path');

const CURRENT_NAME = 'Shotpad';
const LEGACY_NAME = 'NOVAI';

// 目录里有没有初始化过的内容（Electron 启动后一定会写 Preferences / Local Storage / cookies）
function dirInitialized(dir, listDir) {
    try {
        const entries = (listDir || fs.readdirSync)(dir);
        return Array.isArray(entries) ? entries.length > 0 : false;
    } catch (_) {
        return false;
    }
}

/**
 * 决定这次启动用哪个 userData 目录。
 *   - 新 Shotpad 目录已经初始化（有内容）→ 继续用新目录；
 *   - 否则旧 NOVAI 目录有内容 → 返回 inherit-legacy，调用方 app.setPath('userData', dir)；
 *   - 两者都没有 → 用新目录（首次安装的默认）。
 * opts: { appDataDir, currentDir?, legacyDir?, existsSync?, listDir? }
 * 返回 { dir, action: 'current' | 'inherit-legacy' | 'default' }。
 */
function planUserDataDir(opts) {
    const options = opts || {};
    const appDataDir = String(options.appDataDir || '');
    const currentDir = String(options.currentDir || path.join(appDataDir, CURRENT_NAME));
    const legacyDir = String(options.legacyDir || path.join(appDataDir, LEGACY_NAME));
    const exists = options.existsSync || fs.existsSync;
    const listDir = options.listDir || ((dir) => fs.readdirSync(dir));
    if (currentDir && exists(currentDir) && dirInitialized(currentDir, listDir)) {
        return { dir: currentDir, action: 'current' };
    }
    if (legacyDir && legacyDir !== currentDir && exists(legacyDir) && dirInitialized(legacyDir, listDir)) {
        return { dir: legacyDir, action: 'inherit-legacy' };
    }
    return { dir: currentDir, action: 'default' };
}

module.exports = { CURRENT_NAME, LEGACY_NAME, planUserDataDir, dirInitialized };
