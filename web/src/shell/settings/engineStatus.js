/* 引擎状态：设置页只按 reason 代码说人话，不展示后端 detail（里面可能有内部组件名）。 */
const FALLBACK_REASON_TEXT = {
    forced_legacy: '已在设置里切换为旧版',
    legacy_default: '当前为默认旧版助手',
    codex_not_found: '助手组件未就绪',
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
    if (requested === 'legacy' || forced === 'legacy') {
        // 显式切旧版 vs 默认就是旧版：默认不应该告诉用户「你切换过」
        if (forced === 'legacy') {
            return { engine: 'legacy', label: '旧版', reason: '已在设置里切换为旧版', code: 'forced_legacy', needsComponent: false };
        }
        return { engine: 'legacy', label: '旧版', reason: '当前为默认旧版助手', code: 'legacy_default', needsComponent: false };
    }
    if (codex.available === true) return { engine: 'codex', label: '新引擎', reason: '', code: '', needsComponent: false };
    const code = String(codex.reason || '').trim();
    return { engine: 'legacy', label: '旧版', reason: engineFallbackText(code), code, needsComponent: code === 'codex_not_found' };
}

/**
 * GET /api/agent/engine/component/status → 修复卡片要用的展示模型。
 * 只用后端给的人话字段（reason / summary / attempts[].reason），不拼内部路径。
 */
export function componentRepairView(data) {
    const value = data && typeof data === 'object' ? data : {};
    const component = value.component && typeof value.component === 'object' ? value.component : {};
    const backfill = value.backfill && typeof value.backfill === 'object' ? value.backfill : {};
    const last = backfill.last_result && typeof backfill.last_result === 'object' ? backfill.last_result : null;
    const attempts = last && Array.isArray(last.attempts)
        ? last.attempts.map((row) => ({
            source: String((row && row.source) || ''),
            ok: !!(row && row.ok),
            reason: String((row && row.reason) || ''),
        })).filter((row) => row.source || row.reason)
        : [];
    const running = backfill.running === true;
    return {
        engine: String(value.reason || (value.engine && value.engine.reason) || ''),
        available: !!(value.engine && value.engine.available),
        installed: component.installed === true,
        installedVersion: String(component.version || ''),
        sourceLabel: String((value.resolved && value.resolved.source_label) || component.source_label || ''),
        expectedVersion: String(value.expected_version || ''),
        bundled: !!(value.bundled && value.bundled.present),
        bundledVersion: String((value.bundled && value.bundled.version) || ''),
        running,
        canInstall: value.can_install !== false && !running,
        lastFailed: !!(last && last.ok === false),
        lastReason: last && last.ok === false ? String(last.reason || '暂时无法安装') : '',
        lastAt: Number(last && last.at) || 0,
        attempts,
        summary: String(value.summary || ''),
    };
}

/** POST /api/agent/engine/component/install 的返回 → 给用户的一句话 */
export function componentInstallMessage(data) {
    const value = data && typeof data === 'object' ? data : {};
    if (value.started === true) return '已开始下载安装，完成后会自动启用';
    if (value.already_running) return '正在安装，请稍候';
    if (value.already_installed) return '助手组件已就绪';
    if (String(value.reason || '') === 'no_manifest') return '没有可用的组件下载源，请检查网络后重试';
    return '暂时无法开始安装，请稍后重试';
}

export function componentInstallLabel(view) {
    const value = view && typeof view === 'object' ? view : {};
    if (value.running) return '正在安装…';
    if (value.installed) return '重新安装';
    return '安装 / 修复';
}
