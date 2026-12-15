/** 协作里显示给用户看的名字：优先昵称（去首尾空白），没有昵称就按位置叫「协作者 N」。 */
export function collabMemberLabel(name: unknown, index = 0): string {
  const clean = typeof name === "string" ? name.trim() : name == null ? "" : String(name).trim();
  const n = Math.max(0, Number(index) || 0);
  return clean || "协作者 " + (n + 1);
}
