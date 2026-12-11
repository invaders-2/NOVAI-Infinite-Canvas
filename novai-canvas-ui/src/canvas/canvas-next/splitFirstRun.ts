/**
 * 「拆分图层」的首次使用说明卡：文案、只提示一次的本地标记、去设置的消息都收在这里。
 * 卡片 UI 在 ui/SplitFirstRun.tsx；图片工具条点「拆分图层」时先看 splitFirstRunSeen()。
 *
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

export type SplitFirstRunCopy = {
  title: string;
  intro: string;
  creditsTitle: string;
  creditsDesc: string;
  ownKeyTitle: string;
  ownKeyDesc: string;
  primaryLabel: string;
  primaryDisabled: boolean;
  primaryHint: string;
  secondaryLabel: string;
  footer: string;
};

/** 第一次拆分的说明文案（纯函数，测试直接断言）：积分不可用时主按钮置灰并给可操作的说明 */
export function splitFirstRunCopy(available: boolean, reason = ""): SplitFirstRunCopy {
  const why = String(reason || "").trim();
  const hint = available
    ? ""
    : /设置\s*→\s*自带\s*Key/.test(why)
      ? why
      : [why || "现在用不了积分", "去「设置 → 自带 Key」填一把自己的 Key"].filter(Boolean).join("；");
  return {
    title: "拆分图层要调云端模型",
    intro: "一张约 $0.17–0.28，可以二选一：",
    creditsTitle: "用 NOVAI 积分",
    creditsDesc: "默认方式，按次扣积分",
    ownKeyTitle: "用我自己的 Key",
    ownKeyDesc: "APIMart 或你自己的中转站都行；去「设置 → 自带 Key」填，费用由你的账户支付",
    primaryLabel: "用积分继续",
    primaryDisabled: !available,
    primaryHint: hint,
    secondaryLabel: "去设置填 Key",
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
