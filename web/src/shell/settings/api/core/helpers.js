// API 设置：纯函数工具（逻辑照搬旧 api-settings.js，只把 DOM 依赖改成参数）
import {
    CLI_PROTOCOLS, JIMENG_DEFAULT_IMAGE_MODELS, JIMENG_DEFAULT_VIDEO_MODELS, JIMENG_LEGACY_IMAGE_MODELS, JIMENG_LEGACY_VIDEO_MODELS,
    CODEX_DEFAULT_IMAGE_MODELS, CODEX_DEFAULT_CHAT_MODELS, GEMINI_CLI_DEFAULT_IMAGE_MODELS, GEMINI_CLI_DEFAULT_CHAT_MODELS,
    FIXED_PROTOCOL_PROVIDER_IDS, VIDEO_VENDOR_RULES,
} from './constants.js';

export function unique(values) {
    const seen = new Set();
    return (values || []).map(v => String(v || '').trim()).filter(v => v && !seen.has(v) && seen.add(v));
}
export function normalizeId(value) {
    return String(value || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^-+|-+$/g, '').replace(/-+/g, '-').slice(0, 40);
}
// 平台 Key 按 ID 写入 API/.env；ID 一旦创建就保持稳定，避免改名或中文名称导致 Key 看起来丢失
export function deriveIdFromName(name, existingId, providers) {
    if (existingId) return existingId;
    let id = normalizeId(name);
    if (!id) id = 'api-' + Math.random().toString(36).slice(2, 8);
    let candidate = id, i = 2;
    while ((providers || []).some(p => p.id === candidate)) candidate = `${id}-${i++}`;
    return candidate;
}
export function normalizeMaxConcurrency(value) { const n = parseInt(value, 10); return Number.isFinite(n) ? Math.max(0, Math.min(16, n)) : 0; }
export function normalizeUseProxy(value) { const v = String(value || '').toLowerCase(); return v === 'on' || v === 'off' ? v : 'auto'; }
export function normalizeImageRequestMode(value) {
    const mode = String(value || '').trim().toLowerCase();
    return ['openai', 'openai-json', 'openai-video-proxy', 'openai-responses'].includes(mode) ? mode : 'openai';
}
export function normalizeImageEditRoute(value) {
    const route = String(value || '').trim().toLowerCase();
    return ['general', 'auto', 'chat'].includes(route) ? route : 'general';
}
export function imageRequestModeLabel(mode) {
    const m = normalizeImageRequestMode(mode);
    if (m === 'openai-json') return 'OpenAI JSON';
    if (m === 'openai-video-proxy') return 'OpenAI 中转';
    if (m === 'openai-responses') return 'OpenAI RS';
    return 'OpenAI 标准';
}
export function isCliProtocol(p) { return CLI_PROTOCOLS.has(String(p || '').toLowerCase()); }
// 内置且不可删除的平台只有 comfly；即梦 CLI 仍可删除、可排序，未添加则不存在
export function isFixedProvider(itemOrId) {
    const id = typeof itemOrId === 'string' ? itemOrId : itemOrId && itemOrId.id;
    return id === 'comfly';
}
export function hasUsableKey(item) {
    return !!(item && (item.has_key || item.has_wallet_key || isCliProtocol(item.protocol)));
}
export function providerSupportsModelProtocol(item) { return !!item && !FIXED_PROTOCOL_PROVIDER_IDS.has(item.id); }

function jimengModels(item) {
    item.image_models = unique([...(item.image_models || []).filter(m => !JIMENG_LEGACY_IMAGE_MODELS.has(String(m || '').trim())), ...JIMENG_DEFAULT_IMAGE_MODELS]);
    item.video_models = unique([...(item.video_models || []).filter(m => !JIMENG_LEGACY_VIDEO_MODELS.has(String(m || '').trim())), ...JIMENG_DEFAULT_VIDEO_MODELS]);
}
export function applyJimengModels(item) { jimengModels(item); }
export function applyCliProtocolDefaults(item, protocol) {
    if (!item) return;
    const value = String(protocol || item.protocol || '').toLowerCase();
    if (!CLI_PROTOCOLS.has(value)) return;
    item.base_url = '';
    item.protocol = value;
    if (value === 'jimeng') {
        jimengModels(item);
        item.chat_models = unique(item.chat_models || []);
    } else if (value === 'codex') {
        item.image_models = unique([...(item.image_models || []).filter(m => String(m || '').trim().toLowerCase() !== '$imagegen'), ...CODEX_DEFAULT_IMAGE_MODELS]);
        item.chat_models = unique([...(item.chat_models || []), ...CODEX_DEFAULT_CHAT_MODELS]);
        item.video_models = [];
    } else if (value === 'gemini-cli') {
        item.image_models = unique([...(item.image_models || []), ...GEMINI_CLI_DEFAULT_IMAGE_MODELS]);
        item.chat_models = unique([...(item.chat_models || []), ...GEMINI_CLI_DEFAULT_CHAT_MODELS]);
        item.video_models = [];
    }
}

/* —— 模型显示名 —— */
export function modelDisplayName(model) {
    return String(model || '');
}
// 选择模型弹窗里的厂商角标：按模型系列取一个短标（效果图同款）
export function modelBadge(model, label) {
    const text = `${model || ''} ${label || ''}`.toLowerCase();
    const families = [['gemini', 'GEMINI'], ['nano', 'NANO'], ['gpt', 'GPT'], ['claude', 'CLAUDE'], ['seedream', 'SEED'], ['seedance', 'SEED'], ['doubao', 'DOUBAO'], ['veo', 'VEO'], ['kling', 'KLING'], ['qwen', 'QWEN'], ['flux', 'FLUX'], ['deepseek', 'DEEPSEEK'], ['grok', 'GROK'], ['sora', 'SORA'], ['wan', 'WAN'], ['vidu', 'VIDU'], ['hailuo', 'HAILUO'], ['minimax', 'MINIMAX'], ['o1', 'GPT'], ['o3', 'GPT'], ['o4', 'GPT']];
    const hit = families.find(([k]) => text.includes(k));
    if (hit) return hit[1];
    const seg = String(model || '').split(/[\/:]/).pop().split(/[-_.\s]/)[0] || '';
    return seg.slice(0, 6).toUpperCase() || '—';
}

/* —— 单模型协议覆盖 / 视频厂商 —— */
// Gemini 图像模型名：只认「gemini + image」组合，Gemini 文本模型走 OpenAI 兼容 chat 路径
export function looksLikeGeminiImageModel(model) {
    const name = String(model || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return name.indexOf('gemini') === 0 && name.indexOf('image') >= 0;
}
export function inferredModelProtocol(kind, model) { return kind === 'image' && looksLikeGeminiImageModel(model) ? 'gemini' : ''; }
export function inferVideoVendor(model) {
    const name = String(model || '').trim().toLowerCase();
    if (!name) return '';
    const hit = VIDEO_VENDOR_RULES.find(rule => rule[1].test(name));
    return hit ? hit[0] : '';
}
export function modelStillUsed(item, name) {
    if (!item || !name) return false;
    return ['image_models', 'chat_models', 'video_models', 'audio_models'].some(k => Array.isArray(item[k]) && item[k].includes(name));
}
export function hostOfUrl(url) { try { return new URL(url).host; } catch (e) { return url || ''; } }
