/**
 * Shotpad 积分画布态：统一拉取本机 /api/cloud/me 与 /api/cloud/charges，
 * 计算右上角 6 种展示状态、判断 paused 拦截，并与外壳保持跨 iframe 同步。
 *
 * 兼容旧网关：/api/cloud/me 缺 paused / dispute_debt_credits / month_used_credits 时自动兜底，
 * 不报错、不阻塞自带 Key 用户。
 */
import { useEffect, useState } from "react";
import { clearCreditsQuoteCache } from "./cloudQuote";

export type CloudMode = "credits" | "byok";

export interface CloudChargeRow {
  id: string;
  model: string;
  credits: number;
  createdAt: string;
  status?: string;
}

export interface CloudAccountSnapshot {
  loaded: boolean;
  loggedIn: boolean;
  mode: CloudMode;
  email: string;
  balance: number;
  monthUsed: number;
  paused: boolean;
  disputeDebt: number;
  charges: CloudChargeRow[];
  switching: boolean;
}

export type CreditVisualState = "normal" | "low" | "arrears" | "dispute" | "guest" | "byok";

const LOW_BALANCE_THRESHOLD = 100;

const initialSnapshot: CloudAccountSnapshot = {
  loaded: false,
  loggedIn: false,
  mode: "byok",
  email: "",
  balance: 0,
  monthUsed: 0,
  paused: false,
  disputeDebt: 0,
  charges: [],
  switching: false,
};

let snapshot: CloudAccountSnapshot = { ...initialSnapshot };
let activeQuote: number | null = null;
let initialized = false;
let inflight: Promise<CloudAccountSnapshot> | null = null;
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((fn) => {
    try { fn(); } catch { /* ignore listener error */ }
  });
}

function asNum(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function normalizeCloudMe(data: unknown): Omit<CloudAccountSnapshot, "loaded" | "charges" | "switching"> {
  const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const loggedIn = Boolean(d.logged_in);
  const mode: CloudMode = d.mode === "credits" ? "credits" : "byok";
  const email = typeof d.email === "string" ? d.email : "";
  const balance = asNum(d.balance_credits ?? d.balance, 0);
  const monthUsed = Math.max(0, asNum(d.month_used_credits ?? d.month_used, 0));
  const paused = Boolean(d.paused);
  const disputeDebt = Math.max(0, asNum(d.dispute_debt_credits ?? d.dispute_debt, 0));
  return { loggedIn, mode, email, balance, monthUsed, paused, disputeDebt };
}

export function normalizeCharges(data: unknown): CloudChargeRow[] {
  const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const rawList = Array.isArray(d.items)
    ? d.items
    : Array.isArray(d.charges)
      ? d.charges
      : Array.isArray(data)
        ? data
        : [];
  const rows: CloudChargeRow[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i] as Record<string, unknown> | null;
    if (!item || typeof item !== "object") continue;
    const credits = Math.abs(asNum(item.credits ?? item.credits_charged ?? item.amount_credits ?? item.cost_credits, 0));
    const model = String(item.model ?? item.model_name ?? item.title ?? item.kind ?? "生成").trim() || "生成";
    const createdAt = String(item.created_at ?? item.createdAt ?? item.ts ?? item.time ?? "");
    const id = String(item.id ?? item.charge_id ?? `${i}-${model}-${createdAt}`);
    rows.push({
      id,
      model,
      credits,
      createdAt,
      status: typeof item.status === "string" ? item.status : undefined,
    });
  }
  return rows;
}

export function computeCreditViewState(
  account: Pick<CloudAccountSnapshot, "loggedIn" | "mode" | "balance" | "paused" | "disputeDebt">,
  quote: number | null = null,
): CreditVisualState {
  if (!account.loggedIn) return "guest";
  if (account.mode !== "credits") return "byok";
  if (account.disputeDebt > 0) return "dispute";
  if (account.paused || account.balance < 0) return "arrears";
  if (
    account.balance <= 0 ||
    account.balance < LOW_BALANCE_THRESHOLD ||
    (quote !== null && Number.isFinite(quote) && quote > 0 && account.balance < quote)
  ) {
    return "low";
  }
  return "normal";
}

export function formatCredits(value: number): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return "0";
  const rounded = Math.round(n * 10) / 10;
  const hasDec = Math.abs(rounded - Math.trunc(rounded)) > 1e-6;
  return rounded.toLocaleString("en-US", {
    minimumFractionDigits: hasDec ? 1 : 0,
    maximumFractionDigits: hasDec ? 1 : 0,
  });
}

export function formatChargeTime(raw: string | number, nowMs = Date.now()): string {
  if (raw === "" || raw === null || raw === undefined) return "";
  let ts = NaN;
  if (typeof raw === "number") {
    if (Number.isFinite(raw) && raw > 0) ts = raw < 1e11 ? raw * 1000 : raw;
  } else {
    const trimmed = String(raw).trim();
    if (!trimmed) return "";
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) ts = n < 1e11 ? n * 1000 : n;
    } else {
      ts = Date.parse(trimmed);
    }
  }
  if (!Number.isFinite(ts)) return String(raw);
  const dt = new Date(ts);
  const now = new Date(nowMs);
  const hh = String(dt.getHours()).padStart(2, "0");
  const mm = String(dt.getMinutes()).padStart(2, "0");
  const sameDay =
    dt.getFullYear() === now.getFullYear() &&
    dt.getMonth() === now.getMonth() &&
    dt.getDate() === now.getDate();
  if (sameDay) return `今天 ${hh}:${mm}`;
  const yest = new Date(nowMs - 86400000);
  const isYesterday =
    dt.getFullYear() === yest.getFullYear() &&
    dt.getMonth() === yest.getMonth() &&
    dt.getDate() === yest.getDate();
  if (isYesterday) return `昨天 ${hh}:${mm}`;
  return `${dt.getMonth() + 1}/${dt.getDate()} ${hh}:${mm}`;
}

export function cloudGenerationBlockReason(
  account: Pick<CloudAccountSnapshot, "loggedIn" | "mode" | "balance" | "paused" | "disputeDebt">,
): string {
  if (!account.loggedIn || account.mode !== "credits") return "";
  if (account.disputeDebt > 0) {
    return "账户有拒付，请联系 Shotpad";
  }
  if (account.paused) {
    if (account.balance < 0) {
      return `账户欠费 ${formatCredits(Math.abs(account.balance))} 积分，已暂停生成，请联系 support@shotpad.cn`;
    }
    return "账户已暂停生成，请联系 support@shotpad.cn";
  }
  return "";
}

export function getCloudAccount(): CloudAccountSnapshot {
  return snapshot;
}

export function getActiveQuote(): number | null {
  return activeQuote;
}

export function setActiveQuote(credits: number | null) {
  const next = credits !== null && Number.isFinite(credits) && credits > 0 ? credits : null;
  if (next === activeQuote) return;
  activeQuote = next;
  emit();
}

export function notifyParentCloudUpdated() {
  try {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: "novai:cloud-updated" }, location.origin);
    }
  } catch { /* ignore cross-origin */ }
}

export function openShellRecharge(section: "packs" | "bills" | "help" = "packs") {
  try {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: "novai:open-recharge", section, tab: section }, location.origin);
      return true;
    }
  } catch { /* ignore */ }
  window.open(`/v2?page=recharge&tab=${encodeURIComponent(section)}`, "_blank", "noopener");
  return false;
}

export function openShellLogin() {
  try {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: "novai:open-cloud-login" }, location.origin);
      return true;
    }
  } catch { /* ignore */ }
  window.open("/v2?login=1", "_blank", "noopener");
  return false;
}

/** 画布浮层「账号设置」：让外壳打开设置弹窗的「用户」页（web/src/lib/bridge.js 的 open-settings 监听）。 */
export function openShellAccountSettings() {
  try {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: "open-settings", tab: "user" }, location.origin);
      return true;
    }
  } catch { /* ignore */ }
  window.open("/v2?settings=user", "_blank", "noopener");
  return false;
}

let logoutInflight: Promise<boolean> | null = null;

/** 退出 Shotpad 账号：防重入；成功后清报价缓存、重读登录态并通知外壳同步（与外壳退出同一套结果）。 */
export function logoutCloudAccount(): Promise<boolean> {
  if (logoutInflight) return logoutInflight;
  logoutInflight = (async () => {
    try {
      const res = await fetch("/api/cloud/logout", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        credentials: "same-origin",
        body: "{}",
      });
      if (!res.ok) return false;
      clearCreditsQuoteCache();
      await refreshCloudAccount();
      notifyParentCloudUpdated();
      return true;
    } catch {
      return false;
    } finally {
      logoutInflight = null;
    }
  })();
  return logoutInflight;
}

export async function refreshCloudAccount(): Promise<CloudAccountSnapshot> {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const res = await fetch("/api/cloud/me", { headers: { Accept: "application/json" } });
      if (!res.ok) {
        snapshot = { ...snapshot, loaded: true };
        emit();
        return snapshot;
      }
      const data = await res.json();
      const base = normalizeCloudMe(data);
      let charges: CloudChargeRow[] = snapshot.charges;
      if (base.loggedIn && base.mode === "credits") {
        try {
          const cres = await fetch("/api/cloud/charges?limit=4", { headers: { Accept: "application/json" } });
          if (cres.ok) {
            charges = normalizeCharges(await cres.json()).slice(0, 2);
          } else {
            charges = [];
          }
        } catch {
          charges = [];
        }
      } else {
        charges = [];
      }
      snapshot = {
        ...snapshot,
        ...base,
        loaded: true,
        charges,
      };
      emit();
      return snapshot;
    } catch {
      snapshot = { ...snapshot, loaded: true };
      emit();
      return snapshot;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

export async function switchToCreditsMode(): Promise<boolean> {
  if (snapshot.switching) return false;
  snapshot = { ...snapshot, switching: true };
  emit();
  try {
    const res = await fetch("/api/cloud/mode", {
      method: "PUT",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ mode: "credits" }),
    });
    if (!res.ok) return false;
    clearCreditsQuoteCache();
    await refreshCloudAccount();
    notifyParentCloudUpdated();
    return true;
  } catch {
    return false;
  } finally {
    snapshot = { ...snapshot, switching: false };
    emit();
  }
}

function ensureSubscribed() {
  if (initialized || typeof window === "undefined") return;
  initialized = true;
  void refreshCloudAccount();
  window.addEventListener("message", (ev) => {
    if (ev.origin !== location.origin) return;
    const d = ev.data as { type?: string } | null;
    if (d && (d.type === "novai:cloud-updated" || d.type === "novai-cloud-updated")) {
      clearCreditsQuoteCache();
      void refreshCloudAccount();
    }
  });
  window.addEventListener("focus", () => {
    void refreshCloudAccount();
  });
}

export function useCloudAccount(): { account: CloudAccountSnapshot; activeQuote: number | null } {
  const [, tick] = useState(0);
  useEffect(() => {
    ensureSubscribed();
    const fn = () => tick((v) => v + 1);
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  }, []);
  return { account: snapshot, activeQuote };
}
