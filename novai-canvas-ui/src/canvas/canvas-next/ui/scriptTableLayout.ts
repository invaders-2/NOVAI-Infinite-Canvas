/** 确认镜头表格的列宽分配、手动列宽持久化、列宽拖动与就近编辑器尺寸（纯函数，无 DOM 依赖）。 */

export type ScriptTableColKey =
  | 'shotNo'
  | 'duration'
  | 'description'
  | 'shotSize'
  | 'lighting'
  | 'dialogue'
  | 'sound'
  | 'camera'
  | 'promptState'
  | 'ops';

export interface ScriptTableColumnDef {
  key: ScriptTableColKey;
  label: string;
  /** 推荐宽度：初始布局与双击恢复的基准。 */
  recommended: number;
  min: number;
  max: number;
  /** 随可用宽度与内容分配的列（画面描述 + 光影 / 对白 / 音效）。 */
  flexible: boolean;
  /** 按内容长度估算推荐宽度的列。 */
  content: boolean;
}

export const SCRIPT_TABLE_COLUMNS: readonly ScriptTableColumnDef[] = [
  { key: 'shotNo', label: '镜号', recommended: 52, min: 44, max: 72, flexible: false, content: false },
  { key: 'duration', label: '时长', recommended: 64, min: 56, max: 96, flexible: false, content: false },
  { key: 'description', label: '画面描述', recommended: 260, min: 260, max: 2000, flexible: true, content: true },
  { key: 'shotSize', label: '景别', recommended: 86, min: 72, max: 120, flexible: false, content: false },
  { key: 'lighting', label: '光影氛围', recommended: 150, min: 110, max: 260, flexible: true, content: true },
  { key: 'dialogue', label: '对白或旁白', recommended: 150, min: 110, max: 320, flexible: true, content: true },
  { key: 'sound', label: '音效', recommended: 120, min: 90, max: 220, flexible: true, content: true },
  { key: 'camera', label: '运镜', recommended: 170, min: 150, max: 200, flexible: false, content: false },
  { key: 'promptState', label: '提示词状态', recommended: 84, min: 68, max: 120, flexible: false, content: false },
  { key: 'ops', label: '操作', recommended: 44, min: 44, max: 64, flexible: false, content: false },
];

const COLUMN_BY_KEY = Object.fromEntries(SCRIPT_TABLE_COLUMNS.map((c) => [c.key, c])) as Record<ScriptTableColKey, ScriptTableColumnDef>;

export type ScriptTableWidths = Record<ScriptTableColKey, number>;
export type ScriptTableManualWidths = Partial<Record<ScriptTableColKey, number>>;
export type ScriptTableContent = Partial<Record<ScriptTableColKey, readonly string[]>>;

export const SCRIPT_TABLE_RECOMMENDED_WIDTHS: ScriptTableWidths = {
  shotNo: 52,
  duration: 64,
  description: 260,
  shotSize: 86,
  lighting: 150,
  dialogue: 150,
  sound: 120,
  camera: 170,
  promptState: 84,
  ops: 44,
};

export const SCRIPT_TABLE_ROW_HEIGHT = 72;
export const SCRIPT_COL_RESIZE_KEYBOARD_STEP = 8;
export const SCRIPT_COL_RESIZE_KEYBOARD_STEP_SHIFT = 24;

export const SCRIPT_TABLE_WIDTHS_STORAGE_PREFIX = 'novai:scriptTable:colWidths:v1:';
export const SCRIPT_TABLE_WIDTHS_STORAGE_VERSION = 1;

export function scriptTableStorageKey(nodeId: string): string {
  return SCRIPT_TABLE_WIDTHS_STORAGE_PREFIX + encodeURIComponent(String(nodeId || ''));
}

export function clampScriptColumnWidth(key: ScriptTableColKey, width: number): number {
  const def = COLUMN_BY_KEY[key];
  if (!def || typeof width !== 'number' || !Number.isFinite(width)) return def ? def.recommended : 0;
  return Math.round(Math.min(def.max, Math.max(def.min, width)));
}

/** 估算一行文字的视觉宽度（全角 1、半角约 0.56，单位为一个中文字符宽）。 */
export function textVisualUnits(text: string): number {
  let units = 0;
  for (const ch of String(text == null ? '' : text)) {
    if (ch === '\n' || ch === '\r') continue;
    if (ch === '\t') { units += 2; continue; }
    const code = ch.codePointAt(0) || 0;
    const wide =
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe4f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1faff);
    units += wide ? 1 : 0.56;
  }
  return units;
}

/**
 * 按内容估算列宽：非编辑态最多两行，所以目标宽度约为单行宽度的一半加内边距。
 * 空内容时描述列回到最小宽度，其余内容列回到推荐宽度。
 */
export function contentDesiredWidth(key: ScriptTableColKey, values: readonly string[] | undefined): number {
  const def = COLUMN_BY_KEY[key];
  if (!def) return 0;
  let hasText = false;
  let maxUnits = 0;
  for (const raw of values || []) {
    const text = String(raw == null ? '' : raw);
    if (text.trim()) hasText = true;
    for (const para of text.split(/\r?\n/)) {
      const units = textVisualUnits(para);
      if (units > maxUnits) maxUnits = units;
    }
  }
  if (!hasText) return key === 'description' ? def.min : def.recommended;
  const px = Math.round((maxUnits * 13) / 2 + 30);
  const cap = key === 'description' ? Math.min(def.max, 640) : def.max;
  return Math.round(Math.min(cap, Math.max(def.min, px)));
}

export interface ScriptTableLayoutInput {
  availableWidth?: number;
  manualWidths?: ScriptTableManualWidths | null;
  content?: ScriptTableContent | null;
}

export interface ScriptTableLayout {
  widths: ScriptTableWidths;
  totalWidth: number;
  scrollable: boolean;
  availableWidth: number;
}

const sumWidths = (widths: ScriptTableWidths): number => SCRIPT_TABLE_COLUMNS.reduce((n, c) => n + widths[c.key], 0);

/**
 * 列宽分配：
 * 1. 手动列宽优先（限制在该列 min/max 内）；其余固定列用推荐宽度，内容列按内容估算。
 * 2. 可用宽度不足：先把光影 / 对白 / 音效缩到最小，再把描述列缩到 260；还不足就保持总和，由表格容器横滚。
 * 3. 可用宽度富余：先把内容列抬回推荐宽度，剩余全部给非手动的描述列；手动描述列不再被拉回。
 */
export function computeScriptTableLayout(input: ScriptTableLayoutInput = {}): ScriptTableLayout {
  const manual = input.manualWidths || {};
  const content = input.content || {};
  const widths = {} as ScriptTableWidths;
  const isManual = (key: ScriptTableColKey): boolean => typeof manual[key] === 'number' && Number.isFinite(manual[key]);

  for (const def of SCRIPT_TABLE_COLUMNS) {
    if (isManual(def.key)) widths[def.key] = clampScriptColumnWidth(def.key, manual[def.key] as number);
    else if (def.content) widths[def.key] = contentDesiredWidth(def.key, content[def.key]);
    else widths[def.key] = def.recommended;
  }

  const rawAvailable = input.availableWidth;
  const available = typeof rawAvailable === 'number' && Number.isFinite(rawAvailable) && rawAvailable > 0 ? rawAvailable : 0;
  let total = sumWidths(widths);

  if (available > 0 && total > available) {
    let over = total - available;
    const shrinkCols = SCRIPT_TABLE_COLUMNS.filter((c) => c.flexible && c.key !== 'description' && !isManual(c.key));
    const rooms = shrinkCols.map((c) => Math.max(0, widths[c.key] - c.min));
    const headroom = rooms.reduce((n, r) => n + r, 0);
    if (headroom > 0) {
      const target = Math.min(over, headroom);
      let assigned = 0;
      for (let i = 0; i < shrinkCols.length; i += 1) {
        const c = shrinkCols[i];
        const room = Math.max(0, widths[c.key] - c.min);
        const take = i === shrinkCols.length - 1
          ? Math.min(room, Math.max(0, target - assigned))
          : Math.min(room, Math.floor(target * (room / headroom)));
        if (take > 0) { widths[c.key] -= take; assigned += take; }
      }
      let remainder = target - assigned;
      for (const c of shrinkCols) {
        if (remainder <= 0) break;
        const room = Math.max(0, widths[c.key] - c.min);
        const take = Math.min(room, remainder);
        if (take > 0) { widths[c.key] -= take; remainder -= take; }
      }
      total = sumWidths(widths);
      over = total - available;
    }
    if (over > 0 && !isManual('description')) {
      const room = Math.max(0, widths.description - COLUMN_BY_KEY.description.min);
      const take = Math.min(room, over);
      widths.description -= take;
      total = sumWidths(widths);
    }
  }
  if (available > 0 && total < available) {
    let extra = available - total;
    for (const c of SCRIPT_TABLE_COLUMNS) {
      if (extra <= 0) break;
      if (!c.content || c.key === 'description' || isManual(c.key)) continue;
      const add = Math.min(extra, Math.max(0, c.recommended - widths[c.key]));
      if (add > 0) { widths[c.key] += add; extra -= add; }
    }
    if (extra > 0 && !isManual('description')) {
      const add = Math.min(extra, Math.max(0, COLUMN_BY_KEY.description.max - widths.description));
      widths.description += add;
      extra -= add;
    }
    if (extra > 0 && isManual('description')) {
      for (const c of SCRIPT_TABLE_COLUMNS) {
        if (extra <= 0) break;
        if (!c.content || c.key === 'description' || isManual(c.key)) continue;
        const add = Math.min(extra, Math.max(0, c.max - widths[c.key]));
        if (add > 0) { widths[c.key] += add; extra -= add; }
      }
    }
    total = sumWidths(widths);
  }

  return { widths, totalWidth: total, scrollable: available > 0 && total > available + 0.5, availableWidth: available };
}

export function dragColumnWidth(key: ScriptTableColKey, startWidth: number, delta: number): number {
  const base = typeof startWidth === 'number' && Number.isFinite(startWidth) ? startWidth : SCRIPT_TABLE_RECOMMENDED_WIDTHS[key];
  return clampScriptColumnWidth(key, base + (Number.isFinite(delta) ? delta : 0));
}

export function resetScriptColumnWidth(manualWidths: ScriptTableManualWidths | null | undefined, key: ScriptTableColKey): ScriptTableManualWidths {
  const next: ScriptTableManualWidths = {};
  if (!manualWidths) return next;
  for (const def of SCRIPT_TABLE_COLUMNS) {
    if (def.key !== key && typeof manualWidths[def.key] === 'number') next[def.key] = manualWidths[def.key];
  }
  return next;
}

export function parseStoredColumnWidths(raw: string | null | undefined): ScriptTableManualWidths {
  if (!raw || typeof raw !== 'string') return {};
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return {}; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const root = parsed as Record<string, unknown>;
  const source = root.widths && typeof root.widths === 'object' && !Array.isArray(root.widths)
    ? root.widths as Record<string, unknown>
    : root;
  const out: ScriptTableManualWidths = {};
  for (const def of SCRIPT_TABLE_COLUMNS) {
    const value = source[def.key];
    if (typeof value === 'number' && Number.isFinite(value)) out[def.key] = clampScriptColumnWidth(def.key, value);
  }
  return out;
}

export function serializeStoredColumnWidths(widths: ScriptTableManualWidths | null | undefined): string {
  const clean: Record<string, number> = {};
  for (const def of SCRIPT_TABLE_COLUMNS) {
    const value = widths ? widths[def.key] : undefined;
    if (typeof value === 'number' && Number.isFinite(value)) clean[def.key] = clampScriptColumnWidth(def.key, value);
  }
  return JSON.stringify({ v: SCRIPT_TABLE_WIDTHS_STORAGE_VERSION, widths: clean });
}

export interface ScriptTableStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export function readStoredColumnWidths(nodeId: string, storage?: ScriptTableStorageLike | null): ScriptTableManualWidths {
  if (!storage) return {};
  try { return parseStoredColumnWidths(storage.getItem(scriptTableStorageKey(nodeId))); } catch { return {}; }
}

export function writeStoredColumnWidths(nodeId: string, widths: ScriptTableManualWidths | null | undefined, storage?: ScriptTableStorageLike | null): boolean {
  if (!storage) return false;
  const key = scriptTableStorageKey(nodeId);
  let cleanCount = 0;
  for (const def of SCRIPT_TABLE_COLUMNS) {
    const value = widths ? widths[def.key] : undefined;
    if (typeof value === 'number' && Number.isFinite(value)) cleanCount += 1;
  }
  try {
    if (cleanCount === 0) {
      if (storage.removeItem) storage.removeItem(key);
      else storage.setItem(key, serializeStoredColumnWidths({}));
    } else {
      storage.setItem(key, serializeStoredColumnWidths(widths));
    }
    return true;
  } catch { return false; }
}

/* ---------- 就近锚定编辑器尺寸（长文本 420–600 宽、4–8 行，超出滚动） ---------- */
export const ANCHORED_EDITOR_LONG_MIN = 420;
export const ANCHORED_EDITOR_LONG_MAX = 600;
export const ANCHORED_EDITOR_SHORT_MIN = 280;
export const ANCHORED_EDITOR_SHORT_MAX = 430;

export function anchoredEditorWidth(long: boolean, rectWidth: number, viewportWidth: number): number {
  const safeViewport = Math.max(240, Number.isFinite(viewportWidth) ? viewportWidth : 1280);
  const max = Math.max(240, Math.min(long ? ANCHORED_EDITOR_LONG_MAX : ANCHORED_EDITOR_SHORT_MAX, safeViewport - 16));
  const min = Math.min(max, long ? ANCHORED_EDITOR_LONG_MIN : ANCHORED_EDITOR_SHORT_MIN);
  const preferred = long ? Math.max(Number.isFinite(rectWidth) ? rectWidth : 0, ANCHORED_EDITOR_LONG_MIN) : Math.max(Number.isFinite(rectWidth) ? rectWidth : 0, 300);
  return Math.round(Math.max(min, Math.min(max, preferred)));
}

export function anchoredEditorRows(text: string, width: number): number {
  const inner = Math.max(120, (Number.isFinite(width) ? width : 420) - 24 - 20);
  const unitsPerLine = inner / 13;
  let lines = 0;
  for (const para of String(text == null ? '' : text).split(/\r?\n/)) {
    lines += Math.max(1, Math.ceil(textVisualUnits(para) / unitsPerLine));
  }
  return Math.max(4, Math.min(8, lines));
}
