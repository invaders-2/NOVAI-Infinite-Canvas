/**
 * 生成结果 = 一排缩略图（替代常驻的大结果卡）：58px 方图、可折行、点一下定位到画布节点。
 * 数据优先级：审查结果（reviews）→ 消息里的节点 id（results / 老消息按标题反查）→ 待生成方案里的图片 / 视频节点。
 * 生成中扫光只动 transform；不合格变暗 + 底部「重做」；没有 url 用柔和占位底 + 线性图标，不破图。
 */
import { Icon } from "../ui/Icon";
import { ThumbImg } from "../ui/thumb";
import { useS } from "../ui/ctx";
import type { CanvasNode } from "../../react-canvas/reactCanvasStore";
import { isGenKind, srcOf } from "../model";
import { TASK_UI_SETTLED } from "./task";
import type { AgentMsg } from "./state";
import type { Ctl } from "../ui/ctx";

type Thumb = {
  key: string;
  nodeId: string;
  label: string;
  src: string;
  kind: "image" | "video";
  ok?: boolean;
  run?: boolean;
};

const toKind = (kind: string | undefined): "image" | "video" => (kind === "video" ? "video" : "image");

export function GenerationThumbs({ m, ctl, extraIds }: { m: AgentMsg; ctl: Ctl; /** 老消息按正文标题反查出来的节点 id（没有 reviews / results 时用） */ extraIds?: string[] }) {
  const nodes = useS((s) => s.doc.nodes);
  const byId = new Map(nodes.map((n) => [n.id, n] as const));
  const srcOfNode = (node: CanvasNode | undefined): string => (node && isGenKind(node.kind) ? srcOf(node) : "") || "";
  const labelOf = (node: CanvasNode | undefined, fallback: string): string => String(fallback || "").trim() || String(node?.text || "").trim() || "生成结果";
  const running = !m.task || !TASK_UI_SETTLED.has(String(m.task.status || ""));
  const items: Thumb[] = [];
  if (m.reviews?.length) {
    for (const review of m.reviews) {
      for (const item of review.items) {
        const node = byId.get(item.node_id);
        items.push({
          key: "r:" + item.node_id + ":" + items.length,
          nodeId: item.node_id,
          label: labelOf(node, item.label),
          src: item.url || srcOfNode(node),
          kind: toKind(item.kind || node?.kind),
          ok: item.ok,
        });
      }
    }
  } else if (m.results?.length) {
    for (const id of m.results) {
      const node = byId.get(id);
      if (!node) continue;
      items.push({ key: "s:" + id, nodeId: id, label: labelOf(node, ""), src: srcOfNode(node), kind: toKind(node.kind) });
    }
  } else if (extraIds?.length) {
    for (const id of extraIds) {
      const node = byId.get(id);
      if (!node) continue;
      items.push({ key: "x:" + id, nodeId: id, label: labelOf(node, ""), src: srcOfNode(node), kind: toKind(node.kind) });
    }
  }
  /* 已在生成、方案里还有没被 reviews / results 覆盖到的节点：补成扫光占位，进度不会漏 */
  if (running && m.task?.plan?.nodes?.length) {
    const covered = new Set(items.map((item) => item.nodeId));
    for (const row of m.task.plan.nodes) {
      if (row.kind !== "image" && row.kind !== "video") continue;
      if (covered.has(row.node_id)) continue;
      const node = byId.get(row.node_id);
      items.push({ key: "p:" + row.node_id, nodeId: row.node_id, label: labelOf(node, row.title), src: srcOfNode(node), kind: toKind(row.kind), run: true });
      covered.add(row.node_id);
    }
  }
  if (!items.length) return null;
  return <div className="ap2-gens" data-gens aria-label="生成结果">
    {items.map((item) => {
      const icon = <Icon name={item.kind === "video" ? "video" : "image"} size="s" />;
      return <button key={item.key} type="button" title={item.label}
        className={"ap2-gen" + (item.ok === false ? " bad" : "") + (item.run ? " run" : "") + (item.src ? "" : " is-empty")}
        data-gen-node={item.nodeId} data-gen-ok={item.ok === false ? "0" : item.ok ? "1" : undefined}
        onClick={() => { if (ctl.store.state.ui.agentFull) ctl.store.setUI({ agentFull: false }); setTimeout(() => ctl.focusNode(item.nodeId), 60); }}>
        {item.src ? <ThumbImg src={item.src} width={116} fallback={<span className="ap2-gen-ph">{icon}</span>} /> : <span className="ap2-gen-ph">{icon}</span>}
      </button>;
    })}
  </div>;
}
