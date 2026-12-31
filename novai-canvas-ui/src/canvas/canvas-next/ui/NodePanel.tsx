/** 节点下方浮动输入面板的公共布局 / 顶部工具栏 / 动作区 / 展开壳：文本、图片、视频与脚本节点共用同一套 DOM 与样式。 */
import { createPortal } from "react-dom";
import type { MouseEvent as ReactMouseEvent, ReactNode, Ref, RefObject, UIEventHandler } from "react";
import { Icon } from "./Icon";
import { PromptCollapseIcon, PromptFullscreenIcon } from "./PromptPreviewIcon";
import { AnimatedSendIcon } from "./AnimatedSendIcon";
import { AiContentGeneratorIcon } from "./HugeAnimatedIcons";
import { PromptExpandShell } from "./PromptPreview";

export type NodePanelTopProps = {
  pick: { active?: boolean; onClick: (e: ReactMouseEvent<HTMLButtonElement>) => void; tip?: string; dataP?: string; ariaLabel?: string; extraData?: Record<string, string> };
  strip: ReactNode;
  stripRef?: Ref<HTMLDivElement>;
  stripClass?: string;
  onStripScroll?: UIEventHandler<HTMLDivElement>;
  add?: { onClick: (e: ReactMouseEvent<HTMLButtonElement>) => void; tip?: string; ariaLabel?: string; extraData?: Record<string, string> };
  extra?: ReactNode;
  expanded: boolean;
  expandBtnRef?: RefObject<HTMLButtonElement | null>;
  onExpand: () => void;
  onCollapse: () => void;
  onCopy?: () => void;
  copied?: boolean;
  /** 展开面板临时覆盖密排区域时，固定露出「收起看画布」 */
  collapseWatch?: boolean;
  onCollapseWatch?: () => void;
  peekView?: ReactNode;
  rootAttrs?: Record<string, string>;
  expandAttrs?: Record<string, string>;
};

export function NodePanelTop({ pick, strip, stripRef, stripClass, onStripScroll, add, extra, expanded, expandBtnRef, onExpand, onCollapse, onCopy, copied, collapseWatch, onCollapseWatch, peekView, rootAttrs, expandAttrs }: NodePanelTopProps) {
  return <div className="gp-in" {...(rootAttrs || {})}>
    <button className={"sq tipT" + (pick.active ? " on" : "")} data-p={pick.dataP || "pick"} data-tip={pick.tip || "从画布选择输入"} aria-label={pick.ariaLabel} onClick={pick.onClick} {...pick.extraData}><Icon name="cursor" size="s" /></button>
    <div className={"vp-strip" + (stripClass ? " " + stripClass : "")} ref={stripRef} onScroll={onStripScroll} role="group" aria-label="输入缩略图，可横向滑动查看更多">{strip}</div>
    {add ? <button className="sq tipT" data-p="addin" data-tip={add.tip || "添加输入"} aria-label={add.ariaLabel} onClick={add.onClick} {...add.extraData}><Icon name="plus" size="s" /></button> : null}
    <span className="grow" />
    {extra}
    {collapseWatch && onCollapseWatch ? <button type="button" className="pv-watch" data-panel-collapse title="收起编辑器，露出画布与相邻节点按钮" onClick={onCollapseWatch}><Icon name="up" size="xs" />收起看画布</button> : null}
    {expanded ? (
      <div className="gp-exp-tools">
        {onCopy ? <button className="pv-open tipB" data-p="copy-prompt" data-tip="复制提示词" aria-label="复制提示词" onClick={onCopy}>{copied ? <Icon name="check" size="s" /> : <Icon name="copy" size="s" />}</button> : null}
        <button ref={expandBtnRef} className="pv-open tipB" data-p="preview" data-tip="收起节点编辑器" title="收起节点编辑器" aria-label="收起节点编辑器" onClick={onCollapse} {...(expandAttrs || {})}><PromptCollapseIcon size={16} /></button>
      </div>
    ) : (
      <button ref={expandBtnRef} className="pv-open tipT" data-p="preview" data-tip="展开节点编辑器" title="展开节点编辑器" aria-label="展开节点编辑器" onClick={onExpand} {...(expandAttrs || {})}><PromptFullscreenIcon size={16} /></button>
    )}
    {peekView}
  </div>;
}

export type NodePanelProps = {
  top: ReactNode;
  mid: ReactNode;
  line?: ReactNode;
  opts?: ReactNode;
  optsRef?: Ref<HTMLDivElement>;
  optsFit?: boolean;
  act: ReactNode;
  extra?: ReactNode;
};

/** 未展开时 .gp-mid 是 display:contents（保持原 #gp 直接子项的排版）；展开后由 PromptExpandShell 切成固定顶 / 滚动中 / 固定底。 */
export function NodePanel({ top, mid, line, opts, optsRef, optsFit, act, extra }: NodePanelProps) {
  return <>
    {top}
    <div className="gp-mid">{mid}</div>
    <div className="gp-foot">
      {line !== undefined && line !== null ? <div className="gp-line" data-gline>{line}</div> : null}
      {opts !== undefined && opts !== null ? <div className={"gp-opts" + (optsFit ? " fit" : "")} ref={optsRef}>{opts}</div> : null}
      <div className="gp-act">{act}</div>
    </div>
    {extra}
  </>;
}

export function PresetAction({ onClick, expanded }: { onClick: (e: ReactMouseEvent<HTMLButtonElement>) => void; expanded: boolean }) {
  return <button className="mic" data-p="presets" data-tip="预设提示词" title="预设提示词" aria-label="预设提示词" onClick={onClick}><AiContentGeneratorIcon size={expanded ? 16 : 14} /></button>;
}

export function SendAction({ onClick, disabled, busy, title, ariaLabel, expanded, className, extraData }: {
  onClick: (e: ReactMouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  busy?: boolean;
  title?: string;
  ariaLabel?: string;
  expanded: boolean;
  className?: string;
  extraData?: Record<string, string | undefined>;
}) {
  return <button className={"send" + (className ? " " + className : "")} data-p="send" disabled={disabled} aria-busy={busy ? "true" : undefined} aria-label={ariaLabel} title={title} onClick={onClick} {...extraData}><AnimatedSendIcon size={expanded ? 17 : 16} /></button>;
}

/** 展开态：把同一份面板 UI 经 portal 挂进 .cn-root 的 PromptExpandShell，顶部 / 底部固定，中间滚动。 */
export function NodePanelPortal({ expanded, video, camOpen, styleOpen, onClose, children }: {
  expanded: boolean; video?: boolean; camOpen?: boolean; styleOpen?: boolean; onClose: () => void; children: ReactNode;
}) {
  if (!expanded) return <>{children}</>;
  const host = typeof document !== "undefined" ? document.querySelector(".cn-root") || document.body : null;
  if (!host) return null;
  return createPortal(
    <PromptExpandShell video={video} camOpen={camOpen} styleOpen={styleOpen} onClose={onClose}>{children}</PromptExpandShell>,
    host,
  );
}
