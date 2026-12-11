/**
 * 首次拆分的说明卡（只对未登录用户、只提示一次）：图片工具条点「拆分图层」时弹。
 * 主按钮「登录用积分」打开现有登录门槛；次按钮「用自己的 Key」去「设置 → 通用 → 自带 Key」。
 * 已登录用户不会看到这张卡（直接开拆，积分不够交给工具条置灰 + 报价原因）。
 * 文案 / 本地标记在 splitFirstRun.ts，这里只管长什么样。
 */
import { markSplitFirstRunSeen, openSplitOwnKeySettings, splitFirstRunCopy } from "../splitFirstRun";
import { openShellLogin } from "../cloudState";
import { openModal } from "./overlay";
import { Icon } from "./Icon";
import "./split-first-run.css";

export function openSplitFirstRun() {
  // 展示即标记：Esc / 点遮罩关掉也算提示过，下次不再弹（需求：只提示这一次）
  markSplitFirstRunSeen();
  const copy = splitFirstRunCopy();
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
      <div className="sfr-acts">
        <button type="button" className="sfr-btn" onClick={() => { markSplitFirstRunSeen(); close(); openSplitOwnKeySettings(); }}>{copy.keyLabel}</button>
        <button type="button" className="sfr-btn primary" onClick={() => { markSplitFirstRunSeen(); close(); openShellLogin(); }}>{copy.loginLabel}</button>
      </div>
      <p className="sfr-foot">{copy.footer}</p>
    </div>
  ), "split-first-run");
}
