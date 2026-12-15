/**
 * 框选拖到视口边缘时的自动平移速度（纯函数，方便单测）。
 *
 * 返回值直接加到 view.x / view.y 上：指针压在右边缘时画布内容要往左走，所以 vx 是负的。
 * 进带即满速 —— 不按进入深度加速、也不衰减；左右 / 上下各自独立判定，
 * 斜角两个方向同时满速（不做对角线归一化）。
 */
export const EDGE_PAN_ZONE = 56;
export const EDGE_PAN_SPEED = 600;

export type EdgeRect = { left: number; top: number; right: number; bottom: number };
export type EdgePoint = { x: number; y: number };
export type EdgeZone = { l: boolean; r: boolean; t: boolean; b: boolean };

/** 指针落在哪几条边缘带内（与 edgePanVelocity 用同一组严格不等号） */
export function edgePanZone(rect: EdgeRect, point: EdgePoint, zone = EDGE_PAN_ZONE): EdgeZone {
    return {
        l: point.x < rect.left + zone,
        r: point.x > rect.right - zone,
        t: point.y < rect.top + zone,
        b: point.y > rect.bottom - zone,
    };
}

/**
 * 本次拖拽里仍被「起点在带内」锁住的方向：locked 初始传 startZone，
 * 某方向指针一旦离开过它所在的带就永久解禁（直到本次拖拽结束）。
 */
export function edgePanUpdateLocked(locked: EdgeZone, rect: EdgeRect, point: EdgePoint, zone = EDGE_PAN_ZONE): EdgeZone {
    const cur = edgePanZone(rect, point, zone);
    return {
        l: locked.l && cur.l,
        r: locked.r && cur.r,
        t: locked.t && cur.t,
        b: locked.b && cur.b,
    };
}

export function edgePanVelocity(rect: EdgeRect, point: EdgePoint, zone = EDGE_PAN_ZONE, speed = EDGE_PAN_SPEED, locked?: EdgeZone): { vx: number; vy: number } {
    // 拖出视口（client 超出 rect）时判断依然成立，所以出界也按同一速度继续
    const vx = point.x > rect.right - zone ? -speed : point.x < rect.left + zone ? speed : 0;
    const vy = point.y > rect.bottom - zone ? -speed : point.y < rect.top + zone ? speed : 0;
    if (!locked) return { vx, vy };
    return {
        vx: (vx < 0 && locked.r) || (vx > 0 && locked.l) ? 0 : vx,
        vy: (vy < 0 && locked.b) || (vy > 0 && locked.t) ? 0 : vy,
    };
}
