/**
 * 问答卡（紧凑版）：只把第一题铺成 2–4 个纵向选项按钮，点一下立即提交继续；
 * 多题时下面一行「还有 N 个问题，选完继续」，也可以直接在输入框里打字；已答 / 已跳过收成一行。
 * 数据结构仍走 ./qa.ts（QaCard / answerText），不改协议。
 */
import { Icon } from "../ui/Icon";
import { answerOf, type QaCard } from "./qa";
import "./message-cards.css";

/** 没有描述时的静态说明（按选项文案匹配）；都对不上就保底「选这个继续」 */
const OPTION_DESC: Array<[RegExp, string]> = [
  [/重新生成|重做/, "按审查意见改提示词重做"],
  [/先不重做/, "保留这批结果继续下一步"],
  [/满意|符合要求|继续下一步/, "这批通过，继续下一步"],
  [/痛点|推荐顺序/, "推荐，转化型详情页常用顺序"],
  [/场景|讲故事/, "通勤、运动、出差各一屏"],
  [/你来说/, "直接在下面打字"],
  [/小红书/, "竖版封面 3:4"],
  [/电商主图/, "1:1 主图"],
  [/详情页/, "详情页 6 屏"],
];
const describe = (option: string): string => {
  for (const [re, text] of OPTION_DESC) if (re.test(option)) return text;
  return "选这个继续";
};

export function QaCardView({ card, busy, onSubmit, onSkip, onPick, hideQuestion }: {
  card: QaCard;
  busy: boolean;
  onChange?: (c: QaCard) => void;
  onSubmit: () => void;
  onSkip: () => void;
  /** 点选项立即答题（带上第几题）；不传就退回旧的「勾选 + 提交」入口 */
  onPick?: (option: string, questionIndex: number) => void;
  /** 正文里已经写过同一句问题（老消息）时不再重复一遍 */
  hideQuestion?: boolean;
}) {
  const open = card.status === "open";
  const confirm = card.kind === "confirm";
  const total = card.questions.length;
  const first = card.questions[0];
  const options = (first?.options || []).slice(0, 4);
  const answers = card.questions.map((_, qi) => answerOf(card, qi)).filter(Boolean);
  const head = confirm ? "结果确认" : "先确认一下";
  if (!open) {
    const label = card.status === "answered" ? (confirm ? "已反馈" : "已回答") : "已跳过";
    return <div className="ap2-qa qa-questionnaire is-done" data-qa={card.status} data-kind={confirm ? "confirm" : "ask"}>
      <div className="ap2-qa-done"><Icon name={card.status === "answered" ? "check" : "right"} size="xs" />
        <span>{label}{answers.length ? "：" + answers.join("；") : card.status === "skipped" ? "：交给助手决定" : ""}</span>
      </div>
    </div>;
  }
  return <div className="ap2-qa qa-questionnaire" data-qa={card.status} data-kind={confirm ? "confirm" : "ask"}>
    {hideQuestion ? null : <div className="ap2-qa-head">{head}{total > 1 ? <span className="ap2-qa-count tnum">{"1/" + total}</span> : null}</div>}
    {hideQuestion ? null : <div className="ap2-qa-q">{first?.q || "选一个继续"}</div>}
    <div className="ap2-qa-opts" role="group" aria-label="回答选项">
      {options.map((option) => <button key={option} type="button" className="ap2-qa-opt" disabled={busy}
        data-qa-option={option}
        onClick={() => {
          if (onPick) { onPick(option, 0); return; }
          onSubmit();
        }}>
        <span className="ap2-qa-opt-t">{option}</span>
        <small className="ap2-qa-opt-d">{describe(option)}</small>
      </button>)}
    </div>
    {total > 1 ? <div className="ap2-qa-more">还有 {total - 1} 个问题，选完继续</div> : null}
    <div className="ap2-qa-foot">
      <span>或者直接在下面打字</span>
      <button className="ap2-qa-skip" type="button" disabled={busy} onClick={onSkip}>{confirm ? "先不重做，继续" : "跳过，你来决定"}</button>
    </div>
  </div>;
}
