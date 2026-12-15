# NOVAI 性能优化 · 阶段总结（2026-12-15，19 轮后）

目录：`/Users/wepingli/Desktop/NOVAI-Pro/_wt-client` · 分支 `develop` · 未 push。

## 验收口径
- 五场景 p95 帧间隔 ≤16.7ms；同测量协议、同数据、有头 Chrome、DPR2、1440×900。
- 优先级 A 流畅度 > C 端到端等待 > D 资源占用 > B 启动/首屏。视觉等效用同主题同数据并排截图差异（MAE）。
- 只改 `_wt-client/develop`。3000 正式实例不碰；候选 3941、基线 3942（`/tmp/novai-perf-base-wt` f28efc34）。

## 场级结果（前后对比）

| 场景 | 基线 p95 | 候选 p95 | 状态 |
|---|---:|---:|---|
| 首页滚动（AB/BA） | 46.7 / 41.0 | 14.5 / 12.7 | ✅ |
| 「我的」滚动 | 45.5 / 38.1 | 9.5 / 9.3 | ✅ |
| 搜索（画布列表查 画布 0999） | 73.5 / 58.7 | 9.7 / 14.2 | ✅ |
| 页面切换·asset | 70.4 / 70.9 | 10.6 / 9.9 | ✅ |
| 页面切换·canvas | 46.3 / 50.2 | 16.3 / 16.8 | ⚠️ 贴线 |
| 页面切换·home | 25.5 / 28.7 | 16.0 / 14.1（受控） | ⚠️ 贴线 |
| 48 帧动画缩放（1000 note，k .15→.60） | 123–142 | 25.7 / 22.0（p50 14.8–15.9） | ❌ |

D 的 DOM 观测：我的页 300 卡 9303 DOM → 30 卡 1435 DOM，滤镜 949→2。
视觉：六页同数据截图 mean abs diff 0.04–0.46/255（home 0.46, canvas 0.19），>30 像素 home/canvas 0.1%，其余 0。

## 已落地的主要改动（develop，未 push）
- `7b5c9af3` 首轮：去 backdrop-filter 玻璃层（App 渐隐、Home 12 处、Me 卡片级、Market/Community/CanvasList）；Me 30 张分批。
- `eb38a704` 画布缩放时 `--zinv`/`--zui` 140ms 防抖（继承变量全树 RecalcStyle）。
- `91ef56b4` 搜索时关 `.cl-card` card-in 入场动画。
- `5146e8f1` 切页 `nv-motion-busy` 暂停首页 beam 动画。
- `acc2b9b5` 清最后 145 个角标 backdrop-filter（asset `.am-cm .kb`/`.am-dm .zm`、canvas `.nv-badge.on-image`）。
- `38c92cca` canvas 切回不重播 card-in；`978f8e71` card-in 去 filter blur。
- `ea2abad4` BeatAvatar 眼睛 rAF 只在指针活动 600ms 内读几何。
- `1286a8e6` 视口裁剪 doc 索引缓存；`f0124de9` Minimap 120ms 节流；`994d7b4c` MultiBar/BackToNodes/Comments 节流 + PeerCursors 门控。
- `e8f76de3` **note 便签加入 cullable**（之前漏了 → 1000 节点常驻绘制）；`0344b4f2` **cullRows 预计算**（apply 每帧不再 1000 次 dataset/Map/Set 查找）。

## 未完成
- 画布拖拽/缩放：p95 25.7/22.0 仍高于 16.7（p50 已 14.8–15.9）。trace 剩余：tick 179 / React 147 / apply 130 / GPU 1059（48 帧窗口）。
- 页面切换：canvas 16.3/16.8 贴线；其它页需低负载复核 (load 15–36 时噪声大)。
- C/D/B 未开始。
- 宿主机 load 15–36 → p95 噪声大（同版本 p95 22–46 飘）；多次否定实验已撤回（见 `2026-12-15-backdrop-filter-cost.md`）。

## 复现脚本（/tmp，测量用）
- `/tmp/novai_ab_home.cjs`、`novai_ab_me.cjs`、`novai_ab_search.cjs`、`novai_ab_switch2.cjs`、`novai_ab_switch_mini.cjs`、`novai_canvas_zoomanim.cjs`。
- 全量回归：`node tests/run-all.js --ci-baseline`（当前 4 基线失败 + 10 旧已知新增失败；非本轮引入）。


## 第 22 轮低负载复测（load 12.8，17:34）

- 首页滚动 9.0/9.2 ❌旧数字已过时；我的滚动 9.0/9.1；搜索 9.0/9.1；六页切换 7.4–9.1（全过）；48 帧动画缩放 13.6/12.9。
- 真实手势：pan 16.1/17.3、wheel zoom 17.0/15.2、nodeDrag 25.1/25.4（此前 nodeDrag 数字无效：按在 textarea 上并未拖动；改正为 nhead 探测点）。
