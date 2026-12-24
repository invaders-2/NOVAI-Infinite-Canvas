<script setup>
// 用户面板（设置 → 用户）：资料编辑 + 登录密码管理。
// 资料字段与保存接口与「我的 → 编辑资料」完全一致（云端 saveCloudProfile / 本机 PUT /api/lan/me），
// 密码区沿用 AccountPanel 的接口与文案：设置 / 修改 / 移除都走本机代理，令牌不进前端。
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import NvIcon from '../../components/NvIcon.vue';
import SetCard from './SetCard.vue';
import SetRow from './SetRow.vue';
import ProfileDialog from '../ProfileDialog.vue';
import CloudDeleteAccountDialog from './CloudDeleteAccountDialog.vue';
import {
    cloud, cancelAccountDeletion, changePassword, fetchCloudProfile, fetchDeletionStatus,
    loadCloud, removePassword, saveCloudProfile, setPassword,
} from '../../lib/cloud.js';
import { formatDeletionTime } from '../../lib/cloudHelpers.js';
import { openCloudLogin, toast } from '../../lib/store.js';
import { broadcast } from '../../lib/bridge.js';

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

/* ── 资料 ── */
const ready = ref(false);          // 登录态读完之前不摆两套完全不同的界面
const loadingProfile = ref(false);
const nickname = ref('');
const avatar = ref('');
const bio = ref('');
const socialLinks = ref([]);
const socialInput = ref('');
const country = ref('');
const city = ref('');
const profession = ref('');
const saving = ref(false);
const avatarOpen = ref(false);
const snapshot = ref('');

const cloudMode = computed(() => cloud.loggedIn);
const avatarSrc = computed(() => (String(avatar.value || '').startsWith('data:') ? avatar.value : ''));
const avatarText = computed(() => {
    const text = String(avatar.value || '').trim();
    if (text && !text.startsWith('data:')) return [...text].slice(0, 2).join('');
    return [...(nickname.value.trim() || '我')][0];
});
const emailText = computed(() => (cloudMode.value ? String(cloud.email || '') : ''));
const emailNote = computed(() => (cloudMode.value
    ? '用于登录，暂不支持在此修改。'
    : '未登录：资料只保存在这台电脑；登录 Shotpad 账号后显示登录邮箱。'));
const countryOptions = computed(() => {
    const names = REGIONS.map(region => region.name);
    return country.value && !names.includes(country.value) ? [country.value].concat(names) : names;
});
const cityOptions = computed(() => {
    const region = REGIONS.find(item => item.name === country.value);
    const names = region ? region.cities.slice() : [];
    return city.value && !names.includes(city.value) ? [city.value].concat(names) : names;
});
const saveNote = computed(() => {
    if (loadingProfile.value) return '正在读取资料…';
    if (saving.value) return '保存中…';
    return dirty.value ? '有未保存的改动' : '资料已是最新';
});

function formKey() {
    return JSON.stringify([
        nickname.value.trim(), avatar.value,
        bio.value.trim(), socialLinks.value.slice(), country.value, city.value, profession.value.trim(),
    ]);
}
const dirty = computed(() => formKey() !== snapshot.value);

function applyProfile(source) {
    const me = source && typeof source === 'object' ? source : {};
    const profile = me.profile && typeof me.profile === 'object' ? me.profile : me;
    nickname.value = String(me.nickname || '');
    avatar.value = String(me.avatar || '');
    bio.value = String(profile.bio || '');
    socialLinks.value = Array.isArray(profile.social_links)
        ? profile.social_links.filter(link => typeof link === 'string' && link.trim()).slice(0, 5)
        : [];
    country.value = String(profile.country || '');
    city.value = String(profile.city || '');
    profession.value = String(profile.profession || '');
}
function markSaved() { snapshot.value = formKey(); }

async function fetchLanMe() {
    const response = await fetch('/api/lan/me', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
    if (!response.ok) return null;
    const data = await response.json().catch(() => ({}));
    return data && data.me ? data.me : null;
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
    return data && data.me ? data.me : null;
}

/** 打开面板时按登录态填一次：云端 fetchCloudProfile，未登录读 /api/lan/me 的 me.profile。 */
async function loadProfile() {
    loadingProfile.value = true;
    try {
        await loadCloud();
        if (cloud.loggedIn) {
            const profile = await fetchCloudProfile();
            applyProfile(profile);
        } else {
            const me = await fetchLanMe();
            if (me) applyProfile(me);
        }
    } catch (e) {
        // 网关没就绪 / 离线：保留当前值，保存时会给出明确错误
    } finally {
        loadingProfile.value = false;
        markSaved();
        ready.value = true;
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
function removeSocial(index) { socialLinks.value.splice(index, 1); }

async function saveProfile() {
    if (saving.value) return;
    const name = nickname.value.trim();
    if (!name) { toast('用户名不能为空', { danger: true }); return; }
    if (bio.value.length > 200) { toast('个人简介最多 200 字', { danger: true }); return; }
    if (socialLinks.value.length > 5) { toast('社交媒体最多 5 条', { danger: true }); return; }
    const profile = {
        bio: bio.value.trim(),
        social_links: socialLinks.value.slice(0, 5),
        country: country.value,
        city: country.value ? city.value : '',
        profession: profession.value.trim(),
    };
    saving.value = true;
    try {
        if (cloudMode.value) {
            const saved = await saveCloudProfile({ nickname: name, avatar: avatar.value || '', ...profile });
            applyProfile(saved);
            toast('资料已保存');
        } else {
            const me = await putLanProfile({ nickname: name, avatar: avatar.value || '', profile });
            if (me) applyProfile(me);
            toast('资料已保存');
        }
        markSaved();
        broadcast({ type: 'novai:profile' });
    } catch (e) {
        toast(e.message || '保存失败', { danger: true });
    } finally {
        saving.value = false;
    }
}

/** 换头像只把结果交回本面板，等点「保存」再统一写云端 / 本机，避免只存一半。 */
function onAvatarSaved(next) {
    avatarOpen.value = false;
    if (!next || typeof next !== 'object') return;
    avatar.value = String(next.avatar || '');
    if (String(next.nickname || '').trim()) nickname.value = String(next.nickname).trim();
}

watch(country, next => {
    if (!next) { city.value = ''; return; }
    const region = REGIONS.find(item => item.name === next);
    if (region && !region.cities.includes(city.value)) city.value = '';
});

/* ── 登录密码（沿用 AccountPanel 的接口与文案） ── */
const passwordSet = ref(false);
const passwordKnown = ref(false);
const loadingPassword = ref(false);
const passwordError = ref('');
const sheet = ref('');
const form = reactive({ oldPassword: '', newPassword: '', confirmPassword: '' });
const formError = ref('');
const busy = ref(false);
const oldInput = ref(null);
const newInput = ref(null);

const passwordHint = computed(() => {
    if (loadingPassword.value) return '正在读取密码状态…';
    if (passwordError.value) return passwordError.value;
    return passwordSet.value
        ? '已设置：除邮箱验证码外，也可以用邮箱 + 密码登录。'
        : '未设置：当前只用邮箱验证码登录。';
});
const sheetTitle = computed(() => (sheet.value === 'remove' ? '移除密码' : sheet.value === 'change' ? '修改密码' : '设置密码'));
const sheetNote = computed(() => {
    if (sheet.value === 'remove') return '移除后只能使用邮箱验证码登录。';
    if (sheet.value === 'change') return '修改后其它设备上的旧会话会退出登录。';
    return '密码用于快速登录，验证码登录始终可用。';
});
const submitLabel = computed(() => {
    if (busy.value) return sheet.value === 'remove' ? '移除中…' : '保存中…';
    return sheet.value === 'remove' ? '移除' : '保存';
});

async function loadPasswordState() {
    if (!cloud.loggedIn) {
        passwordSet.value = false;
        passwordError.value = '';
        passwordKnown.value = true;
        return;
    }
    loadingPassword.value = true;
    try {
        const profile = await fetchCloudProfile();
        passwordSet.value = profile.passwordSet === true;
        passwordError.value = '';
    } catch (e) {
        passwordSet.value = false;
        passwordError.value = String((e && e.message) || '读取密码状态失败，请稍后重试');
    } finally {
        loadingPassword.value = false;
        passwordKnown.value = true;
    }
}

function openSheet(mode) {
    sheet.value = mode;
    form.oldPassword = '';
    form.newPassword = '';
    form.confirmPassword = '';
    formError.value = '';
    nextTick(() => {
        const target = mode === 'set' ? newInput.value : oldInput.value;
        if (target) {
            try { target.focus({ preventScroll: true }); } catch (e) { target.focus(); }
        }
    });
}
function closeSheet() {
    if (busy.value) return;
    sheet.value = '';
    formError.value = '';
}

async function submitPassword() {
    formError.value = '';
    if (sheet.value === 'remove') {
        if (!form.oldPassword) { formError.value = '请输入当前密码'; return; }
    } else {
        if (sheet.value === 'change' && !form.oldPassword) { formError.value = '请输入旧密码'; return; }
        if (!form.newPassword) { formError.value = '请输入新密码'; return; }
        if (form.newPassword.length < 8) { formError.value = '密码至少 8 位'; return; }
        if (form.newPassword !== form.confirmPassword) {
            formError.value = '两次输入的密码不一致';
            return;
        }
    }
    busy.value = true;
    try {
        if (sheet.value === 'remove') {
            await removePassword(form.oldPassword);
            passwordSet.value = false;
            busy.value = false;
            closeSheet();
            toast('已移除密码，之后用验证码登录');
        } else if (sheet.value === 'change') {
            await changePassword(form.oldPassword, form.newPassword);
            passwordSet.value = true;
            busy.value = false;
            closeSheet();
            toast('密码已修改，可用邮箱 + 密码登录');
        } else {
            await setPassword(form.newPassword);
            passwordSet.value = true;
            busy.value = false;
            closeSheet();
            toast('密码已设置，可用邮箱 + 密码登录');
        }
    } catch (e) {
        formError.value = String((e && e.message) || '操作失败，请稍后重试');
    } finally {
        busy.value = false;
    }
}

function onKeydown(e) {
    // 捕获阶段拦下 Escape：设置弹窗自己也在 window 上听 Escape，别让人顺手关掉整个设置
    if (e.key === 'Escape' && sheet.value) {
        e.stopPropagation();
        e.preventDefault();
        closeSheet();
    }
}

/* ── 注销账号（只在登录后出现在最底部；网关老版本没这能力时给升级提示） ── */
const deleteOpen = ref(false);
const deletionBusy = ref(false);
const deletionPending = computed(() => cloud.deletionStatus === 'pending');
const deletionRejected = computed(() => cloud.deletionStatus === 'rejected');
const deletionSince = computed(() => formatDeletionTime(cloud.deletionRequest && cloud.deletionRequest.createdAt));
const deletionRejectNote = computed(() => String((cloud.deletionRequest && cloud.deletionRequest.reviewNote) || '').trim());
const deletionNote = computed(() => {
    if (cloud.deletionUnsupported) return cloud.deletionError || '当前网关版本暂不支持注销，请升级服务端';
    if (cloud.deletionLoading) return '正在读取注销状态…';
    if (cloud.deletionError) return cloud.deletionError;
    return '注销后账号与数据将永久删除、无法恢复；审核通过前可随时撤回。';
});

async function loadDeletionStatus() {
    if (!cloud.loggedIn) return;
    try {
        await fetchDeletionStatus();
    } catch (e) {
        // 读不到状态也允许点进去：弹窗里会给出网关的具体原因
    }
}

async function withdrawDeletion() {
    if (deletionBusy.value) return;
    deletionBusy.value = true;
    try {
        await cancelAccountDeletion();
        toast('已撤回注销申请，账号恢复正常使用');
    } catch (e) {
        toast(e.message || '撤回失败，请稍后重试', { danger: true });
    } finally {
        deletionBusy.value = false;
    }
}

function onDeletionSubmitted() {
    loadDeletionStatus();
}

watch(() => cloud.loggedIn, loggedIn => {
    if (!ready.value) return;
    loadProfile();
    loadPasswordState();
    if (loggedIn) loadDeletionStatus();
    if (!loggedIn) {
        sheet.value = '';
        deleteOpen.value = false;
    }
});

onMounted(async () => {
    window.addEventListener('keydown', onKeydown, true);
    await loadCloud();
    await Promise.all([loadProfile(), loadPasswordState()]);
    await loadDeletionStatus();
});
onUnmounted(() => window.removeEventListener('keydown', onKeydown, true));
</script>

<template>
    <div>
        <section class="up-profile">
            <div class="up-id">
                <span class="up-av" aria-hidden="true">
                    <img v-if="avatarSrc" :src="avatarSrc" alt="" />
                    <template v-else>{{ avatarText }}</template>
                </span>
                <div class="up-id-tx">
                    <b class="up-id-name">{{ nickname.trim() || '未命名' }}</b>
                    <small class="up-id-note">建议正方形图片，最大 5 MB。</small>
                    <button type="button" class="up-avatar-btn" :disabled="loadingProfile" @click="avatarOpen = true">更换头像</button>
                </div>
            </div>

            <fieldset class="up-form" :disabled="loadingProfile">
                <div class="up-r">
                    <label class="up-lb" for="up-nickname"><span>用户名<em class="up-req">*</em></span></label>
                    <label class="nv-field up-ctl">
                        <input id="up-nickname" v-model="nickname" maxlength="40" placeholder="请输入用户名" autocomplete="nickname" />
                    </label>
                </div>

                <div class="up-r">
                    <label class="up-lb" for="up-bio"><span>个人简介</span><small>{{ bio.length }}/200</small></label>
                    <label class="nv-field up-ctl up-area">
                        <textarea id="up-bio" v-model="bio" maxlength="200" placeholder="介绍一下自己" />
                    </label>
                </div>

                <div class="up-r">
                    <label class="up-lb" for="up-social"><span>社交媒体</span><small>{{ socialLinks.length }}/5</small></label>
                    <div class="up-ctl">
                        <ul v-if="socialLinks.length" class="up-links">
                            <li v-for="(link, index) in socialLinks" :key="link + index">
                                <span class="tx">{{ link }}</span>
                                <button type="button" class="up-x" aria-label="移除这条链接" @click="removeSocial(index)"><NvIcon name="x" :size="13" /></button>
                            </li>
                        </ul>
                        <div class="up-social">
                            <label class="nv-field">
                                <input id="up-social" v-model="socialInput" maxlength="300" placeholder="在此粘贴社交主页链接" @keydown.enter.prevent="addSocial" />
                            </label>
                            <button type="button" class="nv-btn sm" :disabled="socialLinks.length >= 5" @click="addSocial">添加</button>
                        </div>
                    </div>
                </div>

                <div class="up-r">
                    <label class="up-lb" for="up-country"><span>国家 / 地区</span></label>
                    <label class="nv-field up-ctl up-select" :class="{ 'is-empty': !country }">
                        <select id="up-country" v-model="country">
                            <option value="">选择国家 / 地区</option>
                            <option v-for="name in countryOptions" :key="name" :value="name">{{ name }}</option>
                        </select>
                    </label>
                </div>

                <div class="up-r">
                    <label class="up-lb" for="up-city"><span>城市</span></label>
                    <label class="nv-field up-ctl up-select" :class="{ 'is-empty': !city, 'is-off': !country || !cityOptions.length }">
                        <select id="up-city" v-model="city" :disabled="!country || !cityOptions.length">
                            <option value="">{{ country ? '选择城市' : '先选国家 / 地区' }}</option>
                            <option v-for="name in cityOptions" :key="name" :value="name">{{ name }}</option>
                        </select>
                    </label>
                </div>

                <div class="up-r">
                    <label class="up-lb" for="up-profession"><span>身份 / 职业</span></label>
                    <label class="nv-field up-ctl">
                        <input id="up-profession" v-model="profession" maxlength="60" placeholder="写点什么，让大家更了解你" autocomplete="organization-title" />
                    </label>
                </div>

                <div class="up-r">
                    <label class="up-lb" for="up-email"><span>邮箱</span></label>
                    <div class="up-ctl">
                        <label class="nv-field up-readonly">
                            <input id="up-email" :value="emailText" readonly :placeholder="cloudMode ? '' : '未登录'" />
                        </label>
                        <p class="up-help">{{ emailNote }}</p>
                    </div>
                </div>
            </fieldset>

            <div class="up-foot">
                <span class="up-note">{{ saveNote }}</span>
                <button type="button" class="nv-btn sm primary" :disabled="saving || !dirty" @click="saveProfile">{{ saving ? '保存中…' : '保存' }}</button>
            </div>
        </section>

        <SetCard title="登录密码" desc="邮箱验证码是默认登录方式，密码可选，随账号同步。">
            <SetRow v-if="!ready" label="账户状态" desc="正在读取登录状态…" />
            <SetRow v-else-if="!cloud.loggedIn" label="登录 Shotpad 账号后可用" desc="登录后可以给账号加一组登录密码，之后用邮箱 + 密码快速登录。">
                <button type="button" class="nv-btn sm" @click="openCloudLogin">登录 Shotpad 账号</button>
            </SetRow>
            <template v-else>
                <SetRow label="登录密码" :desc="passwordHint">
                    <template v-if="passwordKnown">
                        <button type="button" class="nv-btn sm" :disabled="loadingPassword" @click="openSheet(passwordSet ? 'change' : 'set')">
                            {{ passwordSet ? '修改密码' : '设置密码' }}
                        </button>
                        <button v-if="passwordSet" type="button" class="nv-btn sm ghost" :disabled="loadingPassword" @click="openSheet('remove')">移除密码</button>
                    </template>
                    <span v-else class="up-loading">读取中…</span>
                </SetRow>
            </template>
        </SetCard>

        <section v-if="ready && cloud.loggedIn" class="up-danger" aria-label="注销账号">
            <div class="up-danger-tx">
                <template v-if="deletionPending">
                    <b class="up-danger-t">注销申请审核中{{ deletionSince ? '（提交于 ' + deletionSince + '）' : '' }}</b>
                    <p class="up-danger-d">期间暂停生成、充值与发布；撤回后立刻恢复。</p>
                </template>
                <template v-else-if="deletionRejected">
                    <b class="up-danger-t">上次注销申请已被驳回{{ deletionRejectNote ? '：' + deletionRejectNote : '' }}</b>
                    <p class="up-danger-d">可以补充信息后重新申请。</p>
                </template>
                <template v-else>
                    <b class="up-danger-t">注销账号</b>
                    <p class="up-danger-d">{{ deletionNote }}</p>
                </template>
            </div>
            <div class="up-danger-act">
                <button v-if="deletionPending" type="button" class="nv-btn sm" :disabled="deletionBusy" @click="withdrawDeletion">
                    {{ deletionBusy ? '撤回中…' : '撤回申请' }}
                </button>
                <button v-else type="button" class="nv-btn sm danger" :disabled="cloud.deletionUnsupported" @click="deleteOpen = true">
                    {{ deletionRejected ? '重新申请注销' : '申请注销账号' }}
                </button>
            </div>
        </section>

        <ProfileDialog v-if="avatarOpen" :nickname="nickname" :avatar="avatar" remote :layer="2300" @close="avatarOpen = false" @saved="onAvatarSaved" />
        <CloudDeleteAccountDialog v-if="deleteOpen" @close="deleteOpen = false" @submitted="onDeletionSubmitted" />

        <Teleport to="#nv-layer">
            <Transition name="up-fade">
                <div v-if="sheet" class="up-scrim" @mousedown.self="closeSheet">
                    <div class="up-panel" role="dialog" aria-modal="true" :aria-label="sheetTitle">
                        <h2 class="up-title">{{ sheetTitle }}</h2>
                        <p class="up-panel-note">{{ sheetNote }}</p>
                        <form class="up-panel-form" novalidate @submit.prevent="submitPassword">
                            <label v-if="sheet !== 'set'" class="up-field">
                                <span class="up-label">{{ sheet === 'remove' ? '当前密码' : '旧密码' }}</span>
                                <span class="nv-field">
                                    <input ref="oldInput" v-model="form.oldPassword" type="password" autocomplete="current-password" :placeholder="sheet === 'remove' ? '输入当前密码确认' : '当前密码'" @input="formError = ''" />
                                </span>
                            </label>
                            <template v-if="sheet !== 'remove'">
                                <label class="up-field">
                                    <span class="up-label">新密码</span>
                                    <span class="nv-field">
                                        <input ref="newInput" v-model="form.newPassword" type="password" autocomplete="new-password" placeholder="至少 8 位" @input="formError = ''" />
                                    </span>
                                </label>
                                <label class="up-field">
                                    <span class="up-label">确认新密码</span>
                                    <span class="nv-field">
                                        <input v-model="form.confirmPassword" type="password" autocomplete="new-password" placeholder="再输一遍" @input="formError = ''" />
                                    </span>
                                </label>
                            </template>
                            <p class="up-panel-err" role="alert">{{ formError }}</p>
                            <div class="up-panel-foot">
                                <button type="button" class="nv-btn sm ghost" :disabled="busy" @click="closeSheet">取消</button>
                                <button type="submit" class="nv-btn sm" :class="sheet === 'remove' ? 'danger' : 'primary'" :disabled="busy">{{ submitLabel }}</button>
                            </div>
                        </form>
                    </div>
                </div>
            </Transition>
        </Teleport>
    </div>
</template>

<style scoped>
.up-profile { margin-bottom: 32px; }
.up-id { display: flex; align-items: flex-start; gap: 18px; margin-bottom: 26px; }
.up-av { width: 96px; height: 96px; flex: none; border-radius: 50%; overflow: hidden; background: var(--fill-1); display: inline-flex; align-items: center; justify-content: center; font: 500 34px/1 var(--font-sans); color: var(--ink-2); }
.up-av img { width: 100%; height: 100%; object-fit: cover; display: block; }
.up-id-tx { display: flex; flex-direction: column; align-items: flex-start; gap: 5px; min-width: 0; padding-top: 6px; }
.up-id-name { max-width: 100%; font: 600 20px/28px var(--font-sans); letter-spacing: -0.015em; color: var(--ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.up-id-note { font: 400 12.5px/18px var(--font-sans); color: var(--ink-3); }
.up-avatar-btn { margin-top: 5px; height: 32px; padding: 0 14px; border: 0; border-radius: 999px; background: var(--fill-1); color: var(--ink); font: 500 12.5px/1 var(--font-sans); cursor: pointer;
    transition: background var(--duration-fast) var(--ease-out); }
.up-avatar-btn:hover { background: var(--fill-2); }
.up-avatar-btn:disabled { background: var(--fill-1); color: var(--ink-4); cursor: default; }

.up-form { display: flex; flex-direction: column; margin: 0; padding: 0; border: 0; min-width: 0; }
.up-r { display: grid; grid-template-columns: 88px minmax(0, 1fr); column-gap: 16px; align-items: start; padding: 9px 0; }
.up-lb { display: flex; flex-direction: column; gap: 2px; padding-top: 7px; font: 400 12.5px/18px var(--font-sans); color: var(--ink-2); }
.up-lb small { font: 400 11px/15px var(--font-sans); color: var(--ink-4); font-variant-numeric: tabular-nums; }
.up-req { font-style: normal; color: var(--danger); }
.up-ctl { display: block; min-width: 0; }
.up-r .nv-field { background: var(--fill-1); }
.up-r .nv-field:hover { background: var(--fill-2); }
.up-r .nv-field:focus-within { background: var(--fill-2); }
.up-r .nv-field.up-readonly, .up-r .nv-field.up-readonly:hover, .up-r .nv-field.up-readonly:focus-within { background: var(--fill-1); }

.up-area { align-items: flex-start; padding: 7px 12px; }
.up-area textarea { resize: none; min-height: 68px; line-height: 20px; font-family: var(--font-sans); }
.up-select { position: relative; }
.up-select select { appearance: none; -webkit-appearance: none; padding-right: 22px; cursor: pointer; }
.up-select.is-empty select { color: var(--ink-4); }
.up-select.is-off select { color: var(--ink-4); cursor: default; }
.up-select.is-off:hover { background: var(--fill-1); }
.up-select::after {
    content: ""; position: absolute; right: 13px; top: 50%; width: 12px; height: 12px; margin-top: -6px; pointer-events: none;
    background-image: var(--select-caret, url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23737373' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E"));
    background-repeat: no-repeat; background-position: center; background-size: 12px;
}
.up-readonly input { color: var(--ink-3); cursor: default; }
.up-help { margin: 5px 0 0; font: 400 11px/16px var(--font-sans); color: var(--ink-3); }

.up-links { list-style: none; margin: 0 0 6px; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.up-links li { display: flex; align-items: center; gap: 8px; min-height: 28px; padding: 0 6px 0 10px; border-radius: 8px; background: var(--fill-1); font: 400 12px/18px var(--font-sans); color: var(--ink-2); }
.up-links .tx { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.up-x { width: 22px; height: 22px; flex: none; border: 0; border-radius: 50%; background: transparent; color: var(--ink-4); display: inline-flex; align-items: center; justify-content: center; cursor: pointer;
    transition: background var(--duration-fast) var(--ease-out), color var(--duration-fast) var(--ease-out); }
.up-x:hover { background: var(--fill-2); color: var(--ink); }
.up-social { display: flex; align-items: center; gap: 8px; }
.up-social .nv-field { flex: 1; min-width: 0; }

.up-foot { display: flex; align-items: center; justify-content: flex-end; gap: 12px; padding: 14px 0 0; }
.up-note { font: 400 11.5px/16px var(--font-sans); color: var(--ink-4); }

.up-loading { font: 400 12px/1 var(--font-sans); color: var(--ink-4); }

.up-danger { display: flex; align-items: flex-start; justify-content: space-between; gap: 18px; margin-top: 34px; padding: 0 2px; }
.up-danger-tx { min-width: 0; }
.up-danger-t { display: block; font: 500 12.5px/18px var(--font-sans); color: var(--ink-2); }
.up-danger-d { margin: 3px 0 0; font: 400 11.5px/17px var(--font-sans); color: var(--ink-4); }
.up-danger-act { flex: none; padding-top: 1px; }
.up-danger-act .nv-btn { height: 30px; border-radius: 15px; padding: 0 14px; font-size: 12px; }
.up-danger-act .nv-btn.danger:hover { background: color-mix(in srgb, var(--danger) 12%, var(--fill-1)); }
@media (max-width: 620px) {
    .up-danger { flex-direction: column; gap: 10px; }
}

.up-scrim {
    position: fixed; inset: 0; z-index: 2330;
    display: flex; align-items: center; justify-content: center; padding: 40px 24px;
    background: var(--scrim);
    backdrop-filter: var(--material-thin); -webkit-backdrop-filter: var(--material-thin);
    transform: translateZ(0); will-change: transform; isolation: isolate;
    -webkit-app-region: no-drag;
}
.up-panel {
    position: relative; width: min(400px, 100%);
    padding: 26px 24px 20px; border-radius: 20px; border: 0;
    background: color-mix(in srgb, var(--solid) 96%, transparent);
    backdrop-filter: blur(44px) saturate(190%); -webkit-backdrop-filter: blur(44px) saturate(190%);
    box-shadow: var(--shadow-dialog); color: var(--ink);
    font-family: var(--font-sans);
}
.up-title { margin: 0; font: 500 20px/1.3 var(--font-sans); letter-spacing: -0.015em; }
.up-panel-note { margin: 8px 0 20px; font: 400 12.5px/1.6 var(--font-sans); color: var(--ink-3); }
.up-panel-form { display: flex; flex-direction: column; gap: 14px; }
.up-field { display: flex; flex-direction: column; gap: 8px; }
.up-label { font: 500 12.5px/1.4 var(--font-sans); color: var(--ink-2); }
.up-panel-err { margin: 0; min-height: 18px; font: 400 12px/1.4 var(--font-sans); color: var(--danger); }
.up-panel-foot { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 2px; }
.up-fade-enter-active, .up-fade-leave-active { transition: opacity 180ms var(--ease-out); }
.up-fade-enter-from, .up-fade-leave-to { opacity: 0; }
@media (prefers-reduced-motion: reduce) {
    .up-fade-enter-active, .up-fade-leave-active { transition: none; }
}
@media (max-width: 720px) {
    .up-r { grid-template-columns: minmax(0, 1fr); row-gap: 6px; }
    .up-lb { flex-direction: row; align-items: baseline; gap: 6px; padding-top: 0; }
}
</style>
