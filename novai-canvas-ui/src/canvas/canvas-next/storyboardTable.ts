/**
 * 分镜表的建表口径（前端唯一一份）：标题、模板列、起止列的角色、带首帧默认创意视图。
 * 后端 main.py 的 canvas_analyze_storyboard_meta 与这里对照（tests/test_agent_parse_storyboard.py）。
 * 纯数据 + 纯函数，不碰 DOM，便于测试直接 import。
 */
export const PARSE_TEMPLATE_IDS = ["storyboard", "ecom", "lite"] as const;
export type ParseTemplate = (typeof PARSE_TEMPLATE_IDS)[number];

export const TABLE_TITLE = "解析 · 分镜表";
/** 分镜表：视频节点右侧，宽 1240 高 360 */
export const TABLE_W = 1240;
export const TABLE_H = 360;
/** 建表占位用的 12 列表头（和后端契约一致）；响应里的 columns 会整列替换它 */
export const TABLE_COLUMNS = ["镜号", "时长", "画面描述", "角色", "角色描述", "景别", "情绪", "光影氛围", "音效", "对白", "分镜提示词", "视频运动提示词"];

/**
 * 分镜模板（「更多 › 解析设置」）：列与后端 CANVAS_ANALYZE_TEMPLATES 一致。
 * 首帧由后端按每镜开始时间截图，起止由后端按模型给的 start/end 算。
 */
export const PARSE_TEMPLATES: Array<{ id: ParseTemplate; label: string; desc: string; columns: string[] }> = [
  { id: "storyboard", label: "完整分镜", desc: "16 列，含首帧、起止、机位、运镜",
    columns: ["镜号", "首帧", "起止", "时长", "画面描述", "角色", "角色描述", "景别", "机位", "运镜", "情绪", "光影氛围", "音效", "对白", "分镜提示词", "视频运动提示词"] },
  { id: "ecom", label: "电商短视频", desc: "多出卖点、字幕文案、音乐",
    columns: ["镜号", "首帧", "起止", "时长", "画面描述", "景别", "机位", "运镜", "卖点", "字幕文案", "音乐", "分镜提示词", "视频运动提示词"] },
  { id: "lite", label: "精简", desc: "7 列，只留出图要用的",
    columns: ["镜号", "首帧", "起止", "画面描述", "景别", "运镜", "分镜提示词"] },
];
export const templateColumns = (id: ParseTemplate): string[] => PARSE_TEMPLATES.find((x) => x.id === id)?.columns || TABLE_COLUMNS;

/** 「起止」只是给人看的时间码，不该拼进出图提示词：列用途固定为「不使用」 */
export function storyboardRoles(columns: string[]): string[] | undefined {
  const roles = columns.map((c) => (c === "起止" ? "skip" : ""));
  return roles.some(Boolean) ? roles : undefined;
}
/** 带首帧的分镜表默认打开创意视图（卡片墙）；老 12 列没有图，留在表格视图 */
export function storyboardView(columns: string[]): "card" | undefined {
  return columns.includes("首帧") ? "card" : undefined;
}
export type StoryboardTable = {
  kind: "table"; version: 1; title: string; columns: string[]; rows: string[][];
  roles?: string[]; view?: "card";
};
export function storyboardTableData(columns: string[], rows: string[][], title = TABLE_TITLE): StoryboardTable {
  const cols = [...columns];
  const roles = storyboardRoles(cols);
  const view = storyboardView(cols);
  return {
    kind: "table", version: 1, title: title || TABLE_TITLE, columns: cols,
    rows: rows.map((row) => cols.map((_, i) => String(row?.[i] ?? ""))),
    ...(roles ? { roles } : {}),
    ...(view ? { view } : {}),
  };
}
