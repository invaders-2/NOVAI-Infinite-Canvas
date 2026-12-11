<script setup>
// 设置 → 通用 → 自带 Key：只服务「拆分图层」（原生分层 / 手动擦字 / 文字识别 / 单层重抠），不进生成链路。
// 接口见 server/routes/split_layers.py：GET/POST/DELETE /api/canvas/split/own-key，POST .../own-key/test。
// 可见性：所有用户都能看到（不跟 API 设置一起按管理员限制）；表单不自动保存。
import { ref, reactive, computed, onMounted, onBeforeUnmount } from 'vue';
import SetCard from './SetCard.vue';
import SetRow from './SetRow.vue';
import NvIcon from '../../components/NvIcon.vue';
import { toast } from '../../lib/store.js';

const API = '/api/canvas/split/own-key';
const DEFAULT_BASE = 'https://api.apimart.ai';
const DEFAULT_CHAT_MODEL = 'gemini-3.7-flash';
const DEFAULT_SPLIT_MODEL = 'gemini-nano-banana-3';
const APIMART_BASE_RE = /^https?:\/\/([a-z0-9-]+\.)*apimart\.ai(\/|$)/i;

const form = reactive({ baseUrl: DEFAULT_BASE, apiKey: '', chatModel: DEFAULT_CHAT_MODEL, splitModel: DEFAULT_SPLIT_MODEL });
const info = reactive({ configured: false, available: false, baseUrl: '', keyPreview: '', chatModel: '', splitModel: '', updatedAt: 0, reason: '' });
const loadFailed = ref(false);
const busy = ref('');
const revealKey = ref(false);
const confirmClear = ref(false);
const advancedOpen = ref(false);
const probe = reactive({ done: false, modelsAvailable: false, message: '', models: [], hasSplitModel: false, chat: null });
let clearTimer = 0;

const hasKeyInput = computed(() => !!form.apiKey.trim());
const canTest = computed(() => !busy.value && (hasKeyInput.value || info.configured));
const canSave = computed(() => !busy.value && hasKeyInput.value);
const statusText = computed(() => (info.configured ? (info.available ? '已配置' : '已配置 · 暂不可用') : '未配置'));
const splitModelName = computed(() => form.splitModel.trim() || DEFAULT_SPLIT_MODEL);
const customBase = computed(() => {
    const value = normalizeBase(form.baseUrl);
    return !!value && !APIMART_BASE_RE.test(value);
});
const probeState = computed(() => {
    if (!probe.done) return '';
    if (!probe.modelsAvailable) return 'precheck';
    return probe.hasSplitModel ? 'ready' : 'missing';
});
const probeTitle = computed(() => {
    if (busy.value === 'test') return '正在测试连接…';
    if (probeState.value === 'ready') return '可以拆';
    if (probeState.value === 'missing') return `这把 Key 调不到 ${splitModelName.value}，拆不了`;
    if (probeState.value === 'precheck') return '无法预检模型列表';
    return '';
});
const probeHint = computed(() => {
    if (probeState.value === 'precheck') return '拿不到模型列表；保存后可以直接试拆一张（不会阻止保存）。';
    if (probeState.value === 'missing') return `列表里有模型，但没有「${splitModelName.value}」。中转站上模型名不一样，就在「高级 → 模型名」改成实际的名字。`;
    return '';
});
const keyHint = computed(() => {
    if (!info.configured) return '只保存在本机；接口和页面都只回显 sk-…后四位。';
    if (hasKeyInput.value) return '输入了新 Key；保存后会替换旧的。';
    return `已保存 ${info.keyPreview || 'sk-…'}；换 Key（或改地址 / 模型）时重新输入一次完整 Key。`;
});
const statusDesc = computed(() => {
    if (!info.configured) return '填好 Key 后，拆分图层用你自己的 Key 计费（APIMart 或你的中转站），不再扣 NOVAI 积分。';
    const at = fmtTime(info.updatedAt);
    return [at ? `最近更新 ${at}` : '', info.reason].filter(Boolean).join(' · ');
});

function fmtTime(ts) {
    const n = Number(ts) || 0;
    if (!n) return '';
    try {
        const d = new Date(n * 1000);
        const p = v => String(v).padStart(2, '0');
        return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    } catch (e) { return ''; }
}
function reasonOf(data, fallback) {
    return String((data && data.error && data.error.message) || (data && data.detail) || (data && data.message) || fallback || '');
}
function resetProbe() { Object.assign(probe, { done: false, modelsAvailable: false, message: '', models: [], hasSplitModel: false, chat: null }); }
function normalizeBase(value) { return String(value || '').trim().replace(/\/+$/, ''); }
function applyInfo(d, keepSplitModel) {
    const row = d && typeof d === 'object' ? d : {};
    info.configured = !!row.configured;
    info.available = !!row.available;
    info.baseUrl = String(row.baseUrl || '');
    info.keyPreview = String(row.keyPreview || '');
    info.chatModel = String(row.chatModel || '');
    info.splitModel = String(row.splitModel || row.split_model || '');
    info.updatedAt = Number(row.updatedAt) || 0;
    info.reason = String(row.reason || '');
    form.baseUrl = info.baseUrl || DEFAULT_BASE;
    form.chatModel = info.chatModel || DEFAULT_CHAT_MODEL;
    form.splitModel = info.splitModel || keepSplitModel || DEFAULT_SPLIT_MODEL;
}
async function load() {
    try {
        const res = await fetch(API, { headers: { Accept: 'application/json' }, cache: 'no-store' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        applyInfo(await res.json());
        loadFailed.value = false;
    } catch (e) {
        loadFailed.value = true;
    }
}
function bodyOf() {
    return { baseUrl: form.baseUrl.trim(), apiKey: form.apiKey.trim(), chatModel: form.chatModel.trim(), splitModel: splitModelName.value };
}
async function save() {
    if (!canSave.value) return;
    busy.value = 'save';
    const submittedModel = splitModelName.value;
    try {
        const res = await fetch(API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(bodyOf()) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.ok === false) throw new Error(reasonOf(data, 'HTTP ' + res.status));
        applyInfo(data, submittedModel);
        form.apiKey = '';
        revealKey.value = false;
        resetProbe();
        loadFailed.value = false;
        toast(info.available ? '已保存，拆分图层现在用这把 Key' : '已保存；拆分暂时还不可用：' + (info.reason || '检查地址与 Key'), { icon: info.available ? 'check' : 'alert', danger: !info.available });
    } catch (e) {
        toast('保存失败：' + ((e && e.message) || '接口不可用'), { danger: true, icon: 'alert', duration: 6000 });
    }
    busy.value = '';
}
async function runTest() {
    if (!canTest.value) return;
    busy.value = 'test';
    resetProbe();
    try {
        const res = await fetch(API + '/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(bodyOf()) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || (data.ok === false && !data.message)) throw new Error(reasonOf(data, 'HTTP ' + res.status));
        const models = Array.isArray(data.models) ? data.models : [];
        const hasSplitModel = !!data.hasSplitModel;
        // 老后端没有 modelsAvailable：有模型列表就按「能预检」，列表空（401 / 网络失败）按「无法预检」
        const modelsAvailable = hasSplitModel ? true
            : (typeof data.modelsAvailable === 'boolean' ? data.modelsAvailable : models.length > 0);
        Object.assign(probe, {
            done: true,
            modelsAvailable,
            message: String(data.message || ''),
            models,
            hasSplitModel,
            chat: data.chat && typeof data.chat === 'object' ? data.chat : null,
        });
    } catch (e) {
        Object.assign(probe, { done: true, modelsAvailable: false, message: '测试失败：' + ((e && e.message) || '接口不可用'), models: [], hasSplitModel: false, chat: null });
    }
    busy.value = '';
}
function askClear() {
    if (!confirmClear.value) {
        confirmClear.value = true;
        clearTimeout(clearTimer);
        clearTimer = setTimeout(() => { confirmClear.value = false; }, 4000);
        return;
    }
    void clearKey();
}
async function clearKey() {
    clearTimeout(clearTimer);
    confirmClear.value = false;
    busy.value = 'clear';
    try {
        const res = await fetch(API, { method: 'DELETE', headers: { Accept: 'application/json' } });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.ok === false) throw new Error(reasonOf(data, 'HTTP ' + res.status));
        applyInfo(data);
        form.apiKey = '';
        revealKey.value = false;
        resetProbe();
        toast('已清除自带 Key，拆分回到积分模式', { icon: 'check' });
    } catch (e) {
        toast('清除失败：' + ((e && e.message) || '接口不可用'), { danger: true, icon: 'alert', duration: 6000 });
    }
    busy.value = '';
}

onMounted(load);
onBeforeUnmount(() => clearTimeout(clearTimer));
</script>

<template>
    <div class="sok nv-root">
        <SetCard title="自带 Key · 拆分图层" desc="只要你的 Key 能调 gemini-nano-banana-3 就行——APIMart 官方，或兼容 OpenAI 图片接口的中转站都可以；OpenAI、火山、即梦这类没有这个模型，拆不了。拆分约 $0.17–0.28 一单，费用由你的账户支付；文字识别也用这把 Key。">
            <SetRow label="当前状态" :desc="statusDesc">
                <span class="stt" :class="{ on: info.configured && info.available, warn: info.configured && !info.available, miss: !info.configured }"><i></i>{{ statusText }}</span>
            </SetRow>
            <SetRow label="服务地址" desc="可填 APIMart（https://api.apimart.ai）或你自己的中转站地址，带不带 /v1 都行；保存时去掉末尾斜杠。" stack>
                <span class="nv-field sok-field">
                    <NvIcon name="globe2" />
                    <input v-model="form.baseUrl" type="text" placeholder="https://api.apimart.ai" autocomplete="off" spellcheck="false" aria-label="服务地址（APIMart 或中转站）">
                </span>
                <p v-if="customBase" class="sok-guide sok-custom">图片和 Key 会直接发到你填的这个地址，我们不经手。</p>
            </SetRow>
            <SetRow label="API Key" :desc="keyHint" stack>
                <span class="nv-field sok-field">
                    <NvIcon name="key" />
                    <input v-model="form.apiKey" :type="revealKey ? 'text' : 'password'" :placeholder="info.configured && info.keyPreview ? '已保存 ' + info.keyPreview + ' · 输入新 Key 可替换' : 'sk-…'" autocomplete="new-password" spellcheck="false" aria-label="APIMart API Key">
                    <button type="button" class="sok-eye" :title="revealKey ? '隐藏 Key' : '显示 Key'" :aria-label="revealKey ? '隐藏 Key' : '显示 Key'" :disabled="!hasKeyInput" @click="revealKey = !revealKey"><NvIcon :name="revealKey ? 'eyeoff' : 'eye'" /></button>
                </span>
                <p v-if="!info.configured" class="sok-guide">还没有 Key：可以到 <a href="https://apimart.ai" target="_blank" rel="noopener noreferrer">apimart.ai</a> 注册充值后建一个，或用自己的中转站 Key；本机只存 Key，不上传。</p>
            </SetRow>
            <SetRow label="识别模型" desc="文字识别用这个模型，需要支持 chat 调用；默认 gemini-3.7-flash。" stack>
                <span class="nv-field sok-field">
                    <NvIcon name="sparkles" />
                    <input v-model="form.chatModel" type="text" placeholder="gemini-3.7-flash" autocomplete="off" spellcheck="false" aria-label="识别模型">
                </span>
            </SetRow>
            <button type="button" class="sok-adv" :aria-expanded="advancedOpen" @click="advancedOpen = !advancedOpen"><NvIcon name="chev" :class="{ open: advancedOpen }" />高级：模型名</button>
            <div v-if="advancedOpen" class="sok-adv-body">
                <SetRow label="模型名" desc="默认 gemini-nano-banana-3；中转站上模型名不一样就改成实际的名字。" stack>
                    <span class="nv-field sok-field">
                        <NvIcon name="layers" />
                        <input v-model="form.splitModel" type="text" placeholder="gemini-nano-banana-3" autocomplete="off" spellcheck="false" aria-label="拆分模型名">
                    </span>
                </SetRow>
            </div>
            <div class="sok-acts">
                <button type="button" class="nv-btn sm ghost sok-clear" :class="{ confirm: confirmClear }" :disabled="!info.configured || !!busy" @click="askClear"><NvIcon name="trash" />{{ confirmClear ? '再点一次清除' : '清除' }}</button>
                <button type="button" class="nv-btn sm" :disabled="!canTest" @click="runTest"><span v-if="busy === 'test'" class="spin s12"></span><NvIcon v-else name="plug" />{{ busy === 'test' ? '测试中…' : '测试连接' }}</button>
                <button type="button" class="nv-btn sm primary" :disabled="!canSave" :title="canSave ? '保存后生效' : '重新输入完整 Key 后才能保存'" @click="save"><span v-if="busy === 'save'" class="spin s12"></span><NvIcon v-else name="save" />保存</button>
            </div>
            <p v-if="loadFailed" class="sok-warn"><NvIcon name="alert" />读不到本机接口（后端可能还没更新）；保存和测试会失败。</p>
            <div v-if="probe.done || busy === 'test'" class="sok-probe" :class="probeState">
                <div class="ph">
                    <NvIcon :name="busy === 'test' ? 'refresh' : (probeState === 'ready' ? 'check' : probeState === 'missing' ? 'alert' : 'help')" />
                    <b>{{ probeTitle }}</b>
                    <span v-if="probe.done" class="verdict">{{ probe.models.length }} 个模型 · 识别{{ probe.chat && probe.chat.ok ? '可用' : '不可用' }}</span>
                </div>
                <p v-if="probe.message">{{ probe.message }}</p>
                <p v-if="probeHint" class="ph-hint">{{ probeHint }}</p>
                <p v-if="probe.chat && probe.chat.message && probe.chat.message !== probe.message">识别：{{ probe.chat.message }}</p>
                <div v-if="probe.models.length" class="models">
                    <span v-for="m in probe.models" :key="m" class="m" :class="{ hit: m === splitModelName }">{{ m }}</span>
                </div>
            </div>
            <p class="sok-foot">只用于拆分图层：原生分层 / 手动擦字 / 文字识别 / 单层重抠；不进生成链路，也不产生 NOVAI 积分扣费。</p>
        </SetCard>
    </div>
</template>

<style scoped>
.sok :deep(.sc-b) { padding: 4px 16px 14px; }
.sok-field { width: 100%; background: var(--solid); }
.sok-field:hover { background: var(--solid); }
.sok-field:focus-within { background: var(--solid); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 12%, transparent); }
.sok-field input { min-height: 32px; }
.sok-guide { margin: 6px 0 0; font: 400 11.5px/17px var(--font-sans); color: var(--ink-3); }
.sok-guide a { color: var(--ink); font-weight: 500; text-decoration: none; }
.sok-guide a:hover { text-decoration: underline; text-underline-offset: 2px; }
.sok-custom { color: var(--ink-2); }
.sok-adv { display: inline-flex; align-items: center; gap: 5px; height: 30px; margin: 6px 0 0; padding: 0 8px; border: 0; border-radius: 8px; background: transparent; color: var(--ink-3); font: 500 12px/1 var(--font-sans); cursor: pointer; transition: background var(--duration-fast), color var(--duration-fast); }
.sok-adv:hover { background: var(--fill-2); color: var(--ink); }
.sok-adv :deep(.nv-i) { width: 13px; height: 13px; transition: transform var(--duration-fast) var(--ease-out); }
.sok-adv :deep(.nv-i.open) { transform: rotate(180deg); }
.sok-adv-body { padding-bottom: 2px; }
.sok-eye { width: 24px; height: 24px; margin-left: 2px; flex: none; border: 0; border-radius: 7px; background: transparent; color: var(--ink-3); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; transition: background var(--duration-fast), color var(--duration-fast); }
.sok-eye:hover { background: var(--fill-2); color: var(--ink); }
.sok-eye:disabled { opacity: .4; cursor: default; background: transparent; }
.sok-eye :deep(.nv-i) { width: 14px; height: 14px; }
.stt { display: inline-flex; align-items: center; gap: 6px; font: 400 12px/1 var(--font-sans); color: var(--ink-2); white-space: nowrap; flex: none; }
.stt i { width: 6px; height: 6px; border-radius: 50%; background: var(--ink-4); }
.stt.on { color: var(--success); }
.stt.on i { background: currentColor; }
.stt.warn { color: var(--danger); }
.stt.warn i { background: currentColor; }
.stt.miss { color: var(--ink-3); }
.sok-acts { display: flex; align-items: center; gap: 8px; padding: 14px 0 4px; }
.sok-acts .sok-clear { margin-right: auto; color: var(--ink-3); }
.sok-acts .sok-clear.confirm { color: var(--danger); background: var(--danger-fill); }
.sok-warn { display: flex; align-items: flex-start; gap: 6px; margin: 6px 0 0; padding: 8px 10px; border-radius: 10px; background: var(--danger-fill); color: var(--danger); font: 400 11.5px/17px var(--font-sans); }
.sok-warn :deep(.nv-i) { width: 13px; height: 13px; margin-top: 2px; flex: none; }
.sok-probe { margin-top: 10px; padding: 10px 12px; border-radius: 12px; background: var(--fill-2); }
.sok-probe .ph { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.sok-probe .ph :deep(.nv-i) { width: 14px; height: 14px; color: var(--success); }
.sok-probe.missing .ph :deep(.nv-i) { color: var(--danger); }
.sok-probe.precheck .ph :deep(.nv-i) { color: var(--warn-fg); }
.sok-probe .ph b { font: 500 12.5px/18px var(--font-sans); color: var(--ink); }
.sok-probe.missing .ph b { color: var(--danger); }
.sok-probe.precheck .ph b { color: var(--warn-fg); }
.sok-probe .ph-hint { color: var(--ink); }
.sok-probe .verdict { margin-left: auto; font: 400 11px/16px var(--font-sans); color: var(--ink-3); }
.sok-probe p { margin: 6px 0 0; font: 400 11.5px/17px var(--font-sans); color: var(--ink-2); }
.sok-probe .models { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 8px; }
.sok-probe .models .m { height: 20px; padding: 0 7px; display: inline-flex; align-items: center; border-radius: 6px; background: var(--fill-1); color: var(--ink-3); font: 400 10.5px/1 var(--font-mono); }
.sok-probe .models .m.hit { background: var(--success-fill); color: var(--success); }
.sok-foot { margin: 12px 0 2px; font: 400 11.5px/17px var(--font-sans); color: var(--ink-3); }
.s12 { width: 12px; height: 12px; }
</style>
