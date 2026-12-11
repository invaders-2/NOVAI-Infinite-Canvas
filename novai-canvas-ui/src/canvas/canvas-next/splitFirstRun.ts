/**
 * 「拆分图层」的首次使用说明卡：文案、只提示一次的本地标记、去设置 / 登录的消息都收在这里。
 * 卡片 UI 在 ui/SplitFirstRun.tsx；图片工具条点「拆分图层」时先看 shouldShowSplitFirstRun()。
 *
 * 只对未登录用户提示：已有 NOVAI 账号（走积分）的用户直接开拆，积分不够交给工具条置灰 + 报价原因。
 * 标记键 novai.split.firstRun.v1 是需求写死的，测与不测都别改名。
 * 展示即标记：点 Esc / 点遮罩 / 点按钮关掉都算提示过，下次不再弹（需求：只提示这一次）。
 */
export const SPLIT_FIRST_RUN_KEY = "novai.split.firstRun.v1";

type StoreLike = { getItem(key: string): string | null; setItem(key: string, value: string): void };

function defaultStore(): StoreLike | null {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
}

export function splitFirstRunSeen(store: StoreLike | null = defaultStore()): boolean {
  try { return store?.getItem(SPLIT_FIRST_RUN_KEY) === "1"; } catch { return false; }
}

export function markSplitFirstRunSeen(store: StoreLike | null = defaultStore()): void {
  try { store?.setItem(SPLIT_FIRST_RUN_KEY, "1"); } catch { /* 隐私模式写不进就每次都提示，不影响拆分 */ }
}

/** 只有未登录、且没提示过才弹；已登录直接开拆 */
export function shouldShowSplitFirstRun(loggedIn: boolean, seen: boolean): boolean {
  return !loggedIn && !seen;
}

export type SplitFirstRunCopy = {
  title: string;
  intro: string;
  creditsTitle: string;
  creditsDesc: string;
  ownKeyTitle: string;
  ownKeyDesc: string;
  /** 未登录时的主操作：打开登录门槛，登录后用积分 */
  loginLabel: string;
  /** 未登录时的次操作：去「设置 → 通用 → 自带 Key」填自己的 Key */
  keyLabel: string;
  footer: string;
};

export function splitFirstRunCopy(): SplitFirstRunCopy {
  return {
    title: "拆分图层要调云端模型",
    intro: "一张约 $0.17–0.28，可以二选一：",
    creditsTitle: "用 NOVAI 积分",
    creditsDesc: "默认方式，登录后按次扣积分",
    ownKeyTitle: "用我自己的 Key",
    ownKeyDesc: "APIMart 或你自己的中转站都行；去「设置 → 通用 → 自带 Key」填，费用由你的账户支付",
    loginLabel: "登录用积分",
    keyLabel: "用自己的 Key",
    footer: "只提示这一次",
  };
}

/** 设置里「自带 Key」页：走外壳现成的 open-settings 消息（web/src/lib/bridge.js 的 open-settings 分支） */
export function openSplitOwnKeySettings(post?: (data: unknown) => void): void {
  const message = { type: "open-settings", tab: "own-key" };
  if (post) { post(message); return; }
  try {
    if (typeof window === "undefined") return;
    if (!window.parent || window.parent === window) return;
    window.parent.postMessage(message, location.origin);
  } catch { /* 独立打开画布时没有外壳，忽略 */ }
}
