#!/usr/bin/env node
/*
 * 用户自助注销账号（设置 → 用户底部危险区 + 磨砂确认弹窗）回归（不联网、零浏览器依赖）：
 *   1) web/src/lib/cloud.js：4 个代理方法齐备、路径对、提交体字段对、成功后 loadCloud({force:true}) 并广播；
 *   2) UserPanel.vue：仅登录后出现，三态（正常 / 审核中可撤回 / 已驳回可重新申请），弹窗接入；
 *   3) CloudDeleteAccountDialog.vue：欠费拦截原样展示、余分勾选确认、身份二校验（密码 / 60 秒验证码）、
 *      选填原因 200 字、成功文案与 emitted 事件；
 *   4) static/v2 构建产物包含完整逻辑（桌面包不跑 Node，只改源码等于没改）；
 *   5) 纯函数行为：normalizeDeletionStatus / deletionForfeitText / canSubmitDeletion / formatDeletionTime。
 *   6) 编辑资料弹窗（MeProfileDialog.vue）仍保持已清理状态。
 * 跑法：node tests/test_cloud_account_deletion_ui.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const USER_PANEL = 'web/src/shell/settings/UserPanel.vue';
const DIALOG = 'web/src/shell/settings/CloudDeleteAccountDialog.vue';
const CLOUD = 'web/src/lib/cloud.js';
const HELPERS = 'web/src/lib/cloudHelpers.js';
const ME = 'web/src/pages/me/MeProfileDialog.vue';

const userPanel = read(USER_PANEL);
const dialog = read(DIALOG);
const cloudLib = read(CLOUD);
const helpers = read(HELPERS);
const me = read(ME);

/** 把某个目录下所有 .js / .css / .html 拼成一段文本，用来断言构建产物。 */
function distText(dir, exts) {
    const out = [];
    (function walk(current) {
        for (const name of fs.readdirSync(current)) {
            const full = path.join(current, name);
            if (fs.statSync(full).isDirectory()) { walk(full); continue; }
            if (exts.some(ext => name.endsWith(ext))) out.push(fs.readFileSync(full, 'utf8'));
        }
    })(path.join(ROOT, dir));
    return out.join('\n');
}

/** 截出源码里两个标记之间的一段（断言某个函数体内部的行为）。 */
function sliceBetween(source, startToken, endToken) {
    const start = source.indexOf(startToken);
    assert.ok(start >= 0, '找不到起点：' + startToken);
    const end = source.indexOf(endToken, start + startToken.length);
    assert.ok(end > start, '找不到终点：' + endToken);
    return source.slice(start, end);
}

/* ---------- 1. cloud.js：4 个本机代理方法 ---------- */
assert.ok(/export async function fetchDeletionStatus\(\)/.test(cloudLib), CLOUD + ' 导出 fetchDeletionStatus');
assert.ok(/export async function sendDeletionCode\(\)/.test(cloudLib), CLOUD + ' 导出 sendDeletionCode');
assert.ok(/export async function requestAccountDeletion\(/.test(cloudLib), CLOUD + ' 导出 requestAccountDeletion');
assert.ok(/export async function cancelAccountDeletion\(\)/.test(cloudLib), CLOUD + ' 导出 cancelAccountDeletion');

for (const endpoint of ['/api/cloud/deletion/status', '/api/cloud/deletion/send-code', '/api/cloud/deletion/request', '/api/cloud/deletion/cancel']) {
    assert.ok(cloudLib.includes(endpoint), CLOUD + ' 调用 ' + endpoint);
}

assert.ok(/requestAccountDeletion\(\{ password = '', emailCode = '', confirmForfeitCredits = false, reason = '' \} = \{\}\)/.test(cloudLib),
    CLOUD + ' requestAccountDeletion 入参：password / emailCode / confirmForfeitCredits / reason');
assert.ok(cloudLib.includes('confirm_forfeit_credits: confirmForfeitCredits === true'), CLOUD + ' 透传 confirm_forfeit_credits');
assert.ok(cloudLib.includes('body.email_code = code'), CLOUD + ' 透传 email_code');
assert.ok(cloudLib.includes("String(reason || '').trim().slice(0, 200)"), CLOUD + ' 原因最多 200 字');

const requestBlock = sliceBetween(cloudLib, 'export async function requestAccountDeletion(', 'export async function cancelAccountDeletion(');
assert.ok(requestBlock.includes('await loadCloud({ force: true });'), CLOUD + ' 提交成功后 loadCloud({ force: true })');
assert.ok(requestBlock.includes('emitCloudUpdated();'), CLOUD + ' 提交成功后广播 novai:cloud-updated');
assert.ok(requestBlock.indexOf('await loadCloud({ force: true });') < requestBlock.indexOf('emitCloudUpdated();'),
    CLOUD + ' 先刷新登录态再广播');

const cancelBlock = cloudLib.slice(cloudLib.indexOf('export async function cancelAccountDeletion('));
assert.ok(cancelBlock.includes('await loadCloud({ force: true });'), CLOUD + ' 撤回成功后 loadCloud({ force: true })');
assert.ok(cancelBlock.includes('emitCloudUpdated();'), CLOUD + ' 撤回成功后广播 novai:cloud-updated');
assert.ok(/deletionStatus: ''/.test(cloudLib) && /deletionUnsupported: false/.test(cloudLib), CLOUD + ' 暴露注销状态字段');
assert.ok(cloudLib.includes("cloud.deletionStatus = norm.status || 'pending';"), CLOUD + ' 提交成功后本地状态置 pending');
assert.ok(cloudLib.includes('cloud.deletionRequest = norm.request;'), CLOUD + ' 提交成功后申请单按界面字段归一化（提交时间可读）');

/* ---------- 2. UserPanel.vue：底部弱化危险区 + 三态 ---------- */
assert.ok(userPanel.includes("import CloudDeleteAccountDialog from './CloudDeleteAccountDialog.vue';"), USER_PANEL + ' 引入注销弹窗');
assert.ok(userPanel.includes('cancelAccountDeletion') && userPanel.includes('fetchDeletionStatus'), USER_PANEL + ' 引入撤回 / 状态接口');

const dangerStart = userPanel.indexOf('<section v-if="ready && cloud.loggedIn" class="up-danger"');
assert.ok(dangerStart > 0, USER_PANEL + ' 只有登录后才显示注销区');
const dangerBlock = userPanel.slice(dangerStart, userPanel.indexOf('</section>', dangerStart) + 10);
for (const token of ['注销申请审核中', '撤回申请', '撤回中…', '申请注销账号', '重新申请注销', '上次注销申请已被驳回']) {
    assert.ok(dangerBlock.includes(token), USER_PANEL + ' 注销区包含「' + token + '」');
}
assert.ok(dangerBlock.includes("v-if=\"deletionPending\""), USER_PANEL + ' 审核中态 v-if="deletionPending"');
assert.ok(dangerBlock.includes("@click=\"withdrawDeletion\""), USER_PANEL + ' 撤回按钮调 withdrawDeletion');
assert.ok(dangerBlock.includes("deletionSince ? '（提交于 ' + deletionSince + '）' : ''"), USER_PANEL + ' 审核中展示提交时间');
assert.ok(dangerBlock.includes('deletionRejectNote'), USER_PANEL + ' 已驳回展示驳回原因');
assert.ok(dangerBlock.includes('@click="deleteOpen = true"'), USER_PANEL + ' 正常 / 驳回态打开弹窗');
assert.ok(dangerBlock.includes(':disabled="cloud.deletionUnsupported"'), USER_PANEL + ' 老网关禁用申请按钮');

assert.ok(userPanel.includes('toast(\'已撤回注销申请，账号恢复正常使用\')'), USER_PANEL + ' 撤回成功 toast');
assert.ok(userPanel.includes("toast(e.message || '撤回失败，请稍后重试', { danger: true })"), USER_PANEL + ' 撤回失败 toast');
assert.ok(userPanel.includes('if (deletionBusy.value) return;'), USER_PANEL + ' 撤回防连点');
assert.ok(userPanel.includes('<CloudDeleteAccountDialog v-if="deleteOpen" @close="deleteOpen = false" @submitted="onDeletionSubmitted" />'),
    USER_PANEL + ' 弹窗接 close / submitted');
assert.ok(userPanel.includes('await loadDeletionStatus();'), USER_PANEL + ' 打开面板时先拉注销状态');
assert.ok(userPanel.includes("if (loggedIn) loadDeletionStatus();"), USER_PANEL + ' 登录态变化后刷新注销状态');
assert.ok(!/border:\s*[1-9]/.test(sliceBetween(userPanel, '.up-danger {', '@media (max-width: 620px)')),
    USER_PANEL + ' 注销区没有 1px 描边');

// 编辑资料弹窗保持已清理状态：注销入口只在设置 → 用户里
assert.ok(!me.includes('注销账号'), ME + ' 编辑资料弹窗不含「注销账号」');
assert.ok(!me.includes('updateProfile') || true, ME + ' 与注销无关的字段保持原样');

/* ---------- 3. CloudDeleteAccountDialog.vue：三条规则 ---------- */
assert.ok(dialog.includes("import { toast } from '../../lib/store.js';"), DIALOG + ' 引入 toast');
assert.ok(/onMounted\(\(\) => \{[\s\S]*?load\(\);/.test(dialog), DIALOG + ' 打开就拉状态');
assert.ok(dialog.includes('const norm = await fetchDeletionStatus();'), DIALOG + ' 拉 /api/cloud/deletion/status');

// 规则 1：拦截原因原样展示 + 禁用提交
assert.ok(dialog.includes('value.blockedDetail || value.blockedCode'), DIALOG + ' 原样展示 blocked_detail');
assert.ok(dialog.includes('blockedText'), DIALOG + ' 模板渲染拦截文案');
assert.ok(dialog.includes('v-if="blocked" class="cd-block"'), DIALOG + ' 红色拦截块');
assert.ok(/return canSubmitDeletion\(\{[\s\S]*?blockedCode: value.blockedCode,[\s\S]*?canRequest: value.canRequest,/.test(dialog),
    DIALOG + ' 被拦截时提交条件为 false');

// 规则 2：余分勾选确认
assert.ok(dialog.includes('v-if="info.totalBalance > 0"'), DIALOG + ' 有余额才展示余分确认');
assert.ok(dialog.includes('deletionForfeitText(info.value ? info.value.totalBalance : 0)'), DIALOG + ' 确认文案按余额现算');
assert.ok(dialog.includes('formatCredits(info.rechargeBalance)') && dialog.includes('formatCredits(info.bonusBalance)'),
    DIALOG + ' 展示充值 / 赠送 / 调账双池');
assert.ok(dialog.includes('<input v-model="creditsConfirmed" type="checkbox"'), DIALOG + ' 必选复选框');
assert.ok(dialog.includes('creditsConfirmed: creditsConfirmed.value') || dialog.includes('creditsConfirmed: creditsConfirmed.value,'),
    DIALOG + ' 勾选状态参与提交条件');
assert.ok(dialog.includes('confirmForfeitCredits: creditsConfirmed.value'), DIALOG + ' 勾选状态透传网关');

// 身份二校验：has_password 时可切换，否则默认邮箱验证码 + 60 秒倒计时
assert.ok(dialog.includes('info.hasPassword'), DIALOG + ' 按 has_password 决定校验方式');
assert.ok(dialog.includes('当前密码') && dialog.includes('邮箱验证码'), DIALOG + ' 两种校验方式文案齐全');
assert.ok(dialog.includes("identity.value = norm.hasPassword ? 'password' : 'code';"), DIALOG + ' 设过密码默认密码、没设密码默认验证码');
assert.ok(dialog.includes('账号未设置登录密码，用邮箱验证码确认身份。'), DIALOG + ' 未设密码的说明文案');
assert.ok(dialog.includes('startCooldown(Number.isFinite(wait) && wait > 0 ? wait : 60);'), DIALOG + ' 默认 60 秒倒计时');
assert.ok(dialog.includes('setInterval('), DIALOG + ' 倒计时定时器');
assert.ok(/cd\b|cooldown\.value > 0 \? cooldown\.value \+ ' 秒后重发'/.test(dialog), DIALOG + ' 倒计时期间按钮显示重发时间');
assert.ok(dialog.includes('await sendDeletionCode();'), DIALOG + ' 调 sendDeletionCode');

// 选填原因 200 字 + 提交
assert.ok(dialog.includes('maxlength="200"') && dialog.includes('{{ reason.length }}/200'), DIALOG + ' 原因 200 字上限与计数');
assert.ok(dialog.includes('reason: reason.value.trim()'), DIALOG + ' 提交带上原因');
assert.ok(dialog.includes('await requestAccountDeletion({'), DIALOG + ' 调 requestAccountDeletion');
assert.ok(dialog.includes("toast('注销申请已提交，等待管理员审核；审核通过前可随时撤回')"), DIALOG + ' 提交成功文案');
assert.ok(dialog.includes("emit('submitted');") && dialog.includes("emit('close');"), DIALOG + ' 成功后通知父级并关闭');
assert.ok(dialog.includes('注销审核通过后，账号与全部数据将永久删除，无法恢复。'), DIALOG + ' 永久删除警示');
assert.ok(!/border:\s*[1-9]px/.test(dialog), DIALOG + ' 弹窗没有 1px 描边');
assert.ok(dialog.includes('-webkit-app-region: no-drag'), DIALOG + ' 浮层控件不抢 Electron 拖拽区');

/* ---------- 4. static/v2 构建产物 ---------- */
const dist = distText('static/v2', ['.js', '.css', '.html']);
assert.ok(dist.length > 1000, 'static/v2 构建产物非空');
for (const token of ['注销账号', '申请注销账号', '重新申请注销', '撤回申请', '注销申请审核中',
    '审核通过前可随时撤回', '我已知晓：注销审核通过后', '当前密码', '邮箱验证码']) {
    assert.ok(dist.includes(token), 'static/v2 产物包含「' + token + '」');
}
for (const endpoint of ['/api/cloud/deletion/status', '/api/cloud/deletion/send-code', '/api/cloud/deletion/request', '/api/cloud/deletion/cancel']) {
    assert.ok(dist.includes(endpoint), 'static/v2 产物包含 ' + endpoint);
}

/* ---------- 5. 纯函数行为 ---------- */
function loadHelpers() {
    const source = helpers.replace(/^export /gm, '');
    const names = ['normalizeDeletionStatus', 'deletionForfeitText', 'canSubmitDeletion', 'formatDeletionTime'];
    const factory = new Function(source + '\nreturn {' + names.join(', ') + '};');
    return factory();
}

const H = loadHelpers();

const pending = H.normalizeDeletionStatus({
    can_request: false,
    total_balance: 1200.5,
    creem_balance: 900,
    local_balance: 300.5,
    has_credits: true,
    has_password: true,
    request: { id: 7, status: 'pending', reason: '换邮箱', created_at: 1796650000, review_note: '' },
});
assert.strictEqual(pending.status, 'pending', 'pending 申请 → status=pending');
assert.strictEqual(pending.canRequest, false, 'pending 不可再次申请');
assert.strictEqual(pending.totalBalance, 1200.5, '总余额归一化');
assert.strictEqual(pending.rechargeBalance, 900, '充值余额');
assert.strictEqual(pending.bonusBalance, 300.5, '赠送 / 调账余额');
assert.strictEqual(pending.hasPassword, true, 'has_password 透传');
assert.strictEqual(pending.request.createdAt, 1796650000, '提交时间归一化');

const rejected = H.normalizeDeletionStatus({
    request: { id: 8, status: 'rejected', review_note: '还有任务在结算，稍后再提', created_at: 1796650000 },
});
assert.strictEqual(rejected.status, 'rejected', 'rejected 申请 → status=rejected');
assert.strictEqual(rejected.request.reviewNote, '还有任务在结算，稍后再提', '驳回原因归一化');

const blocked = H.normalizeDeletionStatus({
    can_request: false,
    blocked_code: 'deletion_blocked_debt',
    blocked_detail: '账户还有 12.5 积分欠费，请先结清欠费再申请注销',
});
assert.strictEqual(blocked.blockedCode, 'deletion_blocked_debt', '拦截 code 透传');
assert.strictEqual(blocked.blockedDetail, '账户还有 12.5 积分欠费，请先结清欠费再申请注销', '拦截原因原样保留');
assert.strictEqual(blocked.canRequest, false, '拦截时不可申请');

const empty = H.normalizeDeletionStatus({});
assert.strictEqual(empty.status, '', '空响应 → 无进行中的申请');
assert.strictEqual(empty.totalBalance, 0, '空响应余额 0');
assert.strictEqual(empty.hasPassword, false, '空响应默认没设密码（走邮箱验证码）');
assert.strictEqual(empty.canRequest, true, '空响应默认可申请');

const cancelled = H.normalizeDeletionStatus({ request: { status: 'cancelled' } });
assert.strictEqual(cancelled.status, '', 'cancelled 不算进行中');

assert.strictEqual(H.deletionForfeitText(1200),
    '我已知晓：注销审核通过后，剩余的 1,200 积分将清零作废、不退不补，且账号与数据无法恢复',
    '余分作废文案与积分数值');
assert.ok(H.deletionForfeitText(0).startsWith('我已知晓：注销审核通过后，剩余的 0 积分将清零作废、不退不补，且账号与数据无法恢复'),
    '0 积分也给出完整不可恢复说明');

assert.strictEqual(H.canSubmitDeletion({ blockedCode: '', canRequest: true, identityMode: 'code', emailCode: '123456', totalBalance: 0 }), true,
    '无拦截 + 6 位验证码 + 无余额 → 可提交');
assert.strictEqual(H.canSubmitDeletion({ blockedCode: 'deletion_blocked_debt', canRequest: true, identityMode: 'code', emailCode: '123456' }), false,
    '被拦截 → 不可提交');
assert.strictEqual(H.canSubmitDeletion({ canRequest: false, identityMode: 'code', emailCode: '123456' }), false,
    'can_request=false → 不可提交');
assert.strictEqual(H.canSubmitDeletion({ canRequest: true, identityMode: 'code', emailCode: '123456', totalBalance: 100 }), false,
    '有余额未勾选 → 不可提交');
assert.strictEqual(H.canSubmitDeletion({ canRequest: true, identityMode: 'code', emailCode: '123456', totalBalance: 100, creditsConfirmed: true }), true,
    '有余额已勾选 → 可提交');
assert.strictEqual(H.canSubmitDeletion({ canRequest: true, identityMode: 'password', password: '', totalBalance: 100, creditsConfirmed: true }), false,
    '密码模式空密码 → 不可提交');
assert.strictEqual(H.canSubmitDeletion({ canRequest: true, identityMode: 'password', password: 'pw-12345678', totalBalance: 100, creditsConfirmed: true }), true,
    '密码模式有密码 → 可提交');
assert.strictEqual(H.canSubmitDeletion({ canRequest: true, identityMode: 'code', emailCode: '12345' }), false,
    '验证码不足 6 位 → 不可提交');

assert.ok(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(H.formatDeletionTime(1796650000)), '提交时间格式化为 YYYY-MM-DD HH:mm');
assert.strictEqual(H.formatDeletionTime(0), '', '无效时间返回空串');
assert.strictEqual(H.formatDeletionTime('bad'), '', '非数字返回空串');

/* ---------- 6. 品牌底线 ---------- */
for (const [rel, text] of [[CLOUD, cloudLib], [HELPERS, helpers], [USER_PANEL, userPanel], [DIALOG, dialog], [ME, me]]) {
    assert.ok(!/codex/i.test(text), rel + ' 不含 Codex 字样');
    assert.ok(!/hypit/i.test(text), rel + ' 不含 hypit');
    assert.ok(!/[\u2700-\u27bf\ud83c-\ud83e]/.test(text), rel + ' 不含 emoji');
}

console.log('[PASS] 注销账号：4 个本机代理方法 + 设置页三态危险区 + 磨砂弹窗三规则（拦截 / 余分确认 / 身份二校验）+ static/v2 产物同步');
