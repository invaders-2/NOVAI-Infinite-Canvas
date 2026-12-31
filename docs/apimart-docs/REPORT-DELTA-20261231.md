# APIMart 文档增量报告（2026-12-31 版）

> 语料：`https://docs.apimart.ai/llms-full.txt`，2,746,109 字节（2026-12-31 11:08 CST 抓取），sha256
> `db042084565f28c196c3ea01575b25e4e8c9212d8dfb33e3ef3df01812f0f3e6`。
> 上一版：2026-12-19 抓取，2,663,944 字节，sha256 `eb2551c2bf1a9702cb680b069c66b654b0f35f21002bcb0cde711273ea6d8a0d`。
> 定价接口：`https://apimart.ai/api/pricing/model?model=...` + `https://apimart.ai/zh/pricing`（2026-12-31 实时抓取）。

## 0. 一句话结论

- **Midjourney 新增 V9（`version: "9"` / `--v 9`）**：
  - 支持原生高清 `hd: true` 与 V9 专属思考模式 `thinking: true`（可同时开启；未指定版本开 `thinking` 自动切 V9）；
  - V9 仅支持 `fast` 速度（`relax` 400，`turbo` 自动按 `fast`），不支持 `draft` / `quality` / `Niji 9` / `Pan` / `Zoom` / `Inpaint` / `Remix`；有参考图且未显式指定比例时省略 `size` 跟随第一张参考图；
  - 新增 4 档 V9 Imagine 计费（`imagine-v9-fast` \$0.05 / `imagine-v9-hd-fast` \$0.10 / `imagine-v9-thinking-fast` \$0.125 / `imagine-v9-hd-thinking-fast` \$0.175）与 `upscale-4k`（\$0.125）/ `upscale-v9-select`（\$0.01），节点编辑器补 `v9` 版本、`思考模式 thinking` 开关与 `relax`/`quality` 禁用收敛；
- **图片新增 2 款 + 升级 1 款**：
  - `flux-3.1-image`：`mode=quality|fast`、`1MP/2MP/4MP/8MP/12MP/16MP`（兼容 1K/2K/4K）、15 比例 + `auto`、精确像素（须省略 `resolution`）、`mask_url`、`output_format=jpeg|png`、`nsfw_check`、12 档价目；
  - `hy-image-v3.5`（正式版）：6 比例 + `auto`（3:2/2:3/4:5/5:4 传比例会 400）、`1K/2K/4K`、透明 PNG 走 `generation_mode=transparent_normal|transparent_local_edit`、套图走 `generation_mode=multi + n=2..10`、参考图 ≤5（公网 URL）、6 档价目（含透明独立价）；
  - `muse-image-2-ext`：从旧 7 比例/无分辨率升级为 `auto + 8 比例含 21:9`、`1K/2K`、≤10 参考图、`nsfw_check`，补入 `1K/2K` 价目。
- **视频新增 5 族（6 模型）+ 升级 1 款**：
  - `seedance-2-6-flash`（别名 `doubao-seedance-2-6-flash`，点号不支持）：`480p/720p/1080p`（无 4K）、4–30s 或 `-1`、图 10 / 视频 5 / 音频 5、默认有声、`omni_reference_task_type`、无 draft、6 档价目；
  - `flux-3.1-video`：`mode=quality|fast`、`hd/fhd/qhd/uhd`（720p/1080p/2K/4K）、5–20s、8 比例 + `auto`、首帧 `first_frame_image`（无尾帧/无 draft）、参考/编辑 `image_urls/video_urls/audio_urls` ≤8、自带音轨、`nsfw_check`、16 档价目；
  - `Bach-1.0-Pro-Ads` & `Bach-1.0-Pro-Film`（大小写敏感）：`480p/1080p/4k`、t2v/i2v 5–16s / r2v 4–30s / 编辑继承源时长与画幅、`generate_audio` 默认 true、`seed` 1–100000、`task=t2v|i2v|r2v` + `task_mode=edit`、首尾帧 `image_url/end_image_url`、3 档价目；
  - `magi-2.5`：固定 `1080p`（须省略 `resolution`）、4–30s、6 比例（i2v 跟随首帧不含 21:9）、`generate_audio` 默认 true、参考上限大幅提升至 **50 图 / 10 视频 / 10 音频**、不支持 edit/extend/watermark；
  - `MiniMax-H3-Highspeed`（大小写敏感）：`480P/768P`、4–15s、6 比例 + `adaptive`（首尾帧跟随首帧）、首尾帧 `first_frame_image/last_frame_image`、参考 ≤9/3/3、`nsfw_check`、2 档价目；
  - `muse-video-2-ext`：从固定 10s/7 比例升级为 4–30s、`auto + 8 比例含 21:9`、`720p`、`generate_audio` 默认 true、20 图 / 5 视频 / 5 音频、全 7 种模式、`nsfw_check`，补入 `720P` 按秒价目。
- **音频与文本协议同步**：
  - 音频能力表与价目别名补齐 `ai-music`（与 `suno` 共用 V6/V6.1 及高级参数）；
  - 文本补齐 `qwen3.8-max`、`qwen3.8-omni-flash`、`gpt-6.3-astra`、`claude-opus-5-6`、`claude-sonnet-5-6`、`gemini-helium`、`glm-5.4`、`glm-5.3-flashx`、`kimi-k3.1-pro`、`kimi-k3.1-pro-highspeed`、`MiniMax-M4`、`minimax-m3.1-flash`、`mimo-v2.6-pro`、`mimo-v2.6-flash`、`step-5` 实时价目与内置 ID，`model_capabilities.py` 补 `qwen3.8` 看图启发式；
  - 记录 `qwen3.8-max` 集成要点（Chat 默认流式、内置工具仅 Responses、思考不可关）与 `GET /v1/models?expand=category|parameters` JSON Schema 契约。

## 1. 节点编辑器参数同步

- **图片节点**：
  - 分辨率档位白名单扩展支持 `1MP / 2MP / 4MP / 8MP / 12MP / 16MP`（`model.ts`、`novaiBackend.ts`、`main.py` 同步）；
  - 质量档文案补 `quality → 高质量`、`fast → 快速`，`flux-3.1-image` 复用质量入口并通过 `quality_field="mode"` 下发 `mode`；
  - 图片设置弹层新增「内容审核」开关（`m.nsfw` 驱动，`flux-3.1-image` / `hy-image-v3.5` / `muse-image-2-ext` / `gemini-nano-banana-3` 可开，默认关且不发 `nsfw_check`）；
  - `hy-image-v3.5` 复用「透明背景」与「系列模式（2–10 张）」控件，后端分别映射为 `generation_mode=transparent_normal|transparent_local_edit` 与 `generation_mode=multi`。
- **视频节点**：
  - 新增 `caps.gen_modes` → `ModelSpec.genModes` → `VideoSetPop`「生成档位」控件（`quality` / `fast`，用于 `flux-3.1-video`），通过 `gen_mode` 下发为上游 `mode`；
  - `APIMART_VIDEO_RESOLUTION_RANK` 补 `qhd=1440`、`uhd=2160`，支持 `flux-3.1-video` 全 4 档（720p/1080p/2K/4K）。

## 2. 计费与亏本熔断校验

- `_wt-client/server/credits/apimart_pricing.json` 写入全部新模型实时档位（含 gold / platinum / diamond / official）；
- `_wt-client/server/credits/pricing.py` 与 `novai-gateway/novai_gateway/pricing.py` 同步支持：
  - `flux-3.1-image` 的 `FAST/QUALITY` × `1MP..16MP` 选档（未显式 fast 默认按 QUALITY，防低估）；
  - `hy-image-v3.5` 的普通档与 `*-TRANSPARENT` 透明档分流；
  - `flux-3.1-video` 的 `FAST/QUALITY` × `REF` × `HD/FHD/QHD/UHD` 选档；
  - `novai-gateway/scripts/spec_pricing_report.py` 104 档实测 **0 亏本档**（所有档位 `net_usd >= 0`）。
