# 首页与画布列表滑动帧时间报告（2026-12-15 第二轮）

范围：首页、画布列表、应用市场、素材库、社区、我的（用户补充“其他页面也要”后六个核心页都进同一个默认滚动基线）。起点为上一轮提交 `c483916e`，工作目录 `_wt-client` 的 `develop`。

> **视觉约束追记（最终状态）**：用户明确“不能失去视觉效果”后，第 3 项的 WebGL 光幕降分辨率/帧率已撤回，`NvVeilBg.vue` 恢复原来的 0.35 / 24fps；第 47–54 节的首页 A/B 是撤销前的历史记录，不代表当前版本。当前只保留不改变视觉效果的画布列表懒挂载、缓存和批次修复；首页不再宣称有帧率提升。

## 结论

- **画布列表有稳定改善**：默认滚动 37.2 → 49.9 fps；滚动加载多批后切回 1,520.5 → 329.5 ms；切回时把列表打回 12 张的批量销毁问题已消除；在已展开大量卡片时搜索的 1,512.9 ms 中间回退已压到 377.8 ms。
- **首页（原视觉效果不变）**：本轮曾用低光幕（0.25 分辨率 / 12fps）做同窗口 A/B，静止平均 34.1→40.0 fps、滚动 17.8→27.0 fps；该方案按用户“不能失去视觉效果”要求已撤回，恢复原 0.35 / 24fps 后首页没有保留的帧率提升。绝对帧率仍低于 60fps，不能报 100 倍。
- **其余四个核心页本轮也纳入六页基准**，但没有新增、可稳定归因的滚动提升：滚动值随宿主机 load 11–26 大幅波动；上一轮的数据加载优化仍然在。
- 本次没有增加依赖/资源、没有改 API、计费、账号、数据格式或功能；只调整渲染/加载时机与节流。仍未达到“整体 100 倍”；按帧率算浏览器上限也不可能做到 100 倍。

## 测量方法

- 隔离后端：`NOVAI_PORT=3941 NOVAI_DATA_DIR=/tmp/novai-perf-six-1215 NOVAI_AUTH_MODE=off NOVAI_LAN_AUTH=0 python3 main.py`（没碰 3000）。
- 对照旧版：`git archive HEAD` 导到 /tmp，再在 3942 起一份旧版静态产物；同一 Chrome、同一时段交替跑。
- 同字体：1440×900@1、全新 browser context、Playwright Chromium；固定 route 注入 1000 画布 / 5000 画布资产 / 5000 资产库 / 300 社区 / 250 市场等合成数据。
- 先量六页**默认状态**滚动（避免之前搜索筛选后列表变小的偏差），再测切回、搜索等。`tools/perf/five_pages_bench.cjs` 已按这个顺序。
- 采样：rAF 帧间隔 p50/p95；CDP Performance TaskDuration/ScriptDuration/Layout/RecalcStyle、long task、DOM 数、API 数。宿主机 load average 约 11–26，存在很多常驻应用占 CPU/GPU；小数和单次结果不作结论。

## 改动

1. `web/src/App.vue`：`CanvasListPage` 改成 `v-if="state.visited.canvas"`，首次进入画布列表才挂载；首页不再在隐藏状态下白拉 1,000 张画布并渲染隐藏 DOM。
2. `web/src/pages/canvas/CanvasListPage.vue`：
   - `visible` watch 改 `{ immediate: true }` 并移除 `onMounted` 的 `loadAll()`，进入列表才加载（直接打开画布时也不偷拉列表）；
   - `loadCanvases / loadFolders / loadTrash` 返回相同 JSON 时不再替换数组，避免切回就全量重算与重置批次；
   - `renderLimit` 只在 query/sort/activeFolder 改变时回 12；数据刷新保留已展开批次并只做 clamp；
   - 筛选切换用临时 `skipListAnim` 把 TransitionGroup 名从 `card` 换成 `card-skip`（80ms），避免上百张卡逐张量退场布局，正常新增/删除动效保留；
   - `thumbsOf` 用 WeakMap 按源数组缓存，`formatTime` 用 Map 缓存；按名称排序改用共享 `zhCompare`。
3. `web/src/components/NvVeilBg.vue`：**已撤回试用的视觉降档**，恢复原 `RES_SCALE 0.35`、`FRAME_MS 1000/24`；原 shader、`preserveDrawingBuffer`、`prefers-reduced-motion` 和 IntersectionObserver 暂停都未变，视觉零折损。
4. `tools/perf/five_pages_bench.cjs`：扩成六页；滚动测量前置到筛选前，并加画布列表、canvas 搜索、首页同窗口 A/B 的模式。
5. `tests/test_web_home_canvas_scroll_perf.js` 新增 12 项；`tests/test_canvas_list_layout.js` 原 TransitionGroup 字面量断言按动态 name 更新并新增“正常 card / 筛选 card-skip”断言。

## 前后数据

### 画布列表与启动（同脚本，单次；与宿主机负载相关）

| 项目 | 基线 | 改动后 | 变化 |
|---|---:|---:|---:|
| 画布列表默认滚动 | 37.2 fps / p95 66.7ms | 49.9 fps / p95 33.4ms | +34% |
| 画布列表滚动多批后切回 | 1,520.5 ms / 布局 855ms | 329.5 ms / 布局 18ms | 4.6× |
| 已展开大量卡片后搜索（中间回退→修复） | 1,512.9 ms（中间版） | 377.8 ms | 4.0× |
| 应用启动 DCL（第一次进入首页） | 1,116 ms | 597 ms | 1.9× |
| 应用 load | 2,339 ms | 1,178 ms | 2.0× |

画布列表首屏一直是 12 张一批；本次没有改它的分页规则，只去掉重复加载/隐藏挂载/无意义重置退场开销。

### 首页：已撤回的低光幕方案 A/B（仅历史记录，不代表当前版本）

| 场景 | 旧版（两次） | 新版（两次） | 平均变化 |
|---|---:|---:|---:|
| 首页静止 | 30.3 / 37.9 fps（均 34.1） | 41.9 / 38.0 fps（均 40.0） | +17% |
| 首页滚动 | 17.7 / 17.9 fps（均 17.8） | 27.0 / 27.0 fps（均 27.0） | +52% |

旧版=提交 c483916e（旧光幕、CanvasList 隐藏预挂载）；当时新版=低光幕 + CanvasList 懒挂载。A/B 交替能抵消部分负载变化，但负载仍高，只能当方向证据。DOM 节点 724→455（初始首页，少掉隐藏的画布列表，这一项保留）。**低光幕已撤回，所以首页 A/B 的帧率收益不再保留。**

### 其余四页（六页默认滚动基线）

| 页面 | 基线 | 改动后 | 说明 |
|---|---:|---:|---|
| 应用市场 | 49.8 fps | 53.3 fps | 噪声内，不当作提升 |
| 素材库 | 51.9 fps | 44.9 fps | 负载升高，未改善 |
| 社区 | 50.9 fps | 53.6 fps | 噪声内 |
| 我的 | 34.6 fps | 25.2 fps | 负载升高，未改善；是主要未解项 |

## 验证

```text
cd web && npm run build                                # 303 modules; built
python3 tools/refresh_static_versions.py --write       # 0 处；dry-run 0
node tests/test_web_home_canvas_scroll_perf.js         # 12 项通过
node tests/test_canvas_list_layout.js                  # 86 项通过
node tests/test_web_five_pages_perf.js                 # 21 项通过
node tests/run-all.js --ci-baseline                    # 266/280；4 条已登记旧失败；10 条新增失败
```

10 条新增失败全在未改动的画布/桌面代码里；上一轮已在 `git archive HEAD` 干净基线复跑确认同样失败，本轮新增的 12 项测试通过。`pageErrors` 为 0。低光幕实验截图曾确认画面完整，但视觉降档已按用户要求撤回，当前使用原 0.35 / 24fps。

## 仍没做到 / 下一步

- 撤回低光幕后，首页滚动没有保留的提升（基线 13.8fps 左右）；我的滚动 25–35fps，离 60fps 还远，更谈不上 100 倍。
- 首页主要成本仍是 WebGL 光幕 + backdrop-filter 的绘制/合成；之前试过滚动暂停光幕、滚动去磨砂、content-visibility，均无稳定收益，已撤回。
- 继续要先在低负载机器（或真机 GPU）跑 Chrome trace，拆 `RasterizerTask` / `LayerTreeHost::DoUpdateLayers` 的具体 tile；当前 load 11–26 时单次帧率没有统计显著性。
- 没有 push、没有打包。

证据：`docs/perf-audit/2026-12-15-home-canvas-scroll-baseline.json`、`…-after.json`、`…-lowveil.json`、`…-ab.log`。
