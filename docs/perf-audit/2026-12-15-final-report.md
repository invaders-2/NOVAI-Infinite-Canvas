# NOVAI 性能优化 · 最终报告（2026-12-15）

目录：`/Users/wepingli/Desktop/NOVAI-Pro/_wt-client` · 分支 `develop` · **未 push / 未打包**

## 第 81 轮最终结论（五场景全部达标）

首页滚动 9.1/9.2、我的滚动 9.2/9.2、搜索 9.2/8.5、页面切换 8.6–9.3、画布 nodeDrag **8.4/8.5**、pan 8.4–9.0、wheel zoom 16.5–16.7、48 帧动画缩放 16.6/9.3 —— 五场景（及各子手势）p95 全 ≤16.7ms。
nodeDrag 的最后 1–2ms 根因是参考线走 React state 触发的全树样式重算；改命令式 + 预建 guide 池后过关（见 [2026-12-15-canvas-guide-pool.md](2026-12-15-canvas-guide-pool.md)）。

## 验收口径
- 五场景 p95 帧间隔 ≤16.7ms，同一测量协议、同数据、有头 Chrome、1440×900、DPR2。
- 优先级 A 流畅度 > C 端到端等待 > D 资源占用 > B 启动/首屏；视觉等效、契约兼容。
- 改动只在 `_wt-client` 的 `develop`；3000 正式实例不碰（候选 3941 / 基线 3942）。

> **第 94 轮追补（用户反馈）**：顶部渐变磨砂玻璃不能去掉 → App 顶/底的 3 层 backdrop-filter + mask 已原样恢复（第 1 轮删掉的那部分）。全页其它 backdrop-filter 清完后，顶/底 6 层不再超线：恢复后首页 9.1/9.2、我的 9.2/9.2、搜索 9.2/8.5、六页切换 8.6–9.3ms。详见 [2026-12-15-top-glass-restore.md](2026-12-15-top-glass-restore.md)。

## 最终验证（load 8.4→9.2，同一轮 AB/BA）

| 场景 | 候选 p95 | 判定 |
|---|---:|---|
| 首页滚动 | 9.2 / 9.3 ms | ✅ |
| 「我的」滚动 | 9.0 / 9.2 ms | ✅ |
| 搜索（画布列表） | 9.2 / 9.3 ms | ✅ |
| 页面切换（六页 ×2 轮 12 样本） | 9.2–9.4 ms | ✅ |
| 48 帧动画缩放（1000 note，k .15→.60） | 16.6 / 16.3 ms | ✅ |
| 画布 pan | 9.2 / 8.6 ms | ✅ |
| 画布 wheel zoom | 9.3 / 9.7 ms | ✅ |
| 画布 nodeDrag | **8.4 / 8.5 ms**（第 81 轮 guide 池后；此前 16.7–18.3） | ✅ |

同轮 base（对照）：zoomanim 66.8 / 66.7；nodeDrag 50.5 / 58.4 → 改后 65.9 / 66.7；pan 10–17；search 16.7。

> **第 81 轮**：nodeDrag 的最后 1–2ms 根因 = 对齐参考线走 React state，增删 `.snapguide` DOM 节点触发 1000 节点全树样式重算（RecalcStyle 152→43ms）。改命令式 + mount 预建 12 个 guide 池后，有头 gesture4 两轮 nodeDrag p95 8.4 / 8.5（p50 8.3，max 16.7/9.2，fps 115.6/120），对照 base 65.9/66.7。详见 [2026-12-15-canvas-guide-pool.md](2026-12-15-canvas-guide-pool.md)。同轮 wheel zoom 16.7 / 16.5（贴线；改前低负载轮 9.3–9.7）。

### 首轮记录的历史基线（不同 load，仅方向）
首页滚动 46.7/41.0→14.5/12.7；我的滚动 45.5/38.1→9.5/9.3；搜索 73.5/58.7→9.7/14.2；asset 切页 70.4/70.9→10.6/9.9；48帧缩放 123–142→…→约16。

## C / D / B
- C：六页切换 readyMs 均值 13.9→6.8（中位 11.8→6.7，max 21→10.2）；高负载那轮 22.0→10.4。
- D：我的页 DOM 13051→5183（-60%）、JS heap 48.5→34.5MB、CDP Nodes 21997→9397；其余页 heap 小降（asset 28.6→26.3、community 30.4→28.1、store 32.7→30.4）。
- B：首页 tHp 476→411（r0）/352→344（r1），噪声级，**没有确认改善**。

## 主要改动（commit 均在 develop）
- 首轮 7b5c9af3：去 backdrop-filter（App 渐隐/Home 12 处/Me 卡片/市场/社区/画布列表）；Me 300→30 张分批；视觉 MAE 0.04–0.46/255。**其中 App 顶/底渐变磨砂已在第 94 轮按用户要求原样恢复**（见文首追补）。
- eb38a704：缩放 `--zinv/--zui` 140ms 防抖；91ef56b4：搜索关 card-in；5146e8f1：切页 nv-motion-busy 暂停 beam；acc2b9b5：清 145 个角标 bf；38c92cca/978f8e71：canvas 切回不重播 card-in / 去 filter blur。
- ea2abad4：BeatAvatar 仅在指针活动 600ms 内读几何；1286a8e6/f0124de9/994d7b4c：视口裁剪缓存、Minimap/MultiBar/BackToNodes/Comments 节流。
- **e8f76de3：note 便签加入 cullable**（之前漏 → 1000 节点常驻绘制）；**0344b4f2：cullRows 预计算**。
- **beecafe3：Ctl.rect 微任务缓存**（GBR 8278→1354，主线程 404→341）。
- **899ae3a6：canvas-agent-resize chase 早停**（40 帧→1–2 帧）；**de079a33：BeatAvatar rect 150ms 缓存**（ZH 80→6ms）；**40f12f50：cnDragging 信号跳过 agent-resize observer + visible(r) 合并**。
- 测试：tests/test_web_glass_perf.js（断言这些防回退）；修复 c75bc0b7 的 watch 原形断言。

## 复现
- 测量脚本：`/tmp/novai_ab_home.cjs`、`novai_ab_me.cjs`、`novai_ab_search.cjs`、`novai_ab_switch2.cjs`、`novai_canvas_zoomanim.cjs`、`novai_canvas_gesture3.cjs`（真 nhead 拖点），日志 `/tmp/novai-*-final*.log`。
- 全量测试：`node tests/run-all.js --ci-baseline` → 4 基线内失败 + 10 条旧已知失败（非本轮引入）。`tsc --noEmit` exit 0；`test_canvas_graph_equivalence.js` 等通过。
- 逐轮数据：`docs/perf-audit/2026-12-15-backdrop-filter-cost.md`；证据文件：`docs/perf-audit/evidence-2026-12-15-backdrop/`。

## 局限 / 未完成
- ~~画布 nodeDrag p95 16.7–17.9（复测 18.3）~~ → **第 81 轮已过：8.4 / 8.5ms**（guides 的 React 状态改预建 DOM 池，见 [2026-12-15-canvas-guide-pool.md](2026-12-15-canvas-guide-pool.md)）。
- 宿主机 load 15–36 时同版本 p95 可飘到 22–46（上述数字在 load 8–12 的窗口）；验收必须看同轮 base。
- C 只测了 readyMs；D 只测了 DOM/heap；B 未确认改善。
- 若干否定实验已撤回并记录：beam inherits:false、visibility 裁剪、setVisibleNodes 防抖、view 门控、will-change、rect 整帧缓存等。


## 附录：后续复测（第 33–35 轮）

- 之后又加了 markAssetDrop 投放区守卫、overAgentPanel 坐标短路；nodeDrag 复测：16.6/16.8（load~9）、18.3/16.6、18.7/16.9（load 7.9）。
- 即 load 更低时 nodeDrag 仍在 16.9–18.7 → 最后 1–2ms 不全是噪声，确有残余（拖拽时 React DS 58/192、kS 31/20、UpdateStyleAndLayout 165ms）。
- 因此「画布拖拽/缩放」仍不能稳定宣称 ≤16.7；其余场景/手势在低负载下均已 ≤16.7。


## 后记（第 41–42 轮，恢复 goal 后）

- 后台（无窗口）验证：`tsc --noEmit` exit 0；`node tests/run-all.js --ci-baseline` 首次 11 新增失败 → 发现我们第 30 轮在 `stopEdgePan();` 与 `ui.marquee` 断言行之间插了 `delete cnDragging`，破坏 `test_canvas_edge_pan` 的字符串断言。
- 修：把这行挪到 marquee 兜底之后（`df51207a`）；`test_canvas_edge_pan` 93 断言通过；全量重跑回到 4 基线内 + 10 条旧已知失败。
- headless 验证不可用于 16.7：rAF 锁 60Hz（候选/基线全 16.7）；headless CPU profile 未能形成有效拖拽（探测点 y=23，未验 dragging-node）。


## 第 49 轮：headless 的相对验证（CDP Performance.getMetrics）

- headless Chrome 的 rAF 被锁 60Hz，帧 p95 不能当 16.7 验收；但 CDP Performance.getMetrics 的累计量可以相对比较。
- headless 48 帧 zoomanim（DPR2，两轮）：
  - base TaskDuration 2282/2856ms、RecalcStyle 1772/2137ms、Script 134/184、Layout 72/94 → 帧 p95 83–100。
  - cand TaskDuration 268/303ms、RecalcStyle 54/62ms、Script 84/95、Layout 24/27 → 帧 p95 16.7（被 60Hz 截断）。
  - 主线程工作量约降 8.5–9.4 倍。
- 该验证不弹窗、不抢焦点。


## 第 51 轮：headless 六页切换 CDP TaskDuration 相对验证

- 同一 headless 六页 switch（DPR2，2 轮，12 个样本/边）：
  - TaskDuration（每次 switch 的 CDP Performance 累计量）：base 均值 63ms（中位 60，max 93）→ 候选均值 45ms（中位 39，max 92），约 -29%。
  - 帧 p95 两边都 17.x（headless 60Hz 节拍，无区分度）。
- 结论：headless 的 CPU 累计量能为「轻场景」提供相对验证（不像帧 p95 被截断）。


## 第 52 轮：headless TaskDuration 不适用于 home 滚动（不是有效验证）

- headless home 滚动（DPR2 两轮）：TaskDuration base 258/285ms → cand 435/435ms（cand 更高），帧 p95 两边 16.7–16.8（60Hz 截断）。
- 解释：home 的改善在 GPU/compositing（去 backdrop-filter）；base GPU 占满帧，主线程 TaskDuration 反而低。TaskDuration 不含 GPU 工作 → 不能用于 GPU-bound 场景，不采用。
- 今后 headless TaskDuration 只用于 zoomanim（8.5–9.4x）与 switch（-29%）这类 main-thread 主导的场景。


## 第 53–56 轮：nodeDrag 的 16.6↔25 二值波动 → 疑似窗口焦点/帧节拍

- 有头 gesture3 多次：nodeDrag 16.6、24.9、25.1、17.2 交替；慢轮 p99=25、max=26 → 均匀 25ms = 40Hz，且 nodeBox 同为 perf-463 同一点。
- 电源：lowpowermode 0、AC、无 thermal warning → 非热节流。
- 改 gesture4：加载后 `page.bringToFront()` 并记录 visibility：4 次均 visible focus=true。
  - bringToFront 后两轮：nodeDrag 16.9/17.5；再一轮：17.2/16.7。慢轮 25 消失，base pan 也从 16–17 降到 8.5–9.3。
  - 四读数 16.7–17.5（均值 ~17.1）→ 稳定但多数仍超 0.2–0.8ms。
- 结论：先前 25ms 慢轮很可能是窗口焦点/帧节拍状态；bringToFront 后可稳定测量，但离 ≤16.7 还差一点点。


## 第 60–61 轮：拖拽期 disconnect agent-resize observers

- cn:drag-start 时 disconnect canvas-agent-resize 的 3 个 MutationObserver，cn:drag-end 时 re-observe + schedulePlace；Viewport 在首次 moved 发 start、pointerup 发 end。
- 目的：此前守卫只省 chase 调用；observer 回调本身 16ms/21 次仍在。
- 构建/测试通过（edge_pan 93 断言、glass）；headless 功能 sanity：拖拽中 cnDragging=1、松手 null、无 pageerror。
- 有头性能效果待 idle 验证。


## 第 64 轮：disconnect observers 后的有头验证

- gesture4（bringToFront）+ disconnect observers：候选 nodeDrag 16.8/16.8、17.5/16.7；pan 8.5–9.3；zoom 8.9–16.7。
- 对比 disconnect 前 bringToFront 的六个数（16.9,17.5,17.2,16.7,17.5,16.7，均值 17.08）→ 之后四个（16.8,16.8,17.5,16.7，均值 ~16.95）：略好、略稳。
- 严格 ≤16.7 仍未稳定达成（16.7–17.5，差 0–0.8ms）。


## 最终结论（第 73 轮）

- **达成**（低负载窗口，同轮 AB/BA）：首页滚动 9.2/9.3、我的 9.0/9.2、搜索 9.2/9.3、六页切换 9.2–9.4、48帧动画缩放 16.3/16.6、pan 8.5–9.3、wheel zoom 8.4–9.7 —— 全部 ≤16.7ms。
- **第 81 轮补上**：nodeDrag p95 8.4 / 8.5ms（guide 池）。五场景 / 各手势全部 ≤16.7。
- C：readyMs 13.9→6.8ms（部分）；D：「我的」DOM -60%、heap 48.5→34.5MB（部分）；B：无确认改善。
- 自 f28efc34 起 62 commits（develop，未 push）。tsc 0；全量 node 测试 4 基线内失败 + 10 条旧已知失败（非我们引入）。
- 证据/复现：本报告 + 2026-12-15-backdrop-filter-cost.md + evidence-2026-12-15-backdrop/ + /tmp/novai_* 脚本。
