// 用户自建网盘源：列表 / 新增 / 编辑 / 删除 / 测试连接，以及当前源的切换。
// 接口契约见网盘素材接口规格第 10 节；老后端没有这些接口时按"不支持"降级。
import { reactive } from 'vue';
import { nasApi, setStoredSource, getActiveSourceId, activateSource, AUTH_GUIDE } from './nas.js';
import { setStatus } from './state.js';

const SOURCES_URL = '/api/nas/sources';
const enc = value => encodeURIComponent(String(value == null ? '' : value));
// 后端还没有 /lock 时，"退出解锁"先锁在本浏览器会话（sessionStorage），UI 仍会要求重新输入密码
const LOCAL_LOCK_KEY = 'novai_nas_local_locked';
const LOCAL_EXITED_KEY = 'novai_nas_exited';
function readLocalLocks() {
    try { return new Set(JSON.parse(sessionStorage.getItem(LOCAL_LOCK_KEY) || '[]')); } catch (err) { return new Set(); }
}
const localLocks = reactive(readLocalLocks());
function saveLocalLocks() {
    try { sessionStorage.setItem(LOCAL_LOCK_KEY, JSON.stringify([...localLocks])); } catch (err) { /* 忽略 */ }
}
function readLocalExited() {
    try { return new Set(JSON.parse(sessionStorage.getItem(LOCAL_EXITED_KEY) || '[]')); } catch (err) { return new Set(); }
}
const localExited = reactive(readLocalExited());
function saveLocalExited() {
    try { sessionStorage.setItem(LOCAL_EXITED_KEY, JSON.stringify([...localExited])); } catch (err) { /* 忽略 */ }
}

function emptyForm() {
    return { id: '', name: '', kind: 'webdav', base_url: '', username: '', secret: '', root: '', verify_tls: true, builtin: false, store_secret: true };
}
// 老后端没有 store_secret / locked 字段时按"记住密码、已解锁"处理
function normalizeSource(source) {
    if (!source || !source.id) return source;
    const storeSecret = source.store_secret !== false;
    return {
        ...source,
        store_secret: storeSecret,
        locked: storeSecret ? false : (source.locked === true || localLocks.has(source.id)),
    };
}
export function sourceName(source) {
    if (!source) return '网盘';
    if (isBuiltin(source)) return '公共素材库 · 只读';
    return source.name || source.base_url || '未命名网盘';
}
export function isLocked(source) {
    if (!source || source.store_secret !== false) return false;
    return source.locked === true || localLocks.has(source.id);
}
export function isExited(source) { return !!(source && localExited.has(source.id)); }
export function needsLogin(source) { return isLocked(source) || isExited(source); }

export const SRC = reactive({
    open: false,
    loaded: false,
    supported: null,     // null 未探测 / true / false
    loading: false,
    error: '',
    sources: [],
    max: 3,
    activeId: getActiveSourceId(),
    selectedId: '',
    mode: '',            // '' | 'new' | 'edit'
    form: emptyForm(),
    hasSecret: false,
    saving: false,
    saveError: '',
    testing: false,
    testResult: null,    // { ok, text }
    pendingDelete: '',
    deleting: false,
    flash: '',
    testTarget: '',      // 'form' | 'detail'
    unlock: { open: false, sourceId: '', name: '', secret: '', busy: false, error: '', thenUse: false, title: '解锁网盘', desc: '' },
});

export function isBuiltin(source) { return !!(source && (source.builtin === true || source.owner_id === null)); }
export function sourceById(id) { return SRC.sources.find(item => item.id === id) || null; }
export function selectedSource() { return sourceById(SRC.selectedId); }
export function kindLabel(kind) { return String(kind || '') === 'dsm' ? '群晖 DSM' : 'WebDAV'; }
export function sourceStatusText(source) {
    const tone = sourceTone(source);
    if (tone === 'ok') return '连接正常';
    if (tone === 'bad') return '连接异常';
    return '未知';
}
export function sourceTone(source) {
    const raw = source && source.status;
    const text = String(raw == null ? '' : raw).toLowerCase();
    if (raw === true || ['ok', 'online', 'connected', 'ready', 'active'].includes(text)) return 'ok';
    if (raw === false || ['error', 'offline', 'denied', 'fail', 'failed'].includes(text)) return 'bad';
    return 'idle';
}
function humanize(message) {
    const text = String(message || '');
    if (/401|403|unauthor|forbidden|密码|凭证|credential|auth|应用专用密码/i.test(text)) {
        return /应用专用密码/.test(text) ? text : `账号或密码不正确。${AUTH_GUIDE}`;
    }
    if (/cert|ssl|tls|证书|verify/i.test(text)) return '证书校验失败；自签证书可以勾选「跳过证书校验」再试一次';
    if (/timeout|timed out|超时/i.test(text)) return '连接超时，请检查地址和网络';
    if (/refused|connect|unreachable|无法连接|无法访问/i.test(text)) return '地址连不上，请检查协议、端口和网络';
    if (/resolve|dns|name|域名|主机/i.test(text)) return '找不到这个地址，请检查域名是否写对';
    if (/404|not found/i.test(text)) return '地址能打开，但没找到 WebDAV / DSM 接口';
    return text || '连接失败';
}
function describeTest(data) {
    const payload = data && typeof data === 'object' ? data : {};
    const ok = payload.ok !== false;
    if (ok) {
        const folders = Number(payload.folders != null ? payload.folders : (payload.directories != null ? payload.directories : 0));
        return { ok: true, text: `连接正常，发现 ${Number.isFinite(folders) ? folders : 0} 个目录` };
    }
    return { ok: false, text: humanize(payload.message || payload.detail) };
}

// 载入源列表；老后端 404 -> supported=false，不报错
export async function load(force = false) {
    if (SRC.loading) return;
    if (SRC.loaded && !force) return;
    SRC.loading = true;
    SRC.error = '';
    try {
        const data = await nasApi(SOURCES_URL);
        SRC.supported = true;
        SRC.sources = (Array.isArray(data.sources) ? data.sources : []).filter(item => item && item.id).map(normalizeSource);
        SRC.max = Number(data.max || 3) || 3;
        [...localLocks].forEach(id => { if (!SRC.sources.some(item => item.id === id)) localLocks.delete(id); });
        saveLocalLocks();
        [...localExited].forEach(id => { if (!SRC.sources.some(item => item.id === id)) localExited.delete(id); });
        saveLocalExited();
        if (!SRC.selectedId || !sourceById(SRC.selectedId)) SRC.selectedId = (SRC.sources[0] && SRC.sources[0].id) || '';
        // 当前源失效（被删 / 换账号）时回退到内置源或第一个源
        if (!sourceById(SRC.activeId)) {
            const fallback = SRC.sources.find(isBuiltin) || SRC.sources[0] || null;
            if (fallback) setStoredSource(fallback.id);
            else setStoredSource('');
        }
        SRC.activeId = getActiveSourceId();
    } catch (err) {
        if (err && err.nasKind === 'missing') {
            SRC.supported = false;
            SRC.sources = [];
            setStoredSource('');
            SRC.activeId = '';
        } else {
            SRC.error = err && err.message ? err.message : '读取网盘源失败';
        }
    } finally {
        SRC.loading = false;
        SRC.loaded = true;
    }
}
export function ensureLoaded() { return SRC.loaded ? Promise.resolve() : load(); }
export async function openModal() {
    SRC.open = true;
    SRC.flash = '';
    await load();
    if (SRC.supported !== false && !SRC.selectedId) {
        const current = sourceById(SRC.activeId) || SRC.sources[0] || null;
        if (current) selectSource(current.id);
    }
}
// 空态 / 引导里的一步到位：打开设置弹窗并直接进「添加网盘」表单
export async function openAddModal() {
    await openModal();
    if (SRC.supported === false) return;
    const used = SRC.sources.filter(item => !isBuiltin(item)).length;
    if (used < SRC.max) startAdd();
}
export function closeModal() {
    SRC.open = false;
    SRC.mode = '';
    SRC.saveError = '';
    SRC.testResult = null;
    SRC.flash = '';
}
export function selectSource(id) {
    SRC.selectedId = String(id || '');
    SRC.mode = '';
    SRC.form = emptyForm();
    SRC.hasSecret = false;
    SRC.testResult = null;
    SRC.pendingDelete = '';
    SRC.saveError = '';
}
export function startAdd() {
    SRC.mode = 'new';
    SRC.selectedId = '';
    SRC.form = emptyForm();
    SRC.form.root = '/';
    SRC.hasSecret = false;
    SRC.testResult = null;
    SRC.saveError = '';
}
export function startEdit(source) {
    if (!source || isBuiltin(source)) return;
    SRC.mode = 'edit';
    SRC.selectedId = source.id;
    SRC.form = {
        id: source.id,
        name: source.name || '',
        kind: source.kind || 'webdav',
        base_url: source.base_url || '',
        username: source.username || '',
        secret: '',
        root: source.root || '/',
        verify_tls: !(source.options && source.options.verify_tls === false),
        builtin: false,
        store_secret: source.store_secret !== false,
    };
    SRC.hasSecret = source.has_secret !== false;
    SRC.testResult = null;
    SRC.saveError = '';
}
export function cancelForm() {
    SRC.mode = '';
    SRC.form = emptyForm();
    SRC.saveError = '';
    SRC.testResult = null;
}
export async function saveForm() {
    if (SRC.saving) return false;
    const form = SRC.form;
    if (!String(form.name || '').trim()) { SRC.saveError = '请填写名称'; return false; }
    if (!String(form.base_url || '').trim()) { SRC.saveError = '请填写地址'; return false; }
    SRC.saving = true;
    SRC.saveError = '';
    try {
        const body = {
            name: String(form.name).trim(),
            kind: String(form.kind || 'webdav'),
            base_url: String(form.base_url).trim(),
            root: String(form.root || '/').trim() || '/',
            username: String(form.username || '').trim(),
            options: { verify_tls: !!form.verify_tls },
            store_secret: form.store_secret !== false,
        };
        if (String(form.secret || '').length) body.secret = String(form.secret);
        const saved = SRC.mode === 'edit' && form.id
            ? await nasApi(`${SOURCES_URL}/${enc(form.id)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
            : await nasApi(SOURCES_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const savedId = String((saved && (saved.id || (saved.source && saved.source.id))) || form.id || '');
        await load(true);
        const target = savedId ? sourceById(savedId) : null;
        if (target) {
            SRC.selectedId = target.id;
            SRC.mode = 'edit';
            SRC.form.id = target.id;
            SRC.form.builtin = false;
            SRC.form.secret = '';
            SRC.hasSecret = target.has_secret !== false;
            SRC.testResult = null;
            if (isLocked(target)) {
                // 不保存密码：先不切换，显示"未解锁"；点使用时再输入密码
                SRC.flash = `已保存「${sourceName(target)}」，使用前需要输入一次密码`;
            } else {
                await useSource(target);
                SRC.flash = `已保存并切换到「${sourceName(target)}」`;
            }
        }
        setStatus('网盘设置已保存');
        return true;
    } catch (err) {
        SRC.saveError = err && err.message ? err.message : '保存失败';
        return false;
    } finally {
        SRC.saving = false;
    }
}
export async function useSource(source) {
    if (!source || !source.id) return false;
    const fresh = sourceById(source.id) || source;
    if (needsLogin(fresh)) {
        openUnlock(fresh, true);
        return false;
    }
    await activateSource(source.id);
    SRC.activeId = source.id;
    SRC.flash = `已切换到「${sourceName(source)}」`;
    return true;
}
export function openUnlock(source, thenUse = false) {
    const exited = isExited(source);
    SRC.unlock = {
        open: true,
        sourceId: source && source.id ? source.id : '',
        name: sourceName(source),
        secret: '',
        busy: false,
        error: '',
        thenUse: !!thenUse,
        title: exited ? '重新登录网盘' : '解锁网盘',
        desc: exited
            ? `「${sourceName(source)}」已退出，输入一次密码重新登录（本次会话可用）。`
            : `「${sourceName(source)}」没有保存密码，输入一次后本次会话可用（约 12 小时）。`,
    };
}
export function closeUnlock() {
    SRC.unlock.open = false;
    SRC.unlock.secret = '';
    SRC.unlock.error = '';
    SRC.unlock.busy = false;
}
export async function submitUnlock() {
    const unlock = SRC.unlock;
    if (!unlock.open || unlock.busy) return false;
    if (!String(unlock.secret || '').trim()) { unlock.error = '请输入密码'; return false; }
    unlock.busy = true;
    unlock.error = '';
    try {
        await nasApi(`${SOURCES_URL}/${enc(unlock.sourceId)}/unlock`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ secret: String(unlock.secret) }),
        });
        const id = unlock.sourceId;
        await load(true);
        const target = sourceById(id);
        if (target) target.locked = false;
        localLocks.delete(id);
        localExited.delete(id);
        saveLocalLocks();
        saveLocalExited();
        unlock.open = false;
        unlock.secret = '';
        unlock.busy = false;
        SRC.flash = `已重新登录「${target ? sourceName(target) : unlock.name}」，本次会话可用`;
        setStatus('网盘已解锁');
        if (target && (unlock.thenUse || target.id === SRC.activeId)) {
            await activateSource(target.id);
            SRC.activeId = target.id;
        }
        return true;
    } catch (err) {
        // store_secret=true 的源 lock 后，部分后端会回“已保存密码，无需解锁”：视为直接重新登录
        if (err && err.status === 400 && /无需解锁|已保存密码/.test(String(err.message || ''))) {
            localExited.delete(unlock.sourceId);
            saveLocalExited();
            unlock.open = false;
            unlock.busy = false;
            await load(true);
            const target = sourceById(unlock.sourceId);
            if (target && (unlock.thenUse || target.id === SRC.activeId)) {
                await activateSource(target.id);
                SRC.activeId = target.id;
            }
            SRC.flash = `已重新登录「${target ? sourceName(target) : unlock.name}」`;
            return true;
        }
        unlock.error = err && err.message ? humanize(err.message) : '解锁失败';
        unlock.busy = false;
        return false;
    }
}
export async function exitSource(source) {
    if (!source || !source.id || isBuiltin(source)) return false;
    const id = source.id;
    try {
        await nasApi(`${SOURCES_URL}/${enc(id)}/lock`, { method: 'POST' });
    } catch (err) {
        // 老后端没有 /lock：先退出当前浏览器会话，UI 同样要求重新登录
        if (!(err && err.nasKind === 'missing')) {
            SRC.saveError = err && err.message ? err.message : '退出网盘失败';
            return false;
        }
    }
    localExited.add(id);
    saveLocalExited();
    await load(true);
    SRC.flash = `已退出「${sourceName(source)}」，用的时候点「重新登录」`;
    setStatus('已退出网盘');
    return true;
}
async function leaveLockedActive(source) {
    if (!source || source.id !== SRC.activeId) return;
    const fallback = SRC.sources.find(item => item.id !== source.id && !isBuiltin(item) && !isLocked(item))
        || SRC.sources.find(isBuiltin)
        || SRC.sources.find(item => item.id !== source.id && !isLocked(item))
        || null;
    if (fallback) {
        await activateSource(fallback.id);
        SRC.activeId = fallback.id;
    }
}
export async function lockSource(source) {
    if (!source || !source.id || isBuiltin(source)) return false;
    try {
        await nasApi(`${SOURCES_URL}/${enc(source.id)}/lock`, { method: 'POST' });
        await load(true);
        const target = sourceById(source.id);
        if (target) target.locked = true;
        await leaveLockedActive(source);
        SRC.flash = `已退出解锁「${sourceName(source)}」，下次使用需要重新输入密码`;
        setStatus('已退出解锁');
        return true;
    } catch (err) {
        // 老后端没有 /lock：锁在当前浏览器会话，UI 同样会要求重新输入密码
        if (err && err.nasKind === 'missing') {
            localLocks.add(source.id);
            saveLocalLocks();
            const target = sourceById(source.id);
            if (target) target.locked = true;
            await leaveLockedActive(source);
            SRC.flash = `已退出解锁「${sourceName(source)}」（当前浏览器会话），下次使用需要重新输入密码`;
            setStatus('已退出解锁');
            return true;
        }
        SRC.saveError = err && err.message ? err.message : '退出解锁失败';
        return false;
    }
}
export async function removeSource(source) {
    if (!source || isBuiltin(source) || SRC.deleting) return;
    if (SRC.pendingDelete !== source.id) { SRC.pendingDelete = source.id; return; }
    SRC.deleting = true;
    try {
        await nasApi(`${SOURCES_URL}/${enc(source.id)}`, { method: 'DELETE' });
        localLocks.delete(source.id);
        localExited.delete(source.id);
        saveLocalLocks();
        saveLocalExited();
        const wasActive = source.id === SRC.activeId;
        SRC.pendingDelete = '';
        await load(true);
        SRC.selectedId = (SRC.sources[0] && SRC.sources[0].id) || '';
        SRC.mode = '';
        if (wasActive) {
            const fallback = SRC.sources.find(isBuiltin) || SRC.sources[0] || null;
            if (fallback) {
                await useSource(fallback);
            } else {
                // 删掉最后一个源：清空当前源并按默认源重拉状态，面板立刻回到未配置引导
                await activateSource('');
                SRC.activeId = '';
            }
        }
        SRC.flash = '已删除该网盘';
        setStatus('已删除网盘源');
    } catch (err) {
        SRC.saveError = err && err.message ? err.message : '删除失败';
    } finally {
        SRC.deleting = false;
    }
}
async function requestTest(id, body) {
    if (id) return nasApi(`${SOURCES_URL}/${enc(id)}/test`, { method: 'POST' });
    return nasApi(`${SOURCES_URL}/test`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
}
export async function testSource(target = 'form') {
    if (SRC.testing) return;
    SRC.testing = true;
    SRC.testResult = null;
    SRC.testTarget = target;
    try {
        let data;
        if (target === 'form') {
            const form = SRC.form;
            const body = {
                name: form.name,
                kind: form.kind,
                base_url: form.base_url,
                root: form.root || '/',
                username: form.username,
                options: { verify_tls: !!form.verify_tls },
            };
            if (form.secret) body.secret = form.secret;
            data = await requestTest(form.id || '', body);
        } else {
            data = await requestTest(SRC.selectedId, null);
        }
        SRC.testResult = describeTest(data);
        if (SRC.testResult.ok) void load(true);
    } catch (err) {
        if (err && err.nasKind === 'missing') {
            SRC.testResult = { ok: false, text: '这个版本还不支持测试连接，请先保存后再试' };
        } else {
            SRC.testResult = { ok: false, text: humanize(err && err.message) };
        }
    } finally {
        SRC.testing = false;
    }
}
export function dismissFlash() { SRC.flash = ''; }
