/**
 * Suno 高级参数面板（caps.suno_controls 才显示）：
 * version 之外的新生成参数——Max 模式 / variety / vocal_gender / 三个权重 / negative_tags /
 * auto_lyrics / persona_id / custom_model_id。空值不发（后端默认值）；权重 0 是合法值。
 */
import type { CanvasNode } from "../../react-canvas/reactCanvasStore";
import { genOf, type AudioParams, type ModelSpec } from "../model";
import { useCtl, useS } from "./ctx";

type Props = { node: CanvasNode; model: ModelSpec; disabled?: boolean };

const VARIETY: Array<[string, string]> = [
    ["off", "关闭"], ["normal", "普通"], ["high", "高"], ["extra", "更高"], ["max", "最高"],
];
const GENDERS: Array<[string, string]> = [["Male", "男声"], ["Female", "女声"]];

function SunoWeight({ label, desc, value, onChange, disabled }: {
    label: string; desc: string; value?: number; disabled?: boolean;
    onChange: (value: number | undefined) => void;
}) {
    const number = typeof value === "number" ? value : 0.5;
    return <div className="suno-weight" data-suno-weight>
        <div className="suno-weight-head"><span>{label}</span><span className="tnum">{typeof value === "number" ? value.toFixed(2) : "默认"}</span></div>
        <input type="range" className="suno-range" min={0} max={1} step={0.05} value={number} disabled={disabled}
            aria-label={label} onChange={(e) => onChange(Number(e.target.value))} onKeyDown={(e) => e.stopPropagation()} />
        <div className="suno-weight-foot"><span className="d">{desc}</span>
            <button type="button" disabled={disabled || typeof value !== "number"} onClick={() => onChange(undefined)}>恢复默认</button></div>
    </div>;
}

export function AudioSunoPanel({ node, model, disabled = false }: Props) {
    const store = useCtl().store;
    const live = useS((s) => s.doc.nodes.find((x) => x.id === node.id)) || node;
    const p = genOf(live).params as AudioParams;
    const set = (patch: Partial<AudioParams>) => store.patchGen(node.id, (g) => ({ params: { ...(g.params as AudioParams), ...patch } }));
    return <div className="suno-adv" data-suno-panel>
        <div className="vset-model"><span className="n">Suno 参数</span><span className="d">{model.name}</span></div>
        <div className="draft-mode" data-p="smax" data-on={p.maxMode ? "" : undefined}
            onClick={() => { if (!disabled) set({ maxMode: p.maxMode !== true }); }}>
            <span className="tx"><span className="t">Max 模式</span><span className="d">2 倍计价（上游要求 custom=true 才生效）</span></span>
            <button type="button" className={"sw" + (p.maxMode ? " on" : "")} role="switch" aria-checked={p.maxMode === true} aria-label="Max 模式" disabled={disabled}
                onClick={(event) => { event.stopPropagation(); set({ maxMode: p.maxMode !== true }); }} />
        </div>
        <div className="mh">风格变化 variety</div>
        <div className="seg" data-suno-variety>
            {VARIETY.map(([value, label]) => <button key={value} type="button" className={p.variety === value ? "on" : ""} disabled={disabled}
                onClick={() => set({ variety: p.variety === value ? undefined : value })}>{label}</button>)}
        </div>
        <div className="mh">人声性别 vocal_gender</div>
        <div className="seg" data-suno-gender>
            {GENDERS.map(([value, label]) => <button key={value} type="button" className={p.vocalGender === value ? "on" : ""} disabled={disabled}
                onClick={() => set({ vocalGender: p.vocalGender === value ? undefined : value })}>{label}</button>)}
        </div>
        <SunoWeight label="风格权重 style_weight" desc="越高越贴合 style 标签，0–1" value={p.styleWeight} disabled={disabled}
            onChange={(value) => set({ styleWeight: value })} />
        <SunoWeight label="创意度 weirdness_constraint" desc="越高越实验，0–1" value={p.weirdnessConstraint} disabled={disabled}
            onChange={(value) => set({ weirdnessConstraint: value })} />
        <SunoWeight label="音频权重 audio_weight" desc="越高越贴参考音频，0–1" value={p.audioWeight} disabled={disabled}
            onChange={(value) => set({ audioWeight: value })} />
        <div className="mh">自动改写歌词 auto_lyrics</div>
        <div className="seg" data-suno-autolyrics>
            {([[undefined, "默认"], [true, "开"], [false, "关"]] as Array<[boolean | undefined, string]>).map(([value, label]) =>
                <button key={String(value)} type="button" className={p.autoLyrics === value ? "on" : ""} disabled={disabled}
                    onClick={() => set({ autoLyrics: value })}>{label}</button>)}
        </div>
        <div className="suno-field"><span className="t">负面风格 negative_tags</span>
            <input className="suno-input" type="text" value={p.negativeTags || ""} disabled={disabled} placeholder="例如 metal, screaming" aria-label="负面风格"
                onChange={(e) => set({ negativeTags: e.target.value })} onKeyDown={(e) => e.stopPropagation()} /></div>
        <div className="suno-field"><span className="t">人设 persona_id</span>
            <input className="suno-input" type="text" value={p.personaId || ""} disabled={disabled} placeholder="可选，仅 custom 模式生效" aria-label="人设 ID"
                onChange={(e) => set({ personaId: e.target.value })} onKeyDown={(e) => e.stopPropagation()} /></div>
        <div className="suno-field"><span className="t">自定义模型 custom_model_id</span>
            <input className="suno-input" type="text" value={p.customModelId || ""} disabled={disabled} placeholder="UUID，填了就不再发 version" aria-label="自定义模型 ID"
                onChange={(e) => set({ customModelId: e.target.value })} onKeyDown={(e) => e.stopPropagation()} />
            <span className="d">与「版本」二选一：填了 custom_model_id，请求里不会带 version。</span></div>
    </div>;
}
