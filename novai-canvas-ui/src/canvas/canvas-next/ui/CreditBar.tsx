/**
 * 画布右上角 Shotpad 积分入口与磨砂浮层（对标 design/canvas.html）。
 * 6 种状态：normal / low / arrears / dispute / guest / byok。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  computeCreditViewState,
  formatChargeTime,
  formatCredits,
  logoutCloudAccount,
  openShellAccountSettings,
  openShellLogin,
  openShellRecharge,
  refreshCloudAccount,
  switchToCreditsMode,
  useCloudAccount,
} from "../cloudState";
import { closePop } from "./overlay";

function CoinIcon() {
  return (
    <svg className="i cn-credit-coin" viewBox="0 0 24 24" aria-hidden="true">
      <ellipse cx="12" cy="7" rx="6.5" ry="2.8" />
      <path d="M5.5 7v4.9c0 1.55 2.91 2.8 6.5 2.8s6.5-1.25 6.5-2.8V7" />
      <path d="M5.5 11.9v4.9c0 1.55 2.91 2.8 6.5 2.8s6.5-1.25 6.5-2.8v-4.9" />
    </svg>
  );
}

function renderPauseHighlight(text: string) {
  const token = "已暂停生成";
  const parts = text.split(token);
  if (parts.length === 1) return text;
  return parts.map((chunk, idx) => (
    <span key={idx}>
      {chunk}
      {idx < parts.length - 1 ? <span className="cn-credit-pause-inline">{token}</span> : null}
    </span>
  ));
}

/** 弹窗紧贴积分按钮下方 8px、右缘对齐，并夹在视口左右安全边距内（窗口过窄或按钮靠左时不越界）。 */
export function computeCreditPopPos(anchorRect: { right: number; bottom: number }, popWidth: number, viewportWidth: number): { top: number; left: number } {
  const top = Math.round(anchorRect.bottom + 8);
  const left = Math.round(Math.max(12, Math.min(anchorRect.right - popWidth, viewportWidth - popWidth - 12)));
  return { top, left };
}

export function CreditBar({ onToast }: { onToast?: (msg: string) => void }) {
  const { account, activeQuote } = useCloudAccount();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);

  const syncPos = useCallback(() => {
    const btn = btnRef.current;
    if (!btn) return;
    const width = popRef.current?.offsetWidth || 300;
    setPos(computeCreditPopPos(btn.getBoundingClientRect(), width, window.innerWidth));
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    syncPos();
    window.addEventListener("resize", syncPos);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(syncPos) : null;
    if (observer) {
      const stage = document.getElementById("stage");
      if (stage) observer.observe(stage);
      const rail = btnRef.current?.closest("#tr");
      if (rail) observer.observe(rail);
    }
    return () => {
      window.removeEventListener("resize", syncPos);
      observer?.disconnect();
    };
  }, [open, syncPos]);

  const viewState = computeCreditViewState(account, activeQuote);
  const isGuest = viewState === "guest";
  const isByok = viewState === "byok";
  const isPausedState = viewState === "arrears" || viewState === "dispute";
  const isLow = viewState === "low";
  const tip = isGuest ? "登录 Shotpad" : isByok ? "自带 Key" : "Shotpad 积分";

  const close = useCallback(() => setOpen(false), []);

  const toggle = useCallback(() => {
    closePop();
    setOpen((prev) => {
      const next = !prev;
      if (next) void refreshCloudAccount();
      return next;
    });
  }, []);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (btnRef.current?.contains(target) || popRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const handleLogout = async () => {
    if (logoutBusy) return;
    setLogoutBusy(true);
    try {
      const ok = await logoutCloudAccount();
      if (ok) {
        setOpen(false);
        onToast?.("已退出登录");
      } else {
        onToast?.("退出失败，请稍后重试");
      }
    } finally {
      setLogoutBusy(false);
    }
  };

  const handleSwitchToCredits = async () => {
    const ok = await switchToCreditsMode();
    if (ok) {
      onToast?.("已切到 Shotpad 积分");
      setOpen(false);
    } else {
      onToast?.("切换失败，请稍后重试");
    }
  };

  const portalHost = btnRef.current?.closest(".cn-root") ?? null;

  const arrearsNote =
    viewState === "dispute"
      ? "账户有拒付，请联系 Shotpad"
      : account.balance < 0
        ? `账户欠费 ${formatCredits(Math.abs(account.balance))} 积分，已暂停生成，请联系 support@shotpad.cn`
        : "账户已暂停生成，请联系 support@shotpad.cn";

  const popover = (
    <div
      ref={popRef}
      id="creditPop"
      className={"cn-credit-pop" + (open ? " is-open" : "")}
      data-credit-state={viewState}
      role="dialog"
      aria-label="Shotpad 积分"
      aria-hidden={!open}
      style={pos ? { top: pos.top, left: pos.left, right: "auto" } : undefined}
    >
      <h3>Shotpad 积分</h3>

      {isGuest ? (
        <>
          <p className="cn-credit-sub">未登录 · 当前使用自带 Key</p>
          <button
            type="button"
            className="cn-credit-cta"
            onClick={() => {
              close();
              openShellLogin();
            }}
          >
            登录 Shotpad
          </button>
        </>
      ) : isByok ? (
        <>
          <p className="cn-credit-sub">当前使用自带 Key</p>
          <button
            type="button"
            className="cn-credit-cta"
            disabled={account.switching}
            onClick={() => void handleSwitchToCredits()}
          >
            {account.switching ? "切换中…" : "切到 Shotpad 积分"}
          </button>
        </>
      ) : (
        <>
          {isPausedState ? <div className="cn-credit-note">{renderPauseHighlight(arrearsNote)}</div> : null}

          <div className={"cn-credit-bal" + (isPausedState ? " neg" : "")}>
            <b className="tnum">{formatCredits(account.balance)}</b>
            <span>积分</span>
          </div>

          {isLow ? (
            <div className="cn-credit-low">
              {account.balance <= 0 ? "余额不足，生成已暂停" : "余额偏低，建议充值"}
            </div>
          ) : null}

          <div className="cn-credit-used tnum">本月已用 {formatCredits(account.monthUsed)}</div>

          {account.charges.length > 0 ? (
            <div className="cn-credit-list">
              {account.charges.slice(0, 2).map((row) => (
                <div key={row.id} className="cn-credit-row">
                  <span className="cn-credit-model">{row.model}</span>
                  <span className="cn-credit-meta tnum">
                    <b className="cn-credit-amt">−{formatCredits(row.credits)}</b>
                    {row.createdAt ? <i className="cn-credit-when">{formatChargeTime(row.createdAt)}</i> : null}
                  </span>
                </div>
              ))}
            </div>
          ) : null}

          <button
            type="button"
            className="cn-credit-cta"
            onClick={() => {
              close();
              openShellRecharge("packs");
            }}
          >
            去充值
          </button>
        </>
      )}

      {/* 已登录（积分 / 低余额 / 欠费 / 拒付 / 自带 Key）都在底部给一条账号操作；未登录不显示 */}
      {!isGuest ? (
        <div className="cn-credit-acts">
          <button
            type="button"
            className="cn-credit-act"
            onClick={() => {
              close();
              openShellAccountSettings();
            }}
          >
            账号设置
          </button>
          <span className="cn-credit-act-sep" aria-hidden="true">·</span>
          <button
            type="button"
            className="cn-credit-act is-exit"
            disabled={logoutBusy}
            onClick={() => void handleLogout()}
          >
            {logoutBusy ? "退出中…" : "退出登录"}
          </button>
        </div>
      ) : null}
    </div>
  );

  return (
    <>
      <button
        ref={btnRef}
        id="usage"
        type="button"
        className={"ib tipB cn-credit-btn" + (open ? " is-open" : "")}
        data-credit-state={viewState}
        data-tip={tip}
        aria-label={tip}
        aria-expanded={open}
        aria-controls="creditPop"
        onClick={toggle}
      >
        {!isGuest && !isByok ? (
          <>
            <CoinIcon />
            <span className="cn-credit-num tnum">{formatCredits(account.balance)}</span>
            {isPausedState ? <span className="cn-credit-pause">已暂停生成</span> : null}
            {isLow ? <i className="cn-credit-dot" aria-hidden="true" /> : null}
          </>
        ) : (
          <span className={"cn-credit-word" + (isByok ? " is-key" : "")}>
            {isByok ? "自带 Key" : "登录"}
          </span>
        )}
      </button>
      {portalHost ? createPortal(popover, portalHost) : null}
    </>
  );
}
