# 顶部渐变磨砂玻璃恢复（第 94 轮，2026-12-15）

**触发**：用户反馈「软件顶部的渐变磨砂玻璃质感要保留，不能去掉」。
**范围**：`_wt-client`，`develop`。候选 3941 / 基线 3942；有头 Chrome 1440×900，DPR2。

## 问题

第 1 轮 `7b5c9af3` 为了过 16.7ms 硬线，把 `web/src/App.vue` 的 `.tb-fx`（顶栏）/ `.bt-fx`（底栏）从「三层 backdrop-filter（2 / 8 / 20px）+ 3 个渐隐 mask + 1 层底色渐变」简化成了「1 层纯渐变」。
这不符合「视觉等效」，用户明确要求这个质感不能去掉。

## 为什么现在可以原样恢复

早期「只留一层 20px 仍 24–29ms」的结论是在首页还有 58 个 backdrop-filter 元素（composer、tile、角标…）时测的；
那些全清完之后 GPU 不再被它们压住。同一页用注入对照（不改源码，只往 `.tb-fx` 里塞层）测了 4 个变体，两轮交替：

| 变体 | r0 p95 | r1 p95 | fps |
|---|---:|---:|---:|
| c0 仅底色渐变（恢复前） | 9.1 | 9.1 | 120 |
| c1 +20px 一层 | 9.0 | 9.1 | 120 |
| c2 +8px / 20px 两层 | 9.0 | 9.0 | 120 |
| c3 原样三层 2/8/20px | 9.0 | 9.0 | 120 |

→ 顶/底 6 层全回来也在预算内（原样三层没有可测的额外成本）。于是把 `App.vue` 的顶/底 CSS 原样回退：
各 4 个 `<i>`，前三个为 backdrop-filter + mask，第四个为底色渐变。逐行对照 f28efc34 只剩注释差异。

## 改动

- `web/src/App.vue`：恢复 `.tb-fx` / `.bt-fx` 的 4 个 `<i>` 与三条 `backdrop-filter` / `-webkit-backdrop-filter` + `mask`（2 / 8 / 20px saturate(160%)）和底色渐变；注释加出处。
- `tests/test_web_glass_perf.js`：把「App 不应有 backdrop-filter」改为：App 恰好 6 条非 -webkit 的 `backdrop-filter` 声明、顶/底各 4 个 `<i>`、三层模糊与 mask、底色渐变都在；其它页仍然禁用 backdrop-filter。34 项通过。
- 重建 `static/v2`：`index.html`、`assets/index-C_h2De01.js`、`assets/index-DXkNv7HE.css`（旧的 `index-CByN16j8.js` / `index-Xfh3RUoC.css` 删除）。

## 恢复后复测（headful, DPR2, AB/BA 各 1 轮）

| 场景 | 候选 p95 | 同轮基线 p95 | 判定 |
|---|---:|---:|---|
| 首页滚动 | 9.1 / 9.2 | 9.3 / 9.3 | ✅ |
| 「我的」滚动 | 9.2 / 9.2 | 16.7 / 16.7 | ✅ |
| 搜索（画布列表） | 9.2 / 8.5 | 16.7 / 16.7 | ✅ |
| 页面切换（六页 ×2 轮，12 样本） | 8.6–9.3 | 8.8–13.9 | ✅ |
| 我的页 backdrop-filter 元素数 | 8（顶3+底3+2 个弹框） | 949 | — |

切页 readyMs：候选 2.4–7.0（中位 2.9），基线 7.9–10.7 —— 没回退。

说明：本轮 load 7.8–10.9。同轮基线的**首页滚动**也测得 9.3ms（上一轮最终测是 16.7），原因没追；
所以不拿这一轮首页当「相对基线提升」的证据，只报「≤16.7 硬线仍通过」。我的 / 搜索 / 切页的基线仍为 16.7 或更高。
画布编辑器 `isCanvas` 时 `showBar=false`、`isFull=false`，不渲染 tb-fx——不受影响，本轮未动画布代码。

## 视觉等效

恢复后候选 / 基线同样滚动到 scrollTop=600，截顶部 220 CSS px（DPR2 → 2880×440 像素）：

- 平均绝对差 **0.315 / 255**；差 >30 的像素 **0.0%**；差 >8 的 0.42%。
- 分段 meanAbs：0–60 CSS px 0.142，60–120 0.119，120–180 0.412，180–220 0.721。
- （对照）恢复前纯渐变 vs 原样三层注入：meanAbs 1.54 / 255，差 >30 0.59%。

截图和数字：`evidence-2026-12-15-top-glass/top-strip-*.png`、`top-strip-visual-diff.json`。

## 证据 / 复现

- `evidence-2026-12-15-top-glass/home-scroll.json`、`me-scroll.json`、`search.json`、`page-switch2.json`、`variants-injection.json`
- 脚本：`/tmp/novai_glass_front.cjs`（变体注入）、`/tmp/novai_glass_visual_compare.cjs`（截图对比）；标准脚本 `/tmp/novai_ab_home.cjs`、`novai_ab_me.cjs`、`novai_ab_search.cjs`、`novai_ab_switch2.cjs`（`DPR=2 ROUNDS=2 LABEL=glass-restored`）
- 回归：`node tests/test_web_glass_perf.js`（34 通过，含 6 条 backdrop-filter 声明与 4 个 `<i>` 断言）、`test_web_five_pages_perf.js`（21 通过）、`test_web_home_canvas_scroll_perf.js`（12 通过）、`test_canvas_list_layout.js`（86 通过）；`tsc --noEmit` exit 0。

## 结论

顶部（以及同款的底部）渐变磨砂玻璃按原样恢复，`≤16.7ms` 硬线仍通过：恢复后四个场景候选 p95 全部 8.5–9.3ms。
