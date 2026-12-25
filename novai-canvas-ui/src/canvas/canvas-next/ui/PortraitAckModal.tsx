/**
 * 首次人物形象替换协议确认弹窗（方案一 · 无灰色底框）。
 * 签署一次后永久生效，后续生成不再弹窗；取消/Esc/点遮罩安全返回 false。
 */
import { useEffect, useState } from "react";
import { PORTRAIT_ACK_VERSION, recordPortraitAck } from "../portraitAck";
import { Icon } from "./Icon";
import { openModal } from "./overlay";
import "./portrait-ack.css";

function PortraitAckBody({ onClose, onResolve }: { onClose: () => void; onResolve: (accepted: boolean) => void }) {
  const [checked, setChecked] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => () => { onResolve(false); }, [onResolve]);

  const confirm = async () => {
    if (!checked || saving) return;
    setSaving(true);
    setErr("");
    const ok = await recordPortraitAck();
    if (!ok) {
      setSaving(false);
      setErr("保存签署状态失败，请稍后重试");
      return;
    }
    onResolve(true);
    onClose();
  };

  return (
    <div className="pam">
      <div className="pam-hd">
        <div className="pam-title-wrap">
          <span className="pam-ic" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
              <path d="M9 12l2 2 4-4" />
            </svg>
          </span>
          <div>
            <h3 className="pam-title">首次使用人物形象替换，请签署使用协议</h3>
            <p className="pam-sub">为保障肖像权与创作合规，首次使用时需确认以下条款。签署一次即可，后续生成不再重复提醒。</p>
          </div>
        </div>
        <button type="button" className="pam-x" aria-label="关闭" title="关闭" onClick={() => { onResolve(false); onClose(); }}>
          <Icon name="x" />
        </button>
      </div>

      <ul className="pam-rules">
        <li>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="9" />
            <path d="M9 12l2 2 4-4" />
          </svg>
          <span><strong>合法授权来源</strong>：参考人物仅限您本人、已获得明确书面授权的肖像，或完全虚构的原创角色。</span>
        </li>
        <li>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="9" />
            <path d="M15 9l-6 6M9 9l6 6" />
          </svg>
          <span><strong>禁止违规用途</strong>：严禁用于未经授权的他人/公众人物、身份冒充、欺诈、诽谤或色情低俗内容。</span>
        </li>
        <li>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
            <polyline points="14 2 14 8 20 8" />
          </svg>
          <span><strong>合规留痕与责任</strong>：本次确认与生成将按角色一致性方式处理并留存合规记录，相关使用责任由使用者自行承担。</span>
        </li>
      </ul>

      <div>
        <button
          type="button"
          className={"pam-terms-toggle" + (expanded ? " expanded" : "")}
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="9 18 15 12 9 6" />
          </svg>
          <span>查看完整《Shotpad 人物形象与角色一致性使用协议》（{PORTRAIT_ACK_VERSION}）</span>
        </button>
        {expanded ? (
          <div className="pam-terms">
            <p>1. 您在使用 Shotpad 进行人物角色一致性生成或形象替换时，承诺所上传及引用的全部肖像素材均具有合法来源，且不侵犯任何第三方的肖像权、隐私权、名誉权及知识产权。</p>
            <p>2. 严禁利用本功能制作、传播涉及未经授权自然人、未成年人、公众人物的误导性内容，或用于身份冒用、金融欺诈、虚假新闻及任何违反适用法律法规的场景。</p>
            <p>3. 为配合内容安全治理与合规核查，系统会在您签署本协议后记录签署时间、协议版本号及安全审核摘要；若检测到违规内容或收到权利人投诉，Shotpad 有权中止生成并依法处置。</p>
          </div>
        ) : null}
      </div>

      <label className="pam-ack">
        <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
        <span className="pam-box" aria-hidden="true">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="20 6 9 17 4 12" />
          </svg>
        </span>
        <span className="pam-ack-tx">我已阅读并同意上述使用协议，确认素材已获合法授权或为虚构角色</span>
      </label>

      {err ? <p className="pam-err">{err}</p> : null}

      <div className="pam-acts">
        <button type="button" className="pam-btn" onClick={() => { onResolve(false); onClose(); }}>取消</button>
        <button type="button" className="pam-btn primary" disabled={!checked || saving} onClick={() => { void confirm(); }}>
          {saving ? "签署中…" : "签署并继续生成"}
        </button>
      </div>
    </div>
  );
}

export function promptPortraitAckModal(): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (accepted: boolean) => {
      if (settled) return;
      settled = true;
      resolve(accepted);
    };
    openModal((close) => <PortraitAckBody onClose={close} onResolve={settle} />, "portrait-ack-modal");
  });
}
