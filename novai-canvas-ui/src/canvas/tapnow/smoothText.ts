import { useEffect, useRef, useState } from "react";

/**
 * 逐字平滑追赶（用户 11-30 选 B）：后端一次推一整段也好、几个字也好，前端按稳定速度一个字一个字补上去；
 * 积压越多补得越快（约 0.45 秒追平），不会越落越远。回复正文和「思考中」展开的文字共用这一套。
 * 只对「出现时还在流式」的内容做动画；历史消息、刷新后的消息直接整段显示。
 */
export function useSmoothText(text: string, live: boolean): { shown: string; typing: boolean } {
  const st = useRef({ n: live ? 0 : text.length, f: 0, last: 0, anim: live, text });
  st.current.text = text;
  if (live) st.current.anim = true;
  const [, bump] = useState(0);
  useEffect(() => {
    const s = st.current;
    if (!s.anim) return;
    let raf = 0;
    const step = (now: number) => {
      const target = s.text;
      if (s.n > target.length) s.n = target.length;
      const dt = s.last ? Math.min(0.1, (now - s.last) / 1000) : 1 / 60;
      s.last = now;
      const backlog = target.length - s.n;
      if (backlog <= 0) { s.last = 0; if (!live) { s.anim = false; bump((v) => v + 1); } return; }
      // 收尾后（不再流式）剩下的字更快追平，别让人干等
      s.f += Math.max(38, backlog / (live ? 0.45 : 0.25)) * dt;
      const add = Math.floor(s.f);
      if (add > 0) {
        s.f -= add;
        let next = Math.min(target.length, s.n + add);
        // 别把一个 emoji（代理对）切成两半
        const code = target.charCodeAt(next - 1);
        if (code >= 0xd800 && code <= 0xdbff && next < target.length) next += 1;
        s.n = next;
        bump((v) => v + 1);
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => { cancelAnimationFrame(raf); s.last = 0; };
  }, [text, live]);
  const s = st.current;
  return { shown: s.anim ? text.slice(0, s.n) : text, typing: live || (s.anim && s.n < text.length) };
}
