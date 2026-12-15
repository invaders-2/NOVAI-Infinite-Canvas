# APIMart 文档增量报告（2026-12-15 版）

> 语料：`https://docs.apimart.ai/llms-full.txt`，2,612,765 字节 / 93,659 行，sha256 `f68d79ad633abdbe03feef1a0e29184d471b200ee8ca5f91f765ab3cff950fd6`（2026-12-15 抓取，本地 /tmp/apimart-llms-full-zh-20261215.txt）。
> 页面时间：逐页抓 HTML 的 JSON-LD `dateModified`（2026-12-15 抓），存 /tmp/apimart-moddates.json；sitemap 的 lastmod 有缺。
> 基线：protocol_updates.json v11（2026-12-09）、main.py 的能力表、server/credits/apimart_pricing.json（12-06 后）。

## 0. 一句话结论

1. **Seedream 5.5 没有 4K 的原因**：能力表还停留在 11-11 的「resolution 只有 1K/1.5K/2K」。12-05 文档新增「4K 输出」：4K **不是** resolution 档位（传 `"4K"` 会 400），要在 `size` 写精确像素（`16:9 → 3840x2160` 等 10 个推荐值）并**省略 resolution**。本轮回填 4K 档 + 逐比例精确像素映射 + 去掉精确像素请求里的 resolution，并把 4K 价档补进价目。
2. **12-09 之后新页面/模型**：`nano-banana-3-ext`（Nano Banana 3 Ext，12-14 更新）、`happywan` / `happywan-prime`（12-08）、`kling-v4.5-preview`（12-15）、`pixverse-v7`（12-15）、`seed-audio-1.5`（12-10，音视频外的新接口）。
3. **协议侧其它变化**：happywan 参考图要同时发 `generation_type: reference`；pixverse-v7 Fusion 参考素材走 `image_references/video_references/audio_references`（不是 image_urls），image_urls 只做单图首帧；veo3.1-lite 新增别名 `veo3.1-lite-ext`；veo3.1 新增 `enable_gif`；音乐模型名改 ai-music（suno 仍是别名）且版本表到 v6.1；seed-audio-1.5 走独立 `/v1/audios/generations` + `/v1/audios/voices`（客户端音频节点只走 /v1/music/generations，暂未接，未加入自动更新）。
4. **价目**：seedream-5-5 的 12-15 官网价变了（1K 0.016 / 2K 0.028 / 4K 0.0632，discount 结构也变）；新 4 视频模型和 nano-banana-3-ext 价目按 `GET apimart.ai/api/pricing/model` 实测补录。

## 1. dateModified 分组（12-01 之后；只列有实质改动的）

| 时间 (UTC) | 页面 | 本轮处理 |
| - | - | - |
| 12-15 11:41 | api-reference/audios/music/*（15 页） | 音乐模型改 ai-music + v6.1/v6.1-wild 等版本；新参数只留档，客户端仍发 suno+v6 |
| 12-15 07:41 | videos/kling-v4.5-preview/generation | 新模型 → 能力表 + 内置 ID + protocol v12 |
| 12-15 02:44 | videos/pixverse-v7/generation | 新模型 → 能力表 + 专用参考字段 + protocol v12 |
| 12-14 09:23 | images/gemini-nano-banana-3/generation | 新增 Ext 模型 nano-banana-3-ext；thinking_level / media_resolution / task=upscale|svg 等新参数只留档 |
| 12-10 09:40 | audios/seed-audio-1-5/{generation,voices} | 新音频接口 → 只写 protocol change，不接音频节点 |
| 12-10 04:04 | videos/veo3/generation | veo3.1-lite-ext 别名（已归一）+ enable_gif（只留档） |
| 12-09 08:55 | audios/music/*（另一批） | 同上 |
| 12-08 10:53 | videos/happywan/generation | 新模型（happywan / happywan-prime）→ 能力表 + generation_type=reference |
| 12-05 11:05 | images/seedream-5-5/generation | 4K 精确像素 → 能力表 + 映射 + 价目 |

## 2. Seedream 5.5 4K 的事实（文档原文摘句）

- 「在 `size` 中填写具体像素宽高，例如 `3840x2160`，并省略 `resolution`。`size` 或 `resolution` 传入档位值 `4K` 会返回 HTTP 400。图层拆分最高为 `2K`。」
- 推荐像素：16:9 3840x2160 / 9:16 2160x3840 / 1:1 2880x2880 / 4:3 3264x2448 / 3:4 2448x3264 / 3:2 3504x2336 / 2:3 2336x3504 / 21:9 4368x1872 / 2:1 4064x2032 / 1:2 2032x4064。
- 精确像素校验：总像素 921,600–8,294,400，宽高比 1/16–16。
- 计费：4K 档 = 总像素 4,624,221–8,294,400。

## 3. 本轮落码（_wt-client，develop）

- main.py：`APIMART_SEEDREAM_55_4K_PIXELS` + `apimart_exact_size_tier_value`；seedream-5-5 caps 的 resolutions 加 4K、exact_size / exact_size_omit_resolution / min_pixels / max_pixels；4K 档按比例换精确像素后不再发 resolution。
- main.py：APIMART_VIDEO_MODEL_CAPS 新增 happywan（含 happywan-prime 家族匹配）/ kling-v4-5-preview / pixverse-v7；APIMART_BUILTIN_MODEL_IDS video 加对应正式 ID；veo3.1-lite-ext 归一；nano-banana-3-ext 图片 caps + 别名。
- main.py 视频提交分支：happywan 参考模式补 generation_type=reference；pixverse-v7 Fusion 发 image_references/video_references/audio_references，单图首帧 image_urls 只 1 张、参考模式不发 omni_reference_task_type。
- server/protocols/protocol_updates.json：追加 v12（new_models 4 视频 + 1 图像；protocol_changes；model_caps；parameter_changes）。
- server/protocols/protocol_updates.py：CAPS_BOOL_FIELDS 加 exact_size_omit_resolution / reference_requires_generation_type / reference_media_fields。
- server/credits/apimart_pricing.json：seedream-5-5 换成 12-15 最新 6 档（含 4K 0.0632）；新增 happywan / happywan-prime / kling-v4.5-preview / pixverse-v7 / nano-banana-3-ext 价目。
- static/js/canvas.js、static/js/smart-canvas.js：seedream-5.5 的 resLevels 加 4k；MODEL_TIER_PIXELS 加 4K 逐比例像素；apiImageSize 改成逐模型像素优先（覆盖 SIZE_MAP 的 gpt-image 4K 映射）。
- 测试：test_apimart_model_caps.py、test_apimart_mock_upstream.py（4K 请求体 / 三个新视频模型请求体）、test_canvas_preset_matrix.js、test_model_capabilities.js、test_think_level_protocol_updates.py 等。

## 4. 文档已改但本轮未接编辑器的新参数（留档）

- nano-banana-3-ext：thinking_level（minimal/medium/high）、media_resolution（low/medium/high/ultra_high）、task=upscale|svg（官方版）/ generation_type=upscale|svg_layering（Ext）、video_url(s)/document_urls、system_instruction、google_search/image_search。
- happywan：return_last_frame、generation_type=frame。
- veo3.1：enable_gif。
- 音乐：ai-music + v6.1/v6.1-wild 等版本、vocal_gender/style_weight/weirdness_constraint/audio_weight/variety/max_mode/custom_model_id/auto_lyrics/negative_tags/persona_id。
- seed-audio-1.5：/v1/audios/generations（task_type=generate|separate|dubbing）+ /v1/audios/voices。

## 5. 未知 / 未验证

- 新模型的付费实测（分辨率/时长边界）没有做；只按文档写能力表。
- pixverse-v7 的 image_references 未传 ref_name（可选）；未验证上游是否接受缺省 ref_name。
- kling-v4.5-preview 的 480p/1080p 大小写按文档小写下发（文档只列小写）。
- 12-15 价目页解析（/tmp/apimart_pricing_new_1215.json）只覆盖 240 个展示模型、且没抓详情页；除本轮列的 6 个模型外，其余模型价目没有整表替换。
