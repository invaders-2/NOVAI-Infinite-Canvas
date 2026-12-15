# 五页面性能工程验证报告（2026-12-15）

范围：首页、应用市场、素材库、社区、我的。工作目录 `_wt-client`，分支 `develop`，起点 `6d2f10d0`。
本报告只把**有数据支撑**的改动算作结果；没有把“100 倍”写成既成事实。

## 结论

- 最大、最确定的瓶颈在素材库「画布里的」：模板渲染时每个画布行都调用 `countForCanvas()`，每次 `uniqueItems().filter(...)` 重扫 5,000 条；1,000 个画布就是每次渲染约 500 万次条目扫描，并且 `canvasesFor()` 还在模板里重复过滤/排序。这解释了原始 12 秒级卡顿。
- 把这条派生链改为 Vue `computed` 派生索引（按真实响应式数据自动失效），同时预热后 `countForCanvas()` 为 O(1)；并对相同数据跳过无意义的状态替换、复用 `Intl`。
- 1000 画布 + 5000 素材的合成夹具下，端到端主线程耗时：首次进入 **12,380.4ms → 335.2ms（36.9×）**，再次进入 **9,291.2ms → 175.2ms（53.0×）**，从该页切往提示词面板 **23,692.7ms → 422.9ms（56.0×）**。
- 算法工作量上，最热的重复扫描从每次渲染约 **5,000,000 条 → 5,000 条（约 1000×）**。端到端没有到 100×，因为剩余是浏览器布局、绘制、图片/DOM 创建等固定成本；浏览器也只有 60/120Hz 刷新上限，不可能把帧率提升 100×。
- **没有达成的部分**：首页静止/滚动帧时间、“我的”滚动帧时间本轮未证明改善（宿主机 load avg 10–17，单次数字波动很大）；不能宣称五页面整体流畅度提升 100 倍。

## 测量口径

- 隔离后端：`NOVAI_PORT=3941 NOVAI_DATA_DIR=/tmp/novai-perf-5p-1215 NOVAI_AUTH_MODE=off python3 main.py`（未碰 3000 端口）。
- 脚本：`node tools/perf/five_pages_bench.cjs --base http://127.0.0.1:3941 --label <label> --rounds 1 --out <json>`
- 同一个 Chrome（Playwright Chromium 1248，headless），视口 1440×900@1，全新 context；用 route 注入同一套合成数据，避免把真实用户数据写进仓库。
- 合成规模：1000 画布、素材库 5000 资产/4 库、画布资产 5000 条/1000 画布、本地 2000、提示词 1700、社区 300、市场 250 条、MCP 30。它们是压力合成样本，不代表线上分布。
- 指标：CDP Performance.TaskDuration（主线程任务时间）、long task、DOM 数、API 请求数；rAF 采样帧间隔。多次运行可用结果保存在本目录两份 JSON。
- **环境限制**：运行期间宿主机负载很高（load average 10–17，很多常驻应用在占 CPU/GPU）。大卡顿（秒→百毫秒）结论非常明确；几十毫秒级与帧率数字不可靠，不能当作小改动收益。

## 原始热点（CPU profile 证据）

原始 bundle `index-aPfAqdrt.js` 的 CPU 采样中，前五热点合计 10 秒以上，都落在 `canvas.js`：

- `uniqueItems()`（被 `countForCanvas()` 调用）；
- `countForCanvas()` 本身；
- 它内部读 `canvas_id` 触发的 Vue reactive Proxy `get/track`；
- `canvasesFor()` 的过滤+中文排序。

## 本次改动

1. `web/src/pages/assets/lib/canvas.js`：`uniqueItems / categories / activeCat / canvasesFor / countForCanvas / modelOptions / baseItems / currentItems / scopeItems` 改为 `computed` 派生缓存；数据变化自动失效，保留原语义。
2. `web/src/pages/assets/panes/CanvasPane.vue`：侧栏画布按钮每批 120 个，带「显示更多画布（还有 N 个）」，全部画布仍可访问；避免首屏一次铺 1,000 个按钮。
3. `web/src/pages/assets/lib/state.js`：`setCanvasData`、local assets、providers、asset/prompt 库等响应完全相同时不换对象；真正数据变更照常更新。
4. `web/src/pages/assets/lib/util.js`：共享 `Intl.Collator` / `Intl.DateTimeFormat`，输出已逐值对照原调用。
5. `web/src/pages/community/CommunityPage.vue`：已有内容刷新不再换骨架屏；请求序号只认最后一次响应（防旧搜索覆盖新结果）；只在发现页拉精选接口。
6. `web/src/pages/me/MePage.vue`：已有作品刷新不再换骨架屏；`loadWorks` 同样按序号只认最后一次响应。
7. `tests/test_web_five_pages_perf.js`：21 项回归（派生计数、去重、筛选、排序、失效、O(1) 计数、相同数据不更新、Intl 等价、侧栏分批、社区/我的防旧响应与免骨架接线）。
8. `tools/perf/five_pages_bench.cjs`：同口径无头浏览器对照脚本（可复跑）。

没有新增运行依赖、没有改 API 合约/计费/网络请求语义、没有动 3000 端口；构建后仍只有一份前端 JS/CSS。JS 1,267.15KB→1,268.42KB，gzip 469.01→469.53KB（新增逻辑与回归脚本带来的小增量，无新资源）。

## 前后对照（同一脚本、同一合成规模；单次、受宿主机负载影响）

| 场景 | 基线 | 改动后 | 变化 |
|---|---:|---:|---:|
| 素材库首次进入（主线程） | 12,380.4 ms | 335.2 ms | 36.9× |
| 素材库再次进入（主线程） | 9,291.2 ms | 175.2 ms | 53.0× |
| 素材库切往提示词（含待刷新任务） | 23,692.7 ms | 422.9 ms | 56.0× |
| 社区再次进入 | 149.3 ms | 82.2 ms | 1.8× |
| 我的再次进入 | 508.4 ms | 187.2 ms | 2.7× |
| 社区搜索 | 106.7 ms | 32.7 ms | 3.3× |
| 应用市场切到技能 | 264.5 ms | 187.3 ms | 1.4× |

其余小项（首次进入应用市场/社区/我的、素材库工作流等）差异 <±30ms 或方向相反，属于噪声或并未改善；没有列为收益。

帧时间（rAF 采样）没有改善：首页静止 28.6→26.9fps，首页滚动 16.4→12.4fps，我的滚动 36.2→32.6fps。原因是尾端绘制/栅格化（Chrome trace：RasterizerTask、LayerTreeHost::DoUpdateLayers、Commit），不在本次数据层改动范围内；加上宿主机 load 高，不能作为稳定对比。若要继续，需在空闲机器用真实 GPU trace 查首页 WebGL 光幕 + backdrop-filter 的组合，不能盲目删磨砂。

## 验证

```text
cd web && npm run build                          # ✓ 303 modules, built in 5.50s (最后一次)
python3 tools/refresh_static_versions.py --write # 已刷新 0 个静态页（VERSION 2.0.33）
python3 tools/refresh_static_versions.py         # dry-run 0
node tests/test_web_five_pages_perf.js            # 五页面性能回归：21 项通过
node tests/run-all.js --ci-baseline               # 264/279 通过；基线内失败 4 条（已知），新增 11 条
```

`run-all` 的新增 11 条里，10 条在 `git archive HEAD` 的干净基线副本上同样失败；剩余 `test_desktop_psd_component.js` 单独复跑、当前与基线均通过（并行测试执行顺序/临时目录竞争导致，曾失败后单独重跑通过）。本次新增的 21 项测试全过，未发现由本次改动造成的新失败。基准脚本 `pageErrors` 为 0。

## 未完成 / 遗留

- 没有实现“五页面全量 100 倍”。端到端最高测得 56×（旧版单次长卡顿），最重路径算法工作量约少 1000×，但墙钟不到 100×。
- 首页与我的滚动帧时间仍慢，达到“100 倍流畅”需要继续研究渲染层（例如 WebGL 光幕和 backdrop-filter 的组合）；本轮试过滚动暂停光幕、滚动临时去磨砂、content-visibility，均无稳定收益，已撤回，未留在产品。
- 合成数据不代替真实用户素材、真实网络和真机 GPU。发布前需用真实数据分布复测；本轮未 push、未打包。

复现证据：`docs/perf-audit/2026-12-15-five-pages-baseline.json`、`docs/perf-audit/2026-12-15-five-pages-after.json`。
