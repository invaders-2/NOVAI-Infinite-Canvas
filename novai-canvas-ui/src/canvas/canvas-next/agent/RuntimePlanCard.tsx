import { Icon } from "../ui/Icon";
import { Badge } from "@/components/hexta/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/hexta/card";
import { toolLabel } from "./toolLabel";
import type { TaskRuntimePlan } from "./task";
import "./message-cards.css";

/**
 * 只读执行计划卡：后端把 Codex 的 turn/plan 翻成 plan 事件后长在这里。
 * 它只是「打算这么做」的记录，没有同意 / 执行 / 丢弃入口，也没有可点的东西；
 * 要等你确认的方案仍走 TaskPlanCard（requires_confirmation=true）。
 */
export function RuntimePlanCard({ plan }: { plan: TaskRuntimePlan }) {
  return <Card className="message-card plan-card plan-card-readonly" data-runtime-plan size="sm">
    <CardHeader className="mc-head">
      <div className="mc-head-row">
        <span className="mc-glyph"><Icon name="list" size="s" /></span>
        <CardTitle className="mc-title">执行计划</CardTitle>
        <Badge className="mc-badge" size="sm">{plan.steps.length + " 步"}</Badge>
      </div>
    </CardHeader>
    <CardContent className="mc-body plan-body">
      {plan.summary ? <div className="mc-summary">{plan.summary}</div> : null}
      <ol className="plan-steps plan-steps-readonly">
        {plan.steps.map((step, index) => <li className="plan-step-readonly" key={index}>
          <span className="plan-step-num tnum">{index + 1}</span>
          <b className="plan-step-text">{step.description}</b>
          {step.tool ? <span className="plan-step-tool">{toolLabel(step.tool)}</span> : null}
        </li>)}
      </ol>
    </CardContent>
  </Card>;
}
