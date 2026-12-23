<script setup>
// 「快速上手」弹窗：首次打开自动弹一次（novai-visited 标记），也可从 设置 → 关于 →「快速上手」再次打开
const props = defineProps({ mode: String }); // 'quickstart' | ''
const emit = defineEmits(['close']);
</script>

<template>
    <Transition name="modal">
        <div v-if="props.mode === 'quickstart'" class="scrim" @mousedown.self="emit('close')">
            <div class="qs" role="dialog" aria-modal="true" aria-labelledby="qs-title">
                <h3 id="qs-title">欢迎使用 Shotpad</h3>
                <p>第一次用？照这三步，几分钟就能做出第一张图。</p>
                <div class="steps">
                    <div class="st"><span class="n mono">01</span><div><b>登录 Shotpad 账号</b><span>输入邮箱和验证码即可，没有账号会自动创建；积分和云端画布都跟着账号走。</span></div></div>
                    <div class="st"><span class="n mono">02</span><div><b>在首页写一句需求，或挑一个模板 / 技能</b><span>画布助手会帮你把节点和连线搭好；也可以新建空白画布，自己拖节点。</span></div></div>
                    <div class="st"><span class="n mono">03</span><div><b>在画布上选中节点，点运行</b><span>生成结果留在画布里，也会自动收进素材库。</span></div></div>
                </div>
                <div class="qs-f"><a class="qs-link" href="https://shotpad.cn/docs" target="_blank" rel="noopener">查看图文教程 ↗</a><button type="button" class="nv-btn primary" @click="emit('close')">开始体验</button></div>
            </div>
        </div>
    </Transition>
</template>

<style scoped>
/* 全屏 backdrop-filter 在 Electron/macOS 上会逐帧重采样下层（表现为闪烁），提独立合成层隔离；transform 不影响 flex 居中 */
.scrim { position: fixed; inset: 0; z-index: 2600; background: var(--scrim); backdrop-filter: var(--material-thin); -webkit-backdrop-filter: var(--material-thin); display: flex; align-items: center; justify-content: center; padding: 24px; transform: translateZ(0); will-change: transform; isolation: isolate; }
.qs { width: min(480px, 100%); padding: 28px; border-radius: 20px; background: var(--solid); box-shadow: var(--shadow-dialog); }
.qs h3 { margin: 0; font: 500 18px/26px var(--font-sans); }
.qs > p { margin: 4px 0 20px; font: 400 12.5px/19px var(--font-sans); color: var(--ink-3); }
.steps { display: flex; flex-direction: column; gap: 14px; }
.st { display: flex; gap: 14px; }
.st .n { font: 400 11px/20px var(--font-mono); color: var(--ink-4); }
.st b { display: block; font: 500 13px/20px var(--font-sans); }
.st span { font: 400 12px/18px var(--font-sans); color: var(--ink-3); }
.qs-f { margin-top: 24px; display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.qs-link { font: 400 12px/18px var(--font-sans); color: var(--ink-3); text-decoration: none; }
.qs-link:hover { color: var(--ink); }
.modal-enter-active, .modal-leave-active { transition: opacity var(--duration-base) var(--ease-out); }
.modal-enter-active .qs { animation: nv-dialog-in var(--duration-slow) var(--ease-sheet) both; }
.modal-enter-from, .modal-leave-to { opacity: 0; }
</style>
