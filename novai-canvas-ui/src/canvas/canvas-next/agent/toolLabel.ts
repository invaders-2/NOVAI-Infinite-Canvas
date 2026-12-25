/**
 * 工具名 → 中文动作名（任务步骤行 / 「在做什么」那一行）
 *
 * 同一个工具在上游有几种写法，画布助手面板统一收敛成人话，不能把原始工具名摆给用户：
 *   mcp:shotpad/shotpad_create_node · mcp__shotpad__shotpad_create_node · shotpad_create_node · create_node
 *   以及 2026-12-25 之前的 mcp:novai/novai_* 旧写法。
 * 先剥 MCP 命名空间与 shotpad_ / novai_ 前缀再查表；查不到就用调用方给的描述（描述也没有才退回工具体名）。
 */

/** 已知工具 → 中文动作（键是剥掉命名空间后的工具名，动词在前 / 名词在前的写法都收） */
export const STEP_LABEL: Record<string, string> = {
  // 画布结构
  create_node: "创建节点", node_create: "创建节点",
  update_node: "更新节点", node_update: "更新节点",
  delete_node: "删除节点", node_delete: "删除节点",
  move_nodes: "移动节点",
  connect_nodes: "连线", link_nodes: "连线",
  disconnect_nodes: "断开连线",
  arrange_canvas: "整理画布",
  canvas_action: "画布操作",
  get_canvas: "读取画布", canvas_get: "读取画布",
  list_canvases: "读取画布", canvas_list: "读取画布",
  create_canvas: "新建画布", canvas_create: "新建画布",
  read_node: "读取节点",
  search_canvas: "查找节点",
  read_table: "读取表格",
  canvas_diff: "对比画布改动",
  recall_step: "取回步骤结果",
  // 生成
  generate_image: "生成图片", image_generate: "生成图片",
  generate_video: "生成视频", video_generate: "生成视频",
  run_generation: "执行生成",
  batch_generate: "批量生成", run_batch: "批量生成",
  run_downstream: "执行下游生成",
  mux_audio: "合成音轨",
  edit_timeline: "剪辑时间线",
  analyze_video: "解析分镜",
  depth_capture: "深度动作捕捉",
  // 素材 / 文件
  view_image: "查看图片", view_media: "查看图片",
  use_asset: "使用素材",
  save_asset: "存入素材库",
  save_product: "保存产品档案",
  export_nodes: "导出节点",
  import_files: "导入文件",
  write_html_report: "生成网页报告",
  write_xlsx: "生成表格文件",
  crop_image: "裁剪图片",
  edit_image: "编辑图片",
  upscale_image: "放大图片",
  annotate_node: "标注节点",
  // 任务 / 模型
  task_wait: "等待任务",
  check_task: "查询任务",
  query_models: "查询可用模型",
  // 记忆 / 技能 / 模板 / 网页
  remember: "写入记忆",
  forget: "删除记忆",
  activate_skill: "启用技能",
  install_skill: "安装技能",
  run_skill_script: "运行技能脚本",
  list_skills: "查看技能",
  list_templates: "查看模板",
  save_template: "保存模板",
  apply_template: "套用模板",
  refine_prompt: "改写提示词",
  review_table: "检查表格",
  web_search: "联网搜索",
  fetch_url: "读取网页",
  search_images: "搜索参考图",
  find_similar_images: "以图搜图",
  add_image_to_canvas: "把图片放到画布",
  analyze_image: "解析图片",
};

export const TOOL_NAMES = new Set(Object.keys(STEP_LABEL));

/** 看起来就是工具名（不是给人看的描述）：带了 MCP 命名空间、shotpad_ / novai_ 前缀，或整串都是 snake_case */
export function isToolToken(value: unknown): boolean {
  const text = String(value ?? "").trim();
  if (!text) return false;
  if (/^mcp[:_]/i.test(text) || text.includes("__") || /^(?:shotpad|novai)_/i.test(text)) return true;
  if (/[\u4e00-\u9fa5\s]/.test(text)) return false;
  return /^[a-z][a-z0-9]*(?:[_:][a-z0-9]+)+$/i.test(text);
}

/** 剥掉 MCP 命名空间（mcp:server/tool、mcp__server__tool）与 shotpad_ / novai_ 前缀，只留工具体名 */
export function normalizeToolName(value: unknown): string {
  let name = String(value ?? "").trim();
  if (!name) return "";
  name = name.split("/").pop() || name;
  name = name.split("__").pop() || name;
  name = name.replace(/^mcp[:_]+/i, "");
  while (/^(?:shotpad|novai)_/i.test(name)) name = name.replace(/^(?:shotpad|novai)_/i, "");
  return name;
}

/**
 * 工具 → 中文动作名。未知工具退回 fallback（描述或原名）；fallback 是原始工具名时只留工具体，
 * 保证面板里不会出现 mcp:shotpad/... 这种带命名空间的原名。
 */
export function toolLabel(tool: unknown, fallback?: unknown): string {
  const key = normalizeToolName(tool);
  const hit = key ? STEP_LABEL[key] : "";
  if (hit) return hit;
  const fb = String(fallback ?? "").trim();
  if (!fb) return "步骤";
  const fbKey = normalizeToolName(fb);
  const fbHit = fbKey ? STEP_LABEL[fbKey] : "";
  if (fbHit) return fbHit;
  return isToolToken(fb) ? fbKey || fb : fb;
}

/** 描述里夹着的原始工具名（mcp:shotpad/… / shotpad_… / 旧 novai_…）换成中文动作名；不认识的只留工具体，不再带命名空间 */
const RAW_TOOL_IN_TEXT = /(?:mcp[:_][^\s，。、；：（）()]+|(?:shotpad|novai)_[a-z0-9_]+)/gi;
const scrubToolTokens = (text: string): string =>
  text.replace(RAW_TOOL_IN_TEXT, (token) => STEP_LABEL[normalizeToolName(token)] || normalizeToolName(token));

/** 上游把工具调用写成「调用画布工具 shotpad_create_node」：直接换成动作名，不留工具体 */
const CALL_DESC = /^(?:调用画布工具|调用工具|执行)\s+(.+)$/;

/** 渲染步骤行用：后端给的人话描述优先（更具体），描述里带原始工具名时换成中文动作 */
export function toolStepLabel(tool: unknown, description?: unknown): string {
  const desc = String(description ?? "").trim();
  if (desc && !isToolToken(desc)) {
    const called = desc.match(CALL_DESC);
    const body = called ? called[1].trim() : "";
    if (body && isToolToken(body)) return toolLabel(body, "");
    return scrubToolTokens(desc);
  }
  return toolLabel(tool, desc);
}
