import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { uid } from "../model";
import { detectScenes, detectSilence, mixToWav, transcribeSegments } from "../timelineAI";
import { fmtTC, MIN_LEN, place, speedOf, totalOf, trackOf, volOf, type Clip } from "../timelineModel";
import { mappedTime, mergedCuts, smartEdit, speechHints, type EditHint, type SpeechLine, type Span } from "../timelineSmart";
import { useCtl } from "./ctx";
import { Icon } from "./Icon";
import { resolveMediaUrl } from "./useAsset";

type Props = {
  mode: "rough" | "speech"; clips: Clip[]; selected: Set<string>; muted: boolean;
  onApply: (next: Clip[], cuts: Span[]) => void; onClose: () => void; onPreview: (h: Span) => void; onStop: () => void; playing: boolean; preview: React.ReactNode;
};

export function SmartCut({ mode, clips, selected, muted, onApply, onClose, onPreview, onStop, playing, preview }: Props) {
  const { store } = useCtl();
  const speech = mode === "speech";
  const [base] = useState(clips);
  const total = totalOf(base);
  const video = place(base, "video"), audio = place(base, "audio");
  const captions = place(base, "subtitle").map((p) => ({ start: p.start, end: p.end, text: p.clip.text || "" }));
  const [source, setSource] = useState<"video" | "audio">(!muted && video.some((p) => p.clip.mediaKind === "video" && volOf(p.clip)) ? "video" : "audio");
  const [gap, setGap] = useState(0.6);
  const [scenes, setScenes] = useState(!speech);
  const [duck, setDuck] = useState(false);
  const [active, setActive] = useState(-1);
  const [progress, setProgress] = useState("");
  const [message, setMessage] = useState("");
  const [review, setReview] = useState<EditHint[] | null>(null);
  const [skipped, setSkipped] = useState(new Set<number>());
  const [lines, setLines] = useState<SpeechLine[]>([]);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  const targets = (speech ? (source === "video" ? video : audio) : [...video, ...audio])
    .filter(({ clip: c }) => c.url && c.mediaKind !== "image" && (speech || !selected.size || selected.has(c.id)));
  const included = review?.filter((_, i) => !skipped.has(i)) || [];
  const cuts = mergedCuts(included);
  const after = mappedTime(total, cuts);
  const stale = base !== clips;
  const analyze = async () => {
    const controller = new AbortController();
    abort.current = controller;
    const signal = controller.signal;
    setMessage(""); setProgress("准备素材…"); setSkipped(new Set()); setLines([]);
    try {
      const hints: EditHint[] = [];
      const warnings = new Set<string>();
      let transcript = captions;
      if (speech && !captions.length) {
        const voice = base.filter((c) => trackOf(c) === source);
        const duration = totalOf(voice);
        if (duration > 650) throw new Error("口播音轨超过转写上限，请先分段生成字幕再使用字幕分析");
        setProgress("正在提取口播人声…");
        const wav = await mixToWav(voice, duration, (url) => resolveMediaUrl(store.backend, url));
        if (!wav) throw new Error("这条轨道没有可用的声音，请检查音源和静音状态");
        if (signal.aborted) return;
        setProgress("正在转写语句、停顿和重复内容…");
        const result = await transcribeSegments(wav, "zh", { duration, speech: true, signal });
        if (!result.ok || !result.segments.length) throw new Error(result.error || "没有识别到口播，请检查所选音源");
        transcript = result.segments.filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.start >= 0 && s.end <= duration + 0.01 && s.end > s.start && s.text?.trim());
        if (!transcript.length) throw new Error("转写未返回有效时间码");
        setLines(transcript);
      }
      if (speech) hints.push(...speechHints(transcript));
      for (const [i, p] of targets.entries()) {
        if (signal.aborted) return;
        const c = p.clip, k = speedOf(c);
        setProgress(`正在分析 ${i + 1} / ${targets.length} · ${c.title || "素材"}`);
        const url = await resolveMediaUrl(store.backend, c.url);
        const at = (v: number) => Math.round((p.start + (v - c.inPoint) / k) * 1000) / 1000;
        if (volOf(c) && !(muted && c.mediaKind === "video")) {
          const gaps = await detectSilence(url, c.inPoint, c.outPoint, { minLen: gap * k, pad: Math.min(0.14, gap / 4) * k });
          if (!gaps) warnings.add("部分素材无可解码音轨，已跳过停顿检测");
          else if (gaps.reduce((sum, [a, b]) => sum + (b - a) / k, 0) < p.end - p.start - MIN_LEN) {
            for (const [a, b] of gaps) if (at(b) - at(a) >= MIN_LEN) hints.push({ kind: "停顿", a: at(a), b: at(b), text: c.title || "静音" });
          } else warnings.add("已保留整段静音的素材");
        }
        if (scenes && c.mediaKind === "video" && !signal.aborted) {
          try {
            for (const t of await detectScenes(url, c.inPoint, c.outPoint, { signal }))
              hints.push({ kind: "分镜", a: at(t), b: at(t), text: c.title || "镜头切换", clipId: c.id });
          } catch { warnings.add("部分画面无法解码，已跳过分镜"); }
        }
      }
      if (signal.aborted) return;
      setReview(hints.sort((a, b) => a.a - b.a));
      setMessage([...warnings].join("。"));
    } catch (e) { if (!signal.aborted) setMessage(e instanceof Error ? e.message : "分析失败，请检查素材"); }
    finally { if (!signal.aborted) setProgress(""); }
  };
  const apply = () => {
    try {
      const subs = lines.map((s, order): Clip => ({ ...s, id: uid("sub"), type: "subtitle", mediaKind: "video", sourceNodeId: "", url: "", inPoint: 0, outPoint: 2, order }));
      const next = smartEdit([...base, ...subs], included, () => uid("clip"));
      if (!next.some((c) => c.type !== "subtitle")) throw new Error("至少保留一段素材");
      onApply(duck && source === "video" ? next.map((c) => trackOf(c) === "audio" ? { ...c, duck: 0.25 } : c) : next, cuts);
    } catch (e) { setMessage(e instanceof Error ? e.message : "无法应用建议"); }
  };
  const canDuck = speech && source === "video" && audio.length > 0;
  const groups = [...new Set(review?.map((h) => h.kind))];
  return createPortal(<div className="modal-bg tle-rt-bg" onPointerDown={(e) => e.stopPropagation()} onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Escape") onClose(); }}>
    <div className="modal tle-smart" role="dialog" aria-modal="true" aria-label={speech ? "口播自动处理" : "智能粗剪"} data-smart={mode}>
      <div className="mhd"><Icon name={speech ? "mic" : "scissors"} size="s" />{speech ? "口播自动处理" : "智能粗剪"}<span className="sp" /><button className="ib" autoFocus aria-label="关闭" onClick={onClose}><Icon name="x" size="s" /></button></div>
      {!review && !progress && <>
        {speech ? <>
          <div className="tle-smart-options">口播来源
            <select className="tle-sel" value={source} onChange={(e) => setSource(e.target.value as typeof source)}>
              <option value="video" disabled={muted || !video.length}>画面原声</option><option value="audio" disabled={!audio.length}>独立音频</option>
            </select>
          </div>
          <p>{captions.length ? "沿用已有字幕的时间和文字，在本地查找独立语气词和连续重复句。" : "将所选音轨送至服务端转写，生成字幕并查找独立语气词和连续重复句。请确认音源中包含口播。"}</p>
          {canDuck && <label><input type="checkbox" checked={duck} onChange={(e) => setDuck(e.target.checked)} />画面有声时将配乐压低至 25%</label>}
        </> : <>
          <p>{selected.size ? "只分析选中的主轨视频和音频" : "分析全部主轨视频和音频"}，共 {targets.length} 段。声音和画面均在本机分析。</p>
          <label><input type="checkbox" checked={scenes} onChange={(e) => setScenes(e.target.checked)} />检测镜头切换并拆分画面</label>
        </>}
        <div className="tle-smart-options">停顿阈值{[0.4, 0.6, 1].map((v) => <button key={v} className={"pill" + (gap === v ? " strong" : "")} aria-pressed={gap === v} onClick={() => setGap(v)}>{v} 秒</button>)}</div>
        {!targets.length && !(speech && captions.length) && <p>请添加或选中一段主轨视频或音频。</p>}
      </>}
      {progress && <p role="status">{progress}</p>}
      {review && <>
        <strong className="tnum">{fmtTC(total)} → {fmtTC(after)}　缩短 {(total - after).toFixed(2)} 秒{lines.length ? ` · 新增 ${lines.length} 条字幕` : ""}</strong>
        {groups.length ? <div className="tle-smart-options">{groups.map((kind) => {
          const ids = review.flatMap((h, i) => h.kind === kind ? [i] : []);
          const all = ids.every((i) => !skipped.has(i));
          return <button className={"pill" + (all ? " strong" : "")} key={kind} aria-pressed={all} onClick={() => {
            const next = new Set(skipped);
            for (const i of ids) if (all) next.add(i); else next.delete(i);
            setSkipped(next);
          }}>{kind} {ids.length}</button>;
        })}</div> : <p>未发现需要剪掉的停顿或语句。</p>}
        {active >= 0 && <div className="tle-smart-preview">
          {video.length ? preview : <Icon name="volume" size="s" />}
          <span className="tnum">{fmtTC(review[active].a)} – {fmtTC(review[active].b)}</span>
          <button className="pill" onClick={() => playing ? onStop() : onPreview(review[active])}>{playing ? "暂停" : "重播"}</button>
        </div>}
        <div className="tle-smart-list">{review.map((h, i) => <label key={i}>
          <input type="checkbox" checked={!skipped.has(i)} onChange={() => { const next = new Set(skipped); if (next.has(i)) next.delete(i); else next.add(i); setSkipped(next); }} />
          <button className="tle-tc tnum" title="试听原片及前后各 0.55 秒" onClick={(e) => { e.preventDefault(); setActive(i); onPreview(h); }}><Icon name="play" size="xs" />{fmtTC(h.a)}</button>
          <b>{h.kind}</b><span>{h.text}</span><small>{h.b > h.a ? "−" + (h.b - h.a).toFixed(2) + "s" : "切开"}</small>
        </label>)}</div>
      </>}
      <p>删除时间区间会同步裁剪各轨并移动字幕和标记。重叠区间只剪一次，可一次撤销。</p>
      {(stale || message) && <p role="alert">{stale ? "时间线已变化，请关闭后重新分析" : message}</p>}
      <div className="tle-smart-foot"><button className="pill" onClick={onClose}>取消</button>
        {review ? <button className="pill strong" data-smart-apply disabled={stale || after < MIN_LEN || (!included.length && !lines.length && !(canDuck && duck))} onClick={apply}>{included.length ? `应用所选（${included.length}）` : "应用处理"}</button>
          : <button className="pill strong" data-smart-run disabled={stale || !!progress || (!targets.length && !(speech && captions.length))} onClick={() => void analyze()}>{speech && !captions.length ? "转写并分析" : "开始分析"}</button>}
      </div>
    </div>
  </div>, document.querySelector(".cn-root") || document.body);
}
