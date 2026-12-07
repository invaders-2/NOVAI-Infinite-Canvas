/**
 * 问答卡「其他（可不填）」输入框的 IME 安全逻辑。
 *
 * 中文输入法组字期间每次按键都会触发 onChange：直接写回父级状态（受控 input）会把没上屏的拼音
 * 回写成字母，回车还会把拼音当成答案提交。所以组字期间只写组件本地 draft，compositionend 才一次性同步；
 * 回车的 IME 判定（isComposing / keyCode 229）也收在这一份里，QaCard 只负责接线。
 */
import type { QaCard } from "./qa";

/** 组字状态：ref 而不是 state，「当前是否在组字」不能因为重渲丢一拍 */
export type QaComposingRef = { current: boolean };

/** 只需要这两个字段：React 合成事件的原生事件也有它们 */
export type QaImeEvent = { isComposing?: boolean; keyCode?: number };

export type QaOtherKeyEvent = QaImeEvent & {
  key: string;
  preventDefault: () => void;
  stopPropagation: () => void;
};

/** 这次按键 / 这次输入是不是还在输入法组字里（含 Chromium 的 keyCode === 229） */
export function isImeComposing(composing: QaComposingRef, event?: QaImeEvent): boolean {
  if (composing && composing.current) return true;
  if (!event) return false;
  return event.isComposing === true || event.keyCode === 229;
}

/** 写第 index 题的「其他」值；base.other 比题数短时补空串（老卡片 / 切题都安全） */
export function withOtherValue(base: QaCard, index: number, value: string, total = 0): QaCard {
  const source = Array.isArray(base.other) ? base.other : [];
  const size = Math.max(source.length, index + 1, Math.floor(Number(total) || 0));
  const other: string[] = [];
  for (let i = 0; i < size; i += 1) other.push(i === index ? value : (source[i] || ""));
  return { ...base, other };
}

/** 把输入框 draft 合并进卡片；内容一致时返回原对象（不制造无意义的重渲） */
export function withDraftMerged(base: QaCard, index: number, draft: string, total = 0): QaCard {
  const current = (Array.isArray(base.other) ? base.other : [])[index] || "";
  return current === draft ? base : withOtherValue(base, index, draft, total);
}

export type QaOtherInputDeps = {
  composing: QaComposingRef;
  writeDraft: (value: string) => void;
  /** 同步到父级（只改卡片，不提交） */
  commit: (value: string) => void;
  /** 回车：进下一题 / 提交这一轮 */
  submit: () => void;
};

export type QaOtherInputHandlers = {
  onCompositionStart: () => void;
  onCompositionEnd: (value: string) => void;
  onChange: (value: string, event?: QaImeEvent) => void;
  /** 返回 true = 这次回车被当成提交处理了 */
  onKeyDown: (event: QaOtherKeyEvent) => boolean;
};

export function qaOtherInputHandlers(deps: QaOtherInputDeps): QaOtherInputHandlers {
  return {
    onCompositionStart() {
      deps.composing.current = true;
    },
    onCompositionEnd(value: string) {
      deps.composing.current = false;
      deps.writeDraft(value);
      deps.commit(value);
    },
    onChange(value: string, event?: QaImeEvent) {
      deps.writeDraft(value);
      // 组字期的中间态只留在本地，绝不外发：外发就是受控 input 回写拼音字母的根因
      if (!isImeComposing(deps.composing, event)) deps.commit(value);
    },
    onKeyDown(event: QaOtherKeyEvent) {
      event.stopPropagation();
      // 输入法选词的回车（229 / isComposing）交给输入法自己处理，不能进下一题、也不能提交
      if (isImeComposing(deps.composing, event)) return false;
      if (event.key !== "Enter") return false;
      event.preventDefault();
      deps.submit();
      return true;
    },
  };
}
