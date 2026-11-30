"use client";
/**
 * Trace：一行一条过程记录（shadcn Trace 的本地版）。
 * 上游 https://ui.shadcn.com/docs/components/base/trace 是 base 命名空间的组件，CLI 取不到，
 * 这里按同一套 API 落到项目里：Trace / TraceLine / TraceIcon / TraceTitle / TraceDescription /
 * TraceCollapsible / TraceCollapsibleTrigger / TraceCollapsibleContent。
 * 样式全部在 agent-panel-v2.css（.ap2-trc-*），不碰 canvas-next.css。
 */
import * as React from "react";
import { cn } from "cn";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/hexta/collapsible";

function Trace({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="trace" className={cn("ap2-trc", className)} {...props} />;
}

function TraceLine({ className, status, ...props }: React.ComponentProps<"span"> & { status?: "running" | "error" | "pending" }) {
  return <span data-slot="trace-line" data-status={status} className={cn("ap2-trc-line", className)} {...props} />;
}

function TraceIcon({ className, ...props }: React.ComponentProps<"span">) {
  return <span data-slot="trace-icon" aria-hidden="true" className={cn("ap2-trc-icon", className)} {...props} />;
}

function TraceTitle({ className, ...props }: React.ComponentProps<"span">) {
  return <span data-slot="trace-title" className={cn("ap2-trc-title", className)} {...props} />;
}

function TraceDescription({ className, ...props }: React.ComponentProps<"span">) {
  return <span data-slot="trace-description" className={cn("ap2-trc-desc", className)} {...props} />;
}

function TraceCollapsible({ className, ...props }: React.ComponentProps<typeof Collapsible>) {
  return <Collapsible data-slot="trace-collapsible" className={cn("ap2-trc-col", className)} {...props} />;
}

function TraceCollapsibleTrigger({ className, children, ...props }: React.ComponentProps<typeof CollapsibleTrigger>) {
  return <CollapsibleTrigger data-slot="trace-collapsible-trigger" className={cn("ap2-trc-trigger", className)} {...props}>
    {children}
    <TraceIcon className="ap2-trc-caret"><svg className="ap2-pi is-s" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg></TraceIcon>
  </CollapsibleTrigger>;
}

function TraceCollapsibleContent({ className, children, ...props }: React.ComponentProps<typeof CollapsibleContent>) {
  return <CollapsibleContent data-slot="trace-collapsible-content" className="ap2-trc-content" {...props}>
    <div data-slot="trace-collapsible-content-inner" className={cn("ap2-trc-content-inner", className)}>{children}</div>
  </CollapsibleContent>;
}

export { Trace, TraceLine, TraceIcon, TraceTitle, TraceDescription, TraceCollapsible, TraceCollapsibleTrigger, TraceCollapsibleContent };
