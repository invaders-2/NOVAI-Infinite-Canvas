/**
 * 画布文档按节点 / 连线的字段级三方合并（base = 最近一次和服务端对齐的版本）。
 *
 * 节点 / 连线先按 id 对齐，再逐字段比较 base / ours / remote：
 *   · 只有本端改了 → 本端；
 *   · 只有远端改了 → 远端；
 *   · 两边都改了同一个字段 → 本端胜。
 * 嵌套对象（data / gen / output / params / table 等）按 key 递归合并，只有两边都改到同一个叶子才本端胜；
 * 数组整体比较：单边改就用改的一边，两边都改同一数组用本端（不按元素合并）。
 * 增删照旧：本端删了就删；本端没动、远端删了也删；本端改过、远端删了的保留本端；只有一边新增就保留。
 * 评论以本端为主、追加远端新增的；settings 本端有就用本端。
 * 顺序以本端为主、远端新增的追加在后面；指向已删节点的连线一起丢掉。
 * base 为空（还没和服务端对齐过）时退化成「本端为主 + 远端新增」，不会丢本端改动。
 */
import type { CanvasComment, CanvasDoc, CanvasEdge, CanvasNode } from "../react-canvas/reactCanvasStore";

/** 稳定序列化（键排序）：节点字段顺序不同不算改动 */
function stable(value: unknown): string {
    if (value === null) return "null";
    if (value === undefined) return "u";
    const type = typeof value;
    if (type === "string" || type === "boolean") return JSON.stringify(value);
    if (type === "number") return Number.isFinite(value as number) ? String(value) : "n:" + String(value);
    if (type !== "object") return type + ":" + String(value);
    if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter((key) => obj[key] !== undefined).sort();
    return "{" + keys.map((key) => JSON.stringify(key) + ":" + stable(obj[key])).join(",") + "}";
}

export const sameNode = (a?: CanvasNode, b?: CanvasNode): boolean => a === b || (!!a && !!b && stable(a) === stable(b));
export const sameEdge = (a?: CanvasEdge, b?: CanvasEdge): boolean =>
    a === b || (!!a && !!b && a.id === b.id && a.from === b.from && a.to === b.to && (a.fromSide || "") === (b.fromSide || ""));

type Fields = Record<string, unknown>;

/** 只有普通对象才按 key 递归合并；数组 / 类实例整体比较 */
function isPlainObject(value: unknown): value is Fields {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

/** 合并一个字段值：本端没改 → 远端；远端没改 → 本端；都改了 → 对象递归、其它本端胜 */
function mergeValue(base: unknown, ours: unknown, remote: unknown): unknown {
    if (base === ours) return remote;                  // 同引用：省一次序列化
    if (base === remote) return ours;
    const atBase = stable(base);
    if (atBase === stable(ours)) return remote;        // 只有远端改过（含远端删掉这个字段）
    if (atBase === stable(remote)) return ours;        // 只有本端改过（含本端删掉这个字段）
    if (isPlainObject(ours) && isPlainObject(remote)) return mergeFields(isPlainObject(base) ? base : {}, ours, remote);
    return ours;                                       // 两边都改到同一个叶子 / 同一个数组：本端胜
}

/** 按 key 递归三方合并两个都改过的对象 */
function mergeFields(base: Fields, ours: Fields, remote: Fields): Fields {
    const out: Fields = {};
    for (const key of new Set([...Object.keys(base), ...Object.keys(ours), ...Object.keys(remote)])) {
        const value = mergeValue(base[key], ours[key], remote[key]);
        if (value !== undefined) out[key] = value;
    }
    return out;
}

/**
 * 一个 id 的三方合并：
 *   · 本端有：本端没动 → 远端（远端删了就是删了）；本端动了、远端没动或远端删了 → 本端；
 *     两边都动了 → 字段级合并；
 *   · 本端没有：本端删的就删，只有远端新增才保留。
 */
function mergeRecord<T extends { id: string }>(base: T | undefined, ours: T | undefined, remote: T | undefined, same: (a?: T, b?: T) => boolean): T | null {
    if (!ours) return base ? null : remote ?? null;
    if (!base) return ours;                             // 本端新增（两边都新增同一个 id 时本端胜）
    if (same(base, ours)) {
        if (!remote) return null;                       // 本端没动、远端删了 → 跟着删
        return same(base, remote) ? ours : remote;      // 远端没动 → 本端；远端改过 → 远端
    }
    if (!remote || same(base, remote)) return ours;     // 远端没动或远端删了 → 保留本端改动
    const merged = mergeFields(base as unknown as Fields, ours as unknown as Fields, remote as unknown as Fields);
    return merged as unknown as T;
}

/** 三方合并一份按 id 对齐的列表 */
function mergeById<T extends { id: string }>(base: T[] | undefined, ours: T[], remote: T[] | undefined, same: (a?: T, b?: T) => boolean): T[] {
    const baseMap = new Map((base || []).map((item) => [item.id, item] as const));
    const remoteMap = new Map((remote || []).map((item) => [item.id, item] as const));
    const out: T[] = [];
    const taken = new Set<string>();
    for (const item of ours) {
        taken.add(item.id);
        const kept = mergeRecord(baseMap.get(item.id), item, remoteMap.get(item.id), same);
        if (kept) out.push(kept);
    }
    for (const item of remote || []) {
        if (taken.has(item.id)) continue;               // 本端没有的 id：base 里有就是本端删的，没有就是远端新增
        const kept = mergeRecord(baseMap.get(item.id), undefined, item, same);
        if (kept) out.push(kept);
    }
    return out;
}

/** 本端为主、追加远端新增的评论（评论没有改动时间戳以外的合并语义） */
function mergeComments(base: CanvasComment[] | undefined, ours: CanvasComment[], remote: CanvasComment[] | undefined): CanvasComment[] {
    const baseById = new Map((base || []).map((c) => [c.id, c] as const));
    const out: CanvasComment[] = [...ours];
    const mine = new Set(ours.map((c) => c.id));
    for (const comment of remote || []) {
        if (mine.has(comment.id)) continue;
        if (baseById.has(comment.id)) continue;   // 本端删掉、远端没动的评论：保持删除
        out.push(comment);
    }
    return out;
}

export function mergeDocByNode(base: CanvasDoc | null | undefined, ours: CanvasDoc, remote: CanvasDoc): CanvasDoc {
    const nodes = mergeById(base?.nodes, ours.nodes || [], remote.nodes, sameNode);
    const ids = new Set(nodes.map((n) => n.id));
    const edges = mergeById(base?.edges, ours.edges || [], remote.edges, sameEdge).filter((e) => ids.has(e.from) && ids.has(e.to));
    const comments = mergeComments(base?.comments, ours.comments || [], remote.comments);
    const settings = ours.settings ?? remote.settings ?? base?.settings;
    return settings ? { nodes, edges, comments, settings } : { nodes, edges, comments };
}

/** 当前文档相对 base 改了多少处（节点 + 连线，含删除） */
export function changedCount(base: CanvasDoc | null | undefined, doc: CanvasDoc): { nodes: number; edges: number } {
    const count = <T extends { id: string }>(baseList: T[] | undefined, next: T[] | undefined, same: (a?: T, b?: T) => boolean): number => {
        const before = new Map((baseList || []).map((item) => [item.id, item] as const));
        const after = new Map((next || []).map((item) => [item.id, item] as const));
        let changed = 0;
        for (const id of new Set([...before.keys(), ...after.keys()])) if (!same(before.get(id), after.get(id))) changed += 1;
        return changed;
    };
    return { nodes: count(base?.nodes, doc.nodes, sameNode), edges: count(base?.edges, doc.edges, sameEdge) };
}
