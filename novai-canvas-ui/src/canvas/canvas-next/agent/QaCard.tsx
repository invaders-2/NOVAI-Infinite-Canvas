/**
 * 问答卡（紧凑版）：卡片内部按题号逐题走，切题不提交。
 *   · 单选：点选项 = 选中该题；不是最后一题就进下一题，最后一题直接提交；
 *   · 多选（q.multi）：点选项只 toggle，底部「继续」进下一题、最后一题是「提交回答」；
 *   · 选项超过 4 个先铺 4 个，底部「更多 N 个」展开全部（后端最多给 6 个），展开后可再收起；
 *   · 「其他（可不填）」输入框按回车同样进下一题 / 提交；
 *   · 已答 / 已跳过收成一行摘要。
 * 选项小字只认数据里的 q.descs（没有就不显示，不再按文案猜）。
 * 后端给了 q.recommended 时在该选项后标灰色「推荐」，跳过链接变成「跳过，按推荐来」：
 * 跳过时把推荐项填进没答的题再按正常回答提交（后端没给推荐时行为完全不变）。
 * 数据结构仍走 ./qa.ts（QaCard / answerText / togglePick），不改协议。
 */
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Icon } from "../ui/Icon";
import { answerOf, applyRecommendations, hasRecommendation, togglePick, type QaCard } from "./qa";
import "./message-cards.css";

/** 默认先铺 4 个选项，多的收进「更多 N 个」 */
const OPTION_FOLD = 4;

export function QaCardView({ card, busy, hideQuestion, onChange, onDone, onSkip }: {
  card: QaCard;
  busy: boolean;
  /** 正文里已经写过第一题（老消息）时不再重复一遍：只挡第 1 题的题面，后面几题照常显示 */
  hideQuestion?: boolean;
  /** 只改卡片（选中 / 其他输入框），不提交 */
  onChange: (card: QaCard) => void;
  /** 提交这一轮回答（最后一题选完 / 多选点「提交回答」/ 输入框回车） */
  onDone: (card: QaCard) => void;
  onSkip: () => void;
}) {
  const open = card.status === "open";
  const confirm = card.kind === "confirm";
  const total = card.questions.length;
  const [active, setActive] = useState(0);
  const [more, setMore] = useState(false);
  /* 卡片对象每选一次都是新引用，不能拿它当重置条件；只有整套问题换了（重新出题）才回到第一题 */
  const qKey = card.questions.map((item) => item.q).join("\u0001");
  useEffect(() => { setActive(0); setMore(false); }, [qKey]);
  /* 主列表按签名跳过重渲时 props 可能落后一拍（输入框只换了几个字签名就不变）：
     改动先写进 ref，提交读 ref，不读可能过期的 props */
  const latest = useRef(card);
  latest.current = card;

  const qi = Math.min(active, Math.max(0, total - 1));
  const q = card.questions[qi];
  const options = q?.options || [];
  const other = card.other || [];
  const picked = card.picks?.[qi] || [];
  const multi = q?.multi === true;
  const last = qi >= total - 1;
  const shown = more ? options : options.slice(0, OPTION_FOLD);
  /** 当前题的推荐项（对不上选项就当作没有）；跳过的文案和提交都以它为准 */
  const recommended = q?.recommended && options.includes(q.recommended) ? q.recommended : "";
  /** 整张卡有推荐才改跳过文案：跳过提交的是所有没答的题的推荐项 */
  const canRecommend = !confirm && hasRecommendation(card);

  const put = (next: QaCard) => { latest.current = next; onChange(next); };
  const nextQuestion = () => { setMore(false); setActive(qi + 1); };
  const pick = (option: string) => {
    if (busy) return;
    const next = togglePick(latest.current, qi, option);
    if (multi) { put(next); return; }
    if (last) { onDone(next); return; }
    put(next);
    nextQuestion();
  };
  const goOn = () => { if (busy) return; if (last) onDone(latest.current); else nextQuestion(); };
  const setOther = (value: string) => {
    const base = latest.current;
    put({ ...base, other: (base.other || []).map((text, index) => (index === qi ? value : text)) });
  };
  const onOtherKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    goOn();
  };
  /** 跳过：后端给了推荐就按推荐项提交（没答的题补上推荐），没给推荐保持原来的跳过 */
  const skip = () => {
    if (busy) return;
    if (confirm) { onSkip(); return; }
    const next = applyRecommendations(latest.current);
    if (next === latest.current) { onSkip(); return; }
    latest.current = next;
    onChange(next);
    onDone(next);
  };

  if (!open) {
    const answers = card.questions.map((_, index) => answerOf(card, index)).filter(Boolean);
    const label = card.status === "answered" ? (confirm ? "已反馈" : "已回答") : "已跳过";
    return <div className="ap2-qa qa-questionnaire is-done" data-qa={card.status} data-kind={confirm ? "confirm" : "ask"}>
      <div className="ap2-qa-done"><Icon name={card.status === "answered" ? "check" : "right"} size="xs" />
        <span>{label}{answers.length ? "：" + answers.join("；") : card.status === "skipped" ? "：交给助手决定" : ""}</span>
      </div>
    </div>;
  }

  return <div className="ap2-qa qa-questionnaire" data-qa={card.status} data-kind={confirm ? "confirm" : "ask"} data-qa-active={qi}>
    {/* 单题不铺头部标签（原型 v2 只有选项）；多题 / 结果确认才显示题号进度 */}
    {total > 1 || confirm ? <div className="ap2-qa-head">
      <span>{confirm ? "结果确认" : "先确认一下"}</span>
      {total > 1 ? <span className="ap2-qa-count tnum">{qi + 1 + "/" + total}</span> : null}
    </div> : null}
    {/* 正文只写过第一题：只在第 1 题藏题面，active 到第 2 题及以后照常显示 */}
    {hideQuestion && qi === 0 ? null : <div className="ap2-qa-q">{q?.q || "选一个继续"}</div>}
    <div className="ap2-qa-opts" role="group" aria-label="回答选项">
      {shown.map((option) => {
        const on = picked.includes(option);
        const desc = q?.descs?.[option];
        return <button key={option} type="button" className="ap2-qa-opt" disabled={busy}
          data-qa-option={option} aria-pressed={on ? "true" : undefined}
          onClick={() => pick(option)}>
          <span className="ap2-qa-opt-t">{option}{option === recommended ? <span className="ap2-qa-rec" data-qa-rec="1">推荐</span> : null}</span>
          {desc ? <small className="ap2-qa-opt-d">{desc}</small> : null}
          {on ? <span className="ap2-qa-opt-ck" aria-hidden="true"><Icon name="check" size="xs" /></span> : null}
        </button>;
      })}
    </div>
    {options.length > OPTION_FOLD ? <button className="ap2-qa-more" type="button" disabled={busy} onClick={() => setMore((value) => !value)}>
      {more ? "收起" : "更多 " + (options.length - OPTION_FOLD) + " 个"}
    </button> : null}
    <input className="ap2-qa-other" type="text" value={other[qi] || ""} placeholder="其他（可不填）"
      aria-label="其他（可不填）" disabled={busy}
      onChange={(event) => setOther(event.target.value)} onKeyDown={onOtherKey} />
    <div className="ap2-qa-foot">
      {multi ? <button className="ap2-qa-next" type="button" disabled={busy} onClick={goOn}>{last ? "提交回答" : "继续"}</button> : null}
      <button className="ap2-qa-skip" type="button" disabled={busy} onClick={skip}>{confirm ? "先不重做，继续" : canRecommend ? "跳过，按推荐来" : "跳过，你来决定"}</button>
    </div>
  </div>;
}
