/**
 * 浮动编辑器自适应：与当前节点以外的邻近可见交互区域做同一屏幕坐标系的碰撞检测。
 * 纯几何判断与只读 DOM 量测分开放，便于单测；不改画布状态。
 */
export type PanelRect = { left: number; top: number; right: number; bottom: number };
export type NeighborTarget = { id: string; kind: string; label: string; rect: PanelRect; controls?: string[] };
export type PanelCollision = { id: string; kind: string; label: string; rect: PanelRect; controls: string[] };

export const COMPACT_PANEL_ESTIMATE_PX = 64;

export function rectsOverlap(a: PanelRect, b: PanelRect, eps = 0.5): boolean {
  return a.left < b.right - eps && a.right > b.left + eps && a.top < b.bottom - eps && a.bottom > b.top + eps;
}

/** 纯几何：面板矩形与邻近节点交互区域是否相交（测试可直接喂矩形）。 */
export function collisionsFromTargets(panel: PanelRect, targets: NeighborTarget[]): PanelCollision[] {
  if (!(panel.right > panel.left) || !(panel.bottom > panel.top)) return [];
  const out: PanelCollision[] = [];
  for (const t of targets) {
    if (rectsOverlap(panel, t.rect)) out.push({ id: t.id, kind: t.kind, label: t.label, rect: t.rect, controls: t.controls || [] });
  }
  return out;
}

const INTERACTIVE_SEL = [
  'button', 'a[href]', 'input', 'select', 'textarea', '[role="button"]', '[tabindex]:not([tabindex="-1"])',
  '[data-act]', '[data-script-open]', '.sn-shot-frame', '.play', '.port', '.rz', '.nhead', '.node-replace', '.lpartial', '.nlocal',
].join(',');

function visible(el: Element, rect: PanelRect): boolean {
  if (!(rect.left >= -0.5)) return false;
  const cs = getComputedStyle(el);
  if (cs.display === 'none' || cs.visibility === 'hidden') return false;
  return rect.right - rect.left > 1 && rect.bottom - rect.top > 1;
}

function labelOf(el: Element): string {
  const h = el as HTMLElement;
  const raw = h.getAttribute('aria-label') || h.getAttribute('title') || h.getAttribute('data-tip') || h.getAttribute('data-act') || h.getAttribute('data-tb') || (h.textContent || '').trim();
  return String(raw || h.className || h.tagName).replace(/\s+/g, ' ').trim().slice(0, 48);
}

/**
 * 只读量测：只检查与面板矩形相交的邻近可见节点（不扫整张画布布局），
 * 当前节点、面板自身、工具条、隐藏节点和禁用控件都不算交互目标。
 * 节点本体（点击选中 / 拖动）与其内部控件都算命中区域。
 */
export function collectPanelCollisions(root: ParentNode | null, currentId: string | null, panel: PanelRect): PanelCollision[] {
  if (!root || !(panel.right > panel.left) || !(panel.bottom > panel.top)) return [];
  const panelPad = 1;
  const pr: PanelRect = { left: panel.left - panelPad, top: panel.top - panelPad, right: panel.right + panelPad, bottom: panel.bottom + panelPad };
  const nodes = Array.from(root.querySelectorAll<HTMLElement>('.node[data-id]'));
  const out: PanelCollision[] = [];
  for (const nodeEl of nodes) {
    const id = nodeEl.dataset.id || '';
    if (!id || id === currentId) continue;
    if (nodeEl.closest('#gp')) continue;
    const nb = nodeEl.getBoundingClientRect();
    const rect: PanelRect = { left: nb.left, top: nb.top, right: nb.right, bottom: nb.bottom };
    if (!visible(nodeEl, rect)) continue;
    if (!rectsOverlap(pr, rect)) continue;
    // 端口手柄在 #ports 单独一层，按节点 id 对上后也并入该节点的交互区域
    const portLabels: string[] = [];
    for (const pz of Array.from(root.querySelectorAll<HTMLElement>(`#ports .pz[data-node="${CSS.escape(id)}"]`))) {
      if (pz.classList.contains('blocked')) continue;
      const pb = (pz.querySelector('.port') || pz).getBoundingClientRect();
      const prec: PanelRect = { left: pb.left, top: pb.top, right: pb.right, bottom: pb.bottom };
      if (pb.width > 1 && pb.height > 1 && rectsOverlap(pr, prec)) portLabels.push('节点手柄');
    }
    const controls: string[] = [];
    const seen = new Set<string>();
    for (const el of Array.from(nodeEl.querySelectorAll<HTMLElement>(INTERACTIVE_SEL))) {
      const btn = el as HTMLButtonElement;
      if (btn.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      const rb = el.getBoundingClientRect();
      const rr: PanelRect = { left: rb.left, top: rb.top, right: rb.right, bottom: rb.bottom };
      if (!rectsOverlap(pr, rr, 0.5)) continue;
      if (getComputedStyle(el).display === 'none' || getComputedStyle(el).visibility === 'hidden') continue;
      const lab = labelOf(el);
      if (!seen.has(lab) && controls.length < 6) { seen.add(lab); controls.push(lab); }
    }
    for (const pl of portLabels) if (!seen.has(pl)) controls.push(pl);
    const kind = nodeEl.dataset.kind || nodeEl.className.replace(/\bnode\b/, '').trim().split(/\s+/).filter(Boolean).slice(0, 2).join(' ') || 'node';
    const label = (nodeEl.querySelector('.nhead .t')?.textContent || nodeEl.getAttribute('aria-label') || id).trim().slice(0, 40);
    out.push({ id, kind, label: `节点 ${label}` + (controls.length ? `（${controls[0]}）` : ''), rect, controls });
  }
  // 端口手柄可能伸出节点本体之外：单独再补一次（只认可见、未禁用、非当前节点）
  const seenIds = new Set(out.map((c) => c.id));
  for (const pz of Array.from(root.querySelectorAll<HTMLElement>('#ports .pz[data-node]'))) {
    const nid = pz.dataset.node || '';
    if (!nid || nid === currentId || seenIds.has(nid) || pz.classList.contains('blocked')) continue;
    const pr0 = (pz.querySelector('.port') || pz).getBoundingClientRect();
    if (!(pr0.width > 1 && pr0.height > 1)) continue;
    const r: PanelRect = { left: pr0.left, top: pr0.top, right: pr0.right, bottom: pr0.bottom };
    if (!rectsOverlap(pr, r)) continue;
    const cs = getComputedStyle(pz); if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    out.push({ id: nid, kind: 'port', label: '节点手柄', rect: r, controls: ['节点手柄'] });
  }
  return out;
}

/**
 * 紧凑摘要在节点正下方居中时，按左右邻近节点的水平净空自适应收窄宽度（仍以节点中心为锚点）。
 * 有节点正压在中心线下方时无法靠收窄避开，保持上限宽度交给后续碰撞判断处理。
 */
export function compactWidthFor(root: ParentNode | null, currentId: string | null, bandTop: number, bandBottom: number, centerX: number, safeW: number, maxW = 640, minW = 200): number {
  const cap = Math.max(minW, Math.min(maxW, safeW));
  if (!root) return cap;
  let clearance = Infinity;
  for (const nodeEl of Array.from(root.querySelectorAll<HTMLElement>('.node[data-id]'))) {
    const id = nodeEl.dataset.id || '';
    if (!id || id === currentId) continue;
    const nb = nodeEl.getBoundingClientRect();
    if (nb.width <= 1 || nb.height <= 1) continue;
    if (nb.bottom <= bandTop + 0.5 || nb.top >= bandBottom - 0.5) continue;
    if (nb.right <= centerX) clearance = Math.min(clearance, centerX - nb.right);
    else if (nb.left >= centerX) clearance = Math.min(clearance, nb.left - centerX);
    else return cap;
  }
  if (!isFinite(clearance)) return cap;
  return Math.max(minW, Math.min(cap, Math.floor(2 * clearance - 16)));
}

/** 便于日志/证据：把碰撞结果压成一行（不包含任何用户输入内容）。 */
export function describeCollisions(list: PanelCollision[]): string {
  return list.slice(0, 5).map((c) => c.label + (c.controls.length && !c.label.includes(c.controls[0]) ? `（${c.controls.slice(0, 2).join('、')}）` : '')).join(' | ');
}
