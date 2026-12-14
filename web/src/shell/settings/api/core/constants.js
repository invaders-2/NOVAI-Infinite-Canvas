// API 设置：常量（与旧 static/js/api-settings.js 一一对应，值不要改）
export const EXAMPLE_BASE_URL = 'https://api.example.com/v1';
export const JIMENG_DEFAULT_IMAGE_MODELS = ['5.0Pro', '5.0', '4.7', '4.6', '4.5', '4.1', '4.0', '3.1', '3.0'];
export const JIMENG_DEFAULT_VIDEO_MODELS = ['seedance2.5', 'seedance2.0_vip', 'seedance2.0fast_vip', 'seedance2.0', 'seedance2.0fast', 'seedance2.0mini', 'seedance1.5pro'];
export const JIMENG_LEGACY_IMAGE_MODELS = new Set(['jimeng-image-2k', 'jimeng-image-4k']);
export const JIMENG_LEGACY_VIDEO_MODELS = new Set(['jimeng-video-720p', 'jimeng-video-1080p']);
export const CODEX_DEFAULT_IMAGE_MODELS = ['gpt-image-2', 'gpt-image-2.6-sunburst'];
export const CODEX_DEFAULT_CHAT_MODELS = ['auto'];
export const GEMINI_CLI_DEFAULT_IMAGE_MODELS = ['auto'];
export const GEMINI_CLI_DEFAULT_CHAT_MODELS = ['auto'];
export const CLI_PROTOCOLS = new Set(['jimeng', 'codex', 'gemini-cli']);
export const API_PROTOCOLS = ['openai', 'apimart', 'gemini', 'jimeng', 'codex', 'gemini-cli'];
export const CLI_PROVIDER_PRESETS = {
    jimeng: { id: 'jimeng', name: '即梦 CLI', protocol: 'jimeng' },
    codex: { id: 'codex', name: 'GPT CLI', protocol: 'codex' },
    'gemini-cli': { id: 'gemini-cli', name: 'Antigravity CLI', protocol: 'gemini-cli' },
};
// 与后端 FIXED_PROTOCOL_PROVIDER_IDS 对齐：这些平台协议固定，不显示/不接受单模型协议覆盖
export const FIXED_PROTOCOL_PROVIDER_IDS = new Set(['jimeng']);
export const BUILTIN_IDS = new Set(['comfly', 'jimeng']);

export const PROTOCOL_LABELS = { openai: 'OpenAI 直连', apimart: '异步协议', gemini: 'Gemini', jimeng: '即梦 CLI', codex: 'GPT CLI', 'gemini-cli': 'Antigravity CLI' };
export const IMAGE_MODE_LABELS = { openai: 'OpenAI 标准', 'openai-json': 'OpenAI JSON', 'openai-video-proxy': 'OpenAI 中转', 'openai-responses': 'OpenAI RS' };
export const PROXY_LABELS = { auto: '跟随全局', on: '走代理', off: '直连' };
export const CONCURRENCY_STEPS = [0, 1, 2, 3, 4, 6, 8];

// 视频没有协议概念：按模型名前缀自动分发到各厂商接口
export const VIDEO_VENDOR_RULES = [
    ['通义万象', /^(happyhorse-|wan2\.|wan-)/],
    ['豆包Seedance', /^(doubao-seedance|doubao-)/],
    ['海螺', /^(minimax-hailuo|minimax)/],
    ['可灵', /^kling/],
    ['Luma', /^(luma|ray-)/],
    ['Runway', /^(runway|gen3a_|gen4_|gen3a-turbo|gen4-turbo)/],
    ['Vidu', /^(vidu|tc-vidu)/],
    ['统一格式', /^(jimeng-video|jimeng-|sora-|sora2)/],
    ['OpenAI视频', /^veo/],
];
export const MODEL_KINDS = [
    { kind: 'image', key: 'image_models', titleKey: 'api.imageModels', title: '生图模型', hintKey: 'api.imageHint', hint: '无限画布 API 生成使用' },
    { kind: 'chat', key: 'chat_models', titleKey: 'api.chatModels', title: '聊天模型', hintKey: 'api.chatHint', hint: 'LLM 节点使用' },
    { kind: 'video', key: 'video_models', titleKey: 'api.videoModels', title: '视频模型', hintKey: 'api.videoHint', hint: '无限画布视频生成节点使用' },
    { kind: 'audio', key: 'audio_models', titleKey: 'api.audioModels', title: '音频模型', hintKey: 'api.audioHint', hint: '画布音频节点使用（Suno / FlowMusic）' },
];
export function modelListKey(kind) { return kind === 'image' ? 'image_models' : kind === 'video' ? 'video_models' : kind === 'audio' ? 'audio_models' : 'chat_models'; }
