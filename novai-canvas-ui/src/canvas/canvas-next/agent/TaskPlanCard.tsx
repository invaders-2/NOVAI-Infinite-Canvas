import { useEffect, useMemo, useState } from "react";
import type { AgentTaskPlan } from "../backend/types";
import type { ModelSpec } from "../model";
import { ratioDisplayLabel } from "../originalRatio";
import { Checkbox } from "@/components/hexta/checkbox";
import {
  countOptions,
  durationOptions,
  findExplicitPlanModel,
  findPlanModel,
  imageRatioOptions,
  imageResolutionOptions,
  patchPlanStep,
  planParamsSummary,
  planStepKind,
  planStepScope,
  readPlanParams,
  splitModelId,
  videoRatioOptions,
  videoResOptions,
  videoModeOptions,
  type PlanStep,
  type PlanStepPatch,
} from "./planParams";
import { PlanListField, PlanModelField, PlanRatioField } from "./PlanParamPickers";
import "./message-cards.css";

/**
 * 待确认的执行方案卡：生成类步骤的参数在这里直接改，改完的参数写进批准给后端的 steps。
 * 后端闸门只认 approved_steps，这张卡是它唯一的人工入口。
 */
// 运行技能脚本：确认卡上必须原样写明跑哪个技能的哪个脚本、带什么参数，用户看清楚才点执行
function SkillScriptBrief({ args }: { args: Record<string, unknown> }) {
  const raw = args.args;
  const argv = Array.isArray(raw) ? raw.map((a) => String(a)) : raw ? [String(raw)] : [];
  const timeout = Number(args.timeout) || 120;
  return <div className="plan-script">
    <div className="plan-script-row"><span>技能</span><code>{String(args.skill || args.name || "")}</code></div>
    <div className="plan-script-row"><span>脚本</span><code>{String(args.script || "")}</code></div>
    <div className="plan-script-row"><span>参数</span>{argv.length ? <code className="plan-script-args">{argv.map((a) => /\s/.test(a) ? JSON.stringify(a) : a).join(" ")}</code> : <em>无</em>}</div>
    <div className="pnote">在本机技能目录内运行，最长 {timeout} 秒；每次运行都需要你确认</div>
  </div>;
}

export function TaskPlanCard({ plan, models, busy, onApprove, onDiscard }: {
  plan: AgentTaskPlan;
  models: ModelSpec[];
  busy: boolean;
  onApprove: (steps: AgentTaskPlan["steps"]) => void;
  onDiscard: () => void;
}) {
  const [draft, setDraft] = useState<PlanStep[]>(() => cloneSteps(plan.steps || []));
  /** 取消勾选的步骤不进入批准：默认全选，行为与改造前一致 */
  const [excluded, setExcluded] = useState<Set<number>>(() => new Set());
  // 轮询快照会重建 plan 对象：只有步骤内容真的变了才重置草稿，避免把用户正在改的参数冲掉
  const planKey = JSON.stringify(plan.steps || []);
  useEffect(() => { setDraft(cloneSteps(plan.steps || [])); setExcluded(new Set()); }, [planKey]);
  const steps = draft;
  const generation = Number(plan.impact?.generations) || 0;
  const summary = useMemo(() => planParamsSummary(steps, models), [steps, models]);
  const reason = typeof plan.reason === "string" ? plan.reason.trim() : "";
  /** 整体方案：多阶段任务的全部阶段；下面的步骤只是第一阶段，批准后助手按它一路做到底 */
  const roadmap = Array.isArray(plan.roadmap) ? plan.roadmap.filter((x) => x && x.stage) : [];
  const totalGen = Number(plan.total_generations) || 0;
  const assumptions = Array.isArray(plan.assumptions)
    ? plan.assumptions.map((x) => String(x || "").trim()).filter(Boolean)
    : (typeof plan.assumptions === "string" && plan.assumptions.trim() ? [plan.assumptions.trim()] : []);
  const change = (index: number, patch: PlanStepPatch) => {
    setDraft((prev) => prev.map((step, i) => {
      if (i !== index) return step;
      const kind = planStepKind(step, models);
      return kind ? patchPlanStep(step, kind, models, patch) : step;
    }));
  };
  /** 生成步骤能找到具体模型 = 参数就绪；纯画布操作不需要模型 */
  const readySteps = steps.filter((step) => {
    const kind = planStepKind(step, models);
    if (!kind) return true;
    const params = readPlanParams(step, kind, models);
    if (findPlanModel(models, kind, params?.provider || "", params?.model || "")) return true;
    return !models.some((m) => m.kind === kind);
  }).length;
  const keptCount = steps.length - excluded.size;
  const progressValue = steps.length ? Math.round((readySteps / steps.length) * 100) : 0;
  const toggleStep = (index: number, checked: boolean) => {
    setExcluded((prev) => {
      const next = new Set(prev);
      if (checked) next.delete(index); else next.add(index);
      return next;
    });
  };
  const [openStep, setOpenStep] = useState<number | null>(null);
  const [whyOpen, setWhyOpen] = useState(false);
  const why = [
    roadmap.length > 1 ? "批准后会按整体方案自动推进后续阶段" + (totalGen ? "（整套约 " + totalGen + " 次生成，超出会再问你）" : "") : "",
    reason && !(plan.summary || "").includes(reason.slice(0, 24)) ? "理由：" + reason : "",
    assumptions.length ? "假设：" + assumptions.slice(0, 3).join("；") : "",
  ].filter(Boolean);
  // 定稿：标题行 + 一句整体说明 + 就绪细条 + 编号步骤行（右侧参数小徽标）+ 「将执行… · 为什么这样做 ›」+ 先不做 / 按方案执行
  const head = roadmap.length > 1
    ? "整体方案 · " + roadmap.length + " 个阶段" + (totalGen ? " · 约 " + totalGen + " 次生成" : "")
    : (generation ? "约 " + generation + " 次生成" : "") ;
  const note = plan.summary || (generation ? "将执行 " + keptCount + " 步，含 " + generation + " 次生成" : "将执行 " + keptCount + " 步画布操作");
  return <div className="message-card pc-card" data-plan-requires-confirmation>
    <div className="pc-t">方案待你确认<small className="tnum">{steps.length} 步</small></div>
    {head ? <div className="pc-d">{head}</div> : null}
    <div className="pc-ready" role="progressbar" aria-label="方案就绪度" aria-valuenow={progressValue} title={readySteps + "/" + steps.length + " 步就绪"}><b style={{ width: progressValue + "%" }} /></div>
    <div className="pc-steps">
      {steps.map((step, index) => {
        const kind = planStepKind(step, models);
        const params = kind ? readPlanParams(step, kind, models) : null;
        // 只有步骤 args 里显式写了模型才显示它；没写就是跟随助手默认，不拿列表第一个冒充
        const explicitSpec = kind ? findExplicitPlanModel(step, kind, models) : undefined;
        const optionSpec = kind ? (explicitSpec || models.find((m) => m.kind === kind)) : undefined;
        const kindModels = kind ? models.filter((m) => m.kind === kind) : [];
        const rows = Array.isArray((step.args || {}).rows) ? ((step.args as Record<string, unknown>).rows as unknown[]).length : 0;
        const ratioOpts = kind ? (kind === "image" ? imageRatioOptions(optionSpec, params?.ratio || "") : videoRatioOptions(optionSpec, params?.ratio || "")) : [];
        const resOpts = kind === "image" ? imageResolutionOptions(optionSpec, params?.resolution || "") : [];
        const countOpts = kind === "image" && step.tool !== "batch_generate" ? countOptions(optionSpec, params?.count || 1) : [];
        const durOpts = kind === "video" ? durationOptions(optionSpec, params?.duration || 5) : [];
        const vResOpts = kind === "video" && planStepScope(step) === "settings" ? videoResOptions(optionSpec, params?.resolution || "") : [];
        const modeOpts = kind === "video" && step.tool === "generate_video" ? videoModeOptions(optionSpec) : [];
        const resolutionOpts = kind === "image" ? resOpts : vResOpts;
        const included = !excluded.has(index);
        const editable = !!kind || step.tool === "run_skill_script";
        const open = openStep === index;
        const tags = kind && params ? [
          explicitSpec?.name || "",
          params.ratio ? ratioDisplayLabel(params.ratio) : "",
          kind === "video" ? (params.duration ? params.duration + "s" : "") : (params.resolution || ""),
        ].filter(Boolean) : step.tool === "run_skill_script" ? ["脚本"] : [];
        return <div className={"pc-step" + (included ? "" : " is-off") + (open ? " is-open" : "")} key={index} data-plan-step={index}>
          <button type="button" className="pc-row" disabled={!editable} aria-expanded={editable ? open : undefined}
            onClick={() => editable && setOpenStep(open ? null : index)}>
            <span className="pc-n tnum">{index + 1}</span>
            <span className="pc-name">{step.description || step.tool}</span>
            {tags.length ? <span className="pc-p">{tags.map((t, k) => <span key={k}>{t}</span>)}</span> : null}
          </button>
          {open ? <div className="pc-edit">
            <label className="pc-skip"><Checkbox aria-label={"执行第 " + (index + 1) + " 步"} checked={included} disabled={busy} onCheckedChange={(checked) => toggleStep(index, Boolean(checked))} />执行这一步</label>
            {step.tool === "run_skill_script" ? <SkillScriptBrief args={(step.args || {}) as Record<string, unknown>} /> : null}
            {kind && params ? <div className="plan-params">
              <PlanModelField models={kindModels} value={explicitSpec?.id || ""} busy={busy} onChange={(id) => change(index, { modelConfigId: id })} />
              {modeOpts.length ? <PlanListField label="生成方式" busy={busy} current={params.mode}
                options={[{ value: "", label: "自动选择" }, ...modeOpts.map((item) => ({ value: item.value, label: item.label }))]}
                onChange={(value) => change(index, { mode: value })} /> : null}
              {resolutionOpts.length ? <PlanListField label="分辨率" busy={busy} current={params.resolution}
                options={resolutionOpts.map((res) => ({ value: res, label: res }))}
                onChange={(value) => change(index, { resolution: value })} /> : null}
              {ratioOpts.length ? <PlanRatioField options={ratioOpts} current={params.ratio} busy={busy} onChange={(value) => change(index, { ratio: value })} /> : null}
              {countOpts.length ? <PlanListField label="张数" busy={busy} current={String(params.count)}
                options={countOpts.map((n) => ({ value: String(n), label: n + " 张" }))}
                onChange={(value) => change(index, { count: Number(value) })} /> : null}
              {durOpts.length ? <PlanListField label="时长" busy={busy} current={String(params.duration)}
                options={durOpts.map((n) => ({ value: String(n), label: n + "s" }))}
                onChange={(value) => change(index, { duration: Number(value) })} /> : null}
              {step.tool === "batch_generate" ? <div className="pnote">{"张数 = 表格 " + rows + " 行"}</div> : null}
              {kind === "image" && step.tool !== "batch_generate" && optionSpec?.batchUnknown ? <div className="pnote">上限未知，以实际为准</div> : null}
              {!kindModels.length ? <div className="pnote">当前没有可用的{kind === "video" ? "视频" : "图片"}模型，沿用助手默认</div> : null}
              {explicitSpec && explicitSpec.specSource !== "spec" ? <div className="pnote">该模型未提供规格，比例/分辨率为推断</div> : null}
            </div> : null}
          </div> : null}
        </div>;
      })}
    </div>
    <div className="pc-d pc-note">{note}{why.length || roadmap.length > 1 ? <> · <button type="button" className="pc-why" aria-expanded={whyOpen} onClick={() => setWhyOpen((v) => !v)}>为什么这样做 ›</button></> : null}</div>
    {whyOpen ? <div className="pc-whybox">
      {roadmap.length > 1 ? <ol className="pc-roadmap">{roadmap.map((item, i) => <li key={i}>
        <b>{item.stage}</b>{item.detail ? <span>{item.detail}</span> : null}
        {item.acceptance ? <small>验收：{item.acceptance}</small> : null}
      </li>)}</ol> : null}
      {why.map((w, k) => <div className="pc-whyline" key={k}>{w}</div>)}
      {summary ? <div className="pc-whyline">{summary}</div> : null}
    </div> : null}
    <div className="pc-a">
      <button type="button" className="pc-b" disabled={busy} onClick={onDiscard}>先不做</button>
      <button type="button" className="pc-b is-s" disabled={busy || !keptCount} onClick={() => {
        onApprove(approvedSteps(excluded.size ? steps.filter((_, i) => !excluded.has(i)) : steps, models));
      }}>{excluded.size ? "执行 " + keptCount + " 步" : "按方案执行"}</button>
    </div>
  </div>;
}

function cloneSteps(steps: AgentTaskPlan["steps"]): PlanStep[] {
  return (steps || []).map((step) => JSON.parse(JSON.stringify(step)) as PlanStep);
}
/** 批准前把步骤按当前 ModelSpec 归一：张数上限、视频方式、比例/分辨率都跟模型能力一致。 */
function approvedSteps(steps: PlanStep[], models: ModelSpec[]): AgentTaskPlan["steps"] {
  return steps.map((step) => {
    const kind = planStepKind(step, models);
    if (!kind) return step;
    return patchPlanStep(step, kind, models, {});
  });
}
