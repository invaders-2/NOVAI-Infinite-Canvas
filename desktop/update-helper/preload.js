'use strict';

// helper 页面（contextIsolation + sandbox）唯一的主进程桥：错误态的「重新打开 / 查看日志」，
// 外加首帧前就能读到的主题（来自 BrowserWindow.additionalArguments，与窗口底色同一个来源）。
const { contextBridge, ipcRenderer } = require('electron');

function argValue(prefix) {
    const argv = Array.isArray(process.argv) ? process.argv : [];
    for (let i = 0; i < argv.length; i += 1) {
        const text = String(argv[i] === undefined || argv[i] === null ? '' : argv[i]);
        if (text.indexOf(prefix) === 0) return text.slice(prefix.length);
    }
    return '';
}

const theme = argValue('--novai-helper-theme=') === 'light' ? 'light' : 'dark';

try {
    contextBridge.exposeInMainWorld('novaiHelperTheme', theme);
} catch (_) {}

contextBridge.exposeInMainWorld('novaiHelperHost', {
    action(name) {
        try {
            ipcRenderer.send('novai:helper-action', String(name === undefined || name === null ? '' : name));
        } catch (_) {}
    },
});
