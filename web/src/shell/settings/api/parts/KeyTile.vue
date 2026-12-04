<script setup>
// API Key 卡片：普通平台一行 Key（显示 / 粘贴 / 保存 / 清除）；CLI 平台只需占位文案
import { computed, inject } from 'vue';
import AIcon from './AIcon.vue';
import { t } from '../../../../lib/store.js';

const store = inject('apiStore');
const S = store.S;
const it = store.item;
const fl = store.flags;

const placeholder = computed(() => {
    const p = it.value; if (!p) return '';
    if (fl.value.isJimeng) return '即梦 CLI 使用本机 dreamina login，无需 API Key';
    if (fl.value.isCodex) return 'GPT CLI 使用本机登录态，无需 API Key';
    if (fl.value.isGeminiCli) return 'Antigravity CLI 使用本机 agy 登录态，无需 API Key';
    return p.has_key ? `${t('api.keepCurrentKey', '保持当前 Key')} ${p.key_preview || ''}` : t('api.enterKey', '输入 API Key');
});
// 右上角状态：已保存时是一枚标签，否则是提示文字
const hint = computed(() => {
    const p = it.value; if (!p) return { text: '', saved: false };
    if (p.has_key) return { text: `${t('api.keySaved', '当前 Key 已保存：')}${p.key_env || 'API/.env'}`, saved: true };
    return { text: t('api.noKey', '还没有保存 Key。'), saved: false };
});
</script>

<template>
    <div class="tile s2 key">
        <div class="th"><AIcon name="key" /><span>API Key</span>
            <span v-if="hint.text" class="r" :class="{ tag: hint.saved }">{{ hint.text }}</span>
        </div>

        <div class="kline">
            <label class="inp">
                <input v-model="S.form.key" :type="S.keyRevealed ? 'text' : 'password'" autocomplete="off" spellcheck="false" :placeholder="placeholder" aria-label="API Key">
                <button type="button" class="ib" :class="{ on: S.keyRevealed }" title="显示 / 隐藏" @click="S.keyRevealed = !S.keyRevealed"><AIcon :name="S.keyRevealed ? 'eyeoff' : 'eye'" /></button>
                <button type="button" class="ib" title="从剪贴板粘贴" @click="store.pasteKey()"><AIcon name="paste" /></button>
            </label>
            <button type="button" class="kb dark" :title="t('api.saveKeyTitle', '保存 Key')" :disabled="S.saving" @click="store.saveKeyOnly()"><span v-if="S.saving" class="spin sm"></span><AIcon v-else name="check" /></button>
            <button type="button" class="kb ghost" :title="t('api.clearKeyTitle', '清除 Key')" @click="store.clearKeyOnly()"><AIcon name="trash" /></button>
        </div>
        <div class="sub">Key 写入后端 env，页面不会回显完整内容</div>
    </div>
</template>

<style scoped>
.tile { position: relative; background: var(--fill-1); border-radius: 14px; padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.th { display: flex; align-items: center; gap: 7px; font: 500 12px/16px var(--font-sans); color: var(--ink-2); min-width: 0; }
.th .nv-i { width: 14px; height: 14px; color: var(--ink-3); flex: none; }
.th .r { margin-left: auto; font: 400 11px/14px var(--font-sans); color: var(--ink-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.th .r.tag { height: 18px; line-height: 18px; padding: 0 7px; border-radius: 99px; background: var(--solid); color: var(--ink-2); }
.kline { display: flex; align-items: center; gap: 6px; }
.inp { flex: 1; min-width: 0; height: 32px; display: flex; align-items: center; gap: 2px; padding: 0 4px 0 10px; border-radius: 8px; background: var(--solid); transition: box-shadow 160ms; }
.inp:focus-within { background: var(--fill-2); box-shadow: none; }
.inp input { flex: 1; min-width: 0; height: 100%; border: 0; outline: 0; background: transparent; font: 400 12px/1 var(--font-mono); color: var(--ink); }
.inp input::placeholder { font-family: var(--font-sans); color: var(--ink-4); }
.ib { width: 24px; height: 24px; border: 0; padding: 0; border-radius: 6px; background: transparent; color: var(--ink-3); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; flex: none; }
.ib:hover, .ib.on { background: var(--fill-1); color: var(--ink); }
.ib .nv-i { width: 13px; height: 13px; }
.kb { width: 32px; height: 32px; border: 0; padding: 0; border-radius: 8px; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; flex: none; transition: background 120ms, transform 100ms; }
.kb:active { transform: scale(.94); }
.kb .nv-i { width: 14px; height: 14px; }
.kb.dark { background: var(--accent); color: var(--on-accent); }
.kb.dark:disabled { background: var(--fill-2); color: var(--ink-4); cursor: default; }
.kb.ghost { background: transparent; color: var(--ink-3); }
.kb.ghost:hover { background: var(--fill-2); color: var(--danger); }
.spin.sm { width: 12px; height: 12px; }
.sub { font: 400 11.5px/17px var(--font-sans); color: var(--ink-3); }
</style>
