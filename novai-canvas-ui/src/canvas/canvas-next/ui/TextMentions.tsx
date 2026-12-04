/**
 * 文本节点正文里的 @ 引用：把纯文本记号 @{节点id}（可带 #段落）渲染成带缩略图的胶囊。
 *
 * 做法：remark 层把记号换成指向 /__nvmention/<id> 的相对链接（Markdown 其它语法照常交给 streamdown），
 * 渲染层只接管这种链接，换成和输入区 / 消息里同一套 .pm-chip 胶囊；找不到节点时原样退回 @{id} 文字。
 * 编辑态（TextDoc / 内联 textarea）不经过这里，@{id} 依然是纯文本，编辑手感不变。
 */
import { useContext, useEffect, useState } from "react";
import { defaultComponents } from "streamdown";
import type { CanvasNode } from "../../react-canvas/reactCanvasStore";
import { CtlCtx, useS, type Ctl } from "./ctx";
import { Icon, type IconName } from "./Icon";
import { isGenKind, TYPE_ICON, type GenKind } from "../model";
import { displaySrc, stackOwners } from "../stack";
import { nodeTitle, splitTextMentions } from "../mentions";
import { useThumbnailUrl } from "./useThumbnail";
import { ChipLabel } from "../agent/MentionInput";
import type { MentionChipView } from "./mentionHtml";

/** 引用链接的保留前缀：相对地址能过 streamdown 的 sanitize，又不会被当成外链弹安全确认 */
const MENTION_PATH = "/__nvmention/";

const mentionHref = (id: string, section?: string) =>
  MENTION_PATH + encodeURIComponent(id) + (section ? "?s=" + encodeURIComponent(section) : "");

function mentionOfHref(href?: string): { id: string; section?: string } | null {
  if (!href || !href.startsWith(MENTION_PATH)) return null;
  const rest = href.slice(MENTION_PATH.length);
  const q = rest.indexOf("?");
  const rawId = q < 0 ? rest : rest.slice(0, q);
  const rawSec = q < 0 ? "" : rest.slice(q + 1).replace(/^s=/, "");
  const decode = (x: string) => { try { return decodeURIComponent(x); } catch { return x; } };
  const id = decode(rawId);
  if (!id) return null;
  const section = rawSec ? decode(rawSec) : "";
  return { id, section: section || undefined };
}

/* ---------- remark：正文文本 → 文字 / 引用链接 ---------- */
type MdNode = { type?: string; value?: string; children?: MdNode[]; url?: string };
/** 这些节点里的 @ 是代码 / 原始 HTML，不是引用 */
const OPAQUE = new Set(["code", "inlineCode", "html", "math", "inlineMath"]);

function splitNode(node: MdNode): MdNode {
  if (!node.children) return node;
  const next: MdNode[] = [];
  for (const child of node.children) {
    if (child.type === "text") {
      for (const part of splitTextMentions(child.value || "")) {
        if ("text" in part) { if (part.text) next.push({ type: "text", value: part.text }); }
        else next.push({ type: "link", url: mentionHref(part.id, part.section), children: [{ type: "text", value: part.raw }] });
      }
      continue;
    }
    // 链接里不能再嵌链接；代码 / 公式不进去，避免把示例文本改成胶囊
    if (child.type === "link" || OPAQUE.has(child.type || "")) { next.push(child); continue; }
    next.push(splitNode(child));
  }
  node.children = next;
  return node;
}

/** streamdown 的 remark 插件：只改文本节点，块级结构 / 表格 / 列表原样保留 */
export function remarkTextMentions() {
  return (tree: MdNode) => { splitNode(tree); };
}

/* ---------- 胶囊 ---------- */
type AnchorProps = React.ComponentPropsWithoutRef<"a"> & { node?: unknown };

/** components.a：引用链接 → 胶囊；其它链接交回 streamdown 默认实现（保留外链安全确认） */
export function MentionAnchor({ href, children, node: _node, ...rest }: AnchorProps) {
  const hit = mentionOfHref(href);
  if (hit) return <TextMentionChip id={hit.id} section={hit.section} />;
  const A = defaultComponents.a;
  return <A href={href} {...rest}>{children}</A>;
}

export function iconOf(node: CanvasNode): IconName {
  if (node.kind === "table") return "grid";
  if (node.kind === "group") return "layers";
  return isGenKind(node.kind) ? TYPE_ICON[node.kind as GenKind] : "layers";
}

/**
 * 引用胶囊的展示口径（节点名 / 类型图标 / 缩略图素材）：正文胶囊与全屏编辑器胶囊共用这一份，
 * 两边不会出现「同一个节点两个名字」或「一边有缩略图一边只有图标」。
 * 音频没有可用的封面图（首帧不会从一个纯音频文件里抽出来），按类型图标显示。
 */
export function mentionChipView(node: CanvasNode, nodes: CanvasNode[], section?: string): MentionChipView {
  const src = displaySrc(nodes, node);
  const thumbable = node.kind === "image" || node.kind === "video" || node.kind === "group";
  return { id: node.id, section, title: nodeTitle(node), kind: node.kind, icon: iconOf(node), src: thumbable && src ? src : undefined };
}

/** 正文里的一个 @ 引用胶囊：缩略图（图片 / 视频首帧 / 类型图标）+ 节点名，点一下选中并定位节点 */
export function TextMentionChip({ id, section }: { id: string; section?: string }) {
  const ctl = useContext(CtlCtx);
  const raw = "@{" + id + (section ? "#" + section : "") + "}";
  if (!ctl) return <span className="tx-mraw">{raw}</span>;
  return <TextMentionChipInner ctl={ctl} id={id} section={section} raw={raw} />;
}

function TextMentionChipInner({ ctl, id, section, raw }: { ctl: Ctl; id: string; section?: string; raw: string }) {
  const node = useS((s) => s.doc.nodes.find((n) => n.id === id));
  const nodes = useS((s) => s.doc.nodes);
  const view = node ? mentionChipView(node, nodes, section) : null;
  const thumb = useThumbnailUrl(view?.src || "", 72);
  const [broken, setBroken] = useState(false);
  useEffect(() => { setBroken(false); }, [thumb]);
  if (!node || !view) return <span className="tx-mraw">{raw}</span>;
  const title = view.title;
  // 收在堆叠里的节点本身不可见：定位到它所在的堆叠，别把视图带到一个没有渲染的坐标
  const open = (e: React.SyntheticEvent) => { e.preventDefault(); e.stopPropagation(); ctl.focusNode(stackOwners(nodes).get(id) || id); };
  return (
    <span className="pm-chip tx-mchip" data-mid={id} data-kind={node.kind} data-act="mention" role="link" tabIndex={0}
      title={"定位到「" + title + "」" + (section ? " · " + section : "")}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={open}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") open(e); }}>
      <span className="pm-th">
        {thumb && !broken ? <img src={thumb} alt="" draggable={false} decoding="async" onError={() => setBroken(true)} /> : <Icon name={view.icon} size="xs" />}
      </span>
      <ChipLabel text={title} />
      {section ? <span className="pm-n">{section}</span> : null}
    </span>
  );
}

