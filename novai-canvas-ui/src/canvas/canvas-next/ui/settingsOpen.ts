/**
 * 解析失败时 toast 上的「点这里打开画布设置」要打开设置、并展开「优化提示词 / 解析」那一项。
 * 设置弹窗在 Chrome.tsx，parseMedia 直接 import 会和 Chrome → GenPanel → parseMedia 形成循环，
 * 所以反过来由 Chrome 挂载时把入口注册进来。
 */
type CanvasSettingsOpener = () => void;

let opener: CanvasSettingsOpener | null = null;

export function registerCanvasSettingsOpener(fn: CanvasSettingsOpener | null): void {
  opener = fn;
}

export function openCanvasSettings(): void {
  opener?.();
}
