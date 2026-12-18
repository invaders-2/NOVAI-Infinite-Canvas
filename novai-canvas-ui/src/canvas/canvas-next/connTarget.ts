import type { CanvasDoc } from "../react-canvas/reactCanvasStore";
import { hiddenIds } from "./stack";

/** 拖线落点的吸附带：屏幕像素，不随缩放变小（画布缩到 15% 时节点只剩几十像素，光认外框点不中）。 */
export const CONN_TARGET_PAD_PX = 24;

/**
 * 拖线时指针没直接落在节点上：在屏幕 24px 的吸附带内找最近的合法目标节点。
 * wx / wy 是指针的世界坐标；judge 是 connJudgeOf 的判定器（true = 不能连）。
 */
export function connSnapTarget(doc: CanvasDoc, judge: (id: string) => boolean, k: number, wx: number, wy: number, exclude: ReadonlySet<string>): string | null {
    const pad = CONN_TARGET_PAD_PX / Math.max(0.01, k || 1);
    const hidden = hiddenIds(doc.nodes);
    let best: string | null = null; let bestD = Infinity;
    for (const n of doc.nodes) {
        if (hidden.has(n.id) || exclude.has(n.id) || judge(n.id)) continue;
        const x2 = n.x + n.w, y2 = n.y + 24 + n.h;
        const dx = wx < n.x ? n.x - wx : wx > x2 ? wx - x2 : 0;
        const dy = wy < n.y ? n.y - wy : wy > y2 ? wy - y2 : 0;
        if (dx > pad || dy > pad) continue;
        const d = dx * dx + dy * dy;
        if (d < bestD) { bestD = d; best = n.id; }
    }
    return best;
}
