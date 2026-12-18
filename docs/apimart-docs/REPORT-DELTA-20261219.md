# APIMart 文档增量报告（2026-12-19 版）

> 语料：`https://docs.apimart.ai/llms-full.txt`，2,663,944 字节（2026-12-19 01:16 CST 抓取），sha256
> `eb2551c2bf1a9702cb680b069c66b654b0f35f21002bcb0cde711273ea6d8a0d`。
> 上一版：2026-12-15 抓取，2,612,765 字节，sha256 `f68d79ad633abdbe03feef1a0e29184d471b200ee8ca5f91f765ab3cff950fd6`。
> 来源站点：`docs.apib.ai` 与 `docs.apimart.ai` 的 llms.txt sha256 相同（`8a18f127…`），是同一站点。
> 逐页 diff：按 `Source:` 分节对比上一版全量文本；另有 sitemap lastmod 对照。

## 0. 一句话结论

- **新视频模型 Seedance 2.6**（`seedance-2-6`，12-18 新页）：720p/1080p/4k、4–30 秒或 -1、
  图 30 / 视频 10 / 音频 10、generate_audio 默认 true、支持 seed / watermark / nsfw_check、
  `omni_reference_task_type`（auto/reference/edit/extend）、**不支持 draft**。
- **HappyWan Prime 新增 4K 与 4K HDR**（12-17 改页）：只有 `happywan-prime` 有
  `resolution=4K` 与 `dynamic_range=sdr|hdr`（hdr 必须配 4K），4K 还可用 `UHD`/`DCI` 画幅；
  价目接口新增 4K / 4K-input / 4K-HDR / 4K-HDR-input 档。
- **Muse Image / Video 2.0 Ext 换正式 ID**（12-18 改页）：`muse-image-2-ext` / `muse-video-2-ext`，
  旧 `muse-image-ext` / `muse-video-ext` 仍兼容、参数相同；能力也大幅扩展（多模态附件、generation_type 等）。
- FlowMusic 12-16 新增 Lyria 4 的 music/cover/extend/replace 四个子接口页；PixVerse V7 12-16 补纯音频 Fusion。

## 1. 逐页变化（compare 上一版 llms-full.txt）

新增 5 页：

- `audios/flow-music/cover-lyria-4`、`extend-lyria-4`、`music-lyria-4`、`replace-lyria-4`
- `videos/seedance-2-6/generation`

改动 23 页（有实质内容的）：

| 页面 | 实质变化 | 本轮处理 |
| - | - | - |
| videos/seedance-2-6/generation | 新模型（见 §2） | 能力表 + 内置 ID + 价目 + protocol v13 + 测试 |
| videos/happywan/generation | happywan-prime 4K / dynamic_range / output_format / 4K UHD|DCI | caps 4K + dynamic_range + HDR 选价（见 §3） |
| images/muse-image-ext/generation | 改正式 ID muse-image-2-ext；多模态（video/audio/document_urls）、1K/2K、auto 与更多比例、精确像素 | 只接新 ID 的别名（见 §4），其余留档 |
| videos/muse-video-ext/generation | 改正式 ID muse-video-2-ext；4–30 秒、21:9、generate_audio、generation_type 多模式、多模态附件 | 只接新 ID 的别名（见 §4），其余留档 |
| audios/flow-music/{music,cover,extend,replace,...} | 新增 lyria-4 子接口；Lyria 4 length 1–300（3.x 仍 1–240）；seed / lyrics 字段 | 留档（客户端只走主 /v1/music/generations 主生成） |
| videos/pixverse-v7/generation | 纯音频 Fusion（audio_references 单独可传、prompt 可省、aspect_ratio 不能 auto）；ref_name；素材上限放宽 | 留档，未改提交分支 |
| 其它（quickstart 等 4 页） | 仅页面重排/文案 | — |

## 2. Seedance 2.6 事实（12-18 新页）

- `model` 固定 `seedance-2-6`，也接受 `doubao-seedance-2-6`；**带点写法 `seedance-2.6` 不支持**。
- `resolution`：`720p`（默认）/ `1080p` / `4k`；**不支持 480p / 2k / 2160p**。
- `size`：16:9、4:3、1:1、3:4、9:16、21:9、adaptive；首帧 / 首尾帧、编辑、延长只能 adaptive。
- `duration`：4–30 整数，或 `-1`；`generate_audio` 默认 true；`watermark` 默认 false；
  `output_format`：mp4（默认）/ mov；`seed`；`nsfw_check` 默认 false。
- 素材：`image_urls` + `image_with_roles` 图片合计 ≤30（first_frame / last_frame 各 1、reference_image）；
  `video_urls` ≤10（单段 2–30 秒、合计 ≤30 秒）；`audio_urls` ≤10（同前）；首尾帧不能与视频/音频同用。
- `omni_reference_task_type`：auto / reference / edit / extend；`web_search`、`tools[{type:"web_search"}]`、`return_last_frame`。
- **不支持 draft**（`draft` / `draft_task_id` 传了同步 400）；模板里不要沿用 Seedance 2.5 的草稿入口。
- 计费（价格接口 2026-12-19）：720P 0.25272 / 1080P 0.62208 / 4K 1.01088 USD 每秒；
  带参考视频的输入档 720P-input 0.1512 / 1080P-input 0.37424 / 4K-input 0.62208。

## 3. HappyWan Prime 4K / HDR

- `resolution`：**只有 happywan-prime 支持 `4K`**；happywan 仍 480P / 720P / 1080P。
- `dynamic_range`：sdr（默认）/ hdr，只有 happywan-prime 有；`hdr` 必须 `resolution=4K`（否则 400）。
- 4K 下可用 `aspect_ratio`（或 size）的 `UHD` / `DCI`（首尾帧时不能）。
- 价目新增：4K 0.4852944 / 4K-input 0.2911768 / **4K-HDR 0.5588232** / 4K-HDR-input 0.2911768（diamond 实付，official 取接口标价；HDR 无标价，official 按同值兜底）。
- 网关报价必须把 `dynamic_range=hdr` 选到 4K-HDR 档，不能按普通 4K 卖（0.485 vs 0.559 每秒）。
  `pricing._hdr_tier_for` + spec_pricing 全量覆盖已接；`video_input` 时选 4K-HDR-input。

## 4. Muse 2.0 Ext 改名

- 正式 ID：`muse-image-2-ext` / `muse-video-2-ext`；旧 `muse-image-ext` / `muse-video-ext` 同参数兼容。
- 能力（文档 12-18）：Muse Image 2.0 Ext 多模态输入（image/video/audio/document_urls，总 10 个附件 100 MiB）、
  比例 21:9 + auto、1K / 2K（4MP 同义）或精确像素、n 只能 1、WebP；
  Muse Video 2.0 Ext 4–30 秒、8 比例含 21:9、720p/auto、`generate_audio` 默认 true、`generation_type`
  （text_to_video/frame/first_last/reference/video_to_video/edit/extend）等。
- **本轮只接 ID 别名**（caps 别名、内置 ID 清单、protocol v13 parameter change），不改其它 caps / 提交分支。
  原因：新能力涉及 `generation_type`、document_urls 等尚未接入的字段；沿用旧 caps 继续可跑。
- 价目接口该模型无 `billing_type`（muse-image-ext 本就未入价目）——本轮未动价目。

## 5. 未接 / 留档

- FlowMusic Lyria 4 子接口（coverFlowMusic/extendFlowMusic/replaceFlowMusic）——音频节点只走主生成接口。
- FlowMusic `seed` / `lyrics` 参数、Lyria 4 `length` 1–300 限制——未加节点输入。
- PixVerse V7 纯音频 Fusion（`audio_references` 单独）、`ref_name` 提示词引用——未改提交分支。
- Muse 2.0 Ext 的能力扩展 / document_urls / generation_type。
- Seedance 2.6：`output_format` mov、`web_search`、`tools`、`return_last_frame` 未新增 UI 控件（后端可透传的现有字段照旧）。
- happywan-prime 4K 的 `UHD` / `DCI` 画幅：未进编辑器比例白名单（通用 7 比例仍可选）。

## 6. 本轮落码（_wt-client，develop；gateway 同轮）

- main.py：`APIMART_VIDEO_MODEL_CAPS["seedance-2-6"]`、`happywan-prime`（4K + dynamic_range）、
  `dynamic_range` caps payload / CanvasVideoRequest / body；Muse 2-ext caps 别名与内置 ID；Seedance 2.6 内置 ID。
- server/credits/apimart_pricing.json：seedance-2-6 6 档 + alias；happywan-prime 4K/4K-input/4K-HDR/4K-HDR-input。
- server/protocols/protocol_updates.json：v13；protocol_updates.py：CAPS_LIST_FIELDS 加 dynamic_range。
- novai-canvas-ui：modelCaps dynamic_range → ModelSpec.dynamicRange → VideoParams.dynamicRange →
  VideoSetPop 的「动态范围」控件（4K 才能开 HDR；切非 4K 清掉）；novaiBackend 发 dynamic_range。
- gateway：pricing._hdr_tier_for 选 HDR 档；门控与 spec 写入沿用现有机制。
- 测试：见各 repo 的 git commit 与验证输出。
