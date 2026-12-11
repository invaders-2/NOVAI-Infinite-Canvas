/**
 * 首次拆分的说明卡（只提示一次）：图片工具条点「拆分图层」时弹。
 * 「用积分继续」直接开始这次拆分；「去设置填 Key」走外壳的 open-settings（tab=own-key）。
 * 文案 / 本地标记在 splitFirstRun.ts，这里只管长什么样。
 */
import { markSplitFirstRunSeen, openSplitOwnKeySettings, splitFirstRunCopy } from "../splitFirstRun";
import { openModal } from "./overlay";
import { Icon } from "./Icon";
import "./split-first-run.css";

export function openSplitFirstRun(opts: { available: boolean; reason?: string; onContinue: () => void }) {
  // 展示即标记：Esc / 点遮罩关掉也算提示过，下次不再弹（需求：只提示这一次）
  markSplitFirstRunSeen();
  const copy = splitFirstRunCopy(opts.available, opts.reason || "");
  openModal((close) => (
    <div className="sfr">
      <button type="button" className="sfr-x" aria-label="关闭" title="关闭" onClick={close}><Icon name="x" /></button>
      <span className="sfr-ic"><Icon name="layers" /></span>
      <h3>{copy.title}</h3>
      <p className="sfr-lead">{copy.intro}</p>
      <div className="sfr-opts">
        <div className="sfr-opt">
          <span className="sfr-opt-ic"><Icon name="sparkle" /></span>
          <span className="sfr-opt-tx"><b>{copy.creditsTitle}</b><span>{copy.creditsDesc}</span></span>
        </div>
        <div className="sfr-opt">
          <span className="sfr-opt-ic"><Icon name="settings" /></span>
          <span className="sfr-opt-tx"><b>{copy.ownKeyTitle}</b><span>{copy.ownKeyDesc}</span></span>
        </div>
      </div>
      {copy.primaryDisabled && copy.primaryHint ? <p className="sfr-hint"><Icon name="alert" />{copy.primaryHint}</p> : null}
      <div className="sfr-acts">
        <button type="button" className="sfr-btn" onClick={() => { markSplitFirstRunSeen(); close(); openSplitOwnKeySettings(); }}>{copy.secondaryLabel}</button>
        <button type="button" className="sfr-btn primary" disabled={copy.primaryDisabled} title={copy.primaryDisabled ? copy.primaryHint : ""} onClick={() => { markSplitFirstRunSeen(); close(); opts.onContinue(); }}>{copy.primaryLabel}</button>
      </div>
      <p className="sfr-foot">{copy.footer}</p>
    </div>
  ), "split-first-run");
}
