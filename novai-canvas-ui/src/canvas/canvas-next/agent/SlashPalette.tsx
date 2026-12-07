/**
 * 输入框里打 / 打开的命令面板：复用 @ 面板的 DOM 与类名（.mention-palette.ap2-mention / .ap2-mp-*）。
 * 上组是命令（填一句可编辑指令，或清空上下文），下组是已启用的技能；底部一行是联网搜索开关。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { IconWorld } from "@tabler/icons-react";
import { Icon, type IconName } from "../ui/Icon";
import { useAgent, type AgentState, type Skill } from "./state";

export type SlashCommand = { id: string; title: string; desc: string; icon: IconName; instruction: string };

export const SLASH_COMMANDS: SlashCommand[] = [
  { id: "parse-storyboard", title: "解析分镜", desc: "把选中的视频拆成分镜表", icon: "grid", instruction: "把选中的视频按镜头拆成分镜表：每行一个镜头，标出时间码、景别、运镜和画面描述" },
  { id: "main-image", title: "做主图", desc: "按平台出一套主图", icon: "image", instruction: "用选中的产品图做一套电商主图：白底和场景各一版，按平台常用尺寸出图" },
  { id: "detail-page", title: "详情页", desc: "文案 + 逐屏出图", icon: "layers", instruction: "给这个产品做一套详情页：先写 6 屏文案，再逐屏出图，排到画布上" },
  { id: "tidy-canvas", title: "整理画布", desc: "按流程自动排版", icon: "layoutgrid", instruction: "把画布上的节点按执行顺序整理好，生成结果排在对应步骤右边，间距对齐" },
  { id: "clear-context", title: "清空上下文", desc: "开始新话题，画布不动", icon: "x", instruction: "" },
];

type Row = { key: string; kind: "cmd" | "skill"; title: string; desc: string; icon: IconName; command?: SlashCommand; skill?: Skill };

export function SlashPalette({ a, webOn, webPlugin, skillIcon, onCommand, onPickSkill, onWeb, onClose, width }: {
  a: AgentState;
  webOn: boolean;
  webPlugin: boolean;
  skillIcon?: (skill: Skill) => ReactNode;
  onCommand: (command: SlashCommand) => void;
  onPickSkill: (name: string) => void;
  onWeb: (on: boolean) => void;
  onClose: () => void;
  width?: number;
}) {
  // 弹层内容只在打开时渲染一次：订阅 AgentState，技能列表打开后才回来时也要跟着更新
  useAgent(a);
  const skills = a.skillsOn();
  const activeSkill = a.skill;
  const [q, setQ] = useState("");
  const [hi, setHi] = useState(0);
  /** 开关状态放在弹层自己身上：openPop 的内容不会因父组件重渲染，父组件的值只当初始值 */
  const [web, setWeb] = useState(webPlugin);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const kw = q.trim().toLocaleLowerCase();
  const hit = (text: string) => !kw || text.toLocaleLowerCase().includes(kw);
  const commands = SLASH_COMMANDS.filter((c) => hit(c.title + c.desc));
  const rows: Row[] = [
    ...commands.map((c): Row => ({ key: "cmd:" + c.id, kind: "cmd", title: c.title, desc: c.desc, icon: c.icon, command: c })),
    ...skills.filter((k) => hit(k.name + k.desc)).map((k): Row => ({ key: "skill:" + k.name, kind: "skill", title: k.name, desc: k.desc, icon: "sparkle", skill: k })),
  ];
  useEffect(() => { setHi(0); }, [q]);
  useEffect(() => {
    const row = listRef.current?.querySelector<HTMLElement>('[data-active="1"]');
    row?.scrollIntoView({ block: "nearest" });
  }, [hi, q]);
  const pick = (row?: Row) => {
    if (!row) return;
    if (row.kind === "skill" && row.skill) onPickSkill(row.skill.name);
    else if (row.command) onCommand(row.command);
  };
  const onKeyDown = (event: React.KeyboardEvent) => {
    event.stopPropagation();
    // 中文输入法组字期间的回车（isComposing / keyCode 229）是选词，不是提交
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!rows.length) return;
      setHi((value) => (value + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length);
      return;
    }
    if (event.key === "Enter") { event.preventDefault(); pick(rows[hi]); return; }
    if (event.key === "Escape") { event.preventDefault(); onClose(); }
  };
  const pickClass = (row: Row, index: number) => "mi ap2-mp-item" + (index === hi ? " active" : "") + (row.kind === "skill" && activeSkill === row.skill?.name ? " on" : "");
  let lastGroup = "";
  return <div className="mention-palette ap2-mention ap2-slash" data-slash-palette="1" style={{ width }} onKeyDown={onKeyDown}>
    <div className="pal-s ap2-slash-search">
      <Icon name="search" size="s" />
      <input
        ref={searchRef}
        autoFocus
        aria-label="搜索命令和技能"
        placeholder="搜索命令和技能"
        value={q}
        onChange={(event) => setQ(event.target.value)}
      />
    </div>
    <div className="mention-results ap2-mp-list" ref={listRef}>
      {rows.map((row, index) => {
        const group = row.kind === "cmd" ? "命令" : "技能";
        const head = group !== lastGroup ? <div className="mh" key={"h:" + group}>{group}</div> : null;
        lastGroup = group;
        return <span key={row.key}>{head}<button
          type="button"
          data-active={index === hi ? "1" : undefined}
          data-slash-id={row.kind === "cmd" ? row.command?.id : row.skill?.name}
          className={pickClass(row, index)}
          onMouseEnter={() => setHi(index)}
          onClick={() => pick(row)}
        >
          {row.kind === "skill" && skillIcon ? skillIcon(row.skill!) : <span className={"ap2-mp-th is-icon" + (row.kind === "skill" ? " is-skill" : "")}><Icon name={row.icon} size="s" /></span>}
          <span className="ap2-mp-copy">
            <span className="ap2-mp-name">{row.title}</span>
            <span className="ap2-mp-desc">{row.desc}</span>
          </span>
          <span className="ap2-mp-kind">{row.kind === "cmd" ? "/" : row.skill?.src || "技能"}</span>
        </button></span>;
      })}
      {!skills.length && !kw ? <><div className="mh">技能</div><div className="row ap2-mp-state"><span>还没有启用的技能 · 在「更多 → 管理技能」里添加</span></div></> : null}
      {!rows.length ? <div className="row ap2-mp-state"><span>没有匹配的命令或技能</span></div> : null}
    </div>
    <div className="ap2-slash-foot">
      <button className="ap2-slash-web" type="button" role="switch" aria-checked={web} data-on={web ? "1" : "0"} data-available={webOn ? "1" : "0"}
        title={webOn ? "本轮联网搜索公开网页并读取正文" : "先在 设置 → 通用 打开画布助手联网"}
        onClick={() => { const next = !web; setWeb(next); onWeb(next); requestAnimationFrame(() => searchRef.current?.focus()); }}>
        <IconWorld size={13} stroke={1.7} />
        <span>联网搜索</span>
        <i className="ap2-slash-switch" aria-hidden="true" />
      </button>
      <span className="ap2-slash-hint"><kbd>↑</kbd><kbd>↓</kbd> 选择 · <kbd>回车</kbd> 使用 · <kbd>Esc</kbd> 关闭</span>
    </div>
  </div>;
}