<script setup>
// 「素材 / 网盘」：左目录树 + 中间缩略图墙（每页 100，面包屑 + 搜索）+ 右侧详情。
// 进画布只有拖拽引用（引用节点带 source/nasPath/thumbUrl）；卡片图钉 = 固定到画布（复制入库）。
// 能力边界只有「看 / 传 / 建文件夹」：界面上不出现删除、改名、移动、覆盖，同名上传由后端自动改名。
import { ref, computed, onMounted, onBeforeUnmount } from 'vue';
import NvIcon from '../../../components/NvIcon.vue';
import AmTools from '../parts/AmTools.vue';
import AssetCard from '../parts/AssetCard.vue';
import MediaThumb from '../parts/MediaThumb.vue';
import NasTree from './NasTree.vue';
import NasDetail from './NasDetail.vue';
import { ask, run, setStatus } from '../lib/state.js';
import { shortDate } from '../lib/util.js';
import { readAssetDrag, hasAssetDrag, hasFileDrag, dragTypes } from '../lib/drag.js';
import * as N from '../lib/nas.js';
import { sourceById, isBuiltin, isExited, needsLogin, exitSource, openUnlock, openAddModal } from '../lib/nasSources.js';

const NAS = N.NAS;
const picker = ref(null);
// 拖拽上传：只在素材根内、可写、且没有正在跑的一批时允许
const dragActive = ref(false);
let dragDepth = 0;
const dropReason = computed(() => {
    if (!usable.value) return '网盘暂时不可用，不能上传';
    if (currentNeedsLogin.value) return '已退出网盘，请先点「重新登录」再上传';
    if (NAS.builtin) return '公共素材库只读，请添加自己的网盘后再上传';
    if (!inRoot.value) return '这里是只读浏览，请回到素材根再上传';
    if (!writable.value) return '网盘当前不可写入，暂时不能上传';
    if (NAS.uploading) return '正在上传，请等这一批完成';
    return '';
});
const canDrop = computed(() => !dropReason.value);
const dropTargetName = computed(() => (NAS.crumbs.length ? NAS.crumbs[NAS.crumbs.length - 1].name : '当前目录'));
const files = computed(() => N.visibleEntries());
const dirEntries = computed(() => (isSearch.value ? [] : NAS.entries.filter(N.isDir)));
const detail = computed(() => N.selectedEntry());
const isSearch = computed(() => !!NAS.searchMode);
const crumbs = computed(() => N.displayCrumbs());
const searchSessionActive = computed(() => !!NAS.searchSession && !NAS.searchMode);
const usable = computed(() => N.nasUsable());
// 还没添加任何网盘：不算故障，走「连接你的网盘」引导 + 一步到位的新增表单
const configured = computed(() => N.nasConfigured());
function addNas() { void openAddModal(); }
const currentSource = computed(() => sourceById(NAS.sourceId || N.getActiveSourceId()));
const currentExited = computed(() => !!currentSource.value && isExited(currentSource.value));
const currentNeedsLogin = computed(() => !!currentSource.value && needsLogin(currentSource.value));
// 退出登录后先收起写操作，重新登录再放开
const writable = computed(() => !!(NAS.status && NAS.status.writable) && !currentNeedsLogin.value);
// 当前位置是否在素材根内：搜索盘里的目录是只读浏览，写操作入口全部隐藏
const inRoot = computed(() => N.isWithinMaterialRoot(NAS.path));
const searchDirs = computed(() => (isSearch.value ? files.value.filter(N.isDir).length : 0));
const searchFiles = computed(() => files.value.length - searchDirs.value);
const searchScopeText = computed(() => {
    const roots = NAS.searchRoots || [];
    if (!roots.length) return '电商云盘 + 外包共享网盘';
    return roots.map(item => item.name).join(' + ');
});
// 浏览失败（无权限 / 目录没了 / 离线）时先把写操作按钮收起来，避免点了只报错
const blocked = computed(() => !usable.value || !!NAS.error);
const page = computed(() => Math.floor(NAS.offset / NAS.limit) + 1);
const pages = computed(() => Math.max(1, Math.ceil(NAS.total / NAS.limit)));
const canPrev = computed(() => NAS.offset > 0);
const canNext = computed(() => NAS.offset + NAS.limit < NAS.total);
const authBusy = ref(false);
async function onAuthClick() {
    const source = currentSource.value;
    if (!source || isBuiltin(source) || authBusy.value) return;
    if (needsLogin(source)) { openUnlock(source, true); return; }
    authBusy.value = true;
    try { await exitSource(source); } finally { authBusy.value = false; }
}
// 右键菜单：复制 / 粘贴 / 新建文件夹（删除本期不做）
const ctxOpen = ref(false);
const ctxX = ref(0);
const ctxY = ref(0);
const ctxEntry = ref(null);
const ctxCopyCount = computed(() => (ctxEntry.value ? copyTargets().length : 0));
const deleteTargetsList = computed(() => (ctxEntry.value ? deleteTargets() : []));
const ctxDeleteCount = computed(() => deleteTargetsList.value.length);
const canDelete = computed(() => {
    const list = deleteTargetsList.value;
    return list.length > 0 && list.every(entry => entry.can_delete === true) && !NAS.builtin && writable.value && inRoot.value && !isSearch.value;
});
const canPaste = computed(() => {
    if (isSearch.value || !writable.value || !inRoot.value || NAS.builtin) return false;
    const clip = NAS.clipboard;
    if (!clip || !clip.items.length) return false;
    if (clip.sourceId && NAS.sourceId && clip.sourceId !== NAS.sourceId) return false;
    const toDir = NAS.path || NAS.root;
    return clip.fromDir !== toDir;
});
const canMkdir = computed(() => !isSearch.value && writable.value && inRoot.value && !NAS.builtin);
function selectedTargets() {
    const entry = ctxEntry.value;
    if (!entry) return [];
    const selected = files.value.filter(item => NAS.ids.has(N.entryId(item)));
    if (selected.length > 1 && NAS.ids.has(N.entryId(entry))) return selected;
    return [entry];
}
function copyTargets() { return selectedTargets(); }
function deleteTargets() {
    // 后端只给 can_delete=true 的条目入口；混选里有别人上传的就整组不显示删除
    return selectedTargets().filter(entry => entry && entry.can_delete === true);
}
function openCtx(event, entry) {
    if (event) { event.preventDefault(); event.stopPropagation(); }
    if (entry) {
        if (!NAS.ids.has(N.entryId(entry))) N.clickCard(N.entryId(entry));
        ctxEntry.value = entry;
    } else {
        ctxEntry.value = null;
    }
    if (!entry && !canPaste.value && !canMkdir.value) return;
    const x = event && event.clientX ? event.clientX : 24;
    const y = event && event.clientY ? event.clientY : 24;
    ctxX.value = Math.max(8, Math.min(x, window.innerWidth - 190));
    ctxY.value = Math.max(8, Math.min(y, window.innerHeight - 150));
    ctxOpen.value = true;
}
function closeCtx() { ctxOpen.value = false; ctxEntry.value = null; }
function doCopy() {
    if (!ctxCopyCount.value) return;
    N.copyEntries(copyTargets());
    closeCtx();
}
function doPaste() {
    closeCtx();
    void N.pasteClipboard();
}
function doMkdir() {
    closeCtx();
    newFolder();
}
async function doDelete() {
    const targets = deleteTargetsList.value.filter(entry => entry.can_delete === true);
    if (!targets.length || !canDelete.value) return;
    closeCtx();
    const ok = await ask({
        title: targets.length > 1 ? `删除 ${targets.length} 项？` : `删除「${N.entryName(targets[0])}」？`,
        desc: '会把选中的文件移到群晖回收站，可在群晖里恢复；不是永久删除。只能删除自己上传的文件。',
        ok: '移到回收站',
        danger: true,
    });
    if (!ok) return;
    await N.deleteEntries(targets);
}
function onGlobalDown(event) {
    if (ctxOpen.value && !(event.target && event.target.closest && event.target.closest('.am-ctx'))) closeCtx();
}
function onGlobalKey(event) {
    if (event.key !== 'Escape') return;
    if (ctxOpen.value) { closeCtx(); return; }
    // 弹窗 / 确认框自己处理 Esc，别同时把搜索结果切走
    if (document.querySelector('.ns-panel, .nu-panel, .am-ask, .am-pscrim')) return;
    if (NAS.searchSession && !NAS.searchMode) {
        event.preventDefault();
        N.returnToSearch();
    }
}
const currentName = computed(() => {
    if (isSearch.value) return `搜索「${NAS.query.trim()}」`;
    if (NAS.crumbs.length) return NAS.crumbs[NAS.crumbs.length - 1].name;
    // 还没添加网盘时标题叫「网盘」，不要掉到「素材」上误导成资产库
    return configured.value ? '素材' : '网盘';
});
const subtitle = computed(() => {
    if (isSearch.value) {
        if (NAS.searching) return '正在搜索…';
        const shown = files.value.length;
        const capped = NAS.searchTotal > shown;
        const split = capped ? `（显示前 ${shown} 条）` : `（${searchDirs.value} 个文件夹 · ${searchFiles.value} 个文件）`;
        return `命中 ${NAS.searchTotal} 项${split}` + (NAS.index.running ? ' · 索引建立中' : '');
    }
    if (!NAS.status) return NAS.statusError || '网盘来源还没有接入';
    if (!NAS.status.enabled) return '当前版本未启用网盘来源';
    if (NAS.status.configured === false) return '支持 WebDAV（飞牛 / 坚果云 / Alist / Nextcloud 等）与群晖 DSM';
    if (!NAS.status.reachable) return '网盘离线，暂时读不到素材';
    if (NAS.error) return '读取失败';
    // 计数口径和内容区对齐：项 = 文件夹 + 文件；单页时把拆分明示出来，避免「7 项」却显示空的矛盾
    const split = pages.value <= 1 ? `（${dirEntries.value.length} 个文件夹 · ${files.value.length} 个文件）` : '';
    const access = currentNeedsLogin.value ? '已退出，重新登录后可用' : (NAS.builtin ? '公共素材库 · 只读' : (inRoot.value ? (NAS.status.writable ? '可写' : '只读') : '只读浏览（素材根之外）'));
    return `${NAS.total} 项${split} · 第 ${page.value}/${pages.value} 页 · ${access}`;
});
// 三种必须说清楚的停摆状态：未接入 / 离线 / 无权限（另有目录不存在与通用失败）
const stateView = computed(() => {
    if (!NAS.ready) return { icon: 'cloud', title: '正在连接网盘…', desc: '正在读取网盘状态，请稍候。', kind: 'loading' };
    if (!NAS.status) return { icon: 'cloud', title: '网盘来源还没有接入', desc: NAS.statusError || '后端还没有提供 /api/nas/status，接入后这里才会显示网盘素材。', kind: 'unready' };
    if (!NAS.status.enabled) return { icon: 'cloud', title: '网盘来源已关闭', desc: '当前版本没有启用网盘素材源（NAS_ENABLED=false），其它素材来源不受影响。', kind: 'unready' };
    if (NAS.status.configured === false) return {
        icon: 'cloud',
        title: '连接你的网盘',
        desc: '支持 WebDAV 与群晖 DSM，连接后可在这里浏览、搜索、上传素材，并直接拖进画布使用。',
        kind: 'unconfigured',
    };
    if (!NAS.status.reachable) return { icon: 'wifi', title: '网盘离线', desc: '连不上网盘，请检查地址、账号与网络，然后点重试。', kind: 'offline' };
    if (NAS.error) {
        if (NAS.errorKind === 'denied') return { icon: 'lock', title: '没有权限访问这个目录', desc: NAS.error, kind: 'denied' };
        if (NAS.errorKind === 'missing') return { icon: 'folder', title: '目录已经不存在了', desc: NAS.error, kind: 'missing' };
        if (NAS.errorKind === 'offline' || NAS.errorKind === 'net') return { icon: 'wifi', title: '网盘连不上', desc: NAS.error, kind: 'offline' };
        return { icon: 'alert', title: '读取网盘目录失败', desc: NAS.error, kind: 'error' };
    }
    return null;
});
// 空态分三种：真的空 / 只有子文件夹 / 搜索没命中。只有第一种才说「这个目录还是空的」
const emptyView = computed(() => {
    if (isSearch.value) {
        const indexing = NAS.index.running ? '索引还在建立，刚放进去的素材可能暂时搜不到。' : '';
        return { kind: 'search', icon: 'search', title: '没有找到匹配的文件', desc: `网盘里没有名称匹配「${NAS.query.trim()}」的文件，换个关键词，或返回浏览。${indexing}` };
    }
    if (dirEntries.value.length) {
        return {
            kind: 'dirs',
            icon: 'folder',
            title: `这里有 ${dirEntries.value.length} 个子文件夹，没有直接的素材文件`,
            desc: '点下面的文件夹名字，或展开左侧目录树继续查看。',
        };
    }
    if (NAS.builtin) return { kind: 'empty', icon: 'lock', title: '公共素材库是只读的', desc: '这里不能上传或新建文件夹；点左上角「网盘设置」添加自己的网盘后，就能在自己的网盘里上传。' };
    return { kind: 'empty', icon: 'folder', title: '这个目录还是空的', desc: '可以点右上角「上传到此目录」把素材放进来，或先用「新建文件夹」建一个目录。' };
});
function openDir(dir) {
    if (!dir || !dir.path) return;
    run(N.browse(dir.path, 0), '打开文件夹失败');
}
// 元信息只放类型/大小/时间；搜索结果的位置在列表第二行单独显示
function metaOf(entry) {
    const parts = [N.entryKindLabel(entry), N.entrySizeText(entry)].filter(Boolean);
    const date = shortDate(Number(entry.mtime || 0) * 1000);
    if (date && date !== '未知') parts.push(date);
    return parts.join(' · ');
}
function locOf(entry) { return N.entryLocationSegments(entry); }
function onSearchClick(entry, event) {
    const id = N.entryId(entry);
    // 搜索里的文件夹直接进入（后端已允许浏览两个搜索根）；文件只做选中
    if (N.isDir(entry)) { run(N.openSearchFolder(entry), '打开文件夹失败'); return; }
    if (NAS.multi) { N.toggleSelect(id); return; }
    N.clickCard(id, event);
}
function importingOf(entry) { return NAS.importing[N.entryId(entry)] || ''; }
function onPick(event) {
    const list = [...(event.target.files || [])];
    event.target.value = '';
    if (list.length) run(N.uploadFiles(list), '上传失败');
}
async function newFolder() {
    const name = await ask({ title: '新建文件夹', desc: '在当前目录下新建一个文件夹；重名时网盘会自动改名保存。', input: true, value: '新建文件夹', placeholder: '文件夹名称', ok: '新建' });
    if (name != null) run(N.createFolder(name), '新建文件夹失败');
}
function hasNasDrag(dataTransfer) { return dragTypes(dataTransfer).includes('application/x-nas-asset'); }
function isUploadDrag(event) {
    const dt = event && event.dataTransfer;
    if (!dt) return false;
    return hasFileDrag(dt) || hasAssetDrag(dt) || hasNasDrag(dt);
}
function onDragEnter(event) {
    if (!isUploadDrag(event)) return;
    event.preventDefault();
    dragDepth += 1;
    dragActive.value = true;
}
function onDragOver(event) {
    if (!isUploadDrag(event)) return;
    event.preventDefault();
    // 即使是只读目录也要接住 drop 再给中文提示：设成 none 时部分浏览器不会派发 drop 事件
    try { event.dataTransfer.dropEffect = 'copy'; } catch (err) { /* 老浏览器忽略 */ }
    if (!dragActive.value) dragActive.value = true;
}
function onDragLeave(event) {
    if (!isUploadDrag(event)) return;
    // 移进子元素也会触发 dragleave：relatedTarget 还在区域内就不算离开
    const related = event.relatedTarget;
    if (related && event.currentTarget && event.currentTarget.contains(related)) return;
    resetDrag();
}
function resetDrag() {
    dragDepth = 0;
    dragActive.value = false;
}
function onDrop(event) {
    event.preventDefault();
    const relevant = isUploadDrag(event);
    const dt = event.dataTransfer;
    const files = dt ? [...(dt.files || [])] : [];
    const nasDrag = hasNasDrag(dt) && !files.length;
    const assets = nasDrag ? [] : readAssetDrag(dt);
    resetDrag();
    if (!relevant) return;
    if (!canDrop.value) {
        const text = dropReason.value || '当前目录不能上传';
        setStatus(text);
        N.note(text, 'error');
        return;
    }
    if (nasDrag && !assets.length) {
        N.note('这是网盘里的素材，已经在网盘里了，不用再上传', 'error');
        return;
    }
    if (NAS.uploading) {
        N.note('正在上传，请等这一批完成', 'error');
        return;
    }
    if (files.length) { run(N.uploadFiles(files), '上传失败'); return; }
    if (assets.length) { run(N.uploadFromAssets(assets), '上传失败'); return; }
    setStatus('没有读到可上传的文件');
}
function retry() { run(N.retry(), '读取网盘失败'); }
function goRoot() { run(N.goRoot(), '读取网盘根目录失败'); }
onMounted(() => {
    void N.ensureLoaded();
    window.addEventListener('pointerdown', onGlobalDown, true);
    window.addEventListener('keydown', onGlobalKey, true);
    window.addEventListener('scroll', closeCtx, true);
    window.addEventListener('resize', closeCtx);
});
onBeforeUnmount(() => {
    window.removeEventListener('pointerdown', onGlobalDown, true);
    window.removeEventListener('keydown', onGlobalKey, true);
    window.removeEventListener('scroll', closeCtx, true);
    window.removeEventListener('resize', closeCtx);
});
</script>

<template>
    <div class="am-cols">
        <NasTree />
        <section class="am-main" :class="{ 'manage-on': NAS.multi }">
            <div class="am-ct am-ct-nas">
                <div class="ch"><b>{{ currentName }}</b><span>{{ subtitle }}</span></div>
                <label v-if="configured" class="nv-field"><NvIcon name="search" /><input :value="NAS.query" type="search" placeholder="搜索网盘素材" aria-label="搜索网盘素材" @input="N.setQuery($event.target.value)"></label>
                <button type="button" class="nv-btn sm" :class="{ primary: NAS.multi }" :disabled="blocked || !files.length" @click="N.toggleMulti()"><NvIcon name="list" />{{ NAS.multi ? '完成多选' : '多选' }}</button>
                <button v-if="writable && inRoot && !NAS.builtin" type="button" class="nv-btn sm" :disabled="blocked || isSearch" @click="newFolder"><NvIcon name="folderplus" />新建文件夹</button>
                <button v-if="writable && inRoot && !NAS.builtin" type="button" class="nv-btn sm primary" :disabled="blocked || !!NAS.uploading" @click="picker && picker.click()">
                    <span v-if="NAS.uploading" class="am-spin"></span><NvIcon v-else name="upload" />{{ NAS.uploading ? '上传中 ' + NAS.uploading.percent + '%' : '上传到此目录' }}
                </button>
                <AmTools />
            </div>

            <div v-if="configured" class="am-searchhint">
                <NvIcon name="search" />
                <span>搜索范围：{{ searchScopeText }}</span>
                <span v-if="NAS.index.running" class="idx">
                    <span class="am-spin"></span>索引建立中{{ NAS.index.scanned ? `（已扫 ${NAS.index.scanned} 个文件）` : '' }}，结果可能还不全
                </span>
            </div>

            <div class="am-crumbs-row">
                <button v-if="searchSessionActive" type="button" class="am-searchback" title="返回搜索结果" aria-label="返回搜索结果" @click="N.returnToSearch()">
                    <NvIcon name="arrowl" />
                </button>
                <nav v-if="!isSearch" class="am-crumbs" aria-label="网盘路径">
                    <template v-for="(crumb, index) in crumbs" :key="crumb.path || index">
                        <button type="button" class="am-crumb" :class="{ 'is-cur': index === crumbs.length - 1 && !crumb.virtual, 'is-search': crumb.virtual }"
                                :disabled="(!crumb.virtual && index === crumbs.length - 1) || !usable"
                                @click="crumb.virtual ? N.returnToSearch() : N.browse(crumb.path, 0)">{{ crumb.name || '素材' }}</button>
                        <NvIcon v-if="index < crumbs.length - 1" name="chevr" />
                    </template>
                </nav>
                <div v-else class="am-crumbs">
                    <NvIcon name="search" />
                    <span class="am-crumb is-cur">搜索结果</span>
                    <button type="button" class="am-crumb" @click="N.clearQuery()">返回浏览</button>
                </div>
                <button v-if="configured && !inRoot && !isSearch" type="button" class="am-backroot" :disabled="blocked" @click="N.browse(NAS.root, 0)">
                    <NvIcon name="home" />回到素材根
                </button>
                <button v-if="currentSource && !isBuiltin(currentSource)" type="button" class="am-authbtn" :disabled="authBusy" :title="currentNeedsLogin ? '输入一次密码重新登录' : '退出后需要重新登录；不会删除网盘源'" @click="onAuthClick">
                    <NvIcon :name="currentNeedsLogin ? 'key' : 'lock'" />{{ currentNeedsLogin ? '重新登录' : '退出网盘' }}
                </button>
                <span v-if="currentExited" class="am-ro">已退出 · 点「重新登录」继续</span>
                <span v-if="NAS.builtin && !isSearch" class="am-ro">公共素材库 · 只读，不能上传</span>
                <span v-else-if="configured && !inRoot && !isSearch" class="am-ro">素材根之外 · 只读浏览</span>
                <span v-else-if="NAS.status && !NAS.status.writable && usable" class="am-ro">只读</span>
            </div>

            <div v-if="NAS.notice" class="am-notice" :class="NAS.notice.kind">
                <NvIcon :name="NAS.notice.kind === 'error' ? 'alert' : 'check'" />
                <span>{{ NAS.notice.text }}</span>
                <button type="button" class="x" title="关闭提示" aria-label="关闭提示" @click="N.dismissNote()"><NvIcon name="x" /></button>
            </div>

            <div v-if="NAS.uploading" class="am-upprog">
                <span>上传中 {{ NAS.uploading.percent }}%</span>
                <div class="bar"><i :style="{ width: NAS.uploading.percent + '%' }"></i></div>
                <span>{{ NAS.uploading.total }} 个文件 · 重名会自动改名保存</span>
            </div>

            <div v-if="NAS.multi && NAS.ids.size" class="am-mbar">
                <div class="am-mrow">
                    <span class="gt">多选</span>
                    <span class="smy">已选 {{ NAS.ids.size }} 张，拖其中任意一张进画布会整批成引用节点</span>
                    <button type="button" class="nv-btn sm" :disabled="!files.length" @click="N.selectAll()"><NvIcon name="check" />全选</button>
                    <button type="button" class="nv-btn sm" :disabled="!NAS.ids.size" @click="N.clearSelection()"><NvIcon name="square" />清空</button>
                </div>
            </div>

            <div class="am-drop" :class="{ 'is-over': dragActive, 'is-blocked': dragActive && !canDrop }"
                 @dragenter="onDragEnter" @dragover="onDragOver" @dragleave="onDragLeave" @drop="onDrop">
                <div class="am-scroll" @contextmenu.prevent="openCtx($event, null)">
                <div v-if="stateView" class="am-state">
                    <NvIcon :name="stateView.icon" />
                    <b>{{ stateView.title }}</b>
                    <span>{{ stateView.desc }}</span>
                    <ol v-if="stateView.kind === 'unconfigured'" class="am-steps">
                        <li>准备好网盘地址（WebDAV 地址或群晖 DSM 地址）、登录账号和密码</li>
                        <li>点下方「添加网盘」填写信息，建议先点「测试连接」确认可连通</li>
                        <li>保存后即自动切换，最多可添加 3 个网盘，每个账号独立保存</li>
                    </ol>
                    <div v-if="stateView.kind === 'unconfigured'" class="acts">
                        <button type="button" class="nv-btn sm primary" @click="addNas"><NvIcon name="plus" />添加网盘</button>
                    </div>
                    <div v-else class="acts">
                        <button type="button" class="nv-btn sm" @click="retry"><NvIcon name="refresh" />重试</button>
                        <button v-if="stateView.kind === 'denied' || stateView.kind === 'missing'" type="button" class="nv-btn sm" @click="goRoot"><NvIcon name="home" />回到网盘根目录</button>
                    </div>
                </div>
                <div v-else-if="NAS.loading && !files.length" class="am-emptybox">正在读取目录…</div>
                <div v-else-if="!files.length" class="am-state">
                    <NvIcon :name="emptyView.icon" />
                    <b>{{ emptyView.title }}</b>
                    <span>{{ emptyView.desc }}</span>
                    <div v-if="emptyView.kind === 'dirs'" class="am-foldlist">
                        <button v-for="dir in dirEntries.slice(0, 12)" :key="dir.path" type="button" class="am-folderchip" :title="dir.path" @click="openDir(dir)">
                            <NvIcon name="folder" /><span>{{ dir.name }}</span>
                        </button>
                        <span v-if="dirEntries.length > 12" class="am-foldmore">还有 {{ dirEntries.length - 12 }} 个文件夹</span>
                    </div>
                    <div class="acts">
                        <template v-if="isSearch">
                            <button type="button" class="nv-btn sm" @click="N.clearQuery()"><NvIcon name="arrowl" />返回浏览</button>
                        </template>
                        <template v-else-if="writable && inRoot && !blocked && !NAS.builtin">
                            <button type="button" class="nv-btn sm primary" @click="picker && picker.click()"><NvIcon name="upload" />上传到此目录</button>
                            <button type="button" class="nv-btn sm" @click="newFolder"><NvIcon name="folderplus" />新建文件夹</button>
                        </template>
                    </div>
                </div>
                <div v-else-if="isSearch" class="am-srlist">
                    <article v-for="entry in files" :key="N.entryId(entry)" class="am-sritem" :class="{ act: detail && N.entryId(detail) === N.entryId(entry), pick: NAS.ids.has(N.entryId(entry)), dir: N.isDir(entry) }"
                             :draggable="!N.isDir(entry)" @dragstart="N.startDrag($event, N.entryId(entry))" @dragend="N.endDrag" @click="onSearchClick(entry, $event)"
                             @contextmenu.prevent.stop="openCtx($event, entry)">
                        <span v-if="NAS.multi && !N.isDir(entry)" class="am-srck" :class="{ on: NAS.ids.has(N.entryId(entry)) }">
                            <NvIcon v-if="NAS.ids.has(N.entryId(entry))" name="check" />
                        </span>
                        <div v-if="N.isDir(entry)" class="am-cm am-srthumb am-srdir"><NvIcon name="folder" /></div>
                        <div v-else class="am-cm am-srthumb">
                            <MediaThumb :url="N.entryThumb(entry, 'sm')" :thumb="N.entryThumb(entry, 'sm')" :kind="N.cardKind(entry)" :name="N.entryName(entry)" :label="N.entryKindLabel(entry)" />
                        </div>
                        <div class="am-srmain">
                            <div class="nm" :title="N.entryName(entry)">{{ N.entryName(entry) }}</div>
                            <div class="am-srloc" :title="N.entryLocation(entry)">
                                <NvIcon :name="N.entryShare(entry) ? 'cloud' : 'folder'" />
                                <template v-for="(seg, index) in locOf(entry)" :key="index">
                                    <span class="seg" :class="{ shr: index === 0 && N.entryShare(entry) }">{{ seg }}</span>
                                    <span v-if="index < locOf(entry).length - 1" class="sep">/</span>
                                </template>
                            </div>
                            <div class="am-srmeta">{{ metaOf(entry) }}</div>
                        </div>
                        <div class="am-sract">
                            <span v-if="N.isDir(entry)" class="am-srgo" title="进入文件夹"><NvIcon name="chevr" /></span>
                            <button v-else type="button" class="am-ib" :class="{ ok: importingOf(entry) === 'ok' }"
                                    :title="importingOf(entry) === 'ok' ? '已固定到画布素材库' : '固定到画布（复制入库）'"
                                    :aria-label="importingOf(entry) === 'ok' ? '已固定到画布素材库' : '固定到画布（复制入库）'"
                                    :disabled="importingOf(entry) === 'busy' || importingOf(entry) === 'ok'"
                                    @pointerdown.stop @click.stop="N.importEntry(entry)">
                                <span v-if="importingOf(entry) === 'busy'" class="am-spin"></span>
                                <NvIcon v-else :name="importingOf(entry) === 'ok' ? 'check' : 'pin'" />
                            </button>
                        </div>
                    </article>
                </div>
                <template v-else>
                    <div v-if="dirEntries.length" class="am-dirhint">
                        <NvIcon name="folder" /><span>还有 {{ dirEntries.length }} 个子文件夹，在左侧目录树里展开查看</span>
                    </div>
                    <div class="am-grid" @contextmenu.prevent="openCtx($event, null)">
                        <AssetCard v-for="entry in files" :key="N.entryId(entry)" :card-id="N.entryId(entry)"
                                   @contextmenu.prevent.stop="openCtx($event, entry)"
                                   :url="N.entryThumb(entry, 'sm')" :thumb="N.entryThumb(entry, 'sm')" :kind="N.cardKind(entry)" :name="N.entryName(entry)" :meta="metaOf(entry)" :label="N.entryKindLabel(entry)"
                                   draggable :active="detail && N.entryId(detail) === N.entryId(entry)" :checked="NAS.ids.has(N.entryId(entry))" :manage="NAS.multi"
                                   @select="N.clickCard" @toggle="N.toggleSelect" @dragstart="N.startDrag" @dragend="N.endDrag">
                            <template #act>
                                <div class="am-hact">
                                    <button type="button" :class="{ ok: importingOf(entry) === 'ok' }"
                                            :title="importingOf(entry) === 'ok' ? '已固定到画布素材库' : '固定到画布（复制入库）'"
                                            :aria-label="importingOf(entry) === 'ok' ? '已固定到画布素材库' : '固定到画布（复制入库）'"
                                            :disabled="importingOf(entry) === 'busy' || importingOf(entry) === 'ok'"
                                            @pointerdown.stop @click.stop="N.importEntry(entry)">
                                        <span v-if="importingOf(entry) === 'busy'" class="am-spin"></span>
                                        <NvIcon v-else :name="importingOf(entry) === 'ok' ? 'check' : 'pin'" />
                                    </button>
                                </div>
                            </template>
                        </AssetCard>
                        <div v-if="!isSearch && NAS.total > NAS.limit" class="am-pager">
                            <button type="button" class="am-mini" :disabled="!canPrev || NAS.loading" @click="run(N.browse(NAS.path, NAS.offset - NAS.limit))"><NvIcon name="chevl" />上一页</button>
                            <span>第 {{ page }} / {{ pages }} 页 · 共 {{ NAS.total }} 项</span>
                            <button type="button" class="am-mini" :disabled="!canNext || NAS.loading" @click="run(N.browse(NAS.path, NAS.offset + NAS.limit))">下一页<NvIcon name="chevr" /></button>
                        </div>
                    </div>
                </template>
                </div>

                <Teleport to="#nv-layer">
                    <div v-if="ctxOpen" class="am-ctx" :style="{ left: ctxX + 'px', top: ctxY + 'px' }" role="menu" @pointerdown.stop @contextmenu.prevent>
                        <button v-if="ctxCopyCount" type="button" class="am-ctx-item" role="menuitem" @click="doCopy">
                            <NvIcon name="copy" /><span>复制</span><em>{{ ctxCopyCount }} 项</em>
                        </button>
                        <button v-if="canPaste" type="button" class="am-ctx-item" role="menuitem" @click="doPaste">
                            <NvIcon name="paste" /><span>粘贴</span><em>{{ N.clipboardItems().length }} 项</em>
                        </button>
                        <button v-if="canMkdir" type="button" class="am-ctx-item" role="menuitem" @click="doMkdir">
                            <NvIcon name="folderplus" /><span>新建文件夹</span>
                        </button>
                        <button v-if="canDelete" type="button" class="am-ctx-item danger" role="menuitem" @click="doDelete">
                            <NvIcon name="trash" /><span>删除</span><em>移入回收站</em>
                        </button>
                    </div>
                </Teleport>

                <div v-if="dragActive" class="am-dropveil">
                    <NvIcon :name="canDrop ? 'upload' : 'lock'" />
                    <b>{{ canDrop ? `松开上传到「${dropTargetName}」` : (dropReason || '当前目录不能上传') }}</b>
                    <span>{{ canDrop ? '图片 / 视频 / 压缩包等都可以，重名会自动改名保存' : '上传只在素材根内可用' }}</span>
                </div>
            </div>

            <input ref="picker" type="file" multiple accept="image/*,video/*,audio/*,.psd,.ai,.eps,.pdf,.tif,.tiff,.zip" hidden @change="onPick">
        </section>
        <NasDetail :item="detail" />
    </div>
</template>
