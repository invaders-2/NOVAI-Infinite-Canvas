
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
import { BeatAvatar } from "../canvas-next/ui/BeatAvatar";
import { useSmoothText } from "./smoothText";
import { CodeBlock, CodeBlockActions, CodeBlockContent, CodeBlockCopyButton, CodeBlockHeader, CodeBlockTitle } from "./thinking/code-block";
import { Trace, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceDescription, TraceIcon, TraceLine, TraceTitle } from "./thinking/trace";
import { devDetails, fallbackTrace, formatSecs, redactText, stepMeta, stepTitle, subscribeDevDetails, traceOf, type TraceItem } from "./thinking/traceData";

export type StepRetryMode = "same" | "model";

/* 定稿（助手消息区-定稿整合）里的行内图标：14px、描边 1.7，路径和定稿页一字不差，深浅色都走 currentColor */
const P_ICON = {
    spin: '<path d="M21 12a9 9 0 1 1-6.219-8.56"/>',
    think: '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/>',
    eye: '<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',
    plus: '<path d="M5 12h14M12 5v14"/>',
    image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>',
    video: '<rect x="2" y="6" width="14" height="12" rx="2"/><path d="m16 10 6-3v10l-6-3"/>',
    code: '<path d="m4 17 6-6-6-6"/><path d="M12 19h8"/>',
    alert: '<circle cx="12" cy="12" r="9"/><path d="M12 8v4M12 16h.01"/>',
    chev: '<path d="m9 18 6-6-6-6"/>',
    scan: '<path d="M18 6 7 17l-5-5"/><path d="m22 10-7.5 7.5L13 16"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    cursor: '<path d="m4 4 7 17 2-7 7-2z"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
    list: '<path d="M8 6h13M8 12h13M8 18h13"/><path d="M3 6h.01M3 12h.01M3 18h.01"/>',
    book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5z"/>',
    brain: '<path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/><path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"/>',
    flag: '<path d="M4 22V4a1 1 0 0 1 1-1h12l-2 5 2 5H5"/>',
    copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
    redo: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
} as const;
export type ProtoIconName = keyof typeof P_ICON;
/** 定稿图标；small = 12px（徽标、箭头、操作条），默认 14px */
export function ProtoIcon({ name, small, spin, className }: { name: ProtoIconName; small?: boolean; spin?: boolean; className?: string }) {
    return <svg className={"ap2-pi" + (small ? " is-s" : "") + (spin ? " is-spin" : "") + (className ? " " + className : "")} viewBox="0 0 24 24" aria-hidden="true" dangerouslySetInnerHTML={{ __html: P_ICON[name] }} />;
}
const Spin = () => <ProtoIcon name="spin" spin />;
/** 思考中的图标：用 NOVAI 自己的助手头像（黑盘双眼）的 thinking 状态，代替转圈（用户 11-29 选 G 方案） */
const ThinkOrb = () => <BeatAvatar size={16} state="thinking" followPointer={false} glow={0.55} className="ap-pol-orb" />;
/** 定稿里有的图标用定稿路径，没有的（搜索 / 修改 / 跳过 / 反思）回落到项目 Icon */
function Glyph({ name }: { name: string }) {
    return name in P_ICON ? <ProtoIcon name={name as ProtoIconName} /> : <Icon name={name as Parameters<typeof Icon>[0]["name"]} size="xs" />;
}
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
    return [pick("节点"), pick("尺寸"), pick("数量") ? pick("数量") + " 张" : ""].filter(Boolean).join(" · ");
};
/** 右侧小徽标：用时（38s）；模型等参数进展开区 */
const secsBadge = (step: ToolStep): string => { const n = Number(step.secs); return n >= 0.05 ? (n >= 10 ? Math.round(n) : Math.round(n * 10) / 10) + "s" : ""; };
/** 操作行图标按类型：查看 / 创建 / 生成图或视频 / 检查 / 搜索 / 修改，认不出的用对勾 */
function kindIcon(step: ToolStep): string {
    const text = String(step.label || "") + " " + String(step.tool || "");
    if (/视频|video/i.test(text)) return "video";
    if (/搜索|search/i.test(text)) return "search";
    if (/检查|审查|核对|check|review|verify/i.test(text)) return "scan";
    if (/查看|读取|读|看|get_|read|list|inspect|query/i.test(text)) return "eye";
    if (/创建|新建|添加|放上|create|add_|new/i.test(text)) return "plus";
    if (/生成|重做|出图|图片|image|generate/i.test(text)) return "image";
    if (/改|更新|修改|编辑|update|edit|set_/i.test(text)) return "pencil";
    return "check";
}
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
            <ProtoIcon name="cursor" small /><span>定位到画布节点</span>
        </button> : null}
        {meta.rows.length ? <dl className="ap2-trc-meta">
            {meta.rows.map(([label, value]) => <div className="ap2-trc-metarow" key={label}><dt>{label}</dt><dd title={value}>{value}</dd></div>)}
        </dl> : null}
        {meta.thumb ? <div className="ap2-trc-thumb"
            onPointerEnter={() => nodeId && onHoverNode?.(nodeId)} onPointerLeave={() => onHoverNode?.(null)}
            onClick={() => nodeId && onFocusNode?.(nodeId)}>
            <ThumbImg src={meta.thumb} width={84} fallback={<Icon name="image" size="s" />} />
        </div> : null}
        {/* MCP 工具（mcp:novai/…）不是用户跑的命令，不出「命令」框 */}
        {!hideIO && meta.command && !/^mcp:/i.test(String(meta.command).trim()) ? <Code title="命令" body={realCommand(meta.command)} /> : null}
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
        <ProtoIcon name="alert" small className="ap-pol-retry-ic" />
        <div className="ap-pol-retry-main">
            <b className="ap-pol-retry-why" data-step-error data-trace-error>{reason || (step.error ? "这一步失败了" : "这一步没有完成")}</b>
            <span className="ap-pol-retry-how">这一步停下了，选一个继续。</span>
            <span className="ap-pol-retry-acts">
                <button className="ap-pol-rbtn is-key" type="button" data-retry="same" onClick={() => onRetryStep?.(step, "same")} disabled={!onRetryStep}>重试这一步</button>
                <button className="ap-pol-rbtn" type="button" data-retry="model" onClick={() => onRetryStep?.(step, "model")} disabled={!onRetryStep}>换模型重试</button>
                <button className="ap-pol-rbtn" type="button" data-retry="skip" onClick={onSkip}>跳过</button>
            </span>
        </div>
    </div>;
}

/** 思考行：运行中先「思考中 + 标题位 skeleton」，标题一到立刻换成标题；正文按块淡入；完成后只留摘要 */
function ReasonRow({ item, open, onToggle, dev, now, startedAt, secsFallback }: { item: Extract<TraceItem, { kind: "reason" }>; open: boolean; onToggle: (open: boolean) => void; dev: boolean; now: number; startedAt: number; secsFallback: number }) {
    const ref = useRef<HTMLDivElement>(null);
    const live = !!item.live;
    const rawBody = String(item.body || "");
    // 思考展开的文字也逐字平滑追赶（和回复正文同一套）；标题、摘要仍按完整原文算
    const { shown: bodyShown, typing: bodyTyping } = useSmoothText(rawBody, live);
    const body = rawBody;
    const secs = live ? Math.max(Number(item.secs) || 0, (now - startedAt) / 1000) : Number(item.secs) || secsFallback || 0;
    const title = item.title || (item.reflect ? "反思" : "");
    useEffect(() => { const el = ref.current; if (el) el.scrollTop = el.scrollHeight; }, [bodyShown]);
    // 没有摘要标题时标题位就是「思考中」，右侧只放秒数，避免「思考中 思考中 · 2.9 秒」
    // 定稿：标题「想了 N 秒」，后面灰字是摘要标题；有摘要正文就能点开看（原始推理原文仍只在开发者详情）
    const settledTitle = item.title || firstSentence(body);
    const thoughtSecs = "想了 " + (secs >= 0.5 ? formatSecs(secs) : "一下");
    const settled = thoughtSecs;
    const expandable = live || dev || !!body;
    // 定稿：运行中 = 转圈 +（标题 或「思考中」+ 标题位骨架条）+ 右侧计时；做完 = 星形 +「想了 N 秒」+ 灰字摘要标题
    const line = <TraceLine status={live ? "running" : item.reflect ? "pending" : undefined}>
        <TraceIcon>{live ? <ThinkOrb /> : item.reflect ? <Icon name="history" size="xs" /> : <ProtoIcon name="think" />}</TraceIcon>
        <TraceTitle className={live ? "ap-pol-shimmer is-slow" : undefined}>{live ? (title || "思考中") : settled}</TraceTitle>
        <TraceDescription>{live ? null : settledTitle}</TraceDescription>
        {live ? <span className="ap-pol-timer ap2-trc-timer">{liveSecsText(secs)}</span> : null}
    </TraceLine>;
    if (!expandable) return <div className="ap2-trc-row ap2-trc-reason ap-pol-row" data-pol-settled data-trace-reason-row>
        <div className="ap2-trc-trigger ap-pol-nocaret">{line}</div>
    </div>;
    return <TraceCollapsible className="ap2-trc-row ap2-trc-reason ap-pol-row" open={open} onOpenChange={onToggle}>
        <TraceCollapsibleTrigger className="ap2-trc-trigger">{line}</TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
            <div className={live ? "ap2-trc-rsn is-live" : "ap2-trc-rsn"} ref={ref} data-trace-reason aria-live={live ? "polite" : undefined}>
                {body ? <span data-typing={bodyTyping ? "1" : undefined}>{bodyShown}</span> : (live ? "…" : "这次没有返回推理内容。")}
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
    // 定稿：失败行标题写「动词 + 失败」（生成失败 / 读取失败），原因和处理放在下面一个块里
    const failTitle = (t: string) => (/^[\u4e00-\u9fa5]{2}/.test(t) ? t.slice(0, 2) : t) + "失败";
    const title = skipped ? "已跳过 · " + stepTitle(first) : failed ? failTitle(stepTitle(first).replace(/^已/, "")) : actionTitle(stepTitle(first), state);
    const desc = meta;
    const timer = running && live ? liveSecsText(Math.max((now - startedAt) / 1000, Number(first.secs) || 0)) : "";
    const badge = count > 1 ? "×" + count : failed || running ? "" : secsBadge(first);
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
                <TraceIcon>{running ? <Spin /> : <Glyph name={failed ? "alert" : first.state === "skip" || skipped ? "right" : kindIcon(first)} />}</TraceIcon>
                <TraceTitle title={first.label || undefined} className={running ? "ap-pol-shimmer" : undefined}>{title}</TraceTitle>
                <TraceDescription>{desc}</TraceDescription>
                {timer ? <span className="ap-pol-timer ap2-trc-timer">{timer}</span> : null}
                {badge ? <span className="ap2-trc-badge">{badge}</span> : null}
            </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
            <div className="ap2-trc-steps">
                {item.steps.map((step, index) => <div className="ap2-trc-step" key={(step.callId || "") + index}>
                    {count > 1 ? <div className="ap2-trc-subhd"><span>{stepTitle(step)}</span><span>{[stateText(step), secsText(step)].filter(Boolean).join(" · ")}</span></div> : null}
                    {/* 失败的单步：展开区只放失败块（定稿），参数在开发者详情里看 */}
                    {failStep && !skipped && count === 1 && !dev ? null : <StepDetail step={step} dev={dev} hideError={!skipped && step === failStep} onHoverNode={onHoverNode} onFocusNode={onFocusNode} />}
                </div>)}
                {failStep ? <RetryBar step={failStep} error={failReason(failStep)} skipped={skipped} onSkip={skip} onRetryStep={onRetryStep} /> : null}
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
                <TraceIcon>{running ? <Spin /> : <ProtoIcon name={failed ? "alert" : "code"} />}</TraceIcon>
                <TraceTitle className={running ? "ap-pol-shimmer" : undefined}>{skipped ? "已跳过运行" : label}</TraceTitle>
                <TraceDescription title={realCommand(meta.command)}>{realCommand(meta.command)}</TraceDescription>
                {!failed && !running && secsBadge(step) ? <span className="ap2-trc-badge">{secsBadge(step)}</span> : null}
            </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
            <div className="ap2-trc-termbody">
                {meta.command ? <Code title="命令" body={realCommand(meta.command)} /> : null}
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

/** 真实命令：去掉 shell 外壳（/bin/zsh -lc '…'、bash -lc、sh -c）和提示符，只留用户关心的那条命令 */
function realCommand(raw: unknown): string {
    let cmd = String(raw || "").trim().replace(/^\$\s*/, "");
    const m = cmd.match(/^(?:\/(?:usr\/)?bin\/)?(?:zsh|bash|sh)\s+-l?c\s+([\s\S]+)$/);
    if (m) cmd = m[1].trim().replace(/^(['"])([\s\S]*)\1$/, "$2");
    return cmd;
}
/** 失败原因：step.error 没给就从结果里找 error / message，再不行才用兜底文案 */
function failReason(step: ToolStep): string {
    if (step.error) return String(stepMeta(step).error || step.error);
    const r = step.result as Record<string, unknown> | null | undefined;
    const pick = r && typeof r === "object" ? (r.error ?? r.message ?? r.detail) : null;
    const text = typeof pick === "string" ? pick : pick && typeof pick === "object" ? String((pick as Record<string, unknown>).message || "") : "";
    return text.trim().slice(0, 200);
}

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
                    <TraceIcon><ThinkOrb /></TraceIcon>
                    <TraceTitle className="ap-pol-shimmer is-slow">思考中</TraceTitle>
                    <span className="ap-pol-timer ap2-trc-timer">{liveSecsText((now - liveStarted.current) / 1000)}</span>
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
        const stepRunning = steps.some((step) => step.state === "run");
        const foldedTitles = [...new Set([...folded].map((index) => { const item = items[index]; return item.kind === "tool" ? stepTitle(item.steps[0]) : item.kind === "terminal" ? "运行命令" : ""; }).filter(Boolean))].slice(0, 4).join("、");
        return <Trace className="ap2-trc ap2-trc-live ap-pol-trace" data-trace-live>
            {hidden ? <button className="ap-pol-fold" type="button" aria-expanded={foldOpen} data-step-fold onClick={() => setFoldOpen((value) => !value)}>
                <ProtoIcon name="list" />
                <span className="ap-pol-fold-t">前面 {hidden} 步</span>
                {foldedTitles ? <span className="ap-pol-fold-d">{foldedTitles}</span> : null}
                <span className="ap-pol-fold-caret"><ProtoIcon name="chev" small /></span>
            </button> : null}
            {items.map((item, index) => (folded.has(index) && !foldOpen) ? null : rowFor(item, index))}
            {hasLiveReason || stepRunning ? null : <div className="ap2-trc-row ap-pol-status">
                <TraceLine status="running" className="ap2-trc-trigger ap2-trc-wait">
                    <TraceIcon><ThinkOrb /></TraceIcon>
                    <TraceTitle className="ap-pol-shimmer is-slow">思考中</TraceTitle>
                    <span className="ap-pol-timer ap2-trc-timer">{liveSecsText((now - liveStarted.current) / 1000)}</span>
                </TraceLine>
            </div>}
        </Trace>;
    }

    if (!items.length) return null;
    // 中断的一轮：不收成「已处理」，步骤平铺，下面紧跟「已中断」行（定稿：中断）
    const vm = view as unknown as AgentMsg;
    const stoppedRun = !!vm.stopped || ["STOPPED", "CANCELLED"].includes(String(vm.task?.status || ""));
    // 任务还在跑（多 agent 主控在等工人）：同样平铺，不收成「已处理」
    const taskActive = ["RUNNING", "PENDING", "QUEUED", "WAITING"].includes(String(vm.task?.status || "").toUpperCase());
    if (stoppedRun || taskActive) return <Trace className="ap2-trc ap2-trc-stopped ap-pol-trace" data-trace-stopped>
        {items.map((item, index) => (stoppedRun && item.kind === "tool" && item.steps.every((step) => step.state === "wait")) ? null : rowFor(item, index))}
    </Trace>;
    const summary = "已处理 " + (secs >= 0.5 ? formatSecs(secs) : "一会儿") + (total ? " · " + total + " 步" : "");
    return <Trace className="ap2-trc is-done ap-pol-trace" data-trace>
        <TraceCollapsible className="ap2-trc-chain" open={chainOpen} onOpenChange={(value) => { chainTouched.current = true; setChainOpen(value); }}>
            <TraceCollapsibleTrigger className="ap2-trc-trigger ap2-trc-chainhd" data-trace-chain>
                <TraceLine>
                    <TraceIcon className="ap2-trc-chainchev"><ProtoIcon name="chev" small /></TraceIcon>
                    <TraceTitle>{summary}</TraceTitle>
                </TraceLine>
            </TraceCollapsibleTrigger>
            <TraceCollapsibleContent>{items.map(rowFor)}</TraceCollapsibleContent>
        </TraceCollapsible>
    </Trace>;
}
