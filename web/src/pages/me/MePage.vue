<script setup>
// 我的（M4）：从「个人中心」改成个人主页——顶部通栏背景图、大头像、统计（含好友浮层）、
// 发布 / 点赞 / 收藏 / 克隆四个 Tab + 筛选 + 作品网格。别人看你的主页是同一页面的只读模式（state.communityAuthor）。
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import NvIcon from '../../components/NvIcon.vue';
import MeProfileDialog from './MeProfileDialog.vue';
import MeCredits from './MeCredits.vue';
import { closeCommunityAuthor, openCloudLogin, openCommunityDetail, openCommunityPublish, state, toast } from '../../lib/store.js';
import { ago, coverUrl as itemCover, communityApi, fmtCount, isCloudCommunity, kindMeta } from '../../lib/community.js';
import { broadcast, frameEl, navigate, openCanvasUrl } from '../../lib/bridge.js';
import { diagnosticsText, loadDiagnostics, ownIps, probeState, summarize, summarizeText } from '../../lib/lanDiagnostics.js';
import { cloud, cloudServer, fetchCloudProfile, loadCloud, loadCloudServer } from '../../lib/cloud.js';
import {
    acceptFriendRequest,
    addFriend as addFriendApi,
    listFriendRequests,
    listFriends,
    loadFriendCode as fetchFriendCode,
    rejectFriendRequest,
    removeFriend as removeFriendApi,
    sendPresenceHeartbeat,
} from '../../lib/friends.js';

const readonly = computed(() => !!state.communityAuthor);
const cloudMode = computed(() => isCloudCommunity());
const AUTHOR = { canvas: 'canvas', skill: 'skill', prompt: 'prompt' };

/* ───────── 身份 / 主页 ───────── */
const lanMe = ref(null);
const cloudProfile = ref(null);  // /api/cloud/profile（登录 Shotpad 云账号后才有）
const cloudUserId = ref('');      // 云端 user_id，分享弹层的 /u/{user_id} 用
const mine = ref(null);          // /api/community/profile
const author = ref(null);        // 只读：别人的主页
const authorOnline = ref(true);
const coverBroken = ref(false);
const editOpen = ref(false);

const cloudActive = computed(() => !!(cloud.loggedIn && cloudProfile.value));
const cloudNickname = computed(() => (cloudActive.value ? String(cloudProfile.value.nickname || '') : ''));
const displayName = computed(() => {
    if (readonly.value) return String((author.value && author.value.author && author.value.author.nickname) || (cloudMode.value ? 'Shotpad 用户' : '局域网用户'));
    return String(cloudNickname.value || (lanMe.value && lanMe.value.nickname) || (mine.value && mine.value.author && mine.value.author.nickname) || '本机用户');
});
const accountPayload = computed(() => (readonly.value ? (author.value && author.value.author) || {} : (lanMe.value || {})));
// 云端资料优先；云资料没拉到时继续用本地 LAN 资料，两边互不写回
const avatarValue = computed(() => {
    if (!readonly.value && cloudActive.value) return String(cloudProfile.value.avatar || '');
    return String(accountPayload.value.avatar || '');
});
const cloudFriendCode = ref('');
const friendCode = computed(() => (cloudMode.value
    ? String(cloudFriendCode.value || '')
    : String((lanMe.value && lanMe.value.friend_code) || '')));
const avatarSrc = computed(() => {
    const avatar = String(avatarValue.value || '');
    return avatar.startsWith('data:') ? avatar : '';
});
const avatarText = computed(() => {
    const avatar = String(avatarValue.value || '');
    if (avatar && !avatar.startsWith('data:')) return [...avatar].slice(0, 2).join('');
    return [...displayName.value][0] || '我';
});
const coverSource = computed(() => {
    if (readonly.value) return (author.value && author.value.profile && author.value.profile.cover_url) || '';
    return (mine.value && mine.value.profile && mine.value.profile.cover_url) || '';
});
const focusX = computed(() => Number((readonly.value ? author.value && author.value.profile : mine.value && mine.value.profile)?.focus_x ?? 50));
const focusY = computed(() => Number((readonly.value ? author.value && author.value.profile : mine.value && mine.value.profile)?.focus_y ?? 50));
const coverStyle = computed(() => {
    if (!coverSource.value || coverBroken.value) return {};
    return { backgroundImage: 'url("' + coverSource.value + '")', backgroundPosition: focusX.value + '% ' + focusY.value + '%' };
});
const stats = computed(() => {
    const source = readonly.value
        ? (author.value && author.value.stats) || {}
        : (mine.value && mine.value.stats) || {};
    return {
        items: Number(source.items) || 0,
        likes: Number(source.likes) || 0,
        clones: Number(source.clones) || 0,
        views: Number(source.views) || 0,
        friends: friends.value.length,
    };
});
const isOnline = computed(() => (readonly.value ? authorOnline.value : true));

/* ───────── 作品 ───────── */
const works = ref([]);
const likes = ref([]);
const favorites = ref([]);
const clones = ref([]);
const tab = ref('published');
const sort = ref('latest');
const kindFilter = ref('');
const statusFilter = ref('');
const q = ref('');
const loading = ref(true);
const failed = ref('');

// 数量优先用 /profile 里的统计（点赞 / 收藏 / 克隆各有多少），列表还没展开时也能显示真实数字
const TABS = computed(() => {
    const profileCounts = mine.value || {};
    return [
        { id: 'published', label: '发布', count: Math.max(works.value.length, Number(profileCounts.items) || 0) },
        { id: 'likes', label: '点赞', count: Math.max(likes.value.length, Number(profileCounts.likes) || 0) },
        { id: 'favorites', label: '收藏', count: Math.max(favorites.value.length, Number(profileCounts.favorites) || 0) },
        { id: 'clones', label: '克隆', count: Math.max(clones.value.length, Number(profileCounts.clones) || 0) },
    ];
});
const SORTS = [{ id: 'latest', label: '最新' }, { id: 'oldest', label: '最早' }];
const KINDS = [{ id: '', label: '全部类型' }, { id: 'canvas', label: '画布' }, { id: 'skill', label: '技能' }, { id: 'prompt', label: '提示词' }];
const LAN_STATUSES = [{ id: '', label: '全部状态' }, { id: 'published', label: '已发布' }, { id: 'unlisted', label: '已下架' }, { id: 'reported', label: '被举报' }];
const CLOUD_STATUSES = [{ id: '', label: '全部状态' }, { id: 'pending', label: '审核中' }, { id: 'approved', label: '已通过' }, { id: 'rejected', label: '被驳回' }, { id: 'unlisted', label: '已下架' }];
const statuses = computed(() => (cloudMode.value ? CLOUD_STATUSES : LAN_STATUSES));
const openMenu = ref('');

const sourceList = computed(() => {
    if (readonly.value) return ((author.value && author.value.items) || []).map(wrapRemote);
    if (tab.value === 'likes') return likes.value;
    if (tab.value === 'favorites') return favorites.value;
    if (tab.value === 'clones') return clones.value;
    return works.value;
});
function wrapRemote(item) { return { ...item, mineItem: false }; }
function canRelist(item) {
    if (cloudMode.value) return item.status === 'unlisted' || item.status === 'rejected';
    return item.status === 'unlisted';
}
function relistLabel(item) {
    if (cloudMode.value && item.status === 'rejected') return '重新提交审核';
    return '重新上架';
}
function statusBadge(item) {
    if (cloudMode.value) {
        const status = String(item.status || 'pending');
        if (status === 'pending') return { text: '审核中', cls: 'wait' };
        if (status === 'rejected') return { text: '被驳回', cls: 'rep' };
        if (status === 'unlisted') return { text: '已下架', cls: 'offs' };
        return { text: '已通过', cls: 'ok' };
    }
    const reports = Number((item.stats || {}).reports) || 0;
    if (reports > 0) return { text: '举报 ' + reports, cls: 'rep' };
    if (item.status === 'unlisted') return { text: '已下架', cls: 'offs' };
    return { text: '已发布', cls: 'ok' };
}
const visibleList = computed(() => {
    const keyword = q.value.trim().toLowerCase();
    let list = sourceList.value.filter(item => {
        if (!item || !item.id) return false;
        if (kindFilter.value && item.kind !== kindFilter.value) return false;
        if (!readonly.value && tab.value === 'published' && statusFilter.value) {
            if (cloudMode.value) {
                if (item.status !== statusFilter.value) return false;
            } else {
                const reports = Number((item.stats || {}).reports) || 0;
                if (statusFilter.value === 'reported' && reports <= 0) return false;
                if (statusFilter.value !== 'reported' && item.status !== statusFilter.value) return false;
            }
        }
        if (keyword) {
            const hay = [item.title, item.desc, (item.author || {}).nickname].join(' ').toLowerCase();
            if (!hay.includes(keyword)) return false;
        }
        return true;
    });
    list = [...list].sort((a, b) => {
        const av = Number(a.updated_at || a.created_at) || 0;
        const bv = Number(b.updated_at || b.created_at) || 0;
        return sort.value === 'oldest' ? av - bv : bv - av;
    });
    return list;
});

/*
 * 300 张作品一次铺完会建 9,300 个节点、900 个 backdrop-filter；滚动 p95 37.9ms。
 * 首屏只渲染 30 张，其余用「继续加载」分批出现（与画布列表同套路）；
 * 筛选 / 搜索 / 排序 / 换 Tab 回到首批，数据刷新不回卷已展开的批次。
 */
const WORK_FIRST_BATCH = 30;
const WORK_BATCH = 30;
const workLimit = ref(WORK_FIRST_BATCH);
const renderList = computed(() => visibleList.value.slice(0, workLimit.value));
const restWorks = computed(() => Math.max(0, visibleList.value.length - workLimit.value));
function renderMoreWorks() { workLimit.value = Math.min(visibleList.value.length, workLimit.value + WORK_BATCH); }
watch([q, kindFilter, sort, statusFilter, tab], () => { workLimit.value = WORK_FIRST_BATCH; });
watch(visibleList, list => { workLimit.value = Math.min(Math.max(workLimit.value, WORK_FIRST_BATCH), Math.max(WORK_FIRST_BATCH, list.length)); });
const emptyText = computed(() => {
    if (q.value.trim()) return '没有找到「' + q.value.trim() + '」';
    if (tab.value === 'likes') return '还没有点赞过作品';
    if (tab.value === 'favorites') return '还没有收藏作品';
    if (tab.value === 'clones') return '还没有克隆过作品';
    return '还没有发布作品';
});
const emptyHint = computed(() => {
    if (tab.value === 'published') return '把画布、技能或提示词发布出来，局域网里的同事能看到并克隆';
    return '在社区里点作品右下角的「克隆」或详情里的收藏 / 点赞，就会出现在这里';
});

function wrapClone(item) { return item; }

/* ───────── 好友 ───────── */
const friends = ref([]);
const friendsOpen = ref(false);
const friendWorks = reactive({});
const addOpen = ref(false);
const addCode = ref('');
const addBusy = ref(false);
const inviteCopied = ref(false);
const friendRequests = reactive({ incoming: [], outgoing: [] });
const requestBusy = ref('');
let heartbeatTimer = 0;
const REQUEST_STATUS = { pending: '等待对方同意', accepted: '对方已同意', rejected: '对方已拒绝' };

/* ───────── 网络诊断（按需请求：只有好友浮层里有离线好友、或用户主动打开时才算） ───────── */
const diagOpen = ref(false);
const diag = ref(null);        // /api/lan/diagnostics 的 data
const diagStatus = ref(0);     // 0 = 还没请求过；404 = 后端还没有这个接口
const diagError = ref('');
const diagBusy = ref(false);
const diagCopied = ref(false);
let diagCopyTimer = 0;

const diagSummary = computed(() => summarize(diag.value));
const diagLead = computed(() => summarizeText(diagSummary.value));
const diagPeers = computed(() => (diag.value && Array.isArray(diag.value.probe) ? diag.value.probe : []));
const diagMissing = computed(() => !diagBusy.value && !diag.value && diagStatus.value === 404);
const selfPort = computed(() => String((diag.value && diag.value.self && diag.value.self.port) || '3000'));

async function ensureDiagnostics(force) {
    diagBusy.value = true;
    try {
        const result = await loadDiagnostics({ force: !!force });
        diag.value = result.data;
        diagStatus.value = result.status;
        diagError.value = result.error || '';
    } finally {
        diagBusy.value = false;
    }
}
function openDiagnostics() {
    friendsOpen.value = false;
    diagCopied.value = false;
    diagOpen.value = true;
    ensureDiagnostics(true);
}
function isLocalPeer(peer) {
    return ownIps(diag.value).has(String((peer && peer.ip) || ''));
}
// probe 里可能没有昵称（契约只保证 code / ip / port），回 discovery.peers 里按码补
function peerName(peer) {
    if (peer && peer.nickname) return String(peer.nickname);
    const peers = (diag.value && diag.value.discovery && Array.isArray(diag.value.discovery.peers))
        ? diag.value.discovery.peers : [];
    const code = String((peer && peer.code) || '');
    const found = code ? peers.find(item => item && String(item.code || '') === code) : null;
    return String((found && found.nickname) || '局域网用户');
}
// probe.error 细分（timeout / refused / http_<code> / no-address）：原因不同，给的动作也不同
const PROBE_HINTS = {
    refused: '对方端口没监听：让他确认 Shotpad 开着、防火墙放行 TCP',
    timeout: '对方没在 3 秒内回应：可能卡住或网络抖，点右上角重试',
    http_401: '对方局域网口令不一致，让他重新发一次直连好友码',
    http_404: '对方 Shotpad 版本过旧（没有社区/分享接口），升级后再试',
    'no-address': '没拿到对方地址，等他重新广播',
};
function peerHint(peer) {
    if (!peer || peer.reachable !== false) return '';
    const error = String(peer.error || '');
    if (PROBE_HINTS[error]) return PROBE_HINTS[error];
    // 拿不到细分：本机实例别甩锅防火墙，远端保留兜底那句
    if (isLocalPeer(peer)) return '本机另一个实例，这个端口没起来（换端口或等它启动）';
    return '对方防火墙可能拦了 ' + (peer.port || selfPort.value) + ' 端口，让对方在 系统设置→隐私与安全性→本地网络 里允许 Shotpad';
}
function peerDot(peer) {
    const state = probeState(peer);
    return state === 'online' ? 'ok' : state === 'offline' ? 'no' : 'wait';
}
function peerStateText(peer) {
    const state = probeState(peer);
    if (state === 'online') {
        const ms = Number(peer && peer.latency_ms) || 0;
        return ms > 0 ? '能连 · ' + ms + 'ms' : '能连';
    }
    return state === 'offline' ? '连不上' : '未探测';
}
function peerKey(peer) {
    return [peer && peer.code, peer && peer.ip, peer && peer.port].join('|');
}
async function copyDiagnostics() {
    try {
        await navigator.clipboard.writeText(diagnosticsText(diag.value));
        diagCopied.value = true;
        toast('诊断信息已复制');
        clearTimeout(diagCopyTimer);
        diagCopyTimer = setTimeout(() => { diagCopied.value = false; }, 2400);
    } catch (e) {
        toast('复制失败，请手动截图', { danger: true });
    }
}
function probeForFriend(friend) {
    const probes = diagPeers.value;
    if (!probes.length) return null;
    const code = String((friend && friend.code) || '');
    const byCode = code ? probes.find(entry => entry && String(entry.code || '') === code) : null;
    if (byCode) return byCode;
    const base = String((friend && friend.base_url) || '').replace('http://', '').replace('https://', '');
    if (!base) return null;
    const cut = base.indexOf(':');
    const ip = cut === -1 ? base : base.slice(0, cut);
    const port = cut === -1 ? '' : base.slice(cut + 1).split('/')[0];
    return probes.find(entry => entry && String(entry.ip || '') === ip && (!port || String(entry.port || '') === port)) || null;
}

async function loadFriends() {
    try {
        const data = await listFriends();
        friends.value = (Array.isArray(data && data.friends) ? data.friends : []).filter(f => f && f.id);
    } catch (e) { /* 旧后端没有好友接口 / 云端离线：好友做空态 */ }
}
async function loadCloudFriendCode() {
    if (!cloudMode.value) { cloudFriendCode.value = ''; return; }
    try { cloudFriendCode.value = await fetchFriendCode(); }
    catch (e) { cloudFriendCode.value = ''; }
}
async function loadFriendRequests() {
    try {
        const data = await listFriendRequests();
        friendRequests.incoming = Array.isArray(data.incoming) ? data.incoming : [];
        friendRequests.outgoing = Array.isArray(data.outgoing) ? data.outgoing : [];
    } catch (e) {
        friendRequests.incoming = [];
        friendRequests.outgoing = [];
    }
}
function requestStatusText(request) {
    return REQUEST_STATUS[String((request && request.status) || 'pending')] || '已处理';
}
async function acceptRequest(request) {
    if (requestBusy.value) return;
    requestBusy.value = String(request.id || '');
    try {
        await acceptFriendRequest(request.id);
        toast('已添加好友');
        await Promise.all([loadFriends(), loadFriendRequests()]);
    } catch (e) {
        toast(e.message || '同意失败', { danger: true });
    } finally {
        requestBusy.value = '';
    }
}
async function rejectRequest(request) {
    if (requestBusy.value) return;
    requestBusy.value = String(request.id || '');
    try {
        await rejectFriendRequest(request.id);
        toast('已拒绝好友申请');
        await loadFriendRequests();
    } catch (e) {
        toast(e.message || '拒绝失败', { danger: true });
    } finally {
        requestBusy.value = '';
    }
}
async function deleteFriend(friend) {
    if (!friend || !friend.id) return;
    if (typeof window !== 'undefined' && !window.confirm('删除好友 ' + (friend.nickname || '这位用户') + '？')) return;
    try {
        await removeFriendApi(friend.id);
        toast('已删除好友');
        await loadFriends();
    } catch (e) {
        toast(e.message || '删除失败', { danger: true });
    }
}
function stopHeartbeat() {
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = 0; }
}
function startHeartbeat() {
    stopHeartbeat();
    if (!cloudMode.value) return;
    sendPresenceHeartbeat().catch(() => {});
    heartbeatTimer = setInterval(() => {
        if (!cloudMode.value) { stopHeartbeat(); return; }
        sendPresenceHeartbeat().catch(() => {});
    }, 45000);
}
async function loadFriendWorks() {
    if (cloudMode.value) return;
    await Promise.all(friends.value.filter(f => f.online).map(async friend => {
        if (friendWorks[friend.id] !== undefined) return;
        try {
            const data = await communityApi('/authors/' + encodeURIComponent(friend.id));
            friendWorks[friend.id] = Number((data.stats || {}).items) || 0;
        } catch (e) { friendWorks[friend.id] = null; }
    }));
}
function toggleFriends() {
    friendsOpen.value = !friendsOpen.value;
    if (!friendsOpen.value) return;
    loadFriends();
    loadFriendRequests();
    loadCloudFriendCode();
    if (cloudMode.value) return;
    loadFriendWorks();
    // 只有存在离线好友时才去探测：没有离线好友就完全不请求诊断接口
    if (friends.value.some(friend => friend && !friend.online)) ensureDiagnostics(false);
}
function friendAvatarImg(friend) {
    const avatar = String((friend && friend.avatar) || '');
    return avatar.startsWith('data:') ? avatar : '';
}
function friendAvatarText(friend) {
    const avatar = String((friend && friend.avatar) || '');
    if (avatar && !avatar.startsWith('data:')) return [...avatar].slice(0, 2).join('');
    return [...String((friend && friend.nickname) || '友')][0];
}
function friendStateText(friend) {
    if (cloudMode.value) {
        const unread = Number((friend && friend.unread) || 0);
        return ((friend && friend.online) ? '在线' : '离线') + (unread > 0 ? ' · ' + unread + ' 条未读' : '');
    }
    if (friend && friend.online) {
        const count = friendWorks[friend.id];
        return '在线' + (count === null || count === undefined ? '' : ' · ' + count + ' 件作品');
    }
    const probe = probeForFriend(friend);
    const stamp = Number(friend && friend.last_seen) || 0;
    // 好友离线、但探测到「端口连不上」：这不是单纯的离线，按细分原因说清楚
    // （行高只够一行，这里不再接「几分钟前在线」，那是普通离线才需要的信息）
    if (probe && probe.reachable === false) {
        const error = String(probe.error || '');
        if (error === 'refused') return '连不上（端口没监听）';
        if (error === 'timeout') return '连不上（超时）';
        return '连不上（可能被防火墙拦）';
    }
    if (!stamp) return '离线';
    return '离线 · ' + (ago(stamp) || '刚刚') + '在线';
}
async function addFriend() {
    const code = addCode.value.trim();
    if (!code) return;
    addBusy.value = true;
    try {
        const data = await addFriendApi(code);
        if (data && data.pending) {
            toast('已发送好友申请，等对方同意');
            await loadFriendRequests();
        } else {
            toast('已添加好友');
            await loadFriends();
        }
        addCode.value = '';
        addOpen.value = false;
    } catch (e) {
        toast(e.message || '加好友失败', { danger: true });
    } finally {
        addBusy.value = false;
    }
}
function openFriendProfile(friend) {
    state.communityAuthor = 'account:' + friend.id;
    friendsOpen.value = false;
}
async function openFriendChat(friend) {
    friendsOpen.value = false;
    try {
        const response = await fetch('/api/canvases', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
        const data = response.ok ? await response.json() : {};
        const list = (Array.isArray(data && data.canvases) ? data.canvases : []).filter(Boolean);
        const ts = c => { const v = Number(c.updated_at || c.created_at || 0); return v < 1e10 ? v * 1000 : v; };
        list.sort((a, b) => ts(b) - ts(a));
        const canvas = list[0];
        if (!canvas) { toast('先打开一张画布，就能在里面聊天'); return; }
        const url = '/static/canvas.html?id=' + encodeURIComponent(canvas.id) + '&project=' + encodeURIComponent(canvas.project || 'default');
        openCanvasUrl(url);
        const frame = frameEl('canvas');
        let tries = 0;
        const target = new URL(url, location.href).href;
        const post = () => {
            let ready = false;
            try {
                const win = frame && frame.contentWindow;
                ready = !!win && win.location.href === target && win.document.readyState === 'complete';
            } catch (e) { ready = false; }
            if (ready || tries++ >= 80) {
                try { frame && frame.contentWindow && frame.contentWindow.postMessage({ type: 'novai:lan-open', friendId: String(friend.id) }, '*'); } catch (e) {}
                return;
            }
            setTimeout(post, 100);
        };
        post();
    } catch (e) {
        toast('打开聊天失败', { danger: true });
    }
}

/* ───────── 背景图 ───────── */
const coverMenu = ref(false);
const focusOpen = ref(false);
const assetOpen = ref(false);
const assets = ref([]);
const assetLoading = ref(false);
const focusDraft = reactive({ x: 50, y: 50 });
const fileEl = ref(null);

async function loadProfile() {
    try {
        const data = await communityApi('/profile');
        mine.value = data;
    } catch (e) { mine.value = null; }
}
function openFocus() {
    coverMenu.value = false;
    focusDraft.x = focusX.value;
    focusDraft.y = focusY.value;
    focusOpen.value = true;
}
async function saveFocus() {
    try {
        await communityApi('/profile', { method: 'PUT', body: { action: 'focus', focus_x: Math.round(focusDraft.x), focus_y: Math.round(focusDraft.y) } });
        focusOpen.value = false;
        await loadProfile();
        toast('背景位置已保存');
    } catch (e) { toast(e.message || '保存失败', { danger: true }); }
}
async function resetCover() {
    coverMenu.value = false;
    try {
        await communityApi('/profile', { method: 'PUT', body: { action: 'reset' } });
        coverBroken.value = false;
        await loadProfile();
        toast('已恢复默认背景');
    } catch (e) { toast(e.message || '恢复失败', { danger: true }); }
}
async function uploadCover() {
    coverMenu.value = false;
    if (fileEl.value) fileEl.value.click();
}
async function onCoverFile(event) {
    const file = (event.target.files || [])[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) { toast('图片太大（上限 8MB）', { danger: true }); return; }
    const dataUrl = await new Promise(resolve => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => resolve('');
        reader.readAsDataURL(file);
    });
    if (!dataUrl) { toast('图片读不出来', { danger: true }); return; }
    try {
        await communityApi('/profile', { method: 'PUT', body: { action: 'upload', data_url: dataUrl } });
        coverBroken.value = false;
        await loadProfile();
        toast('背景已更新');
    } catch (e) { toast(e.message || '上传失败', { danger: true }); }
}
async function openAssetPicker() {
    coverMenu.value = false;
    assetOpen.value = true;
    if (assets.value.length) return;
    assetLoading.value = true;
    try {
        const response = await fetch('/api/local-assets', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
        const data = response.ok ? await response.json() : {};
        assets.value = (Array.isArray(data && data.items) ? data.items : []).filter(it => it && it.url && String(it.kind || '') !== 'video').slice(0, 60);
    } catch (e) { assets.value = []; }
    finally { assetLoading.value = false; }
}
async function pickAsset(item) {
    try {
        await communityApi('/profile', { method: 'PUT', body: { action: 'asset', url: item.url } });
        assetOpen.value = false;
        coverBroken.value = false;
        await loadProfile();
        toast('背景已更新');
    } catch (e) { toast(e.message || '设置失败', { danger: true }); }
}

/* ───────── 分享主页 ── */
const shareOpen = ref(false);
// 登录云端才有公网主页：{网关地址}/u/{user_id}，网关地址取 /api/cloud/server，不写死域名
const cloudHomeLink = computed(() => {
    const gateway = String(cloudServer.baseUrl || cloudServer.defaultUrl || '').replace(/\/+$/, '');
    if (!cloud.loggedIn || !cloudUserId.value || !gateway) return '';
    return gateway + '/u/' + encodeURIComponent(cloudUserId.value);
});
async function copyText(text, label) {
    try { await navigator.clipboard.writeText(text); toast(label + '已复制'); }
    catch (e) { toast('复制失败，请手动记下：' + text); }
}
function copyFriendCode() { shareOpen.value = false; copyText(friendCode.value, '好友码'); }
function copyCloudHome() {
    shareOpen.value = false;
    copyText(cloudHomeLink.value, '云端主页链接');
}
function copyHomeAddress() {
    shareOpen.value = false;
    const host = location.host || '本机';
    copyText('http://' + host + '/', cloud.loggedIn ? '本机地址' : '主页地址');
}

/* ───────── 作品操作 ───────── */
function openPublish() { openCommunityPublish({}); }
function openDetail(item) { if (item && item.id) openCommunityDetail(item.id); }
function editWork(item) {
    openMenu.value = '';
    openCommunityPublish({ kind: item.kind, sourceId: item.source_id || '', itemId: item.id, title: item.title });
}
async function toggleUnlist(item) {
    openMenu.value = '';
    const relist = canRelist(item);
    try {
        await communityApi('/mine/' + encodeURIComponent(item.id) + (relist ? '/relist' : '/unlist'), { method: 'POST' });
        if (cloudMode.value) {
            toast(relist ? (item.status === 'rejected' ? '已重新提交审核' : '已重新上架') : '已从社区下架');
        } else {
            toast(relist ? '已重新上架到社区' : '已从社区下架');
        }
        await loadWorks();
    } catch (e) { toast(e.message || '操作失败', { danger: true }); }
}
async function removeWork(item) {
    openMenu.value = '';
    const where = cloudMode.value ? '云端社区' : '社区';
    if (!window.confirm('删除后' + where + '里就没有这个作品了（源画布 / 技能不会被删除），继续吗？')) return;
    try {
        await communityApi('/mine/' + encodeURIComponent(item.id), { method: 'DELETE' });
        toast('已删除发布');
        await loadWorks();
    } catch (e) { toast(e.message || '删除失败', { danger: true }); }
}

/* ───────── 加载 ───────── */
async function loadMe() {
    try {
        const response = await fetch('/api/lan/me', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
        if (!response.ok) return;
        const data = await response.json();
        if (data && data.me) lanMe.value = data.me;
    } catch (e) { /* 旧后端没有 LAN 接口：退回本机用户 */ }
}
async function loadCloudProfile() {
    try {
        await loadCloud();
        if (!cloud.loggedIn) { cloudProfile.value = null; cloudUserId.value = ''; return; }
        const profile = await fetchCloudProfile();
        cloudProfile.value = profile;
        cloudUserId.value = String(profile.userId || '');
    } catch (e) {
        // 网关没就绪 / 未登录：退回本地资料显示，不拿云端数据覆盖本地
        cloudProfile.value = null;
        cloudUserId.value = '';
    }
}

function onProfileSaved(next) {
    if (next && next.cloud === true) cloudProfile.value = next.profile || null;
    else if (next) lanMe.value = next;
    loadCloudProfile();
    loadProfile();
    broadcast({ type: 'novai:profile' });
}
let worksSeq = 0;
async function loadWorks() {
    const seq = ++worksSeq;
    // 刷新已有列表时保持内容显示，避免每次切回页面都先换骨架再重建全部卡片。
    if (!works.value.length) loading.value = true;
    failed.value = '';
    try {
        const data = await communityApi('/mine');
        if (seq !== worksSeq) return;
        works.value = (Array.isArray(data.items) ? data.items : []).map(item => ({ ...item, mineItem: true }));
    } catch (e) {
        if (seq !== worksSeq) return;
        failed.value = e.message || '';
        works.value = [];
    } finally {
        if (seq === worksSeq) loading.value = false;
    }
}
async function loadTabList(id) {
    if (readonly.value) return;
    if (id === 'likes' && !likes.value.length) {
        try { const data = await communityApi('/likes'); likes.value = (data.items || []).filter(Boolean); } catch (e) { likes.value = []; }
    }
    if (id === 'favorites' && !favorites.value.length) {
        try { const data = await communityApi('/favorites'); favorites.value = (data.items || []).filter(Boolean); } catch (e) { favorites.value = []; }
    }
    if (id === 'clones' && !clones.value.length) {
        try { const data = await communityApi('/clones'); clones.value = (data.items || []).filter(Boolean).map(wrapClone); } catch (e) { clones.value = []; }
    }
}
function switchTab(id) { tab.value = id; loadTabList(id); }

async function loadAuthor() {
    const key = String(state.communityAuthor || '');
    if (!author.value) loading.value = true;
    failed.value = '';
    try {
        const data = key.startsWith('account:')
            ? await communityApi('/authors/' + encodeURIComponent(key.slice(8)))
            : await communityApi('/author/' + encodeURIComponent(key.replace(/^item:/, '')));
        author.value = data;
        authorOnline.value = data.online !== false;
    } catch (e) {
        failed.value = e.message || '打不开这个主页';
        author.value = null;
    } finally {
        loading.value = false;
    }
}

async function loadAll() {
    if (readonly.value) { await loadAuthor(); return; }
    await Promise.all([loadMe(), loadCloudServer(), loadCloudProfile(), loadProfile(), loadWorks(), loadFriends()]);
    await loadCloudFriendCode();
    if (friendsOpen.value) loadFriendRequests();
    if (tab.value !== 'published') loadTabList(tab.value);
}
function closeAuthor() { closeCommunityAuthor(); tab.value = 'published'; loadAll(); }

function onFocusPage(event) {
    if (!event.detail || event.detail.id !== 'me') return;
    if (readonly.value) loadAuthor(); else { loadMe(); loadCloudProfile(); loadProfile(); loadWorks(); loadFriends(); loadCloudFriendCode(); }
}
function onDocDown(event) {
    const insideFriends = !!(event.target.closest && event.target.closest('.mp-frwrap'));
    if (!insideFriends && friendsOpen.value) friendsOpen.value = false;
    if (!event.target.closest || !event.target.closest('.mp-menu, .mp-more, .mp-share')) {
        coverMenu.value = false;
        openMenu.value = '';
        shareOpen.value = false;
    }
}
// Esc 关掉本页所有浮层（背景菜单 / 好友浮层 / 更多 / 分享），不给键盘用户留死路
function onKey(event) {
    if (event.key !== 'Escape') return;
    coverMenu.value = false;
    friendsOpen.value = false;
    openMenu.value = '';
    shareOpen.value = false;
    diagOpen.value = false;
}
// 在别处点赞 / 收藏 / 克隆后，列表和数量都要重拉（列表懒加载，清空后按当前 Tab 重取）
watch(() => state.communityRefresh, () => {
    if (readonly.value) { loadAuthor(); return; }
    likes.value = [];
    favorites.value = [];
    clones.value = [];
    loadWorks();
    loadProfile();
    loadTabList(tab.value);
});
watch(() => state.communityAuthor, () => { loadAll(); });
// 离开「我的」页时退出别人的主页视角，下次进来还是自己的主页
watch(() => state.active, id => { if (id !== 'me' && readonly.value) closeCommunityAuthor(); });
// 登录 / 退出云账号：数据源从云端换回局域网（或反过来），整页重拉
watch(() => cloudMode.value, () => {
    statusFilter.value = '';
    likes.value = [];
    favorites.value = [];
    clones.value = [];
    friendRequests.incoming = [];
    friendRequests.outgoing = [];
    startHeartbeat();
    loadAll();
});

onMounted(() => {
    loadAll();
    startHeartbeat();
    window.addEventListener('novai-page-focus', onFocusPage);
    document.addEventListener('mousedown', onDocDown, true);
    document.addEventListener('keydown', onKey);
});
onBeforeUnmount(() => {
    stopHeartbeat();
    clearTimeout(diagCopyTimer);
    window.removeEventListener('novai-page-focus', onFocusPage);
    document.removeEventListener('mousedown', onDocDown, true);
    document.removeEventListener('keydown', onKey);
});
</script>

<template>
    <div class="mp">
        <div class="mp-cover" :class="{ 'is-default': !coverSource || coverBroken }" :style="coverStyle">
            <template v-if="!readonly">
                <button type="button" class="mp-coverbtn" @click="coverMenu = !coverMenu"><NvIcon name="bg" />更换背景</button>
                <Transition name="mp-pop">
                    <div v-if="coverMenu" class="mp-menu mp-covermenu">
                        <button type="button" @click="uploadCover"><NvIcon name="upload" />上传图片<small>建议 2400×500</small></button>
                        <button type="button" @click="openAssetPicker"><NvIcon name="library" />从素材库选择</button>
                        <button v-if="!cloudMode" type="button" :disabled="!coverSource" @click="openFocus"><NvIcon name="crop" />调整位置</button>
                        <button type="button" @click="resetCover"><NvIcon name="refresh" />恢复默认</button>
                    </div>
                </Transition>
                <input ref="fileEl" type="file" accept="image/*" hidden @change="onCoverFile" />
            </template>
        </div>

        <div class="mp-in">
            <div class="mp-head">
                <span class="mp-av" aria-hidden="true">
                    <img v-if="avatarSrc" :src="avatarSrc" alt="" />
                    <template v-else>{{ avatarText }}</template>
                </span>
                <div class="mp-acts">
                    <template v-if="readonly">
                        <button type="button" class="mp-pill" @click="closeAuthor"><NvIcon name="back" />回到我的主页</button>
                    </template>
                    <template v-else>
                        <div class="mp-share">
                            <button type="button" class="mp-pill" @click="shareOpen = !shareOpen"><NvIcon name="share" />分享主页</button>
                            <Transition name="mp-pop">
                                <div v-if="shareOpen" class="mp-menu mp-sharemenu">
                                    <button v-if="cloudHomeLink" type="button" @click="copyCloudHome"><NvIcon name="cloud" />复制云端主页链接</button>
                                    <button type="button" @click="copyFriendCode"><NvIcon name="copy" />复制好友码<small class="mono">{{ friendCode }}</small></button>
                                    <button type="button" @click="copyHomeAddress"><NvIcon name="link" />{{ cloud.loggedIn ? '复制本机地址（局域网）' : '复制主页地址' }}</button>
                                </div>
                            </Transition>
                        </div>
                        <button type="button" class="mp-pill pri" @click="editOpen = true"><NvIcon name="user" />编辑资料</button>
                    </template>
                </div>
            </div>

            <h1 class="mp-name">
                {{ displayName }}
                <span v-if="readonly" class="mp-viewer">{{ isOnline ? '在线' : '离线' }}</span>
            </h1>
            <p class="mp-sub">
                <template v-if="readonly">局域网里的创作者</template>
                <template v-else-if="cloudActive">Shotpad 云账号{{ cloud.email ? ' · ' + cloud.email : '' }}</template>
                <template v-else>好友码 <span class="mono">{{ friendCode || '—' }}</span> · 局域网身份</template>
            </p>

            <!-- Shotpad 积分（海外版）：登录 / 余额 / 用量 / 模式切换，只在自己的主页显示 -->
            <MeCredits v-if="!readonly" class="mp-credits" />

            <div class="mp-stats">
                <div class="mp-stat"><span>作品</span><b class="mono">{{ stats.items }}</b></div>
                <div class="mp-stat"><span>获赞</span><b class="mono">{{ stats.likes }}</b></div>
                <div class="mp-stat"><span>被克隆</span><b class="mono">{{ stats.clones }}</b></div>
                <div class="mp-stat"><span>浏览</span><b class="mono">{{ stats.views }}</b></div>
                <div v-if="!readonly" class="mp-frwrap">
                    <button type="button" class="mp-stat mp-frbtn" :class="{ open: friendsOpen }" :aria-expanded="friendsOpen" @click="toggleFriends">
                        <span>好友</span><b class="mono">{{ friends.length }}</b><NvIcon name="chev" class="mp-frchev" />
                    </button>
                    <Transition name="mp-pop">
                        <div v-if="friendsOpen" class="mp-friends" role="dialog" aria-label="好友">
                            <div class="mp-fh">
                                <b>好友 <span class="mono">{{ friends.length }}</span></b>
                                <span class="mp-fhacts">
                                    <button v-if="!cloudMode" type="button" class="nv-btn sm" @click="openDiagnostics"><NvIcon name="wifi" />网络诊断</button>
                                    <button type="button" class="nv-btn sm" @click="addOpen = !addOpen"><NvIcon name="plus" />添加好友</button>
                                </span>
                            </div>
                            <div v-if="!cloudMode" class="mp-flogin">
                                <span>登录 Shotpad 账号，和全站用户加好友</span>
                                <button type="button" class="mp-copy" @click="openCloudLogin()">登录</button>
                            </div>
                            <div v-if="addOpen" class="mp-add">
                                <input v-model="addCode" class="nv-field mp-inp" :placeholder="cloudMode ? '粘贴好友码，例如 Shotpad-123456' : '粘贴好友码，例如 Shotpad-483920'" @keydown.enter="addFriend" />
                                <button type="button" class="nv-btn sm primary" :disabled="addBusy || !addCode.trim()" @click="addFriend">{{ addBusy ? '添加中…' : '添加' }}</button>
                            </div>
                            <div v-if="friendRequests.incoming.length || friendRequests.outgoing.length" class="mp-freq">
                                <div class="mp-freqhd">好友申请</div>
                                <div v-for="request in friendRequests.incoming" :key="'in-' + request.id" class="mp-freqrow">
                                    <span class="fx"><b>{{ (request.from || {}).nickname || 'Shotpad 用户' }}</b><small>请求加你为好友</small></span>
                                    <button type="button" class="nv-btn sm primary" :disabled="requestBusy === String(request.id)" @click="acceptRequest(request)">同意</button>
                                    <button type="button" class="nv-btn sm" :disabled="requestBusy === String(request.id)" @click="rejectRequest(request)">拒绝</button>
                                </div>
                                <div v-for="request in friendRequests.outgoing" :key="'out-' + request.id" class="mp-freqrow out">
                                    <span class="fx"><b>{{ (request.to || {}).nickname || 'Shotpad 用户' }}</b><small>{{ requestStatusText(request) }}</small></span>
                                </div>
                            </div>
                            <div v-if="!friends.length" class="mp-fempty">还没有好友，用好友码加一个</div>
                            <div v-for="friend in friends" :key="friend.id" class="mp-frow">
                                <span class="av" :class="{ off: !friend.online }">
                                    <img v-if="friendAvatarImg(friend)" :src="friendAvatarImg(friend)" alt="" />
                                    <template v-else>{{ friendAvatarText(friend) }}</template>
                                    <i v-if="friend.online" class="dot" aria-hidden="true"></i>
                                </span>
                                <span class="fx"><b>{{ friend.nickname || '好友' }}</b><small>{{ friendStateText(friend) }}</small></span>
                                <button type="button" class="nv-btn sm" @click="openFriendProfile(friend)">主页</button>
                                <button type="button" class="nv-btn sm" @click="openFriendChat(friend)">消息<span v-if="Number(friend.unread) > 0" class="mp-unread mono">{{ friend.unread }}</span></button>
                                <button type="button" class="mp-frdel" title="删除好友" aria-label="删除好友" @click="deleteFriend(friend)"><NvIcon name="trash" /></button>
                            </div>
                            <div class="mp-ff">
                                <span>我的好友码 <span class="mono">{{ friendCode || '—' }}</span></span>
                                <button type="button" class="mp-copy" @click="copyText(friendCode, '好友码'); inviteCopied = true">{{ inviteCopied ? '已复制' : '复制' }}</button>
                            </div>
                        </div>
                    </Transition>
                </div>
            </div>

            <div class="mp-sep"></div>

            <div class="mp-bar">
                <nav class="mp-tabs" aria-label="我的作品">
                    <button v-for="entry in TABS" v-show="!readonly || entry.id === 'published'" :key="entry.id" type="button" :class="{ on: tab === entry.id }" :aria-pressed="tab === entry.id" @click="switchTab(entry.id)">
                        <span class="mp-tabtx">{{ entry.label }}<em class="mono">{{ entry.count }}</em></span>
                    </button>
                </nav>
                <span class="sp"></span>
                <div class="mp-ddwrap">
                    <select v-model="sort" class="mp-dd" aria-label="排序">
                        <option v-for="entry in SORTS" :key="entry.id" :value="entry.id">{{ entry.id === 'latest' ? '最新' : '最早' }}</option>
                    </select>
                </div>
                <div class="mp-ddwrap">
                    <select v-model="kindFilter" class="mp-dd" aria-label="类型">
                        <option v-for="entry in KINDS" :key="entry.id" :value="entry.id">{{ entry.label }}</option>
                    </select>
                </div>
                <div v-if="!readonly && tab === 'published'" class="mp-ddwrap">
                    <select v-model="statusFilter" class="mp-dd" aria-label="状态">
                        <option v-for="entry in statuses" :key="entry.id" :value="entry.id">{{ entry.label }}</option>
                    </select>
                </div>
                <label class="mp-search"><input v-model="q" type="search" placeholder="输入作品名称" autocomplete="off" aria-label="搜索作品名称" /><NvIcon name="search" /></label>
                <button v-if="!readonly" type="button" class="mp-pub" :class="{ alone: tab !== 'published' }" @click="openPublish"><NvIcon name="plus" />发布作品</button>
            </div>

            <div v-if="loading" class="mp-skel"><div class="nv-skel" v-for="n in 4" :key="n"></div></div>
            <div v-else-if="failed" class="mp-empty"><b>主页加载失败</b><span>{{ failed }}</span><button type="button" class="nv-btn sm" @click="loadAll">重试</button></div>
            <div v-else-if="!visibleList.length" class="mp-empty">
                <b>{{ emptyText }}</b>
                <span>{{ emptyHint }}</span>
                <button v-if="!readonly" type="button" class="nv-btn primary sm" @click="openPublish">发布作品</button>
            </div>
            <div v-else class="mp-grid">
                <div v-for="item in renderList" :key="item.id" class="mp-card">
                    <button type="button" class="mp-cv" :class="{ off: item.status === 'unlisted' }" @click="openDetail(item)">
                        <img v-if="itemCover(item)" :src="itemCover(item)" alt="" loading="lazy" decoding="async" />
                        <span v-else class="ph"><NvIcon :name="kindMeta(item.kind).icon" /></span>
                        <span class="kind"><NvIcon :name="kindMeta(item.kind).icon" />{{ kindMeta(item.kind).label }}</span>
                        <span v-if="!readonly && tab === 'published'" class="bd">
                            <span :class="statusBadge(item).cls"><NvIcon v-if="statusBadge(item).cls === 'rep' && !cloudMode" name="alert" />{{ statusBadge(item).text }}</span>
                        </span>
                        <span v-else-if="readonly && !item.online" class="bd"><span class="offs">作者离线</span></span>
                    </button>
                    <div v-if="!readonly && tab === 'published'" class="mp-more">
                        <button type="button" class="mp-morebtn" :aria-label="'更多操作 ' + item.title" @click="openMenu = openMenu === item.id ? '' : item.id"><NvIcon name="more" /></button>
                        <Transition name="mp-pop">
                            <div v-if="openMenu === item.id" class="mp-menu mp-moremenu">
                                <button v-if="!cloudMode" type="button" @click="editWork(item)"><NvIcon name="pencil" />编辑信息</button>
                                <button type="button" @click="toggleUnlist(item)"><NvIcon :name="canRelist(item) ? 'up' : 'eyeoff'" />{{ canRelist(item) ? relistLabel(item) : '从社区下架' }}</button>
                                <button type="button" class="danger" @click="removeWork(item)"><NvIcon name="trash" />删除发布</button>
                            </div>
                        </Transition>
                    </div>
                    <button type="button" class="mp-title" @click="openDetail(item)">{{ item.title }}</button>
                    <span class="mp-meta">
                        <span class="mono">{{ (cloudMode ? '' : 'v' + (item.version || 1) + ' · ') + (ago(item.updated_at || item.created_at) || '刚刚') }}</span>
                        <span class="st mono"><span class="n"><NvIcon name="heart" />{{ fmtCount((item.stats || {}).likes) }}</span><span class="n"><NvIcon name="copy" />{{ fmtCount((item.stats || {}).clones) }}</span></span>
                    </span>
                    <span v-if="!readonly && tab === 'published' && cloudMode && item.status === 'rejected' && item.reject_reason" class="mp-reject">驳回原因：{{ item.reject_reason }}</span>
                </div>
            </div>
            <div v-if="restWorks > 0" class="mp-more-row">
                <button type="button" class="nv-btn sm" @click="renderMoreWorks"><NvIcon name="chev" />继续加载（还有 {{ restWorks }} 个）</button>
            </div>
        </div>

        <!-- 调整位置 -->
        <Teleport to="#nv-layer">
            <div v-if="focusOpen" class="mp-scrim" @click="focusOpen = false"></div>
            <div v-if="focusOpen" class="mp-sheet" role="dialog" aria-label="调整背景位置">
                <div class="mp-sh"><b>调整背景位置</b><button type="button" class="mp-x" aria-label="关闭" @click="focusOpen = false"><NvIcon name="x" /></button></div>
                <div class="mp-preview" :style="{ backgroundImage: coverSource ? 'url(\'' + coverSource + '\')' : 'none', backgroundPosition: focusDraft.x + '% ' + focusDraft.y + '%' }"></div>
                <label class="mp-range"><span>左右</span><input v-model.number="focusDraft.x" type="range" min="0" max="100" step="1" /><b class="mono">{{ Math.round(focusDraft.x) }}%</b></label>
                <label class="mp-range"><span>上下</span><input v-model.number="focusDraft.y" type="range" min="0" max="100" step="1" /><b class="mono">{{ Math.round(focusDraft.y) }}%</b></label>
                <div class="mp-shf"><button type="button" class="nv-btn" @click="focusOpen = false">取消</button><button type="button" class="nv-btn primary" @click="saveFocus">保存</button></div>
            </div>

            <!-- 从素材库选择 -->
            <div v-if="assetOpen" class="mp-scrim" @click="assetOpen = false"></div>
            <div v-if="assetOpen" class="mp-sheet mp-assets" role="dialog" aria-label="从素材库选择背景">
                <div class="mp-sh"><b>从素材库选择</b><button type="button" class="mp-x" aria-label="关闭" @click="assetOpen = false"><NvIcon name="x" /></button></div>
                <div v-if="assetLoading" class="mp-fempty">正在读取素材库…</div>
                <div v-else-if="!assets.length" class="mp-fempty">素材库还是空的，先上传几张图</div>
                <div v-else class="mp-assetgrid">
                    <button v-for="asset in assets" :key="asset.id || asset.url" type="button" @click="pickAsset(asset)">
                        <img :src="'/api/media-preview?url=' + encodeURIComponent(asset.url) + '&w=320'" alt="" loading="lazy" />
                    </button>
                </div>
            </div>

            <!-- 网络诊断：结论 + 每台一句 + 复制整段 -->
            <Transition name="mp-diag">
                <div v-if="diagOpen" class="mp-scrim" @click="diagOpen = false"></div>
            </Transition>
            <Transition name="mp-diag">
                <div v-if="diagOpen" class="mp-sheet mp-diag" role="dialog" aria-modal="true" aria-label="网络诊断">
                    <div class="mp-sh">
                        <b>网络诊断</b>
                        <span class="mp-diagacts">
                            <button type="button" class="mp-x" aria-label="重新诊断" :disabled="diagBusy" @click="ensureDiagnostics(true)"><NvIcon name="refresh" /></button>
                            <button type="button" class="mp-x" aria-label="关闭" @click="diagOpen = false"><NvIcon name="x" /></button>
                        </span>
                    </div>

                    <div v-if="diagBusy && !diag" class="mp-diagskel">
                        <div class="nv-skel lead"></div>
                        <div class="nv-skel row"></div>
                        <div class="nv-skel row"></div>
                        <div class="nv-skel row"></div>
                    </div>
                    <div v-else-if="diagMissing" class="mp-diagfail">
                        <b>诊断接口未就绪</b>
                        <span>后端还没提供 /api/lan/diagnostics，等它上线或升级到最新版本后再试</span>
                        <button type="button" class="nv-btn sm" @click="ensureDiagnostics(true)">重试</button>
                    </div>
                    <div v-else-if="!diag" class="mp-diagfail">
                        <b>诊断没跑起来</b>
                        <span>{{ diagError || '请确认 Shotpad 服务正在运行' }}</span>
                        <button type="button" class="nv-btn sm" @click="ensureDiagnostics(true)">重试</button>
                    </div>
                    <template v-else>
                        <p class="mp-diaglead">{{ diagLead }}<em v-if="diagBusy">正在重新探测…</em></p>
                        <div class="mp-diaglist">
                            <div v-for="peer in diagPeers" :key="peerKey(peer)" class="mp-diagrow">
                                <i class="d" :class="peerDot(peer)" aria-hidden="true"></i>
                                <span class="fx">
                                    <b>
                                        {{ peerName(peer) }}
                                        <em class="mono">{{ peer.code || '———' }}</em>
                                        <span v-if="isLocalPeer(peer)" class="tag">本机其他实例</span>
                                    </b>
                                    <small class="mono">{{ peer.ip ? peer.ip + ':' + (peer.port || '—') : '地址未知' }}</small>
                                    <small v-if="peerHint(peer)" class="hint">{{ peerHint(peer) }}</small>
                                </span>
                                <span class="st">{{ peerStateText(peer) }}</span>
                            </div>
                            <div v-if="!diagPeers.length" class="mp-fempty">没发现别的机器：确认两边连的是同一个 Wi-Fi / 交换机</div>
                        </div>
                        <div class="mp-shf">
                            <button type="button" class="nv-btn" @click="diagOpen = false">关闭</button>
                            <button type="button" class="nv-btn primary" @click="copyDiagnostics">{{ diagCopied ? '已复制' : '复制诊断信息' }}</button>
                        </div>
                    </template>
                </div>
            </Transition>
        </Teleport>

        <MeProfileDialog v-if="editOpen" :me="lanMe || {}" @close="editOpen = false" @saved="onProfileSaved" />
    </div>
</template>

<style scoped>
.mp { position: absolute; inset: 0; overflow-y: auto; overflow-x: hidden; color: var(--ink); }
/* 顶部通栏背景：250 高，铺满窗口宽；默认是一张中性灰渐变 */
.mp-cover { position: relative; height: 250px; width: 100%; background-color: #d9d9dd; background-size: cover; background-repeat: no-repeat; background-position: 50% 50%; }
.mp-cover.is-default { background-image: linear-gradient(135deg, #e7e7ea 0%, #d5d5da 45%, #c6c6cc 100%); }
.mp-coverbtn { position: absolute; right: 20px; bottom: 16px; z-index: 3; height: 32px; padding: 0 14px; border: 0; border-radius: 16px; background: rgba(20,20,22,.55); backdrop-filter: blur(24px) saturate(160%); -webkit-backdrop-filter: blur(24px) saturate(160%); color: #fff; font: 500 12.5px/1 var(--font-sans); display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }
.mp-coverbtn:hover { background: rgba(20,20,22,.72); }
.mp-coverbtn .nv-i { width: 13px; height: 13px; }
.mp-covermenu { position: absolute; right: 20px; bottom: 54px; }
.mp-menu { min-width: 190px; padding: 4px; border-radius: 12px; background: var(--solid); box-shadow: var(--shadow-pop); animation: mpPop .14s ease both; z-index: 6; }
.mp-menu button { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 30px; padding: 4px 10px; border: 0; border-radius: 8px; background: transparent; color: var(--ink); font: 400 12.5px/18px var(--font-sans); text-align: left; cursor: pointer; }
.mp-menu button:hover:not(:disabled) { background: var(--fill-1); }
.mp-menu button:disabled { opacity: .42; cursor: not-allowed; }
.mp-menu button.danger { color: var(--danger); }
.mp-menu button.danger .nv-i { color: var(--danger); }
.mp-menu button .nv-i { width: 14px; height: 14px; color: var(--ink-3); flex: none; }
.mp-menu small { margin-left: auto; color: var(--ink-4); font: 400 10.5px/1 var(--font-mono); }
@keyframes mpPop { from { opacity: 0; transform: translateY(4px); } }
.mp-pop-enter-active, .mp-pop-leave-active { transition: opacity .14s ease, transform .14s ease; }
.mp-pop-enter-from, .mp-pop-leave-to { opacity: 0; transform: translateY(4px); }

/* 内容区：左右留白走 --page-gutter */
.mp-in { position: relative; width: calc(100% - var(--page-gutter) * 2); margin: 0 auto; padding-bottom: 96px; }
/* 头像压在背景下沿：封面是定位元素，会在普通流内容之上绘制，这里把头像行提到同一层。
   这行整宽横跨封面下沿，指针事件只给头像和按钮，别挡住「更换背景」。 */
.mp-head { position: relative; z-index: 2; display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; margin-top: -56px; pointer-events: none; }
.mp-head .mp-av, .mp-head .mp-acts { pointer-events: auto; }
.mp-av { width: 112px; height: 112px; flex: none; border-radius: 50%; overflow: hidden; background: var(--fill-2); display: inline-flex; align-items: center; justify-content: center; font: 500 44px/1 var(--font-sans); color: var(--ink); box-shadow: 0 0 0 4px #fff; }
.mp-av img { width: 100%; height: 100%; object-fit: cover; display: block; }
.mp-acts { display: flex; align-items: center; gap: 8px; padding-bottom: 8px; }
.mp-pill { height: 34px; padding: 0 15px; border: 0; border-radius: 17px; background: var(--fill-1); color: var(--ink); font: 500 12.5px/1 var(--font-sans); display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }
.mp-pill:hover { background: var(--fill-2); }
.mp-pill.pri { background: var(--accent); color: var(--on-accent); }
.mp-pill.pri:hover { opacity: .9; }
.mp-pill .nv-i { width: 13px; height: 13px; }
.mp-share { position: relative; }
.mp-sharemenu { position: absolute; right: 0; top: calc(100% + 6px); width: max-content; max-width: min(320px, calc(100vw - 32px)); }

.mp-name { margin: 14px 0 0; font: 600 22px/28px var(--font-sans); letter-spacing: -.015em; display: flex; align-items: center; gap: 8px; }
.mp-viewer { height: 20px; padding: 0 8px; border-radius: 10px; background: var(--fill-1); color: var(--ink-3); font: 400 11px/20px var(--font-sans); }
.mp-sub { margin: 5px 0 0; font: 400 12px/17px var(--font-sans); color: var(--ink-3); }
.mp-sub .mono { color: var(--ink-2); }

.mp-credits { margin-top: 18px; }
.mp-stats { display: flex; align-items: center; gap: 8px; margin-top: 18px; flex-wrap: wrap; }
.mp-stat { display: flex; flex-direction: column; gap: 2px; min-width: 96px; padding: 10px 14px; border-radius: 14px; background: var(--fill-1); border: 0; color: var(--ink); text-align: left; }
.mp-stat span { font: 400 11px/15px var(--font-sans); color: var(--ink-3); }
.mp-stat b { font: 600 18px/22px var(--font-mono); font-variant-numeric: tabular-nums; }
.mp-frwrap { position: relative; }
.mp-frbtn { align-items: flex-start; position: relative; cursor: pointer; }
.mp-frbtn.open { background: var(--fill-2); }
.mp-frbtn .mp-frchev { position: absolute; right: 12px; bottom: 15px; width: 12px; height: 12px; color: var(--ink-3); }
.mp-friends { position: absolute; left: 0; bottom: calc(100% + 8px); top: auto; z-index: 7; width: 372px; max-height: min(560px, calc(100vh - 140px)); overflow-y: auto; padding: 12px; border-radius: 16px; background: color-mix(in srgb, var(--solid) 88%, transparent); backdrop-filter: blur(44px) saturate(190%); -webkit-backdrop-filter: blur(44px) saturate(190%); box-shadow: var(--shadow-pop); }
.mp-fh { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 0 2px 8px; font: 600 13px/18px var(--font-sans); }
.mp-fhacts { display: flex; align-items: center; gap: 6px; }
.mp-add { display: flex; gap: 6px; padding-bottom: 8px; }
.mp-inp { flex: 1; min-width: 0; border: 0; }
.mp-fempty { padding: 14px 2px; text-align: center; color: var(--ink-4); font: 400 12px/18px var(--font-sans); }
.mp-frow { display: flex; align-items: center; gap: 8px; padding: 6px 2px; }
.mp-frow .av { position: relative; width: 30px; height: 30px; flex: none; border-radius: 50%; background: var(--fill-2); color: var(--ink-2); display: inline-flex; align-items: center; justify-content: center; font: 500 12px/1 var(--font-sans); }
.mp-frow .av.off { opacity: .6; }
.mp-frow .av img { width: 100%; height: 100%; object-fit: cover; border-radius: 50%; display: block; }
.mp-frow .av .dot { position: absolute; right: -1px; bottom: -1px; width: 8px; height: 8px; border-radius: 50%; background: var(--success); box-shadow: 0 0 0 2px var(--solid); }
.mp-frow .fx { flex: 1; min-width: 0; }
.mp-frow b { display: block; font: 500 12.5px/17px var(--font-sans); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mp-frow small { display: block; font: 400 11px/15px var(--font-sans); color: var(--ink-3); }
.mp-unread { margin-left: 4px; padding: 0 4px; border-radius: 7px; background: var(--danger); color: #fff; font: 500 10px/14px var(--font-mono); }
.mp-ff { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 10px 2px 0; padding: 10px 8px 2px; border-radius: 10px; background: var(--fill-1); font: 400 11.5px/16px var(--font-sans); color: var(--ink-3); }
.mp-copy { border: 0; background: var(--fill-1); color: var(--ink); height: 24px; padding: 0 10px; border-radius: 12px; font: 500 11.5px/1 var(--font-sans); cursor: pointer; }
.mp-copy:hover { background: var(--fill-2); }
/* 云账号引导 / 好友申请：不抢视线，只用一条浅底 */
.mp-flogin { display: flex; align-items: center; gap: 8px; margin: 0 0 8px; padding: 8px 10px; border-radius: 10px; background: var(--fill-1); color: var(--ink-3); font: 400 11.5px/17px var(--font-sans); }
.mp-flogin span { flex: 1; min-width: 0; }
.mp-freq { margin: 0 0 8px; padding: 6px 0 2px; }
.mp-freqhd { padding: 0 2px 4px; color: var(--ink-3); font: 500 11px/16px var(--font-sans); }
.mp-freqrow { display: flex; align-items: center; gap: 6px; padding: 5px 2px; }
.mp-freqrow .fx { flex: 1; min-width: 0; }
.mp-freqrow b { display: block; font: 500 12px/17px var(--font-sans); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mp-freqrow small { display: block; font: 400 10.5px/15px var(--font-sans); color: var(--ink-3); }
.mp-freqrow .nv-btn { height: 26px; border-radius: 13px; padding: 0 10px; }
.mp-freqrow.out { opacity: .82; }
.mp-frdel { width: 26px; height: 26px; flex: none; border: 0; border-radius: 13px; background: transparent; color: var(--ink-4); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; }
.mp-frdel:hover { background: var(--danger-fill); color: var(--danger); }
.mp-frdel .nv-i { width: 13px; height: 13px; }

/* 分隔只靠留白（不加发丝线） */
.mp-sep { height: 0; margin: 22px 0 6px; }

/* 工具行 */
.mp-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.mp-tabs { display: flex; gap: 4px; flex-wrap: wrap; }
.mp-tabs button { height: 32px; padding: 0 12px; border: 0; border-radius: 16px; background: transparent; color: var(--ink-3); font: 600 14px/1 var(--font-sans); display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }
.mp-tabtx { display: inline-flex; align-items: baseline; gap: 5px; }
.mp-tabs button:hover { color: var(--ink); }
.mp-tabs button.on { background: var(--fill-1); color: var(--ink); }
.mp-tabs em { font-style: normal; font: 400 11px/1 var(--font-mono); color: var(--ink-4); }
.mp-tabs button.on em { color: var(--ink-3); }
.sp { flex: 1; }
.mp-ddwrap { position: relative; }
.mp-dd { height: 30px; padding: 0 24px 0 10px; border: 0; border-radius: 15px; background-color: var(--fill-1); color: var(--ink-2); font: 500 12px/1 var(--font-sans); cursor: pointer; appearance: none; -webkit-appearance: none; background-image: var(--select-caret); background-repeat: no-repeat; background-position: calc(100% - 8px) 50%; background-size: 10px; }
.mp-dd:hover { background-color: var(--fill-2); color: var(--ink); }
.mp-search { display: flex; align-items: center; gap: 6px; height: 30px; padding: 0 10px; border-radius: 15px; background: var(--fill-1); color: var(--ink-3); }
.mp-search input { width: 128px; border: 0; outline: 0; background: transparent; color: var(--ink); font: 400 12px/1 var(--font-sans); }
.mp-search input::-webkit-search-cancel-button { display: none; }
.mp-search .nv-i { width: 13px; height: 13px; }
.mp-pub { height: 32px; padding: 0 15px; border: 0; border-radius: 16px; background: var(--accent); color: var(--on-accent); font: 500 12.5px/1 var(--font-sans); display: inline-flex; align-items: center; gap: 4px; cursor: pointer; }
.mp-pub:hover { opacity: .9; }
.mp-pub.alone { margin-left: auto; }
.mp-pub .nv-i { width: 13px; height: 13px; }

/* 作品网格：4 列 4:5 */
.mp-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 26px 18px; margin-top: 18px; }
.mp-more-row { display: flex; justify-content: center; padding: 4px 0 0; }
.mp-card { position: relative; min-width: 0; }
.mp-cv { position: relative; display: block; width: 100%; aspect-ratio: 4 / 5; border: 0; padding: 0; border-radius: 14px; overflow: hidden; background: var(--fill-1); cursor: pointer; transition: transform var(--duration-base) var(--ease-out), box-shadow var(--duration-base) var(--ease-out); }
.mp-cv img { width: 100%; height: 100%; object-fit: cover; display: block; transition: transform 600ms var(--ease-out); }
.mp-cv .ph { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; color: var(--ink-4); }
.mp-cv .ph .nv-i { width: 28px; height: 28px; }
.mp-card:hover .mp-cv { transform: translateY(-2px); box-shadow: var(--shadow-lift); }
.mp-card:hover .mp-cv img { transform: scale(1.03); }
.mp-cv.off img, .mp-cv.off .ph { filter: grayscale(1); opacity: .5; }
.mp-cv .kind { position: absolute; left: 10px; top: 10px; z-index: 2; height: 22px; padding: 0 9px; border-radius: 11px; background: rgba(0,0,0,.36); color: #fff; font: 400 11px/22px var(--font-sans); display: inline-flex; align-items: center; gap: 4px; }
.mp-cv .kind .nv-i { width: 11px; height: 11px; }
.mp-cv .bd { position: absolute; left: 10px; bottom: 10px; z-index: 2; display: flex; gap: 5px; }
.mp-cv .bd .ok, .mp-cv .bd .offs, .mp-cv .bd .rep { height: 20px; padding: 0 8px; border-radius: 10px; font: 400 10.5px/20px var(--font-sans); display: inline-flex; align-items: center; gap: 3px; background: rgba(0,0,0,.36); color: #fff; }
.mp-cv .bd .offs { background: rgba(0,0,0,.5); color: rgba(255,255,255,.82); }
.mp-cv .bd .rep { background: rgba(180,35,24,.86); }
.mp-cv .bd .wait { background: rgba(0,0,0,.36); color: rgba(255,255,255,.9); }
.mp-reject { display: block; margin-top: 4px; font: 400 11px/16px var(--font-sans); color: var(--danger); }
.mp-reject + .mp-title { margin-top: 2px; }
.mp-cv .bd .rep .nv-i { width: 10px; height: 10px; }
.mp-more { position: absolute; right: 8px; top: 8px; z-index: 3; }
.mp-morebtn { width: 26px; height: 26px; border: 0; border-radius: 13px; background: rgba(0,0,0,.32); color: #fff; display: flex; align-items: center; justify-content: center; cursor: pointer; opacity: 0; transition: opacity .16s; }
.mp-card:hover .mp-morebtn, .mp-morebtn:focus-visible { opacity: 1; }
.mp-morebtn .nv-i { width: 14px; height: 14px; }
.mp-moremenu { position: absolute; right: 0; top: calc(100% + 6px); }
.mp-title { display: block; width: 100%; margin-top: 9px; padding: 0; border: 0; background: none; text-align: left; color: var(--ink); font: 500 13px/18px var(--font-sans); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer; }
.mp-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 4px; font: 400 11px/15px var(--font-sans); color: var(--ink-3); }
.mp-meta .mono { font: 400 10.5px/15px var(--font-mono); color: var(--ink-4); }
.mp-meta .st { display: inline-flex; align-items: center; gap: 10px; flex: none; }
.mp-meta .st .n { display: inline-flex; align-items: center; gap: 3px; }
.mp-meta .st .n .nv-i { width: 12px; height: 12px; }

.mp-empty { display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 64px 0 40px; text-align: center; color: var(--ink-3); font: 400 12.5px/19px var(--font-sans); }
.mp-empty b { font: 500 15px/21px var(--font-sans); color: var(--ink); }
.mp-empty .nv-btn { margin-top: 10px; }
.mp-skel { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 26px 18px; margin-top: 18px; }
.mp-skel .nv-skel { aspect-ratio: 4 / 5; border-radius: 14px; }

/* 弹层 */
.mp-scrim { position: fixed; inset: 0; z-index: 86; background: var(--scrim); backdrop-filter: var(--material-thin); -webkit-backdrop-filter: var(--material-thin); }
.mp-sheet { position: fixed; left: 50%; top: 50%; transform: translate(-50%, -50%); z-index: 87; width: min(420px, calc(100vw - 32px)); padding: 16px; border-radius: 18px; background: color-mix(in srgb, var(--solid) 90%, transparent); backdrop-filter: blur(44px) saturate(190%); -webkit-backdrop-filter: blur(44px) saturate(190%); box-shadow: var(--shadow-dialog); font-family: var(--font-sans); }
.mp-assets { width: min(640px, calc(100vw - 32px)); }
.mp-sh { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-bottom: 10px; font: 600 14px/20px var(--font-sans); }
.mp-x { width: 26px; height: 26px; border: 0; border-radius: 13px; background: transparent; color: var(--ink-3); display: flex; align-items: center; justify-content: center; cursor: pointer; }
.mp-x:hover { background: var(--fill-1); color: var(--ink); }
.mp-x .nv-i { width: 14px; height: 14px; }
.mp-preview { height: 120px; border-radius: 12px; background-color: var(--fill-2); background-size: cover; background-repeat: no-repeat; margin-bottom: 10px; }
.mp-range { display: flex; align-items: center; gap: 10px; height: 34px; font: 400 12px/18px var(--font-sans); color: var(--ink-3); }
.mp-range span { width: 32px; flex: none; }
.mp-range input { flex: 1; accent-color: var(--ink); }
.mp-range b { width: 44px; text-align: right; font: 500 11.5px/1 var(--font-mono); color: var(--ink); }
.mp-shf { display: flex; justify-content: flex-end; gap: 8px; padding-top: 12px; }
.mp-assetgrid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; max-height: 46vh; overflow-y: auto; }
.mp-assetgrid button { border: 0; padding: 0; border-radius: 10px; overflow: hidden; background: var(--fill-1); aspect-ratio: 16 / 10; cursor: pointer; }
.mp-assetgrid img { width: 100%; height: 100%; object-fit: cover; display: block; }
.mp-assetgrid button:hover { box-shadow: var(--shadow-lift); }

/* 网络诊断：沿用 .mp-sheet 的磨砂玻璃底 + 柔和投影；状态只用圆点表达，不画边框 */
.mp-diag { width: min(600px, calc(100vw - 32px)); max-height: min(78vh, 760px); display: flex; flex-direction: column; }
.mp-diagacts { display: flex; align-items: center; gap: 2px; }
.mp-diaglead { margin: 0 0 10px; font: 400 12.5px/19px var(--font-sans); color: var(--ink-2); }
.mp-diaglead em { display: block; margin-top: 3px; font-style: normal; font: 400 11.5px/16px var(--font-sans); color: var(--ink-3); }
.mp-diaglist { flex: 1; min-height: 0; overflow-y: auto; margin: 0 -4px; padding: 0 4px; display: flex; flex-direction: column; gap: 2px; }
.mp-diagrow { display: flex; align-items: flex-start; gap: 10px; padding: 9px 8px; border-radius: 12px; transition: background var(--duration-fast) var(--ease-out); }
@media (hover: hover) and (pointer: fine) { .mp-diagrow:hover { background: var(--fill-1); } }
.mp-diagrow .d { width: 8px; height: 8px; flex: none; margin-top: 6px; border-radius: 50%; }
.mp-diagrow .d.ok { background: var(--success); }
.mp-diagrow .d.no { background: var(--ink-4); }
.mp-diagrow .d.wait { background: #d7a13a; }
.mp-diagrow .fx { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.mp-diagrow b { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; font: 500 13px/18px var(--font-sans); }
.mp-diagrow b em { font-style: normal; font: 400 11px/1 var(--font-mono); letter-spacing: .03em; color: var(--ink-3); }
.mp-diagrow .tag { height: 16px; padding: 0 6px; border-radius: 8px; background: var(--fill-2); color: var(--ink-3); font: 400 10px/16px var(--font-sans); }
.mp-diagrow small { font: 400 11.5px/17px var(--font-mono); color: var(--ink-3); }
.mp-diagrow .hint { margin-top: 3px; font: 400 11.5px/18px var(--font-sans); color: var(--ink-2); }
.mp-diagrow .st { flex: none; margin-top: 1px; font: 500 12px/18px var(--font-sans); color: var(--ink-2); }
.mp-diagskel { display: flex; flex-direction: column; gap: 10px; }
.mp-diagskel .lead { height: 34px; border-radius: 10px; }
.mp-diagskel .row { height: 54px; border-radius: 12px; }
.mp-diagfail { display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 34px 0 24px; text-align: center; color: var(--ink-3); font: 400 12.5px/19px var(--font-sans); }
.mp-diagfail b { font: 500 15px/21px var(--font-sans); color: var(--ink); }
.mp-diagfail .nv-btn { margin-top: 8px; }
/* 进出只动 opacity + 极小缩放；弹层是模态，起点保持屏幕中心（Emil：modal 不用触发器原点），退比进快 */
.mp-diag-enter-active, .mp-diag-leave-active { transition: opacity 200ms var(--ease-out); }
.mp-sheet.mp-diag.mp-diag-enter-active, .mp-sheet.mp-diag.mp-diag-leave-active { transition: opacity 200ms var(--ease-out), transform 200ms var(--ease-out); }
.mp-diag-leave-active, .mp-sheet.mp-diag.mp-diag-leave-active { transition-duration: 140ms; }
.mp-diag-enter-from, .mp-diag-leave-to { opacity: 0; }
.mp-sheet.mp-diag.mp-diag-enter-from, .mp-sheet.mp-diag.mp-diag-leave-to { transform: translate(-50%, -50%) scale(.98); }
@media (prefers-reduced-motion: reduce) {
    .mp-diag-enter-active, .mp-diag-leave-active, .mp-sheet.mp-diag.mp-diag-enter-active, .mp-sheet.mp-diag.mp-diag-leave-active { transition: opacity 120ms linear; }
    .mp-sheet.mp-diag.mp-diag-enter-from, .mp-sheet.mp-diag.mp-diag-leave-to { transform: translate(-50%, -50%); }
}

/* 焦点：输入框不出现光圈（设计硬规则）；按钮只在键盘操作时给墨色描边，点完不留蓝框 */
.mp input:focus, .mp select:focus, .mp button:focus { outline: none; box-shadow: none; }
.mp button:focus-visible, .mp select:focus-visible {
    outline: 1.5px solid var(--accent); outline-offset: 2px;
}

@media (max-width: 1100px) {
    .mp-grid, .mp-skel { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
@media (max-width: 860px) {
    .mp-grid, .mp-skel { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .mp-cover { height: 190px; }
    .mp-av { width: 88px; height: 88px; margin-top: -44px; }
    .mp-head { margin-top: -44px; }
    .mp-search input { width: 96px; }
}
</style>
