/* 引擎状态：已统一为内置引擎，不再需要外部组件安装或双引擎回退文案。 */
const FALLBACK_REASON_TEXT = {
    no_model: '没有可用的对话模型',
    local_token_missing: '本机访问令牌未就绪',
};

export function engineFallbackText(reason) {
    const key = String(reason || '').trim();
    return FALLBACK_REASON_TEXT[key] || '内置引擎已就绪';
}

/** GET /api/agent/engine/status → 内置引擎状态 */
export function engineStatusView(data) {
    const value = data && typeof data === 'object' ? data : {};
    const label = (value.builtin && value.builtin.label) || '内置引擎';
    return { engine: 'builtin', label, reason: '', code: '', needsComponent: false };
}
