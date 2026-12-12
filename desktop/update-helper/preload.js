'use strict';

// helper 页面（contextIsolation + sandbox）唯一的主进程桥：错误态的「重新打开 / 查看日志」。
// 页面也可以完全不调它 —— 主进程在 did-finish-load 时注入的 click 监听同样能收到 data-helper-action。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('novaiHelperHost', {
    action(name) {
        try {
            ipcRenderer.send('novai:helper-action', String(name === undefined || name === null ? '' : name));
        } catch (_) {}
    },
});
