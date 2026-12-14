<script setup>
// Antigravity CLI 可用模型：读取本机 CLI 的模型清单，勾选后写进当前平台的聊天模型（保存后生效）
import { ref, computed, inject } from 'vue';
import ExtIcon from '../kit/ExtIcon.vue';
import { toast } from '../../../../lib/store.js';

const store = inject('apiStore', null);
const loading = ref(false);
const error = ref('');
const rawText = ref('');
const models = ref([]);
const picked = ref({});
const parsed = ref(false);
const loaded = ref(false);
const feedback = ref('');
let seq = 0;

const platform = computed(() => (store && typeof store.provider === 'function' ? store.provider() : null));
const joined = computed(() => new Set((platform.value && platform.value.chat_models) || []));
const rows = computed(() => models.value.map(m => ({ ...m, on: picked.value[m.id] === true, added: joined.value.has(m.id) })));
const pickedCount = computed(() => rows.value.filter(r => r.on).length);

async function loadModels() {
    if (loading.value) return;
    const my = ++seq;
    loading.value = true;
    error.value = '';
    feedback.value = '';
    rawText.value = '';
    models.value = [];
    picked.value = {};
    parsed.value = false;
    loaded.value = false;
    try {
        const res = await fetch('/api/gemini-cli/models');
        const data = await res.json().catch(() => ({}));
        if (my !== seq) return;
        if (!res.ok) throw new Error((data && data.detail) || `读取失败（HTTP ${res.status}）`);
        loaded.value = true;
        const list = (Array.isArray(data && data.models) ? data.models : [])
            .filter(m => m && String(m.id || '').trim())
            .map(m => ({ id: String(m.id).trim(), label: String(m.label || m.id).trim() || String(m.id).trim() }));
        rawText.value = String((data && data.text) || '').trim();
        // parsed=false 或没有模型都算「没解析出列表」：只展示原始输出，不当作失败
        if (!(data && data.parsed) || !list.length) return;
        parsed.value = true;
        models.value = list;
        const next = {};
        list.forEach(m => { if (!joined.value.has(m.id)) next[m.id] = true; });
        picked.value = next;
    } catch (e) {
        if (my !== seq) return;
        error.value = (e && e.message) || '读取可用模型失败';
        toast(error.value, { danger: true, icon: 'alert' });
    } finally {
        if (my === seq) loading.value = false;
    }
}

function toggle(id) {
    picked.value = { ...picked.value, [id]: !picked.value[id] };
}

function addToChat() {
    const p = platform.value;
    if (!p) return;
    const chosen = rows.value.filter(r => r.on);
    if (!chosen.length) {
        toast('请先勾选要加入的模型', { danger: true, icon: 'alert' });
        return;
    }
    const list = (Array.isArray(p.chat_models) ? p.chat_models : []).map(m => String(m || '').trim()).filter(Boolean);
    const names = (p.model_names && typeof p.model_names === 'object') ? p.model_names : {};
    let added = 0;
    chosen.forEach(m => {
        if (!list.includes(m.id)) { list.push(m.id); added += 1; }
        if (m.label && m.label !== m.id) names[m.id] = m.label;
    });
    p.chat_models = list;
    p.model_names = names;
    picked.value = {};
    feedback.value = added
        ? `已加入 ${added} 个模型，点右上角「保存」后生效。`
        : '所选模型已在聊天模型列表里，无需重复加入。';
    toast(feedback.value, { icon: 'check' });
}
</script>

<template>
    <div class="am">
        <div class="am-h">
            <div class="am-t">
                <b><ExtIcon name="sparkles" />可用模型</b>
                <span>读取本机 Antigravity CLI 能用的模型，勾选后加入当前平台的聊天模型。</span>
            </div>
            <button type="button" class="nv-btn sm" :disabled="loading || !platform" @click="loadModels">
                <span v-if="loading" class="spin sm"></span><ExtIcon v-else name="refresh" />{{ loading ? '读取中...' : '读取可用模型' }}
            </button>
        </div>
        <div v-if="!platform" class="am-note">当前没有选中的平台，无法加入聊天模型。</div>
        <div v-else-if="error" class="am-err" role="alert"><ExtIcon name="alert" /><span>{{ error }}</span></div>
        <template v-else-if="parsed">
            <div class="am-list" role="group" aria-label="可用模型">
                <button v-for="r in rows" :key="r.id" type="button" class="am-row" :class="{ on: r.on }" :aria-pressed="r.on" @click="toggle(r.id)">
                    <span class="am-ck" :class="{ on: r.on }"><ExtIcon v-if="r.on" name="check" /></span>
                    <span class="am-nm"><b>{{ r.label }}</b><span v-if="r.label !== r.id">{{ r.id }}</span></span>
                    <span v-if="r.added" class="am-tag">已在聊天模型</span>
                </button>
            </div>
            <div class="am-ft">
                <span class="am-count">已选 {{ pickedCount }} 个</span>
                <button type="button" class="nv-btn sm primary" :disabled="!pickedCount" @click="addToChat"><ExtIcon name="plus" />加入聊天模型</button>
            </div>
        </template>
        <template v-else-if="rawText">
            <div class="am-note">没有解析出模型列表，下面是 CLI 原始输出，可手动复制模型 ID 到聊天模型。</div>
            <pre class="am-pre">{{ rawText }}</pre>
        </template>
        <div v-else-if="loading" class="am-note">正在读取 Antigravity CLI 的模型列表...</div>
        <div v-else-if="loaded" class="am-note">CLI 没有返回可加入的模型。老版本 gemini CLI 可能不支持 models 子命令，请升级到 Antigravity CLI。</div>
        <div v-else class="am-note">还没有读取。点「读取可用模型」查看 CLI 当前支持的模型。</div>
        <Transition name="am-f"><div v-if="feedback" class="am-ok"><ExtIcon name="check" /><span>{{ feedback }}</span></div></Transition>
    </div>
</template>

<style scoped>
.am { display: flex; flex-direction: column; gap: 10px; min-width: 0; padding: 12px 14px; border-radius: 12px; background: var(--glass); backdrop-filter: var(--material-regular); -webkit-backdrop-filter: var(--material-regular); box-shadow: var(--shadow-float); }
.am-h { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.am-t { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.am-t b { display: inline-flex; align-items: center; gap: 6px; font: 500 12.5px/18px var(--font-sans); color: var(--ink); }
.am-t b .nv-i { width: 13px; height: 13px; color: var(--ink-3); }
.am-t span { font: 400 11.5px/17px var(--font-sans); color: var(--ink-3); }
.am-h .nv-btn { flex: none; }
.am-h .nv-btn .nv-i, .am-ft .nv-btn .nv-i { width: 13px; height: 13px; }
.am-note { font: 400 11.5px/17px var(--font-sans); color: var(--ink-3); }
.am-err { display: flex; align-items: flex-start; gap: 8px; padding: 9px 12px; border-radius: 10px; background: var(--danger-fill); font: 400 12px/18px var(--font-sans); color: var(--danger); }
.am-err .nv-i { width: 13px; height: 13px; margin-top: 2.5px; flex: none; }
.am-list { display: flex; flex-direction: column; gap: 2px; max-height: 220px; overflow-y: auto; overscroll-behavior: contain; }
.am-row { display: flex; align-items: center; gap: 10px; width: 100%; padding: 7px 10px; border: 0; border-radius: 9px; background: transparent; text-align: left; color: var(--ink); cursor: pointer; transition: background var(--duration-fast) var(--ease-out); }
.am-row:hover { background: var(--fill-1); }
.am-row.on { background: var(--fill-2); }
.am-ck { width: 16px; height: 16px; border-radius: 5px; background: var(--fill-2); display: inline-flex; align-items: center; justify-content: center; flex: none; color: var(--on-accent); transition: background var(--duration-fast); }
.am-ck.on { background: var(--accent); }
.am-ck .nv-i { width: 11px; height: 11px; stroke-width: 2.2; }
.am-nm { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.am-nm b { font: 500 12.5px/16px var(--font-sans); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.am-nm span { font: 400 10.5px/14px var(--font-mono); color: var(--ink-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.am-tag { flex: none; height: 19px; padding: 0 7px; border-radius: 99px; background: var(--fill-1); font: 400 10.5px/19px var(--font-sans); color: var(--ink-3); }
.am-ft { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.am-count { font: 400 11.5px/16px var(--font-sans); color: var(--ink-3); }
.am-pre { margin: 0; max-height: 180px; overflow: auto; overscroll-behavior: contain; padding: 10px 12px; border-radius: 10px; background: var(--fill-1); font: 400 11px/17px var(--font-mono); color: var(--ink-2); white-space: pre-wrap; overflow-wrap: anywhere; }
.am-ok { display: flex; align-items: flex-start; gap: 8px; font: 400 11.5px/17px var(--font-sans); color: var(--ink-2); }
.am-ok .nv-i { width: 13px; height: 13px; margin-top: 2px; flex: none; color: var(--ink-3); }
.spin.sm { width: 12px; height: 12px; }
.am-f-enter-active, .am-f-leave-active { transition: opacity var(--duration-fast) var(--ease-out); }
.am-f-enter-from, .am-f-leave-to { opacity: 0; }
</style>
