<script setup>
// 画布列表（替换旧 canvas-list.html）。功能一一对应：
//   顶部介绍 + 开始创作 / 继续上次 + 三张轮播（图像 / 视频 / 节点）；搜索、排序（记在本机）、新建画布；
//   卡片（1–4 张缩略图铺满、智能/画布标记、打开、更多：重命名 / 复制画布 / 权限 / 删除）；
//   回收站（角标、恢复、彻底删除二次确认、清空）；新建选择器（普通 / 智能）；空状态 / 无搜索结果。
// 改进：删除改为「立即删除 + 5 秒撤销」；复制画布会连同节点和连线一起复制（旧版只建了同名空画布）。
import { ref, computed, onMounted, onBeforeUnmount, watch, nextTick } from 'vue';
import NvIcon from '../../components/NvIcon.vue';
import FolderCard from './FolderCard.vue';
import { openCloudLogin, state, toast } from '../../lib/store.js';
import { auth } from '../../lib/auth.js';
import {
    cloud,
    deleteCanvasTransfer,
    fetchCanvasTransfers,
    loadCloud,
    restoreCanvasFromCloud,
    uploadCanvasToCloud,
} from '../../lib/cloud.js';
import { openCanvasUrl } from '../../lib/bridge.js';
import { assetPreviewUrl, zhCompare } from '../assets/lib/util.js';

const SORT_KEY = 'novai_canvas_list_sort';
const THUMB_W = 480;         // 卡片缩略图长边；原图只在打开画布/大图预览时用
const FIRST_BATCH = 12;      // 首屏渲染卡片数
const BATCH = 12;            // 每次「继续加载」追加数
const SORTS = [
    { id: 'updated', label: '最近更新' },
    { id: 'created', label: '最近创建' },
    { id: 'name', label: '按名称' },
];

const canvases = ref([]);
const folders = ref([]);
const activeFolderId = ref('');         // '' = 根目录；否则只看这个文件夹里的画布
const trash = ref([]);
const loaded = ref(false);
const query = ref('');
const sort = ref((() => { try { const v = localStorage.getItem(SORT_KEY); return SORTS.some(s => s.id === v) ? v : 'updated'; } catch (e) { return 'updated'; } })());
const sortOpen = ref(false);
const menuFor = ref('');         // 哪张画布卡片的「更多」菜单开着
const folderMenuFor = ref('');   // 哪个文件夹卡片的「更多」菜单开着
const menuView = ref('');        // '' = 一级菜单，'move' = 移动到文件夹的二级列表
const trashOpen = ref(false);
const confirm = ref(null);       // { title, desc, ok, run }
const confirmBusy = ref(false);
const rename = ref(null);        // { id, value }
const renameEl = ref(null);
const undo = ref(null);          // { text, run, key, timer }
const creating = ref('');
const creatingFolder = ref(false);

/* ───────── 数据 ───────── */
async function getJSON(url, opts) {
    const r = await fetch(url, opts);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
}
function sameJson(a, b) {
    try { return JSON.stringify(a) === JSON.stringify(b); } catch (e) { return false; }
}
async function loadCanvases() {
    try {
        const d = await getJSON('/api/canvases', { cache: 'no-store' });
        const next = d.canvases || [];
        if (!sameJson(next, canvases.value)) canvases.value = next;
    } catch (e) { /* 服务没起来时保留旧数据 */ }
}
// 文件夹接口没上线 / 读失败时按「没有文件夹」处理：列表退化成原来的平铺画布，不会白屏
async function loadFolders() {
    try {
        const d = await getJSON('/api/canvas-folders', { cache: 'no-store' });
        const next = Array.isArray(d.folders) ? d.folders : [];
        if (!sameJson(next, folders.value)) folders.value = next;
    } catch (e) {
        if (folders.value.length) folders.value = [];
    }
    if (activeFolderId.value && !folders.value.some(f => f.id === activeFolderId.value)) activeFolderId.value = '';
}
async function loadAll() {
    await Promise.all([loadCanvases(), loadFolders()]);
    loaded.value = true;
    loadTrash();
}
async function loadTrash() {
    try {
        const d = await getJSON('/api/canvases/trash');
        const next = d.canvases || [];
        if (!sameJson(next, trash.value)) trash.value = next;
    } catch (e) {}
}

const folderById = computed(() => new Map(folders.value.map(f => [f.id, f])));
const activeFolder = computed(() => (activeFolderId.value ? folderById.value.get(activeFolderId.value) || null : null));
// 根目录画布 = 没归属，或归属的文件夹已不存在（孤儿回落到根目录，不丢画布）
const rootCanvases = computed(() => canvases.value.filter(c => {
    const id = String(c.folder || '');
    return !id || !folderById.value.has(id);
}));
const viewCanvases = computed(() => (activeFolder.value
    ? canvases.value.filter(c => String(c.folder || '') === activeFolder.value.id)
    : rootCanvases.value));
function matchText(text) {
    const q = query.value.trim().toLowerCase();
    return !q || String(text || '').toLowerCase().includes(q);
}
const shownFolders = computed(() => (activeFolder.value ? [] : folders.value.filter(f => matchText(f.title))));
const shown = computed(() => {
    const mode = sort.value;
    return viewCanvases.value.filter(c => matchText(c.title)).slice().sort((a, b) => {
        if (mode === 'name') return zhCompare(a.title, b.title);
        if (mode === 'created') return (b.created_at || 0) - (a.created_at || 0);
        return (b.updated_at || b.created_at || 0) - (a.updated_at || a.created_at || 0);
    });
});
const renderLimit = ref(FIRST_BATCH);
const renderList = computed(() => shown.value.slice(0, renderLimit.value));
const restCount = computed(() => Math.max(0, shown.value.length - renderLimit.value));
function renderMore() { renderLimit.value = Math.min(shown.value.length, renderLimit.value + BATCH); }
// 搜索 / 排序 / 换文件夹才回到首批；数据刷新（例如从别的页面切回来）不应把用户已展开的批次打回 12 张。
// 筛选切换可能一次移除上百张卡：此时暂停逐张退场动效，否则每个退场元素都要量过渡，布局会拖到近 1 秒。
const skipListAnim = ref(false);
let skipListAnimTimer = 0;
watch([query, sort, activeFolderId], () => {
    skipListAnim.value = true;
    renderLimit.value = FIRST_BATCH;
    clearTimeout(skipListAnimTimer);
    skipListAnimTimer = setTimeout(() => { skipListAnim.value = false; }, 80);
});
watch(canvases, () => {
    renderLimit.value = Math.min(Math.max(renderLimit.value, FIRST_BATCH), Math.max(FIRST_BATCH, shown.value.length));
});

const label = computed(() => {
    if (query.value.trim()) return `找到 ${shownFolders.value.length + shown.value.length} 个`;
    if (activeFolder.value) return `${shown.value.length} 个画布`;
    return `${folders.value.length} 个文件夹 · ${rootCanvases.value.length} 个画布`;
});
const sortLabel = computed(() => (SORTS.find(s => s.id === sort.value) || SORTS[0]).label);
function pickSort(id) {
    sort.value = id; sortOpen.value = false;
    try { localStorage.setItem(SORT_KEY, id); } catch (e) {}
}

function folderThumbs(f) {
    return (f.thumbnails || []).filter(Boolean).slice(0, 3).map(u => thumbSrc(u));
}
const timeTextCache = new Map();
function formatTime(value) {
    if (!value) return '--';
    const raw = Number(value);
    if (timeTextCache.has(raw)) return timeTextCache.get(raw);
    const d = new Date(raw < 1e10 ? raw * 1000 : raw);
    let out = '--';
    if (!Number.isNaN(d.getTime())) out = d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    if (timeTextCache.size > 2048) timeTextCache.clear();
    timeTextCache.set(raw, out);
    return out;
}
const thumbsCache = new WeakMap();
function thumbsOf(c) {
    const source = c.thumbnails;
    const hit = thumbsCache.get(c);
    if (hit && hit.source === source) return hit.value;
    const value = (source || []).filter(Boolean).slice(0, 4);
    thumbsCache.set(c, { source, value });
    return value;
}
const failedPreview = ref(new Set());  // 缩略图接口失败的图回落原图；原图也失败才移除
function thumbSrc(u) { return failedPreview.value.has(u) ? u : assetPreviewUrl(u, THUMB_W); }
function onThumbError(c, u) {
    const proxied = assetPreviewUrl(u, THUMB_W) !== u;
    if (proxied && !failedPreview.value.has(u)) {
        const next = new Set(failedPreview.value);
        next.add(u);
        failedPreview.value = next;
        return;
    }
    c.thumbnails = (c.thumbnails || []).filter(x => x !== u);
}

/* ───────── 打开 / 新建 ───────── */
function canvasUrl(c) {
    const enc = encodeURIComponent(c.id);
    const project = encodeURIComponent(c.project || 'default');
    return (c.kind === 'smart' ? '/static/smart-canvas.html' : '/static/canvas.html') + '?id=' + enc + '&project=' + project;
}
function open(c) { closeMenus(); openCanvasUrl(canvasUrl(c)); }

/* ───────── 加入协作（粘贴邀请码） ───────── */
const joinOpen = ref(false);
const joinCode = ref('');
const joinBusy = ref(false);
const joinError = ref('');
function openJoin() { closeMenus(); joinCode.value = ''; joinError.value = ''; joinOpen.value = true; }
function closeJoin() { if (!joinBusy.value) joinOpen.value = false; }
async function submitJoin() {
    const raw = joinCode.value.trim();
    const deep = /novai:(?:\/\/)?collab\/([0-9A-Za-z]{10})/i.exec(raw);
    const code = (deep ? deep[1] : raw).toUpperCase();
    if (!/^[0-9A-Za-z]{10}$/.test(code)) {
        joinError.value = '邀请码是 10 位字符，请粘贴完整邀请链接或邀请码';
        return;
    }
    joinBusy.value = true;
    joinError.value = '';
    try {
        const d = await getJSON('/api/cloud/collab/join', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code }),
        });
        const id = String(d?.canvas_id || d?.canvasId || '');
        if (!id) throw new Error('HTTP 200');
        joinOpen.value = false;
        toast('已加入协作，正在打开画布');
        openCanvasUrl('/static/canvas.html?id=' + encodeURIComponent(id));
    } catch (e) {
        const status = Number(String(e && e.message || '').replace('HTTP ', '')) || 0;
        if (status === 401) openCloudLogin();
        joinError.value = status === 401 ? '请先登录 NOVAI 账号'
            : status === 404 || status === 410 ? '邀请已过期或被撤销'
                : status === 403 ? '你已被移出协作'
                    : status === 409 ? '对方已结束协作'
                        : '加入协作失败，请检查网络后重试';
    } finally {
        joinBusy.value = false;
    }
}

/* ───────── 文件夹（只做一层：根目录 → 文件夹 → 画布） ───────── */
function openFolder(f) {
    closeMenus();
    query.value = '';
    activeFolderId.value = f.id;
}
function exitFolder() {
    closeMenus();
    query.value = '';
    activeFolderId.value = '';
    loadFolders();    // 返回根目录时重拉一次：计数 / 缩略图保持新鲜
}
async function createFolder(title) {
    if (creatingFolder.value) return null;
    creatingFolder.value = true;
    try {
        const d = await getJSON('/api/canvas-folders', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: title || '' }),
        });
        if (!d.folder) throw new Error('no folder');
        folders.value = [d.folder].concat(folders.value.filter(f => f.id !== d.folder.id));
        return d.folder;
    } catch (e) {
        toast('新建文件夹失败，请检查服务是否在运行', { danger: true, icon: 'alert' });
        return null;
    } finally {
        creatingFolder.value = false;
    }
}
async function createFolderAndRename() {
    const f = await createFolder('');
    if (f) startFolderRename(f);
}
function startFolderRename(f) {
    closeMenus();
    rename.value = { kind: 'folder', id: f.id, value: f.title || '' };
}
async function askRemoveFolder(f) {
    closeMenus();
    const n = Math.max(0, Number(f.canvas_count) || 0);
    confirm.value = {
        title: '删除文件夹「' + (f.title || '未命名文件夹') + '」？',
        desc: n
            ? '只删除文件夹：里面的 ' + n + ' 个画布会回到根目录，不会被删除。'
            : '这个文件夹是空的，删除后不影响任何画布。',
        ok: '删除文件夹',
        fail: '删除文件夹失败',
        run: async () => {
            await getJSON('/api/canvas-folders/' + encodeURIComponent(f.id), { method: 'DELETE' });
            folders.value = folders.value.filter(x => x.id !== f.id);
            if (activeFolderId.value === f.id) activeFolderId.value = '';
            await loadCanvases();
            toast(n ? '已删除文件夹，' + n + ' 个画布回到根目录' : '已删除文件夹', { icon: 'trash' });
        },
    };
}
async function assignFolder(canvasId, folderId) {
    return getJSON('/api/canvases/' + encodeURIComponent(canvasId) + '/folder', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folder_id: folderId || '' }),
    });
}
function openMove(c) {
    menuFor.value = c.id;
    menuView.value = 'move';
    sortOpen.value = false;
}
async function moveTo(c, folderId) {
    closeMenus();
    const target = folders.value.find(f => f.id === folderId);
    try {
        const d = await assignFolder(c.id, folderId);
        if (d && d.canvas) c.folder = String(d.canvas.folder || '');
        toast(folderId ? '已移动到「' + (target ? target.title : '文件夹') + '」' : '已移出到根目录', { icon: 'folder' });
        await loadFolders();
    } catch (e) {
        toast('移动失败，请稍后重试', { danger: true, icon: 'alert' });
    }
}
async function createFolderAndMove(c) {
    closeMenus();
    const f = await createFolder('');
    if (!f) return;
    await moveTo(c, f.id);
    startFolderRename(f);  // 建完直接改名，省一次菜单操作
}

/* ───────── 批量管理 ───────── */
const manage = ref(false);
const picked = ref(new Set());
const pickedCount = computed(() => picked.value.size);
const folderKey = id => 'f:' + id;
const canvasKey = id => 'c:' + id;
const allPicked = computed(() => {
    const total = shownFolders.value.length + shown.value.length;
    return total > 0
        && shownFolders.value.every(f => picked.value.has(folderKey(f.id)))
        && shown.value.every(c => picked.value.has(canvasKey(c.id)));
});
function toggleManage() {
    manage.value = !manage.value;
    picked.value = new Set();
    closeMenus();
}
function togglePick(key) {
    const next = new Set(picked.value);
    if (next.has(key)) next.delete(key); else next.add(key);
    picked.value = next;
}
function pickAll() {
    if (allPicked.value) { picked.value = new Set(); return; }
    picked.value = new Set([
        ...shownFolders.value.map(f => folderKey(f.id)),
        ...shown.value.map(c => canvasKey(c.id)),
    ]);
}
function clearPicked() { picked.value = new Set(); }
const pickedCanvases = computed(() => canvases.value.filter(c => picked.value.has(canvasKey(c.id))));
const batchMoveOpen = ref(false);
function tapCard(c) { if (manage.value) togglePick(canvasKey(c.id)); else open(c); }
function tapFolder(f) { if (manage.value) togglePick(folderKey(f.id)); else openFolder(f); }
async function deleteFolder(id) {
    const r = await fetch('/api/canvas-folders/' + encodeURIComponent(id), { method: 'DELETE' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const d = await r.json().catch(() => ({}));
    return Number(d.moved) || 0;
}
async function deleteCanvas(id) {
    const r = await fetch('/api/canvases/' + encodeURIComponent(id), { method: 'DELETE' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return true;
}
function askBatchRemove() {
    const foldersToDelete = folders.value.filter(f => picked.value.has(folderKey(f.id)));
    const canvasesToDelete = canvases.value.filter(c => picked.value.has(canvasKey(c.id)));
    if (!foldersToDelete.length && !canvasesToDelete.length) return;
    const nf = foldersToDelete.length;
    const nc = canvasesToDelete.length;
    const movedPreview = foldersToDelete.reduce((n, f) => n + Math.max(0, Number(f.canvas_count) || 0), 0);
    const bits = [];
    if (nf) bits.push(nf + ' 个文件夹');
    if (nc) bits.push(nc + ' 个画布');
    let desc;
    if (nf && nc) desc = '将删除 ' + nf + ' 个文件夹（里面 ' + movedPreview + ' 个画布回到根目录）和 ' + nc + ' 个画布（进回收站，30 天内可恢复）。';
    else if (nf) desc = '将删除 ' + nf + ' 个文件夹' + (movedPreview ? '（里面 ' + movedPreview + ' 个画布回到根目录）' : '') + '，画布不会被删除。';
    else desc = '将删除 ' + nc + ' 个画布，进回收站，30 天内可以恢复。';
    confirm.value = {
        title: '删除所选的 ' + bits.join('和 ') + '？',
        desc,
        ok: '删除',
        fail: '批量删除失败',
        run: async () => {
            const folderResults = await Promise.allSettled(foldersToDelete.map(f => deleteFolder(f.id)));
            const canvasResults = await Promise.allSettled(canvasesToDelete.map(c => deleteCanvas(c.id)));
            const okFolders = folderResults.filter(r => r.status === 'fulfilled').length;
            const okCanvases = canvasResults.filter(r => r.status === 'fulfilled').length;
            const moved = folderResults.filter(r => r.status === 'fulfilled').reduce((n, r) => n + (Number(r.value) || 0), 0);
            const failed = (folderResults.length + canvasResults.length) - okFolders - okCanvases;
            picked.value = new Set();
            await loadAll();
            const done = [];
            if (okFolders) done.push('已删除 ' + okFolders + ' 个文件夹' + (moved ? '（' + moved + ' 个画布回到根目录）' : ''));
            if (okCanvases) done.push(okCanvases + ' 个画布已进回收站');
            if (failed) toast('有 ' + failed + ' 项删除失败，已保留在列表' + (done.length ? '；' + done.join('，') : ''), { danger: true, icon: 'alert' });
            else toast(done.join('，') || '已删除', { icon: 'trash' });
        },
    };
}
async function create() {
    if (creating.value) return;
    creating.value = 'classic';
    const title = '智能画布 ' + new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    try {
        const d = await getJSON('/api/canvases', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title, icon: '🧩', kind: 'classic', project: 'default', board_x: 40, board_y: 40 }),
        });
        if (!d.canvas) throw new Error('no canvas');
        if (d.canvas.project == null) d.canvas.project = 'default';
        // 在文件夹内部新建：建完立刻归到当前文件夹（画布创建接口不接 folder，走移动接口）
        if (activeFolderId.value) {
            try {
                await assignFolder(d.canvas.id, activeFolderId.value);
                d.canvas.folder = activeFolderId.value;
            } catch (e) { /* 归目录失败不拦着打开画布，回到列表后还能手动移动 */ }
        }
        canvases.value = canvases.value.concat(d.canvas);
        open(d.canvas);
    } catch (e) {
        toast('创建画布失败，请检查服务是否在运行', { danger: true, icon: 'alert' });
    } finally {
        creating.value = '';
    }
}


/* ───────── 拖到文件夹（Pointer Events，单张） ───────── */
const dragActive = ref(false);
const dragCanvas = ref(null);
const dragBatchCount = ref(0);
const dragBatchThumbs = ref([]);
const dropFolderId = ref('');
const draggingId = ref('');
const ghostEl = ref(null);
const reduceMotion = ref(false);
const dragThumb = computed(() => {
    const c = dragCanvas.value;
    if (!c) return '';
    const u = thumbsOf(c)[0];
    return u ? thumbSrc(u) : '';
});
let dragState = null;
let swallowClickHandler = null;
const DRAG_THRESHOLD = 6;

function onCardPointerDown(e, c) {
    if (rename.value || activeFolder.value || e.button !== 0) return;
    const t = e.target;
    if (t && t.closest && t.closest('.cl-more-wrap, .nv-menu, .cl-rename, input, textarea, button.cl-more')) return;
    if (manage.value) {
        if (!picked.value.has(canvasKey(c.id))) return;
        const batch = pickedCanvases.value.slice();
        if (!batch.length) return;
        beginDrag(e, c, batch);
        return;
    }
    beginDrag(e, c, null);
}
function beginDrag(e, c, batch) {
    closeMenus();
    dragState = {
        c, batch: !!batch, batchCanvases: batch || null, pointerId: e.pointerId,
        startX: e.clientX, startY: e.clientY,
        x: e.clientX, y: e.clientY,
        active: false,
    };
    window.addEventListener('pointermove', onDragMove, { passive: false });
    window.addEventListener('pointerup', onDragUp);
    window.addEventListener('pointercancel', onDragCancel);
    window.addEventListener('pointerleave', onDragCancel);
    window.addEventListener('keydown', onDragKey);
}
function activateDrag() {
    const d = dragState;
    if (!d || d.active) return;
    d.active = true;
    reduceMotion.value = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    if (d.batch) {
        dragBatchCount.value = d.batchCanvases.length;
        dragBatchThumbs.value = d.batchCanvases.map(c => {
            const u = thumbsOf(c)[0];
            return u ? thumbSrc(u) : '';
        }).slice(0, 3);
        dragCanvas.value = d.batchCanvases[0] || null;
    } else {
        dragBatchCount.value = 0;
        dragBatchThumbs.value = [];
        dragCanvas.value = d.c;
    }
    draggingId.value = d.c.id;
    dragActive.value = true;
    document.body.classList.add('is-dragging');
    nextTick(updateGhost);
}
function updateGhost() {
    const d = dragState;
    const el = ghostEl.value;
    if (!d || !el) return;
    const tilt = reduceMotion.value ? 0 : 2.4;
    el.style.transform = 'translate3d(' + (d.x + 14) + 'px,' + (d.y + 14) + 'px,0) rotate(' + tilt + 'deg)';
}
function updateDropTarget(x, y) {
    const d = dragState;
    if (!d) return;
    const el = document.elementFromPoint(x, y);
    const folderEl = el && el.closest ? el.closest('.cl-folder') : null;
    dropFolderId.value = folderEl ? (folderEl.getAttribute('data-folder-id') || '') : '';
}
function onDragMove(e) {
    const d = dragState;
    if (!d) return;
    if (!d.active) {
        if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < DRAG_THRESHOLD) return;
        activateDrag();
    }
    e.preventDefault();
    d.x = e.clientX; d.y = e.clientY;
    updateGhost();
    updateDropTarget(e.clientX, e.clientY);
}
function removeDragListeners() {
    window.removeEventListener('pointermove', onDragMove);
    window.removeEventListener('pointerup', onDragUp);
    window.removeEventListener('pointercancel', onDragCancel);
    window.removeEventListener('pointerleave', onDragCancel);
    window.removeEventListener('keydown', onDragKey);
}
function clearDrag() {
    removeDragListeners();
    dragActive.value = false;
    dragCanvas.value = null;
    dragBatchCount.value = 0;
    dragBatchThumbs.value = [];
    draggingId.value = '';
    dropFolderId.value = '';
    document.body.classList.remove('is-dragging');
    dragState = null;
}
function swallowNextClick() {
    if (swallowClickHandler) document.removeEventListener('click', swallowClickHandler, true);
    swallowClickHandler = ev => {
        ev.preventDefault();
        ev.stopPropagation();
        document.removeEventListener('click', swallowClickHandler, true);
        swallowClickHandler = null;
    };
    document.addEventListener('click', swallowClickHandler, true);
    setTimeout(() => {
        if (swallowClickHandler) {
            document.removeEventListener('click', swallowClickHandler, true);
            swallowClickHandler = null;
        }
    }, 1000);
}
function finishDrag() {
    const d = dragState;
    if (!d) return;
    const wasActive = d.active;
    const wasBatch = d.batch;
    const c = d.c;
    const target = wasActive && dropFolderId.value ? dropFolderId.value : '';
    clearDrag();
    if (wasActive) swallowNextClick();
    if (!wasActive || !target) return;
    if (wasBatch) moveBatchCanvases(target);
    else if (target !== String(c.folder || '')) moveByDrag(c, target);
}
function cancelDrag() {
    const d = dragState;
    if (!d) return;
    const wasActive = d.active;
    clearDrag();
    if (wasActive) swallowNextClick();
}
function onDragUp(e) {
    const d = dragState;
    if (!d) return;
    if (e.pointerId !== undefined && e.pointerId !== d.pointerId) return;
    finishDrag();
}
function onDragCancel(e) {
    const d = dragState;
    if (!d) return;
    if (e && e.pointerId !== undefined && e.pointerId !== d.pointerId) return;
    cancelDrag();
}
function onDragKey(e) {
    if (e.key !== 'Escape') return;
    if (dragState) cancelDrag();
}
async function moveByDrag(c, folderId) {
    const from = String(c.folder || '');
    const to = String(folderId || '');
    if (from === to) return;
    try {
        const d = await assignFolder(c.id, folderId || '');
        if (d && d.canvas) c.folder = String(d.canvas.folder || '');
        else c.folder = to;
        const target = folders.value.find(f => f.id === to);
        const text = '已移动到「' + (target ? target.title : '文件夹') + '」';
        showUndoPill(text, async () => {
            try {
                await assignFolder(c.id, from);
                c.folder = from;
                await loadFolders();
                toast('已撤销移动', { icon: 'undo' });
            } catch (e) {
                toast('撤销失败，请重试', { danger: true, icon: 'alert' });
            }
        });
        await loadFolders();
    } catch (e) {
        toast('移动失败，请稍后重试', { danger: true, icon: 'alert' });
        await loadAll();
    }
}
async function moveBatchCanvases(folderId) {
    const list = pickedCanvases.value.slice();
    if (!list.length) return;
    const to = String(folderId || '');
    const target = folders.value.find(f => f.id === to);
    batchMoveOpen.value = false;
    const results = await Promise.allSettled(list.map(c => assignFolder(c.id, to)));
    const ok = results.filter(r => r.status === 'fulfilled').length;
    const failed = results.length - ok;
    picked.value = new Set();
    await loadAll();
    if (ok) toast('已移动 ' + ok + ' 个画布到「' + (target ? target.title : '文件夹') + '」', { icon: 'folder' });
    if (failed) toast('有 ' + failed + ' 张画布移动失败，已保留在列表', { danger: true, icon: 'alert' });
}
async function createFolderAndMoveBatch() {
    batchMoveOpen.value = false;
    const f = await createFolder('');
    if (!f) return;
    await moveBatchCanvases(f.id);
    startFolderRename(f);
}
onBeforeUnmount(() => {
    if (dragState) clearDrag();
    if (swallowClickHandler) {
        document.removeEventListener('click', swallowClickHandler, true);
        swallowClickHandler = null;
    }
});

/* ───────── 卡片菜单 ───────── */
function toggleMenu(id) {
    menuFor.value = menuFor.value === id ? '' : id;
    menuView.value = '';
    folderMenuFor.value = '';
    sortOpen.value = false;
}
function toggleFolderMenu(id) {
    folderMenuFor.value = folderMenuFor.value === id ? '' : id;
    menuFor.value = '';
    menuView.value = '';
    sortOpen.value = false;
}
function closeMenus() { menuFor.value = ''; folderMenuFor.value = ''; menuView.value = ''; sortOpen.value = false; batchMoveOpen.value = false; }
function toggleSort() {
    sortOpen.value = !sortOpen.value;
    menuFor.value = '';
    folderMenuFor.value = '';
    menuView.value = '';
}

/* ───────── 权限（沿用旧列表的 canvas-perms 弹窗；登录后就有入口，未登录=本机模式不显示） ───────── */
const permsOn = ref(false);
let permsAssets = null;
function probeAuth() {
    permsOn.value = !!auth.loggedIn;
}
function loadPermsAssets() {
    if (window.NOVAI_CANVAS_PERMS) return Promise.resolve();
    if (permsAssets) return permsAssets;
    const add = (tag, attrs) => new Promise((resolve, reject) => {
        const el = document.createElement(tag);
        Object.keys(attrs).forEach(k => { el[k] = attrs[k]; });
        el.onload = resolve;
        el.onerror = () => reject(new Error('load ' + tag + ' failed'));
        document.head.appendChild(el);
    });
    permsAssets = Promise.all([
        add('link', { rel: 'stylesheet', href: '/static/css/canvas-perms.css' }),
        add('script', { src: '/static/js/canvas-perms.js' }),
    ]).catch(e => { permsAssets = null; throw e; });
    return permsAssets;
}
async function openPerms(c) {
    closeMenus();
    try {
        await loadPermsAssets();
        if (!window.NOVAI_CANVAS_PERMS) throw new Error('NOVAI_CANVAS_PERMS missing');
        // 弹窗只读 id / title；传新对象，避免脚本持有 Vue 响应式代理
        window.NOVAI_CANVAS_PERMS.open({ id: c.id, title: c.title || '未命名画布' });
    } catch (e) {
        toast('权限弹窗加载失败，请刷新后重试', { danger: true, icon: 'alert' });
    }
}

/* ───────── 云端画布搬运（新电脑登录后提示恢复；上传用卡片菜单） ─────────
   · 云账号登录态读 lib/cloud.js 的 cloud（/api/cloud/me），令牌只在本机后端；
   · 上传 = 本机打包画布+素材→网关；恢复 = 下载→校验→导入，成功后网关副本自动删除；
   · 冲突规则在后端：同 id / 同名保留两份，新画布名追加「(恢复 MM-DD)」。 */
const pendingTransfers = ref([]);    // 云端副本（含本机已有的）
// 本机已有这张画布（local_exists）的不提示恢复，只留「删除云端副本」入口；画布被删掉后会自动重新提示。
const pendingNew = computed(() => pendingTransfers.value.filter(item => !item.localExists));
const cloudNames = computed(() => {
    const names = pendingNew.value.map(item => item.name).filter(Boolean);
    if (!names.length) return '';
    return names.slice(0, 3).join('、') + (names.length > 3 ? ' 等' : '');
});
const uploadBusy = ref('');          // 正在上传的画布 id
const restoreBusy = ref(false);      // 正在批量恢复
const deleteCloudBusy = ref(false);  // 正在批量删云端副本
const restoreText = ref('');         // 「正在恢复（1/3）…」

async function ensureCloudLogin() {
    if (!cloud.loaded) { try { await loadCloud(); } catch (e) { /* 读不到按未登录处理 */ } }
    return !!cloud.loggedIn;
}

async function refreshCloudTransfers() {
    if (!cloud.loggedIn) { pendingTransfers.value = []; return; }
    try {
        const data = await fetchCanvasTransfers();
        pendingTransfers.value = data.items || [];
    } catch (e) {
        // 列表读不到（网关抖 / 未登录）不打扰用户，保留已有提示
    }
}

async function syncCloud() {
    try { await loadCloud(); } catch (e) { /* 旧后端 / 离线：不提示 */ }
    await refreshCloudTransfers();
}

function askUploadCloud(c) {
    closeMenus();
    ensureCloudLogin().then(ok => {
        if (!ok) {
            toast('请先登录 NOVAI 账号');
            openCloudLogin();
            return;
        }
        confirm.value = {
            title: '上传「' + (c.title || '未命名画布') + '」到云端？',
            desc: '会把这张画布用到的图片 / 视频素材一起打包上传，体积大时需要等一会儿。上传后可在另一台电脑登录 NOVAI 恢复。',
            ok: '上传',
            run: async () => {
                uploadBusy.value = c.id;
                try {
                    await uploadCanvasToCloud(c.id);
                    toast('已上传，在另一台电脑登录后会提示恢复', { icon: 'cloudup' });
                    await refreshCloudTransfers();
                } catch (e) {
                    toast((e && e.message) || '上传失败，请稍后重试', { danger: true, icon: 'alert', duration: 5000 });
                } finally {
                    uploadBusy.value = '';
                }
            },
        };
    });
}

async function restoreCloudTransfers() {
    const todo = pendingNew.value.slice();
    if (restoreBusy.value || !todo.length) return;
    restoreBusy.value = true;
    const total = todo.length;
    const failed = [];
    let done = 0;
    for (let i = 0; i < todo.length; i++) {
        const item = todo[i];
        restoreText.value = '正在恢复（' + (i + 1) + '/' + total + '）…';
        try {
            await restoreCanvasFromCloud(item.transferId);
            done += 1;
        } catch (e) {
            failed.push((e && e.message) || item.name || '恢复失败');
        }
    }
    restoreText.value = '';
    restoreBusy.value = false;
    if (done && query.value) query.value = '';
    await loadAll();
    await refreshCloudTransfers();
    if (done) {
        window.dispatchEvent(new Event('novai-canvas-focus'));
        toast('已恢复 ' + done + ' 份云端画布', { icon: 'download' });
    }
    if (failed.length) {
        toast('有 ' + failed.length + ' 份恢复失败：' + failed[0] + '（云端副本仍在，可重试）',
            { danger: true, icon: 'alert', duration: 6000 });
    }
}

function askDeleteCloudCopies() {
    if (deleteCloudBusy.value || !pendingTransfers.value.length) return;
    const total = pendingTransfers.value.length;
    confirm.value = {
        title: '删除 ' + total + ' 份云端副本？',
        desc: '删除后无法再从云端恢复这些画布，本机画布不受影响。',
        ok: '删除云端副本',
        run: async () => {
            deleteCloudBusy.value = true;
            const failed = [];
            for (const item of pendingTransfers.value.slice()) {
                try { await deleteCanvasTransfer(item.transferId); } catch (e) { failed.push(item.name || '未知'); }
            }
            deleteCloudBusy.value = false;
            await refreshCloudTransfers();
            if (failed.length) toast('有 ' + failed.length + ' 份云端副本没删掉，请重试', { danger: true, icon: 'alert' });
            else toast('已删除云端副本', { icon: 'trash' });
        },
    };
}

function startRename(c) {
    closeMenus();
    rename.value = { kind: 'canvas', id: c.id, value: c.title || '' };
    nextTick(() => { const el = renameEl.value; if (el) { el.focus(); el.select(); } });
}
function onRenameInput(value) {
    if (rename.value) rename.value.value = value;
}
async function commitRename() {
    const r = rename.value; if (!r) return;
    const name = r.value.trim();
    rename.value = null;
    if (!name) return;
    if (r.kind === 'folder') {
        const f = folders.value.find(x => x.id === r.id);
        if (!f || name === f.title) return;
        const old = f.title;
        f.title = name;
        try {
            await getJSON('/api/canvas-folders/' + encodeURIComponent(f.id), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: name }) });
        } catch (e) {
            f.title = old;
            toast('重命名失败', { danger: true, icon: 'alert' });
        }
        return;
    }
    const c = canvases.value.find(x => x.id === r.id);
    if (!c || name === c.title) return;
    const old = c.title;
    c.title = name;
    try {
        await getJSON(`/api/canvases/${encodeURIComponent(c.id)}/meta`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: name }) });
    } catch (e) {
        c.title = old;
        toast('重命名失败', { danger: true, icon: 'alert' });
    }
}

async function duplicate(c) {
    closeMenus();
    try {
        const src = (await getJSON(`/api/canvases/${encodeURIComponent(c.id)}`)).canvas || c;
        const made = (await getJSON('/api/canvases', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: (c.title || '画布') + ' 副本', icon: src.icon || c.icon || '🧩', kind: src.kind || c.kind || 'classic', project: c.project || 'default', board_x: 40, board_y: 40 }),
        })).canvas;
        if (!made) throw new Error('no canvas');
        if (Array.isArray(src.nodes) && src.nodes.length) {
            await getJSON(`/api/canvases/${encodeURIComponent(made.id)}`, {
                method: 'PUT', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ title: made.title, icon: made.icon, nodes: src.nodes || [], connections: src.connections || [], viewport: src.viewport || null, logs: [], settings: src.settings || {} }),
            });
        }
        // 在文件夹里复制：副本留在同一个文件夹，别把用户刚复制的画布甩到根目录
        if (c.folder) {
            try { await assignFolder(made.id, c.folder); } catch (e) {}
        }
        toast('已复制「' + (c.title || '未命名画布') + '」', { icon: 'copy' });
        loadAll();
    } catch (e) {
        toast('复制失败', { danger: true, icon: 'alert' });
    }
}

async function remove(c) {
    closeMenus();
    const idx = canvases.value.findIndex(x => x.id === c.id);
    if (idx < 0) return;
    canvases.value = canvases.value.filter(x => x.id !== c.id);
    try {
        await getJSON(`/api/canvases/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
        showUndo(c);
        loadTrash();
        loadFolders();    // 文件夹卡片上的「N 个画布」和缩略图跟着更新
    } catch (e) {
        toast('删除失败', { danger: true, icon: 'alert' });
        loadAll();
    }
}
function showUndoPill(text, run) {
    if (undo.value) clearTimeout(undo.value.timer);
    const entry = { text, run, key: Date.now(), timer: 0 };
    entry.timer = setTimeout(() => { if (undo.value && undo.value.key === entry.key) undo.value = null; }, 5000);
    undo.value = entry;
}
function showUndo(c) {
    showUndoPill('已删除「' + (c.title || '未命名画布') + '」', async () => { await restore(c.id, true); });
}
function pauseUndo() { if (undo.value) clearTimeout(undo.value.timer); }
function resumeUndo() {
    const u = undo.value; if (!u) return;
    u.timer = setTimeout(() => { if (undo.value && undo.value.key === u.key) undo.value = null; }, 2000);
}
async function doUndo() {
    const u = undo.value; if (!u) return;
    clearTimeout(u.timer); undo.value = null;
    await u.run();
}

/* ───────── 回收站 ───────── */
async function restore(id, quiet) {
    try {
        await getJSON(`/api/canvases/${encodeURIComponent(id)}/restore`, { method: 'POST' });
        trash.value = trash.value.filter(c => c.id !== id);
        await loadAll();
        if (!quiet) toast('已恢复', { icon: 'undo' });
    } catch (e) {
        toast('恢复失败', { danger: true, icon: 'alert' });
    }
}
// 彻底删除会连带清掉媒体/预览/历史/素材库条目，后端返回统计，拼一句给用户看
function formatBytes(n) {
    const v = Number(n) || 0;
    if (v < 1024) return v + ' B';
    if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
    if (v < 1024 * 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + ' MB';
    return (v / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}
function purgeToastText(list) {
    const stats = (list || []).filter(Boolean);
    if (!stats.length) return '';
    const sum = { files: 0, previews: 0, history: 0, library: 0, bytes: 0 };
    for (const s of stats) {
        sum.files += (s.removed_files || []).length;
        sum.previews += Number(s.removed_previews || 0);
        sum.history += Number(s.removed_history || 0);
        sum.library += Number(s.removed_library || 0) + Number(s.removed_assets_registry || 0);
        sum.bytes += Number(s.removed_bytes || 0);
    }
    if (!sum.files && !sum.previews && !sum.history && !sum.library) return '';
    const parts = [];
    if (sum.files) parts.push(`${sum.files} 张图片/视频`);
    if (sum.previews) parts.push(`${sum.previews} 个预览缓存`);
    if (sum.history) parts.push(`${sum.history} 条生成历史`);
    if (sum.library) parts.push(`${sum.library} 条素材库条目`);
    return `已清理 ${parts.join('、')}，释放 ${formatBytes(sum.bytes)}`;
}
function askPurge(c) {
    confirm.value = {
        title: '彻底删除后无法恢复，确定删除？',
        desc: '「' + (c.title || '未命名') + '」会被永久删除：它生成的图片/视频、预览缓存、生成历史，以及素材库里只被这些画布用过的条目都会一起清掉。仍被其他画布引用的图片/视频会保留。',
        ok: '彻底删除',
        run: async () => {
            const d = await getJSON(`/api/canvases/${encodeURIComponent(c.id)}/purge`, { method: 'DELETE' });
            trash.value = trash.value.filter(x => x.id !== c.id);
            toast(purgeToastText([d]) || '已彻底删除', { icon: 'trash' });
        },
    };
}
function askClear() {
    const n = trash.value.length; if (!n) return;
    confirm.value = {
        title: '清空回收站后无法恢复，确定清空？',
        desc: '共 ' + n + ' 个画布会被永久删除：它们生成的图片/视频、预览缓存、生成历史，以及素材库里只被这些画布用过的条目都会一起清掉。仍被其他画布引用的图片/视频会保留。',
        ok: '清空',
        fail: '清空回收站失败',
        run: async () => {
            // 批量接口：后端整批只扫一次引用集，避免并发删同一张图导致统计不准
            const d = await getJSON('/api/canvases/trash/clear', { method: 'POST' });
            const failed = Array.isArray(d.failed) ? d.failed.length : 0;
            trash.value = [];
            if (failed) await loadTrash();
            toast(purgeToastText([d]) || `已清空 ${Number(d.cleared) || n} 个画布`, { icon: 'trash' });
            if (failed) toast(`有 ${failed} 个画布没清干净，已留在回收站，请重试`, { danger: true, icon: 'alert' });
        },
    };
}
async function runConfirm() {
    const c = confirm.value; if (!c || confirmBusy.value) return;
    confirmBusy.value = true;
    try { await c.run(); confirm.value = null; }
    catch (e) { confirm.value = null; toast(c.fail || '彻底删除失败', { danger: true, icon: 'alert' }); }
    finally { confirmBusy.value = false; }
}

/* ───────── 生命周期 ───────── */
const visible = computed(() => state.active === 'canvas' && !state.canvasOpen);
// immediate：App 用 v-if="state.visited.canvas" 后，首次进入才挂载；挂载时 visible 已经为 true。
/* 切回画布列表时 v-show 会把 display 从 none 变回 block，24 张卡的 card-in 动画会重新开始（GPU 成本，p95 20→10 当禁动画）。
   第一次切回后永久挂 cl-no-card-anim：首屏入场动画保留，以后切回不再重播（不能只挂 600ms，否则时间到 class 去掉动画又会重新开始）。 */
const noCardAnimAfterShow = ref(false);
watch(visible, (v, old) => { if (old === false) noCardAnimAfterShow.value = true; });
watch(visible, v => { if (v) { loadAll(); refreshCloudTransfers(); } }, { immediate: true });
// 登录 / 退出：列表范围跟着变（登录=自己的+共享的；未登录=本机全量），共享入口同步显示/隐藏
watch(() => auth.loggedIn, () => { probeAuth(); loadAll(); });
// 云账号登录 / 退出：待恢复提示条跟着刷新（新电脑登录后这里会出现「有 N 份云端画布待恢复」）
watch(() => cloud.loggedIn, () => { refreshCloudTransfers(); });

// 滚到底部附近自动加载下一批（沿用素材库 ProgressiveMore 的哨兵思路）
const moreEl = ref(null);
let moreIO = null;
watch(moreEl, el => {
    if (!moreIO) return;
    moreIO.disconnect();
    if (el) moreIO.observe(el);
});

function onKey(e) {
    if (!visible.value || e.key !== 'Escape') return;
    if (confirm.value) { if (!confirmBusy.value) confirm.value = null; return; }
    if (rename.value) { rename.value = null; return; }
    if (trashOpen.value) { trashOpen.value = false; return; }
    if (manage.value) { toggleManage(); return; }
    if (batchMoveOpen.value) { batchMoveOpen.value = false; return; }
    if (menuView.value) { menuView.value = ''; return; }     // 移动列表 → 先回一级菜单
    if (menuFor.value || folderMenuFor.value || sortOpen.value) { closeMenus(); return; }
    if (activeFolder.value) exitFolder();                   // 最后才退出文件夹
}
function onDocClick(e) {
    // 菜单里切换二级视图（移动到文件夹）时，被点的菜单项会立刻从 DOM 移走；
    // 用 composedPath 记录派发时的祖先链，避免把「焦点已离开菜单」误判成点了外面。
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    const inMenu = path.some(el => el && el.classList && (el.classList.contains('cl-more-wrap') || el.classList.contains('cl-sort') || el.classList.contains('cl-batchmove')))
        || !!(e.target.closest && (e.target.closest('.cl-more-wrap') || e.target.closest('.cl-sort') || e.target.closest('.cl-batchmove')));
    if (!inMenu) closeMenus();
}
// 别的页面（首页导入、素材库定位）要求打开某张画布
async function onOpenId(e) {
    const id = e.detail && e.detail.canvasId; if (!id) return;
    try { const d = await getJSON('/api/canvases/' + encodeURIComponent(id)); if (d.canvas) open(d.canvas); } catch (err) {}
}
onMounted(() => {
    // 不再在隐藏状态下 loadAll：首次进入由 visible 的 immediate watch 负责，避免启动时白拉 1,000 张画布和重复请求。
    probeAuth();
    syncCloud();
    if (typeof IntersectionObserver === 'function') {
        moreIO = new IntersectionObserver(entries => {
            if (entries.some(e => e.isIntersecting)) requestAnimationFrame(renderMore);
        }, { rootMargin: '0px 0px 600px 0px' });
        if (moreEl.value) moreIO.observe(moreEl.value);
    }
    document.addEventListener('keydown', onKey);
    document.addEventListener('click', onDocClick);
    window.addEventListener('novai-open-canvas-id', onOpenId);
    window.addEventListener('novai-canvas-focus', loadAll);
});
onBeforeUnmount(() => {
    clearTimeout(skipListAnimTimer);
    if (moreIO) { moreIO.disconnect(); moreIO = null; }
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('click', onDocClick);
    window.removeEventListener('novai-open-canvas-id', onOpenId);
    window.removeEventListener('novai-canvas-focus', loadAll);
});
</script>

<template>
    <div class="cl">
        <div class="cl-in nv-enter">
            <!-- 顶部：根目录 = 标题；文件夹内部 = 面包屑（第一段可点返回） -->
            <div class="cl-top">
                <div class="cl-heading">
                    <nav v-if="activeFolder" class="cl-crumbs" aria-label="面包屑">
                        <button type="button" class="cl-crumb" @click="exitFolder">项目</button>
                        <NvIcon name="chevr" class="cl-crumb-sep" />
                        <h1 class="display cl-h1 cl-crumb-cur">{{ activeFolder.title || '未命名文件夹' }}</h1>
                    </nav>
                    <h1 v-else class="display cl-h1">项目</h1>
                </div>

                <!-- 云端待恢复提示条（新电脑登录后出现） -->
                <div v-if="cloud.loggedIn && pendingNew.length" class="cl-cloud" role="status">
                    <span class="ic"><NvIcon name="cloud" :size="18" /></span>
                    <div class="tx">
                        <b>有 {{ pendingNew.length }} 份云端画布待恢复</b>
                        <span v-if="cloudNames">{{ cloudNames }} · 恢复成功后会自动删除云端副本</span>
                    </div>
                    <button type="button" class="nv-btn sm" :disabled="restoreBusy || deleteCloudBusy" @click="restoreCloudTransfers">
                        <span v-if="restoreBusy" class="spin"></span>
                        <NvIcon v-else name="download" />
                        {{ restoreBusy ? (restoreText || '恢复中…') : '恢复' }}
                    </button>
                    <button type="button" class="nv-btn sm ghost danger-t" :disabled="restoreBusy || deleteCloudBusy" @click="askDeleteCloudCopies">删除云端副本</button>
                </div>

                <!-- 工具条 -->
                <div class="cl-bar">
                    <span class="eyebrow">{{ label }}</span>
                    <span class="grow"></span>
                    <div class="cl-tools">
                        <label class="nv-field cl-search"><NvIcon name="search" /><input v-model="query" type="search" :placeholder="activeFolder ? '搜索画布名称' : '搜索文件夹或画布'" aria-label="搜索画布" autocomplete="off" spellcheck="false"></label>
                        <div class="cl-sort">
                            <button type="button" class="nv-btn ghost" :aria-expanded="sortOpen" @click.stop="toggleSort">{{ sortLabel }}<NvIcon name="chev" class="caret" :class="{ up: sortOpen }" /></button>
                            <Transition name="pop">
                                <div v-if="sortOpen" class="nv-menu cl-pop" role="menu">
                                    <button v-for="s in SORTS" :key="s.id" type="button" class="nv-menu-item" :class="{ 'is-on': s.id === sort }" role="menuitemradio" :aria-checked="s.id === sort" @click="pickSort(s.id)">
                                        {{ s.label }}<NvIcon v-if="s.id === sort" name="check" class="tick" />
                                    </button>
                                </div>
                            </Transition>
                        </div>
                        <button type="button" class="nv-btn" data-collab-join @click="openJoin"><NvIcon name="users" />加入协作</button>
                        <button type="button" class="nv-btn" :class="{ primary: manage }" :aria-pressed="manage" @click="toggleManage"><NvIcon name="list" />{{ manage ? '完成' : '批量管理' }}</button>
                        <button v-if="!activeFolder" type="button" class="nv-icon-btn cl-newfolder" aria-label="新建文件夹" title="新建文件夹" :disabled="creatingFolder" @click="createFolderAndRename"><NvIcon name="folderplus" /></button>
                        <button type="button" class="nv-btn primary" :disabled="!!creating" @click="create()"><NvIcon name="plus" />新建画布</button>
                    </div>
                </div>

                <!-- 批量管理条 -->
                <div v-if="manage" class="cl-mbar">
                    <span class="gt">已选 {{ pickedCount }} 个</span>
                    <button type="button" class="nv-btn sm" :disabled="!shownFolders.length && !shown.length" @click="pickAll"><NvIcon name="check" />{{ allPicked ? '取消全选' : '全选' }}</button>
                    <button type="button" class="nv-btn sm" :disabled="!pickedCount" @click="clearPicked"><NvIcon name="square" />清空</button>
                    <div class="cl-batchmove">
                        <button type="button" class="nv-btn sm" :disabled="!pickedCanvases.length" :aria-expanded="batchMoveOpen" @click="batchMoveOpen = !batchMoveOpen"><NvIcon name="folder" />移动到文件夹</button>
                        <Transition name="pop">
                            <div v-if="batchMoveOpen" class="nv-menu cl-pop" role="menu">
                                <div class="cl-menu-folders">
                                    <button v-for="f in folders" :key="f.id" type="button" class="nv-menu-item" role="menuitem" @click="moveBatchCanvases(f.id)">
                                        <NvIcon name="folder" /><span class="cl-menu-name">{{ f.title || '未命名文件夹' }}</span>
                                    </button>
                                    <span v-if="!folders.length" class="cl-menu-note">还没有文件夹</span>
                                </div>
                                <div class="nv-menu-sep"></div>
                                <button type="button" class="nv-menu-item" role="menuitem" @click="createFolderAndMoveBatch"><NvIcon name="folderplus" />新建文件夹…</button>
                            </div>
                        </Transition>
                    </div>
                    <span class="grow"></span>
                    <span class="hint">点卡片选择；删除文件夹后里面的画布回到根目录，画布进回收站 30 天内可恢复</span>
                    <button type="button" class="nv-btn sm danger" :disabled="!pickedCount" @click="askBatchRemove"><NvIcon name="trash" />删除所选</button>
                </div>

            </div>

            <!-- 卡片：根目录先文件夹、后画布；文件夹内部只列画布 -->
            <div v-if="!loaded" class="cl-grid">
                <div v-for="i in 8" :key="i" class="cl-skel"><span class="nv-skel"></span><span class="nv-skel l"></span><span class="nv-skel s"></span></div>
            </div>
            <div v-else-if="activeFolder && !shown.length && !query.trim()" class="cl-empty">
                <span class="ic"><NvIcon name="folder" :size="22" /></span>
                <h2 class="t2">这个文件夹还是空的</h2>
                <p class="p">也可以在画布卡片的「…」里移动到文件夹</p>
                <button type="button" class="nv-btn primary" :disabled="!!creating" @click="create()"><NvIcon name="plus" />新建画布</button>
            </div>
            <div v-else-if="!activeFolder && !folders.length && !rootCanvases.length" class="cl-empty">
                <span class="ic"><NvIcon name="grid9" :size="22" /></span>
                <h2 class="t2">暂无画布</h2>
                <p class="p">点「新建画布」开始，或先建一个文件夹把画布归类</p>
                <button type="button" class="nv-btn primary" :disabled="!!creating" @click="create()"><NvIcon name="plus" />新建画布</button>
            </div>
            <div v-else-if="!shownFolders.length && !shown.length" class="cl-empty">
                <span class="ic"><NvIcon name="search" :size="22" /></span>
                <h2 class="t2">没有匹配的画布</h2>
                <p class="p">换个关键词试试</p>
            </div>
            <TransitionGroup v-else tag="div" :name="skipListAnim ? 'card-skip' : 'card'" class="cl-grid" :class="{ 'has-folders': !activeFolder && folders.length, 'cl-no-card-anim': skipListAnim || !!query.trim() || noCardAnimAfterShow }">
                <FolderCard v-for="(f, i) in shownFolders" :key="'folder-' + f.id"
                            :folder="f" :thumbs="folderThumbs(f)" :time-text="formatTime(f.updated_at || f.created_at)"
                            :manage="manage" :picked="manage && picked.has(folderKey(f.id))" :drop-target="dropFolderId === f.id" :data-folder-id="f.id" :menu-open="folderMenuFor === f.id"
                            :renaming="!!rename && rename.kind === 'folder' && rename.id === f.id" :rename-value="rename ? rename.value : ''"
                            :delay="Math.min(i, 12) * 24"
                            @tap="tapFolder(f)" @open="openFolder(f)" @rename="startFolderRename(f)" @remove="askRemoveFolder(f)"
                            @menu="toggleFolderMenu(f.id)" @rename-input="onRenameInput" @commit-rename="commitRename" @cancel-rename="rename = null" />
                <article v-for="(c, i) in renderList" :key="c.id" class="cl-card" :class="{ 'menu-open': menuFor === c.id, managing: manage, picked: manage && picked.has(canvasKey(c.id)), dragging: draggingId === c.id }" :style="{ '--d': Math.min(shownFolders.length + i, 12) * 24 + 'ms' }" :data-collab-card="c.collab ? '1' : undefined" @pointerdown="onCardPointerDown($event, c)">
                    <button type="button" class="cl-prev" :data-n="thumbsOf(c).length" :aria-label="manage ? (picked.has(canvasKey(c.id)) ? '取消选择 ' : '选择 ') + (c.title || '未命名画布') : '打开 ' + (c.title || '未命名画布')" @click="tapCard(c)">
                        <span v-if="manage" class="cl-ck" :class="{ on: picked.has(canvasKey(c.id)) }" aria-hidden="true"><NvIcon v-if="picked.has(canvasKey(c.id))" name="check" /></span>
                        <img v-for="(u, k) in thumbsOf(c)" :key="k" :src="thumbSrc(u)" alt="" loading="lazy" decoding="async" fetchpriority="low" width="480" height="300" draggable="false" @error="onThumbError(c, u)">
                        <span v-if="!thumbsOf(c).length" class="cl-blank"><NvIcon name="grid9" :size="22" /></span>
                        <span v-if="!manage" class="cl-badges">
                            <span class="nv-badge" :class="c.kind === 'smart' ? 'strong' : 'on-image'">{{ c.kind === 'smart' ? '旧版' : '智能画布' }}</span>
                            <span v-if="c.collab" class="nv-badge collab" data-collab-badge><i v-if="c.collab.status !== 'closed'" class="live"></i>{{ c.collab.status === 'closed' ? '协作已结束' : '协作中' }}</span>
                        </span>
                        <span v-if="uploadBusy === c.id" class="nv-badge cl-busy">上传中…</span>
                    </button>
                    <div v-if="!manage" class="cl-more-wrap" @pointerdown.stop>
                        <button type="button" class="cl-more" aria-label="更多操作" :aria-expanded="menuFor === c.id" @click.stop="toggleMenu(c.id)"><NvIcon name="more" /></button>
                        <Transition name="pop">
                            <div v-if="menuFor === c.id" class="nv-menu cl-pop right" role="menu">
                                <template v-if="menuView === 'move'">
                                    <button type="button" class="nv-menu-item cl-menu-head" role="menuitem" @click="menuView = ''"><NvIcon name="chevl" />移动到文件夹</button>
                                    <div class="nv-menu-sep"></div>
                                    <div class="cl-menu-folders">
                                        <button v-for="f in folders" :key="f.id" type="button" class="nv-menu-item" role="menuitemradio" :aria-checked="c.folder === f.id" @click="moveTo(c, f.id)">
                                            <NvIcon name="folder" /><span class="cl-menu-name">{{ f.title || '未命名文件夹' }}</span><NvIcon v-if="c.folder === f.id" name="check" class="tick" />
                                        </button>
                                        <span v-if="!folders.length" class="cl-menu-note">还没有文件夹</span>
                                    </div>
                                    <div class="nv-menu-sep"></div>
                                    <button v-if="c.folder" type="button" class="nv-menu-item" role="menuitem" @click="moveTo(c, '')"><NvIcon name="back" />移出到根目录</button>
                                    <button v-else type="button" class="nv-menu-item" role="menuitem" @click="createFolderAndMove(c)"><NvIcon name="folderplus" />新建文件夹…</button>
                                </template>
                                <template v-else>
                                    <button type="button" class="nv-menu-item" role="menuitem" @click="startRename(c)"><NvIcon name="pencil" />重命名</button>
                                    <button type="button" class="nv-menu-item" role="menuitem" @click="openMove(c)"><NvIcon name="folder" />移动到文件夹…</button>
                                    <button type="button" class="nv-menu-item" role="menuitem" @click="duplicate(c)"><NvIcon name="copy" />复制画布</button>
                                    <button v-if="permsOn" type="button" class="nv-menu-item" role="menuitem" @click="openPerms(c)"><NvIcon name="hand" />权限</button>
                                    <div class="nv-menu-sep"></div>
                                    <button type="button" class="nv-menu-item" role="menuitem" @click="askUploadCloud(c)"><NvIcon name="cloudup" />上传到云端</button>
                                    <div class="nv-menu-sep"></div>
                                    <button type="button" class="nv-menu-item danger" role="menuitem" @click="remove(c)"><NvIcon name="trash" />删除</button>
                                </template>
                            </div>
                        </Transition>
                    </div>
                    <div class="cl-body" @click="rename && rename.kind === 'canvas' && rename.id === c.id ? null : tapCard(c)">
                        <input v-if="rename && rename.kind === 'canvas' && rename.id === c.id" ref="renameEl" v-model="rename.value" class="cl-rename" aria-label="画布名称" maxlength="80" @pointerdown.stop
                               @click.stop @keydown.enter.prevent="commitRename" @keydown.esc.stop.prevent="rename = null" @blur="commitRename">
                        <div v-else class="cl-title"><span>{{ c.title || '未命名画布' }}</span><NvIcon name="arrow" class="arr" /></div>
                        <div class="cl-meta">更新于 {{ formatTime(c.updated_at || c.created_at) }}</div>
                    </div>
                </article>
            </TransitionGroup>
            <div v-if="restCount > 0" ref="moreEl" class="cl-more-row">
                <button type="button" class="nv-btn sm" @click="renderMore"><NvIcon name="chev" />继续加载（还有 {{ restCount }} 个）</button>
            </div>
        </div>

        <!-- 回收站入口 -->
        <button type="button" class="cl-fab nv-glass-strong" title="回收站" aria-label="回收站" @click="trashOpen = true; loadTrash()">
            <NvIcon name="trash" />
            <Transition name="pop"><span v-if="trash.length" class="cnt">{{ trash.length }}</span></Transition>
        </button>

        <!-- 删除撤销 -->
        <Transition name="undo">
            <div v-if="undo" :key="undo.key" class="cl-undo" @mouseenter="pauseUndo" @mouseleave="resumeUndo">
                <div class="undo-pill">
                    <svg class="ring" viewBox="0 0 18 18"><circle class="bg" cx="9" cy="9" r="7" /><circle class="fg" cx="9" cy="9" r="7" /></svg>
                    <span>{{ undo.text }}</span>
                    <button type="button" @click="doUndo">撤销</button>
                </div>
            </div>
        </Transition>

        <!-- 回收站 -->
        <Transition name="sheet">
            <div v-if="trashOpen" class="nv-scrim cl-scrim" @click.self="trashOpen = false">
                <div class="cl-modal wide" role="dialog" aria-modal="true" aria-label="回收站">
                    <div class="cl-mhead">
                        <h3>回收站</h3><span class="grow"></span>
                        <button type="button" class="nv-btn sm ghost danger-t" :disabled="!trash.length" @click="askClear">清空回收站</button>
                        <button type="button" class="nv-icon-btn sm" aria-label="关闭" @click="trashOpen = false"><NvIcon name="x" /></button>
                    </div>
                    <div class="cl-mbody">
                        <div class="cl-note"><NvIcon name="clock" />回收站中的画布会在 30 天后自动清理。</div>
                        <div v-if="!trash.length" class="cl-tempty">回收站为空</div>
                        <TransitionGroup v-else tag="div" name="row" class="cl-trows">
                            <div v-for="c in trash" :key="c.id" class="cl-trow">
                                <span class="tx"><b>{{ c.title || '未命名' }}</b><span>删除于 {{ formatTime(c.deleted_at || c.updated_at) }}</span></span>
                                <button type="button" class="nv-btn sm ghost danger-t" @click="askPurge(c)">彻底删除</button>
                                <button type="button" class="nv-btn sm" @click="restore(c.id)"><NvIcon name="undo" />恢复</button>
                            </div>
                        </TransitionGroup>
                    </div>
                </div>
            </div>
        </Transition>

        <!-- 彻底删除二次确认 -->
        <Transition name="sheet">
            <div v-if="confirm" class="nv-scrim cl-scrim top" @click.self="!confirmBusy && (confirm = null)">
                <div class="nv-dialog" role="alertdialog" aria-modal="true">
                    <h2 class="nv-dialog-title">{{ confirm.title }}</h2>
                    <p v-if="confirm.desc" class="nv-dialog-body">{{ confirm.desc }}</p>
                    <div class="nv-dialog-actions">
                        <button type="button" class="nv-btn ghost" :disabled="confirmBusy" @click="confirm = null">取消</button>
                        <button type="button" class="nv-btn danger" :disabled="confirmBusy" @click="runConfirm"><span v-if="confirmBusy" class="spin"></span>{{ confirm.ok }}</button>
                    </div>
                </div>
            </div>
        </Transition>

        <!-- 加入协作：粘贴邀请码或整条深链 -->
        <Transition name="sheet">
            <div v-if="joinOpen" class="nv-scrim cl-scrim" @click.self="closeJoin">
                <div class="cl-modal" role="dialog" aria-modal="true" aria-label="加入协作">
                    <div class="cl-mhead">
                        <h3>加入协作</h3><span class="grow"></span>
                        <button type="button" class="nv-icon-btn sm" aria-label="关闭" @click="closeJoin"><NvIcon name="x" /></button>
                    </div>
                    <div class="cl-mbody">
                        <p class="cl-join-hint">粘贴好友发来的邀请码，或整条 <span class="mono">novai://collab/…</span> 链接。加入后会在本机新建一份画布。</p>
                        <label class="nv-field cl-join-field"><NvIcon name="users" /><input v-model="joinCode" type="text" data-collab-join-input placeholder="邀请码，例如 K7M2Q9X4BP" autocomplete="off" spellcheck="false" maxlength="120" @keydown.enter.prevent="submitJoin"></label>
                        <p v-if="joinError" class="cl-join-err" role="alert">{{ joinError }}</p>
                    </div>
                    <div class="cl-join-foot">
                        <button type="button" class="nv-btn ghost" :disabled="joinBusy" @click="closeJoin">取消</button>
                        <button type="button" class="nv-btn primary" data-collab-join-submit :disabled="joinBusy || !joinCode.trim()" @click="submitJoin">{{ joinBusy ? '加入中…' : '加入' }}</button>
                    </div>
                </div>
            </div>
        </Transition>

        <div v-if="dragActive" ref="ghostEl" class="cl-drag-ghost" :class="{ 'is-batch': dragBatchCount > 1 }" aria-hidden="true">
            <div v-if="dragBatchCount > 1" class="cl-drag-ghost-batch">
                <div class="cl-drag-ghost-stack">
                    <span v-for="(u, i) in dragBatchThumbs.slice().reverse()" :key="i" class="cl-drag-ghost-layer">
                        <img v-if="u" :src="u" alt="" draggable="false">
                        <span v-else class="cl-drag-ghost-blank"><NvIcon name="grid9" :size="18" /></span>
                    </span>
                </div>
                <div class="cl-drag-ghost-count">{{ dragBatchCount }} 个画布</div>
            </div>
            <div v-else class="cl-drag-ghost-card">
                <img v-if="dragThumb" :src="dragThumb" alt="" draggable="false">
                <span v-else class="cl-drag-ghost-blank"><NvIcon name="grid9" :size="22" /></span>
                <div class="cl-drag-ghost-title">{{ dragCanvas ? (dragCanvas.title || '未命名画布') : '未命名画布' }}</div>
            </div>
        </div>
    </div>
</template>

<style scoped>
.cl { position: absolute; inset: 0; overflow-y: auto; overflow-x: hidden; }
.cl-in { width: calc(100% - var(--page-gutter) * 2); margin: 0 auto; padding: calc(var(--tbh, 0px) + 40px) 0 96px; display: flex; flex-direction: column; gap: 24px; }
.grow { flex: 1; }

/* 顶部：标题 / 面包屑 + 操作 */
.cl-top { position: relative; z-index: 20; display: flex; flex-direction: column; gap: 16px; }
.cl-heading { display: flex; align-items: center; gap: 8px; min-width: 0; }
.cl-h1 { margin: 0; font-size: 28px; line-height: 34px; letter-spacing: -0.022em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cl-crumbs { display: flex; align-items: center; gap: 8px; min-width: 0; }
.cl-crumb { flex: none; border: 0; margin: 0; padding: 0; background: none; cursor: pointer; color: var(--ink-4); font: 500 28px/34px var(--font-sans); letter-spacing: -0.022em;
    transition: color var(--duration-fast) var(--ease-out), transform var(--duration-base) var(--ease-out); }
.cl-crumb:hover { color: var(--ink-2); }
.cl-crumb:active { transform: scale(.985); }
.cl-crumb:focus-visible { outline: none; color: var(--ink-2); }
.cl-crumb-sep { width: 18px; height: 18px; flex: none; color: var(--ink-4); }
.cl-crumb-cur { color: var(--ink); }
.cl-newfolder { flex: none; background: var(--fill-1); }
.cl-newfolder:hover { background: var(--fill-2); }

/* 云端待恢复提示条 */
.cl-cloud { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border-radius: 14px; background: var(--fill-1); }
.cl-cloud .ic { flex: none; width: 32px; height: 32px; border-radius: 10px; display: inline-flex; align-items: center; justify-content: center; background: var(--fill-2); color: var(--ink-2); }
.cl-cloud .tx { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.cl-cloud .tx b { font: 500 13px/18px var(--font-sans); color: var(--ink); }
.cl-cloud .tx span { font: 400 11.5px/16px var(--font-sans); color: var(--ink-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cl-busy { position: absolute; right: 10px; bottom: 10px; z-index: 2; }

/* 工具条：搜索 / 排序 / 批量管理 / 新建文件夹 / 新建画布同一排，右侧成组，窄窗整组折行 */
.cl-bar { position: relative; z-index: 10; display: flex; align-items: center; gap: 8px 12px; flex-wrap: wrap; }
.cl-tools { display: flex; align-items: center; gap: 8px; flex-wrap: nowrap; min-width: 0; }
.cl-tools > .nv-btn, .cl-tools > .cl-sort, .cl-tools > .cl-newfolder { flex: none; }
.cl-search { flex: 0 1 240px; width: 240px; min-width: 150px; }
.cl-search input::-webkit-search-cancel-button { display: none; }
.cl-sort { position: relative; }
.caret { width: 12px; height: 12px; transition: transform var(--duration-fast) var(--ease-out); }
.caret.up { transform: rotate(180deg); }
/* 小弹层常压在图/文字上：按项目规则用加厚底（保留磨砂与柔和投影，不是纯实色平涂） */
.cl-pop { position: absolute; top: calc(100% + 6px); left: 0; z-index: 30; min-width: 148px; max-width: 264px; transform-origin: top left; background: rgba(255, 255, 255, 0.96) !important; }
html.theme-dark .cl-pop, [data-theme=dark] .cl-pop { background: rgba(24, 24, 24, 0.95) !important; }
.cl-pop.right { left: auto; right: 0; transform-origin: top right; }
.tick { margin-left: auto; width: 14px; height: 14px; color: var(--ink) !important; }
/* 移动到文件夹的二级列表 */
.cl-menu-head { color: var(--ink-3); }
.cl-menu-folders { display: flex; flex-direction: column; gap: 1px; max-height: 248px; overflow-y: auto; }
.cl-menu-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cl-menu-note { padding: 6px 10px; font: 400 11.5px/16px var(--font-sans); color: var(--ink-3); }

/* 卡片 */
.cl-more-row { display: flex; justify-content: center; padding: 4px 0 0; }
.cl-grid { position: relative; display: grid; grid-template-columns: repeat(auto-fill, minmax(232px, 1fr)); gap: 28px 20px; }
/* 文件夹美术向 16/10 槽上沿溢出 20px：第一行与行间留出折页抬起空间；名称/meta 仍与画布卡同基线 */
.cl-grid.has-folders { margin-top: 20px; row-gap: 44px; }
.cl-card { position: relative; display: flex; flex-direction: column; gap: 10px; min-width: 0; animation: card-in 480ms var(--ease-out) var(--d) both; }
/* 搜索/筛选时新出现的卡片不再跑 480ms 的 card-in（GPU 733ms/800ms 的搜索 trace 就是它；p95 55→9.5ms）。 */
.cl-grid.cl-no-card-anim .cl-card { animation: none; }
.cl-card.menu-open { z-index: 5; }
/* 批量管理：勾选圈 + 选中态（软阴影，不画描边） */
.cl-ck { position: absolute; left: 10px; top: 10px; z-index: 3; width: 20px; height: 20px; border-radius: 6px; background: rgba(10,10,10,.22); box-shadow: inset 0 0 0 1.5px rgba(255,255,255,.95); display: inline-flex; align-items: center; justify-content: center; color: #fff; pointer-events: none; }
.cl-ck.on { background: var(--accent); color: var(--on-accent); box-shadow: 0 0 0 1.5px var(--solid); }
.cl-ck .nv-i { width: 12px; height: 12px; }
.cl-card.picked .cl-prev { box-shadow: var(--shadow-lift); }
.cl-card.picked .cl-title span { font-weight: 600; }
.cl-card.managing .cl-prev { cursor: pointer; }
/* 拖到文件夹 */
:global(body.is-dragging) { user-select: none; -webkit-user-select: none; }
:global(body.is-dragging *) { cursor: grabbing !important; }
.cl-card.dragging { opacity: 0.45; }
.cl-card.dragging .cl-prev { transform: scale(0.97); box-shadow: none; }
.cl-card.dragging .cl-more-wrap { opacity: 0; }
.cl-drag-ghost { position: fixed; left: 0; top: 0; z-index: 60; width: 184px; pointer-events: none; will-change: transform; }
.cl-drag-ghost-card { border-radius: 16px; overflow: hidden; background: color-mix(in srgb, var(--panel) 88%, transparent); box-shadow: 0 18px 40px -16px rgba(0, 0, 0, 0.45), 0 2px 8px rgba(0, 0, 0, 0.12); }
.cl-drag-ghost-card img, .cl-drag-ghost-blank { display: block; width: 100%; aspect-ratio: 16 / 10; object-fit: cover; }
.cl-drag-ghost-blank { display: flex; align-items: center; justify-content: center; background: var(--fill-1); color: var(--ink-4); }
.cl-drag-ghost-title { padding: 8px 10px 9px; font: 500 12.5px/17px var(--font-sans); color: var(--ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cl-batchmove { position: relative; flex: none; }
.cl-drag-ghost-batch { border-radius: 16px; padding: 8px 8px 0; background: color-mix(in srgb, var(--panel) 88%, transparent); box-shadow: 0 18px 40px -16px rgba(0, 0, 0, 0.45), 0 2px 8px rgba(0, 0, 0, 0.12); }
.cl-drag-ghost-stack { position: relative; width: 168px; aspect-ratio: 16 / 10; }
.cl-drag-ghost-layer { position: absolute; inset: 0; border-radius: 10px; overflow: hidden; background: var(--fill-1); box-shadow: 0 8px 18px -10px rgba(0, 0, 0, 0.4); }
.cl-drag-ghost-layer:nth-child(1) { transform: translate(-7px, -7px) rotate(-2deg); }
.cl-drag-ghost-layer:nth-child(2) { transform: translate(7px, -4px) rotate(2deg); }
.cl-drag-ghost-layer:nth-child(3) { transform: translate(0, 0); }
.cl-drag-ghost-layer img, .cl-drag-ghost-layer .cl-drag-ghost-blank { display: block; width: 100%; height: 100%; object-fit: cover; }
.cl-drag-ghost-count { padding: 8px 4px 9px; text-align: center; font: 600 12.5px/17px var(--font-sans); color: var(--ink); }
@media (prefers-reduced-motion: reduce) {
    .cl-card.dragging .cl-prev { transform: none; transition: none; }
    .cl-drag-ghost { transition: none; }
}
.cl-mbar { position: relative; z-index: 9; display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-radius: 14px; background: var(--fill-1); }
.cl-mbar .gt { font: 500 12px/1 var(--font-sans); color: var(--ink-2); }
.cl-mbar .hint { font: 400 11.5px/1 var(--font-sans); color: var(--ink-4); }
@keyframes card-in { from { opacity: 0; transform: translateY(8px); } }
.cl-prev { position: relative; aspect-ratio: 16 / 10; border: 0; padding: 0; cursor: pointer; border-radius: var(--radius-lg); overflow: hidden; background: var(--fill-1); display: grid; gap: 2px;
    transition: box-shadow var(--duration-base) var(--ease-out), transform var(--duration-base) var(--ease-out); }
.cl-prev[data-n="2"] { grid-template-columns: 1fr 1fr; }
.cl-prev[data-n="3"] { grid-template-columns: 2fr 1fr; grid-template-rows: 1fr 1fr; }
.cl-prev[data-n="3"] img:first-child { grid-row: 1 / 3; }
.cl-prev[data-n="4"] { grid-template-columns: 1fr 1fr; grid-template-rows: 1fr 1fr; }
.cl-prev img { width: 100%; height: 100%; min-height: 0; object-fit: cover; display: block; transition: transform 600ms var(--ease-out); }
.cl-card:hover .cl-prev { box-shadow: var(--shadow-lift); transform: translateY(-2px); }
.cl-card:hover .cl-prev img { transform: scale(1.03); }
.cl-prev:active { transform: scale(.99) !important; }
.cl-blank { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; color: var(--ink-4); }
.cl-prev .cl-badges { position: absolute; left: 10px; top: 10px; z-index: 2; display: flex; flex-direction: column; align-items: flex-start; gap: 5px; pointer-events: none; }
.cl-prev .cl-badges .nv-badge { position: static; }
.cl-prev .nv-badge.collab { background: rgba(10, 10, 10, 0.42); color: #ffffff; }
.cl-more-wrap { position: absolute; right: 8px; top: 8px; z-index: 2; }
.cl-more { width: 28px; height: 28px; border: 0; border-radius: 8px; cursor: pointer; display: flex; align-items: center; justify-content: center; color: #fff; background: rgba(10,10,10,.36);
  opacity: 0; transform: scale(.92); transition: opacity var(--duration-fast) var(--ease-out), transform var(--duration-base) var(--ease-out), background var(--duration-fast); }
.cl-more .nv-i { width: 16px; height: 16px; }
.cl-card:hover .cl-more, .cl-card.menu-open .cl-more, .cl-more:focus-visible { opacity: 1; transform: none; }
.cl-more:hover { background: rgba(10,10,10,.55); }
.cl-body { cursor: pointer; display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.cl-title { display: flex; align-items: center; gap: 6px; font: 500 13px/18px var(--font-sans); color: var(--ink); min-width: 0; }
.cl-title span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cl-title .arr { width: 14px; height: 14px; flex: none; color: var(--ink-3); opacity: 0; transform: translateX(-4px); transition: opacity var(--duration-fast), transform var(--duration-base) var(--ease-out); }
.cl-card:hover .arr { opacity: 1; transform: none; }
.cl-meta { font: 400 11px/16px var(--font-sans); color: var(--ink-3); }
.cl-rename { height: 26px; margin: -4px 0 -4px -6px; padding: 0 6px; border: 0; border-radius: 6px; outline: 0; background: var(--fill-2); box-shadow: none; color: var(--ink); font: 500 13px/18px var(--font-sans); }
.card-move { transition: transform 400ms var(--ease-out); }
.card-leave-active { position: absolute; animation: none; transition: opacity 200ms var(--ease-out), transform 200ms var(--ease-out); }
.card-leave-to { opacity: 0; transform: scale(.96); }
.cl-skel { display: flex; flex-direction: column; gap: 10px; }
.cl-skel .nv-skel { aspect-ratio: 16 / 10; border-radius: var(--radius-lg); }
.cl-skel .nv-skel.l { aspect-ratio: auto; height: 12px; width: 60%; border-radius: 4px; }
.cl-skel .nv-skel.s { aspect-ratio: auto; height: 10px; width: 36%; border-radius: 4px; margin-top: -4px; }

.cl-empty { padding: 96px 0 64px; display: flex; flex-direction: column; align-items: center; gap: 12px; text-align: center; }
.cl-empty .ic { width: 56px; height: 56px; border-radius: 16px; background: var(--fill-1); color: var(--ink-3); display: flex; align-items: center; justify-content: center; }
.cl-empty .p { color: var(--ink-3); }
.cl-empty .nv-btn { margin-top: 8px; }

/* 回收站入口 */
.cl-fab { position: fixed; right: 28px; bottom: 28px; z-index: 20; width: 44px; height: 44px; border: 0; border-radius: 50%; cursor: pointer; color: var(--ink-2); display: flex; align-items: center; justify-content: center;
    transition: transform var(--duration-base) var(--ease-out), color var(--duration-fast); }
.cl-fab:hover { color: var(--ink); transform: translateY(-2px); }
.cl-fab .nv-i { width: 18px; height: 18px; }
.cl-fab .cnt { position: absolute; right: -2px; top: -2px; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 9px; background: var(--accent); color: var(--on-accent); font: 500 11px/18px var(--font-mono); }
.cl-undo { position: fixed; left: 50%; bottom: 28px; z-index: 40; transform: translateX(-50%); }
.undo-enter-active { transition: opacity 320ms var(--ease-sheet), transform 400ms var(--ease-sheet); }
.undo-leave-active { transition: opacity 180ms var(--ease-out), transform 180ms var(--ease-out); }
.undo-enter-from { opacity: 0; transform: translate(-50%, 12px) scale(.96); }
.undo-leave-to { opacity: 0; transform: translate(-50%, 6px); }

/* 弹窗 */
.cl-scrim { position: fixed; z-index: 70; }
.cl-scrim.top { z-index: 75; }
.cl-modal { width: 460px; max-width: calc(100vw - 48px); background: var(--solid); border-radius: 20px; box-shadow: var(--shadow-dialog); overflow: hidden; }
.cl-modal.wide { width: 520px; }
.cl-mhead { display: flex; align-items: center; gap: 6px; padding: 20px 20px 12px 24px; }
.cl-mhead h3 { margin: 0; flex: 1; font: 500 16px/24px var(--font-sans); letter-spacing: -.01em; }
.cl-mhead .grow + .nv-btn { margin-right: 2px; }
.cl-mhead h3 + .grow { display: none; }
.cl-mbody { padding: 0 24px 20px; }
.cl-join-hint { margin: 0 0 12px; font: 400 12.5px/19px var(--font-sans); color: var(--ink-3); }
.cl-join-hint .mono { font-family: var(--font-mono); font-size: 12px; }
.cl-join-field { width: 100%; }
.cl-join-field input { flex: 1; min-width: 0; border: 0; outline: 0; background: none; color: var(--ink); font: 400 13px/18px var(--font-sans); }
.cl-join-err { margin: 10px 0 0; font: 400 12px/18px var(--font-sans); color: var(--danger); }
.cl-join-foot { display: flex; justify-content: flex-end; gap: 8px; padding: 4px 24px 20px; }
.cl-note { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-radius: 10px; background: var(--fill-1); font: 400 12px/16px var(--font-sans); color: var(--ink-3); }
.cl-note .nv-i { width: 14px; height: 14px; }
.cl-tempty { padding: 40px 0 24px; text-align: center; font: 400 13px/20px var(--font-sans); color: var(--ink-3); }
.cl-trows { position: relative; max-height: 52vh; overflow-y: auto; margin-top: 6px; }
.cl-trow { display: flex; align-items: center; gap: 8px; padding: 12px 0; box-shadow: inset 0 -1px 0 var(--separator); }
.cl-trow:last-child { box-shadow: none; }
.cl-trow .tx { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.cl-trow b { font: 500 13px/18px var(--font-sans); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; } .cl-trow .tx span { font: 400 11px/16px var(--font-sans); color: var(--ink-3); }
.danger-t { color: var(--danger) !important; }
.danger-t:disabled { color: var(--ink-4) !important; }
.row-leave-active { transition: opacity 200ms var(--ease-out), transform 200ms var(--ease-out); }
.row-leave-to { opacity: 0; transform: translateX(8px); }
.row-move { transition: transform 300ms var(--ease-out); }

.pop-enter-active { transition: opacity 140ms ease, transform 200ms var(--ease-out); }
.pop-leave-active { transition: opacity 100ms ease, transform 100ms ease; }
.pop-enter-from, .pop-leave-to { opacity: 0; transform: translateY(-4px) scale(.98); }
.sheet-enter-active { transition: opacity 200ms var(--ease-out); }
.sheet-leave-active { transition: opacity 160ms var(--ease-out); }
.sheet-enter-from, .sheet-leave-to { opacity: 0; }
.sheet-enter-active > *, .sheet-leave-active > * { transition: transform 320ms var(--ease-sheet), opacity 200ms var(--ease-out); }
.sheet-enter-from > * { transform: translateY(10px) scale(.98); opacity: 0; }
.sheet-leave-to > * { transform: scale(.98); opacity: 0; }

@media (max-width: 900px) {
    .cl-tools { flex-wrap: wrap; }
    .cl-search { order: 10; flex: 1 1 100%; width: 100%; }
    .cl-h1, .cl-crumb { font-size: 24px; line-height: 30px; }
}
@media (prefers-reduced-motion: reduce) { .cl-card { animation: none; } }
</style>

<style>
/* 旧 canvas-perms.css 用的是 marvis 主题令牌，V2 壳里没有；在弹窗自己的根节点就地映射，
   不往整页引入旧主题。弹窗 DOM 是旧脚本动态插入 body 的，所以只能用全局样式。 */
.perm-overlay,
.perm-toast {
    --text: var(--ink);
    --text-2: var(--ink-2);
    --text-3: var(--ink-3);
    --surface: var(--solid);
    --surface-2: var(--fill-1);
    --elevated: var(--solid);
    --soft: var(--fill-2);
    --border: var(--separator);
    --border-2: var(--separator);
    --divider: var(--separator);
    --accent-text: var(--on-accent);
    --accent-hover: var(--accent);
    --panel: var(--solid);
    --scrim: rgba(0, 0, 0, 0.42);
    --shadow-lg: var(--shadow-pop);
    --shadow-xl: var(--shadow-dialog);
    --danger-bg: var(--danger-fill);
    --danger-border: color-mix(in srgb, var(--danger) 32%, transparent);
    --danger-text: var(--danger);
    --success-bg: rgba(52, 199, 89, 0.12);
    --success-border: rgba(52, 199, 89, 0.30);
    --success-text: #248a3d;
}
html.theme-dark .perm-overlay,
html.theme-dark .perm-toast {
    --scrim: rgba(0, 0, 0, 0.58);
    --success-bg: rgba(48, 209, 88, 0.12);
    --success-border: rgba(48, 209, 88, 0.30);
    --success-text: #30d158;
}
</style>
