// 用户自建网盘源：列表 / 新增 / 编辑 / 删除 / 测试连接，以及当前源的切换。
// 接口契约见 HQT-NAS-ASSET-SPEC.md 第 10 节；老后端没有这些接口时按"不支持"降级。
import { reactive } from 'vue';
import { nasApi, setStoredSource, getActiveSourceId, activateSource } from './nas.js';
import { setStatus } from './state.js';

const SOURCES_URL = '/api/nas/sources';
const enc = value => encodeURIComponent(String(value == null ? '' : value));

function emptyForm() {
    return { id: '', name: '', kind: 'webdav', base_url: '', username: '', secret: '', root: '', verify_tls: true, builtin: false };
}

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
    if (/401|403|unauthor|forbidden|密码|凭证|credential|auth/i.test(text)) return '账号或密码不正确';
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
        const suffix = payload.message ? `（${payload.message}）` : '';
        return { ok: true, text: `连接正常，发现 ${Number.isFinite(folders) ? folders : 0} 个目录${suffix}` };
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
        SRC.sources = (Array.isArray(data.sources) ? data.sources : []).filter(item => item && item.id);
        SRC.max = Number(data.max || 3) || 3;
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
        };
        if (String(form.secret || '').length) body.secret = String(form.secret);
        const saved = SRC.mode === 'edit' && form.id
            ? await nasApi(`${SOURCES_URL}/${enc(form.id)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
            : await nasApi(SOURCES_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const savedId = String((saved && (saved.id || (saved.source && saved.source.id))) || form.id || '');
        await load(true);
        const target = savedId ? sourceById(savedId) : null;
        if (target) {
            await useSource(target);
            SRC.selectedId = target.id;
            SRC.mode = 'edit';
            SRC.form.id = target.id;
            SRC.form.builtin = false;
            SRC.form.secret = '';
            SRC.hasSecret = target.has_secret !== false;
            SRC.testResult = null;
            SRC.flash = `已保存并切换到「${target.name || target.base_url}」`;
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
    await activateSource(source.id);
    SRC.activeId = source.id;
    SRC.flash = `已切换到「${source.name || source.base_url}」`;
    return true;
}
export async function removeSource(source) {
    if (!source || isBuiltin(source) || SRC.deleting) return;
    if (SRC.pendingDelete !== source.id) { SRC.pendingDelete = source.id; return; }
    SRC.deleting = true;
    try {
        await nasApi(`${SOURCES_URL}/${enc(source.id)}`, { method: 'DELETE' });
        const wasActive = source.id === SRC.activeId;
        SRC.pendingDelete = '';
        await load(true);
        SRC.selectedId = (SRC.sources[0] && SRC.sources[0].id) || '';
        SRC.mode = '';
        if (wasActive) {
            const fallback = SRC.sources.find(isBuiltin) || SRC.sources[0] || null;
            await useSource(fallback);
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
