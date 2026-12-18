/**
 * Suno 高级参数面板（caps.suno_controls 才显示）。按参考图重做：分组标题 + 行式控件；
 * 权重滑块按参考图带上 0–1、数值输入框和 × 清除；交互/动效仍用 NOVAI 的 param-pop。
 */
import type { CanvasNode } from "../../react-canvas/reactCanvasStore";
import { genOf, type AudioParams, type ModelSpec } from "../model";
import { useCtl, useS } from "./ctx";

type Props = { node: CanvasNode; model: ModelSpec; disabled?: boolean };

const VARIETY: Array<[string, string]> = [
    ["off", "关闭"], ["normal", "普通"], ["high", "高"], ["extra", "更高"], ["max", "最高"],
];
const GENDERS: Array<[string, string]> = [["Male", "男声"], ["Female", "女声"]];
const LYRIC: Array<[string, string]> = [["auto", "自适应"], ["custom", "自定义"], ["instrumental", "纯音乐"]];

function WeightRow({ label, hint, value, onChange, disabled }: {
    label: string; hint: string; value?: number; disabled?: boolean;
    onChange: (value: number | undefined) => void;
}) {
    const n = typeof value === "number" ? value : 0.5;
    return <div className="suno-wrow" data-suno-weight>
        <div className="suno-wlabel"><span>{label}</span><span className="d">{hint}</span></div>
        <div className="suno-wline">
            <span className="suno-wbound">0</span>
            <input type="range" className="suno-range" min={0} max={1} step={0.05} value={n} disabled={disabled}
                aria-label={label} onChange={(e) => onChange(Number(e.target.value))} onKeyDown={(e) => e.stopPropagation()} />
            <span className="suno-wbound">1</span>
            <input className="suno-wnum" type="number" min={0} max={1} step={0.05}
                value={typeof value === "number" ? String(value) : ""} placeholder="默认" aria-label={label + "数值"} disabled={disabled}
                onChange={(e) => { const raw = e.target.value.trim(); if (!raw) { onChange(undefined); return; } const v = Number(raw); if (Number.isFinite(v)) onChange(Math.min(1, Math.max(0, v))); }}
                onKeyDown={(e) => e.stopPropagation()} />
            <button type="button" className="suno-wclear" aria-label={"清除" + label} title="恢复默认"
                disabled={disabled || typeof value !== "number"} onClick={() => onChange(undefined)}>×</button>
        </div>
    </div>;
}

export function AudioSunoPanel({ node, model, disabled = false }: Props) {
    const store = useCtl().store;
    const live = useS((s) => s.doc.nodes.find((x) => x.id === node.id)) || node;
    const p = genOf(live).params as AudioParams;
    const set = (patch: Partial<AudioParams>) => store.patchGen(node.id, (g) => ({ params: { ...(g.params as AudioParams), ...patch } }));
    return <div className="suno-adv" data-suno-panel>
        <div className="suno-head"><span className="n">Suno 参数</span><span className="d">{model.name} · 留空走默认</span></div>

        <div className="suno-h">歌词</div>
        <div className="seg" data-suno-lyrics>
            {LYRIC.map(([value, label]) => <button key={value} type="button" className={(p.lyricMode || "auto") === value ? "on" : ""} disabled={disabled}
                onClick={() => set({ lyricMode: value as AudioParams["lyricMode"] })}>{label}</button>)}
        </div>

        <div className="draft-mode" data-p="smax" data-on={p.maxMode ? "" : undefined}
            onClick={() => { if (!disabled) set({ maxMode: p.maxMode !== true }); }}>
            <span className="tx"><span className="t">Max 模式</span><span className="d">2 倍计价（上游要求自定义歌词才生效）</span></span>
            <button type="button" className={"sw" + (p.maxMode ? " on" : "")} role="switch" aria-checked={p.maxMode === true} aria-label="Max 模式" disabled={disabled}
                onClick={(event) => { event.stopPropagation(); set({ maxMode: p.maxMode !== true }); }} />
        </div>

        <div className="suno-h">风格变化</div>
        <div className="seg" data-suno-variety>
            {VARIETY.map(([value, label]) => <button key={value} type="button" className={p.variety === value ? "on" : ""} disabled={disabled}
                onClick={() => set({ variety: p.variety === value ? undefined : value })}>{label}</button>)}
        </div>

        <div className="suno-h">人声性别</div>
        <div className="seg" data-suno-gender>
            {GENDERS.map(([value, label]) => <button key={value} type="button" className={p.vocalGender === value ? "on" : ""} disabled={disabled}
                onClick={() => set({ vocalGender: p.vocalGender === value ? undefined : value })}>{label}</button>)}
        </div>

        <div className="suno-h">权重</div>
        <WeightRow label="风格权重" hint="越高越贴合 style 标签" value={p.styleWeight} disabled={disabled} onChange={(value) => set({ styleWeight: value })} />
        <WeightRow label="创意度" hint="越高越实验" value={p.weirdnessConstraint} disabled={disabled} onChange={(value) => set({ weirdnessConstraint: value })} />
        <WeightRow label="音频权重" hint="越高越贴参考音频" value={p.audioWeight} disabled={disabled} onChange={(value) => set({ audioWeight: value })} />

        <div className="suno-h">自动改写歌词</div>
        <div className="seg" data-suno-autolyrics>
            {([[undefined, "默认"], [true, "开"], [false, "关"]] as Array<[boolean | undefined, string]>).map(([value, label]) =>
                <button key={String(value)} type="button" className={p.autoLyrics === value ? "on" : ""} disabled={disabled}
                    onClick={() => set({ autoLyrics: value })}>{label}</button>)}
        </div>

        <details className="suno-more"><summary>更多</summary>
        <div className="suno-field"><span className="t">负面风格</span>
            <input className="suno-input" type="text" value={p.negativeTags || ""} disabled={disabled} placeholder="例如 metal, screaming" aria-label="负面风格"
                onChange={(e) => set({ negativeTags: e.target.value })} onKeyDown={(e) => e.stopPropagation()} /></div>
        <div className="suno-field"><span className="t">人设 ID</span>
            <input className="suno-input" type="text" value={p.personaId || ""} disabled={disabled} placeholder="可选，仅自定义歌词生效" aria-label="人设 ID"
                onChange={(e) => set({ personaId: e.target.value })} onKeyDown={(e) => e.stopPropagation()} /></div>
        <div className="suno-field"><span className="t">自定义模型 ID</span>
            <input className="suno-input" type="text" value={p.customModelId || ""} disabled={disabled} placeholder="UUID，填了就不再发 version" aria-label="自定义模型 ID"
                onChange={(e) => set({ customModelId: e.target.value })} onKeyDown={(e) => e.stopPropagation()} />
            <span className="d">与「版本」二选一：填了 custom_model_id，请求里不会带 version。</span></div>
        </details>
    </div>;
}
