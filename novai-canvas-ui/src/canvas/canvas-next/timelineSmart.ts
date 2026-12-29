import { ALL_TRACKS, MIN_LEN, normalize, place, speedOf, tfAt, trackOf, type Clip } from "./timelineModel";

export type Span = { a: number; b: number };
export type SpeechLine = { start: number; end: number; text: string };
export type EditHint = Span & { kind: "停顿" | "语气词" | "重复句" | "分镜"; text: string; clipId?: string };
const ms = (v: number) => Math.round(v * 1000) / 1000;

/** 只提议整句删除。没有词级时间戳时，不能用字数推算删掉半句话。 */
export function speechHints(lines: SpeechLine[]): EditHint[] {
  const out: EditHint[] = [];
  let last = "", end = -Infinity;
  for (const { start: a, end: b, text } of [...lines].sort((x, y) => x.start - y.start)) {
    const words = text.toLowerCase().replace(/[\p{P}\s]/gu, "");
    if (!words || b - a < MIN_LEN) continue;
    if (/^(?:[嗯呃唔额啊]+|um+|uh+|erm+|那个那个|就是就是)$/.test(words) && b - a <= 2.5) {
      out.push({ a, b, text, kind: "语气词" });
      continue;
    }
    if (last === words && words.length >= 3 && a >= end && a - end <= 2.5) out.push({ a, b, text, kind: "重复句" });
    last = words; end = b;
  }
  return out;
}

export function mergedCuts(hints: EditHint[]): Span[] {
  const out: Span[] = [];
  for (const { a, b } of hints.filter((h) => h.kind !== "分镜" && h.b - h.a >= MIN_LEN).sort((x, y) => x.a - y.a)) {
    const prev = out.at(-1);
    if (prev && a <= prev.b + 0.001) prev.b = Math.max(prev.b, b);
    else out.push({ a, b });
  }
  return out;
}

export function mappedTime(t: number, cuts: Span[]) {
  return ms(t - cuts.reduce((sum, { a, b }) => sum + Math.max(0, Math.min(t, b) - a), 0));
}

/** 截取素材，保留相对关键帧和原本位于外侧的转场、淡入淡出。 */
function slice(c: Clip, a: number, b: number, id: string): Clip {
  const speed = speedOf(c);
  const from = (a - c.inPoint) / speed, to = (b - c.inPoint) / speed;
  const next: Clip = { ...c, id, inPoint: ms(a), outPoint: ms(b) };
  if (a > c.inPoint + 0.001) { next.trans = "none"; next.transMs = 0; next.fadeIn = 0; }
  if (b < c.outPoint - 0.001) next.fadeOut = 0;
  if (c.kf?.length) next.kf = [
    { ...tfAt(c, from), t: 0 },
    ...c.kf.filter((p) => p.t > from && p.t < to).map((p) => ({ ...p, t: ms(p.t - from) })),
    { ...tfAt(c, to), t: ms(to - from) },
  ];
  return next;
}

/** 所有建议都用分析前的时间坐标，一次计算各轨保留区间，避免逐次删除引起漂移。 */
export function smartEdit(clips: Clip[], hints: EditHint[], uid: () => string): Clip[] {
  const cuts = mergedCuts(hints);
  const result: Clip[] = [];
  for (const track of ALL_TRACKS) {
    let order = 0;
    const list = place(clips, track);
    for (const { clip: c, start, end } of list) {
      const touched = cuts.filter((r) => r.a < end && r.b > start);
      const scenes = hints.filter((h) => h.kind === "分镜" && h.clipId === c.id && h.a > start && h.a < end);
      if (track === "subtitle") {
        const a = mappedTime(start, cuts), b = mappedTime(end, cuts);
        if (b - a >= MIN_LEN) result.push({ ...c, start: a, end: b });
        continue;
      }
      if (!touched.length && !scenes.length) {
        result.push({ ...c, order: order++, ...(track === "overlay" ? { start: mappedTime(start, cuts) } : {}) });
        continue;
      }
      const edges = [...new Set([start, end, ...touched.flatMap((r) => [Math.max(start, r.a), Math.min(end, r.b)]), ...scenes.map((s) => s.a)])].sort((a, b) => a - b);
      let first = true;
      for (let i = 1; i < edges.length; i++) {
        const a = edges[i - 1], b = edges[i];
        if (touched.some((r) => r.a <= a && b <= r.b)) continue;
        const part = slice(c, c.inPoint + (a - start) * speedOf(c), c.inPoint + (b - start) * speedOf(c), first ? c.id : uid());
        if (track === "overlay") part.start = mappedTime(a, cuts);
        result.push({ ...part, order: order++ });
        first = false;
      }
    }
  }
  // 若剪切改变重叠转场长度，自动合拢会破坏音画同步。交由用户先处理转场。
  for (const track of ["video", "audio"] as const) {
    const before = place(clips, track), after = place(result, track);
    if (Math.abs(mappedTime(before.at(-1)?.end || 0, cuts) - (after.at(-1)?.end || 0)) > 0.02)
      throw new Error("剪切会改变重叠转场的时长，请取消该处建议或先移除转场");
  }
  return normalize(result);
}

export type Take = { url: string; nodeId: string; dur?: number; thumb?: string };
/** 同一素材的多个源时间区间只需一次生成。未选中的部分继续引用原素材。 */
export function spliceTake(clips: Clip[], id: string, ranges: Span[], take: Take, uid: () => string) {
  const c = clips.find((x) => x.id === id);
  if (!c || !ranges.length || !take.dur || ranges.some((r) => r.a < c.inPoint || r.b > c.outPoint || r.b > take.dur! || r.b <= r.a)) return null;
  const track = trackOf(c);
  const edges = [...new Set([c.inPoint, c.outPoint, ...ranges.flatMap((r) => [r.a, r.b])])].sort((a, b) => a - b);
  const parts = edges.slice(1).map((b, i) => {
    const a = edges[i], part = slice(c, a, b, i ? uid() : c.id);
    if (track === "overlay") part.start = ms((c.start || 0) + (a - c.inPoint) / speedOf(c));
    part.order = c.order + i / edges.length;
    return ranges.some((r) => a >= r.a && b <= r.b)
      ? { ...part, url: take.url, sourceNodeId: take.nodeId, srcDur: take.dur, thumb: take.thumb }
      : part;
  });
  const next = normalize(clips.flatMap((x) => x.id === id ? parts : [x]));
  const duration = (items: Clip[]) => place(items, track).at(-1)?.end || 0;
  return Math.abs(duration(next) - duration(clips)) < 0.005 ? next : null;
}
