<script setup>
// 通用：窗口行为 / 启动 / 数据目录 / 存储与缓存 / 语音转写 / 更新
// 语音转写是本次新增卡（旧外壳 /legacy 的设置弹窗没有这一项）
import { ref, reactive, computed, onMounted, onUnmounted, watch, nextTick } from 'vue';
import SetCard from './SetCard.vue';
import SetRow from './SetRow.vue';
import NvSwitch from '../../components/NvSwitch.vue';
import NvPills from '../../components/NvPills.vue';
import NvIcon from '../../components/NvIcon.vue';
import { toast, state } from '../../lib/store.js';
import { pyApi, getGeneralSettings } from '../../lib/env.js';
import { upd, setSource } from '../../lib/update.js';
import { formatBytes } from '../../lib/format.js';
import { engineStatusView, componentRepairView, componentInstallMessage, componentInstallLabel } from './engineStatus.js';
import { cloudServer, loadCloudServer, saveCloudServer } from '../../lib/cloud.js';
import SplitOwnKeyPanel from './SplitOwnKeyPanel.vue';

const KEY = 'studio_general_settings';
const g = reactive({ closeToTray: true, showTray: true, autoStart: false, restoreWindow: true, autoCheckUpdate: true });
function load() {
    const s = getGeneralSettings();
    g.closeToTray = s.closeToTray !== false;
    g.showTray = s.showTray !== false;
    g.autoStart = s.autoStart === true;
    g.restoreWindow = s.restoreWindow !== false;
    g.autoCheckUpdate = s.autoCheckUpdate !== false;
}
function save(key, value) {
    g[key] = value;
    const s = getGeneralSettings();
    s[key] = value;
    try { localStorage.setItem(KEY, JSON.stringify(s)); } catch (e) {}
    if (key === 'autoStart') { const a = pyApi(); if (a && a.set_auto_start) a.set_auto_start(value).catch(() => {}); }
}

const dataDir = ref('%APPDATA%\\NOVAI');
function openDataFolder() { const a = pyApi(); if (a && a.open_data_dir) a.open_data_dir().catch(() => {}); else toast('网页模式下请在本机文件管理器里打开数据目录'); }

/* 存储位置：数据库 / 画布 / 素材库 / 生成文件都放在这个目录下。
   设置写在后端稳定位置的配置文件（Windows %APPDATA%\\NOVAI\\config.json，其它 ~/.NOVAI/），
   所以数据目录搬走后重启仍能找到新位置；迁移是「先完整复制并校验 → 再改设置」，旧目录保留。 */
const loc = reactive({ loading: true, error: '', info: null });
const locTarget = ref('');
const locBusy = ref(false);
const locPlan = ref(null);
const locDone = ref('');
const locStatus = ref('');
const locSourceLabel = computed(() => {
    const source = loc.info && loc.info.data_root_source;
    return source === 'config' ? '已设置' : source === 'env' ? '环境变量' : '默认位置';
});
const locItems = computed(() => (loc.info && loc.info.items) || []);
const locTotal = computed(() => (loc.info && loc.info.total) || { files: 0, bytes: 0 });
const locPlanText = computed(() => {
    const plan = locPlan.value;
    if (!plan) return '';
    const parts = (plan.entries || []).map(e => e.name + ' ' + e.files + ' 个文件（' + formatBytes(e.bytes) + '）');
    const head = plan.action === 'adopt' ? '将切换到已有的数据目录' : '将复制到';
    const tail = plan.action === 'adopt' ? '当前数据不会删除。' : '旧目录会保留作备份，确认没问题后可自行删除。';
    return head + ' ' + plan.target + '：' + (parts.join('、') || '没有要复制的内容') + '，共 ' + formatBytes((plan.total || {}).bytes) + '。' + tail;
});
async function loadLocation() {
    try {
        const r = await fetch('/api/config/storage', { headers: { Accept: 'application/json' } });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        loc.info = await r.json();
        loc.error = '';
        if (loc.info && loc.info.data_root) dataDir.value = loc.info.data_root;
    } catch (e) { loc.error = '读取存储位置失败：' + ((e && e.message) || '接口不可用'); }
    loc.loading = false;
}
async function pickLocationFolder() {
    const api = pyApi();
    if (!api || !api.select_directory) { toast('网页模式下请直接填写文件夹路径', { danger: true, icon: 'alert' }); return; }
    try {
        const picked = await api.select_directory();
        if (picked) { locTarget.value = picked; locPlan.value = null; locDone.value = ''; }
    } catch (e) {}
}
async function checkLocation() {
    const target = String(locTarget.value || '').trim();
    if (!target) { toast('请先填写新的存储位置', { danger: true, icon: 'alert' }); return; }
    locBusy.value = true; locDone.value = '';
    try {
        const r = await fetch('/api/config/storage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: target, dry_run: true }) });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data.detail || ('HTTP ' + r.status));
        locPlan.value = data;
    } catch (e) {
        locPlan.value = null;
        toast('检查失败：' + ((e && e.message) || '接口不可用'), { danger: true, icon: 'alert' });
    }
    locBusy.value = false;
}
async function applyLocation(target) {
    locBusy.value = true;
    locStatus.value = target ? '正在复制数据，请不要关闭 Shotpad（文件大的话要等一会儿）…' : '正在保存设置…';
    try {
        const r = await fetch('/api/config/storage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: target }) });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data.detail || ('HTTP ' + r.status));
        locPlan.value = null;
        locDone.value = String(data.message || '已保存，重启 Shotpad 后生效。');
        toast('存储位置已更新，重启 Shotpad 后生效', { icon: 'check', duration: 6000 });
        await loadLocation();
        refreshStorage();
    } catch (e) {
        toast('迁移失败：' + ((e && e.message) || '接口不可用'), { danger: true, icon: 'alert', duration: 8000 });
    }
    locBusy.value = false;
    locStatus.value = '';
}
async function rollbackLocation() {
    if (typeof confirm === 'function' && !confirm('回滚到上一次的存储位置？数据一直留着，这里只是把设置指回去，重启 Shotpad 后生效。')) return;
    locBusy.value = true;
    try {
        const r = await fetch('/api/config/storage/rollback', { method: 'POST' });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data.detail || ('HTTP ' + r.status));
        locDone.value = String(data.message || '已回滚，重启 Shotpad 后生效。');
        await loadLocation();
        refreshStorage();
    } catch (e) { toast('回滚失败：' + ((e && e.message) || '接口不可用'), { danger: true, icon: 'alert' }); }
    locBusy.value = false;
    locStatus.value = '';
}
async function resetLocation() {
    if (typeof confirm === 'function' && !confirm('恢复默认存储位置？这里只改设置，不会搬动或删除数据，重启 Shotpad 后生效。')) return;
    await applyLocation('');
}

/* 存储与缓存 */
const FILE_CHOICES = [500, 2000, 5000, 10000];
const VERSION_CHOICES = [5, 10, 20, 50];
const storage = ref(null);
const pruning = ref(false);
function pills(choices, current) {
    const v = Number(current);
    if (!Number.isFinite(v)) return [];
    const known = choices.includes(v);
    return (known ? choices : choices.concat([v])).map(c => ({ value: c, label: known || c !== v ? String(c) : '自定义 ' + c }));
}
const filePills = computed(() => pills(FILE_CHOICES, storage.value && storage.value.preview_cache && storage.value.preview_cache.limit_files));
const versionPills = computed(() => pills(VERSION_CHOICES, storage.value && storage.value.canvas_versions && storage.value.canvas_versions.limit));
const previewText = computed(() => { const c = storage.value && storage.value.preview_cache; return c ? `${Number(c.files) || 0} 个文件 · ${formatBytes(c.bytes)}` : '—'; });
const outputDir = computed(() => (storage.value && storage.value.output_dir && storage.value.output_dir.effective) || '—');
async function refreshStorage() {
    try {
        const r = await fetch('/api/settings/storage');
        if (!r.ok) throw new Error('HTTP ' + r.status);
        storage.value = (await r.json()) || {};
    } catch (e) { storage.value = null; }
}
async function putStorage(payload, okText) {
    try {
        const r = await fetch('/api/settings/storage', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        toast(okText, { icon: 'check' });
    } catch (e) { toast('保存失败，已保留原设置', { danger: true, icon: 'alert' }); }
    refreshStorage();
}
async function prune() {
    pruning.value = true;
    try {
        const r = await fetch('/api/maintenance/prune-previews', { method: 'POST' });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const d = await r.json().catch(() => ({}));
        const n = Number((d && (d.removed_files ?? d.removed ?? d.deleted)) || 0);
        toast(n ? `已清理 ${n} 个预览文件` : '预览缓存无需清理', { icon: 'check' });
        refreshStorage();
    } catch (e) { toast('清理失败：' + ((e && e.message) || '接口不可用'), { danger: true, icon: 'alert' }); }
    pruning.value = false;
}
// 桌面壳只有「打开数据目录」这个桥；生成目录在数据目录下时复用它，自定义到别处时提示去 API 设置里打开
function openOutput() {
    const a = pyApi();
    const dir = String((storage.value && storage.value.output_dir && storage.value.output_dir.effective) || '');
    const data = String((storage.value && storage.value.data && storage.value.data.dir) || '');
    const inside = !!(dir && data) && (dir === data || dir.startsWith(data + '/') || dir.startsWith(data + '\\'));
    if (a && a.open_data_dir && inside) { a.open_data_dir().catch(() => {}); return; }
    toast('自定义目录请在「API 设置 → 存储设置」里用「浏览」打开');
}
async function resetOutput() {
    try {
        const r = await fetch('/api/settings/output-dir', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ output_dir: '' }) });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        toast('已恢复默认输出目录', { icon: 'check' });
        refreshStorage();
    } catch (e) { toast('恢复失败：' + ((e && e.message) || ''), { danger: true, icon: 'alert' }); }
}

/* 语音转写（ASR）：视频口播和画布助手语音输入共用；平台与模型都由用户选，不写死；选中即保存 */
const asr = reactive({ provider: '', model: '', source: 'none' });
const asrProviders = ref([]);
const asrReady = ref(false);
const asrSaving = ref(false);
const asrPlatforms = computed(() => asrProviders.value
    .filter(p => p && p.enabled !== false && (p.chat_models || []).length)
    .map(p => ({ id: p.id, name: p.name || p.id, chat_models: p.chat_models || [] })));
const asrModelOptions = computed(() => {
    const p = asrPlatforms.value.find(x => x.id === asr.provider);
    const list = p ? p.chat_models.slice() : [];
    if (asr.model && !list.includes(asr.model)) list.unshift(asr.model);
    return list;
});
const ASR_SOURCE = {
    env: { label: '环境变量', text: '当前由环境变量 NOVAI_ASR_PROVIDER / NOVAI_ASR_MODEL 覆盖，这里的界面选择暂不生效。' },
    user: { label: '界面设置', text: '当前使用这里选择的平台与模型。' },
    config: { label: '配置文件', text: '当前由 config/capability_inputs.json 的 video.asr 指定。' },
    none: { label: '未启用', text: '当前未启用：视频口播转写会如实报告不可用；画布助手语音输入跟随画布助手模型。' },
};
const asrSource = computed(() => ASR_SOURCE[asr.source] || ASR_SOURCE.none);
async function refreshAsr() {
    try {
        const [s, p] = await Promise.all([
            fetch('/api/settings/asr').then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); }),
            fetch('/api/providers').then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); }),
        ]);
        asr.provider = String((s && s.provider) || '');
        asr.model = String((s && s.model) || '');
        asr.source = String((s && s.source) || 'none');
        asrProviders.value = (p && p.providers) || [];
        asrReady.value = true;
    } catch (e) { asrReady.value = false; }
}
async function saveAsr(provider, model) {
    asrSaving.value = true;
    try {
        const r = await fetch('/api/settings/asr', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider, model }) });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error((d && d.detail) || ('HTTP ' + r.status));
        asr.provider = String((d && d.provider) || '');
        asr.model = String((d && d.model) || '');
        asr.source = String((d && d.source) || 'none');
        toast(provider && model ? '已保存语音转写平台与模型' : '已关闭语音转写', { icon: 'check' });
    } catch (e) {
        toast('保存失败：' + ((e && e.message) || '接口不可用'), { danger: true, icon: 'alert' });
        refreshAsr();
    }
    asrSaving.value = false;
}
function pickAsrPlatform(id) {
    if (!id) { saveAsr('', ''); return; }
    const p = asrPlatforms.value.find(x => x.id === id);
    const model = (p && p.chat_models.includes(asr.model) && asr.model) || (p && p.chat_models[0]) || '';
    saveAsr(id, model);
}
function pickAsrModel(model) { if (asr.provider && model) saveAsr(asr.provider, model); }

/* 提示词优化（图片/视频节点）：纯前端偏好，不走后端 —— 画布 iframe 同源共享 localStorage，
   画布的调用链是同步函数，等不了接口。存储 {"provider":"","model":""}，空串表示自动。 */
const PROMPT_OPTIMIZE_KEY = 'novai_prompt_optimize';
/* 画布「优化提示词」用的键（provider::model）：设置页与画布共用同一份选择 */
const CANVAS_OPTIMIZE_KEY = 'novai:canvas:optimize-model';
const promptOptimize = reactive({ provider: '', model: '' });
const promptOptimizeProviders = ref([]);
const promptOptimizePlatforms = computed(() => promptOptimizeProviders.value
    .filter(p => p && p.enabled !== false && (p.chat_models || []).length)
    .map(p => ({ id: p.id, name: p.name || p.id, chat_models: p.chat_models || [] })));
const promptOptimizeModelOptions = computed(() => {
    const p = promptOptimizePlatforms.value.find(x => x.id === promptOptimize.provider);
    return p ? p.chat_models.slice() : [];
});
const promptOptimizeStatus = computed(() => promptOptimize.provider
    ? { label: '手动指定', cls: 'manual' }
    : { label: '自动', cls: 'auto' });
const promptOptimizeStatusText = computed(() => promptOptimize.provider
    ? '图片/视频节点的「优化提示词」使用上面选定的平台与模型。'
    : '图片/视频节点的「优化提示词」跟随当前可用的第一个平台。');
function loadPromptOptimize() {
    try {
        const saved = JSON.parse(localStorage.getItem(PROMPT_OPTIMIZE_KEY) || '{}') || {};
        promptOptimize.provider = String(saved.provider || '');
        promptOptimize.model = String(saved.model || '');
    } catch (e) { promptOptimize.provider = ''; promptOptimize.model = ''; }
    // 画布端只改过 novai:canvas:optimize-model 时，设置页要跟着显示，不能两处各说各的
    if (!promptOptimize.provider || !promptOptimize.model) {
        try {
            const canvasId = String(localStorage.getItem(CANVAS_OPTIMIZE_KEY) || '');
            const at = canvasId.indexOf('::');
            if (at > 0) {
                promptOptimize.provider = canvasId.slice(0, at);
                promptOptimize.model = canvasId.slice(at + 2);
            }
        } catch (e) {}
    }
}
function savePromptOptimize() {
    try { localStorage.setItem(PROMPT_OPTIMIZE_KEY, JSON.stringify({ provider: promptOptimize.provider || '', model: promptOptimize.model || '' })); } catch (e) {}
    try {
        if (promptOptimize.provider && promptOptimize.model) localStorage.setItem(CANVAS_OPTIMIZE_KEY, promptOptimize.provider + '::' + promptOptimize.model);
        else localStorage.removeItem(CANVAS_OPTIMIZE_KEY);
    } catch (e) {}
}
async function refreshPromptOptimize() {
    try {
        const r = await fetch('/api/config');
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const d = await r.json();
        promptOptimizeProviders.value = ((d && d.api_providers) || [])
            .filter(p => p && p.enabled !== false && (p.chat_models || []).length);
    } catch (e) { promptOptimizeProviders.value = []; return; }
    /* 平台被删/停用/清空对话模型后画布本来就会回退，这里同步落回「自动」，免得下拉框空着一个值 */
    if (promptOptimize.provider && !promptOptimizePlatforms.value.some(p => p.id === promptOptimize.provider)) {
        promptOptimize.provider = '';
        promptOptimize.model = '';
        savePromptOptimize();
    }
}
function pickPromptOptimizePlatform(id) {
    const p = promptOptimizePlatforms.value.find(x => x.id === id);
    promptOptimize.provider = id || '';
    promptOptimize.model = id ? (((p && p.chat_models.includes(promptOptimize.model) && promptOptimize.model) || (p && p.chat_models[0])) || '') : '';
    savePromptOptimize();
}
function pickPromptOptimizeModel(model) {
    promptOptimize.model = model || '';
    savePromptOptimize();
}

const webAccess = ref(false);
async function refreshWebAccess() {
    try {
        const r = await fetch('/api/agent/web-access');
        if (!r.ok) throw new Error('HTTP ' + r.status);
        webAccess.value = Boolean((await r.json()).enabled);
    } catch (e) { webAccess.value = false; }
}
async function saveWebAccess(value) {
    try {
        const r = await fetch('/api/agent/web-access', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: value }) });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        webAccess.value = Boolean((await r.json()).enabled);
        toast(value ? '已允许画布助手联网搜索' : '已关闭画布助手联网搜索', { icon: 'check' });
    } catch (e) { toast('保存联网设置失败', { danger: true, icon: 'alert' }); }
    refreshWebAccess();
}

/* 画布助手 · 模型：自动选模型（按任务复杂度在便宜 / 强档之间挑）与强模型指定。
   存后端 settings、所有客户端共用；改了立即 PUT，失败回滚显示。 */
const MODEL_ROUTE = '/api/agent/model-route';
const route = reactive({ auto: false, strong: '', ready: false, loading: true });
const routeModels = ref([]);
const routeSaving = ref(false);
const routeHint = computed(() => route.ready ? '' : route.loading ? '读取中…' : '当前后端未提供');
function applyModelRoute(d) {
    const v = d || {};
    route.auto = v.auto === true;
    route.strong = String(v.strong || '');
    routeModels.value = (Array.isArray(v.models) ? v.models : [])
        .map(m => ({ id: String((m && m.id) || ''), model: String((m && (m.model || m.id)) || ''), provider: String((m && m.provider) || '') }))
        .filter(m => m.id);
    route.ready = true;
    route.loading = false;
}
async function refreshModelRoute() {
    try {
        const r = await fetch(MODEL_ROUTE, { headers: { Accept: 'application/json' } });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        applyModelRoute(await r.json());
    } catch (e) {
        route.ready = false;
        route.loading = false;
    }
}
async function commitModelRoute(next, okText) {
    if (routeSaving.value) return;
    const prev = { auto: route.auto, strong: route.strong };
    route.auto = next.auto === true;
    route.strong = String(next.strong || '');
    routeSaving.value = true;
    try {
        const r = await fetch(MODEL_ROUTE, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ auto: next.auto === true, strong: String(next.strong || '') }) });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error((d && (d.message || d.detail)) || 'HTTP ' + r.status);
        applyModelRoute(d);
        toast(okText, { icon: 'check' });
    } catch (e) {
        route.auto = prev.auto;
        route.strong = prev.strong;
        toast('保存模型设置失败' + (e && e.message ? '：' + e.message : ''), { danger: true, icon: 'alert' });
    }
    routeSaving.value = false;
}
function toggleAutoRoute(value) {
    commitModelRoute({ auto: value, strong: route.strong }, value ? '已开启自动选模型' : '已关闭自动选模型');
}
function pickStrongModel(id) {
    commitModelRoute({ auto: route.auto, strong: id }, id ? '已设置强模型' : '已取消指定强模型');
}

/* 引擎状态：打开设置页拉一次；接口不可用就静默不显示，不弹错。
   组件缺失（codex_not_found）时再拉组件状态，给出「安装 / 修复」入口；安装期间轮询。 */
const engineState = ref(null);
const repair = reactive({ loading: false, status: null, installing: false, hint: '', error: '', done: '' });
const repairView = computed(() => componentRepairView(repair.status));
const repairLabel = computed(() => componentInstallLabel(repairView.value));
const repairStateText = computed(() => {
    if (repair.loading && !repair.status) return '正在读取组件状态…';
    if (!repair.status) return '读取不到组件状态；直接点「安装 / 修复」也会尝试下载。';
    const view = repairView.value;
    if (view.running) return '正在安装助手组件…';
    const parts = [view.installed
        ? ('已安装' + (view.installedVersion ? ' ' + view.installedVersion : ''))
        : '未安装'];
    if (view.bundled) parts.push('随包组件' + (view.bundledVersion ? ' ' + view.bundledVersion : '') + ' 可用');
    if (view.installed && view.sourceLabel) parts.push('来源 ' + view.sourceLabel);
    return parts.join(' · ');
});
let repairTimer = null;

function stopRepairPolling() {
    if (repairTimer) { clearInterval(repairTimer); repairTimer = null; }
}
function startRepairPolling() {
    if (repairTimer) return;
    repairTimer = setInterval(pollRepair, 3000);
}

async function refreshComponentStatus() {
    repair.loading = true;
    try {
        const r = await fetch('/api/agent/engine/component/status', { headers: { Accept: 'application/json' } });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        repair.status = await r.json();
        const view = componentRepairView(repair.status);
        if (view.running) {
            repair.installing = true;
            repair.hint = '正在下载并安装，通常需要几分钟；完成后会自动启用，不用重启。';
            startRepairPolling();
        } else if (repair.installing) {
            repair.installing = false;
            stopRepairPolling();
            if (view.available || view.installed) {
                repair.hint = '';
                repair.error = '';
                repair.done = '助手组件已就绪，新引擎已启用';
                toast('助手组件已就绪', { icon: 'check' });
                await refreshEngineState();
            } else if (view.lastFailed) {
                repair.hint = '';
                repair.error = '安装没有完成：' + view.lastReason + '。可以再试一次。';
            }
        }
    } catch (e) {
        repair.status = null;
    } finally {
        repair.loading = false;
    }
}

async function pollRepair() {
    if (!repair.installing) { stopRepairPolling(); return; }
    await refreshComponentStatus();
}

async function installComponent() {
    if (repair.installing) return;
    repair.installing = true;
    repair.error = '';
    repair.done = '';
    repair.hint = '正在启动安装…';
    try {
        const r = await fetch('/api/agent/engine/component/install', { method: 'POST', headers: { Accept: 'application/json' } });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error((data && data.detail) || ('HTTP ' + r.status));
        repair.hint = componentInstallMessage(data);
        if (data.status) repair.status = data.status;
        const view = componentRepairView(repair.status);
        if (view.running || data.started === true) { startRepairPolling(); return; }
        repair.installing = false;
        if (String(data.reason || '') === 'no_manifest') {
            repair.hint = '';
            repair.error = '没有可用的组件下载源，请检查网络后重试。';
            return;
        }
        if (view.installed || data.already_installed) {
            repair.done = '助手组件已就绪';
            await refreshEngineState();
            return;
        }
        repair.error = '没有开始安装，请稍后重试。';
    } catch (e) {
        repair.installing = false;
        repair.hint = '';
        repair.error = '启动安装失败，请稍后重试。';
        toast('启动安装失败，请稍后重试', { danger: true, icon: 'alert' });
    }
}

async function refreshEngineState() {
    try {
        const r = await fetch('/api/agent/engine/status', { headers: { Accept: 'application/json' } });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        engineState.value = engineStatusView(await r.json());
    } catch (e) {
        engineState.value = null;
        stopRepairPolling();
        return;
    }
    if (engineState.value && engineState.value.needsComponent) await refreshComponentStatus();
}

onUnmounted(stopRepairPolling);

/* 联网代理：画布助手的 web_search / fetch_url 走哪条线路。auto = 由后端读系统代理，
   direct = 不走代理，url = 自定义地址（存后端 settings.json，所有客户端共用）。
   老后端没有这个接口时 GET 404，这里静默降级成只读的「跟随系统」，不弹任何错。 */
const PROXY_MODES = [
    { value: 'auto', label: '跟随系统' },
    { value: 'direct', label: '直连' },
    { value: 'url', label: '自定义' },
];
const proxy = reactive({ mode: 'auto', proxy: '', detected: '', note: '', supported: false, saving: false });
const proxyUrl = ref('');
const proxyHint = computed(() => {
    if (!proxy.supported) return '当前后端未提供代理设置';
    if (proxy.mode !== 'auto') return '';
    return proxy.detected || '未检测到系统代理';
});
function applyProxy(d) {
    const v = d || {};
    const mode = String(v.mode || 'auto');
    proxy.mode = PROXY_MODES.some(m => m.value === mode) ? mode : 'auto';
    proxy.proxy = String(v.proxy || '');
    proxy.detected = String(v.detected || '');
    proxy.note = String(v.note || '');
    if (proxy.mode === 'url') proxyUrl.value = proxy.proxy;
}
async function refreshProxy() {
    try {
        const r = await fetch('/api/agent/web-proxy', { headers: { Accept: 'application/json' } });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        applyProxy(await r.json());
        proxy.supported = true;
    } catch (e) { proxy.supported = false; }
}
async function commitProxy(mode, url) {
    if (proxy.saving) return;
    const prevMode = proxy.mode;
    const prevUrl = proxy.proxy;
    proxy.saving = true;
    proxy.mode = mode;
    if (mode === 'url') proxyUrl.value = url;
    try {
        const r = await fetch('/api/agent/web-proxy', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(mode === 'url' ? { mode, proxy: url } : { mode }) });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error((d && (d.message || d.detail)) || '');
        applyProxy(d);
        proxy.supported = true;
        toast(mode === 'auto' ? '已改为跟随系统代理' : mode === 'direct' ? '已改为直连' : '已保存自定义代理', { icon: 'check' });
    } catch (e) {
        proxy.mode = prevMode;
        proxy.proxy = prevUrl;
        proxyUrl.value = prevUrl;
        toast('保存联网代理失败' + (e && e.message ? '：' + e.message : ''), { danger: true, icon: 'alert' });
    }
    proxy.saving = false;
}
function pickProxyMode(mode) {
    if (!proxy.supported || proxy.saving || mode === proxy.mode) return;
    if (mode !== 'url') { commitProxy(mode); return; }
    /* 切自定义先展开输入框：有已保存地址或检测到的系统代理就预填并直接落库，没有就等用户填完再 PUT */
    const seed = String(proxy.proxy || proxy.detected || '').trim();
    proxyUrl.value = seed;
    if (seed) commitProxy('url', seed);
    else proxy.mode = 'url';
}
function saveProxyUrl() {
    if (!proxy.supported || proxy.saving || proxy.mode !== 'url') return;
    const url = String(proxyUrl.value || '').trim();
    if (!url) { toast('请先填写代理地址', { danger: true, icon: 'alert' }); return; }
    if (url === proxy.proxy) return;
    commitProxy('url', url);
}

/* 网络：走系统代理 / 跳过 SSL 校验。存 settings.json、保存即生效；
   环境变量 NOVAI_USE_PROXY / NOVAI_SKIP_SSL_VERIFY 设了则以环境变量为准（界面开关置灰提示）。 */
const network = reactive({ use_system_proxy: false, skip_ssl_verify: false, proxy_source: 'default', ssl_source: 'default' });
async function refreshNetwork() {
    try {
        const r = await fetch('/api/settings/network');
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const d = (await r.json()) || {};
        network.use_system_proxy = Boolean(d.use_system_proxy);
        network.skip_ssl_verify = Boolean(d.skip_ssl_verify);
        network.proxy_source = String(d.proxy_source || 'default');
        network.ssl_source = String(d.ssl_source || 'default');
    } catch (e) { /* 接口不可用时保持默认 */ }
}
async function saveNetwork(key, value) {
    try {
        const r = await fetch('/api/settings/network', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [key]: value }) });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        toast('已保存网络设置', { icon: 'check' });
    } catch (e) { toast('保存网络设置失败', { danger: true, icon: 'alert' }); }
    refreshNetwork();
}

/* 云服务：网关地址。保存后后端会清掉旧令牌（避免 token 发到新服务器），必须重新登录。 */
const cloudSrvDraft = ref('');
const cloudSrvBusy = ref(false);
const cloudSrvSaved = ref('');
async function refreshCloudServer() {
    await loadCloudServer({ force: true });
    if (!cloudSrvDraft.value) cloudSrvDraft.value = cloudServer.baseUrl || cloudServer.defaultUrl;
}
async function saveCloudServerUrl() {
    if (cloudSrvBusy.value) return;
    const url = String(cloudSrvDraft.value || '').trim();
    if (!/^https?:\/\/[^\s]+$/i.test(url)) {
        toast('请填写 http:// 或 https:// 开头的完整地址', { danger: true, icon: 'alert' });
        return;
    }
    cloudSrvBusy.value = true;
    cloudSrvSaved.value = '';
    try {
        await saveCloudServer(url);
        cloudSrvDraft.value = cloudServer.baseUrl || url;
        cloudSrvSaved.value = '服务器地址已更新，请重新登录 Shotpad 账号';
        toast('服务器地址已更新，请重新登录 Shotpad 账号', { icon: 'check', duration: 6000 });
    } catch (e) {
        toast((e && e.message) || '保存服务器地址失败', { danger: true, icon: 'alert' });
    } finally {
        cloudSrvBusy.value = false;
    }
}
function useDefaultCloudServer() {
    cloudSrvDraft.value = cloudServer.defaultUrl || cloudServer.baseUrl || '';
    cloudSrvSaved.value = '';
}

/* 组件状态（轻量）：ffmpeg / 拆分大依赖的下载源与是否可用，插在「云服务」卡片里，不新增大卡片。 */
const components = reactive({ loaded: false, ffmpeg: null, deps: null });
async function refreshComponents() {
    try {
        const [ffmpeg, deps] = await Promise.all([
            fetch('/api/media/ffmpeg', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
            fetch('/api/split/deps', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        ]);
        components.ffmpeg = ffmpeg;
        components.deps = deps;
    } catch (_) {
        components.ffmpeg = null;
        components.deps = null;
    }
    components.loaded = true;
}
const ffmpegComponentText = computed(() => {
    if (!components.loaded) return '正在读取组件状态…';
    const ff = components.ffmpeg;
    if (!ff) return '读取不到状态（后端未响应）';
    const source = ff.base_url || ff.default_base_url || '';
    const sourceText = source ? '下载源：' + source + (ff.using_default ? '（默认）' : '') : '下载源：未配置';
    if (ff.installed) return '已安装' + (ff.version ? ' · v' + ff.version : '') + ' · ' + sourceText;
    return (ff.sources_ready ? '未安装（用到时下载' + (ff.total_mb ? '约 ' + ff.total_mb + ' MB' : '') + '）' : '未安装 · 下载源不可用') + ' · ' + sourceText;
});
const splitComponentText = computed(() => {
    if (!components.loaded) return '正在读取组件状态…';
    const deps = components.deps;
    if (!deps) return '读取不到状态（后端未响应）';
    // 已安装时也要能看出体积/版本；PyPI 回退分支 base_url 为空，不能再说「未配置」
    const source = deps.source === 'pypi' ? 'PyPI' : '默认镜像';
    const wheels = Array.isArray(deps.wheels) ? deps.wheels : [];
    const versions = Array.from(new Set(wheels.map((item) => String(item && item.version || '').trim()).filter(Boolean)));
    const versionText = versions.length
        ? ' · 版本 ' + versions.slice(0, 2).join(' / ') + (versions.length > 2 ? ' 等' : '')
        : '';
    if (!deps.missing || !deps.missing.length) {
        const sizeText = deps.total_mb ? ' · 约 ' + deps.total_mb + ' MB' : '';
        return '已安装' + sizeText + versionText + ' · 下载源：' + source;
    }
    return '缺 ' + deps.missing.length + ' 项' + (deps.total_mb ? '（约 ' + deps.total_mb + ' MB）' : '')
        + ' · 用到时下载 · 下载源：' + source;
});

const SOURCES = [{ value: 'github', label: 'GitHub' }, { value: 'gitee', label: 'Gitee' }, { value: 'modelscope', label: '国内镜像' }];

/* 「自带 Key · 拆分图层」并入通用页：旧的 open-settings tab:'own-key' 深链接落到通用后，
   把这一段滚到眼前并给一次短暂软底高亮（不画描边）。读一次就清掉标记，正常打开设置不再重复高亮。 */
const ownKeyAnchor = ref(null);
const ownKeyFocus = ref(false);
let ownKeyFocusTimer = 0;
let ownKeyScrollTimer = 0;
function scrollOwnKeyIntoView() {
    const el = ownKeyAnchor.value;
    if (el) el.scrollIntoView({ block: 'end', behavior: 'smooth' });
}
function revealOwnKeySection() {
    if (!state.settingsOpen || state.settingsTab !== 'general' || state.settingsFocus !== 'own-key') return;
    state.settingsFocus = '';
    nextTick(() => {
        scrollOwnKeyIntoView();
        ownKeyFocus.value = true;
        clearTimeout(ownKeyFocusTimer);
        ownKeyFocusTimer = setTimeout(() => { ownKeyFocus.value = false; }, 2600);
        // 通用页其它卡片的数据是异步回填的，会把这一段往下推；等一拍再对一次底
        clearTimeout(ownKeyScrollTimer);
        ownKeyScrollTimer = setTimeout(scrollOwnKeyIntoView, 650);
    });
}
watch(() => [state.settingsOpen, state.settingsTab, state.settingsFocusSeq], revealOwnKeySection, { immediate: true });
onUnmounted(() => { clearTimeout(ownKeyFocusTimer); clearTimeout(ownKeyScrollTimer); });

onMounted(() => {
    load();
    loadLocation();
    refreshStorage();
    refreshWebAccess();
    refreshProxy();
    refreshNetwork();
    refreshAsr();
    refreshModelRoute();
    refreshEngineState();
    loadPromptOptimize();
    refreshPromptOptimize();
    refreshCloudServer();
    refreshComponents();
    const a = pyApi();
    if (a && a.get_data_dir) a.get_data_dir().then(p => { if (p) dataDir.value = p; }).catch(() => {});
});
</script>

<template>
    <div>
        <SetCard title="窗口行为" desc="控制窗口关闭与启动时的行为。">
            <SetRow label="关闭时最小化到系统托盘" desc="点击关闭按钮后隐藏到托盘而非退出"><NvSwitch :model-value="g.closeToTray" label="关闭时最小化到系统托盘" @update:model-value="save('closeToTray', $event)" /></SetRow>
            <SetRow label="显示系统托盘图标" desc="在任务栏托盘区显示 Shotpad 图标"><NvSwitch :model-value="g.showTray" label="显示系统托盘图标" @update:model-value="save('showTray', $event)" /></SetRow>
        </SetCard>
        <SetCard title="启动" desc="控制软件启动时的行为。">
            <SetRow label="开机自启动" desc="系统启动时自动运行 Shotpad"><NvSwitch :model-value="g.autoStart" label="开机自启动" @update:model-value="save('autoStart', $event)" /></SetRow>
            <SetRow label="恢复上次窗口状态" desc="启动时恢复上次关闭时的窗口大小和位置"><NvSwitch :model-value="g.restoreWindow" label="恢复上次窗口状态" @update:model-value="save('restoreWindow', $event)" /></SetRow>
        </SetCard>
        <SetCard title="存储位置" desc="数据库、画布、素材库、生成文件都放在这个目录下；换盘时整份搬过去，旧目录保留。">
            <SetRow label="当前数据目录" :desc="loc.error || (loc.info && loc.info.warning) || '位置设置写在系统用户配置目录里，不在数据目录内，所以搬走数据后重启还能找回它'" stack>
                <div class="path-row wide">
                    <span class="path">{{ (loc.info && loc.info.data_root) || dataDir }}</span>
                    <span class="loc-badge" :class="loc.info && loc.info.data_root_source">{{ locSourceLabel }}</span>
                    <button type="button" class="nv-btn sm ghost" @click="openDataFolder"><NvIcon name="folder" />打开</button>
                </div>
            </SetRow>
            <SetRow v-if="loc.info && loc.info.restart_required" label="等待重启" desc="设置已保存，重启 Shotpad 后才会切过去；旧位置的数据一个都没删，随时可以回滚">
                <span class="loc-note">{{ loc.info.configured_data_root || '默认位置' }}</span>
            </SetRow>
            <SetRow label="会一起迁移的内容" :desc="'共 ' + locTotal.files + ' 个文件 · ' + formatBytes(locTotal.bytes)" stack>
                <div class="loc-items">
                    <span v-for="item in locItems" :key="item.name" class="loc-chip">{{ item.name }} <i>{{ item.files }}</i></span>
                </div>
            </SetRow>
            <SetRow label="新位置" desc="选一个空文件夹，或已有 Shotpad 数据的文件夹；先检查再迁移（迁移期间请别同时生成或编辑），失败不会丢数据" stack>
                <div class="loc-form">
                    <label class="nv-field loc-input"><input v-model="locTarget" type="text" placeholder="例如 D:\NOVAI 或 /Volumes/Data/NOVAI" aria-label="新的存储位置" autocomplete="off" spellcheck="false" @input="locPlan = null"></label>
                    <button type="button" class="nv-btn sm ghost" :disabled="locBusy" @click="pickLocationFolder"><NvIcon name="folder" />浏览</button>
                    <button type="button" class="nv-btn sm" :disabled="locBusy" @click="checkLocation">检查</button>
                </div>
                <p v-if="locPlan" class="loc-plan">{{ locPlanText }}</p>
                <div v-if="locPlan" class="loc-actions">
                    <button type="button" class="nv-btn sm primary" :disabled="locBusy" @click="applyLocation(locPlan.target)">确认{{ locPlan.action === 'adopt' ? '切换' : '迁移' }}</button>
                    <button type="button" class="nv-btn sm ghost" :disabled="locBusy" @click="locPlan = null">取消</button>
                </div>
                <p v-if="locStatus" class="loc-plan busy"><span class="spin sm"></span>{{ locStatus }}</p>
                <p v-if="locDone" class="loc-plan done">{{ locDone }}</p>
            </SetRow>
            <SetRow label="维护" desc="回滚只改设置：旧位置的数据从来没删；恢复默认同理，不会搬动文件">
                <button v-if="loc.info && loc.info.can_rollback" type="button" class="nv-btn sm ghost" :disabled="locBusy" @click="rollbackLocation"><NvIcon name="refresh" />回滚到上次位置</button>
                <button type="button" class="nv-btn sm ghost" :disabled="locBusy" @click="resetLocation"><NvIcon name="refresh" />恢复默认</button>
            </SetRow>
        </SetCard>
        <SetCard title="存储与缓存" desc="预览缓存占用、历史上限与生成文件的存放位置。">
            <SetRow label="预览缓存" :desc="previewText">
                <button type="button" class="nv-btn sm ghost" :disabled="!storage || pruning" title="按下面的上限清理预览缓存" @click="prune"><span v-if="pruning" class="spin sm"></span><NvIcon v-else name="trash" />立即清理</button>
            </SetRow>
            <SetRow label="缓存上限" desc="超过上限时自动清理最旧的预览文件">
                <NvPills v-if="filePills.length" :model-value="storage?.preview_cache?.limit_files" :options="filePills" label="预览缓存文件数上限" @update:model-value="v => putStorage({ preview_limit_files: v }, '已保存：预览缓存上限 ' + v + ' 个文件')" />
                <span v-else class="muted">—</span>
            </SetRow>
            <SetRow label="画布版本保留" desc="每个画布最多保留多少个历史版本快照，超出自动删最旧的">
                <NvPills v-if="versionPills.length" :model-value="storage?.canvas_versions?.limit" :options="versionPills" label="画布版本保留数量" @update:model-value="v => putStorage({ canvas_version_limit: v }, '已保存：每个画布保留 ' + v + ' 个版本')" />
                <span v-else class="muted">—</span>
            </SetRow>
            <SetRow label="生成文件目录" desc="生成的图片、视频保存位置；自定义路径在「API 设置 → 存储设置」里修改" stack>
                <div class="path-row wide"><span class="path">{{ outputDir }}</span>
                    <button type="button" class="nv-btn sm ghost" :disabled="!storage" @click="openOutput"><NvIcon name="folder" />打开</button>
                    <button type="button" class="nv-btn sm ghost" :disabled="!storage" @click="resetOutput"><NvIcon name="refresh" />恢复默认</button>
                </div>
            </SetRow>
        </SetCard>
        <SetCard title="画布助手 · 模型" desc="自动选模型按任务复杂度在便宜模型和强模型之间挑；关着时用当前默认模型。">
            <SetRow label="自动选模型" desc="按任务复杂度在便宜模型和强模型之间自动选，默认关；关着时用当前默认模型">
                <span v-if="routeHint" class="muted">{{ routeHint }}</span>
                <NvSwitch v-else :model-value="route.auto" :disabled="routeSaving" label="自动选模型" @update:model-value="toggleAutoRoute" />
            </SetRow>
            <SetRow label="强模型" desc="自动判定任务复杂时用它；不指定就用默认模型，自动关着也能先选好">
                <span class="asr-sel">
                    <select :value="route.strong" :disabled="!route.ready || routeSaving" aria-label="强模型" @change="pickStrongModel($event.target.value)">
                        <option value="">不指定（用默认模型）</option>
                        <option v-for="m in routeModels" :key="m.id" :value="m.id">{{ m.model }}{{ m.provider ? ' · ' + m.provider : '' }}</option>
                    </select>
                    <NvIcon name="chev" />
                </span>
            </SetRow>
            <p v-if="engineState" class="engine-state" data-engine-state>
                <span>引擎：{{ engineState.label }}</span>
                <span v-if="engineState.reason"> · {{ engineState.reason }}</span>
            </p>
        </SetCard>
        <SetCard v-if="engineState && engineState.needsComponent" title="助手组件未就绪" desc="新版助手需要一份独立的运行组件；可以在这里安装或修复，完成后自动启用，不用重启。">
            <SetRow label="当前状态" :desc="repairStateText">
                <span class="asr-badge" :class="repairView.installed ? 'user' : 'env'" data-engine-component-state>
                    {{ repairView.installed ? '已安装' : '未安装' }}
                </span>
            </SetRow>
            <SetRow v-if="repairView.lastFailed" label="上次安装" :desc="'没有完成：' + repairView.lastReason + '；可以再试一次'">
                <span class="muted">失败</span>
            </SetRow>
            <SetRow label="安装" desc="会下载并校验助手组件；安装期间旧版助手照常可用">
                <button type="button" class="nv-btn sm primary" :disabled="repair.installing || repairView.running" data-engine-component-install @click="installComponent">
                    <span v-if="repair.installing || repairView.running" class="spin sm"></span>
                    <NvIcon v-else name="download" />
                    {{ repair.installing ? '正在安装…' : repairLabel }}
                </button>
            </SetRow>
            <p v-if="repair.hint" class="engine-repair-note" data-engine-component-hint>{{ repair.hint }}</p>
            <p v-if="repair.error" class="engine-repair-note error" data-engine-component-error role="alert">{{ repair.error }}</p>
            <p v-if="repair.done" class="engine-repair-note done" data-engine-component-done>{{ repair.done }}</p>
        </SetCard>
        <SetCard title="画布助手联网" desc="默认关闭。开启后仅允许搜索公开网页和读取网页正文，不允许访问内网或执行代码。">
            <SetRow label="允许联网搜索" desc="开启后画布助手可使用 web_search 和 fetch_url；MCP 与生成接口不受影响">
                <NvSwitch :model-value="webAccess" label="允许画布助手联网搜索" @update:model-value="saveWebAccess" />
            </SetRow>
            <SetRow label="联网代理" desc="被墙的站点（Pinterest / Instagram 等）需要走代理；跟随系统会自动读 macOS / Windows 的系统代理设置">
                <NvPills :model-value="proxy.mode" :options="PROXY_MODES" label="联网代理" :disabled="!proxy.supported || proxy.saving" @update:model-value="pickProxyMode" />
                <span v-if="proxyHint" class="wp-hint" :title="proxy.note || proxyHint">{{ proxyHint }}</span>
            </SetRow>
            <SetRow v-if="proxy.mode === 'url'" label="代理地址" desc="形如 http://127.0.0.1:7897；只对画布助手的联网请求生效">
                <label class="nv-field wp-url">
                    <input v-model="proxyUrl" type="text" placeholder="http://127.0.0.1:7897" aria-label="联网代理地址" autocomplete="off" spellcheck="false" @blur="saveProxyUrl" @keydown.enter.prevent="saveProxyUrl" />
                </label>
                <button type="button" class="nv-btn sm ghost" :disabled="proxy.saving" @click="saveProxyUrl">保存</button>
            </SetRow>
        </SetCard>
        <SetCard title="网络" desc="接口请求的网络行为，保存后立即生效；设了对应环境变量时以环境变量为准。">
            <SetRow label="走系统代理" :desc="network.proxy_source === 'env' ? '当前由环境变量 NOVAI_USE_PROXY 覆盖，此开关暂不生效' : '开启后接口请求使用系统代理（VPN/Clash 用户按线路需要开关）'">
                <NvSwitch :model-value="network.use_system_proxy" label="走系统代理" @update:model-value="v => saveNetwork('use_system_proxy', v)" />
            </SetRow>
            <SetRow label="跳过 SSL 校验" :desc="network.ssl_source === 'env' ? '当前由环境变量 NOVAI_SKIP_SSL_VERIFY 覆盖，此开关暂不生效' : '代理做 HTTPS 中间人导致证书校验失败时再开；日常保持关闭'">
                <NvSwitch :model-value="network.skip_ssl_verify" label="跳过 SSL 校验" @update:model-value="v => saveNetwork('skip_ssl_verify', v)" />
            </SetRow>
        </SetCard>
        <SetCard title="云服务" desc="登录 Shotpad 账号、积分充值背后的服务器地址。默认官方地址；自定义服务器仅填你自己信任的地址。">
            <SetRow label="服务器地址" :desc="cloudServer.envOverride ? '当前由环境变量 NOVAI_CLOUD_BASE_URL 指定，这里的修改会被环境变量覆盖' : '默认 ' + cloudServer.defaultUrl + '；修改后旧登录令牌会被清掉'">
                <label class="nv-field cs-url"><input v-model="cloudSrvDraft" type="text" placeholder="https://你的服务器地址" aria-label="云服务器地址" autocomplete="off" spellcheck="false" /></label>
                <button type="button" class="nv-btn sm ghost" :disabled="cloudSrvBusy" @click="useDefaultCloudServer">恢复默认</button>
                <button type="button" class="nv-btn sm" :disabled="cloudSrvBusy" @click="saveCloudServerUrl">{{ cloudSrvBusy ? '保存中…' : '保存' }}</button>
            </SetRow>
            <SetRow label="当前生效" desc="保存新地址后需要重新登录 Shotpad 账号">
                <span class="cs-badge" :class="{ custom: cloudServer.custom }"><NvIcon name="cloud" />{{ cloudServer.baseUrl || '—' }}</span>
            </SetRow>
            <SetRow label="视频组件 ffmpeg" :desc="ffmpegComponentText">
                <button type="button" class="nv-btn sm ghost" @click="refreshComponents">刷新</button>
            </SetRow>
            <SetRow label="拆分组件" :desc="splitComponentText" />
            <p v-if="cloudSrvSaved" class="cs-note">{{ cloudSrvSaved }}</p>
        </SetCard>
        <SetCard title="语音转写（口播 / 语音输入）" desc="视频口播和画布助手的语音输入都用这里的平台与模型把录音转成文字；未选择时跟随画布助手模型。">
            <SetRow label="转写平台" desc="只列出已配置且含对话模型的平台">
                <span class="asr-sel">
                    <select :value="asr.provider" :disabled="!asrReady || asrSaving" aria-label="语音转写平台" @change="pickAsrPlatform($event.target.value)">
                        <option value="">不启用</option>
                        <option v-for="p in asrPlatforms" :key="p.id" :value="p.id">{{ p.name }}</option>
                    </select>
                    <NvIcon name="chev" />
                </span>
            </SetRow>
            <SetRow label="转写模型" desc="该平台的对话模型；换平台时自动切到第一个可用模型">
                <span class="asr-sel">
                    <select :value="asr.model" :disabled="!asr.provider || !asrReady || asrSaving" aria-label="语音转写模型" @change="pickAsrModel($event.target.value)">
                        <option value="" disabled>请选择模型</option>
                        <option v-for="m in asrModelOptions" :key="m" :value="m">{{ m }}</option>
                    </select>
                    <NvIcon name="chev" />
                </span>
            </SetRow>
            <SetRow label="当前生效" :desc="asrSource.text">
                <span class="asr-badge" :class="asr.source">{{ asrSource.label }}</span>
            </SetRow>
        </SetCard>
        <SetCard title="提示词优化" desc="图片/视频节点上的「优化提示词」用哪个平台与模型；选「自动」则跟随当前可用的第一个平台。">
            <SetRow label="优化平台" desc="只列出已启用且含对话模型的平台">
                <span class="asr-sel">
                    <select :value="promptOptimize.provider" aria-label="提示词优化平台" @change="pickPromptOptimizePlatform($event.target.value)">
                        <option value="">自动</option>
                        <option v-for="p in promptOptimizePlatforms" :key="p.id" :value="p.id">{{ p.name }}</option>
                    </select>
                    <NvIcon name="chev" />
                </span>
            </SetRow>
            <SetRow label="优化模型" desc="该平台的对话模型；换平台时自动切到第一个可用模型">
                <span class="asr-sel">
                    <select :value="promptOptimize.model" :disabled="!promptOptimize.provider" aria-label="提示词优化模型" @change="pickPromptOptimizeModel($event.target.value)">
                        <option value="" disabled>请选择模型</option>
                        <option v-for="m in promptOptimizeModelOptions" :key="m" :value="m">{{ m }}</option>
                    </select>
                    <NvIcon name="chev" />
                </span>
            </SetRow>
            <SetRow label="当前生效" :desc="promptOptimizeStatusText">
                <span class="opt-badge" :class="promptOptimizeStatus.cls">{{ promptOptimizeStatus.label }}</span>
            </SetRow>
        </SetCard>
        <SetCard title="更新" desc="启动时是否检查新版本，以及从哪个源下载更新。">
            <SetRow label="启动时自动检查更新" desc="关闭后启动不再自动检查；「关于」里的手动检查不受影响"><NvSwitch :model-value="g.autoCheckUpdate" label="启动时自动检查更新" @update:model-value="save('autoCheckUpdate', $event)" /></SetRow>
            <SetRow label="更新源" desc="与更新弹窗里的来源选择保持同步"><NvPills :model-value="upd.source" :options="SOURCES" label="更新源" @update:model-value="setSource" /></SetRow>
        </SetCard>
        <div id="settings-own-key" ref="ownKeyAnchor" class="ownkey-anchor" :class="{ 'is-focus': ownKeyFocus }">
            <SplitOwnKeyPanel />
        </div>
    </div>
</template>

<style scoped>
.path-row { display: flex; align-items: center; gap: 8px; padding: 12px 0; }
.path-row.wide { padding: 0; width: 100%; }
.path { flex: 1; min-width: 0; height: 32px; padding: 0 12px; border-radius: var(--radius-md); background: var(--solid); display: flex; align-items: center; font: 400 12px/1 var(--font-mono); color: var(--ink-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.muted { color: var(--ink-4); font-size: 12px; }
.engine-state { margin: 10px 0 0; padding: 0 2px; color: var(--ink-3); font: 400 11.5px/1.6 var(--font-sans); }
.engine-repair-note { margin: 10px 0 0; padding: 0 2px; color: var(--ink-3); font: 400 11.5px/1.6 var(--font-sans); word-break: break-word; }
.engine-repair-note.error { color: var(--danger); }
.engine-repair-note.done { color: var(--ink-2); }
.loc-badge { flex: none; display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 10px; border-radius: 8px; background: var(--solid); font: 400 11.5px/1 var(--font-sans); color: var(--ink-2); }
.loc-badge::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: var(--ink-4); }
.loc-badge.config::before { background: var(--accent); }
.loc-badge.env::before { background: var(--danger); }
.loc-note { font: 400 11.5px/1.4 var(--font-mono); color: var(--ink-2); word-break: break-all; }
.loc-items { display: flex; flex-wrap: wrap; gap: 8px; padding: 2px 0; }
.loc-chip { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 12px; border-radius: 9px; background: var(--solid); font: 400 12px/1 var(--font-mono); color: var(--ink-2); }
.loc-chip i { font-style: normal; color: var(--ink-4); }
.loc-form { display: flex; align-items: center; gap: 8px; width: 100%; }
.loc-input { flex: 1; min-width: 0; }
.loc-plan { margin: 10px 0 0; font: 400 11.5px/1.6 var(--font-sans); color: var(--ink-3); word-break: break-all; }
.loc-plan.done { color: var(--ink-2); }
.loc-plan.busy { display: inline-flex; align-items: center; gap: 8px; color: var(--ink-2); }
.loc-actions { display: flex; gap: 8px; margin-top: 10px; }
.wp-hint { max-width: 220px; font: 400 11.5px/1.3 var(--font-mono); color: var(--ink-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wp-url { width: 240px; }
.spin.sm { width: 12px; height: 12px; }
.asr-sel { position: relative; display: inline-flex; align-items: center; min-width: 200px; }
.asr-sel select { width: 100%; height: 32px; padding: 0 26px 0 12px; border: 0; outline: 0; border-radius: var(--radius-md); background: var(--solid); appearance: none; -webkit-appearance: none; font: 400 12.5px/32px var(--font-sans); color: var(--ink); cursor: pointer; text-overflow: ellipsis; transition: background var(--duration-fast) var(--ease-out); }
.asr-sel select:hover:not(:disabled), .asr-sel select:focus-visible { background: var(--fill-2); }
.asr-sel select:disabled { color: var(--ink-4); cursor: default; }
.asr-sel .nv-i { position: absolute; right: 9px; width: 12px; height: 12px; color: var(--ink-3); pointer-events: none; }
.asr-badge, .opt-badge { display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 10px; border-radius: 8px; background: var(--solid); font: 400 11.5px/1 var(--font-sans); color: var(--ink-2); }
.asr-badge::before, .opt-badge::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: var(--ink-4); }
.asr-badge.user::before { background: var(--accent); }
.asr-badge.env::before { background: var(--danger); }
.asr-badge.config::before { background: var(--ink-3); }
.opt-badge.manual::before { background: var(--accent); }
/* 云服务：地址输入 + 当前生效徽标；只用留白与磨砂底，不画描边 */
.cs-url { width: 260px; }
.cs-url input { font-family: var(--font-mono); font-size: 12px; }
.cs-badge { display: inline-flex; align-items: center; gap: 6px; max-width: 320px; height: 28px; padding: 0 12px; border-radius: 9px; background: var(--solid); font: 400 11.5px/1 var(--font-mono); color: var(--ink-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cs-badge .nv-i { width: 13px; height: 13px; color: var(--ink-3); flex: none; }
.cs-badge.custom .nv-i { color: var(--accent); }
.cs-note { margin: 10px 0 0; padding: 0 2px; color: var(--ink-2); font: 400 11.5px/1.6 var(--font-sans); }
/* 自带 Key 段：外层只做锚点与深链接落地的一次软底高亮，不画描边 */
.ownkey-anchor { margin: 28px -10px 0; padding: 10px; border-radius: 18px; scroll-margin: 8px; transition: background 360ms var(--ease-out); }
.ownkey-anchor.is-focus { background: var(--fill-2); }
@media (prefers-reduced-motion: reduce) { .ownkey-anchor { transition: none; } }
</style>
