/**
 * 节点编辑器展开 / 收起入口图标：Boss 给的图形（viewBox 1024，两个圆角钩子）。
 * 填充用 currentColor 跟随主题（他给的 #14101C 在深色主题下几乎看不见），尺寸按 16 传，视觉重量跟旁边线性图标一致。
 */
export function PromptFullscreenIcon({ size = 16 }: { size?: number }) {
  return (
    <svg viewBox="0 0 1024 1024" width={size} height={size} fill="currentColor" aria-hidden="true" focusable="false">
      <path d="M256 170.666667a128 128 0 0 0-128 128v213.333333a42.666667 42.666667 0 1 0 85.333333 0V298.666667a42.666667 42.666667 0 0 1 42.666667-42.666667h213.333333a42.666667 42.666667 0 1 0 0-85.333333H256z m512 682.666666a128 128 0 0 0 128-128v-170.666666a42.666667 42.666667 0 1 0-85.333333 0v170.666666a42.666667 42.666667 0 0 1-42.666667 42.666667h-192a42.666667 42.666667 0 1 0 0 85.333333H768z" />
    </svg>
  );
}

/** 收起图标：同款 viewBox / 圆角笔触 / currentColor，两支对角箭头向中心收拢。 */
export function PromptCollapseIcon({ size = 16 }: { size?: number }) {
  return (
    <svg viewBox="0 0 1024 1024" width={size} height={size} fill="currentColor" aria-hidden="true" focusable="false">
      <path d="M200 200L440 440M440 440H300M440 440V300" fill="none" stroke="currentColor" strokeWidth="84" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M824 824L584 584M584 584H724M584 584V724" fill="none" stroke="currentColor" strokeWidth="84" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
