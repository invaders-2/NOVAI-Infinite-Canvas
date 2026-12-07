// 网盘素材源（群晖 NAS）：状态 / 目录树懒加载 / 分页浏览 / 搜索 / 多选 / 引用拖拽 / 复制入库 / 上传。
// 接口契约见网盘素材接口规格第 5 节；单张相机原图约 25MB，所以列表和网格一律只碰 thumb_url，
// 原图地址只在拖拽载荷 / 下载 / 上传回显里出现。
// 后端未就绪时可用前端 mock 开关预览（不改后端）：
//   localStorage.setItem('novai_nas_mock','1')，或 ?nasMock=ok|offline|denied|empty|missing。
import { reactive } from 'vue';
import { setStatus, softReload } from './state.js';

const MOCK_KEY = 'novai_nas_mock';
const MOCK_ROOT = '/电商云盘/视觉部/---视觉部内部AI---/素材';
// 当前使用的存储源（用户自建源 / 内置源）。选中后所有接口都带 source=<id>。
const SOURCE_KEY = 'novai_nas_source_v1';
function readStoredSource() {
    try { return String(localStorage.getItem(SOURCE_KEY) || ''); } catch (err) { return ''; }
}
let activeSourceId = readStoredSource();
export function getActiveSourceId() { return activeSourceId; }
export function sourceQuery() { return activeSourceId ? '&source=' + enc(activeSourceId) : ''; }
export function sourceParam() { return activeSourceId ? { source: activeSourceId } : {}; }
export function setStoredSource(id) {
    activeSourceId = String(id || '');
    try { localStorage.setItem(SOURCE_KEY, activeSourceId); } catch (err) { /* 忽略隐私模式 */ }
    NAS.sourceId = activeSourceId;
}

export const NAS = reactive({
    ready: false,          // 是否已拉过 /api/nas/status
    status: null,          // { enabled, root, reachable, writable }
    statusError: '',       // 状态读取失败的中文原因
    statusKind: '',        // missing | net | ''
    root: '',
    path: '',
    parent: '',
    crumbs: [],
    entries: [],
    total: 0,
    offset: 0,
    limit: 100,
    sort: 'name',
    loading: false,
    error: '',
    errorKind: '',         // offline | denied | missing | badpath | error
    query: '',
    searchMode: false,     // 正在展示搜索结果（不是“输入框里有词”）
    searchSession: null,   // 从搜索结果进入目录时记住：{ keyword, entries, total, sourceId, share, rootPath, at }
    searching: false,
    searchEntries: [],
    searchTotal: 0,
    ids: new Set(),
    sel: '',
    multi: false,
    // 目录树：节点按路径存在 NAS.nodes 里，父子关系一律由 path 推导；
    // NAS.order[目录] 存后端列目录的顺序。以前「节点里塞 children」的写法一旦 find 失败就会把同级目录挂到别人下面。
    sourceName: '',        // 当前存储源名称（根目录是 / 时用它做面包屑第一段）
    nodes: {},             // path -> { name, path, expanded, loaded, loading }
    order: {},             // parentPath -> [childPath]
    treeCheck: null,       // 每次展开/浏览后的层级自检结果
    // 索引扫描状态（后端可选字段，缺省就当未知；只在搜索区提示"索引建立中"）
    index: { running: false, scanned: 0, at: 0 },
    searchRoots: [],       // 后端 /status 返回的两个搜索共享盘 [{name, path}]
    sourceId: activeSourceId, // 当前存储源 id（空 = 内置默认源）
    sourcesSupported: null,   // /api/nas/sources 是否可用：null 未探测 / true / false
    builtin: false,           // 当前源是否内置公共库（只读，不能上传/新建文件夹）
    locked: false,            // 当前源未解锁（不保存密码时，需要输入一次密码）
    lockMessage: '',
    uploading: null,       // { total, percent }
    importing: {},         // path -> 'busy' | 'ok'
    dragging: '',
    notice: null,          // 面板内可见的操作结果（上传 / 固定 / 新建文件夹），几秒后自动收起
    clipboard: null,       // 右键复制的本地剪贴板：{ sourceId, fromDir, items:[{path,name}] }
});

// 状态点只有悬停才看得到，上传 / 固定这类要"做完有话说"的结果额外在面板里露一条
let noticeTimer = 0;
export function note(text, kind = 'ok') {
    NAS.notice = { text: String(text || ''), kind, at: Date.now() };
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { NAS.notice = null; }, 7000);
}
export function dismissNote() { clearTimeout(noticeTimer); NAS.notice = null; }

/* ───────── 条目工具 ───────── */
const VIDEO_RE = /\.(mp4|webm|mov|m4v|mkv|avi|flv|wmv|mpe?g)(\?|#|$)/i;
const AUDIO_RE = /\.(mp3|wav|flac|ogg|m4a|aac|aiff|ape)(\?|#|$)/i;
const IMAGE_RE = /\.(png|jpe?g|webp|gif|bmp|avif|heic|heif|tiff?|svg)(\?|#|$)/i;

export function isDir(entry) { return !!entry && (entry.isdir === true || String(entry.type || '').toLowerCase() === 'dir'); }
// 两个搜索共享盘属于内置源；自建源 / 未配置时只认后端返回的范围，绝不兜底暴露内部盘名
const DEFAULT_SEARCH_ROOTS = [
    { name: '电商云盘', path: '/电商云盘' },
    { name: '外包共享网盘', path: '/外包共享网盘' },
];
export function searchRoots() {
    const roots = NAS.searchRoots || [];
    if (!roots.length && NAS.builtin) return DEFAULT_SEARCH_ROOTS;
    return roots;
}
export function shareRootOf(path) {
    const target = String(path || '');
    if (!target) return null;
    return searchRoots().find(root => {
        const base = normalizeRootPath(root.path);
        if (!base) return false;
        if (base === '/') return target.startsWith('/');
        return target === base || target.startsWith(base + '/');
    }) || null;
}
// 素材根内是正常浏览 + 可写；两个搜索盘内是只读浏览；其余路径一律不进
// 面包屑 / 目录树第一段：用户源根目录是 / 时用源名，素材根用「素材」
export function rootLabel() {
    const root = normalizeRootPath(NAS.root);
    if (root === '/') return NAS.sourceName || '素材';
    return baseName(root) || NAS.sourceName || '素材';
}
export function normalizeRootPath(value) {
    const text = String(value || '').trim();
    if (!text) return '';
    const trimmed = text.replace(/\/+$/, '');
    return trimmed || '/';
}
export function isWithinMaterialRoot(path) {
    const root = normalizeRootPath(NAS.root);
    const target = String(path || '');
    if (!root || !target) return false;
    if (root === '/') return target.startsWith('/');
    return target === root || target.startsWith(root + '/');
}
export function isBrowsablePath(path) {
    return isWithinMaterialRoot(path) || !!shareRootOf(path);
}
// 面包屑：素材根内从素材开始；搜索盘内从盘名开始（电商云盘 / 视觉部 / …）
export function crumbsFor(path) {
    const target = String(path || '');
    const root = normalizeRootPath(NAS.root);
    const build = (base, label) => {
        const out = [{ name: label, path: base }];
        let current = base;
        target.slice(base.length).split('/').filter(Boolean).forEach(segment => {
            current = current + '/' + segment;
            out.push({ name: segment, path: current });
        });
        return out;
    };
    if (isWithinMaterialRoot(target)) return build(root, rootLabel());
    const share = shareRootOf(target);
    if (share) return build(String(share.path).replace(/\/+$/, ''), share.name || baseName(share.path));
    return target ? [{ name: baseName(target) || target, path: target }] : [];
}
export function entryId(entry) { return String((entry && entry.path) || ''); }
export function entryName(entry) { return String((entry && (entry.name || entry.path)) || '网盘素材'); }
export function baseName(path) { return String(path || '').split('/').filter(Boolean).pop() || '素材'; }
export function enc(v) { return encodeURIComponent(String(v == null ? '' : v)); }
export function thumbUrl(path, size = 'sm') { return `/api/nas/thumb?p=${enc(path)}&s=${size}` + sourceQuery(); }
export function fileUrl(path) { return `/api/nas/file?p=${enc(path)}` + sourceQuery(); }
export function entryThumb(entry, size = 'sm') {
    if (!entry || isDir(entry)) return '';
    // 后端是把 thumb_url 字段固定返回的：null / 空串 = 压缩包这类不支持缩略图的类型，
    // 不能再自己拼地址去拉（会拿到 415 并留破图）。只有字段整个缺省（老后端）才按约定回退拼一次。
    if ('thumb_url' in entry) return entry.thumb_url ? String(entry.thumb_url) : '';
    return thumbUrl(entry.path, size);
}
export function entryUrl(entry) { return isDir(entry) ? '' : fileUrl(entry.path); }
export function entryKind(entry) {
    if (!entry) return 'image';
    if (isDir(entry)) return 'dir';
    const declared = String(entry.type || '').toLowerCase();
    if (declared === 'image' || declared === 'video' || declared === 'audio') return declared;
    const name = entryName(entry);
    if (VIDEO_RE.test(name)) return 'video';
    if (AUDIO_RE.test(name)) return 'audio';
    if (IMAGE_RE.test(name)) return 'image';
    return 'other';
}
// 卡片 / 缩略图组件只认识 image|video|audio|text，未知文件按文本图标兜底
export function cardKind(entry) { return entryKind(entry) === 'other' ? 'text' : entryKind(entry); }
export function entryKindLabel(entry) {
    return ({ image: '图片', video: '视频', audio: '音频', other: '文件', dir: '文件夹' })[entryKind(entry)] || '文件';
}
// 搜索结果的位置信息（后端新字段 share / rel / dir；老后端没有就按路径退化，不报错）
export function entryShare(entry) { return String((entry && entry.share) || '').trim(); }
function splitSegments(value) { return String(value || '').split('/').filter(Boolean); }
export function entryDirSegments(entry) {
    if (!entry) return [];
    const share = entryShare(entry);
    let dir = entry.dir;
    if (dir === undefined || dir === null || dir === '') {
        const rel = String(entry.rel || '');
        if (rel) {
            const parts = splitSegments(rel);
            parts.pop();
            dir = parts.join('/');
        }
    }
    const segs = splitSegments(dir);
    if (share) return [share, ...segs];
    return segs;
}
// 列表里展示的层级：优先新字段；没有就退化成「相对素材根的目录」（至少能看出在哪一层）
export function entryLocationSegments(entry) {
    const segs = entryDirSegments(entry);
    if (segs.length) return segs;
    const path = String((entry && entry.path) || '');
    const dir = path.slice(0, path.lastIndexOf('/'));
    const root = String(NAS.root || '');
    if (dir && root && dir.startsWith(root)) {
        const rest = splitSegments(dir.slice(root.length));
        return [baseName(root) || '素材', ...rest];
    }
    return dir ? [baseName(dir)] : [];
}
export function entryLocation(entry) { return entryLocationSegments(entry).join(' / '); }
export function entrySizeText(entry) {
    if (isDir(entry)) return '';   // 群晖给目录的 size 没有意义，不显示
    const size = Number((entry && entry.size) || 0);
    if (!size) return '';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const idx = Math.min(units.length - 1, Math.floor(Math.log(size) / Math.log(1024)));
    return `${(size / Math.pow(1024, idx)).toFixed(idx ? 1 : 0)} ${units[idx]}`;
}
export function entryDateText(entry) {
    const sec = Number((entry && entry.mtime) || 0);
    if (!sec) return '';
    const d = new Date(sec * 1000);
    if (Number.isNaN(d.getTime())) return '';
    const p = n => (n < 10 ? '0' : '') + n;
    return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
// 拖进画布的引用节点：source/nasPath/thumbUrl 是规格里定死的字段，其余是给画布显示尺寸与命名的补充
export function referenceNode(entry) {
    const kind = entryKind(entry);
    return {
        source: 'nas',
        nasPath: String(entry.path || ''),
        // 压缩包等没有缩略图的类型给空串，画布端按空 thumbUrl 出占位，不要指向 415 的缩略图地址
        thumbUrl: entryThumb(entry, 'sm'),
        url: entryUrl(entry),
        name: entryName(entry),
        kind: kind === 'other' ? 'file' : kind,
        type: 'nas',
        size: Number(entry.size || 0),
        mtime: Number(entry.mtime || 0),
        ...(Number(entry.width) > 0 ? { width: Number(entry.width) } : {}),
        ...(Number(entry.height) > 0 ? { height: Number(entry.height) } : {}),
    };
}

/* ───────── 请求 / 错误映射 ───────── */
function nasError(kind, message, status = 0) {
    const err = new Error(message || '网盘操作失败');
    err.nasKind = kind;
    err.status = status;
    return err;
}
export const AUTH_GUIDE = '如果群晖开启了二步验证，请到 DSM → 个人设置 → 安全性 → 应用专用密码 生成一个密码填这里';
const ERROR_TEXT = {
    offline: '网盘离线或连接失败，请检查内网连接与 NAS 电源后再试',
    denied: '没有权限访问这个目录，请联系管理员开通网盘账号权限',
    missing: '这个目录在网盘上已经不存在了',
    badpath: '目录路径不合法',
    net: '连不上后端网盘服务，请确认服务已启动',
    error: '网盘操作失败',
};
function kindOfStatus(code) {
    if (code === 401 || code === 403) return 'denied';
    if (code === 404) return 'missing';
    if (code === 400) return 'badpath';
    if (code === 502 || code === 503 || code === 504) return 'offline';
    return 'error';
}

async function request(url, options = {}) {
    const mode = mockMode();
    if (mode) return mockRequest(mode, url, options);
    let res;
    try {
        res = await fetch(url, options);
    } catch (err) {
        throw nasError('net', ERROR_TEXT.net);
    }
    let data = null;
    const type = String(res.headers.get('content-type') || '');
    if (type.includes('json')) data = await res.json().catch(() => null);
    if (!res.ok) {
        let detail = data && (data.detail || data.message);
        const kind = kindOfStatus(res.status);
        // 401 往往是开了群晖二步验证：密码不是应用专用密码。别只回一句"密码错误"。
        if (res.status === 401) {
            const base = detail || '账号或密码不正确';
            detail = /应用专用密码/.test(base) ? base : `${base}。${AUTH_GUIDE}`;
            if (!String(url).includes('/sources')) {
                NAS.locked = true;
                NAS.lockMessage = detail;
            }
        }
        throw nasError(kind, detail || ERROR_TEXT[kind], res.status);
    }
    return data || {};
}

// 给「网盘设置」用的通用请求出口（走同一套错误映射 / mock 开关）
export function nasApi(url, options = {}) { return request(url, options); }

/* ───────── 状态 ───────── */
export function parentPathOf(path) {
    const target = String(path || '');
    const cut = target.lastIndexOf('/');
    if (cut > 0) return target.slice(0, cut);
    return target.startsWith('/') ? '/' : '';
}
// 缩进层级 = 相对网盘根的路径段数；渲染和自检都只用这一个口径
export function pathDepth(path) {
    const root = normalizeRootPath(NAS.root);
    const target = String(path || '');
    if (!target || target === root) return 0;
    if (!root || !target.startsWith(root)) return 1;
    if (root === '/') return target.split('/').filter(Boolean).length;
    return target.slice(root.length).split('/').filter(Boolean).length;
}
export function treeNodeAt(path) { return NAS.nodes[String(path || '')] || null; }
function ensureNode(path, name) {
    const key = String(path || '');
    if (!key) return null;
    if (!NAS.nodes[key]) NAS.nodes[key] = { name: name || baseName(key), path: key, expanded: key === NAS.root, loaded: false, loading: false };
    return NAS.nodes[key];
}
function resetTree(root) {
    const key = normalizeRootPath(root);
    NAS.root = key;
    NAS.nodes = {};
    NAS.order = {};
    NAS.treeCheck = null;
    NAS.nodes[key] = { name: rootLabel(), path: key, expanded: true, loaded: false, loading: false };
}
// 打开深层目录时把根到它的祖先补齐并展开；顺序缺失的先按路径顺序兜底，真正列目录后会换成后端顺序
function expandPath(path) {
    const root = String(NAS.root || '');
    const target = String(path || '');
    if (!root || !target) return;
    ensureNode(root);
    let current = root;
    target.slice(root.length).split('/').filter(Boolean).forEach(segment => {
        const next = current.endsWith('/') ? current + segment : current + '/' + segment;
        ensureNode(next);
        if (!(NAS.order[current] || []).includes(next)) NAS.order[current] = [...(NAS.order[current] || []), next];
        const parent = NAS.nodes[current];
        if (parent) parent.expanded = true;
        current = next;
    });
}
function applyDirs(parentPath, entries) {
    // 搜索盘里的外部目录不进目录树：树只表达素材根，不强行展开 / 高亮，面包屑负责显示位置
    if (!isWithinMaterialRoot(parentPath)) return;
    expandPath(parentPath);
    const node = ensureNode(parentPath);
    if (node) { node.expanded = true; node.loaded = true; }
    const children = [];
    (entries || []).filter(isDir).forEach(dir => {
        const childPath = String(dir.path || '');
        if (!childPath) return;
        ensureNode(childPath, dir.name);
        children.push(childPath);
    });
    NAS.order[parentPath] = children;
}
// 渲染用：DFS 顺序来自 NAS.order，缩进只由 path 深度决定，父子挂错也不会缩错
export function treeRows() {
    const root = String(NAS.root || '');
    const out = [];
    if (!root || !NAS.nodes[root]) return out;
    const walk = path => {
        const node = NAS.nodes[path];
        if (!node) return;
        out.push({ node, depth: pathDepth(path) });
        if (!node.expanded) return;
        (NAS.order[path] || []).forEach(child => { if (NAS.nodes[child]) walk(child); });
    };
    walk(root);
    return out;
}
// 自检：展开 / 浏览之后，每个节点的递归层级必须等于它的真实路径深度，子项也必须挂在正确父级下
export function selfCheckTree() {
    const violations = [];
    const root = String(NAS.root || '');
    const walk = (path, depth) => {
        const node = NAS.nodes[path];
        if (!node) { violations.push({ path, reason: '节点不存在' }); return; }
        const expected = pathDepth(path);
        if (depth !== expected) violations.push({ path, reason: '缩进层级与路径深度不一致', depth, expected });
        (NAS.order[path] || []).forEach(child => {
            const expectedParent = parentPathOf(child);
            if (expectedParent !== path) violations.push({ path: child, reason: '挂在错误的父级下', parent: path, expectedParent });
            walk(child, expected + 1);
        });
    };
    if (root && NAS.nodes[root]) walk(root, 0);
    const check = { ok: violations.length === 0, count: violations.length, violations: violations.slice(0, 20), at: Date.now() };
    if (!check.ok) console.warn('[nas] 网盘目录树层级自检失败', check.violations);
    NAS.treeCheck = check;
    return check;
}
// 页面挂载时外壳和网盘面板可能同时要状态：合并成一次请求，避免重复打后端
let statusPromise = null;
export function loadStatus() {
    if (statusPromise) return statusPromise;
    statusPromise = runLoadStatus().finally(() => { statusPromise = null; });
    return statusPromise;
}
// 还没有添加任何网盘：200 + configured=false 是正常空态，不是接口不存在，也不是离线
function applyUnconfiguredStatus(data) {
    NAS.status = {
        enabled: data.enabled !== false,
        configured: false,
        root: '',
        reachable: false,
        writable: false,
        builtin: false,
        locked: false,
    };
    NAS.builtin = false;
    NAS.locked = false;
    NAS.lockMessage = '';
    NAS.root = '';
    NAS.sourceName = '';
    NAS.searchRoots = [];
    NAS.nodes = {};
    NAS.order = {};
    NAS.treeCheck = null;
    NAS.entries = [];
    NAS.total = 0;
    NAS.path = '';
    NAS.parent = '';
    NAS.crumbs = [];
    NAS.statusError = '';
    NAS.statusKind = '';
}
function applyConfiguredStatus(data) {
    const root = String(data.root || '');
    // 有源但后端没给根目录，说明配置本身坏了（例如 NAS_ROOT 不合法），按未接入处理
    if (!root) throw nasError('missing', '后端还没有返回网盘根目录（NAS_ROOT），这个来源暂时不可用');
    NAS.status = {
        enabled: data.enabled !== false,
        configured: true,
        root,
        reachable: data.reachable !== false,
        writable: data.writable === true,
        builtin: data.builtin === true,
        locked: data.locked === true,
    };
    NAS.builtin = data.builtin === true;
    NAS.locked = data.locked === true;
    NAS.lockMessage = '';
    NAS.root = NAS.status.root;
    NAS.sourceName = String(data.source_name || '');
    NAS.searchRoots = Array.isArray(data.search_roots)
        ? data.search_roots.filter(item => item && item.path).map(item => ({
            name: String(item.name || baseName(item.path)),
            path: String(item.path).replace(/\/+$/, ''),
        }))
        : [];
    NAS.statusError = '';
    NAS.statusKind = '';
    applyIndexState(data);
    if (!NAS.nodes[NAS.root]) resetTree(NAS.root);
}

async function runLoadStatus() {
    try {
        let data;
        try {
            data = await request('/api/nas/status' + (activeSourceId ? '?source=' + enc(activeSourceId) : ''));
        } catch (err) {
            // 更新用户可能还留着已不存在的源（例如旧内置源）：清掉本地记录，按默认源重拉一次
            if (!activeSourceId || !err || err.nasKind !== 'missing') throw err;
            setStoredSource('');
            data = await request('/api/nas/status');
        }
        if (data.configured === false) applyUnconfiguredStatus(data);
        else applyConfiguredStatus(data);
    } catch (err) {
        NAS.status = null;
        NAS.statusKind = err.nasKind || 'net';
        NAS.locked = err.status === 401;
        NAS.lockMessage = NAS.locked ? (err.message || '') : '';
        NAS.statusError = err.nasKind === 'missing'
            ? '后端还没有提供网盘接口（/api/nas/status），这个来源暂时不可用'
            : (err.message || ERROR_TEXT.net);
    }
    NAS.ready = true;
    return NAS.status;
}
export function ensureStatus() { return NAS.ready ? Promise.resolve(NAS.status) : loadStatus(); }
// 已接入且配置过的源；未配置（还没添加网盘）也返回 false，面板走引导态而不是"离线"
export function nasConfigured() { return !!(NAS.status && NAS.status.configured !== false); }
export function nasUsable() {
    return !!(NAS.status && NAS.status.enabled && NAS.status.configured !== false && NAS.status.reachable);
}
// 索引扫描状态：兼容几种常见写法（index / scan 对象或顶层 indexing / scanned），后端没给就当未知
function finiteNumber(...values) {
    for (const value of values) {
        if (value === null || value === undefined || value === '') continue;
        const num = Number(value);
        if (Number.isFinite(num)) return num;
    }
    return 0;
}
function applyIndexState(data) {
    if (!data || typeof data !== 'object') return;
    const raw = (data.index && typeof data.index === 'object') ? data.index : (data.scan && typeof data.scan === 'object' ? data.scan : null);
    const running = data.indexing === true || data.scanning === true || !!(raw && (raw.running === true || raw.active === true));
    // 后端 /api/nas/status 的 index 里是 scanned_files（已扫文件数）
    const scanned = finiteNumber(raw && raw.scanned_files, raw && raw.scanned, raw && raw.indexed, data.scanned_files, data.scanned, raw && raw.files, data.indexed);
    if (!running && !scanned) return;
    NAS.index = { running, scanned, at: Date.now() };
}
// 扫描中过一段时间回读一次状态，扫完把「索引建立中」收掉（最小间隔 15s，避免每次搜索都 ping 网盘）
export function maybeRefreshIndex() {
    if (!NAS.index.running) return;
    if (Date.now() - Number(NAS.index.at || 0) < 15000) return;
    void loadStatus();
}
export function statusText() {
    if (!NAS.ready) return '正在连接…';
    if (!NAS.status) return '未接入';
    if (!NAS.status.enabled) return '已关闭';
    if (NAS.status.configured === false) return '未配置';
    if (!NAS.status.reachable) return '离线';
    return NAS.status.writable ? '可写' : '只读';
}

/* ───────── 浏览 ───────── */
export function childPaths(path) { return NAS.order[String(path || '')] || []; }
let navSeq = 0;   // 导航代次：browse 返回时如果已经被搜索/新导航取代，就丢弃这次结果
export async function browse(path, offset = 0, options = {}) {
    const target = String(path || NAS.root || '');
    if (!target || NAS.loading) return;
    // 浏览允许素材根与两个搜索盘；其它路径直接给中文提示，不发请求
    if (!isBrowsablePath(target)) {
        setStatus('该目录不在素材根或搜索共享盘内，暂时不能进入');
        return;
    }
    // 自动加载（首次进入 / 手动刷新）不抢用户正在用的搜索：慢一步返回的目录不能把搜索词清掉
    if (options.auto && NAS.searchMode) return;
    const token = ++navSeq;
    NAS.loading = true;
    NAS.error = '';
    NAS.errorKind = '';
    if (options.fromSearch) {
        // 从搜索结果点进目录：记住这次搜索，输入框里的词和结果集都保留，靠「搜索结果」面包屑返回
        const keyword = NAS.query.trim();
        const share = shareRootOf(target);
        NAS.searchSession = {
            keyword,
            entries: NAS.searchEntries.slice(),
            total: NAS.searchTotal,
            sourceId: activeSourceId,
            share: share ? share.path : '',
            rootPath: target,
            at: Date.now(),
        };
        NAS.searchMode = false;
    } else if (!NAS.searchMode && NAS.searchSession && withinSearchSession(target)) {
        // 从这次搜索进入的共享盘里继续浏览，保留搜索会话
        NAS.searchMode = false;
    } else if (!options.keepSearch) {
        NAS.query = '';
        NAS.searchMode = false;
        NAS.searchSession = null;
        NAS.searchEntries = [];
        NAS.searchTotal = 0;
        NAS.searching = false;
    }
    try {
        const data = await request(`/api/nas/browse?path=${enc(target)}&offset=${Math.max(0, Number(offset) || 0)}&limit=${NAS.limit}&sort=${NAS.sort}` + sourceQuery());
        if (token !== navSeq) return;
        const resolved = String(data.path || target);
        const entries = Array.isArray(data.entries) ? data.entries.filter(Boolean) : [];
        NAS.path = resolved;
        NAS.parent = String(data.parent || '');
        // 面包屑自己算：素材根内从「素材」开始，搜索盘内从盘名开始（后端 crumbs 只认素材根）
        NAS.crumbs = crumbsFor(resolved);
        NAS.entries = entries;
        NAS.total = Number.isFinite(Number(data.total)) ? Number(data.total) : entries.length;
        NAS.offset = Math.max(0, Number(offset) || 0);
        NAS.ids = new Set();
        NAS.sel = '';
        applyDirs(resolved, entries);
        selfCheckTree();
    } catch (err) {
        if (token !== navSeq) return;
        NAS.entries = [];
        NAS.total = 0;
        NAS.path = target;
        NAS.errorKind = err.nasKind || 'error';
        NAS.error = err.message || ERROR_TEXT[err.nasKind] || ERROR_TEXT.error;
        const node = treeNodeAt(target);
        if (node) node.expanded = false;
        selfCheckTree();
    } finally {
        if (token === navSeq) NAS.loading = false;
    }
}
export async function toggleNode(target) {
    const node = typeof target === 'string' ? treeNodeAt(target) : target;
    if (!node) return;
    if (node.expanded) { node.expanded = false; selfCheckTree(); return; }
    node.expanded = true;
    if (node.loaded || node.loading) { selfCheckTree(); return; }
    node.loading = true;
    try {
        const data = await request(`/api/nas/browse?path=${enc(node.path)}&offset=0&limit=500&sort=name` + sourceQuery());
        applyDirs(node.path, Array.isArray(data.entries) ? data.entries : []);
        node.loaded = true;
    } catch (err) {
        node.expanded = false;
        setStatus(`展开「${node.name}」失败：${err.message || '未知错误'}`);
    } finally {
        node.loading = false;
        selfCheckTree();
    }
}
// 手动刷新 / 外壳广播时先重读 status：来源可能被后端关掉，这时不能再拿旧状态去列目录
// 切换存储源：清空当前源的所有状态，再按新源重读状态 / 根目录
export async function activateSource(id) {
    setStoredSource(id);
    NAS.ready = false;
    NAS.status = null;
    NAS.statusError = '';
    NAS.statusKind = '';
    NAS.nodes = {};
    NAS.order = {};
    NAS.treeCheck = null;
    NAS.path = '';
    NAS.parent = '';
    NAS.crumbs = [];
    NAS.entries = [];
    NAS.total = 0;
    NAS.offset = 0;
    NAS.query = '';
    NAS.searchMode = false;
    NAS.searchSession = null;
    NAS.searchEntries = [];
    NAS.searchTotal = 0;
    NAS.searching = false;
    NAS.ids = new Set();
    NAS.sel = '';
    NAS.error = '';
    NAS.errorKind = '';
    NAS.builtin = false;
    NAS.locked = false;
    NAS.lockMessage = '';
    await loadStatus();
    if (nasUsable()) await browse(NAS.root, 0, { auto: true });
}
export async function refresh() {
    await loadStatus();
    if (!nasUsable()) return;
    await browse(NAS.path || NAS.root, 0, { auto: true });
}
export async function retry() {
    await loadStatus();
    if (!nasUsable()) return;
    if (!NAS.path || NAS.errorKind === 'denied' || NAS.errorKind === 'missing') await browse(NAS.root, 0);
    else await browse(NAS.path, 0);
}
export async function goRoot() { await browse(NAS.root, 0); }
// 下载原图：原图只在这里出现，网格和详情都只用缩略图
export function downloadEntry(entry) {
    if (!entry || isDir(entry)) return;
    const link = document.createElement('a');
    link.href = fileUrl(entry.path);
    link.download = entryName(entry);
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setStatus(`已开始下载：${entryName(entry)}`);
}
// 打开网盘来源时的首次加载：先拿状态，再列根目录；任何一步失败都只标记状态，不抛错
export async function ensureLoaded() {
    await ensureStatus();
    if (!nasUsable()) return;
    if (!NAS.path && !NAS.entries.length && !NAS.loading) await browse(NAS.root, 0, { auto: true });
}

/* ───────── 搜索 ───────── */
let searchTimer = 0;
let searchSeq = 0;   // 搜索代次：连续输入时只认最后一次
export function setQuery(value) {
    NAS.query = String(value == null ? '' : value);
    clearTimeout(searchTimer);
    searchSeq += 1;
    if (!NAS.query.trim()) {
        NAS.searchMode = false;
        NAS.searchSession = null;
        NAS.searchEntries = [];
        NAS.searchTotal = 0;
        NAS.searching = false;
        // 还没真正列过目录就直接搜索了：清空搜索后补一次根目录
        if (!NAS.path) void browse(NAS.root, 0);
        return;
    }
    // 输入新词 = 新搜索，旧的“搜索结果”会话作废
    NAS.searchMode = true;
    NAS.searchSession = null;
    // 搜索一开始就作废在途的目录浏览，避免慢的 browse 返回后把搜索词清掉（用户刚输入就被弹回目录）
    navSeq += 1;
    NAS.loading = false;
    const token = searchSeq;
    NAS.searching = true;
    searchTimer = setTimeout(() => { void runSearch(NAS.query.trim(), token); }, 350);
}
export function clearQuery() { setQuery(''); }
export const SEARCH_CRUMB_PATH = '__search_results__';
function withinSearchSession(target) {
    const session = NAS.searchSession;
    if (!session) return false;
    const base = String(session.share || session.rootPath || '').replace(/\/+$/, '');
    const path = String(target || '');
    if (!base || !path) return false;
    if (base === '/') return path.startsWith('/');
    return path === base || path.startsWith(base + '/');
}
// 搜索结果里点文件夹：保留搜索会话，目录用普通浏览展示
export function openSearchFolder(entry) {
    if (!entry || !isDir(entry)) return Promise.resolve(false);
    return browse(entry.path, 0, { fromSearch: true });
}
// 回到搜索结果：先立刻还原上次结果，再按同一个词重新拉一次
export function returnToSearch() {
    const session = NAS.searchSession;
    if (!session) return false;
    NAS.query = session.keyword;
    NAS.searchMode = true;
    NAS.searchEntries = Array.isArray(session.entries) ? session.entries.slice() : [];
    NAS.searchTotal = Number(session.total) || NAS.searchEntries.length;
    NAS.searching = true;
    clearTimeout(searchTimer);
    const token = ++searchSeq;
    void runSearch(session.keyword, token);
    return true;
}
export function displayCrumbs() {
    const crumbs = Array.isArray(NAS.crumbs) ? NAS.crumbs : [];
    if (!NAS.searchSession || NAS.searchMode) return crumbs;
    return [{ name: '搜索结果', path: SEARCH_CRUMB_PATH, virtual: true }, ...crumbs];
}
async function runSearch(keyword, token) {
    try {
        const data = await request(`/api/nas/search?q=${enc(keyword)}&limit=500` + sourceQuery());
        if (token !== searchSeq || keyword !== NAS.query.trim()) return;
        NAS.searchMode = true;
        applyIndexState(data);
        // 搜索结果保留文件夹（可以点进去），但显式标 dir / 以 / 结尾的脏数据仍过滤掉
        NAS.searchEntries = (Array.isArray(data.entries) ? data.entries : [])
            .filter(entry => entry && (isDir(entry) || !String(entry.path || '').endsWith('/')));
        NAS.searchTotal = Number.isFinite(Number(data.total)) ? Number(data.total) : NAS.searchEntries.length;
        maybeRefreshIndex();
    } catch (err) {
        if (token !== searchSeq || keyword !== NAS.query.trim()) return;
        NAS.searchEntries = [];
        NAS.searchTotal = 0;
        setStatus(`搜索失败：${err.message || '未知错误'}`);
    } finally {
        if (token === searchSeq) NAS.searching = false;
    }
}

/* ───────── 选择 ───────── */
export function visibleEntries() {
    return NAS.searchMode ? NAS.searchEntries : NAS.entries.filter(e => !isDir(e));
}
export function selectedEntry() {
    const list = visibleEntries();
    return list.find(e => entryId(e) === NAS.sel) || null;
}
export function clickCard(id, ev) {
    const target = String(id || '');
    if (!target) return;
    if (ev && (ev.metaKey || ev.ctrlKey)) { toggleId(target); return; }
    if (ev && ev.shiftKey && NAS.sel) { selectRange(target); return; }
    NAS.ids = new Set([target]);
    NAS.sel = target;
}
export function toggleId(id) {
    const target = String(id || '');
    if (!target) return;
    const next = new Set(NAS.ids);
    if (next.has(target)) { next.delete(target); if (NAS.sel === target) NAS.sel = [...next][next.size - 1] || ''; }
    else { next.add(target); NAS.sel = target; }
    NAS.ids = next;
}
export function toggleSelect(id) { toggleId(id); }
function selectRange(id) {
    const list = visibleEntries().map(entryId);
    const from = list.indexOf(NAS.sel);
    const to = list.indexOf(String(id));
    if (from < 0 || to < 0) { NAS.ids = new Set([String(id)]); NAS.sel = String(id); return; }
    const [a, b] = from < to ? [from, to] : [to, from];
    NAS.ids = new Set(list.slice(a, b + 1));
    NAS.sel = String(id);
}
export function selectAll() { NAS.ids = new Set(visibleEntries().map(entryId)); }
export function clearSelection() { NAS.ids = new Set(); NAS.sel = ''; }
export function toggleMulti() {
    NAS.multi = !NAS.multi;
    if (!NAS.multi) clearSelection();
}

/* ───────── 复制入库 / 拖拽引用 ───────── */
export async function importEntry(entry) {
    const path = entryId(entry);
    if (!path || NAS.importing[path] === 'busy') return;
    NAS.importing = { ...NAS.importing, [path]: 'busy' };
    setStatus(`正在把「${entryName(entry)}」固定到画布素材库...`);
    try {
        await request('/api/nas/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path, ...sourceParam() }),
        });
        NAS.importing = { ...NAS.importing, [path]: 'ok' };
        setStatus(`已固定到画布素材库：${entryName(entry)}`);
        note(`已固定到画布素材库：${entryName(entry)}`);
        await softReload(['assets', 'canvas', 'local']);
        setTimeout(() => {
            const next = { ...NAS.importing };
            delete next[path];
            NAS.importing = next;
        }, 2600);
    } catch (err) {
        const next = { ...NAS.importing };
        delete next[path];
        NAS.importing = next;
        setStatus(`固定失败：${err.message || '未知错误'}`);
        note(`固定失败：${err.message || '未知错误'}`, 'error');
    }
}
// 建文件夹：规格里只给了 {path}，按「新目录的完整路径」发送，父目录由后端从路径推出。
// 只建新目录，不带任何改名 / 移动 / 覆盖参数。
export async function createFolder(name) {
    const folder = String(name || '').trim();
    if (!folder) return false;
    if (NAS.builtin) { setStatus('公共素材库只读，不能新建文件夹；请先添加自己的网盘'); return false; }
    if (!NAS.status || !NAS.status.writable) { setStatus('网盘当前不可写入'); return false; }
    if (!isWithinMaterialRoot(NAS.path || NAS.root)) { setStatus('素材根之外是只读浏览，不能新建文件夹'); return false; }
    const parent = NAS.path || NAS.root;
    const target = parent.replace(/\/$/, '') + '/' + folder;
    setStatus(`正在新建文件夹「${folder}」...`);
    try {
        await request('/api/nas/mkdir', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: target, ...sourceParam() }),
        });
        setStatus(`已新建文件夹：${folder}`);
        note(`已新建文件夹：${folder}`);
        await browse(parent, 0);
        return true;
    } catch (err) {
        setStatus(`新建文件夹失败：${err.message || '未知错误'}`);
        note(`新建文件夹失败：${err.message || '未知错误'}`, 'error');
        return false;
    }
}
function absolute(url) { try { return new URL(url, location.origin).href; } catch (e) { return url; } }
// 拖进画布 = 引用模式。多选时拖其中任意一张 = 整批拖，载荷是节点数组（单选仍是单个节点对象）；
// 同时写 text/uri-list / text/plain，画布还没接自定义类型时仍能按 URL 兜底。
export function startDrag(event, id) {
    const target = String(id || '');
    const files = visibleEntries().filter(e => !isDir(e));
    const picked = NAS.ids.size > 1 && NAS.ids.has(target)
        ? files.filter(e => NAS.ids.has(entryId(e)))
        : [files.find(e => entryId(e) === target)].filter(Boolean);
    if (!event || !event.dataTransfer || !picked.length) return;
    const nodes = picked.map(referenceNode);
    const payload = nodes.length === 1 ? nodes[0] : nodes;
    const urls = picked.map(e => absolute(entryUrl(e))).join('\n');
    try {
        event.dataTransfer.effectAllowed = 'copy';
        event.dataTransfer.setData('application/x-nas-asset', JSON.stringify(payload));
        event.dataTransfer.setData('text/uri-list', urls);
        event.dataTransfer.setData('text/plain', urls);
    } catch (err) { /* 老浏览器忽略自定义类型即可，画布仍能按 URL 兜底 */ }
    NAS.dragging = target;
}
export function endDrag() { NAS.dragging = ''; }

/* ───────── 上传（XHR 才有进度） ───────── */
const MEDIA_RE = /\.(png|jpe?g|webp|gif|bmp|avif|heic|mp4|webm|mov|m4v|mkv|mp3|wav|flac|ogg|m4a|aac|psd|ai|eps|pdf|tif|tiff|zip)(\?|#|$)/i;
function mediaFiles(files) { return [...(files || [])].filter(f => f && (String(f.type || '').startsWith('image/') || String(f.type || '').startsWith('video/') || MEDIA_RE.test(f.name || ''))); }
// 上传永远是「重名自动改名，绝不覆盖」：落盘名和原名不同就说明后端加了后缀，提示里如实说清楚
function uploadMessage(count, rows, list, dir) {
    const renamed = (rows || []).filter((row, index) => {
        if (!row || row.ok === false) return false;
        if (row.renamed === true) return true;
        const original = list[index] && list[index].name;
        return !!(row.path && original && baseName(row.path) !== original);
    }).length;
    if (renamed) return `已上传 ${count} 个文件，其中 ${renamed} 个重名已自动改名保存`;
    return `已上传 ${count} 个文件到「${baseName(dir)}」`;
}
// 右键「复制」：只记路径，不复制文件；粘贴时再让后端做 CopyMove
export function copyEntries(entries) {
    const list = (Array.isArray(entries) ? entries : []).filter(entry => entry && entry.path);
    if (!list.length) return false;
    NAS.clipboard = {
        sourceId: activeSourceId,
        fromDir: NAS.path || NAS.root,
        items: list.map(entry => ({ path: String(entry.path), name: entryName(entry) })),
        at: Date.now(),
    };
    note(`已复制 ${list.length} 项，进入目标目录后右键粘贴`, 'ok');
    return true;
}
export function clipboardItems() { return NAS.clipboard ? NAS.clipboard.items : []; }
export function clipboardFromDir() { return NAS.clipboard ? NAS.clipboard.fromDir : ''; }
export async function pasteClipboard() {
    const clip = NAS.clipboard;
    if (!clip || !clip.items.length) { setStatus('剪贴板是空的'); return false; }
    if (NAS.builtin) { setStatus('公共素材库只读，不能粘贴'); return false; }
    if (!NAS.status || !NAS.status.writable) { setStatus('网盘当前不可写入，不能粘贴'); return false; }
    if (!isWithinMaterialRoot(NAS.path || NAS.root)) { setStatus('素材根之外是只读浏览，不能粘贴'); return false; }
    if (clip.sourceId && activeSourceId && clip.sourceId !== activeSourceId) { setStatus('不能跨网盘粘贴'); return false; }
    const toDir = NAS.path || NAS.root;
    const paths = clip.items.map(item => item.path);
    const baseBody = { to_dir: toDir };
    if (activeSourceId) baseBody.source = activeSourceId;
    setStatus(`正在复制 ${paths.length} 项...`);
    let copied = 0;
    const failed = [];
    let lastError = null;
    for (const path of paths) {
        try {
            // 后端 copy 一次只接受一个 from 字符串；多选逐条调用
            await request('/api/nas/copy', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...baseBody, from: path }),
            });
            copied += 1;
        } catch (err) {
            lastError = err;
            failed.push({ path, reason: err && err.message ? err.message : '复制失败' });
        }
    }
    if (!copied) {
        const message = lastError && lastError.nasKind === 'missing'
            ? '当前后端还不支持复制'
            : (lastError && lastError.message ? lastError.message : '粘贴失败');
        setStatus(`粘贴失败：${message}`);
        note(`粘贴失败：${message}`, 'error');
        return false;
    }
    if (failed.length) {
        note(`已复制 ${copied} 项，重名已自动改名；${failed.length} 项失败：${failed[0].reason}`, 'error');
        setStatus(`已复制 ${copied} 项，${failed.length} 项失败`);
    } else {
        note(`已复制 ${copied} 项，重名已自动改名`, 'ok');
        setStatus(`已复制 ${copied} 项`);
    }
    await browse(toDir, 0);
    return true;
}
// 删除：只允许后端标了 can_delete 的条目；移到群晖回收站，不做永久删除
export async function deleteEntries(entries) {
    const list = (Array.isArray(entries) ? entries : []).filter(entry => entry && entry.path && entry.can_delete === true);
    if (!list.length) { setStatus('没有可删除的条目'); return false; }
    if (NAS.builtin) { setStatus('公共素材库只读，不能删除'); return false; }
    if (!NAS.status || !NAS.status.writable) { setStatus('网盘当前不可写入，不能删除'); return false; }
    if (!isWithinMaterialRoot(NAS.path || NAS.root)) { setStatus('素材根之外是只读浏览，不能删除'); return false; }
    const paths = list.map(entry => String(entry.path));
    const body = { paths };
    if (activeSourceId) body.source = activeSourceId;
    setStatus('正在移到群晖回收站...');
    try {
        const data = await request('/api/nas/delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        const deleted = Array.isArray(data.deleted) ? data.deleted : [];
        const skipped = Array.isArray(data.skipped) ? data.skipped : [];
        const count = deleted.length || Number(data.deleted_count || 0) || Math.max(0, paths.length - skipped.length);
        if (skipped.length) {
            const reasonText = skipped
                .slice(0, 3)
                .map(item => `${baseName(item.path || '') || item.path || '条目'}（${item.reason || '未删除'}）`)
                .join('；');
            note(`已移到回收站 ${count} 项；跳过 ${skipped.length} 项：${reasonText}`, 'error');
            setStatus(`已删除 ${count} 项，跳过 ${skipped.length} 项`);
        } else {
            note(`已移到回收站 ${count} 项，可在群晖里恢复`, 'ok');
            setStatus(`已移到回收站 ${count} 项`);
        }
        await browse(NAS.path || NAS.root, 0);
        return { ok: true, deleted: count, skipped: skipped.length };
    } catch (err) {
        const message = err && err.nasKind === 'missing'
            ? '当前后端还不支持删除'
            : (err && err.message ? err.message : '删除失败');
        setStatus(`删除失败：${message}`);
        note(`删除失败：${message}`, 'error');
        return false;
    }
}
// 当前目录能不能接收上传：必须可写、在素材根内、且没有正在跑的一批
export function canUploadHere() {
    return !!(NAS.status && NAS.status.writable && !NAS.builtin && isWithinMaterialRoot(NAS.path || NAS.root));
}
export function isBuiltinSource() { return !!NAS.builtin; }
// 素材库条目的 name 常常没有后缀（例如「lib_xxx_武星」），上传前从 URL / MIME 补一个，网盘侧才能当图片处理
function withFileExtension(name, url, mime) {
    const base = String(name || 'asset').trim() || 'asset';
    if (/\.[a-z0-9]{1,8}$/i.test(base)) return base;
    let ext = '';
    try {
        const last = new URL(url, location.origin).pathname.split('/').pop() || '';
        const match = last.match(/\.([a-z0-9]{1,8})$/i);
        if (match) ext = '.' + match[1].toLowerCase();
    } catch (err) { /* 非法 URL 就按 MIME 推 */ }
    if (!ext) {
        const byMime = {
            'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif',
            'video/mp4': '.mp4', 'video/webm': '.webm', 'audio/mpeg': '.mp3', 'audio/wav': '.wav',
        };
        ext = byMime[String(mime || '').toLowerCase()] || '';
    }
    return base + ext;
}
async function fetchAssetFile(item) {
    let res;
    try {
        res = await fetch(item.url, { credentials: 'same-origin' });
    } catch (err) {
        throw new Error('读取素材失败（网络不可达）');
    }
    if (!res.ok) throw new Error('读取素材失败（HTTP ' + res.status + '）');
    const blob = await res.blob();
    if (!blob.size) throw new Error('读取到的素材是空文件');
    const name = withFileExtension(item.name, item.url, blob.type);
    return new File([blob], name, { type: blob.type || 'application/octet-stream' });
}
// 从素材库卡片（或任意同页拖拽源）来的 URL：先取成 blob，再走同一个上传接口拿进度
export async function uploadFromAssets(items) {
    const list = Array.isArray(items) ? items.filter(item => item && item.url) : [];
    if (!list.length) return false;
    if (NAS.builtin) { setStatus('公共素材库只读，不能上传；请先添加自己的网盘'); return false; }
    if (!NAS.status || !NAS.status.writable) { setStatus('网盘当前不可写入'); return false; }
    if (!isWithinMaterialRoot(NAS.path || NAS.root)) { setStatus('素材根之外是只读浏览，不能上传'); return false; }
    if (NAS.uploading) { setStatus('正在上传，请等这一批完成'); return false; }
    const files = [];
    const failed = [];
    for (let index = 0; index < list.length; index += 1) {
        const item = list[index];
        setStatus(`正在读取素材 ${index + 1}/${list.length}：${item.name || ''}`);
        try {
            files.push(await fetchAssetFile(item));
        } catch (err) {
            failed.push(`${item.name || item.url}（${err.message || '读取失败'}）`);
        }
    }
    if (!files.length) {
        setStatus(`读不到要上传的素材：${failed[0] || '未知原因'}`);
        note(`读不到要上传的素材：${failed[0] || '未知原因'}`, 'error');
        return false;
    }
    if (failed.length) setStatus(`有 ${failed.length} 个素材读取失败，继续上传其余 ${files.length} 个`);
    return uploadFiles(files);
}
export function uploadFiles(files) {
    if (NAS.builtin) { setStatus('公共素材库只读，不能上传；请先添加自己的网盘'); return Promise.resolve(false); }
    if (!NAS.status || !NAS.status.writable) { setStatus('网盘当前不可写入'); return Promise.resolve(false); }
    if (!isWithinMaterialRoot(NAS.path || NAS.root)) { setStatus('素材根之外是只读浏览，不能上传'); return Promise.resolve(false); }
    if (NAS.uploading) { setStatus('正在上传，请等这一批完成'); return Promise.resolve(false); }
    const list = mediaFiles(files);
    if (!list.length) { setStatus('没有可上传的图片/视频文件'); return Promise.resolve(false); }
    const dir = NAS.path || NAS.root;
    const mode = mockMode();
    return new Promise(resolve => {
        NAS.uploading = { total: list.length, percent: 0 };
        const finish = async (ok, message) => {
            NAS.uploading = null;
            setStatus(message);
            note(message, ok ? 'ok' : 'error');
            if (ok) await browse(dir, 0);
            resolve(ok);
        };
        if (mode) {
            let percent = 0;
            const timer = setInterval(() => {
                percent = Math.min(100, percent + 10);
                NAS.uploading = { total: list.length, percent };
                if (percent >= 100) {
                    clearInterval(timer);
                    void finish(true, `已上传 ${list.length} 个文件到「${baseName(dir)}」`);
                }
            }, 120);
            return;
        }
        const form = new FormData();
        form.append('dir', dir);
        if (activeSourceId) form.append('source', activeSourceId);
        list.forEach(file => form.append('files', file));
        const xhr = new XMLHttpRequest();
        xhr.open('POST', '/api/nas/upload');
        xhr.upload.onprogress = ev => {
            if (ev.lengthComputable && NAS.uploading) NAS.uploading = { total: list.length, percent: Math.round(ev.loaded / ev.total * 100) };
        };
        xhr.onload = () => {
            let data = null;
            try { data = JSON.parse(xhr.responseText || '{}'); } catch (err) { data = null; }
            if (xhr.status >= 200 && xhr.status < 300) {
                const rows = Array.isArray(data && data.files) ? data.files : [];
                const count = rows.length ? rows.filter(row => row && row.ok !== false).length : list.length;
                void finish(true, uploadMessage(count, rows, list, dir));
                return;
            }
            const kind = kindOfStatus(xhr.status);
            void finish(false, `上传失败：${(data && (data.detail || data.message)) || ERROR_TEXT[kind]}`);
        };
        xhr.onerror = () => { void finish(false, `上传失败：${ERROR_TEXT.net}`); };
        xhr.send(form);
    });
}

/* ───────── 前端 mock（仅预览用，不参与真实联调） ───────── */
function mockMode() {
    try {
        const fromQuery = new URLSearchParams(location.search).get('nasMock');
        if (fromQuery) return fromQuery === 'off' ? '' : fromQuery;
        const saved = localStorage.getItem(MOCK_KEY);
        return ['ok', 'offline', 'denied', 'empty', 'missing', 'disabled'].includes(saved) ? saved : '';
    } catch (err) { return ''; }
}
const sleep = ms => new Promise(done => setTimeout(done, ms));
const MOCK_DIRS = {
    '': ['优秀案例工作流', '商品主图', '视频素材', '_空目录'],
    '/优秀案例工作流': ['海报', '详情页'],
    '/优秀案例工作流/海报': [],
    '/优秀案例工作流/详情页': [],
    '/商品主图': [],
    '/视频素材': [],
    '/_空目录': [],
};
const MOCK_COUNTS = { '': 6, '/优秀案例工作流': 137, '/优秀案例工作流/海报': 32, '/优秀案例工作流/详情页': 58, '/商品主图': 24, '/视频素材': 12, '/_空目录': 0 };
const MOCK_EXT = { '': 'jpg', '/优秀案例工作流': 'jpg', '/优秀案例工作流/海报': 'jpg', '/优秀案例工作流/详情页': 'jpg', '/商品主图': 'png', '/视频素材': 'mp4' };
const MOCK_PALETTE = [['#e7eef6', '#b9cadd'], ['#f6ece7', '#d9bfb2'], ['#e9f2ec', '#b7cfc1'], ['#efeaf6', '#c6b9dd'], ['#f5f0e4', '#d8cba6'], ['#e8f0f4', '#aec4cf']];
function mockThumb(seed, name) {
    const pair = MOCK_PALETTE[seed % MOCK_PALETTE.length];
    const label = String(name).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${pair[0]}"/><stop offset="1" stop-color="${pair[1]}"/></linearGradient></defs><rect width="320" height="320" fill="url(#g)"/><text x="160" y="168" font-family="PingFang SC,Microsoft YaHei,sans-serif" font-size="17" fill="rgba(20,20,20,.5)" text-anchor="middle">${label}</text></svg>`;
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}
function joinPath(dir, name) { return String(dir).replace(/\/$/, '') + '/' + name; }
function mockCount(rel) { return mockMode() === 'empty' && rel === '' ? 0 : (MOCK_COUNTS[rel] || 0); }
function mockFilesIn(rel, path) {
    const count = mockCount(rel);
    const ext = MOCK_EXT[rel] || 'jpg';
    const video = ext === 'mp4';
    return Array.from({ length: count }, (_, i) => {
        const index = i + 1;
        const name = `${video ? '素材视频' : '案例图'}-${String(index).padStart(3, '0')}.${ext}`;
        return {
            name,
            path: joinPath(path, name),
            isdir: false,
            size: (video ? 42e6 : 18e6) + index * 913,
            mtime: 1764000000 - index * 86400,
            type: video ? 'video' : 'image',
            thumb_url: mockThumb(index + rel.length, name),
            can_delete: index === 1,
        };
    });
}
function mockCrumbs(path) {
    const out = [{ name: '素材', path: MOCK_ROOT }];
    let cur = MOCK_ROOT;
    String(path).slice(MOCK_ROOT.length).split('/').filter(Boolean).forEach(seg => {
        cur = joinPath(cur, seg);
        out.push({ name: seg, path: cur });
    });
    return out;
}
function mockBrowse(rel, path, offset, limit) {
    if (!(rel in MOCK_DIRS)) throw nasError('missing', '网盘目录不存在');
    const dirs = (mockMode() === 'empty' && rel === '' ? [] : MOCK_DIRS[rel]).map(name => ({
        name, path: joinPath(path, name), isdir: true, size: 0, mtime: 1764000000, type: 'dir', thumb_url: null,
    }));
    const all = [...dirs, ...mockFilesIn(rel, path)];
    return { path, parent: rel ? path.slice(0, path.lastIndexOf('/')) : '', crumbs: mockCrumbs(path), total: all.length, entries: all.slice(offset, offset + limit) };
}
// 搜索结果模拟后端新字段：share=盘、rel=相对盘路径、dir=所在目录（相对盘）
function mockWithLocation(entry) {
    const share = '电商云盘';
    const sharePrefix = '/' + share;
    const rel = entry.path.startsWith(sharePrefix) ? entry.path.slice(sharePrefix.length) : '/' + entry.name;
    const cut = rel.lastIndexOf('/');
    return { ...entry, share, rel, dir: cut > 0 ? rel.slice(0, cut) : '/' };
}
function mockAllFiles() {
    const out = [];
    Object.keys(MOCK_COUNTS).forEach(rel => {
        const dirPath = rel ? MOCK_ROOT + rel : MOCK_ROOT;
        mockFilesIn(rel, dirPath).forEach(f => out.push({ ...f, path: dirPath + '/' + f.name }));
    });
    return out;
}
// 前端 mock 的「自建源」数据，便于后端未就绪时预览设置弹窗
let mockSources = [
    { id: 'src_builtin', name: '公司群晖', kind: 'dsm', base_url: 'https://nas.example.com:5001', root: MOCK_ROOT, username: 'nas-user', builtin: true, has_secret: true, store_secret: true, locked: false, status: 'ok', options: { verify_tls: false } },
    { id: 'src_demo', name: '我的私有云', kind: 'webdav', base_url: 'https://demo.example.com/dav', root: '/', username: 'me', builtin: false, has_secret: true, store_secret: true, locked: false, status: 'ok', options: { verify_tls: true } },
];
let mockSourceSeq = 1;
function mockSourcesPayload() {
    return { sources: mockSources.map(item => ({ ...item, secret: undefined })), max: 3 };
}
function mockSourceTest(body) {
    const payload = body || {};
    const base = String(payload.base_url || '');
    if (!base) return { ok: false, message: '请填写地址' };
    if (/bad|fail|wrong/i.test(base)) return { ok: false, message: '账号或密码不正确' };
    return { ok: true, folders: 12, message: payload.kind === 'dsm' ? '群晖 DSM' : 'WebDAV' };
}
async function mockRequest(mode, url, options = {}) {
    await sleep(180);
    const parsed = new URL(url, location.origin);
    const path = parsed.pathname;
    const method = String((options && options.method) || 'GET').toUpperCase();
    if (path === '/api/nas/sources') {
        if (method === 'GET') return mockSourcesPayload();
        if (method === 'POST') {
            const body = JSON.parse(options.body || '{}');
            const item = {
                id: 'src_mock_' + (++mockSourceSeq), name: body.name || '新网盘', kind: body.kind || 'webdav',
                base_url: body.base_url || '', root: body.root || '/', username: body.username || '',
                builtin: false, has_secret: !!body.secret, store_secret: body.store_secret !== false,
                locked: body.store_secret === false, status: 'idle', options: body.options || { verify_tls: true },
            };
            mockSources = [...mockSources, item];
            return { ok: true, id: item.id, source: item };
        }
    }
    if (path === '/api/nas/sources/test' && method === 'POST') {
        return mockSourceTest(JSON.parse(options.body || '{}'));
    }
    const sourceMatch = path.match(/^\/api\/nas\/sources\/([^/]+)(\/(test|unlock|lock))?$/);
    if (sourceMatch) {
        const id = decodeURIComponent(sourceMatch[1]);
        const target = mockSources.find(item => item.id === id);
        if (!target) throw nasError('missing', '网盘源不存在');
        if (sourceMatch[3] === 'test') return mockSourceTest({ ...target, ...(options.body ? JSON.parse(options.body) : {}) });
        if (sourceMatch[3] === 'unlock') {
            const body = JSON.parse(options.body || '{}');
            if (!String(body.secret || '').trim()) throw nasError('denied', '请输入密码', 401);
            if (/wrong|bad/i.test(String(body.secret))) throw nasError('denied', '账号或密码不正确', 401);
            target.locked = false;
            target.has_secret = false;
            return { ok: true, locked: false };
        }
        if (sourceMatch[3] === 'lock') {
            if (target.store_secret === false) target.locked = true;
            return { ok: true, locked: !!target.locked };
        }
        if (method === 'PUT') {
            const body = JSON.parse(options.body || '{}');
            Object.assign(target, body, { has_secret: body.secret ? true : target.has_secret });
            if (body.store_secret === false) { target.store_secret = false; target.locked = true; }
            if (body.store_secret === true) { target.store_secret = true; target.locked = false; }
            return { ok: true, source: target };
        }
        if (method === 'DELETE') {
            if (target.builtin) throw nasError('denied', '内置网盘不能删除');
            mockSources = mockSources.filter(item => item.id !== id);
            return { ok: true };
        }
    }
    if (path === '/api/nas/status') {
        if (mode === 'missing') throw nasError('missing', ERROR_TEXT.net);
        if (mode === 'disabled') return { enabled: false, root: MOCK_ROOT, reachable: true, writable: false };
        const active = mockSources.find(item => item.id === (parsed.searchParams.get('source') || '')) || mockSources[0];
        return {
            enabled: true, root: MOCK_ROOT, reachable: mode !== 'offline', writable: true,
            builtin: !!(active && active.builtin), locked: !!(active && active.locked),
            source_name: active ? active.name : '',
        };
    }
    if (mode === 'disabled') throw nasError('missing', '网盘来源已关闭');
    if (mode === 'offline') throw nasError('offline', ERROR_TEXT.offline);
    if (mode === 'denied') throw nasError('denied', ERROR_TEXT.denied);
    if (path === '/api/nas/browse') {
        const activeSource = mockSources.find(item => item.id === (parsed.searchParams.get('source') || ''));
        if (activeSource && activeSource.locked) throw nasError('denied', '网盘未解锁，请输入密码后再试', 401);
        const target = parsed.searchParams.get('path') || MOCK_ROOT;
        const rel = target === MOCK_ROOT ? '' : target.startsWith(MOCK_ROOT + '/') ? target.slice(MOCK_ROOT.length) : null;
        if (rel === null) throw nasError('missing', ERROR_TEXT.missing);
        return mockBrowse(rel, target, Number(parsed.searchParams.get('offset') || 0), Number(parsed.searchParams.get('limit') || 100));
    }
    if (path === '/api/nas/search') {
        const keyword = String(parsed.searchParams.get('q') || '').trim().toLowerCase();
        const hits = mockAllFiles().filter(f => f.name.toLowerCase().includes(keyword)).map(mockWithLocation);
        // 模拟后端新字段：share / rel / dir + 索引扫描中
        return { entries: hits.slice(0, 500), total: hits.length, indexing: true, scanned: 1280 };
    }
    if (path === '/api/nas/mkdir') {
        await sleep(260);
        return { ok: true };
    }
    if (path === '/api/nas/copy') {
        await sleep(420);
        const body = JSON.parse(options.body || '{}');
        const from = Array.isArray(body.from) ? body.from : (body.from ? [body.from] : []);
        return { ok: true, copied: from.length, files: from.map(item => ({ path: item })) };
    }
    if (path === '/api/nas/delete') {
        await sleep(420);
        const body = JSON.parse(options.body || '{}');
        const paths = Array.isArray(body.paths) ? body.paths : [];
        return { ok: true, deleted: paths.map(item => ({ path: item })), skipped: [] };
    }
    if (path === '/api/nas/import') {
        await sleep(320);
        return { ok: true };
    }
    return {};
}
