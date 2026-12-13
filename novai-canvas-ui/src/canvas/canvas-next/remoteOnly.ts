/**
 * 「本次生成任务只有远程地址、本地还没就绪」的统一判断：
 *   · 后端已明确落盘失败（meta.localSaveFailed）→ 本地未就绪；
 *   · 确实是生成任务产物（meta.runId）且结果仍是 http(s) 外链（非 /assets、/output）→ 本地未就绪；
 * 素材库 / 社区 / 外部引用没有 runId，维持原来的下载、导出、存资产库行为，不在这里拦。
 * data: / blob: / novai-asset: 都是本机可取，只有 http(s) 且不在 /assets、/output 下才算远程。
 */
import type { CanvasNode } from "../react-canvas/reactCanvasStore";
import { outOf } from "./model";

export function isRemoteOnlyUrl(url: string): boolean {
  const text = String(url || "").trim();
  if (!/^https?:\/\//i.test(text)) return false;
  try {
    const path = new URL(text).pathname;
    return !/^\/(?:assets|output)\//i.test(path);
  } catch {
    return false;
  }
}

/** 节点当前这一版是不是「本次生成任务的产物、本地还没落盘」（落盘失败标记也算） */
export function isRemoteOnlyNode(node: CanvasNode): boolean {
  const out = outOf(node);
  if (!out) return false;
  if (out.meta?.localSaveFailed === true) return true;
  return !!String(out.meta?.runId || "").trim() && isRemoteOnlyUrl(out.url || "");
}

export const REMOTE_ONLY_HINT = "本地文件正在保存，稍后可导出";
