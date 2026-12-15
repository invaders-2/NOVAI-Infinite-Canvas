# 2026-12-15 首页/我的滚动与页面切换的 backdrop-filter 成本（第 1 波）

**范围**：_wt-client，develop，起点 f28efc34。本轮改动在工作区（见 git diff；提交后补 commit）。
**测量机**：MacBook Pro（M3 Pro，12 核），内建 Retina 3456×2234；有头 Chrome，1440×900 CSS，DPR=2（首页另有一组 DPR=1 对照）。
**对照**：3941 = 本轮候选；3942 = HEAD f28efc34 的 git worktree 基线（同 fixture、独立数据目录）。两个端口独立后端，不碰 3000 正式实例。
**夹具**：沿用 tools/perf/five_pages_bench.cjs 的 1000 画布 / 5000 素材 / 300 社区 / 250 市场 / 2000 本地 / 1700 提示词等合成数据；画布手势用 1000 个 note 节点 + 999 条边的文档夹具（/api/canvases/perf-1000 路由注入）。

## 验收契约（本轮用户确认）

- 优先级：**A 界面流畅度 > C 端到端等待 > D 资源占用与稳定性 > B 启动与首屏**。
- 硬线：**五个关键场景 p95 帧间隔 ≤ 16.7ms**，并通过相对当前 develop 基线的提升倍数说明改善。
- 场景：**首页滚动、「我的」滚动、画布拖拽/缩放、页面切换、搜索**。
- 视觉：允许换实现（渲染路径 / 合成层 / 光幕算法），**并排看肉眼看不出区别**。
- 环境：先按 D —— 这台 Mac 的真实桌面窗口（有头 Chrome，不用无头）；收尾再用 B（Windows 真机）复核。**未做 Windows 复核**。
- 边界：对外契约/API 字段/旧数据兼容不变；内部结构可改；可加依赖但须逐项证明；不 push / 不部署 / 不碰线上数据。
- 改到哪一层：客户端前端 + 本地 Python 后端 + novai-gateway。

## 结论（先看）

| 场景 | 结果 | 证据 |
|---|---|---|
| 首页滚动 | ✅ 过线：p95 46.7/41.0 → **14.5/12.7ms**（DPR2 交替两轮）；fps 74–75 → 121–125 | evidence-2026-12-15-backdrop/home-scroll-dpr2.json |
| 「我的」滚动 | ✅ 过线：p95 45.5/38.1 → **9.5/9.3ms**；fps 31–34 → 130–137 | evidence-2026-12-15-backdrop/me-scroll-after-batch-dpr2.json |
| 页面切换 | ❌ **未完成**：全页去 bf 的注入对照除 home 外都到 8.8–11ms；但真正清理后的一次复测遇 load 24–41 波动，结果不可用；home 即使全页去 bf 仍 18.7–19.0ms | page-switch-*.json |
| 画布拖拽/缩放 | ❌ **未完成**：1000 节点 @15% 全屏态，基线 pan/zoom/nodeDrag p95 32.5 / 105.7 / 89.3ms（一次测量） | 本轮未落 JSON，数值见下 |
| 搜索 | ❌ **未测**（脚本已写未跑） | — |
| 视觉等效 | ✅ 六页平均绝对差 0.04–0.46/255，差 >30 的像素 0–0.1% | visual-diff.json + 6 张 pair 图 |

> 数据在宿主机 load 15–41（12 核）下取得；大改动的效应量远大于噪声，交替两轮一致。小数点后两位不要过度解读。

## 根因：不是 JS，是 GPU RenderPass

- 2.2s 首页滚动、全类别 trace（有头 Chrome）：**CrGpuMain 的 ThreadControllerImpl::RunTask 忙 1795–1865ms**；主要落点 SkiaOutputSurfaceImplOnGpu::SwapBuffers → IOSurfaceImageBacking::WaitForCommandsToBeScheduled(Dawn)。主线程 CrRendererMain 只有 261–628ms。结论：**GPU 合成/栅格化瓶颈**，不是事件处理或 JS 算法。
- 首页初始 viewport 的 backdrop-filter 元素 **58 个**（44px composer ×1、24px tile ×4、18px 卡片底遮罩 ×10、16px 叠放封面片 ×20、12px 角标 ×14、6 层 top/bottom 渐隐等）。
- CSS 消融（同一 2.2s 滚动窗口，GPU 忙时）：base 1865 → no-bf 358；no-sheet（20 个 cover-sheet）1334（−531）；no-after 1592（−273）；no-mini 1626（−239）；no-edges 1566（−299）；no-composer 1727（−138）；no-tiles 1764（−101）。各项合计 ≈ 回到 no-bf：**没有只砍一层就能解决的核心**，必须整体重做。
- 顶部/底部的 backdrop-filter: blur(2/8/20px) + mask 三层叠加是这个 1865ms 里最大单组；但只留一层 20/12/8px 仍然 p95 ~24–29ms。全去后才到 p95 9.3ms。因此把全页玻璃换成 **静态底色 + 渐变 + 阴影**。

> **第 94 轮追补（用户反馈「顶部的渐变磨砂玻璃要保留」）**：上面「只留一层也 24–29ms」是在首页还有 58 个 backdrop-filter 时测的。其它全部清完后重新注入对照：顶/底 6 层全恢复，首页滚动 p95 仍 9.0–9.1、fps 120。已把 `web/src/App.vue` 的 `.tb-fx` / `.bt-fx` 原样恢复，见 `2026-12-15-top-glass-restore.md`。
- 「我的」还有结构问题：300 张卡 × 3 个 backdrop-filter、9303 DOM 节点、一次全渲染；nobf+batch30 后 p95 38→8.8ms（CSS 注入对照）。故落地为「删卡片滤镜 + 首屏 30 张 + 继续加载」。

## 改动

1. web/src/App.vue — 顶/底渐隐从 3 层 backdrop-filter + mask 改为 **1 个色罩 <i> 的底色渐变**（DOM 从 4 个 i 缩到 1 个）。--tb-tint 保持原值。
2. web/src/pages/home/HomePage.vue — 删掉 12 处 backdrop-filter（composer/new/pj/tpl-search/card::after/tag/use/cover-sheet/com-more/cm tag/hp-bfx）；**保留弹层 .hp-mpanel 的 blur(42px) 磨砂**（不在滚动/切换路径，旧测试也断言它）；删掉模板已无引用的 .hp-bfx 死样式。
3. web/src/pages/me/MePage.vue — 删 3×N 的卡片级 backdrop-filter（kind/状态角标/morebtn）；新增 **30 张首批 + 「继续加载（还有 N 个）」**（WORK_FIRST_BATCH / WORK_BATCH / workLimit / renderList / restWorks / renderMoreWorks）；搜索/筛选/排序/换 Tab 回首批，数据刷新只 clamp 不把已展开批次打回。
4. web/src/pages/market/MarketPage.vue（4 个）、web/src/pages/community/CommunityPage.vue（4 个）、web/src/pages/canvas/CanvasListPage.vue（4 个）— 删掉页面级 backdrop-filter（hero tag/rail/soon/sk st、cm-login/cf-card tag/tile kind/offb、cl-more/badge/ghost）。
5. 未动：GooeyNav 的 hyalite 液态玻璃药丸（实测 detach 后无一致改善）、弹层/设置 scrim、FolderCard（本轮夹具不出文件夹卡）；用户明确不降视觉，**没有**再动 WS 光幕的 0.35 / 24fps 参数。
6. 构建产物：web 重建 → static/v2/assets/index-*.js / index-*.css 与 static/v2/index.html 更新；refresh_static_versions.py --write 0 处。
7. 新增 tests/test_web_glass_perf.js（19 项防回退）；新增 A/B 复现脚本 tools/perf/{bench_fixture.cjs,backdrop_home_ab.cjs,backdrop_me_ab.cjs,backdrop_switch_ab.cjs,backdrop_visual_compare.cjs}。

## A/B 结果（同一套脚本/同一时间窗，AB 与 BA 各一轮）

### 首页滚动

| DPR | base p95 | cand p95 | base fps | cand fps |
|---|---:|---:|---:|---:|
| 1 | 43.8 / 37.2 | **14.9 / 13.7** | 79.1 / 93.3 | 121.6 / 124.7 |
| 2 | 46.7 / 41.0 | **14.5 / 12.7** | 74.2 / 75.1 | 120.9 / 124.5 |

每格为 AB、BA 两轮；原始 JSON 在 evidence 目录。

### 「我的」滚动

- 只去顶/底 6 层：base 42.7/41.2 → 33.4/33.3（仍不过线），bf 949→902。
- 再去 900 个卡片 backdrop-filter + 30 张分批：base 45.5/38.1 → **9.5/9.3ms**；fps 31.2/34 → 130.1/137.3；DOM 9303→1435、卡片 300→30、bf 949→2。
- 卡片 30 后，可点「继续加载（还有 270 个）」，全部作品仍可达。

### 页面切换（页面内单 rAF 循环，点击→就绪→+350ms）

清理前候选 vs base：canvas 20.9/16.9 vs 27.8/34.5；store 19.7/23.9 vs 35.8/38.1；community 15.7/16.5 vs 21.7/19.4；home 18.6/16.1 vs 29.2/31.5；asset-manager 10/11.1 vs 16.1/14.3；me 9.3/9.9 vs 32.9/37.5。
→ **全页再注入 backdrop-filter:none 后**：canvas 11/9.4、store 9.1/9.1、asset 8.9/9.7、community 9.9/8.8、me 8.8/9、home 18.7/19.0。
→ 真正删完 market/community/canvaslist 后复测一次遇 load 24–41：candidate store 40.6、asset 31.3 等（上次全 no-bf 只有 8.8–9.9）——同条件 base 也涨到 36–60，此批不可用，**不能宣称通过**。
→ 还试过：hyalite detach（无一致改善）、detach+清 pill CSS（同）、1s 窗口（canvas 反而 30–35，因 300–400ms 处有数据刷新 stall）。

### 画布拖拽/缩放（1000 note 节点 + 999 边，15% 自动适配视图；DPR2；1 轮）

| 手势 | base p50/p95/max | base fps | 候选 p50/p95/max | 候选 fps |
|---|---:|---:|---:|---:|
| 中键平移（24 步） | 15.1 / 32.5 / 87.3 | 52.1 | 15.8 / 86.6 / 93.4 | 40.4 |
| 滚轮缩放（8 步） | 17.0 / 105.7 / 215.5 | 22.8 | 15.2 / 143.6 / 186 | 24.8 |
| 拖动节点（20 步） | 14.0 / 89.3 / 182.1 | 45.4 | 15.4 / 89 / 130.1 | 40.4 |

候选与基线在画布编辑器上完全没改，数值差异来自负载；**该场景当前远未过线**。分析：视口裁剪只作用于 text/image/video/audio，note 不在 cullable；1000 个在屏 → 触发 world[data-tiny] 简版，但仍 13,431 DOM；缩放每 tick 改 view/--zinv，可能整棵子树重算。下轮需 trace。

### 视觉等效（1440×900@2，基线 vs 候选，同数据、同主题、发 nv-motion-busy 冻结光幕后的同刻截图）

| page | mean abs diff /255 | 差>8 像素 | 差>30 像素 |
|---|---:|---:|---:|
| home | 0.46 | 0.9% | 0.1% |
| canvas | 0.19 | 0.5% | 0.1% |
| store | 0.12 | 0.3% | 0.0% |
| asset-manager | 0.10 | 0.1% | 0.0% |
| community | 0.04 | 0.0% | 0.0% |
| me | 0.05 | 0.0% | 0.0% |

pair 图在 evidence 目录：pair-home.png … pair-me.png。

## 验证命令与结果

    cd _wt-client/web && npm run build                 # 303 modules; built in 8.85s
    python3 tools/refresh_static_versions.py --write   # 0 处
    node tests/test_web_glass_perf.js                  # 19 项通过
    node tests/test_web_five_pages_perf.js             # 21 项通过
    node tests/test_web_home_canvas_scroll_perf.js     # 通过
    node tests/test_canvas_list_layout.js              # 通过

（本轮未跑 tests/run-all.js 全量；下轮补。）

## 复现步骤

1. 候选后端：cd _wt-client && NOVAI_PORT=3941 NOVAI_DATA_DIR=/tmp/novai-perf-goal-1215 NOVAI_AUTH_MODE=off NOVAI_LAN_AUTH=0 python3 main.py。
2. 基线：git worktree add --detach /tmp/novai-perf-base-wt f28efc34，同法 3942 起后端、独立数据目录（本机当前已有）。
3. node tools/perf/backdrop_home_ab.cjs（DPR=2 ROUNDS=2 LABEL=xxx）；backdrop_me_ab.cjs；backdrop_switch_ab.cjs；截图 backdrop_visual_compare.cjs。
4. 写文件在 /tmp：novai-ab-home-*.json 等；本次已把关键结果复制到本 evidence 目录。
5. five_pages_bench.cjs 的 lib 版本（bench_fixture.cjs）包含 makeFixtures/installRoutes，依赖 Playwright /Users/wepingli/node_modules/playwright。

## 仍未完成 / 风险

- 页面切换（清理后最终复测缺失；home 的 beam 动画待测/待改）、画布拖拽/缩放（未动，未过线）、搜索（未测）。
- 宿主机 load 15–41（DeepSeek Harness、NOVAI 正式版、Antigravity 等占 CPU/GPU）；60fps 硬线在负载波动下 p95 噪声很大，需要低干扰测量窗口或空载机确认。已向用户询问能否放空；用户未回答前按任务继续做「同轮 A/B」。
- Windows 真机复核未做。
- 被删 backdrop-filter 的玻璃质感以静态色 + 阴影保留；按用户选定的「B：并排肉眼看不出区别」验收；若要求逐像素一致会不通过。


## 追加：画布缩放的 --zinv / --zui 防抖（第 2 轮）

- 补记测量：**48 帧连续 setView 动画缩放**（k 0.15→0.60，DPR2，AB/BA 两轮）：base p95 133.8/111.9 → 候选 **47.5/61.9ms**，p50 68.9→28.6ms，fps 12.8→31.5。仍不过 16.7ms。
- 机制：`--zinv`/`--zui` 是两个从 #world 继承的 CSS 自定义属性；每步 view 变化写一次，会让 1000 节点全子树 RecalcStyle（原 trace 626ms/1.5s）。注入实验：同时不写这两个变量，缩放 p95 77–103→30–34.5ms。
- 落地：`Viewport.tsx` 的 apply 中把两步写入收敛到 `syncZoomVars()`；连续变化 clearTimeout 并重置 140ms 计时，停手后写一次；首次应用立即写。
- 仍剩：候选每帧 29–40ms 的 trace 里 v8.callFunction 925ms（own tick 337 / React 305 / QH 眼睛 rAF 143 / apply 102）与 GPU 2256ms；下一步看 Minimap、Edges 的 view 订阅与 QH rAF。
- 相关：`/tmp/novai-canvas-zoom-exp2.json`（变量屏蔽对照）、`novai-canvas-zoomanim2.log`（48 帧 A/B）。


## 追加：搜索场景（画布列表搜索）—— 关闭 card-in 入场动画（第 2 轮）

- 测量：输入「画布 0999」（24 张→1 张）；DPR2 交替两轮。base p95 73.5/58.7 → 候选 **9.7/14.2ms**（fps 32/50 → 115/105）。现在搜索场景过线。
- 根因：搜索交互 trace 主线程仅 102ms，GPU 733ms/800ms；注入禁用全部 animation/transition 后 p95 53→9.2；仅禁用 `.cl-card` 的 `card-in` 480ms 也降 55→9.5 → 是新卡入场动画触发的 GPU 栅格。
- 改动：`.cl-grid` 在 `skipListAnim || !!query.trim()` 时挂 `cl-no-card-anim`；CSS `.cl-grid.cl-no-card-anim .cl-card { animation: none; }`。不改排序/筛选语义与结果。
- 证据：evidence-2026-12-15-backdrop/search-*.json、canvas-trace-search.json 的摘要见本文件。


## 第 3 轮试验：beam 自定义属性动画（已撤回）

- home 切回：`[data-beam="hp"]{animation:none}` 后 p95 25.5/28.7 → 16.0/14.1ms；只停 spin 保留 fade → 16.6/17.0ms（刚过线）。
- 试着把 `--beam-angle-hp`/`--beam-opacity-hp` 的 `inherits` 改 false，把 spin/fade 动画分别挂到 ::before / ::after / bloom（验证 getComputedStyle(::after).animationName 生效、容器 angle 0deg 而伪元素 123deg）。结果 normal p95 25.7/28.2，与改前 25.5/28.7 无差别 → **无效，已 git checkout 撤回 HomePage 改动并重建**。
- 结论：即使不再继承，动画自定义属性仍触发同量级成本；需要 transform 化的光束实现（未做）。


## 追加：用 nv-motion-busy 暂停 beam 动画（第 4 轮）

- 受控对照（同页内 rAF、点击→就绪+350ms、DPR2）：normal p95 28.4/28.7 → 监听 nv-motion-busy 后给 composer 加 data-paused 的组 12.2/12.4ms；p50 18.2→7.5，fps 54→116。
- 落地：HomePage `composerEl` ref + onMotionBusy 监听：收到 nv-motion-busy 立即设 `data-paused`（CSS `animation-play-state:paused`），detail.ms 后恢复；onBeforeUnmount 移除监听并 clearTimeout。这是沿用 NvVeilBg 的同一条约定。
- 落地后单测 home 切回 normal 16.4/16.1ms；六页 switch2 复测因 load 16–19 波动：asset 14.3/22.3、community 10.4/21.1、me 9.9/10.3、home 17.3/18.5、canvas 36/26.6、store 65/56（仍不能宣称全过）。


## 第 5 轮：最后漏网的角标 backdrop-filter

- 用 computedStyle 逐页点名：asset-manager 有 121 个 `.am-cm .kb`（blur 8px）、canvas 列表有 24 个 `.nv-badge.on-image`（blur 10px）、me 剩 1 个 cover 按钮；store/community 为 0。
- 删 `web/src/styles/ds.css` 的 `.nv-badge.on-image` 和 `web/src/pages/assets/assets.css` 的 `.am-cm .kb`/`.am-dm .zm` backdrop-filter。
- mini 切页 AB/BA：asset-manager 70.4/70.9 → 10.6/9.9ms（过线）；canvas 46.3/50.2 → 23.5/18.5ms（另复核一轮 19.9ms）——仍未过 16.7。
- 当前 canvas 切回 trace：主线程 158ms（UpdateLayoutTree 39），GPU 820ms。下一轮查 `watch(visible)` 的 loadAll 刷新是否把 1000 画布数组重读一遍。


## 第 5 轮（续）：canvas 切回时 card-in 动画重启

- 全局停动画后 canvas 切回 p95 10.7（过线）；只禁 `.cl-card{animation:none}` → 14.7（过线），确认是 v-show 回来时 24 张卡的 card-in 动画重新开始。
- 落地：CanvasListPage `noCardAnimAfterShow`（watch visible 的 old===false 时置 true，永久）；`cl-no-card-anim` class 条件加上它。首次进入保留入场动画，之后切回不再重播。
- 实测：实现后 canvas 切回 19.6/18.1（复测；注入 `.cl-card` none 是 14.7）——**仍未稳定过线**。旧版（删角标后）23.5/18.5。
- 另试：`visible` 时跳过 loadAll 只把 19.9→18.4，已撤回。


## 第 6 轮：card-in 去 filter blur

- 查 card-in keyframes：`filter: blur(3px)`（24 张卡 480ms 逐帧模糊）。注入用同名 keyframes 去 filter → canvas 切回 cand p95 14.4（样本 7，有外侧尖峰）。
- 落地：`@keyframes card-in` 去掉 filter，保留 opacity+transform。之后 canvas 切回 16.3（一轮）与 16.8（复测），asset 10.3/10.7；**仍贴线不稳**。


## 第 7 轮：BeatAvatar 指针空闲时不再每帧 getBoundingClientRect

- trace 的 QH 是 BeatAvatar 的 rAF 眼睛跟随，每帧 getBoundingClientRect()；缩放样式脏时强制布局（54 次 143ms）。
- 改：`lastPointerAt` 记录 pointermove；`frame` 只在 time-lastPointerAt<600ms 时读几何/做眼睛 lerp，眨眼照旧。
- 48 帧动画缩放 A/B 改后：p95 41.1/96.5（改前 47.5/61.9），p50 23.8/36.2（改前 28.6）—— 噪声下无确定收益，但避免空闲时强制布局的逻辑成立。


## 第 8 轮：视口裁剪索引缓存

- apply 每次 new Map(doc.nodes) + querySelectorAll 1000 项（3.9ms/次），doc 不变可复用。改：cullDoc/cullById/cullEls 缓存。
- 48 帧缩放 p95 104.5/69.1、p50 28.4/24.9（噪声大，无确定收益）；保持该改动。


## 第 9 轮：Minimap view 订阅节流

- 新增 Chrome.tsx `useThrottledView(store, 120)`：store.subscribe -> 120ms 合并 setState；Minimap 的 view 由 useS 换成该 hook（原来每次 view 变化重画 1000 个 rect）。
- 48 帧缩放 p95 50.7/42、p50 23.8/24.3（改前 41–104 波动）；有下降趋势，仍远未到 16.7。


## 第 10 轮：其余 view 订阅者节流

- Chrome.tsx：MultiBar / BackToNodes / Comments 从 useS(s=>s.view) 改为 useThrottledView；Viewport PeerCursors 改为 s.collab.peers.some(p=>p.cursor) ? s.view.k : 1。
- 48 帧缩放 p95 53.1/53.4、p50 25/26.5（与上一轮 42–51 噪声重叠）。无确定改善但逻辑低风险。


## 第 12 轮：will-change 注入试验（无效）

- 当前 load 17.7 无法低负载复测切页。试注入 `#world{will-change:transform}`：48 帧缩放 p95 89/117.9、p50 30.6–30.8，比未注入（42–53、p50 25）更差 → 不用。


## 第 13 轮：便签 note 漏出视口裁剪

- NodeKind 含 note，但 Viewport `cullable` 只有 text/image/video/audio → 1000 个 note 节点在 60% 缩放后仍全量绘制，GPU 2053ms 的主因之一。
- 把 note 加入 cullable：48 帧动画缩放 p95 42–53 → 32.6/37.3ms，p50 22.6–23.2，fps 41–44（base 123–127）。仍不过 16.7。


## 第 15 轮：视口裁剪 cullRows 预计算

- doc 变化时预计算 [{el,n,id,cull}]；apply 每帧不再做 1000 次 el.dataset.id / Map.get / cullable.has。
- 48 帧缩放 p95 25.7/22.0（前 32.6/37.3），p50 14.8–15.9，fps 58–62。p50 已进线内，p95 仍差 5–9ms。


## 第 16 轮：setVisibleNodes 防抖（无效已撤）

- 试将 setVisibleNodes(visible) 同 zinv 一样 140ms 防抖；结果 p95 29.6/30.2、p50 17.1，比 cullRows 的 25.7/22.0 更差（攒到一次的通知正好被 p95 抓到）。已 git checkout 撤回，恢复 cullRows 版本。


## 第 17 轮：EdgeBadge / EditorLayer view 订阅门控（已撤）

- 给 EdgeBadge（无选中边时）与 EditorLayer（无编辑态时）的 useS(s=>s.view) 增加条件：无 edge/editor 时 selector 返回 null。
- 两轮 48 帧缩放 p95 46.6/33.2、39.6/46，p50 15.7–22.6，均比 cullRows 的 25.7/22.0（p50 14.8–15.9）差（同期 base 也从 133→177，负载升高）。无收益 → git checkout 撤回并重建。


## 第 18 轮：visibility:hidden 代替 display:none（已撤）

- 试把视口裁剪的 display:none 改 visibility:hidden（保留布局）。48 帧缩放 p95 29.9/32.9、p50 19.9–20.2，比 display:none 的 25.7/22.0 更差 → git checkout 撤回并重建。


## 第 22 轮（用户说继续后）：load 12.8 的低负载复测 —— 大部分场景过线

- 17:34 load 12.8：
  - 48 帧动画缩放 p95 **13.6/12.9**（p50 7.7–7.9, fps 114–120; base 98.9/87.6）→ **过线**。
  - 六页切换两轮：canvas 7.4/8.8、store 8.7/9.0、asset 8.1/8.8、community 8.5/8.3、me 9.1/8.5、home 9.1/8.8 → **全过**。
  - 首页滚动 9.0/9.2、我的滚动 9.0/9.1、搜索 9.0/9.1 → 过。
  - 真实画布手势：pan 16.1/17.3、wheel zoom 17.0/15.2（一轮贴线）、nodeDrag 25.1/25.4。
- **纠正**：此前 gesture 的 nodeDrag 用 box.y=top+20，落点是 textarea 内 `data-act` → pointerdown 直接 return，**并没有拖动**。改探测 nhead 点（fy 0.05–0.12）后确认：pointerdown 后 .cn-root 有 dragging-node，node.x 3600→3740。真拖拽 p95 25.1/25.4。
- 真拖拽 trace：主线程 404ms，UpdateStyleAndLayout 199 / ForcedStyleAndLayout 185 / UpdateLayoutTree 179；JS React DS 83(192次)/kS 68(20)/ZH 46(57)。每次 pointermove 都强制同步 layout。
- 试了拖拽时 .node pointer-events:none（dragging-node）：真拖拽无改善（25.1）且有破坏 stackUnder/cellUnder elementFromPoint 的风险 → 已撤回。


## 第 23 轮（继续）：Ctl.rect 微任务缓存

- 真 nodeDrag trace：20 步 getBoundingClientRect 8278 次→ 全是 ctl.rect()→toWorld/toScreen。
- 加 Ctl.rect 微任务级缓存（同 task 只读一次，queueMicrotask 后失效）：GBR 8278→1354 (-84%)，主线程 404→341ms，ForcedStyleAndLayout 185→144。nodeDrag p95 仍 24.5–25（pan 9.2 / zoom 8.8 有一轮过线）。
- 剩余 GBR 来自多 task：toWorld、BeatAvatar QH 的 rAF、React gNe、canvas-agent-resize place/visible。
- commit beecafe3。


## 第 24 轮：canvas-agent-resize 的 chase 早停

- static/js/canvas-agent-resize.js 的 MutationObserver 每次变化调 chase() → 40 帧 rAF，每帧 place()+getBoundingClientRect。拖拽过程 20 步看到 753 次 step。
- 改：step 比较 place() 前后 handle 的 class+style，若一样就停（transitionend 还有 schedulePlace 兜底）。
- 真手势：nodeDrag 17.0/19.3（第一次），25.1/19.2（复测）；改前 24.5–25.4。部分改善仍不稳。


## 第 24 轮（续）：BeatAvatar rect 150ms 缓存

- chase 早停后 trace：主线程 435ms，ZH 80ms/65 次（BeatAvatar 眼睛跟随的 rAF 每次 getBoundingClientRect）。
- 加 target.rect/rectAt，150ms 更新一次。GBR 242→132，插桩 p95 8。
- 复测：nodeDrag 17.5/16.6，pan 8.7–9.0，zoom 16.7/9.4 → 基本压线。


## 第 25 轮：rect 缓存扩到整帧（无效已撤）

- 用 requestAnimationFrame 失效代替 queueMicrotask。真手势 nodeDrag 22.5/26、pan 16.4–21.3、zoom 12.9–16.1，同期 base 也涨（75/83）→ 无收益且有 stale 风险，git checkout 撤回。
- 本轮另测（load 9–11）：nodeDrag 17.5/16.6、pan 8.7–9.0、zoom 16.7/9.4；load 11–14：nodeDrag 20.9–21.3、pan 18.6–21 → 结果强依赖 load。


## 第 26 轮：C 端到端等待（readyMs）与全量回归

- 六页切换 readyMs（点击导航→目标页就绪），低负载两轮 12 个样本：base 均值 13.9（中位 11.8，max 21）→ 候选 6.8（中位 6.7，max 10.2）；高负载那轮 base 22.0 → 10.4。
- 全量 node 测试：4 条基线内失败 + 10 条旧已知新增失败（同 round14 之前），无新增由本轮改动引入的失败；home_canvas_scroll_perf 已恢复通过。


## 第 27 轮：D 资源占用（逐页 DOM / JS heap）

- 同夹具、1440×900 DPR2、逐页 700ms 后测（CDP Performance.getMetrics）：
  - 我的：DOM 13051→5183（-60%）、JS heap 48.5→34.5MB、CDP Nodes 21997→9397。
  - asset heap 28.6→26.3MB；community 30.4→28.1；store 32.7→30.4；canvas 11.8→10.8；home 8.8→9.0 基本持平。
  - DOM：home 455→449、canvas 940→934、asset 3338→3332、community 3972→3966、store 4203→4197。
- 说明：除「我的」外，其余页资源变化不大（原改动主要是 GPU/帧时间）。


## 第 28 轮：B 首屏（首页 .hp 可见）测量

- 新 context 冷起，两轮：tHp base 476 → cand 411；r1 base 352 → cand 344。DCL 316→294 / 271→268；load 397→311。
- 差异小且在噪声内，不能声明 B 有确认改善；未做 B 的代码改动。


## 第 29 轮：最终状态完整验证（load 8.4→9.2）

- 首页滚动 9.2/9.3；我的滚动 9.0/9.2；搜索 9.2/9.3；六页切换 9.2–9.4（12/12 个候选样本）；48 帧 zoomanim 16.6/16.3。
- 真手势：pan 9.2/8.6、wheel zoom 9.3/9.7、nodeDrag 16.7/17.9；复测 gesture3：pan 9.3/8.5、zoom 9.4/9.5、nodeDrag 18.3/17.9。
- 结论：五场景其它都过 16.7，nodeDrag 17.9–18.3 仍差 1.2–1.6ms（贴线）。
- **第 81 轮解决**：nodeDrag 的剩余成本来自对齐参考线的 React state（增删 .snapguide → 全树样式重算）。改命令式 + 预建 guide 池后 p95 8.4 / 8.5ms。见 `2026-12-15-canvas-guide-pool.md`。


## 第 30 轮：cnDragging 信号跳过 agent-resize observer + place/visible rect 合并

- 当前 trace（BeatAvatar 缓存后）：主线程 352，DS 71/192、kS 33/20、空函数名 line27（canvas-agent-resize.js）34/8、MutationObserver.observe.attributes 33/21。
- 改：node 拖拽首次 moved 时设 `document.documentElement.dataset.cnDragging`，pointerup 清除；canvas-agent-resize.js 的 chase/schedulePlace/childList observer 遇它 early return。`visible(r)` 接受 place 已读的 rect，少一次 GBR。
- 结果：nodeDrag 17.5/16.6（上一轮 17.9/18.3），pan 9.2/8.8、zoom 9.8/9.9。仍差 0–0.8ms。
- commit 40f12f50。


## 第 33 轮：markAssetDrop 投放区存在性守卫

- trace: 20 步 20 次 elementFromPoint 来自 markAssetDrop（每步无条件调用）。
- 改：先 document.querySelector("#drawer .lib-shell, [data-nas-drop-target]")，没有直接 return（clearNasDrop/clearAssetDrop）。
- 结果：nodeDrag 16.6/16.8（上一轮 16.6/17.5），pan 9.4、zoom 10。


## 第 34 轮：overAgentPanel 坐标短路

- pointermove 每步调 overAgentPanel → getElementById("agent").getBoundingClientRect()。agent 最大宽 720 在右侧 → x ≤ innerWidth−720 直接 false。
- 结果：nodeDrag 18.3/16.6（上一轮 16.6/16.8），噪声内；逻辑正确保留。


## 第 37 轮：临时去掉 setUI({dragging:true}) 的实验（已还原）

- nodeDrag 16.6/17.2（与保留时一样）→ 它不是 React 192 次调用的来源。已 git checkout 还原并重建。
