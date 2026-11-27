/**
 * 画布文档按节点的三方合并（base = 最近一次和服务端对齐的版本）。
 *
 * 节点 / 连线按 id 三方合并：
 *   · 本端改过（相对 base，含本端删除）→ 用本端；
 *   · 本端没动、远端改过（含远端删除）→ 用远端；
 *   · 都没动 → 用本端（等同 base）；
 *   · 只有一边新增 → 保留。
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

/** 三方合并一份按 id 对齐的列表 */
function mergeById<T extends { id: string }>(base: T[] | undefined, ours: T[], remote: T[] | undefined, same: (a?: T, b?: T) => boolean): T[] {
    const baseMap = new Map((base || []).map((item) => [item.id, item] as const));
    const remoteMap = new Map((remote || []).map((item) => [item.id, item] as const));
    const pick = (b?: T, o?: T, r?: T): T | null => {
        const oursTouched = !same(b, o);
        const remoteTouched = !same(b, r);
        if (oursTouched) return o ?? null;          // 本端改动优先（含本端删除）
        if (remoteTouched) return r ?? null;        // 本端没动 → 用远端（含远端删除）
        return o ?? r ?? null;
    };
    const out: T[] = [];
    const taken = new Set<string>();
    for (const item of ours) {
        taken.add(item.id);
        const kept = pick(baseMap.get(item.id), item, remoteMap.get(item.id));
        if (kept) out.push(kept);
    }
    for (const item of remote || []) {
        if (taken.has(item.id)) continue;           // 本端没有的 id：base 里有就是本端删的，没有就是远端新增
        const kept = pick(baseMap.get(item.id), undefined, item);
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
