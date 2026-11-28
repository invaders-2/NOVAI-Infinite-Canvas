
/**
 * 过程记录（Trace）v2：在 v6 那一版过程行的 DOM 契约上做「视觉提速 + v6 交互」。
 *
 * 为什么另起一个文件而不是改 thinking/**：按第三轮分工，thinking/** 与 .ap2-trc-* 样式由别的岗维护，
 * 本岗只动 tapnow/ 目录。这里复用 thinking/ 的数据层与展示原语（trace.tsx / traceData.ts），
 * 输出同一套 .ap2-trc-* 结构，样式仍由 agent-panel-v2.css 负责；本文件只补 .ap-pol-* 的新行为。
 *
 * 与旧版过程行列表的差别（第三轮 7/8 条）：
 *   1. 不本地逐字打字：思考正文按标点 / 词组切块，每块 CSS 120ms 淡入；计时 0.1 秒刷新。
 *   2. 一发出就有反馈：没有内容时先出「思考中」+ 标题位 skeleton；推理一有**标题**就先上标题。
 *   3. 工具行先说「正在…」，结果到了原地翻「已…」，不等上一行动画。
 *   4. 运行中超过 5 个工具步骤，前面的收成一行「前面 N 步」；点开可看。
 *   5. 失败行展开给「重试这一步 / 换模型重试 / 跳过」（跳过只改本地 UI）。
 *   6. 过程行 / 缩略图悬停高亮画布节点，展开区里点「定位」聚焦节点。
 *   7. 完成后默认只留摘要标题；原始推理正文只在开发者详情（devDetails）里出现。
 *   8. 流式更新合并到下一帧（requestAnimationFrame），内容没变不 setState。
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AgentMsg, ToolStep } from "../canvas-next/agent/state";
import { Icon } from "../canvas-next/ui/Icon";
import { ThumbImg } from "../canvas-next/ui/thumb";
import { Spinner } from "@/components/hexta/spinner";
import { CodeBlock, CodeBlockActions, CodeBlockContent, CodeBlockCopyButton, CodeBlockHeader, CodeBlockTitle } from "./thinking/code-block";
import { Trace, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceDescription, TraceIcon, TraceLine, TraceTitle } from "./thinking/trace";
import { devDetails, fallbackTrace, formatSecs, redactText, stepMeta, stepTitle, subscribeDevDetails, traceOf, type TraceItem } from "./thinking/traceData";

export type StepRetryMode = "same" | "model";
type Props = {
    m: AgentMsg;
    /** 失败步骤的重试（AgentPanel 走 /api/agent/run 重新发一条只重试该步的指令） */
    onRetryStep?: (step: ToolStep, mode: StepRetryMode) => void;
    /** 过程行 / 缩略图悬停：画布高亮该节点 */
    onHoverNode?: (id: string | null) => void;
    /** 点「定位」：把画布焦点移到节点 */
    onFocusNode?: (id: string) => void;
};

/* ── 只把过程区用到的字段取出来：m 是原地改的对象，不能靠引用判断新旧 ───────── */
type TraceView = { id: string; tools?: ToolStep[]; think?: AgentMsg["think"]; reasoning?: string; took?: number; streaming?: boolean; task?: AgentMsg["task"] };
const viewOf = (m: AgentMsg): TraceView => ({ id: m.id, tools: m.tools, think: m.think, reasoning: m.reasoning, took: m.took, streaming: m.streaming, task: m.task });
const viewSig = (v: TraceView): string => [
    v.id,
    v.streaming ? 1 : 0,
    (v.tools || []).map((s) => s.state + ":" + (s.secs || "") + ":" + String(s.label || "").length + ":" + (s.tool || "") + ":" + (s.error ? s.error.length : 0) + ":" + (s.args ? 1 : 0) + ":" + (s.result ? 1 : 0)).join(","),
    v.think ? (v.think.live ? 1 : 0) + ":" + (v.think.secs || "") + ":" + (v.think.lines || []).map((line) => line.length).join("|") : "",
    v.reasoning ? v.reasoning.length : 0,
    v.took || 0,
    v.task?.status || "",
].join("\u0001");

/** 合并到下一帧：同一帧里连来几个快照只渲染一次；内容没变不 setState */
function useFrameView(m: AgentMsg): TraceView {
    const sig = viewSig(viewOf(m));
    const [snap, setSnap] = useState<{ sig: string; view: TraceView }>(() => ({ sig, view: viewOf(m) }));
    const latest = useRef(m);
    latest.current = m;
    const raf = useRef(0);
    useEffect(() => {
        if (snap.sig === sig) return;
        if (raf.current) return;
        raf.current = window.requestAnimationFrame(() => {
            raf.current = 0;
            const next = viewOf(latest.current);
            const nextSig = viewSig(next);
            setSnap((prev) => (prev.sig === nextSig ? prev : { sig: nextSig, view: next }));
        });
        return () => { if (raf.current) { window.cancelAnimationFrame(raf.current); raf.current = 0; } };
    }, [sig, snap.sig]);
    return snap.view;
}

/** 0.1 秒计时：运行中才走，暂停 / 完成后不再 setState */
function useTick(active: boolean): number {
    const [now, setNow] = useState(() => performance.now());
    useEffect(() => {
        if (!active) return;
        const timer = window.setInterval(() => setNow(performance.now()), 100);
        return () => window.clearInterval(timer);
    }, [active]);
    return now;
}

/** 标点 / 词组切块：从左往右贪心，保证流式追加时前面的块不变（不会整段重播） */
const CHUNK_STOP = /[。！？；：，、,.!?;:…\n]/u;
const CHUNK_MAX = 18;
function splitChunks(text: string): string[] {
    const out: string[] = [];
    let buf = "";
    for (const char of text) {
        buf += char;
        if (CHUNK_STOP.test(char) || buf.length >= CHUNK_MAX) { out.push(buf); buf = ""; }
    }
    if (buf) out.push(buf);
    return out;
}

/** 思考正文：每块一个 span，新块挂 120ms 淡入（CSS）；旧块 key 不变，不重播 */
function FadeText({ text }: { text: string }) {
    const chunks = useMemo(() => splitChunks(text), [text]);
    return <>{chunks.map((chunk, index) => <span className="ap-pol-chunk" data-pol-chunk key={chunk + ":" + index}>{chunk}</span>)}</>;
}

const json = (value: unknown): string => {
    try { return typeof value === "string" ? value : JSON.stringify(value, null, 2); } catch { return String(value); }
};
const trimJson = (value: unknown, limit = 4000): string => { const text = json(value); return text.length > limit ? text.slice(0, limit) + "\n…（已截断）" : text; };
const stateText = (step: ToolStep): string => (step.state === "error" ? "失败" : step.state === "run" ? "进行中" : step.state === "wait" ? "待执行" : step.state === "skip" ? "跳过" : "完成");
const secsText = (step: ToolStep): string => (step.secs && Number(step.secs) >= 0.05 ? step.secs + " 秒" : "");
const liveSecsText = (secs: number): string => (secs >= 0.5 ? secs.toFixed(1) + " 秒" : "0.0 秒");
const metaLine = (step: ToolStep): string => {
    const meta = stepMeta(step);
    const pick = (label: string) => meta.rows.find(([key]) => key === label)?.[1] || "";
    return [pick("模型"), pick("尺寸"), pick("数量") ? pick("数量") + " 张" : "", secsText(step)].filter(Boolean).join(" · ");
};
/** 动作名加状态前缀：读取画布 → 正在读取画布 / 已读取画布（名字里已经带状态就不重复叠） */
function actionTitle(label: string, state: ToolStep["state"]): string {
    const text = String(label || "").trim();
    if (state === "run") return /^正在/.test(text) ? text : "正在" + (text || "执行");
    if (state === "done") return /^(已|已经)/.test(text) ? text : "已" + (text || "完成");
    if (state === "wait") return text || "待执行";
    if (state === "skip") return text || "跳过";
    return text || "失败";
}
/** 这一步碰到的画布节点：先看返回，再看参数；只认 node_id / nodeId / nodes[].id 这类确定字段，不拿随便一个 id 当节点 */
function nodeIdOf(step: ToolStep): string {
    const pick = (value: unknown): string => {
        if (!value || typeof value !== "object") return "";
        const row = value as Record<string, unknown>;
        for (const key of ["node_id", "nodeId", "nodeID"]) { const id = row[key]; if (typeof id === "string" && id) return id; }
        for (const key of ["nodes", "node_ids", "nodeIds"]) {
            const list = row[key];
            if (Array.isArray(list)) for (const item of list) { const id = pick(item); if (id) return id; }
        }
        if (row.node && typeof row.node === "object") return pick(row.node);
        return "";
    };
    return pick(step.result) || pick(step.args);
}

function Code({ title, body, tone = "default" }: { title: string; body: string; tone?: "default" | "error" }) {
    return <CodeBlock tone={tone}>
        <CodeBlockHeader><CodeBlockTitle>{title}</CodeBlockTitle>
            <CodeBlockActions><CodeBlockCopyButton value={body} /></CodeBlockActions>
        </CodeBlockHeader>
        <CodeBlockContent wrap>{redactText(body)}</CodeBlockContent>
    </CodeBlock>;
}

/** 执行层明细：节点 / 提示词 / 模型 / 尺寸 / 数量 / 用时 / 缩略图 / 失败原因；原始参数与返回只在开发者详情里 */
function StepDetail({ step, dev, hideError, hideIO, onHoverNode, onFocusNode }: { step: ToolStep; dev: boolean; hideError?: boolean; hideIO?: boolean; onHoverNode?: (id: string | null) => void; onFocusNode?: (id: string) => void }) {
    const meta = stepMeta(step);
    const nodeId = nodeIdOf(step);
    return <div className="ap2-trc-detail">
        {nodeId && onFocusNode ? <button className="ap-pol-goto" type="button" onClick={() => onFocusNode(nodeId)}
            onPointerEnter={() => onHoverNode?.(nodeId)} onPointerLeave={() => onHoverNode?.(null)}>
            <Icon name="cursor" size="xs" /><span>定位到画布节点</span>
        </button> : null}
        {meta.rows.length ? <dl className="ap2-trc-meta">
            {meta.rows.map(([label, value]) => <div className="ap2-trc-metarow" key={label}><dt>{label}</dt><dd title={value}>{value}</dd></div>)}
        </dl> : null}
        {meta.thumb ? <div className="ap2-trc-thumb"
            onPointerEnter={() => nodeId && onHoverNode?.(nodeId)} onPointerLeave={() => onHoverNode?.(null)}
            onClick={() => nodeId && onFocusNode?.(nodeId)}>
            <ThumbImg src={meta.thumb} width={84} fallback={<Icon name="image" size="s" />} />
        </div> : null}
        {!hideIO && meta.command ? <Code title="命令" body={meta.command} /> : null}
        {!hideIO && meta.output ? <Code title="输出" body={meta.output} /> : null}
        {meta.error && !hideError ? <div className="ap2-trc-err" data-trace-error>{meta.error}</div> : null}
        {dev && step.args && typeof step.args === "object" ? <Code title="参数" body={trimJson(step.args)} /> : null}
        {dev && step.result !== undefined && step.result !== null ? <Code title="返回" body={trimJson(step.result)} tone={meta.error ? "error" : "default"} /> : null}
    </div>;
}

/** 失败步骤的三个出口：重试 / 换模型重试 / 跳过（跳过只改本地显示，不再发请求） */
function RetryBar({ step, error, skipped, onSkip, onRetryStep }: { step: ToolStep; error?: string; skipped: boolean; onSkip: () => void; onRetryStep?: (step: ToolStep, mode: StepRetryMode) => void }) {
    if (skipped) return <div className="ap-pol-skipped"><Icon name="right" size="xs" /><span>已跳过这一步（只改显示，不重跑）</span></div>;
    const reason = String(error || "").trim();
    return <div className="ap-pol-retry" data-step-retry>
        <span className="ap-pol-retry-hd"><Icon name="alert" size="xs" /><span>{step.error ? "这一步失败了" : "这一步没有完成"}</span></span>
        {reason ? <div className="ap-pol-retry-why" data-step-error data-trace-error>{reason}</div> : null}
        <span className="ap-pol-retry-acts">
            <button className="ap-pol-rbtn is-key" type="button" data-retry="same" onClick={() => onRetryStep?.(step, "same")} disabled={!onRetryStep}>重试这一步</button>
            <button className="ap-pol-rbtn" type="button" data-retry="model" onClick={() => onRetryStep?.(step, "model")} disabled={!onRetryStep}>换模型重试</button>
            <button className="ap-pol-rbtn is-quiet" type="button" data-retry="skip" onClick={onSkip}>跳过</button>
        </span>
    </div>;
}

/** 思考行：运行中先「思考中 + 标题位 skeleton」，标题一到立刻换成标题；正文按块淡入；完成后只留摘要 */
function ReasonRow({ item, open, onToggle, dev, now, startedAt, secsFallback }: { item: Extract<TraceItem, { kind: "reason" }>; open: boolean; onToggle: (open: boolean) => void; dev: boolean; now: number; startedAt: number; secsFallback: number }) {
    const ref = useRef<HTMLDivElement>(null);
    const body = String(item.body || "");
    const live = !!item.live;
    const secs = live ? Math.max(Number(item.secs) || 0, (now - startedAt) / 1000) : Number(item.secs) || secsFallback || 0;
    const title = item.title || (item.reflect ? "反思" : "");
    useEffect(() => { const el = ref.current; if (el) el.scrollTop = el.scrollHeight; }, [body]);
    // 没有摘要标题时标题位就是「思考中」，右侧只放秒数，避免「思考中 思考中 · 2.9 秒」
    const settledTitle = item.title || firstSentence(body);
    const thoughtSecs = secs >= 0.5 ? "想了 " + formatSecs(secs) : "";
    const desc = live ? (title ? (item.reflect ? "反思中 · " : "思考中 · ") : "") + liveSecsText(secs) : settledTitle ? thoughtSecs : "";
    const settled = settledTitle || thoughtSecs || "思考";
    // 完成后：默认只有摘要行；原始推理正文只在开发者详情里出现
    const expandable = live || dev;
    const line = <TraceLine status={live ? "running" : item.reflect ? "pending" : undefined}>
        <TraceIcon>{live ? <Spinner size="sm" /> : <Icon name={item.reflect ? "history" : "brain"} size="xs" />}</TraceIcon>
        <TraceTitle className={live ? "ap-pol-shimmer" : undefined}>{live ? (title || "思考中") : settled}</TraceTitle>
        {live && !title ? <span className="ap-pol-skel" aria-hidden="true" data-pol-skeleton /> : null}
        <TraceDescription className={live ? "ap-pol-timer" : undefined}>{desc}</TraceDescription>
    </TraceLine>;
    if (!expandable) return <div className="ap2-trc-row ap2-trc-reason ap-pol-row" data-pol-settled data-trace-reason-row>
        <div className="ap2-trc-trigger ap-pol-nocaret">{line}</div>
    </div>;
    return <TraceCollapsible className="ap2-trc-row ap2-trc-reason ap-pol-row" open={open} onOpenChange={onToggle}>
        <TraceCollapsibleTrigger className="ap2-trc-trigger">{line}</TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
            <div className={live ? "ap2-trc-rsn is-live" : "ap2-trc-rsn"} ref={ref} data-trace-reason aria-live={live ? "polite" : undefined}>
                {body ? <FadeText text={body} /> : (live ? "…" : "这次没有返回推理内容。")}
            </div>
        </TraceCollapsibleContent>
    </TraceCollapsible>;
}
/** 摘要用的第一句：没有**标题**时，用很短的一句代替整段原文 */
function firstSentence(text: string): string {
    const flat = String(text || "").replace(/\s+/g, " ").trim();
    if (!flat) return "";
    const hit = flat.match(/^(.{1,32}?)[。！？；，,.!?;]/u);
    return (hit ? hit[1] : flat.slice(0, 28)) + (flat.length > 28 && !hit ? "…" : "");
}

function ToolRow({ item, open, onToggle, dev, live, now, startedAt, onRetryStep, onHoverNode, onFocusNode }: { item: Extract<TraceItem, { kind: "tool" }>; open: boolean; onToggle: (open: boolean) => void; dev: boolean; live: boolean; now: number; startedAt: number; onRetryStep?: (step: ToolStep, mode: StepRetryMode) => void; onHoverNode?: (id: string | null) => void; onFocusNode?: (id: string) => void }) {
    const first = item.steps[0];
    const failed = item.steps.some((step) => step.state === "error");
    const failStep = failed ? item.steps.find((step) => step.state === "error") || first : null;
    const running = item.steps.some((step) => step.state === "run");
    const state: ToolStep["state"] = failed ? "error" : running ? "run" : first.state;
    const meta = metaLine(first);
    const count = item.steps.length;
    const nodeId = nodeIdOf(first);
    const [skipped, setSkipped] = useState(() => skippedKeys.has(keyOf(first)));
    const [autoOpened, setAutoOpened] = useState(false);
    // 失败行一出现就展开，让重试按钮马上能看到；用户手动收起后不再强开
    useEffect(() => {
        if (failed && !autoOpened && !live) { setAutoOpened(true); onToggle(true); }
    }, [failed, live, autoOpened, onToggle]);
    const title = (skipped ? "已跳过 · " + stepTitle(first) : actionTitle(stepTitle(first), state)) + (count > 1 ? " ×" + count : "");
    const desc = [meta, failed ? stateText(first) : "", running && live ? liveSecsText(Math.max((now - startedAt) / 1000, Number(first.secs) || 0)) : ""].filter(Boolean).join(" · ");
    const skip = () => {
        const key = keyOf(first);
        skippedKeys.add(key);
        for (const step of item.steps) skippedKeys.add(keyOf(step));
        setSkipped(true);
    };
    return <TraceCollapsible className="ap2-trc-row ap2-trc-tool ap-pol-row" open={open} onOpenChange={onToggle}>
        <TraceCollapsibleTrigger className="ap2-trc-trigger"
            onPointerEnter={() => nodeId && onHoverNode?.(nodeId)} onPointerLeave={() => onHoverNode?.(null)}>
            <TraceLine status={failed ? "error" : running ? "running" : undefined}>
                <TraceIcon>{running ? <Spinner size="sm" /> : <Icon name={failed ? "alert" : first.state === "skip" || skipped ? "right" : "check"} size="xs" />}</TraceIcon>
                <TraceTitle title={first.label || undefined} className={running ? "ap-pol-shimmer" : undefined}>{title}</TraceTitle>
                <TraceDescription className={running ? "ap-pol-timer" : undefined}>{desc}</TraceDescription>
            </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
            <div className="ap2-trc-steps">
                {item.steps.map((step, index) => <div className="ap2-trc-step" key={(step.callId || "") + index}>
                    {count > 1 ? <div className="ap2-trc-subhd"><span>{stepTitle(step)}</span><span>{[stateText(step), secsText(step)].filter(Boolean).join(" · ")}</span></div> : null}
                    <StepDetail step={step} dev={dev} hideError={!skipped && step === failStep} onHoverNode={onHoverNode} onFocusNode={onFocusNode} />
                </div>)}
                {failStep ? <RetryBar step={failStep} error={failStep.error ? stepMeta(failStep).error : ""} skipped={skipped} onSkip={skip} onRetryStep={onRetryStep} /> : null}
            </div>
        </TraceCollapsibleContent>
    </TraceCollapsible>;
}

function TerminalRow({ item, open, onToggle, dev, onHoverNode, onFocusNode, onRetryStep }: { item: Extract<TraceItem, { kind: "terminal" }>; open: boolean; onToggle: (open: boolean) => void; dev: boolean; onHoverNode?: (id: string | null) => void; onFocusNode?: (id: string) => void; onRetryStep?: (step: ToolStep, mode: StepRetryMode) => void }) {
    const step = item.step;
    const failed = step.state === "error";
    const running = step.state === "run";
    const meta = stepMeta(step);
    const label = actionTitle("运行", failed ? "error" : running ? "run" : "done");
    const nodeId = nodeIdOf(step);
    const [skipped, setSkipped] = useState(() => skippedKeys.has(keyOf(step)));
    const skip = () => { skippedKeys.add(keyOf(step)); setSkipped(true); };
    return <TraceCollapsible className="ap2-trc-row ap2-trc-term ap-pol-row" open={open} onOpenChange={onToggle}>
        <TraceCollapsibleTrigger className="ap2-trc-trigger"
            onPointerEnter={() => nodeId && onHoverNode?.(nodeId)} onPointerLeave={() => onHoverNode?.(null)}>
            <TraceLine status={failed ? "error" : running ? "running" : undefined}>
                <TraceIcon>{running ? <Spinner size="sm" /> : <Icon name="code" size="xs" />}</TraceIcon>
                <TraceTitle className={running ? "ap-pol-shimmer" : undefined}>{skipped ? "已跳过运行" : label}</TraceTitle>
                <TraceDescription>{[secsText(step), failed ? stateText(step) : ""].filter(Boolean).join(" · ")}</TraceDescription>
            </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
            <div className="ap2-trc-termbody">
                {meta.command ? <Code title="命令" body={meta.command} /> : null}
                {meta.output ? <Code title="输出" body={meta.output} tone={failed ? "error" : "default"} /> : null}
                {failed && skipped ? <div className="ap2-trc-err" data-trace-error>{meta.error || "命令执行失败"}</div> : null}
                {!failed && !meta.output ? <div className="ap2-trc-empty">没有输出</div> : null}
                {failed ? <RetryBar step={step} error={meta.error || "命令执行失败"} skipped={skipped} onSkip={skip} onRetryStep={onRetryStep} /> : null}
                {dev ? <StepDetail step={step} dev hideError={failed} hideIO onHoverNode={onHoverNode} onFocusNode={onFocusNode} /> : null}
            </div>
        </TraceCollapsibleContent>
    </TraceCollapsible>;
}

/* ── 本地「跳过」状态：只改界面，不通知服务端（第三轮第 8 条的近似方案） ────── */
const skippedKeys = new Set<string>();
const keyOf = (step: ToolStep): string => String(step.callId || step.tool || step.label || "") + ":" + String(step.label || "");

const FOLD_KEEP = 5;

export function AgentTraceV2({ m, onRetryStep, onHoverNode, onFocusNode }: Props) {
    const view = useFrameView(m);
    const steps = view.tools || [];
    const live = !!view.think?.live || !!view.streaming || steps.some((step) => step.state === "run");
    const sig = viewSig(view);
    const items = useMemo(() => traceOf(view.id) ?? fallbackTrace(view as unknown as AgentMsg), [view.id, sig]);
    const dev = useSyncExternalStore(subscribeDevDetails, devDetails, devDetails);
    const [rows, setRows] = useState<Record<string, boolean>>({});
    const [chainOpen, setChainOpen] = useState(false);
    const [foldOpen, setFoldOpen] = useState(false);
    const chainTouched = useRef(false);
    const wasLive = useRef(live);
    const now = useTick(live);
    const liveStarted = useRef(now);
    const rowStarted = useRef(new Map<string, number>());

    const hasFailed = steps.some((step) => step.state === "error");
    useEffect(() => {
        if (live && !wasLive.current) liveStarted.current = performance.now();
        if (!live && wasLive.current && !chainTouched.current) setChainOpen(false);   // 思考完立刻收起，不加延迟
        wasLive.current = live;
    }, [live]);
    // 有失败步骤：收尾后直接把 Chain 展开，三个重试出口要一眼能看到（用户手动收过就不再强开）
    useEffect(() => {
        if (!live && hasFailed && !chainTouched.current) setChainOpen(true);
    }, [live, hasFailed]);

    const startedAtOf = useCallback((key: string): number => {
        const map = rowStarted.current;
        const hit = map.get(key);
        if (hit) return hit;
        const start = performance.now();
        map.set(key, start);
        return start;
    }, []);

    const total = steps.length;
    const secs = Number(view.took) || Number(view.think?.secs) || 0;
    const rowFor = (item: TraceItem, index: number) => {
        const key = item.key + ":" + index;
        const user = rows[key];
        if (item.kind === "reason") {
            const open = user ?? !!item.live;
            return <ReasonRow key={key} item={item} open={open} dev={dev} now={now}
                startedAt={startedAtOf(key)}
                secsFallback={Number(view.think?.secs) || 0}
                onToggle={(value) => setRows((cur) => ({ ...cur, [key]: value }))} />;
        }
        if (item.kind === "terminal") {
            const wait = item.step.state === "wait";
            if (wait) return <ToolRow key={key} item={{ kind: "tool", key: item.key, steps: [item.step] }} open={user ?? false} dev={dev} live={live} now={now} startedAt={startedAtOf(key)} onRetryStep={onRetryStep} onHoverNode={onHoverNode} onFocusNode={onFocusNode} onToggle={(value) => setRows((cur) => ({ ...cur, [key]: value }))} />;
            const open = user ?? (item.step.state === "error" || dev);
            return <TerminalRow key={key} item={item} open={open} dev={dev} onHoverNode={onHoverNode} onFocusNode={onFocusNode} onRetryStep={onRetryStep} onToggle={(value) => setRows((cur) => ({ ...cur, [key]: value }))} />;
        }
        const failed = item.steps.some((step) => step.state === "error");
        const open = user ?? (failed || dev);
        return <ToolRow key={key} item={item} open={open} dev={dev} live={live} now={now} startedAt={startedAtOf(key)} onRetryStep={onRetryStep} onHoverNode={onHoverNode} onFocusNode={onFocusNode} onToggle={(value) => setRows((cur) => ({ ...cur, [key]: value }))} />;
    };

    if (!items.length) {
        if (!live) return null;
        return <Trace className="ap2-trc ap2-trc-live ap-pol-trace" data-trace-live>
            <div className="ap2-trc-row ap-pol-status">
                <TraceLine status="running" className="ap2-trc-trigger ap2-trc-wait">
                    <TraceIcon><Spinner size="sm" /></TraceIcon>
                    <TraceTitle className="ap-pol-shimmer">思考中</TraceTitle>
                    <span className="ap-pol-skel" aria-hidden="true" data-pol-skeleton />
                    <TraceDescription className="ap-pol-timer">{liveSecsText((now - liveStarted.current) / 1000)}</TraceDescription>
                </TraceLine>
            </div>
        </Trace>;
    }

    if (live) {
        // 运行中超过 5 个工具步骤：前面的收成一行「前面 N 步」（思考行不折，推理一直看得见）
        const toolIndexes = items.map((item, index) => item.kind === "reason" ? -1 : index).filter((index) => index >= 0);
        const folded = toolIndexes.length > FOLD_KEEP ? new Set(toolIndexes.slice(0, toolIndexes.length - FOLD_KEEP)) : new Set<number>();
        const hidden = [...folded].length;
        // 还没有任何一段推理（只有工具步骤 / 刚发出请求）：顶部先给「思考中 + 标题位 skeleton」
        const hasLiveReason = items.some((item) => item.kind === "reason" && !!item.live);
        return <Trace className="ap2-trc ap2-trc-live ap-pol-trace" data-trace-live>
            {hasLiveReason ? null : <div className="ap2-trc-row ap-pol-status">
                <TraceLine status="running" className="ap2-trc-trigger ap2-trc-wait">
                    <TraceIcon><Spinner size="sm" /></TraceIcon>
                    <TraceTitle className="ap-pol-shimmer">思考中</TraceTitle>
                    <span className="ap-pol-skel" aria-hidden="true" data-pol-skeleton />
                    <TraceDescription className="ap-pol-timer">{liveSecsText((now - liveStarted.current) / 1000)}</TraceDescription>
                </TraceLine>
            </div>}
            {hidden ? <button className="ap-pol-fold" type="button" aria-expanded={foldOpen} data-step-fold onClick={() => setFoldOpen((value) => !value)}>
                <Icon name="history" size="xs" />
                <span>前面 {hidden} 步</span>
                <span className="ap-pol-fold-hint">{foldOpen ? "收起" : "展开"}</span>
                <span className="ap-pol-fold-caret"><Icon name="right" size="xs" /></span>
            </button> : null}
            {items.map((item, index) => (folded.has(index) && !foldOpen) ? null : rowFor(item, index))}
        </Trace>;
    }

    if (!items.length) return null;
    const summary = "已处理 " + (secs >= 0.5 ? formatSecs(secs) : "一会儿") + (total ? " · " + total + " 步" : "");
    return <Trace className="ap2-trc is-done ap-pol-trace" data-trace>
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
