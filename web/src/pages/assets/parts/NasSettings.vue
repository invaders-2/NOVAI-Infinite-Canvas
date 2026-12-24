<script setup>
// 网盘设置弹窗：用户自建 WebDAV / 群晖源。老后端没有 /api/nas/sources 时显示"当前版本不支持自定义网盘"。
import { computed, onMounted, onBeforeUnmount } from 'vue';
import NvIcon from '../../../components/NvIcon.vue';
import MenuSelect from './MenuSelect.vue';
import {
    SRC, load, closeModal, selectSource, startAdd, startEdit, cancelForm, saveForm,
    useSource, removeSource, testSource, selectedSource, isBuiltin, kindLabel, sourceTone, sourceStatusText,
    sourceName, isLocked, openUnlock, isExited, needsLogin, exitSource,
} from '../lib/nasSources.js';

const kindOptions = [
    { value: 'webdav', label: 'WebDAV（通用）' },
    { value: 'dsm', label: '群晖 DSM' },
];
const selected = computed(() => selectedSource());
// 上限只算用户自建源，内置源不占用户名额
const userCount = computed(() => SRC.sources.filter(item => !isBuiltin(item)).length);
const canAdd = computed(() => userCount.value < SRC.max);
const hasBuiltin = computed(() => SRC.sources.some(isBuiltin));
const testResult = computed(() => SRC.testResult);
const AUTH_GUIDE = '群晖开启了二步验证时，请到 DSM → 个人设置 → 安全性 → 应用专用密码，生成一个密码填在这里。';
function onKey(event) {
    if (event.key === 'Escape' && SRC.open) { event.stopPropagation(); closeModal(); }
}
onMounted(() => document.addEventListener('keydown', onKey, true));
onBeforeUnmount(() => document.removeEventListener('keydown', onKey, true));
function setKind(value) { SRC.form.kind = value; }
function close() { closeModal(); }
function use(source) { void useSource(source); }
function remove(source) { void removeSource(source); }
function unlock(source) { openUnlock(source, true); }
function exit(source) { void exitSource(source); }
function testDetail() { void testSource('detail'); }
function testForm() { void testSource('form'); }
</script>

<template>
    <Teleport to="#nv-layer">
        <Transition name="am-sheet">
            <div v-if="SRC.open" class="ns-scrim" @click.self="close">
                <div class="ns-panel" role="dialog" aria-modal="true" aria-label="网盘设置">
                    <div class="ns-head">
                        <div class="tt">
                            <h3>网盘设置</h3>
                            <p v-if="hasBuiltin">添加你自己的 WebDAV / 群晖网盘；每个账号只看得到自己的源，内置源只读。</p>
                            <p v-else>添加你自己的 WebDAV 或群晖网盘；每个账号只看得到自己的源，最多 {{ SRC.max }} 个。</p>
                        </div>
                        <button type="button" class="nv-icon-btn sm round" aria-label="关闭" @click="close"><NvIcon name="x" /></button>
                    </div>

                    <div v-if="SRC.supported === false" class="ns-unsupported">
                        <NvIcon name="cloud" />
                        <b>当前版本不支持自定义网盘</b>
                        <span>后端还没有提供网盘源接口（/api/nas/sources），接入后这里可以添加和管理自己的网盘。</span>
                        <button type="button" class="nv-btn sm" @click="close">知道了</button>
                    </div>

                    <div v-else-if="!SRC.loaded" class="ns-unsupported"><span class="am-spin"></span><b>正在读取网盘源…</b></div>

                    <div v-else class="ns-body">
                        <aside class="ns-list">
                            <div class="ns-lh">
                                <b>已添加 <em>{{ SRC.sources.length }}</em></b>
                                <button type="button" class="am-ib" title="刷新" aria-label="刷新" @click="load(true)"><NvIcon name="refresh" /></button>
                            </div>
                            <div v-for="source in SRC.sources" :key="source.id" class="ns-src" :class="{ on: SRC.selectedId === source.id }"
                                 role="button" tabindex="0" @click="selectSource(source.id)" @keydown.enter="selectSource(source.id)" @keydown.space.prevent="selectSource(source.id)">
                                <span class="ns-dot" :class="sourceTone(source)" :title="'状态：' + sourceStatusText(source)"></span>
                                <span class="ns-nm">{{ sourceName(source) }}<em v-if="isExited(source)" class="ns-lock">已退出</em><em v-else-if="isLocked(source)" class="ns-lock">未解锁</em><em v-if="source.id === SRC.activeId && !isExited(source)" class="ns-use">使用中</em></span>
                                <span v-if="isBuiltin(source)" class="nv-badge">内置</span>
                                <button v-if="!isBuiltin(source)" type="button" class="ns-quick" :title="needsLogin(source) ? '重新登录' : '退出网盘'" :aria-label="needsLogin(source) ? '重新登录' : '退出网盘'"
                                        @click.stop="needsLogin(source) ? unlock(source) : exit(source)">
                                    <NvIcon :name="needsLogin(source) ? 'key' : 'lock'" />
                                </button>
                                <small :title="source.base_url">{{ source.base_url }}</small>
                            </div>
                            <p v-if="SRC.error" class="ns-hint danger">{{ SRC.error }}</p>
                            <button type="button" class="ns-add" :disabled="!canAdd" @click="startAdd"><NvIcon name="plus" />添加网盘</button>
                            <p class="ns-hint">{{ canAdd ? '自定义网盘最多 ' + SRC.max + ' 个（内置源不占名额）' : '自定义网盘已达到 ' + SRC.max + ' 个上限' }}</p>
                        </aside>

                        <section class="ns-main">
                            <p v-if="SRC.flash" class="ns-flash"><NvIcon name="check" />{{ SRC.flash }}</p>

                            <form v-if="SRC.mode" class="ns-form" @submit.prevent="saveForm">
                                <div class="ns-fh">
                                    <b>{{ SRC.mode === 'new' ? '添加网盘' : '编辑网盘' }}</b>
                                    <button type="button" class="am-ib" title="关闭表单" aria-label="关闭表单" @click="cancelForm"><NvIcon name="x" /></button>
                                </div>
                                <div class="ns-row2">
                                    <label class="ns-fld"><span>名称</span><input v-model="SRC.form.name" class="am-inp" type="text" maxlength="60" placeholder="例如：我的私有云" /></label>
                                    <div class="ns-fld"><span>类型</span><MenuSelect :model-value="SRC.form.kind" :options="kindOptions" variant="block" @update:model-value="setKind" /></div>
                                </div>
                                <label class="ns-fld"><span>地址</span><input v-model="SRC.form.base_url" class="am-inp" type="text" placeholder="https://host:port" /></label>
                                <div class="ns-row2">
                                    <label class="ns-fld"><span>账号</span><input v-model="SRC.form.username" class="am-inp" type="text" autocomplete="off" placeholder="登录账号" /></label>
                                    <label class="ns-fld">
                                        <span>密码</span>
                                        <input v-model="SRC.form.secret" class="am-inp" type="password" autocomplete="new-password" :placeholder="SRC.hasSecret ? '已保存：••••••（留空表示不修改）' : (SRC.form.store_secret ? '登录密码' : '本次会话使用的密码（不保存）')" />
                                    </label>
                                </div>
                                <p class="ns-2fa"><NvIcon name="shield" />{{ AUTH_GUIDE }}</p>
                                <div class="ns-remember">
                                    <button type="button" class="nv-switch" :class="{ 'is-on': SRC.form.store_secret !== false }" role="switch" :aria-checked="SRC.form.store_secret !== false ? 'true' : 'false'" aria-label="记住密码" @click="SRC.form.store_secret = SRC.form.store_secret === false"></button>
                                    <div class="ns-tlst">
                                        <b>记住密码</b>
                                        <span>{{ SRC.form.store_secret === false ? '不保存密码：保存后显示「未解锁」，每次会话第一次使用需要输入一次密码。' : '密码加密保存在服务器，打开网盘就能直接浏览。' }}</span>
                                    </div>
                                </div>
                                <label class="ns-fld"><span>根目录</span><input v-model="SRC.form.root" class="am-inp" type="text" placeholder="/ 或 /素材" /></label>
                                <div class="ns-tls">
                                    <button type="button" class="nv-switch" :class="{ 'is-on': !SRC.form.verify_tls }" role="switch" :aria-checked="!SRC.form.verify_tls ? 'true' : 'false'" aria-label="跳过证书校验" @click="SRC.form.verify_tls = !SRC.form.verify_tls"></button>
                                    <div class="ns-tlst">
                                        <b>跳过证书校验</b>
                                        <span :class="{ danger: !SRC.form.verify_tls }">{{ SRC.form.verify_tls ? '默认校验 TLS 证书；自签证书连不上时再打开。' : '风险：会忽略证书错误，可能连到冒充的服务器，只建议在可信内网使用。' }}</span>
                                    </div>
                                </div>

                                <div class="ns-test">
                                    <button type="button" class="nv-btn sm" :disabled="SRC.testing" @click="testForm">
                                        <span v-if="SRC.testing && SRC.testTarget === 'form'" class="am-spin"></span><NvIcon v-else name="plug" />{{ SRC.testing && SRC.testTarget === 'form' ? '测试中' : '测试连接' }}
                                    </button>
                                    <span v-if="testResult" class="ns-result" :class="{ ok: testResult.ok, danger: !testResult.ok }">{{ testResult.text }}</span>
                                    <span v-else class="ns-hint">填好地址与账号密码后，可直接点「测试连接」验证</span>
                                </div>

                                <p v-if="SRC.saveError" class="ns-hint danger">{{ SRC.saveError }}</p>
                                <div class="ns-actions">
                                    <button type="button" class="nv-btn sm" @click="cancelForm">取消</button>
                                    <button type="submit" class="nv-btn sm primary" :disabled="SRC.saving">
                                        <span v-if="SRC.saving" class="am-spin"></span><NvIcon v-else name="save" />{{ SRC.form.store_secret === false ? '保存' : '保存并切换' }}
                                    </button>
                                </div>
                            </form>

                            <template v-else-if="selected">
                                <div class="ns-dh">
                                    <div class="tt">
                                        <b>{{ sourceName(selected) }}</b>
                                        <span>{{ kindLabel(selected.kind) }}<template v-if="isBuiltin(selected)"> · 公共只读库</template></span>
                                    </div>
                                    <span v-if="isExited(selected)" class="nv-badge danger">已退出</span>
                                    <span v-else-if="isLocked(selected)" class="nv-badge danger">未解锁</span>
                                    <span v-else-if="selected.id === SRC.activeId" class="nv-badge strong">使用中</span>
                                </div>
                                <div class="ns-kv">
                                    <div><span>地址</span><b>{{ selected.base_url }}</b></div>
                                    <div><span>账号</span><b>{{ selected.username || '未填写' }}</b></div>
                                    <div><span>密码</span><b>{{ selected.store_secret === false ? (isLocked(selected) ? '未保存（使用前解锁）' : '本次会话已解锁') : (selected.has_secret ? '••••••' : '未保存') }}</b></div>
                                    <div><span>根目录</span><b>{{ selected.root || '/' }}</b></div>
                                    <div><span>证书校验</span><b :class="{ danger: selected.options && selected.options.verify_tls === false }">{{ selected.options && selected.options.verify_tls === false ? '已跳过（有风险）' : '正常校验' }}</b></div>
                                    <div><span>状态</span><b class="ns-status"><span class="ns-dot" :class="isExited(selected) || isLocked(selected) ? 'bad' : sourceTone(selected)"></span>{{ isExited(selected) ? '已退出' : isLocked(selected) ? '未解锁' : sourceStatusText(selected) }}</b></div>
                                </div>
                                <div class="ns-detail-test">
                                    <button type="button" class="nv-btn sm" :disabled="SRC.testing" @click="testDetail">
                                        <span v-if="SRC.testing && SRC.testTarget === 'detail'" class="am-spin"></span><NvIcon v-else name="plug" />{{ SRC.testing && SRC.testTarget === 'detail' ? '测试中' : '测试连接' }}
                                    </button>
                                    <span v-if="testResult" class="ns-result" :class="{ ok: testResult.ok, danger: !testResult.ok }">{{ testResult.text }}</span>
                                </div>
                                <div class="ns-actions">
                                    <button v-if="needsLogin(selected)" type="button" class="nv-btn sm primary" @click="unlock(selected)"><NvIcon name="key" />重新登录</button>
                                    <button v-else-if="selected.id !== SRC.activeId" type="button" class="nv-btn sm primary" @click="use(selected)"><NvIcon name="check" />切换到这个网盘</button>
                                    <button v-if="!isBuiltin(selected) && !needsLogin(selected)" type="button" class="nv-btn sm" @click="exit(selected)"><NvIcon name="lock" />退出网盘</button>
                                    <template v-if="!isBuiltin(selected)">
                                        <button type="button" class="nv-btn sm" @click="startEdit(selected)"><NvIcon name="pencil" />编辑</button>
                                        <button type="button" class="nv-btn sm danger" :disabled="SRC.deleting" @click="remove(selected)">
                                            <span v-if="SRC.deleting" class="am-spin"></span><NvIcon v-else name="trash" />{{ SRC.pendingDelete === selected.id ? '确认删除' : '删除' }}
                                        </button>
                                    </template>
                                </div>
                                <p v-if="isBuiltin(selected)" class="ns-hint">公共素材库由服务器统一配置，只读，不能修改或删除，也不能上传 / 新建文件夹；可以测试连接。</p>
                                <p v-else-if="isExited(selected)" class="ns-hint">已退出网盘。退出只清登录会话，不会删除源或密码；点「重新登录」输入一次密码即可继续。</p>
                                <p v-else-if="isLocked(selected)" class="ns-hint">这个网盘不保存密码；输入一次后本次会话可用（约 12 小时），过期后需要重新解锁。</p>
                                <p v-else-if="SRC.pendingDelete === selected.id" class="ns-hint danger">再点一次「确认删除」会真正删除这个网盘和它的登录凭证；只想退出登录请点「退出网盘」。</p>
                            </template>

                            <div v-else class="ns-empty">
                                <NvIcon name="cloud" />
                                <b>还没有选择网盘</b>
                                <span>从左侧选一个网盘，或点「添加网盘」填地址和账号。</span>
                            </div>
                        </section>
                    </div>
                </div>
            </div>
        </Transition>
    </Teleport>
</template>

<style scoped>
.ns-scrim { position: fixed; inset: 0; z-index: 2320; background: var(--scrim); backdrop-filter: var(--material-thin); -webkit-backdrop-filter: var(--material-thin); display: flex; align-items: center; justify-content: center; padding: 24px; transform: translateZ(0); will-change: transform; isolation: isolate; }
.ns-panel { width: 780px; max-width: 100%; max-height: calc(100vh - 48px); display: flex; flex-direction: column; border-radius: 20px; background: var(--glass-strong); backdrop-filter: var(--material-thick); -webkit-backdrop-filter: var(--material-thick); box-shadow: var(--shadow-dialog); overflow: hidden; color: var(--ink); }
.ns-head { display: flex; align-items: flex-start; gap: 10px; padding: 22px 20px 12px 24px; }
.ns-head .tt { flex: 1; min-width: 0; }
h3 { margin: 0; font: 500 16px/24px var(--font-sans); letter-spacing: -.01em; }
.ns-head p { margin: 2px 0 0; font: 400 12px/18px var(--font-sans); color: var(--ink-3); }
.ns-body { flex: 1; min-height: 0; display: grid; grid-template-columns: 248px minmax(0, 1fr); gap: 14px; padding: 0 24px 24px; }
.ns-list { display: flex; flex-direction: column; gap: 4px; min-height: 0; overflow-y: auto; padding: 2px 2px 2px 0; scrollbar-width: thin; }
.ns-lh { display: flex; align-items: center; justify-content: space-between; height: 28px; padding: 0 4px 2px; }
.ns-lh b { font: 500 12px/1 var(--font-sans); }
.ns-lh b em { font: 400 11px/1 var(--font-mono); font-style: normal; color: var(--ink-3); margin-left: 4px; }
.ns-src { display: grid; grid-template-columns: auto 1fr auto auto; align-items: center; gap: 7px; width: 100%; padding: 8px 9px; border: 0; border-radius: 10px; background: transparent; color: var(--ink); text-align: left; cursor: pointer; transition: background var(--duration-fast); }
.ns-src:focus-visible { outline: none; background: var(--fill-1); }
.ns-quick { width: 22px; height: 22px; border: 0; border-radius: 6px; background: transparent; color: var(--ink-3); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; transition: background var(--duration-fast), color var(--duration-fast); }
.ns-quick:hover { background: var(--fill-2); color: var(--ink); }
.ns-quick .nv-i { width: 12px; height: 12px; }
.ns-src:hover { background: var(--fill-1); }
.ns-src.on { background: var(--fill-2); }
.ns-src small { grid-column: 2 / -1; min-width: 0; font: 400 10.5px/14px var(--font-mono); color: var(--ink-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ns-src .ns-nm { min-width: 0; font: 500 12.5px/17px var(--font-sans); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ns-use { font: 400 10px/1 var(--font-mono); letter-spacing: .04em; color: var(--accent); font-style: normal; margin-left: 6px; }
.ns-lock { font: 400 10px/1 var(--font-mono); letter-spacing: .04em; color: var(--danger); font-style: normal; margin-left: 6px; }
.ns-2fa { display: flex; align-items: flex-start; gap: 6px; margin: 0; padding: 9px 11px; border-radius: 10px; background: var(--fill-1); color: var(--ink-3); font: 400 11px/17px var(--font-sans); }
.ns-2fa .nv-i { width: 13px; height: 13px; flex: none; margin-top: 2px; color: var(--ink-3); }
.ns-remember { display: flex; align-items: flex-start; gap: 10px; padding: 10px 12px; border-radius: 12px; background: var(--fill-1); }
.ns-remember .nv-switch { margin-top: 1px; }
.ns-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--ink-4); flex: none; }
.ns-dot.ok { background: var(--success); }
.ns-dot.bad { background: var(--danger); }
.ns-dot.idle { background: var(--ink-4); }
.ns-add { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 32px; margin-top: 6px; border: 0; border-radius: 9px; background: var(--fill-1); color: var(--ink-2); font: 500 12px/1 var(--font-sans); cursor: pointer; transition: background var(--duration-fast), color var(--duration-fast); }
.ns-add:hover { background: var(--fill-2); color: var(--ink); }
.ns-add:disabled { color: var(--ink-4); cursor: default; }
.ns-add .nv-i { width: 13px; height: 13px; }
.ns-hint { margin: 4px 2px 0; font: 400 11px/16px var(--font-sans); color: var(--ink-3); }
.ns-hint.danger { color: var(--danger); }
.ns-main { min-height: 0; overflow-y: auto; padding: 2px 2px 2px 0; display: flex; flex-direction: column; gap: 12px; scrollbar-width: thin; }
.ns-flash { display: flex; align-items: center; gap: 6px; margin: 0; padding: 8px 10px; border-radius: 10px; background: var(--success-fill); color: var(--success); font: 400 12px/17px var(--font-sans); }
.ns-flash .nv-i { width: 13px; height: 13px; }
.ns-form { display: flex; flex-direction: column; gap: 11px; }
.ns-fh { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.ns-fh b { font: 500 13.5px/20px var(--font-sans); }
.ns-row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.ns-fld { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.ns-fld > span { font: 400 11.5px/16px var(--font-sans); color: var(--ink-3); }
.ns-fld .am-inp { height: 32px; background: var(--fill-1); }
.ns-fld .am-inp:focus { background: var(--fill-2); }
.ns-tls { display: flex; align-items: flex-start; gap: 10px; padding: 10px 12px; border-radius: 12px; background: var(--fill-1); }
.ns-tls .nv-switch { margin-top: 1px; }
.ns-tlst { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.ns-tlst b { font: 500 12px/17px var(--font-sans); }
.ns-tlst span { font: 400 11px/16px var(--font-sans); color: var(--ink-3); }
.ns-tlst span.danger { color: var(--danger); }
.ns-test { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.ns-result { font: 400 11.5px/17px var(--font-sans); }
.ns-result.ok { color: var(--success); }
.ns-result.danger { color: var(--danger); }
.ns-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 2px; }
.ns-dh { display: flex; align-items: flex-start; gap: 10px; }
.ns-dh .tt { flex: 1; min-width: 0; }
.ns-dh b { display: block; font: 500 15px/22px var(--font-sans); }
.ns-dh span { display: block; font: 400 11.5px/17px var(--font-sans); color: var(--ink-3); }
.ns-kv { display: grid; grid-template-columns: 1fr 1fr; gap: 10px 16px; padding: 12px; border-radius: 12px; background: var(--fill-1); }
.ns-kv > div { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.ns-kv span { font: 400 10.5px/14px var(--font-sans); color: var(--ink-3); }
.ns-kv b { font: 400 12px/17px var(--font-sans); overflow: hidden; text-overflow: ellipsis; }
.ns-kv b.danger { color: var(--danger); }
.ns-status { display: inline-flex; align-items: center; gap: 6px; }
.ns-detail-test { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.ns-empty, .ns-unsupported { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; padding: 36px 24px; border-radius: 14px; background: var(--fill-1); color: var(--ink-3); text-align: center; }
.ns-empty > .nv-i, .ns-unsupported > .nv-i { width: 24px; height: 24px; color: var(--ink-3); }
.ns-empty b, .ns-unsupported b { font: 500 13px/20px var(--font-sans); color: var(--ink); }
.ns-empty span, .ns-unsupported span { max-width: 420px; font: 400 12px/18px var(--font-sans); }
.ns-unsupported { margin: 0 24px 24px; }
@media (max-width: 720px) { .ns-body { grid-template-columns: 1fr; } .ns-row2, .ns-kv { grid-template-columns: 1fr; } }
</style>
