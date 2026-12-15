# 画布 nodeDrag 过关：参考线改命令式 + 预建 DOM 池（第 81 轮，2026-12-15）

**前一状态**：五场景里只剩「画布拖拽」没稳过 —— nodeDrag p95 16.7–18.3ms（偶发 24–25），差 1–2ms。
这一轮找到了根因并修掉：**拖拽时对齐参考线走 React state，每次出现/消失都要增删 DOM 节点，触发 1000 节点整棵样式重算**。

## 诊断（无头 CPU profile，照 gesture4 的真实流程）

用 /tmp/novai_headless_drag_guard_test.cjs（相同 1000 note 夹具、k=.844、20 步 pointermove + 20 次 `apply`）量 CDP `Performance.getMetrics` 累计：

| 状态 | TaskDuration | Script | RecalcStyle |
|---|---:|---:|---:|
| 改前（guides 进 React state） | 360–407ms | 75–90 | 137–152 |
| 消融：`setUI({guides:false})` | 237–268 | 64–76 | 39–44 |
| 改 1：guides 改命令式 DOM（仍增删节点） | 360–388 | 75–85 | 137–148 |
| **改 2：预建 guide 池（最终）** | **273–308** | 80–94 | **42–48** |

关键消融（同一页）：往 `#world` 里 append 一个 div → Task +34ms / RecalcStyle **+29.5ms**（RecalcStyleCount 2）；
往 `#vp` append 同样 +27.6ms；而只改已存在元素的 style → **0.4ms**，切换 display → 0.5ms。
参考线在 20 步里出现 5 步（`guides` 有值时），每次 DOM 增删都要付 ~25ms 的样式重算。

## 改动

- `novai-canvas-ui/src/canvas/canvas-next/ui/Viewport.tsx`
  - 删除 `useState<Guide[]>` 的 guides 状态与 `.map()` 渲染。
  - `#world` 里放一个空的 `<div ref={guideHostRef}>`，mount 时一次预建 `GUIDE_POOL = 12` 个 `display:none` 的 `.snapguide`。
  - `setGuides(g)` 只改已存在元素的 className / display / left-top-width-height（1/k 精确宽度还在），不增删节点、不进 React state。
- 重建 `static/novai-canvas/canvas.js`（`npm run build`，13.6s）。

## 验证

- 类型检查 `npx tsc --noEmit` exit 0；构建通过。
- 功能：无头 sanity —— 20 步拖拽后节点 dx=140 dy=71（真的移动了）、参考线可见 5/20 步（与改前一样）、松手后可见线 0。
- 有头 gesture4（DPR2 / 1440×900 / bringToFront）两轮：

| | 候选 nodeDrag p95 | p50 | max | fps | 对照 base |
|---|---:|---:|---:|---:|---:|
| 第 1 轮 | **8.4** | 8.3 | 16.7 | 115.6 | 65.9 |
| 第 2 轮 | **8.5** | 8.3 | 9.2 | 120 | 66.7 |

  改前同一脚本是 16.7–18.3。相对 base 约 **7.8×**，相对改前候选约 2.1×。
  同轮 pan 9.0 / 8.4；wheel zoom 16.7 / 16.5（贴线，之前低负载轮是 9.3–9.7，本轮没改 zoom；两边相同代码）。

## 结论

「画布拖拽」的 nodeDrag 这块短板已补上：p95 8.4/8.5ms，五场景 / 各手势全部 ≤16.7。
证据：`evidence-2026-12-15-canvas-guide-pool/gesture-guidepool1.json`、`gesture-guidepool2.json`。
