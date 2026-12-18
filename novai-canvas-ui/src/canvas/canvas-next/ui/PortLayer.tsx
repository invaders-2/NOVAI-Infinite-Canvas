/**
 * 节点连接端口层（⊕）。
 *
 * 端口以前在 .node 内部，随 #world 一起按 k 缩放：缩小画布后 30px 的加号只剩几个像素，很难点。
 * 这里把它抽成 #world 里单独一层（与节点共用一套世界坐标，平移 / 缩放自然跟随），
 * 再用 --pz-inv = 1/k 把每个端口反缩放 —— 任意缩放下都和节点工具条 #ntb 一样是 30px 的加号、
 * 80px 的命中区。显隐条件从 CSS 的 :hover / .sel / .connecting 搬到这里统一算：
 * 悬停、单选、拖线时的合法目标，以及它们的 drop / noconn 状态。
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CanvasNode } from "../../react-canvas/reactCanvasStore";
import { connJudgeOf, isGenKind } from "../model";
import { hiddenIds } from "../stack";
import { useCtl, useS } from "./ctx";
import { Icon } from "./Icon";
import { isSplitNode } from "./SplitNode";

type Side = "in" | "out";

/** 每种节点先前在 NodeView 里渲染的端口：分组 / 堆叠只有出端口；便签等旧节点没有端口 */
function sidesOf(node: CanvasNode): readonly Side[] {
    if (node.kind === "table") return ["in", "out"];
    if (node.kind === "group") return ["out"];
    if (node.kind === "model3d" || node.kind === "timeline") return ["in", "out"];
    if (!isGenKind(node.kind)) return [];
    if (node.kind === "image" && isSplitNode(node)) return [];
    return ["in", "out"];
}

type PortItem = { nodeId: string; side: Side; x: number; y: number; drop: boolean; noconn: boolean; blocked: boolean; target: boolean };

export function PortLayer() {
    const ctl = useCtl(); const store = ctl.store;
    const doc = useS((s) => s.doc);
    const sel = useS((s) => s.ui.sel);
    // conn 的 p 每帧都会变：只订阅判定显隐真正依赖的字段，别让每次 pointermove 都重渲这一层
    const connSig = useS((s) => {
        const c = s.ui.conn; if (!c) return "";
        return [c.id, c.rev ? "1" : "", c.over || "", (c.sources || []).join(",")].join("\u0001");
    });
    const runningSig = useS((s) => Object.keys(s.runtime).join(","));
    const [hover, setHover] = useState<string | null>(null);
    const rootRef = useRef<HTMLDivElement>(null);

    // 悬停：pointerover 会不断从节点内一个子元素换到另一个子元素，只把「换到另一颗节点」当成变化。
    // 端口层不再在 .node 里，所以也认 [data-port] 上的 data-node（指针移到加号上时 hover 不能断）。
    useEffect(() => {
        let last: string | null = null;
        const nodeOf = (ev: PointerEvent) => {
            const target = ev.target;
            if (!(target instanceof Element)) return null;
            const node = target.closest(".node") as HTMLElement | null;
            if (node) return node.dataset.id || null;
            const port = target.closest("[data-port]") as HTMLElement | null;
            if (!port) return null;
            // 指针不在可见的 ⊕ 圆里（在大命中框的留白上）并且下面有节点 → 算下面那个节点（15% 缩小时节点优先）
            const r = port.getBoundingClientRect();
            if (Math.hypot(ev.clientX - (r.left + r.width / 2), ev.clientY - (r.top + r.height / 2)) > 15) {
                for (const el of document.elementsFromPoint(ev.clientX, ev.clientY)) {
                    const under = (el as HTMLElement).closest?.(".node") as HTMLElement | null;
                    if (under) return under.dataset.id || null;
                }
            }
            return port.dataset.node || null;
        };
        const onOver = (e: PointerEvent) => {
            const next = nodeOf(e);
            if (next !== last) { last = next; setHover(next); }
        };
        const clear = () => { last = null; setHover(null); };
        document.addEventListener("pointerover", onOver);
        document.documentElement.addEventListener("pointerleave", clear);
        window.addEventListener("blur", clear);
        return () => {
            document.removeEventListener("pointerover", onOver);
            document.documentElement.removeEventListener("pointerleave", clear);
            window.removeEventListener("blur", clear);
        };
    }, []);

    // 端口悬停时节点本身不再是 CSS :hover（指针落在端口层，不在 .node 里）：补一个属性，
    // 让 .nbody 描边 / 替换 / 收藏这些原有 :hover 样式不断档。
    useEffect(() => {
        const clear = () => document.querySelectorAll<HTMLElement>(".node[data-pz-hover]").forEach((el) => el.removeAttribute("data-pz-hover"));
        clear();
        if (hover) {
            const el = Array.from(document.querySelectorAll<HTMLElement>("#nodes .node")).find((x) => x.dataset.id === hover);
            el?.setAttribute("data-pz-hover", "");
        }
        return clear;
    }, [hover, doc]);

    // 画布缩放：写 --pz-inv = 1/k。这份变量只挂在 #ports 这层（只含端口，随显隐最多几个）上，
    // 不像 --zinv 那样继承给整棵 #world —— 每帧重算样式也只算端口，不拖慢 1000 节点的大画布。
    useLayoutEffect(() => {
        const el = rootRef.current; if (!el) return;
        let raf = 0; let last = "";
        const write = () => { const v = (1 / store.state.view.k).toFixed(5); if (v === last) return; last = v; el.style.setProperty("--pz-inv", v); };
        write();
        const off = store.subscribe(() => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; write(); }); });
        return () => { off(); if (raf) cancelAnimationFrame(raf); el.style.removeProperty("--pz-inv"); };
    }, [store]);

    const conn = connSig ? store.state.ui.conn : null;
    const running = new Set(runningSig ? runningSig.split(",") : []);
    const multi = sel.size > 1;
    const hidden = hiddenIds(doc.nodes);
    const judge = conn ? connJudgeOf(doc, { rev: !!conn.rev, ids: conn.sources?.length ? conn.sources : [conn.id] }) : null;
    const noconnOf = (id: string) => !!conn && conn.over !== id && !!judge && judge(id);

    const items: PortItem[] = [];
    if (!multi) {
        for (const n of doc.nodes) {
            if (hidden.has(n.id)) continue;
            const sides = sidesOf(n); if (!sides.length) continue;
            const isSel = sel.size === 1 && sel.has(n.id);
            const isHover = hover === n.id;
            const nc = noconnOf(n.id);
            const isTarget = !!conn && !nc;
            if (!isSel && !isHover && !isTarget) continue;
            for (const side of sides) {
                if (!isSel && !isHover && !(isTarget && side === "in")) continue;
                items.push({
                    nodeId: n.id, side,
                    x: side === "out" ? n.x + n.w : n.x,
                    y: n.y + 24 + n.h / 2,
                    drop: !!conn && side === "in" && conn.over === n.id,
                    noconn: nc,
                    blocked: !conn && side === "in" && running.has(n.id),
                    target: isTarget && side === "in",
                });
            }
        }
    }

    return (
        <div id="ports" ref={rootRef} data-conn={conn ? "" : undefined}>
            {items.map((it) => (
                <div key={it.nodeId + it.side} className={"pz " + it.side + (it.target ? " target" : "") + (it.drop ? " drop" : "") + (it.noconn ? " noconn" : "") + (it.blocked ? " blocked" : "")}
                    data-port={it.side} data-node={it.nodeId} style={{ left: it.x, top: it.y }}>
                    <div className="pf"><div className="port"><Icon name="plus" /></div></div>
                </div>
            ))}
        </div>
    );
}
