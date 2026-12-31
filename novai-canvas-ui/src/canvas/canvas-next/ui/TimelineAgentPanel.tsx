/**
 * 剪辑器右侧内嵌对话式 Agent 面板（交互与布局对标 LibTV）：
 *   · 默认绑定当前时间剪辑器上下文（节点名、片段、时长、比例、帧率、字幕与选中片段）
 *   · 4 条快捷意图卡片（15s 预告片 / 古风整体包装 / 增强沉浸感转场与配乐 / 穿帮片段重拍）
 *   · 支持「自动」直接执行（可一键撤销）与「建议」落到建议轨审阅双模式
 *   · 复用 Shotpad 现有 /api/canvas-llm 接口，不引入额外外部依赖
 */
import { useEffect, useRef, useState } from "react";
import { COLOR_PRESETS, type ColorGrade } from "../timelineColor";
import { lenOf, normalize, place, totalOf, trackOf, TRANS_LABEL, type Clip, type TransKind } from "../timelineModel";
import { SUBTITLE_PRESETS, TEXT_PRESETS } from "../timelineStyles";
import { uid } from "../model";
import { Icon, type IconName } from "./Icon";

export type TimelineAgentAction =
  | { type: "trailer"; seconds?: number }
  | { type: "package"; style?: "ancient" | "cinema" | "vlog" | "ecom" }
  | { type: "transitions"; kind?: TransKind; transMs?: number }
  | { type: "color_preset"; presetId: string }
  | { type: "sub_preset"; presetId: string; bilingual?: boolean }
  | { type: "add_text"; presetId?: string; text: string; start?: number; end?: number }
  | { type: "set_ratio"; ratio: string }
  | { type: "set_fps"; fps: number }
  | { type: "open_smart"; mode: "rough" | "speech" }
  | { type: "open_retake" }
  | { type: "open_music" }
  | { type: "run_subs" }
  | { type: "run_smart_split" };

type Msg = {
  id: string;
  role: "user" | "assistant";
  text: string;
  actions?: TimelineAgentAction[];
  applied?: boolean;
};

type Props = {
  projectName: string;
  clips: Clip[];
  ratio: string;
  fps: number;
  selectedClip: Clip | null;
  onClose: () => void;
  onExecute: (actions: TimelineAgentAction[], mode: "auto" | "suggest", summary: string) => void;
  onOpenSmart: (mode: "rough" | "speech") => void;
  onOpenRetake: () => void;
  onOpenMusic: () => void;
  onRunSubs: () => void;
  onRunSmartSplit: () => void;
};

const QUICK_PROMPTS: Array<{ icon: IconName; label: string; prompt: string; fast?: TimelineAgentAction[] }> = [
  { icon: "video", label: "帮我剪一个 15s 的预告片", prompt: "帮我剪一个 15s 的预告片", fast: [{ type: "trailer", seconds: 15 }] },
  { icon: "palette", label: "给片子整体添加古风包装", prompt: "给片子整体添加古风包装", fast: [{ type: "package", style: "ancient" }] },
  { icon: "audio", label: "在适当的地方增加转场与配乐，提升沉浸感", prompt: "在适当的地方增加转场与配乐，提升沉浸感", fast: [{ type: "transitions", kind: "dissolve", transMs: 500 }, { type: "open_music" }] },
  { icon: "refresh", label: "这个片段穿帮了，帮我重新生成", prompt: "这个片段穿帮了，帮我重新生成", fast: [{ type: "open_retake" }] },
];

export function buildClipsForAgentActions(
  clips: Clip[],
  actions: TimelineAgentAction[],
): { clips: Clip[]; ratio?: string; fps?: number; subPreset?: string; bilingual?: boolean; labels: string[] } {
  let next = clips.map((c) => ({ ...c }));
  let ratio: string | undefined;
  let fps: number | undefined;
  let subPreset: string | undefined;
  let bilingual: boolean | undefined;
  const labels: string[] = [];

  for (const act of actions) {
    if (act.type === "trailer") {
      const target = Math.max(3, Number(act.seconds) || 15);
      const mains = place(next, "video");
      if (mains.length) {
        const per = Math.max(1.2, Math.round((target / mains.length) * 10) / 10);
        const byId = new Map<string, Clip>();
        for (const p of mains) {
          const c = p.clip;
          const dur = lenOf(c);
          if (dur > per) {
            byId.set(c.id, { ...c, outPoint: Math.round((c.inPoint + per * (Number(c.speed) || 1)) * 1000) / 1000 });
          }
        }
        next = next.map((c) => byId.get(c.id) || c);
        labels.push(`剪为约 ${target}s 预告片`);
      }
    } else if (act.type === "package") {
      const style = act.style || "ancient";
      const map = {
        ancient: { color: "korean-palace", sub: "ancient", text: "ancient-title", title: "序章 · 盛世流光" },
        cinema: { color: "hollywood-30s", sub: "cinema", text: "film-title", title: "A FILM BY SHOTPAD" },
        vlog: { color: "clear", sub: "vlog", text: "time-place", title: "今日记录" },
        ecom: { color: "vivid", sub: "ecom", text: "slogan", title: "限时精选 · 品质呈现" },
      }[style];
      const preset = COLOR_PRESETS.find((p) => p.id === map.color);
      const tot = Math.max(3, totalOf(next));
      if (preset) {
        next = next.filter((c) => c.type !== "color");
        next.push({
          id: uid("col"), sourceNodeId: "", url: "", mediaKind: "video",
          inPoint: 0, outPoint: tot, order: 9999, type: "color",
          title: preset.name, start: 0, end: tot, color: { ...preset.grade },
        });
      }
      const tp = TEXT_PRESETS.find((p) => p.id === map.text);
      if (tp) {
        // 避免与片头已有 0 秒标题文字叠字：整体包装时替换片头重叠标题
        next = next.filter((c) => !(c.type === "text" && Number(c.start || 0) < 0.2));
        next.push({
          id: uid("txt"), sourceNodeId: "", url: "", mediaKind: "video",
          inPoint: 0, outPoint: Math.min(3, tot), order: 9999, type: "text",
          text: map.title, start: 0, end: Math.min(3, tot),
          tf: { x: 0.5, y: 0.5, s: 1, o: 1, r: 0 }, ...tp.patch,
        });
      }
      subPreset = map.sub;
      labels.push(`${style === "ancient" ? "古风" : style === "cinema" ? "电影" : style === "ecom" ? "电商" : "Vlog"}整体包装`);
    } else if (act.type === "transitions") {
      const kind: TransKind = act.kind && act.kind in TRANS_LABEL ? act.kind : "dissolve";
      const ms = Math.max(100, Math.min(2000, Number(act.transMs) || 500));
      let seenMain = 0;
      next = next.map((c) => {
        if (trackOf(c) !== "video") return c;
        seenMain += 1;
        if (seenMain === 1) return c;
        return { ...c, trans: kind, transMs: ms };
      });
      labels.push(`全片添加「${TRANS_LABEL[kind]}」转场`);
    } else if (act.type === "color_preset") {
      const preset = COLOR_PRESETS.find((p) => p.id === act.presetId || p.name === act.presetId);
      if (preset) {
        const tot = Math.max(3, totalOf(next));
        next = next.filter((c) => c.type !== "color");
        next.push({
          id: uid("col"), sourceNodeId: "", url: "", mediaKind: "video",
          inPoint: 0, outPoint: tot, order: 9999, type: "color",
          title: preset.name, start: 0, end: tot, color: { ...preset.grade } as ColorGrade,
        });
        labels.push(`应用调色「${preset.name}」`);
      }
    } else if (act.type === "sub_preset") {
      const found = SUBTITLE_PRESETS.find((p) => p.id === act.presetId || p.label === act.presetId);
      if (found) subPreset = found.id;
      if (typeof act.bilingual === "boolean") bilingual = act.bilingual;
      labels.push(`更新字幕样式${found ? `「${found.label}」` : ""}`);
    } else if (act.type === "add_text" && act.text) {
      const tp = TEXT_PRESETS.find((p) => p.id === act.presetId) || TEXT_PRESETS[0];
      const s0 = Math.max(0, Number(act.start) || 0);
      const e0 = Math.max(s0 + 1, Number(act.end) || s0 + 3);
      next.push({
        id: uid("txt"), sourceNodeId: "", url: "", mediaKind: "video",
        inPoint: 0, outPoint: e0 - s0, order: 9999, type: "text",
        text: act.text, start: s0, end: e0,
        tf: { x: 0.5, y: 0.5, s: 1, o: 1, r: 0 }, ...tp.patch,
      });
      labels.push(`添加文字「${act.text.slice(0, 12)}」`);
    } else if (act.type === "set_ratio" && act.ratio) {
      ratio = act.ratio;
      labels.push(`画幅改为 ${act.ratio}`);
    } else if (act.type === "set_fps" && act.fps) {
      fps = act.fps;
      labels.push(`帧率改为 ${act.fps} fps`);
    }
  }

  return { clips: normalize(next), ratio, fps, subPreset, bilingual, labels };
}

export function TimelineAgentPanel({
  projectName, clips, ratio, fps, selectedClip,
  onClose, onExecute, onOpenSmart, onOpenRetake, onOpenMusic, onRunSubs, onRunSmartSplit,
}: Props) {
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [mode, setMode] = useState<"auto" | "suggest">("auto");
  const [busy, setBusy] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [msgs, busy]);

  const dispatchActions = (actions: TimelineAgentAction[], summary: string) => {
    const uiOnly: TimelineAgentAction[] = [];
    const editActs: TimelineAgentAction[] = [];
    for (const a of actions) {
      if (a.type === "open_smart") { onOpenSmart(a.mode); uiOnly.push(a); }
      else if (a.type === "open_retake") { onOpenRetake(); uiOnly.push(a); }
      else if (a.type === "open_music") { onOpenMusic(); uiOnly.push(a); }
      else if (a.type === "run_subs") { onRunSubs(); uiOnly.push(a); }
      else if (a.type === "run_smart_split") { onRunSmartSplit(); uiOnly.push(a); }
      else editActs.push(a);
    }
    if (editActs.length) onExecute(editActs, mode, summary);
  };

  const send = async (textOverride?: string, fastActions?: TimelineAgentAction[]) => {
    const text = (textOverride ?? input).trim();
    if (!text || busy) return;
    if (!textOverride) setInput("");
    const userMsg: Msg = { id: uid("m"), role: "user", text };
    setMsgs((prev) => [...prev, userMsg]);

    if (fastActions?.length) {
      dispatchActions(fastActions, text);
      setMsgs((prev) => [...prev, {
        id: uid("m"), role: "assistant",
        text: mode === "auto"
          ? `已为你执行「${text}」（可按 ⌘Z 随时撤销）。`
          : `已生成「${text}」建议卡，请在时间线建议轨上核对后点 ✓ 采纳。`,
        actions: fastActions, applied: true,
      }]);
      return;
    }

    setBusy(true);
    try {
      const ctxSummary = {
        projectName, ratio, fps,
        totalSeconds: Math.round(totalOf(clips) * 10) / 10,
        clipCount: clips.length,
        mainClips: place(clips, "video").map((p, i) => ({ index: i + 1, title: p.clip.title || `片段${i + 1}`, start: p.start, end: p.end, trans: p.clip.trans || "none" })),
        hasSubtitles: clips.some((c) => c.type === "subtitle"),
        selected: selectedClip ? { type: trackOf(selectedClip), title: selectedClip.title || selectedClip.text || selectedClip.id } : null,
      };
      const prompt = [
        `当前剪辑工程上下文：${JSON.stringify(ctxSummary)}`,
        `用户需求：${text}`,
        `请用简短中文回复（2-4 句），如果可以自动执行剪辑动作，请在回复末尾附一个 \`\`\`json 动作数组（可为空数组 []），支持的动作：`,
        `- {"type":"trailer","seconds":15}`,
        `- {"type":"package","style":"ancient"|"cinema"|"vlog"|"ecom"}`,
        `- {"type":"transitions","kind":"dissolve"|"fade"|"flash-white"|"zoom"|"wipe-left"|"wipe-right"|"curtain-h"|"circle-iris","transMs":500}`,
        `- {"type":"color_preset","presetId":"clear"|"film"|"wong-kar-wai"|"wes-anderson"|"midnight-blue"|"wheat-gold"|"classic-bw"}`,
        `- {"type":"sub_preset","presetId":"default"|"cinema"|"ancient"|"ecom"|"shortdrama"|"vlog","bilingual":false}`,
        `- {"type":"add_text","presetId":"film-title"|"ancient-title"|"slogan"|"chapter","text":"标题文字","start":0,"end":3}`,
        `- {"type":"set_ratio","ratio":"16:9"|"9:16"|"3:4"|"1:1"|"21:9"}`,
        `- {"type":"set_fps","fps":24|25|30|60}`,
        `- {"type":"open_smart","mode":"rough"|"speech"} | {"type":"open_retake"} | {"type":"open_music"} | {"type":"run_subs"} | {"type":"run_smart_split"}`,
      ].join("\n");

      const res = await fetch("/api/canvas-llm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt, system_prompt: "你是 Shotpad 时间剪辑器内置创作 Agent，给出简明剪辑建议并尽量附带可执行的 JSON 动作数组。" }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.detail || data?.error || `请求失败（${res.status}）`);
      const raw = String(data?.text || data?.content || data?.output || data?.choices?.[0]?.message?.content || "").trim();
      let actions: TimelineAgentAction[] = [];
      const m = raw.match(/```json\s*([\s\S]*?)```/i) || raw.match(/(\[[\s\S]*\])/);
      if (m) {
        try {
          const parsed = JSON.parse(m[1]);
          if (Array.isArray(parsed)) actions = parsed.filter((x) => x && typeof x.type === "string");
        } catch { /* ignore */ }
      }
      const cleanText = raw.replace(/```json[\s\S]*?```/gi, "").trim() || "已分析当前时间线并准备就绪。";
      if (actions.length) dispatchActions(actions, text.slice(0, 24));
      setMsgs((prev) => [...prev, { id: uid("m"), role: "assistant", text: cleanText, actions, applied: actions.length > 0 }]);
    } catch (err) {
      setMsgs((prev) => [...prev, { id: uid("m"), role: "assistant", text: "执行未完成：" + (err instanceof Error ? err.message : "请检查模型配置") }]);
    } finally {
      setBusy(false);
    }
  };

  return <aside className="tle-agent-drawer" data-tl-agent-drawer aria-label="剪辑创作 Agent" onPointerDown={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()}>
    <div className="tle-agent-head">
      <button type="button" className="tle-agent-new" onClick={() => setMsgs([])} title="开启新对话"><Icon name="plus" size="xs" /><span>新对话</span></button>
      <span className="grow" />
      <button type="button" className="ib tle-agent-close" aria-label="收起 Agent" title="收起 Agent" onClick={onClose}><Icon name="x" size="s" /></button>
    </div>

    <div className="tle-agent-body" ref={scrollRef}>
      {!msgs.length ? <div className="tle-agent-empty">
        <div className="tle-agent-orb" aria-hidden="true"><Icon name="sparkle" size="s" /></div>
        <div className="tle-agent-title">让创作助手辅助你的剪辑</div>
        <div className="tle-agent-prompts">
          {QUICK_PROMPTS.map((q) => <button key={q.label} type="button" className="tle-agent-prompt" data-agent-quick={q.label} onClick={() => void send(q.prompt, q.fast)}>
            <Icon name={q.icon} size="xs" />
            <span>{q.label}</span>
            <Icon name="right" size="xs" className="tle-agent-arrow" />
          </button>)}
        </div>
      </div> : <div className="tle-agent-msgs">
        {msgs.map((m) => <div key={m.id} className={"tle-agent-msg " + m.role}>
          <div className="tle-agent-bubble">{m.text}</div>
        </div>)}
        {busy ? <div className="tle-agent-msg assistant"><div className="tle-agent-bubble busy">正在分析时间线并规划剪辑…</div></div> : null}
      </div>}
    </div>

    <div className="tle-agent-foot">
      <div className="tle-agent-chips">
        <button type="button" className="pill" data-agent-chip="rough" onClick={() => onOpenSmart("rough")}><Icon name="scissors" size="xs" />智能粗剪</button>
        <button type="button" className="pill" data-agent-chip="speech" onClick={() => onOpenSmart("speech")}><Icon name="mic" size="xs" />口播处理</button>
        <button type="button" className="pill" data-agent-chip="subs" onClick={onRunSubs}><Icon name="text" size="xs" />自动字幕</button>
      </div>
      <div className="tle-agent-composer">
        <div className="tle-agent-ctx"><Icon name="video" size="xs" /><span>{projectName || "剪辑预览"}</span><span className="tle-dim tnum">{clips.length} 段</span></div>
        <textarea className="tle-agent-input" data-tl="agent-input" rows={2} value={input} placeholder="告诉我你想怎么剪？例如：加电影感调色和 16:9 双语字幕…"
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); }
          }} />
        <div className="tle-agent-bar">
          <select className="tle-sel tle-agent-mode" data-tl="agent-mode" aria-label="执行方式" value={mode} onChange={(e) => setMode(e.target.value as "auto" | "suggest")}>
            <option value="auto">自动</option>
            <option value="suggest">先落建议轨</option>
          </select>
          <span className="grow" />
          <button type="button" className="tle-agent-send" data-tl="agent-send" aria-label="发送剪辑指令" disabled={!input.trim() || busy} onClick={() => void send()}>
            <Icon name="up" size="s" />
          </button>
        </div>
      </div>
    </div>
  </aside>;
}
