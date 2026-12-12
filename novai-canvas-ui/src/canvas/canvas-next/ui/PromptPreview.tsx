/**
 * 提示词全屏弹窗：复用面板同一个 PromptEditor（@ 引用胶囊、输入法、拖词、/ 快捷指令都照常），
 * 关掉即保存（Esc / 点遮罩 / 点 × / Cmd+Enter 四条路径都走卸载 cleanup 的 onDone，写回走 commitPrompt 可撤销）。
 *   · 文本是受控的：面板的 draft 就是唯一数据源，所以弹窗里的 / 快捷指令、@ 插入和面板完全一致；
 *   · 标题行只有「提示词」+ 节点 · 模型，没有完成按钮；
 *   · @ 候选菜单 / 胶囊预览由编辑器自己 portal 到 .cn-root，弹窗打开时用 CSS 把它们的层级抬到弹窗之上。
 * 尺寸 / 磨砂底：磨砂沿用 canvas-next.css 的 .modal 玻璃配方，这里只覆盖几何（全屏左右留白 + 内容区独立滚动）。
 */
import { useEffect, useRef, useState } from "react";
import { title } from "../actions";
import { useCtl, useS } from "./ctx";
import { ModalHead, openModal } from "./overlay";
import { PromptEditor } from "./PromptEditor";
import "./prompt-preview.css";

export type PromptPreviewOpts = {
  nodeId: string;
  /** 打开时的提示词（面板草稿）；弹窗内部自己承接编辑，关闭时用 onDone 写回 */
  prompt: string;
  placeholder: string;
  /** 只有插入 @ 引用这类需要立刻落到节点上的改动才回调（面板据此切引用模式）；纯打字不进 store */
  onChange?: (v: string, opts?: { mention?: boolean }) => void;
  /** 关闭时统一写回：面板草稿 + 节点提示词（走 commitPrompt 的 patchGen，可撤销） */
  onDone: (v: string) => void;
  /** 图片节点：编辑器里敲「/」的快捷指令菜单；current 是弹窗里的当前文本，apply 把结果写回弹窗 */
  onSlash?: (el: HTMLElement, current: string, apply: (v: string) => void) => void;
};

export function openPromptPreview(opts: PromptPreviewOpts) {
  openModal((close) => <PromptPreview {...opts} close={close} />, "prompt-preview-modal");
}

function caretToEnd(el: HTMLElement) {
  const r = document.createRange(); r.selectNodeContents(el); r.collapse(false);
  const tail = el.lastChild as HTMLElement | null;
  if (tail && tail.dataset && tail.dataset.tail) r.setStartBefore(tail);
  const s = getSelection(); if (!s) return;
  s.removeAllRanges(); s.addRange(r);
}

/** 弹窗里的编辑器：PromptEditor 根节点 id 是固定的 gpPrompt（面板那个也还在页面上），只能按弹窗作用域找 */
const editorEl = () => document.querySelector<HTMLElement>("#modal .pv-ed");

function PromptPreview({ nodeId, prompt, placeholder, onChange, onDone, onSlash, close }: PromptPreviewOpts & { close: () => void }) {
  const ctl = useCtl(); const store = ctl.store;
  const doc = useS((s) => s.doc);
  const node = doc.nodes.find((n) => n.id === nodeId);
  // 文本由弹窗自己承接（初值 = 面板草稿）：openModal 只渲染一次，外部 props 不会再变，所以不能拿面板的 draft 当受控值。
  // latest 给卸载 cleanup 用（关闭时才写回），apply 同时刷新 ref 和 state（「/」快捷指令也走它）。
  const [text, setText] = useState(prompt);
  const latest = useRef(prompt);
  const apply = (v: string) => { latest.current = v; setText(v); };
  const doneRef = useRef(onDone); doneRef.current = onDone;
  // 打开它的图标按钮：Esc / 遮罩 / × 最后都走 openModal 自己的卸载，所以焦点在卸载时还回去最稳
  const returnEl = useRef<HTMLElement | null>(typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null));
  useEffect(() => {
    // 焦点进编辑器、光标落末尾（preventScroll：开场动画期间页面不跳）
    const raf = requestAnimationFrame(() => {
      const el = editorEl();
      if (!el) return;
      el.focus({ preventScroll: true });
      caretToEnd(el);
    });
    const back = returnEl.current;
    return () => {
      cancelAnimationFrame(raf);
      doneRef.current(latest.current);
      if (back && back.isConnected) back.focus({ preventScroll: true });
    };
  }, []);

  const sub = node ? [title(node), store.modelOf(node)?.name || "未配置模型"].join(" · ") : "节点已删除";
  return <div className="pv" role="dialog" aria-modal="true" aria-label="提示词" data-pv="dialog">
    <ModalHead title={<div className="pv-ttl"><div>提示词</div><small>{sub}</small></div>} />
    <div className="pv-body" data-pv="body">
      {node
        ? <PromptEditor node={node} value={text} placeholder={placeholder} className="pv-ed"
          onChange={(v, o) => { apply(v); onChange?.(v, o); }} onCommit={() => undefined} onSend={close} onEscape={close}
          onSlash={onSlash ? () => { const el = editorEl(); if (el) onSlash(el, latest.current, apply); } : undefined} />
        : <div className="pv-missing">节点已删除</div>}
    </div>
  </div>;
}
