/**
 * 生成结果 = 一排缩略图（替代常驻的大结果卡）：58px 方图、可折行、点一下定位到画布节点。
 * 数据优先级：审查结果（reviews）→ 消息里的节点 id（results / 老消息按标题反查）→ 待生成方案里的图片 / 视频节点。
 * 生成中扫光只动 transform；不合格变暗 + 底部「重做」；没有 url 用柔和占位底 + 线性图标，不破图。
 *
 * 订阅只覆盖自己用得到的节点：把相关 id 的 kind / 图片地址 / 标题拼成一个字符串签名，
 * 画布上别的节点怎么动，签名不变就不重渲（传整个 doc.nodes 会让每次拖动都重渲一遍）。
 */
import { useMemo } from "react";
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

/** 缩略图用得到的节点字段（签名里只放这几个） */
type NodeInfo = { kind: string; src: string; text: string };

const toKind = (kind: string | undefined): "image" | "video" => (kind === "video" ? "video" : "image");

/** 这次要铺哪些节点：每条来源按优先级补，生成中的方案节点也一起算进来 */
function thumbIds(m: AgentMsg, extraIds: string[] | undefined, running: boolean): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const push = (id: string) => { if (id && !seen.has(id)) { seen.add(id); ids.push(id); } };
  if (m.reviews?.length) for (const review of m.reviews) for (const item of review.items) push(item.node_id);
  else if (m.results?.length) for (const id of m.results) push(id);
  else if (extraIds?.length) for (const id of extraIds) push(id);
  /* 已在生成、方案里还有没被 reviews / results 覆盖到的节点：补成扫光占位，进度不会漏 */
  if (running && m.task?.plan?.nodes?.length) {
    for (const row of m.task.plan.nodes) {
      if (row.kind !== "image" && row.kind !== "video") continue;
      push(row.node_id);
    }
  }
  return ids;
}

/** 只把用得到的节点字段拼成签名：画布其它节点怎么动都不会改它 */
function thumbSignature(nodes: CanvasNode[], ids: Set<string>): string {
  if (!ids.size) return "";
  const rows: string[][] = [];
  for (const node of nodes) {
    if (!ids.has(node.id)) continue;
    rows.push([node.id, String(node.kind || ""), isGenKind(node.kind) ? srcOf(node) : "", String(node.text || "")]);
  }
  return JSON.stringify(rows);
}

export function GenerationThumbs({ m, ctl, extraIds }: { m: AgentMsg; ctl: Ctl; /** 老消息按正文标题反查出来的节点 id（没有 reviews / results 时用） */ extraIds?: string[] }) {
  const running = !m.task || !TASK_UI_SETTLED.has(String(m.task.status || ""));
  /* m 是原地改的（patchMessage 换的是数组 / 字段，不是对象），所以 id 列表每次渲染直接重算，别用 useMemo 缓存 */
  const ids = thumbIds(m, extraIds, running);
  const idSet = new Set(ids);
  const sig = useS((s) => thumbSignature(s.doc.nodes, idSet));
  const byId = useMemo(() => {
    const map = new Map<string, NodeInfo>();
    for (const [id, kind, src, text] of JSON.parse(sig || "[]") as string[][]) map.set(id, { kind, src, text });
    return map;
  }, [sig]);
  const srcOfNode = (node: NodeInfo | undefined): string => node?.src || "";
  const labelOf = (node: NodeInfo | undefined, fallback: string): string => String(fallback || "").trim() || String(node?.text || "").trim() || "生成结果";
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
  /* 生成中的占位：方案里还没出结果的节点补在后面 */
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
