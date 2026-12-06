<script setup>
// 编辑资料弹窗（M4）：资料表单（昵称 / 简介 / 社交 / 地区 / 职业）、头像与账户设置。
// 头像走既有的 ProfileDialog（取景裁切 + 压到 200KB），账户相关沿用 lib/auth.js 与旧页面一致的接口。
import { computed, onMounted, ref, watch } from 'vue';
import NvIcon from '../../components/NvIcon.vue';
import NvSwitch from '../../components/NvSwitch.vue';
import ProfileDialog from '../../shell/ProfileDialog.vue';
import DeleteAccountDialog from './DeleteAccountDialog.vue';
import { bumpCommunity, state, toast } from '../../lib/store.js';
import { communityApi } from '../../lib/community.js';
import { auth, getAuthSettings, setInviteRequired, createInvite, logout as authLogout, openAuth } from '../../lib/auth.js';
import { cloud, fetchCloudProfile, loadCloud, saveCloudProfile } from '../../lib/cloud.js';

const REGIONS = [
    { name: '中国', cities: ['北京', '上海', '广州', '深圳', '杭州', '成都', '重庆', '武汉', '西安', '南京', '苏州', '天津', '长沙', '郑州', '青岛', '厦门', '福州', '合肥', '济南', '昆明', '大连', '宁波', '无锡', '东莞', '佛山', '沈阳', '哈尔滨', '南昌'] },
    { name: '中国香港', cities: ['香港'] },
    { name: '中国澳门', cities: ['澳门'] },
    { name: '中国台湾', cities: ['台北', '台中', '高雄', '台南'] },
    { name: '美国', cities: ['纽约', '洛杉矶', '旧金山', '西雅图', '芝加哥', '波士顿', '奥斯汀', '迈阿密'] },
    { name: '加拿大', cities: ['多伦多', '温哥华', '蒙特利尔', '卡尔加里', '渥太华'] },
    { name: '英国', cities: ['伦敦', '曼彻斯特', '爱丁堡', '伯明翰', '格拉斯哥'] },
    { name: '法国', cities: ['巴黎', '里昂', '马赛', '图卢兹', '尼斯'] },
    { name: '德国', cities: ['柏林', '慕尼黑', '汉堡', '法兰克福', '科隆'] },
    { name: '荷兰', cities: ['阿姆斯特丹', '鹿特丹', '海牙', '乌得勒支'] },
    { name: '西班牙', cities: ['马德里', '巴塞罗那', '瓦伦西亚', '塞维利亚'] },
    { name: '意大利', cities: ['罗马', '米兰', '佛罗伦萨', '都灵'] },
    { name: '瑞士', cities: ['苏黎世', '日内瓦', '伯尔尼', '巴塞尔'] },
    { name: '瑞典', cities: ['斯德哥尔摩', '哥德堡', '马尔默'] },
    { name: '丹麦', cities: ['哥本哈根', '奥胡斯'] },
    { name: '爱尔兰', cities: ['都柏林', '科克', '高威'] },
    { name: '俄罗斯', cities: ['莫斯科', '圣彼得堡', '新西伯利亚'] },
    { name: '日本', cities: ['东京', '大阪', '京都', '横滨', '名古屋', '福冈', '札幌'] },
    { name: '韩国', cities: ['首尔', '釜山', '仁川', '大邱'] },
    { name: '新加坡', cities: ['新加坡'] },
    { name: '马来西亚', cities: ['吉隆坡', '槟城', '新山'] },
    { name: '泰国', cities: ['曼谷', '清迈', '普吉'] },
    { name: '越南', cities: ['河内', '胡志明市', '岘港'] },
    { name: '印度尼西亚', cities: ['雅加达', '巴厘岛', '泗水'] },
    { name: '印度', cities: ['孟买', '新德里', '班加罗尔', '海得拉巴'] },
    { name: '阿联酋', cities: ['迪拜', '阿布扎比'] },
    { name: '澳大利亚', cities: ['悉尼', '墨尔本', '布里斯班', '珀斯'] },
    { name: '新西兰', cities: ['奥克兰', '惠灵顿', '基督城'] },
    { name: '巴西', cities: ['圣保罗', '里约热内卢', '巴西利亚'] },
    { name: '墨西哥', cities: ['墨西哥城', '瓜达拉哈拉', '蒙特雷'] },
];

const props = defineProps({ me: { type: Object, default: () => ({}) } });
const emit = defineEmits(['close', 'saved']);

const nickname = ref(String((props.me && props.me.nickname) || ''));
const avatar = ref(String((props.me && props.me.avatar) || ''));
const storedProfile = (props.me && props.me.profile && typeof props.me.profile === 'object') ? props.me.profile : {};
const bio = ref(String(storedProfile.bio || ''));
const socialLinks = ref(Array.isArray(storedProfile.social_links)
    ? storedProfile.social_links.filter(link => typeof link === 'string' && link.trim()).slice(0, 5)
    : []);
const socialInput = ref('');
const country = ref(String(storedProfile.country || ''));
const city = ref(String(storedProfile.city || ''));
const profession = ref(String(storedProfile.profession || ''));
const saving = ref(false);
const avatarOpen = ref(false);
const credits = ref(null);

const me = computed(() => (auth.loggedIn ? auth.user : null));
// 登录 NOVAI 云账号后，昵称/头像走云端；未登录维持本地 /api/lan/me
const cloudLoggedIn = computed(() => !!cloud.loggedIn);
const cloudProfile = ref(null);
const cloudLoading = ref(false);
const authOn = computed(() => !!(me.value && me.value.username));
const accountsOn = computed(() => auth.mode !== 'off');
const roleText = computed(() => ({ admin: '管理员', team: '团队', user: '普通用户' }[(me.value && me.value.role) || ''] || '用户'));
// 注销成功后 auth.user 会立刻清空，模板里不能再直接读 me.username
const myName = computed(() => String((me.value && me.value.username) || ''));
const isAdmin = computed(() => !!(me.value && me.value.role === 'admin'));
const avatarSrc = computed(() => (String(avatar.value || '').startsWith('data:') ? avatar.value : ''));
const avatarText = computed(() => {
    const text = String(avatar.value || '').trim();
    if (text && !text.startsWith('data:')) return [...text].slice(0, 2).join('');
    return [...(nickname.value.trim() || '我')][0];
});
const creditText = computed(() => {
    const value = Number(credits.value && credits.value.balance);
    return Number.isFinite(value) ? value.toFixed(2) : '';
});
const emailText = computed(() => (cloudLoggedIn.value ? String(cloud.email || '') : ''));
const emailNote = computed(() => (cloudLoggedIn.value ? '用于登录，暂不支持在此修改。' : '登录 NOVAI 账号后显示登录邮箱'));
const countryOptions = computed(() => {
    const names = REGIONS.map(region => region.name);
    return country.value && !names.includes(country.value) ? [country.value].concat(names) : names;
});
const cityOptions = computed(() => {
    const region = REGIONS.find(item => item.name === country.value);
    const names = region ? region.cities.slice() : [];
    return city.value && !names.includes(city.value) ? [city.value].concat(names) : names;
});

watch(() => props.me, next => {
    if (!next || cloud.loggedIn) return;
    nickname.value = String(next.nickname || '');
    avatar.value = String(next.avatar || '');
});

watch(country, next => {
    if (!next) {
        city.value = '';
        return;
    }
    const region = REGIONS.find(item => item.name === next);
    if (region && !region.cities.includes(city.value)) city.value = '';
});

/** 已登录云账号：打开时拉云端资料覆盖本地显示；拉不到就保持现有值（保存仍走云端）。 */
async function loadCloudProfile() {
    if (cloudLoading.value) return;
    cloudLoading.value = true;
    try {
        await loadCloud();
        for (let i = 0; i < 20 && cloud.loading; i++) {
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        if (!cloud.loggedIn) return;
        const profile = await fetchCloudProfile();
        cloudProfile.value = profile;
        nickname.value = String(profile.nickname || '');
        avatar.value = String(profile.avatar || '');
        bio.value = String(profile.bio || '');
        socialLinks.value = Array.isArray(profile.social_links) ? profile.social_links.slice(0, 5) : [];
        country.value = String(profile.country || '');
        city.value = String(profile.city || '');
        profession.value = String(profile.profession || '');
    } catch (e) {
        // 网关没就绪 / 离线：不挡编辑，保存时会给出明确错误
    } finally {
        cloudLoading.value = false;
    }
}

function addSocial() {
    const text = socialInput.value.trim();
    if (!text) return;
    if (text.length > 300) { toast('社交链接每条最多 300 字', { danger: true }); return; }
    if (socialLinks.value.includes(text)) { socialInput.value = ''; return; }
    if (socialLinks.value.length >= 5) { toast('社交媒体最多 5 条', { danger: true }); return; }
    socialLinks.value.push(text);
    socialInput.value = '';
}

function removeSocial(index) {
    socialLinks.value.splice(index, 1);
}

function currentProfile() {
    return {
        bio: bio.value.trim(),
        social_links: socialLinks.value.slice(0, 5),
        country: country.value,
        city: country.value ? city.value : '',
        profession: profession.value.trim(),
    };
}

async function putLanProfile(body) {
    const response = await fetch('/api/lan/me', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(String((data && data.detail) || '保存失败'));
    return data;
}

async function save() {
    if (saving.value) return;
    const name = nickname.value.trim();
    if (!name) { toast('用户名不能为空', { danger: true }); return; }
    if (bio.value.length > 200) { toast('个人简介最多 200 字', { danger: true }); return; }
    if (socialLinks.value.length > 5) { toast('社交媒体最多 5 条', { danger: true }); return; }
    saving.value = true;
    const profile = currentProfile();
    try {
        if (cloudLoggedIn.value) {
            const saved = await saveCloudProfile({ nickname: name, avatar: avatar.value || '', ...profile });
            cloudProfile.value = saved;
            toast('资料已保存');
            emit('saved', { cloud: true, profile: saved });
            emit('close');
            return;
        }
        const data = await putLanProfile({ nickname: name, avatar: avatar.value || '', profile });
        toast('资料已保存');
        emit('saved', (data && data.me) || null);
        emit('close');
    } catch (e) {
        toast(e.message || '保存失败', { danger: true });
    } finally {
        saving.value = false;
    }
}

function onAvatarSaved(next) {
    avatarOpen.value = false;
    if (!(next && typeof next === 'object')) return;
    avatar.value = String(next.avatar || '');
    // 云端模式只把头像交回本弹窗，等用户点「保存」再 PUT 云端；不写本地 lan 文件
    if (cloudLoggedIn.value) return;
    emit('saved', next);
}

/* ── 账户 ── */
function go(path) { location.assign(path); }
/** 修改密码 / 我的账户：统一打开设置里的「用户」面板（先关掉本弹窗，避免叠两层）。 */
function openUserSettings() {
    emit('close');
    state.settingsTab = 'user';
    state.settingsOpen = true;
}
async function doLogout() {
    await authLogout();
    toast('已退出登录');
    emit('close');
}

/* ── 管理员：开放注册 / 邀请码 ── */
const openReg = ref(false);
const regBusy = ref(false);
const lastInvite = ref('');
const deleteOpen = ref(false);
watch(isAdmin, async yes => {
    if (!yes) return;
    try { openReg.value = !(await getAuthSettings()).invite_required; } catch (e) { /* 读不到就保持默认 */ }
}, { immediate: true });
async function toggleOpenReg(value) {
    if (regBusy.value) return;
    regBusy.value = true;
    const previous = openReg.value;
    openReg.value = value;
    try {
        const required = await setInviteRequired(!value);
        openReg.value = !required;
        toast(required ? '已改为凭邀请码注册' : '已开放注册，不需要邀请码');
    } catch (e) {
        openReg.value = previous;
        toast(e.message || '保存失败', { danger: true });
    } finally {
        regBusy.value = false;
    }
}
async function newInvite() {
    try {
        const invite = await createInvite({ uses: 1, days: 7, role: 'user' });
        lastInvite.value = invite && invite.code ? String(invite.code) : '';
        if (!lastInvite.value) return;
        try { await navigator.clipboard.writeText(lastInvite.value); toast('邀请码已复制：' + lastInvite.value); }
        catch (e) { toast('邀请码：' + lastInvite.value + '（没能自动复制，请手动记下）'); }
    } catch (e) {
        toast(e.message || '生成失败', { danger: true });
    }
}

async function loadCredits() {
    if (window.NOVAI_CREDITS) { credits.value = window.NOVAI_CREDITS.state; return; }
    try {
        const response = await fetch('/api/credits/me', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
        if (!response.ok) return;
        const data = await response.json();
        if (!data || data.auth_enabled === false || typeof data.balance === 'undefined' || data.enabled === false) return;
        credits.value = { balance: Number(data.balance) || 0 };
    } catch (e) { /* 积分关闭或不可用：不展示 */ }
}

/* ── 已屏蔽的作者：这里可以解除（接口 POST /api/community/block blocked:false） ── */
const blocked = ref([]);
const unblocking = ref('');
async function loadBlocked() {
    try {
        const data = await communityApi('/profile');
        blocked.value = Array.isArray(data.blocked_authors) ? data.blocked_authors : [];
    } catch (e) { blocked.value = []; }
}
async function unblock(entry) {
    if (unblocking.value) return;
    unblocking.value = String(entry.account_id || '');
    try {
        await communityApi('/block', { method: 'POST', body: { account_id: entry.account_id, blocked: false } });
        blocked.value = blocked.value.filter(row => row.account_id !== entry.account_id);
        bumpCommunity();
        toast('已解除屏蔽');
    } catch (e) {
        toast(e.message || '解除失败', { danger: true });
    } finally {
        unblocking.value = '';
    }
}

function onKey(event) { if (event.key === 'Escape') emit('close'); }
onMounted(() => {
    document.addEventListener('keydown', onKey);
    loadCredits();
    loadBlocked();
    loadCloudProfile();
});
</script>

<template>
    <Teleport to="#nv-layer">
        <div class="pe-scrim" @click="emit('close')"></div>
        <div class="pe" role="dialog" aria-modal="true" aria-label="编辑资料">
            <button type="button" class="pe-x" aria-label="关闭" @click="emit('close')"><NvIcon name="x" :size="16" /></button>
            <div class="pe-body">
                <div class="pe-id">
                    <span class="pe-av">
                        <img v-if="avatarSrc" :src="avatarSrc" alt="" />
                        <template v-else>{{ avatarText }}</template>
                    </span>
                    <div class="pe-id-tx">
                        <b class="pe-id-name">{{ nickname.trim() || '未命名' }}</b>
                        <small class="pe-id-note">建议正方形图片，最大 5 MB。</small>
                        <button type="button" class="pe-avatar-btn" @click="avatarOpen = true">更换头像</button>
                    </div>
                </div>

                <div class="pe-form">
                    <div class="pe-frow">
                        <label class="pe-flabel" for="pe-nickname"><span class="pe-flabel-tx">用户名<em class="pe-req">*</em></span></label>
                        <div class="pe-fctl">
                            <input id="pe-nickname" v-model="nickname" class="pe-input" maxlength="40" placeholder="例如 Weiping" @keydown.enter="save" />
                        </div>
                    </div>
                    <div class="pe-frow">
                        <label class="pe-flabel" for="pe-bio">
                            <span class="pe-flabel-tx">个人简介</span>
                            <small class="pe-count">{{ bio.length }}/200</small>
                        </label>
                        <div class="pe-fctl">
                            <textarea id="pe-bio" v-model="bio" class="pe-textarea" maxlength="200" placeholder="介绍一下自己"></textarea>
                        </div>
                    </div>
                    <div class="pe-frow">
                        <label class="pe-flabel" for="pe-social">
                            <span class="pe-flabel-tx">社交媒体</span>
                            <small class="pe-count">{{ socialLinks.length }}/5</small>
                        </label>
                        <div class="pe-fctl">
                            <div v-if="socialLinks.length" class="pe-links">
                                <div v-for="(link, index) in socialLinks" :key="link + index" class="pe-link">
                                    <span class="pe-link-tx">{{ link }}</span>
                                    <button type="button" class="pe-link-x" aria-label="移除这条链接" @click="removeSocial(index)"><NvIcon name="x" :size="12" /></button>
                                </div>
                            </div>
                            <div class="pe-social">
                                <input id="pe-social" v-model="socialInput" class="pe-social-inp" maxlength="300" placeholder="在此粘贴社交主页链接" @keydown.enter.prevent="addSocial" />
                                <button type="button" class="pe-plus" aria-label="添加社交链接" :disabled="socialLinks.length >= 5" @click="addSocial"><NvIcon name="plus" :size="16" /></button>
                            </div>
                        </div>
                    </div>
                    <div class="pe-frow">
                        <label class="pe-flabel" for="pe-country"><span class="pe-flabel-tx">国家 / 地区</span></label>
                        <div class="pe-fctl">
                            <select id="pe-country" v-model="country" class="pe-input pe-select" :class="{ 'is-empty': !country }">
                                <option value="">国家</option>
                                <option v-for="name in countryOptions" :key="name" :value="name">{{ name }}</option>
                            </select>
                        </div>
                    </div>
                    <div class="pe-frow">
                        <label class="pe-flabel" for="pe-city"><span class="pe-flabel-tx">城市</span></label>
                        <div class="pe-fctl">
                            <select id="pe-city" v-model="city" class="pe-input pe-select" :class="{ 'is-empty': !city }" :disabled="!country || !cityOptions.length">
                                <option value="">城市</option>
                                <option v-for="name in cityOptions" :key="name" :value="name">{{ name }}</option>
                            </select>
                        </div>
                    </div>
                    <div class="pe-frow">
                        <label class="pe-flabel" for="pe-profession"><span class="pe-flabel-tx">身份 / 职业</span></label>
                        <div class="pe-fctl">
                            <input id="pe-profession" v-model="profession" class="pe-input" maxlength="60" placeholder="写点什么，让大家更了解你" />
                        </div>
                    </div>
                    <div class="pe-frow">
                        <label class="pe-flabel" for="pe-email"><span class="pe-flabel-tx">邮箱</span></label>
                        <div class="pe-fctl">
                            <input id="pe-email" class="pe-input pe-readonly" :value="emailText" readonly />
                            <small class="pe-help">{{ emailNote }}</small>
                        </div>
                    </div>
                </div>

                <section class="pe-account">
                    <div class="pe-acct-hd">账户</div>
                    <div class="pe-rows">
                        <div v-if="authOn && creditText" class="pe-row-line"><span>积分</span><b class="pe-credit mono">{{ creditText }}</b></div>
                        <template v-if="authOn">
                            <div class="pe-row-line"><span>{{ me.username }} · {{ roleText }}</span><button type="button" class="nv-btn sm" @click="openUserSettings">我的账户</button></div>
                            <div class="pe-row-line"><span>修改密码</span><button type="button" class="nv-btn sm" @click="openUserSettings">去修改</button></div>
                            <div v-if="isAdmin" class="pe-row-line"><span>管理后台</span><button type="button" class="nv-btn sm" @click="go('/admin')">打开</button></div>
                            <div class="pe-row-line"><span>退出登录</span><button type="button" class="nv-btn sm danger" @click="doLogout">退出</button></div>
                        </template>
                        <template v-else-if="accountsOn">
                            <div class="pe-row-line"><span>未登录 · 不登录也能照常本机使用，登录后可用共享、协作等账号功能</span>
                                <span class="acts"><button type="button" class="nv-btn sm" @click="openAuth('register')">注册</button><button type="button" class="nv-btn sm primary" @click="openAuth('login')">登录</button></span>
                            </div>
                        </template>
                        <div v-else class="pe-row-line"><span>本机模式 · 数据只存在这台电脑</span></div>
                    </div>

                    <div v-if="blocked.length" class="pe-blocked">
                        <div class="pe-blocked-hd">已屏蔽的作者 · {{ blocked.length }}</div>
                        <div v-for="entry in blocked" :key="entry.account_id" class="pe-blocked-row">
                            <span class="tx"><b>{{ entry.nickname || '未知作者' }}</b><small class="mono">{{ entry.account_id }}</small></span>
                            <button type="button" class="nv-btn sm" :disabled="unblocking === entry.account_id" @click="unblock(entry)">{{ unblocking === entry.account_id ? '解除中…' : '解除' }}</button>
                        </div>
                        <p class="pe-blocked-note">解除后这位作者的作品会重新出现在社区里。</p>
                    </div>

                    <div v-if="isAdmin" class="pe-admin">
                        <div class="pe-row-line">
                            <span class="two">开放注册<small>打开后不需要邀请码；关闭时凭邀请码注册</small></span>
                            <NvSwitch :model-value="openReg" label="开放注册" :disabled="regBusy" @update:model-value="toggleOpenReg" />
                        </div>
                        <div class="pe-row-line">
                            <span class="two">邀请码<small>{{ lastInvite ? '刚生成：' + lastInvite + '（7 天内可用 1 次）' : '生成一个 7 天内可用 1 次的邀请码' }}</small></span>
                            <button type="button" class="nv-btn sm" @click="newInvite">生成并复制</button>
                        </div>
                    </div>

                    <!-- 注销：单独放最下面，弱化样式 + 危险色，不和正常操作并排 -->
                    <div v-if="authOn" class="pe-danger">
                        <button type="button" id="delete-account-open" class="pe-danger-link" @click="deleteOpen = true">注销账号</button>
                        <small>永久删除账号和名下画布，不可恢复</small>
                    </div>
                </section>
            </div>
            <footer class="pe-f">
                <button type="button" class="pe-cancel" @click="emit('close')">取消</button>
                <button type="button" class="nv-btn primary pe-save" :disabled="saving" @click="save">{{ saving ? '保存中…' : '保存' }}</button>
            </footer>
            <ProfileDialog v-if="avatarOpen" :nickname="nickname" :avatar="avatar" :remote="cloudLoggedIn" @close="avatarOpen = false" @saved="onAvatarSaved" />
            <DeleteAccountDialog v-if="deleteOpen" :username="myName" @close="deleteOpen = false" />
        </div>
    </Teleport>
</template>

<style scoped>
.pe-scrim { position: fixed; inset: 0; z-index: 84; background: var(--scrim); backdrop-filter: var(--material-thin); -webkit-backdrop-filter: var(--material-thin); }
.pe { position: fixed; left: 50%; top: 50%; z-index: 85; transform: translate(-50%, -50%); width: min(880px, calc(100vw - 48px)); max-height: min(880px, calc(100vh - 72px)); display: flex; flex-direction: column; overflow: hidden;
    border-radius: 20px; color: var(--ink); font-family: var(--font-sans); background: color-mix(in srgb, var(--solid) 96%, transparent); backdrop-filter: blur(44px) saturate(190%); -webkit-backdrop-filter: blur(44px) saturate(190%); box-shadow: var(--shadow-dialog); -webkit-app-region: no-drag; }
html.theme-dark .pe, [data-theme=dark] .pe { background: rgba(24, 24, 24, 0.95); }
.pe-x { position: absolute; top: 14px; right: 14px; z-index: 1; width: 32px; height: 32px; border: 0; border-radius: 50%; background: transparent; color: var(--ink-3); display: flex; align-items: center; justify-content: center; cursor: pointer; -webkit-app-region: no-drag;
    transition: background var(--duration-fast) var(--ease-out), color var(--duration-fast) var(--ease-out); }
.pe-x:hover { background: var(--fill-1); color: var(--ink); }

.pe-body { flex: 1; min-height: 0; overflow-y: auto; padding: 32px 40px; display: flex; flex-direction: column; gap: 32px;
    -webkit-mask-image: linear-gradient(to bottom, rgba(0, 0, 0, 0) 0, #000 16px, #000 calc(100% - 20px), rgba(0, 0, 0, 0) 100%);
    mask-image: linear-gradient(to bottom, rgba(0, 0, 0, 0) 0, #000 16px, #000 calc(100% - 20px), rgba(0, 0, 0, 0) 100%); }
.pe-id { display: flex; align-items: flex-start; gap: 24px; padding-right: 44px; }
.pe-av { width: 88px; height: 88px; flex: none; border-radius: 50%; overflow: hidden; background: var(--fill-1); display: inline-flex; align-items: center; justify-content: center; font: 500 34px/1 var(--font-sans); color: var(--ink-2); }
.pe-av img { width: 100%; height: 100%; object-fit: cover; display: block; }
.pe-id-tx { flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 6px; padding-top: 4px; }
.pe-id-name { max-width: 100%; font: 600 20px/28px var(--font-sans); letter-spacing: -0.015em; color: var(--ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pe-id-note { font: 400 12px/18px var(--font-sans); color: var(--ink-3); }
.pe-avatar-btn { margin-top: 4px; height: 34px; padding: 0 16px; border: 0; border-radius: 999px; background: var(--fill-1); color: var(--ink); font: 500 13px/1 var(--font-sans); cursor: pointer;
    transition: background var(--duration-fast) var(--ease-out); }
.pe-avatar-btn:hover { background: var(--fill-2); }

.pe-form { display: flex; flex-direction: column; gap: 28px; }
.pe-frow { display: grid; grid-template-columns: 150px minmax(0, 1fr); column-gap: 24px; align-items: start; }
.pe-flabel { display: flex; flex-direction: column; gap: 2px; padding-top: 16px; font: 500 13px/20px var(--font-sans); color: var(--ink-2); }
.pe-flabel-tx { display: flex; align-items: baseline; gap: 2px; }
.pe-req { font-style: normal; color: var(--danger); }
.pe-count { font: 400 12px/16px var(--font-sans); color: var(--ink-3); font-variant-numeric: tabular-nums; }
.pe-fctl { display: flex; flex-direction: column; gap: 6px; min-width: 0; }

.pe-input { width: 100%; height: 52px; padding: 0 16px; border: 0; border-radius: 12px; background-color: var(--fill-1); color: var(--ink); font: 400 14px/1.2 var(--font-sans); outline: none;
    transition: background-color var(--duration-fast) var(--ease-out); }
.pe-input:hover { background-color: var(--fill-2); }
.pe-input:focus { background-color: var(--fill-2); }
.pe-input::placeholder { color: var(--ink-4); }
.pe-textarea { width: 100%; height: 140px; padding: 14px 16px; border: 0; border-radius: 12px; background-color: var(--fill-1); color: var(--ink); font: 400 14px/22px var(--font-sans); outline: none; resize: none;
    transition: background-color var(--duration-fast) var(--ease-out); }
.pe-textarea:hover { background-color: var(--fill-2); }
.pe-textarea:focus { background-color: var(--fill-2); }
.pe-textarea::placeholder { color: var(--ink-4); }

.pe-select { padding-right: 44px; cursor: pointer; appearance: none; -webkit-appearance: none;
    background-image: var(--select-caret, url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='%23737373' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E"));
    background-repeat: no-repeat; background-position: calc(100% - 16px) 50%; background-size: 14px; }
.pe-select.is-empty { color: var(--ink-4); }
.pe-select option { color: var(--ink); background: var(--solid); }
.pe-select:disabled { color: var(--ink-4); cursor: default; }
.pe-select:disabled:hover { background-color: var(--fill-1); }
.pe-readonly { color: var(--ink-3); cursor: default; }
.pe-readonly:hover, .pe-readonly:focus { background-color: var(--fill-1); }
.pe-help { font: 400 12px/16px var(--font-sans); color: var(--ink-3); }

.pe-links { display: flex; flex-direction: column; gap: 2px; margin-bottom: 8px; }
.pe-link { display: flex; align-items: center; gap: 10px; min-height: 28px; font: 400 12px/18px var(--font-sans); color: var(--ink-2); }
.pe-link-tx { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pe-link-x { width: 22px; height: 22px; flex: none; border: 0; border-radius: 50%; background: transparent; color: var(--ink-4); display: inline-flex; align-items: center; justify-content: center; cursor: pointer;
    transition: background var(--duration-fast) var(--ease-out), color var(--duration-fast) var(--ease-out); }
.pe-link-x:hover { background: var(--fill-2); color: var(--ink); }
.pe-social { position: relative; display: flex; align-items: center; height: 52px; border-radius: 12px; background-color: var(--fill-1); transition: background-color var(--duration-fast) var(--ease-out); }
.pe-social:hover, .pe-social:focus-within { background-color: var(--fill-2); }
.pe-social-inp { flex: 1; min-width: 0; height: 100%; padding: 0 52px 0 16px; border: 0; background: transparent; color: var(--ink); font: 400 14px/1.2 var(--font-sans); outline: none; }
.pe-social-inp::placeholder { color: var(--ink-4); }
.pe-plus { position: absolute; right: 10px; top: 50%; transform: translateY(-50%); width: 32px; height: 32px; border: 0; border-radius: 50%; background: transparent; color: var(--ink-3); display: flex; align-items: center; justify-content: center; cursor: pointer;
    transition: background var(--duration-fast) var(--ease-out), color var(--duration-fast) var(--ease-out); }
.pe-plus:hover { background: var(--fill-3); color: var(--ink); }
.pe-plus:disabled { color: var(--ink-4); cursor: default; }
.pe-plus:disabled:hover { background: transparent; }

.pe-account { display: flex; flex-direction: column; gap: 10px; }
.pe-acct-hd { font: 500 12px/16px var(--font-sans); color: var(--ink-3); }
.pe-rows { display: flex; flex-direction: column; gap: 2px; }
.pe-row-line { display: flex; align-items: center; gap: 10px; min-height: 34px; font: 400 12.5px/18px var(--font-sans); color: var(--ink-2); }
.pe-row-line > span:first-child { flex: 1; min-width: 0; }
.pe-row-line .two { display: flex; flex-direction: column; gap: 2px; color: var(--ink); }
.pe-row-line .two small { font: 400 11px/16px var(--font-sans); color: var(--ink-3); }
.pe-row-line .acts { display: flex; gap: 6px; flex: none; }
.pe-credit { flex: none; font: 500 12.5px/1 var(--font-mono); color: var(--ink-2); }
.pe-admin { display: flex; flex-direction: column; gap: 2px; margin-top: 4px; }
.pe-blocked { display: flex; flex-direction: column; gap: 6px; }
.pe-blocked-hd { font: 500 12px/18px var(--font-sans); color: var(--ink-2); }
.pe-blocked-row { display: flex; align-items: center; gap: 10px; padding: 6px 10px; border-radius: 10px; background: var(--fill-1); }
.pe-blocked-row .tx { flex: 1; min-width: 0; }
.pe-blocked-row b { display: block; font: 500 12.5px/17px var(--font-sans); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pe-blocked-row small { display: block; font: 400 10.5px/14px var(--font-mono); color: var(--ink-4); }
.pe-blocked-note { margin: 2px 0 0; font: 400 11px/16px var(--font-sans); color: var(--ink-4); }
.pe-danger { display: flex; align-items: baseline; gap: 8px; margin-top: 10px; padding: 4px 2px 2px; }
.pe-danger-link { border: 0; background: transparent; padding: 0; color: var(--danger); font: 500 12.5px/20px var(--font-sans); cursor: pointer; }
.pe-danger-link:hover { text-decoration: underline; }
.pe-danger small { font: 400 11px/16px var(--font-sans); color: var(--ink-4); }

.pe-f { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 4px 40px 28px; }
.pe-cancel { border: 0; background: none; padding: 8px 4px; color: var(--ink-3); font: 500 13px/20px var(--font-sans); cursor: pointer; transition: color var(--duration-fast) var(--ease-out); }
.pe-cancel:hover { color: var(--ink); }
.pe-save { height: 40px; border-radius: 20px; padding: 0 24px; font-size: 14px; }

@media (max-width: 720px) {
    .pe-body { padding: 24px 20px; gap: 24px; }
    .pe-f { padding: 4px 20px 20px; }
    .pe-frow { grid-template-columns: minmax(0, 1fr); row-gap: 8px; }
    .pe-flabel { padding-top: 0; }
    .pe-id { padding-right: 0; }
    .pe-av { width: 72px; height: 72px; }
}
</style>
