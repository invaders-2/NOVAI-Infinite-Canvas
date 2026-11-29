/* 引擎状态：设置页只按 reason 代码说人话，不展示后端 detail（里面可能有内部组件名）。 */
const FALLBACK_REASON_TEXT = {
    forced_legacy: '已在设置里切换为旧版',
    codex_not_found: '缺少新版助手组件',
    codex_home_failed: '新版助手准备失败',
    codex_spawn_failed: '新版助手启动失败',
    codex_handshake_failed: '新版助手连接失败',
    codex_thread_failed: '新版助手会话创建失败',
    codex_closed: '新版助手连接已断开',
    codex_unavailable: '新版助手暂不可用',
    codex_start_failed: '新版助手启动失败',
    no_model: '没有可用的对话模型',
    local_token_missing: '本机访问令牌未就绪',
};

export function engineFallbackText(reason) {
    const key = String(reason || '').trim();
    return FALLBACK_REASON_TEXT[key] || '新版助手暂时不可用';
}

/** GET /api/agent/engine/status → 「新引擎」或「旧版 + 原因」；字段缺失时按旧版处理 */
export function engineStatusView(data) {
    const value = data && typeof data === 'object' ? data : {};
    const codex = value.codex && typeof value.codex === 'object' ? value.codex : {};
    const forced = String(value.forced || '').toLowerCase();
    const requested = String(value.requested || '').toLowerCase();
    if (forced === 'legacy' || requested === 'legacy') {
        return { engine: 'legacy', label: '旧版', reason: '已在设置里切换为旧版' };
    }
    if (codex.available === true) return { engine: 'codex', label: '新引擎', reason: '' };
    return { engine: 'legacy', label: '旧版', reason: engineFallbackText(String(codex.reason || '')) };
}
