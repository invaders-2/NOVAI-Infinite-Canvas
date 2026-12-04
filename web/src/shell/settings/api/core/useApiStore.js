// API 设置的状态与动作（对应旧 api-settings.js 的 providers / selectedId / 表单输入框 / renderEditor / syncEditor / saveProviders …）。
// 旧代码把表单输入框当作「草稿」，保存或切换平台时 syncEditor 写回 provider 对象；这里用 form 对象保留同样的语义。
import { reactive, computed, watch } from 'vue';
import { toast, t } from '../../../../lib/store.js';
import { broadcast } from '../../../../lib/bridge.js';
import {
    API_PROTOCOLS, BUILTIN_IDS, CLI_PROVIDER_PRESETS, FIXED_PROTOCOL_PROVIDER_IDS,
    modelListKey,
} from './constants.js';
import {
    unique, normalizeId, deriveIdFromName, normalizeMaxConcurrency, normalizeUseProxy, normalizeImageRequestMode, normalizeImageEditRoute,
    isCliProtocol, isFixedProvider, applyCliProtocolDefaults,
    applyJimengModels, modelDisplayName, modelStillUsed,
} from './helpers.js';
import { installNetwork } from './apiNetwork.js';
import { installProtocolUpdates } from './protocolUpdates.js';
import { refreshSizePolicy } from './sizePolicySync.js';

// 与旧 broadcastStudioApiChange 一致：BroadcastChannel + 外壳转发给所有旧页面 iframe
export function broadcastStudioApiChange(type = 'providers-changed') {
    const message = { type, updated_at: Date.now() };
    try { new BroadcastChannel('studio-api').postMessage(message); } catch (e) {}
    try { broadcast(message); } catch (e) {}
}

const ORDER = ['comfly'];
export function providerGroupOf(item) { return isFixedProvider(item) ? 'builtin' : isCliProtocol(item.protocol) ? 'cli' : 'custom'; }

export function createApiStore() {
    const S = reactive({
        providers: [],
        selectedId: '',
        loaded: false,
        loadFailed: false,
        view: 'provider',          // provider | storage
        form: { name: '', base: '', protocol: 'openai', imageMode: 'openai', maxConc: 0, useProxy: 'auto', key: '' },
        keyRevealed: false,
        verify: null,              // { state, loading, blocks:[{tone,text}], raw:{code,json} }
        connResults: {},           // { [providerId]: { state, ms, count, protocol, text } }
        testing: false,
        fetching: false,
        saving: false,
        fetched: { all: [], suggestion: null, names: {} },
        pickerReady: false,
        pickerOpen: false,
        fetchHint: null,           // { kind:'ok'|'error', text }
        modelGroup: 'all',
        modelSearch: '',
        switcherOpen: false,
        stuck: false,              // 内容滚动后页头吸顶样式
        cliFlash: 0,               // 「新增平台 → 本机 CLI」时闪一下 CLI 快捷按钮
        focusName: 0,              // 新建平台后聚焦平台名称输入框
        dirty: false,
        childDirty: false,
        confirm: null,             // { title, desc, ok, danger, resolve }
        protocolUpdates: { items: [], loaded: false, loading: false, failed: false, error: '' },  // 配置/协议可更新的真值源（GET /api/providers/protocol-updates）
        updateDlg: '',             // 正在查看「配置/协议可更新」弹窗的平台 id
    });

    /* ── 选中平台 / 派生状态 ── */
    const visibleProviders = () => S.providers || [];
    const provider = () => visibleProviders().find(p => p.id === S.selectedId) || visibleProviders()[0] || S.providers[0] || null;
    const item = computed(() => provider());
    function sortedProviders() {
        return [...visibleProviders()].sort((a, b) => {
            const ai = ORDER.indexOf(a.id), bi = ORDER.indexOf(b.id);
            if (ai === -1 && bi === -1) return 0;
            if (ai === -1) return 1;
            if (bi === -1) return -1;
            return ai - bi;
        });
    }
    const protocolNow = computed(() => String(S.form.protocol || (item.value && item.value.protocol) || '').toLowerCase());
    const flags = computed(() => {
        const it = item.value;
        const p = protocolNow.value;
        const isCli = isCliProtocol(p);
        const id = it && it.id;
        return {
            isCli,
            isJimeng: p === 'jimeng',
            isCodex: p === 'codex',
            isGeminiCli: p === 'gemini-cli',
            protocolLocked: !!it && FIXED_PROTOCOL_PROVIDER_IDS.has(id),
            protocolTitle: it && FIXED_PROTOCOL_PROVIDER_IDS.has(id) ? '内置平台使用固定协议' : '',
            imageModeLocked: isCli,
            imageModeTitle: '',
            showKeyTile: !isCli,
            deletable: !!it && !isFixedProvider(it),
        };
    });

    /* ── 确认弹窗（替代旧 confirm()） ── */
    function ask(opts) { return new Promise(resolve => { S.confirm = { ok: '确认', danger: true, ...opts, resolve }; }); }
    function answer(v) { const c = S.confirm; S.confirm = null; if (c) c.resolve(!!v); }

    /* ── 未保存标记（旧 providersFormSignature：平台数据 + 表单输入） ── */
    let cleanSig = '';
    let dirtyTimer = 0;
    const signature = () => { try { return JSON.stringify(S.providers) + '|' + JSON.stringify(S.form); } catch (e) { return ''; } };
    function markClean() { cleanSig = signature(); S.dirty = false; S.childDirty = false; }
    watch(() => signature(), () => {
        clearTimeout(dirtyTimer);
        dirtyTimer = setTimeout(() => { if (cleanSig) S.dirty = signature() !== cleanSig; }, 180);
    });

    /* ── renderEditor：把当前平台写进表单，并补协议默认值 ── */
    function loadForm() {
        const it = provider();
        if (!it) return;
        const f = S.form;
        f.name = it.name || '';
        f.base = it.base_url || '';
        f.protocol = it.protocol || 'openai';
        f.maxConc = normalizeMaxConcurrency(it.max_concurrency);
        f.useProxy = normalizeUseProxy(it.use_proxy);
        f.imageMode = normalizeImageRequestMode(it.image_request_mode);
        f.key = '';
        S.keyRevealed = false;
        S.verify = null;
        const p = String(f.protocol || '').toLowerCase();
        if (p === 'jimeng') { it.base_url = ''; it.protocol = 'jimeng'; applyJimengModels(it); }
        if (p === 'codex') applyCliProtocolDefaults(it, 'codex');
        if (p === 'gemini-cli') applyCliProtocolDefaults(it, 'gemini-cli');
    }

    /* ── syncEditor：表单写回当前平台 ── */
    function syncEditor() {
        const it = provider();
        if (!it) return;
        const f = S.form;
        const oldId = it.id;
        it.id = BUILTIN_IDS.has(it.id) ? it.id : deriveIdFromName(f.name, it.id, S.providers);
        if (oldId !== it.id) S.selectedId = it.id;
        it.name = f.name.trim() || it.id;
        const proto = f.protocol || 'openai';
        it.base_url = isCliProtocol(proto) ? '' : f.base.trim();
        it.protocol = proto;
        const fixedMode = isCliProtocol(proto);
        it.image_request_mode = normalizeImageRequestMode(fixedMode ? 'openai' : (f.imageMode || it.image_request_mode));
        it.image_edit_route = normalizeImageEditRoute(fixedMode ? 'general' : it.image_edit_route);
        it.image_generation_endpoint = '';
        it.image_edit_endpoint = '';
        it.max_concurrency = normalizeMaxConcurrency(f.maxConc);
        it.use_proxy = normalizeUseProxy(f.useProxy);
        const key = f.key.trim();
        if (key) it.api_key = key;
    }

    /* ── 协议 / 图片接口 / 并发 / 代理 ── */
    function setProtocol(value) {
        const it = provider();
        if (!it) return;
        S.form.protocol = value;
        const v = String(value || 'openai').toLowerCase();
        it.protocol = API_PROTOCOLS.includes(v) ? v : 'openai';
        if (isCliProtocol(it.protocol)) it.base_url = '';
        applyCliProtocolDefaults(it, it.protocol);
        // 协议会改变整个表单（CLI 面板、默认模型、Key 占位）：重载表单，但保留已输入的 Key / 名称 / 地址
        const keep = { key: S.form.key, name: S.form.name, base: S.form.base };
        loadForm();
        Object.assign(S.form, { key: keep.key, name: keep.name });
        if (!isCliProtocol(it.protocol)) S.form.base = keep.base;
    }
    function setImageMode(value) {
        const it = provider();
        if (!it) return;
        S.form.imageMode = normalizeImageRequestMode(value);
        it.image_request_mode = S.form.imageMode;
    }
    function setMaxConc(n) { S.form.maxConc = normalizeMaxConcurrency(n); const it = provider(); if (it) it.max_concurrency = S.form.maxConc; }
    function setUseProxy(v) { S.form.useProxy = normalizeUseProxy(v); const it = provider(); if (it) it.use_proxy = S.form.useProxy; }

    /* ── 载入 / 保存 ── */
    async function load() {
        // 更新清单与平台列表并行拉取；更新接口未就绪/失败都不阻断设置页（loadProtocolUpdates 内静默降级）
        if (typeof api.loadProtocolUpdates === 'function') api.loadProtocolUpdates();
        try {
            const data = await fetch('/api/providers').then(r => r.json());
            S.providers = data.providers || [];
            syncOverridesBaseline(S.providers);
            S.selectedId = (sortedProviders()[0] || {}).id || '';
            loadForm();
            S.loaded = true; S.loadFailed = false;
            markClean();
        } catch (e) {
            S.loadFailed = true;
            toast(t('api.loadFailed', 'API 平台加载失败'), { danger: true, icon: 'alert' });
        }
    }
    // CLI 子面板 emit changed：重新拉取平台列表，保持当前选中
    async function reload() {
        try {
            const data = await fetch('/api/providers').then(r => r.json());
            const keep = S.selectedId;
            S.providers = data.providers || [];
            syncOverridesBaseline(S.providers);
            S.selectedId = S.providers.some(p => p.id === keep) ? keep : ((sortedProviders()[0] || {}).id || '');
            const view = S.view;
            loadForm();
            S.view = view;
            markClean();
        } catch (e) { toast(t('api.loadFailed', 'API 平台加载失败'), { danger: true, icon: 'alert' }); }
    }
    function payloadOf(p) {
        return {
            id: p.id,
            name: p.name,
            base_url: p.base_url,
            protocol: p.protocol || 'openai',
            image_request_mode: p.image_request_mode || 'openai',
            image_edit_route: p.image_edit_route || 'general',
            image_generation_endpoint: p.image_generation_endpoint || '',
            image_edit_endpoint: p.image_edit_endpoint || '',
            max_concurrency: normalizeMaxConcurrency(p.max_concurrency),
            use_proxy: normalizeUseProxy(p.use_proxy),
            enabled: p.enabled !== false,
            // 旧页面固定发 false（会清掉首选）；现在补了「设为首选」入口，按真实标记发送，后端保证最多一个
            primary: p.primary === true,
            image_models: p.image_models || [],
            chat_models: p.chat_models || [],
            video_models: p.video_models || [],
            audio_models: p.audio_models || [],
            model_names: (p.model_names && typeof p.model_names === 'object') ? p.model_names : {},
            model_protocols: (p.model_protocols && typeof p.model_protocols === 'object') ? p.model_protocols : {},
            // 能力覆盖：设置页的 SizeOverridesCard 里可视化编辑，保存时原样带回（字段与合并规则见 SIZE_OVERRIDES.md）
            size_overrides: (p.size_overrides && typeof p.size_overrides === 'object') ? p.size_overrides : {},
            api_key: p.api_key || undefined,
            clear_key: p._clearKey === true,
        };
    }
    // 能力覆盖（size_overrides）没变就不用多打一次 /api/ai/size-policy：
    // 基线是「后端此刻存的」那一份，保存后跟它比才知道这次保存有没有改到覆盖
    let overridesOnServer = '';
    function overridesSnapshot(list) {
        try { return JSON.stringify((list || []).map(p => [p.id, p.size_overrides || {}])); } catch (e) { return ''; }
    }
    function syncOverridesBaseline(list) { overridesOnServer = overridesSnapshot(list); }
    function normalizeBeforeSave(p) {
        p.id = normalizeId(p.id);
        p.protocol = API_PROTOCOLS.includes(String(p.protocol || '').toLowerCase()) ? String(p.protocol).toLowerCase() : 'openai';
        const cli = isCliProtocol(p.protocol);
        p.image_request_mode = normalizeImageRequestMode(cli ? 'openai' : p.image_request_mode);
        p.image_edit_route = normalizeImageEditRoute(cli ? 'general' : p.image_edit_route);
        if (cli) applyCliProtocolDefaults(p, p.protocol);
        p.image_generation_endpoint = '';
        p.image_edit_endpoint = '';
        p.image_models = unique(p.image_models || []);
        p.chat_models = unique(p.chat_models || []);
        p.video_models = unique(p.video_models || []);
        p.audio_models = unique(p.audio_models || []);
        const src = (p.model_names && typeof p.model_names === 'object') ? p.model_names : {};
        const names = {};
        [...p.image_models, ...p.chat_models, ...p.video_models, ...p.audio_models].forEach(m => {
            const raw = String(m || '').trim();
            const label = String(src[raw] || modelDisplayName(raw, p, S.fetched.names) || '').trim();
            if (raw && label && label !== raw) names[raw] = label;
        });
        p.model_names = names;
    }
    async function save() {
        syncEditor();
        S.providers.forEach(normalizeBeforeSave);
        if (new Set(S.providers.map(p => p.id)).size !== S.providers.length) {
            toast(t('api.duplicateId', '平台 ID 不能重复'), { danger: true, icon: 'alert' });
            return false;
        }
        S.saving = true;
        try {
            const res = await fetch('/api/providers', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(S.providers.map(payloadOf)) });
            if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || t('api.saveFailed', '保存失败'));
            const data = await res.json();
            const view = S.view;
            S.providers = data.providers || S.providers;
            const overridesChanged = !!overridesOnServer && overridesSnapshot(S.providers) !== overridesOnServer;
            syncOverridesBaseline(S.providers);
            S.selectedId = (provider() || S.providers[0] || {}).id || '';
            loadForm();
            S.view = view;
            // 能力覆盖改了：清掉前端尺寸策略缓存并重算，在线生图页的比例 / 档位马上跟着收窄
            if (overridesChanged) await refreshSizePolicy();
            markClean();
            toast(t('api.saved', '保存成功'), { icon: 'check' });
            // 广播变更：画布等其他页面立即重新拉取最新平台 / 模型列表
            broadcastStudioApiChange('providers-changed');
            return true;
        } catch (e) {
            toast((e && e.message) || t('api.saveFailed', '保存失败'), { danger: true, icon: 'alert' });
            return false;
        } finally { S.saving = false; }
    }

    /* ── Key ── */
    async function saveKeyOnly() {
        const it = provider(); if (!it) return;
        const key = S.form.key.trim();
        if (!key) { toast(t('api.enterKeyAlert', '请输入 Key'), { danger: true, icon: 'alert' }); return; }
        it.api_key = key;
        if (await save()) S.form.key = '';
    }
    async function clearKeyOnly() {
        const it = provider(); if (!it) return;
        if (!it.has_key && !S.form.key) return;
        if (!(await ask({ title: t('api.clearKeyTitle', '清除 Key'), desc: t('api.confirmClearKey', '确认清除当前 Key？'), ok: '清除' }))) return;
        it._clearKey = true;
        if (await save()) S.form.key = '';
    }
    async function pasteKey() {
        try {
            const text = String(await navigator.clipboard.readText() || '').trim();
            if (!text) { toast('剪贴板是空的', { danger: true, icon: 'alert' }); return ''; }
            S.form.key = text;
            return text;
        } catch (e) { toast('无法读取剪贴板，请直接按 ⌘/Ctrl + V 粘贴', { danger: true, icon: 'alert' }); return ''; }
    }

    /* ── 平台切换 / 新增 / 删除 / 排序 / 首选 ── */
    function resetFetched() { S.fetched = { all: [], suggestion: null, names: {} }; S.pickerReady = false; S.fetchHint = null; }
    function select(id) {
        if (!S.providers.some(p => p.id === id)) return;
        S.switcherOpen = false;
        S.view = 'provider';
        syncEditor();
        if (id !== S.selectedId) resetFetched();
        S.selectedId = id;
        loadForm();
        if (!S.dirty) markClean();
    }
    function addProvider() {
        S.switcherOpen = false;
        S.view = 'provider';
        syncEditor();
        let id = 'custom-api', i = 2;
        while (S.providers.some(p => p.id === id)) id = `custom-api-${i++}`;
        S.providers.push({ id, name: 'API', base_url: '', protocol: 'openai', image_request_mode: 'openai', image_edit_route: 'general', image_generation_endpoint: '', image_edit_endpoint: '', enabled: true, primary: false, image_models: [], chat_models: [], video_models: [], audio_models: [], has_key: false, key_preview: '' });
        resetFetched();
        S.selectedId = id;
        loadForm();
    }
    function chooseAddProvider(kind) {
        if (kind === 'cli') { S.cliFlash++; return; }
        addProvider();
        if (kind === 'apimart') setProtocol('apimart');
        S.focusName++;
    }
    async function addCliProvider(kind) {
        const preset = CLI_PROVIDER_PRESETS[kind];
        if (!preset) return;
        S.switcherOpen = false;
        S.view = 'provider';
        syncEditor();
        let it = S.providers.find(p => p.id === preset.id) || S.providers.find(p => String(p.protocol || '').toLowerCase() === preset.protocol);
        if (!it) {
            S.providers.push({ id: preset.id, name: preset.name, base_url: '', protocol: preset.protocol, image_request_mode: 'openai', image_edit_route: 'general', image_generation_endpoint: '', image_edit_endpoint: '', enabled: true, primary: false, image_models: [], chat_models: [], video_models: [], audio_models: [], model_protocols: {}, has_key: false, key_preview: '' });
            it = S.providers[S.providers.length - 1];
        }
        it.id = preset.id;
        it.name = it.name || preset.name;
        it.base_url = '';
        it.protocol = preset.protocol;
        if (preset.protocol === 'jimeng') { applyJimengModels(it); it.chat_models = unique(it.chat_models || []); }
        else applyCliProtocolDefaults(it, preset.protocol);
        resetFetched();
        S.selectedId = it.id;
        loadForm();
        S.form.protocol = preset.protocol;
        if (await save()) {
            S.selectedId = preset.id;
            loadForm();
            S.form.protocol = preset.protocol;
            toast(`${preset.name} 已添加，使用本机登录态，无需填写 API Key。`, { icon: 'check' });
        }
    }
    async function deleteProvider() {
        const it = provider(); if (!it) return;
        if (isFixedProvider(it)) { toast(t('api.defaultNoDelete', '默认平台不能删除'), { danger: true, icon: 'alert' }); return; }
        if (S.providers.length <= 1) { toast(t('api.keepOne', '至少保留一个 API 平台'), { danger: true, icon: 'alert' }); return; }
        const ok = await ask({ title: `删除「${it.name || it.id}」？`, desc: '平台配置和模型列表会一起删除，已保存在后端 env 的 Key 不受影响。此操作会立即保存。', ok: '删除' });
        if (!ok) return;
        S.providers = S.providers.filter(p => p.id !== it.id);
        resetFetched();
        S.selectedId = (S.providers[0] || {}).id || '';
        loadForm();
        await save();
    }
    // 拖拽排序（只在自定义 / CLI 平台之间），放下后立即保存
    function moveProvider(sourceId, targetId) {
        if (!sourceId || sourceId === targetId || isFixedProvider(sourceId) || isFixedProvider(targetId)) return;
        const from = S.providers.findIndex(p => p.id === sourceId);
        if (from < 0 || S.providers.findIndex(p => p.id === targetId) < 0) return;
        const [moved] = S.providers.splice(from, 1);
        S.providers.splice(S.providers.findIndex(p => p.id === targetId), 0, moved);
        save();
    }
    // 设为首选平台：后端 get_primary_provider_id 优先用 primary=true 的平台；保存时后端保证最多一个
    async function setPrimary(id) {
        const target = S.providers.find(p => p.id === id);
        if (!target || target.primary === true) return;
        S.providers.forEach(p => { p.primary = p.id === id; });
        if (await save()) toast(`已将「${target.name || target.id}」设为首选平台`, { icon: 'check' });
    }
    /* ── 视图切换 ── */
    function showStorage() { S.switcherOpen = false; S.view = 'storage'; }
    /* ── 模型列表 ── */
    let uid = 0;
    const rowIds = new Map();
    function rowKeys(it, kind) {
        const list = it[modelListKey(kind)] || [];
        const k = it.id + '|' + kind;
        let arr = rowIds.get(k);
        if (!arr || arr.length !== list.length) { arr = list.map(() => ++uid); rowIds.set(k, arr); }
        return arr;
    }
    function addModel(kind) {
        const it = provider(); if (!it) return;
        const key = modelListKey(kind);
        rowKeys(it, kind).push(++uid);
        it[key] = [...(it[key] || []), ''];
    }
    function updateModel(kind, index, value) {
        const it = provider(); if (!it) return;
        const key = modelListKey(kind);
        const oldName = String(it[key][index] || '').trim();
        const newName = String(value || '').trim();
        it[key][index] = value;
        if (!oldName || oldName === newName) return;
        // 重命名时迁移该模型的协议覆盖 / 展示名
        if (it.model_protocols && typeof it.model_protocols === 'object' && Object.prototype.hasOwnProperty.call(it.model_protocols, oldName)) {
            const proto = it.model_protocols[oldName];
            const elsewhere = ['image_models', 'chat_models', 'video_models', 'audio_models'].some(k => Array.isArray(it[k]) && it[k].some((m, i) => !(k === key && i === index) && String(m || '').trim() === oldName));
            if (!elsewhere) delete it.model_protocols[oldName];
            if (newName) it.model_protocols[newName] = proto;
        }
        if (it.model_names && typeof it.model_names === 'object' && Object.prototype.hasOwnProperty.call(it.model_names, oldName)) {
            const label = it.model_names[oldName];
            if (!modelStillUsed(it, oldName)) delete it.model_names[oldName];
            if (newName && label && label !== newName) it.model_names[newName] = label;
        }
    }
    function updateModelProtocol(kind, index, value) {
        const it = provider(); if (!it) return;
        const name = String((it[modelListKey(kind)] || [])[index] || '').trim();
        if (!name) return;
        if (!it.model_protocols || typeof it.model_protocols !== 'object') it.model_protocols = {};
        const proto = String(value || '').trim().toLowerCase();
        if (proto === 'openai' || proto === 'gemini') it.model_protocols[name] = proto;
        else delete it.model_protocols[name];
    }
    function removeModel(kind, index) {
        const it = provider(); if (!it) return;
        const key = modelListKey(kind);
        const model = String((it[key] || [])[index] ?? '');
        const id = model.trim();
        const snap = { providerId: it.id, key, kind, index, model, protocol: it.model_protocols && it.model_protocols[id], name: it.model_names && it.model_names[id] };
        rowKeys(it, kind).splice(index, 1);
        it[key].splice(index, 1);
        if (id && it.model_protocols && typeof it.model_protocols === 'object' && !modelStillUsed(it, id)) delete it.model_protocols[id];
        if (id && it.model_names && typeof it.model_names === 'object' && !modelStillUsed(it, id)) delete it.model_names[id];
        toast(`已删除 ${model || '模型'} · 点此撤销`, { icon: 'undo', duration: 5000, onClick: () => restoreModel(snap) });
    }
    function restoreModel(snap) {
        const it = S.providers.find(p => p.id === snap.providerId); if (!it) return;
        it[snap.key] = it[snap.key] || [];
        const at = Math.min(snap.index, it[snap.key].length);
        rowKeys(it, snap.kind).splice(at, 0, ++uid);
        it[snap.key].splice(at, 0, snap.model);
        const id = snap.model.trim();
        if (id && snap.protocol !== undefined) { it.model_protocols = it.model_protocols || {}; it.model_protocols[id] = snap.protocol; }
        if (id && snap.name !== undefined) { it.model_names = it.model_names || {}; it.model_names[id] = snap.name; }
    }
    function applyPicker(image, chat, video, names, audio = []) {
        const it = provider(); if (!it) return;
        it.image_models = image; it.chat_models = chat; it.video_models = video; it.audio_models = audio; it.model_names = names;
        S.pickerOpen = false;
        toast(`已应用 · 生图 ${image.length} / LLM ${chat.length} / 视频 ${video.length} / 音频 ${audio.length}，点保存生效`, { icon: 'check' });
    }
    const api = {
        S, item, flags, protocolNow,
        provider, sortedProviders, visibleProviders,
        ask, answer, markClean,
        loadForm, syncEditor, setProtocol, setImageMode, setMaxConc, setUseProxy,
        load, reload, save,
        saveKeyOnly, clearKeyOnly, pasteKey,
        select, addProvider, chooseAddProvider, addCliProvider, deleteProvider, moveProvider, setPrimary,
        showStorage,
        rowKeys, addModel, updateModel, updateModelProtocol, removeModel, applyPicker, resetFetched,
    };
    installNetwork(api);
    installProtocolUpdates(api);
    return api;
}
