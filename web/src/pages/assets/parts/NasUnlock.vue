<script setup>
// 不保存密码的网盘：使用前输入一次密码解锁（服务端按会话保存，约 12 小时）。
import { onMounted, onBeforeUnmount } from 'vue';
import NvIcon from '../../../components/NvIcon.vue';
import { SRC, closeUnlock, submitUnlock } from '../lib/nasSources.js';
import { AUTH_GUIDE } from '../lib/nas.js';

function close() { closeUnlock(); }
function submit() { void submitUnlock(); }
function onKey(event) {
    if (event.key === 'Escape' && SRC.unlock.open) { event.stopPropagation(); close(); }
}
onMounted(() => document.addEventListener('keydown', onKey, true));
onBeforeUnmount(() => document.removeEventListener('keydown', onKey, true));
</script>

<template>
    <Teleport to="#nv-layer">
        <Transition name="am-sheet">
            <div v-if="SRC.unlock.open" class="nu-scrim" @click.self="close">
                <form class="nu-panel" role="dialog" aria-modal="true" aria-label="解锁网盘" @submit.prevent="submit">
                    <div class="nu-head">
                        <div class="tt">
                            <h3>{{ SRC.unlock.title || '解锁网盘' }}</h3>
                            <p>{{ SRC.unlock.desc || ('「' + SRC.unlock.name + '」没有保存密码，输入一次后本次会话可用（约 12 小时）。') }}</p>
                        </div>
                        <button type="button" class="nv-icon-btn sm round" aria-label="关闭" @click="close"><NvIcon name="x" /></button>
                    </div>
                    <div class="nu-body">
                        <label class="nu-fld">
                            <span>密码</span>
                            <input v-model="SRC.unlock.secret" class="am-inp" type="password" autocomplete="current-password" placeholder="网盘密码 / 应用专用密码" autofocus />
                        </label>
                        <p class="nu-hint"><NvIcon name="shield" />{{ AUTH_GUIDE }}</p>
                        <p v-if="SRC.unlock.error" class="nu-error">{{ SRC.unlock.error }}</p>
                    </div>
                    <div class="nu-actions">
                        <button type="button" class="nv-btn sm" @click="close">取消</button>
                        <button type="submit" class="nv-btn sm primary" :disabled="SRC.unlock.busy">
                            <span v-if="SRC.unlock.busy" class="am-spin"></span><NvIcon v-else name="key" />解锁
                        </button>
                    </div>
                </form>
            </div>
        </Transition>
    </Teleport>
</template>

<style scoped>
.nu-scrim { position: fixed; inset: 0; z-index: 2330; background: var(--scrim); backdrop-filter: var(--material-thin); -webkit-backdrop-filter: var(--material-thin); display: flex; align-items: center; justify-content: center; padding: 24px; transform: translateZ(0); will-change: transform; isolation: isolate; }
.nu-panel { width: 440px; max-width: 100%; display: flex; flex-direction: column; border-radius: 18px; background: var(--glass-strong); backdrop-filter: var(--material-thick); -webkit-backdrop-filter: var(--material-thick); box-shadow: var(--shadow-dialog); color: var(--ink); overflow: hidden; }
.nu-head { display: flex; align-items: flex-start; gap: 10px; padding: 20px 18px 10px 22px; }
.nu-head .tt { flex: 1; min-width: 0; }
h3 { margin: 0; font: 500 15px/22px var(--font-sans); letter-spacing: -.01em; }
.nu-head p { margin: 3px 0 0; font: 400 11.5px/17px var(--font-sans); color: var(--ink-3); }
.nu-body { display: flex; flex-direction: column; gap: 9px; padding: 0 22px 8px; }
.nu-fld { display: flex; flex-direction: column; gap: 6px; }
.nu-fld > span { font: 400 11.5px/16px var(--font-sans); color: var(--ink-3); }
.nu-fld .am-inp { height: 34px; background: var(--fill-1); }
.nu-fld .am-inp:focus { background: var(--fill-2); }
.nu-hint { display: flex; align-items: flex-start; gap: 6px; margin: 2px 0 0; padding: 9px 11px; border-radius: 10px; background: var(--fill-1); color: var(--ink-3); font: 400 11px/17px var(--font-sans); }
.nu-hint .nv-i { width: 13px; height: 13px; flex: none; margin-top: 2px; }
.nu-error { margin: 0; font: 400 11.5px/17px var(--font-sans); color: var(--danger); }
.nu-actions { display: flex; justify-content: flex-end; gap: 8px; padding: 10px 22px 20px; }
</style>
