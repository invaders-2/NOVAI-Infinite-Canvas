/** 画幅比例小工具：把 1:1 / 16:9 这类写法与像素尺寸互转，供批量面板和配置弹层共用。 */
const COMMON: Array<[string, number]> = [['1:1', 1], ['4:3', 4 / 3], ['3:4', 3 / 4], ['3:2', 3 / 2], ['2:3', 2 / 3], ['16:9', 16 / 9], ['9:16', 9 / 16], ['21:9', 21 / 9], ['9:21', 9 / 21], ['4:5', 4 / 5], ['5:4', 5 / 4]];

export function ratioValueOf(label?: string | null): number | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*[:：]\s*(\d+(?:\.\d+)?)\s*$/.exec(String(label || ''));
  if (!m) return null;
  const a = Number(m[1]), b = Number(m[2]);
  return a > 0 && b > 0 ? a / b : null;
}

export function ratioLabelOfWH(w: number, h: number): string | null {
  if (!(w > 0) || !(h > 0)) return null;
  const v = w / h;
  let best: [string, number] | null = null; let diff = Infinity;
  for (const [label, rv] of COMMON) { const d = Math.abs(v - rv) / Math.max(v, rv); if (d < diff) { diff = d; best = [label, rv]; } }
  return best && diff <= 0.03 ? best[0] : `${v.toFixed(2)}:1`;
}

export function ratioMismatch(a?: string | null, b?: string | null): boolean {
  const av = ratioValueOf(a), bv = ratioValueOf(b);
  return !!av && !!bv && Math.abs(av - bv) / Math.max(av, bv) > 0.03;
}
