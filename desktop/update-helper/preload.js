'use strict';

// helper 页面（contextIsolation + sandbox）唯一的主进程桥：错误态的「重新打开 / 查看日志」，
// 外加首帧前就能读到的主题与两个底色（来自 BrowserWindow.additionalArguments，和窗口底色同一来源）。
const { contextBridge, ipcRenderer } = require('electron');

function argValue(prefix) {
    const argv = Array.isArray(process.argv) ? process.argv : [];
    for (let i = 0; i < argv.length; i += 1) {
        const text = String(argv[i] === undefined || argv[i] === null ? '' : argv[i]);
        if (text.indexOf(prefix) === 0) return text.slice(prefix.length);
    }
    return '';
}

function hexColor(value, fallback) {
    const text = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
    return /^#[0-9a-f]{6}$/.test(text) ? text : fallback;
}

const theme = argValue('--novai-helper-theme=') === 'light' ? 'light' : 'dark';
const palette = theme === 'light' ? { bg: '#f5f5f7', panel: '#ffffff' } : { bg: '#0c0c0c', panel: '#141416' };

try {
    contextBridge.exposeInMainWorld('novaiHelperTheme', theme);
    contextBridge.exposeInMainWorld('novaiHelperBg', hexColor(argValue('--novai-helper-bg='), palette.bg));
    contextBridge.exposeInMainWorld('novaiHelperPanel', hexColor(argValue('--novai-helper-panel='), palette.panel));
} catch (_) {}

contextBridge.exposeInMainWorld('novaiHelperHost', {
    action(name) {
        try {
            ipcRenderer.send('novai:helper-action', String(name === undefined || name === null ? '' : name));
        } catch (_) {}
    },
});
