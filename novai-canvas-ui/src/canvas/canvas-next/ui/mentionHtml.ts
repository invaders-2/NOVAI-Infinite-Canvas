/**
 * 全屏编辑器（contentEditable）里的 @ 引用胶囊。
 *
 * 正文节点里的胶囊是 React 组件（TextMentions），全屏编辑器的内容是一整段 HTML 字符串，
 * 所以这里负责同一套胶囊的「HTML 序列化 / 反解」：
 *   · mentionChipHtml → mdToHtml 把 @{节点id} 换成 contenteditable=false 的胶囊（缩略图 / 类型图标 + 节点名）；
 *   · mentionChipToken → 提交、复制时把胶囊还原成 @{节点id} 原文，绝不把引用写坏；
 *   · hydrateMentionChips → 挂上真正的缩略图（图片 / 视频首帧 / 分组首图；加载失败保留线性图标）。
 * 纯模块（只在调用时碰 DOM），node 测试可以直接 bundle。
 */
import { iconSvgMarkup, type IconName } from "./Icon";

export type MentionChipView = {
  id: string;
  section?: string;
  /** 节点名（和正文胶囊同一口径：nodeTitle） */
  title: string;
  kind: string;
  icon: IconName;
  /** 有缩略图素材时才有（图片 / 视频 / 分组首图） */
  src?: string;
};

/** 存储口径的记号：@{节点id}，引用文本节点的一段是 @{节点id#段落} */
export const mentionChipToken = (id: string, section?: string) => "@{" + id + (section ? "#" + section : "") + "}";

const escText = (t: string) => String(t == null ? "" : t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escAttr = (t: string) => escText(t).replace(/"/g, "&quot;");

/**
 * 一个胶囊的 HTML：结构 / class 和正文胶囊一致（.pm-chip.tx-mchip），只是不可编辑、可点击定位。
 * 外壳用 <b> 而不是 <span>：Chrome 的 execCommand("insertHTML") 在列表项里会把 span 外壳拆掉
 * （手打 / 粘贴进来的胶囊会退化成一段文字），b / strong / i 这类行内元素会保留；外观全由 .pm-chip 决定，
 * HTML→Markdown 时先认 data-mid，所以 <b> 不会被当成加粗写回。
 */
export function mentionChipHtml(v: MentionChipView): string {
  const title = v.title || v.kind;
  const sec = v.section ? '<span class="pm-n">' + escText(v.section) + "</span>" : "";
  return '<b class="pm-chip tx-mchip" contenteditable="false" data-mid="' + escAttr(v.id) + '" data-mkind="' + escAttr(v.kind) + '"'
    + (v.section ? ' data-msec="' + escAttr(v.section) + '"' : "")
    + (v.src ? ' data-src="' + escAttr(v.src) + '"' : "")
    + ' data-act="mention" role="link" tabindex="-1" title="' + escAttr("定位到「" + title + "」" + (v.section ? " · " + v.section : "")) + '">'
    + '<span class="pm-th">' + iconSvgMarkup(v.icon, 12) + "</span>"
    + '<span class="pm-t">' + escText(title) + "</span>"
    + sec
    + "</b>";
}

/** 胶囊 → 记号（提交 / 复制时反解）；不是胶囊返回空串 */
export function mentionChipTokenOf(el: HTMLElement): string {
  const id = el.dataset ? el.dataset.mid : "";
  return id ? mentionChipToken(id, el.dataset.msec || undefined) : "";
}

export const isMentionChip = (n: Node | null | undefined): n is HTMLElement =>
  !!n && n.nodeType === 1 && !!(n as HTMLElement).dataset && !!(n as HTMLElement).dataset.mid && (n as HTMLElement).classList.contains("tx-mchip");

/**
 * 给胶囊补上缩略图：data-src 经调用方解析成可直接 img 的地址（缩图 / 视频首帧）。
 * 先解码再换：加载失败保留原来的线性图标，不出现破图；异步回来时胶囊可能已被删，要重新确认还在文档里。
 */
export function hydrateMentionChips(root: HTMLElement, load: (src: string) => Promise<string>): void {
  root.querySelectorAll<HTMLElement>(".tx-mchip[data-src]").forEach((chip) => {
    if (!chip.isConnected || chip.dataset.thumb === "1") return;
    const th = chip.querySelector<HTMLElement>(".pm-th");
    const src = chip.dataset.src || "";
    if (!th || !src) return;
    chip.dataset.thumb = "1";
    load(src).then((url) => {
      if (!url || !chip.isConnected) return;
      const img = new Image();
      img.alt = "";
      img.decoding = "async";
      img.draggable = false;
      img.onload = () => { if (chip.isConnected && chip.dataset.thumb === "1") th.replaceChildren(img); };
      img.onerror = () => { /* 保留类型图标 */ };
      img.src = url;
    }, () => { /* 解析失败：保留类型图标 */ });
  });
}
