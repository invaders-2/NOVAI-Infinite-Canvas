// 同一页面内的素材拖拽载荷：资产库 / 本地上传 / 画布里的卡片拖到网盘上传区。
// 自定义 MIME 带 JSON（url / name / kind），同时写 text/uri-list 与 text/plain 作为兜底；
// 画布节点如果要支持拖进来，只要在 dragstart 里写同一个 MIME 或一个可 fetch 的 URL 即可。
export const ASSET_DRAG_MIME = 'application/x-novai-asset';

function absolute(url) {
    try { return new URL(url, location.origin).href; } catch (err) { return String(url || ''); }
}
function basenameOf(url) {
    try {
        const path = new URL(url, location.origin).pathname;
        return decodeURIComponent(path.split('/').filter(Boolean).pop() || '');
    } catch (err) {
        return '';
    }
}
function usableUrl(url) {
    const text = String(url || '').trim();
    if (!text) return '';
    if (/^(https?:|data:|blob:)/i.test(text)) return text;
    if (text.startsWith('/')) return absolute(text);
    return '';
}
export function writeAssetDrag(event, item) {
    const raw = String((item && item.url) || '');
    const url = usableUrl(raw);
    if (!event || !event.dataTransfer || !url) return;
    const payload = {
        url,
        name: String((item && item.name) || basenameOf(url) || 'asset'),
        kind: String((item && item.kind) || ''),
    };
    try {
        event.dataTransfer.effectAllowed = 'copy';
        event.dataTransfer.setData(ASSET_DRAG_MIME, JSON.stringify(payload));
        event.dataTransfer.setData('text/uri-list', url);
        event.dataTransfer.setData('text/plain', url);
    } catch (err) { /* 忽略：部分浏览器不支持自定义 MIME，text/uri-list 仍可用 */ }
}
// 解析拖拽载荷：优先自定义 MIME，没有就退回 uri-list / text/plain 里的 URL
export function readAssetDrag(dataTransfer) {
    if (!dataTransfer) return [];
    const out = [];
    const seen = new Set();
    const add = (rawUrl, name = '', kind = '') => {
        const url = usableUrl(rawUrl);
        if (!url || seen.has(url)) return;
        seen.add(url);
        out.push({ url, name: String(name || basenameOf(url) || 'asset'), kind: String(kind || '') });
    };
    try {
        const raw = dataTransfer.getData(ASSET_DRAG_MIME);
        if (raw) {
            const parsed = JSON.parse(raw);
            (Array.isArray(parsed) ? parsed : [parsed]).forEach(item => {
                if (item) add(item.url, item.name, item.kind);
            });
        }
    } catch (err) { /* 载荷不是 JSON，继续走 URL 兜底 */ }
    if (!out.length) {
        const text = dataTransfer.getData('text/uri-list') || dataTransfer.getData('text/plain') || '';
        text.split(/\r?\n/).forEach(line => {
            const url = line.trim();
            if (url && !url.startsWith('#')) add(url);
        });
    }
    return out;
}
export function dragTypes(dataTransfer) {
    try { return Array.from((dataTransfer && dataTransfer.types) || []); } catch (err) { return []; }
}
export function hasFileDrag(dataTransfer) { return dragTypes(dataTransfer).includes('Files'); }
export function hasAssetDrag(dataTransfer) {
    const types = dragTypes(dataTransfer);
    return types.includes(ASSET_DRAG_MIME) || types.includes('text/uri-list') || types.includes('text/plain');
}
