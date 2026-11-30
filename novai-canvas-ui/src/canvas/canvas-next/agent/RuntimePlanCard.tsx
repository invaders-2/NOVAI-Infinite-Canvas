import { toolLabel } from "./toolLabel";
import type { TaskRuntimePlan } from "./task";
import "./message-cards.css";

/**
 * 只读执行计划：后端把 turn/plan 翻成 plan 事件后长在这里。
 * 它只是「打算这么做」的记录，没有同意 / 执行 / 丢弃入口，也没有可点的东西；
 * 要等你确认的方案仍走 TaskPlanCard（requires_confirmation=true）。
 * 用户 11-29 定：不做卡片，就是消息里的一段文字——灰色小标题「执行计划 · N 步」+ 说明 + 编号行（右侧灰字写类型）。
 */
export function RuntimePlanCard({ plan }: { plan: TaskRuntimePlan }) {
  return <div className="rp-plain" data-runtime-plan>
    <div className="rp-hd">执行计划 · {plan.steps.length} 步</div>
    {plan.summary ? <div className="rp-sum">{plan.summary}</div> : null}
    <ol className="rp-list">
      {plan.steps.map((step, index) => <li key={index}>
        <span className="rp-n tnum">{index + 1}</span>
        <span className="rp-name">{step.description}</span>
        {step.tool ? <span className="rp-kind">{toolLabel(step.tool)}</span> : null}
      </li>)}
    </ol>
  </div>;
}
