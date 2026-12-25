/**
 * 人物形象替换使用协议（一次性签署状态管理与生成前预检）。
 *
 * 规则：
 * - 首次触发可改写的人物形象替换时，弹出方案一确认框，勾选并签署一次后持久化到后端与本地；
 * - 已签署当前版本后，后续所有生成直接同步放行（零延迟、不再弹窗）；
 * - 涉及公众人物/合脸等硬红线由后端直接 400 拦截，不弹协议框；普通生图也不弹。
 */
import { getCloudAccount } from "./cloudState";

export const PORTRAIT_ACK_VERSION = "v1.0";
const STORAGE_PREFIX = "shotpad_portrait_ack_";

type AckPrompter = () => Promise<boolean>;

let signedScopes = new Set<string>();
let prompter: AckPrompter | null = null;

export function registerPortraitAckPrompter(fn: AckPrompter | null): void {
  prompter = fn;
}

export async function ensurePortraitAckBeforeRun(prompt: string): Promise<boolean> {
  if (!prompter) return true;
  const needAck = await checkNeedsPortraitAck(prompt);
  if (!needAck) return true;
  return prompter();
}

function currentScopeKey(): string {
  try {
    const acc = getCloudAccount();
    if (acc && acc.loggedIn) {
      const email = String(acc.email ?? "").trim().toLowerCase();
      if (email) return `cloud:${email}`;
    }
  } catch { /* ignore */ }
  return "local";
}

function storageKey(scope: string): string {
  return `${STORAGE_PREFIX}${PORTRAIT_ACK_VERSION}_${scope}`;
}

export function isPortraitAckSignedLocally(): boolean {
  const scope = currentScopeKey();
  if (signedScopes.has(scope)) return true;
  if (typeof localStorage === "undefined") return false;
  try {
    if (localStorage.getItem(storageKey(scope)) === "1") {
      signedScopes.add(scope);
      return true;
    }
  } catch { /* ignore */ }
  return false;
}

export function markPortraitAckSignedLocally(): void {
  const scope = currentScopeKey();
  signedScopes.add(scope);
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(storageKey(scope), "1");
  } catch { /* ignore */ }
}

export function resetPortraitAckCache(): void {
  signedScopes = new Set<string>();
}

export async function checkNeedsPortraitAck(prompt: string): Promise<boolean> {
  if (!prompt || !prompt.trim()) return false;
  if (isPortraitAckSignedLocally()) return false;
  if (typeof fetch !== "function") return false;
  try {
    const res = await fetch("/api/content-rules/portrait-check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "image", prompt }),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { need_ack?: boolean; accepted?: boolean };
    if (data.accepted) {
      markPortraitAckSignedLocally();
      return false;
    }
    return Boolean(data.need_ack);
  } catch {
    return false;
  }
}

export async function recordPortraitAck(): Promise<boolean> {
  if (typeof fetch !== "function") {
    markPortraitAckSignedLocally();
    return true;
  }
  try {
    const res = await fetch("/api/content-rules/portrait-ack", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version: PORTRAIT_ACK_VERSION, accepted: true }),
    });
    if (!res.ok) return false;
    markPortraitAckSignedLocally();
    return true;
  } catch {
    return false;
  }
}
