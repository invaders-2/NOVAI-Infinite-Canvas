/**
 * 过程记录（Trace）：思考 = Reasoning 行、操作 = Tool 行、命令 = Terminal + CodeBlock。
 * 运行中逐行出现；整段完成后收成一行 Chain of Thought 摘要，点开还是这些行，回复仍在下面。
 * 组件结构用 ./trace（shadcn Trace 的本地版）与 ./code-block（shadcn CodeBlock 的本地版）。
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AgentMsg, ToolStep } from "../../canvas-next/agent/state";
import { Icon } from "../../canvas-next/ui/Icon";
import { ThumbImg } from "../../canvas-next/ui/thumb";
import { Spinner } from "@/components/hexta/spinner";
import { CodeBlock, CodeBlockActions, CodeBlockContent, CodeBlockCopyButton, CodeBlockHeader, CodeBlockTitle } from "./code-block";
import { Trace, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceDescription, TraceIcon, TraceLine, TraceTitle } from "./trace";
import { devDetails, fallbackTrace, formatSecs, redactText, stepMeta, stepTitle, subscribeDevDetails, traceOf, type TraceItem } from "./traceData";

const stateText = (step: ToolStep): string => (step.state === "error" ? "失败" : step.state === "run" ? "进行中" : step.state === "wait" ? "待执行" : step.state === "skip" ? "跳过" : "完成");
const secsText = (step: ToolStep): string => (step.secs && Number(step.secs) >= 0.05 ? step.secs + " 秒" : "");
/** 收起态那一行里的参数摘要：模型 · 尺寸 · 数量 · 用时（没有就不写） */
const metaLine = (step: ToolStep): string => {
  const meta = stepMeta(step);
  const pick = (label: string) => meta.rows.find(([key]) => key === label)?.[1] || "";
  return [pick("模型"), pick("尺寸"), pick("数量") ? pick("数量") + " 张" : "", secsText(step)].filter(Boolean).join(" · ");
};
const json = (value: unknown): string => {
  try { return typeof value === "string" ? value : JSON.stringify(value, null, 2); } catch { return String(value); }
};
const trimJson = (value: unknown, limit = 4000): string => { const text = json(value); return text.length > limit ? text.slice(0, limit) + "\n…（已截断）" : text; };

function Code({ title, body, tone = "default" }: { title: string; body: string; tone?: "default" | "error" }) {
  return <CodeBlock tone={tone}>
    <CodeBlockHeader><CodeBlockTitle>{title}</CodeBlockTitle>
      <CodeBlockActions><CodeBlockCopyButton value={body} /></CodeBlockActions>
    </CodeBlockHeader>
    <CodeBlockContent wrap>{redactText(body)}</CodeBlockContent>
  </CodeBlock>;
}

/** 执行层明细：节点 / 提示词 / 模型 / 尺寸 / 数量 / 用时 / 缩略图 / 失败原因，开发者详情下再带原始参数与返回 */
function StepDetail({ step, dev }: { step: ToolStep; dev: boolean }) {
  const meta = stepMeta(step);
  const args = step.args;
  const result = step.result;
  return <div className="ap2-trc-detail">
    {meta.rows.length ? <dl className="ap2-trc-meta">
      {meta.rows.map(([label, value]) => <div className="ap2-trc-metarow" key={label}><dt>{label}</dt><dd title={value}>{value}</dd></div>)}
    </dl> : null}
    {meta.thumb ? <div className="ap2-trc-thumb"><ThumbImg src={meta.thumb} width={84} fallback={<Icon name="image" size="s" />} /></div> : null}
    {meta.command ? <Code title="命令" body={meta.command} /> : null}
    {meta.output ? <Code title="输出" body={meta.output} /> : null}
    {meta.error ? <div className="ap2-trc-err" data-trace-error>{meta.error}</div> : null}
    {dev && args && typeof args === "object" ? <Code title="参数" body={trimJson(args)} /> : null}
    {dev && result !== undefined && result !== null ? <Code title="返回" body={trimJson(result)} tone={meta.error ? "error" : "default"} /> : null}
  </div>;
}

function ReasonRow({ item, open, onToggle }: { item: Extract<TraceItem, { kind: "reason" }>; open: boolean; onToggle: (open: boolean) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const body = redactText(item.body);
  useEffect(() => { const el = ref.current; if (el) el.scrollTop = el.scrollHeight; }, [body]);
  const secs = formatSecs(item.secs);
  const title = item.title || (item.reflect ? "反思" : "思考");
  const desc = item.live ? (secs ? "思考中 · " + secs : "思考中") : secs ? "想了 " + secs : "想过";
  return <TraceCollapsible className="ap2-trc-row ap2-trc-reason" open={open} onOpenChange={onToggle}>
    <TraceCollapsibleTrigger className="ap2-trc-trigger">
      <TraceLine status={item.live ? "running" : item.reflect ? "pending" : undefined}>
        <TraceIcon>{item.live ? <Spinner size="sm" /> : <Icon name={item.reflect ? "history" : "brain"} size="xs" />}</TraceIcon>
        <TraceTitle className={item.live ? "ap2-trc-shimmer" : undefined}>{title}</TraceTitle>
        <TraceDescription>{desc}</TraceDescription>
      </TraceLine>
    </TraceCollapsibleTrigger>
    <TraceCollapsibleContent>
      <div className={item.live ? "ap2-trc-rsn is-live" : "ap2-trc-rsn"} ref={ref} data-trace-reason aria-live={item.live ? "polite" : undefined}>
        {body || (item.live ? "…" : "这次没有返回推理内容。")}
      </div>
    </TraceCollapsibleContent>
  </TraceCollapsible>;
}

function ToolRow({ item, open, onToggle, dev }: { item: Extract<TraceItem, { kind: "tool" }>; open: boolean; onToggle: (open: boolean) => void; dev: boolean }) {
  const first = item.steps[0];
  const failed = item.steps.some((step) => step.state === "error");
  const running = item.steps.some((step) => step.state === "run");
  const meta = metaLine(first);
  const count = item.steps.length;
  return <TraceCollapsible className="ap2-trc-row ap2-trc-tool" open={open} onOpenChange={onToggle}>
    <TraceCollapsibleTrigger className="ap2-trc-trigger">
      <TraceLine status={failed ? "error" : running ? "running" : undefined}>
        <TraceIcon>{running ? <Spinner size="sm" /> : <Icon name={failed ? "alert" : first.state === "skip" ? "right" : "check"} size="xs" />}</TraceIcon>
        <TraceTitle title={first.label || undefined}>{stepTitle(first)}{count > 1 ? " ×" + count : ""}</TraceTitle>
        <TraceDescription>{[meta, failed ? stateText(first) : ""].filter(Boolean).join(" · ")}</TraceDescription>
      </TraceLine>
    </TraceCollapsibleTrigger>
    <TraceCollapsibleContent>
      <div className="ap2-trc-steps">
        {item.steps.map((step, index) => <div className="ap2-trc-step" key={(step.callId || "") + index}>
          {count > 1 ? <div className="ap2-trc-subhd"><span>{stepTitle(step)}</span><span>{[stateText(step), secsText(step)].filter(Boolean).join(" · ")}</span></div> : null}
          <StepDetail step={step} dev={dev} />
        </div>)}
      </div>
    </TraceCollapsibleContent>
  </TraceCollapsible>;
}

function TerminalRow({ item, open, onToggle, dev }: { item: Extract<TraceItem, { kind: "terminal" }>; open: boolean; onToggle: (open: boolean) => void; dev: boolean }) {
  const step = item.step;
  const failed = step.state === "error";
  const running = step.state === "run";
  const meta = stepMeta(step);
  const label = failed ? "运行失败" : running ? "正在运行" : "已运行";
  return <TraceCollapsible className="ap2-trc-row ap2-trc-term" open={open} onOpenChange={onToggle}>
    <TraceCollapsibleTrigger className="ap2-trc-trigger">
      <TraceLine status={failed ? "error" : running ? "running" : undefined}>
        <TraceIcon>{running ? <Spinner size="sm" /> : <Icon name="code" size="xs" />}</TraceIcon>
        <TraceTitle>{label}</TraceTitle>
        <TraceDescription>{[secsText(step), failed ? stateText(step) : ""].filter(Boolean).join(" · ")}</TraceDescription>
      </TraceLine>
    </TraceCollapsibleTrigger>
    <TraceCollapsibleContent>
      <div className="ap2-trc-termbody">
        {meta.command ? <Code title="命令" body={meta.command} /> : null}
        {meta.output ? <Code title="输出" body={meta.output} tone={failed ? "error" : "default"} /> : null}
        {failed ? <div className="ap2-trc-err" data-trace-error>{meta.error || "命令执行失败"}</div> : null}
        {!failed && !meta.output ? <div className="ap2-trc-empty">没有输出</div> : null}
        {dev ? <StepDetail step={step} dev /> : null}
      </div>
    </TraceCollapsibleContent>
  </TraceCollapsible>;
}

export function AgentTrace({ m }: { m: AgentMsg }) {
  const steps = m.tools || [];
  const live = !!m.think?.live || steps.some((step) => step.state === "run");
  const sig = steps.map((step) => step.state + ":" + (step.secs || "") + ":" + String(step.label || "").length).join(",") + "|" + (m.reasoning?.length || 0) + "|" + (m.think?.lines || []).join("|");
  const items = useMemo(() => traceOf(m.id) ?? fallbackTrace(m), [m.id, sig]);
  const dev = useSyncExternalStore(subscribeDevDetails, devDetails, devDetails);
  const [rows, setRows] = useState<Record<string, boolean>>({});
  const [chainOpen, setChainOpen] = useState(false);
  const chainTouched = useRef(false);
  const wasLive = useRef(live);
  useEffect(() => {
    if (wasLive.current && !live && !chainTouched.current) setChainOpen(false);
    wasLive.current = live;
  }, [live]);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(timer);
  }, [live]);
  const total = steps.length;
  const secs = Number(m.took) || Number(m.think?.secs) || 0;
  const rowFor = (item: TraceItem, index: number) => {
    const key = item.key + ":" + index;
    const user = rows[key];
    if (item.kind === "reason") {
      const open = user ?? !!item.live;
      return <ReasonRow key={key} item={item} open={open} onToggle={(value) => setRows((cur) => ({ ...cur, [key]: value }))} />;
    }
    if (item.kind === "terminal") {
      const wait = item.step.state === "wait";
      if (wait) return <ToolRow key={key} item={{ kind: "tool", key: item.key, steps: [item.step] }} open={user ?? false} onToggle={(value) => setRows((cur) => ({ ...cur, [key]: value }))} dev={dev} />;
      const open = user ?? (item.step.state === "error" || dev);
      return <TerminalRow key={key} item={item} open={open} onToggle={(value) => setRows((cur) => ({ ...cur, [key]: value }))} dev={dev} />;
    }
    const failed = item.steps.some((step) => step.state === "error");
    const open = user ?? (failed || dev);
    return <ToolRow key={key} item={item} open={open} onToggle={(value) => setRows((cur) => ({ ...cur, [key]: value }))} dev={dev} />;
  };
  if (!items.length) {
    if (!live) return null;
    return <Trace className="ap2-trc ap2-trc-live">
      <TraceLine status="running" className="ap2-trc-trigger ap2-trc-wait">
        <TraceIcon><Spinner size="sm" /></TraceIcon>
        <TraceTitle className="ap2-trc-shimmer">思考中</TraceTitle>
      </TraceLine>
    </Trace>;
  }
  if (live) return <Trace className="ap2-trc ap2-trc-live">{items.map(rowFor)}</Trace>;
  const summary = "已处理 " + (secs >= 0.5 ? formatSecs(secs) : "一会儿") + (total ? " · " + total + " 步" : "");
  return <Trace className="ap2-trc is-done" data-trace>
    <TraceCollapsible className="ap2-trc-chain" open={chainOpen} onOpenChange={(value) => { chainTouched.current = true; setChainOpen(value); }}>
      <TraceCollapsibleTrigger className="ap2-trc-trigger ap2-trc-chainhd" data-trace-chain>
        <TraceLine>
          <TraceIcon><Icon name="history" size="xs" /></TraceIcon>
          <TraceTitle>{summary}</TraceTitle>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>{items.map(rowFor)}</TraceCollapsibleContent>
    </TraceCollapsible>
  </Trace>;
}
