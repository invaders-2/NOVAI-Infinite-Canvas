"use client";
/**
 * CodeBlock：等宽代码 / 命令 / 输出块（shadcn CodeBlock 的本地版，API 同名）。
 * 上游只给结构，不带主题变量；这里把配色交给 agent-panel-v2.css 的 .ap2-code-*。
 */
import * as React from "react";
import { cn } from "cn";
import { IconCheck, IconCopy } from "@tabler/icons-react";
import { Button } from "@/components/hexta/button";

function CodeBlock({ className, tone = "default", ...props }: React.ComponentProps<"div"> & { tone?: "default" | "error" }) {
  return <div data-slot="code-block" data-tone={tone} className={cn("ap2-code", className)} {...props} />;
}

function CodeBlockHeader({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="code-block-header" className={cn("ap2-code-hd", className)} {...props} />;
}

function CodeBlockTitle({ className, ...props }: React.ComponentProps<"span">) {
  return <span data-slot="code-block-title" className={cn("ap2-code-title", className)} {...props} />;
}

function CodeBlockActions({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="code-block-actions" className={cn("ap2-code-acts", className)} {...props} />;
}

function CodeBlockCopyButton({ value, className, ...props }: React.ComponentProps<typeof Button> & { value: string }) {
  const [copied, setCopied] = React.useState(false);
  React.useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return <Button
    data-slot="code-block-copy-button"
    data-copied={copied || undefined}
    variant="ghost"
    size="icon-sm"
    aria-label={copied ? "已复制" : "复制"}
    title={copied ? "已复制" : "复制"}
    className={cn("ap2-code-copy", className)}
    onClick={(event) => {
      props.onClick?.(event);
      navigator.clipboard.writeText(value).then(() => setCopied(true)).catch(() => undefined);
    }}
    {...props}
  >{copied ? <IconCheck size={12} stroke={1.8} /> : <IconCopy size={12} stroke={1.7} />}</Button>;
}

function CodeBlockContent({ className, wrap = false, ...props }: React.ComponentProps<"pre"> & { wrap?: boolean }) {
  return <pre data-slot="code-block-content" data-wrap={wrap || undefined} dir="ltr" tabIndex={0} className={cn("ap2-code-pre", className)} {...props} />;
}

export { CodeBlock, CodeBlockHeader, CodeBlockTitle, CodeBlockActions, CodeBlockCopyButton, CodeBlockContent };
