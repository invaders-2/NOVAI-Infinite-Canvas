// 首页模板：TplDoc 数据源（权威规格见 模板清单-时尚大片Lookbook-1215.md）
import publicTemplates from './publicTemplates.json';

export const CATS = publicTemplates.cats;
export const TEMPLATES = publicTemplates.templates;
export const TEMPLATE_MAP = {};
TEMPLATES.forEach(t => { TEMPLATE_MAP[t.id] = t; });
TEMPLATE_MAP['batch'] = TEMPLATE_MAP['season-matrix'];

export const SEED_PREFIX = 'novai_canvas_seed:';
