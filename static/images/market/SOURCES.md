# 应用市场「最新上线」封面来源

2026-12-15 第七轮：轮播换成网关当前「已上架」的最新 7 个模型（用户确认）：Nano Banana 3、GPT Image 2.6、Seedream 5.5、Kling Image 4.0、HappyWan、Seedance 2.5、MAGI-2。
上一轮的 MiniMax H3-Image、Kling 4.0、Gemini Omni 1.2 Flash 已经不在网关已上架清单里，退出轮播（旧封面 `showcase-minimax.jpg` / `showcase-kling.*` / `showcase-gemini.*` 保留作来源记录）。
全部封面统一 1920×1080 JPG q90；视频 1920×1080 / H.264 / faststart / 无音轨。

> 说明：模型示例素材来自厂商官方网站、官方文档或 APIMart 官方模型页，仅在产品内展示该模型用；**对外发布前需确认授权**。

| 文件 | 模型 | 来源 | 裁切 / 说明 |
|---|---|---|---|
| `showcase-gpt26.jpg` | GPT Image 2.6 | OpenAI 官方发布页 <https://openai.com/zh-Hans-CN/index/introducing-images-2-6/> 的官方示例图「玻璃鲸鱼」（PicsArt 创作，2048×1152）：<https://images.ctfassets.net/kftzwdyauwt9/5g2ztPz3EqktNQwQWa7Al8/d42c517c10fcbcb3c0da00bd5fe6b26e/picsart-glass-whale.png> | 不裁，缩到 1920×1080 |
| `showcase-seedream.jpg` | Seedream 5.5 | 字节 Seed 官网示例图 <https://lf3-static.bytednsdoc.com/obj/eden-cn/bdeh7uhpsuht/sd55-006-22d1692c-l.webp>（2512×1664，酒吧吧台白猫） | `[0, 125, 2512, 1413]` → 1920×1080 |
| `showcase-klingimage4.jpg` | Kling Image 4.0 | 可灵官方 Kling Image 4.0 发布页 <https://klingai.com/release-note/release-notes/Kling_Image_4> 示例图（2720×1536，暮色城市街头 + 倒悬楼群）：<https://p2-kling.klingai.com/bs2/upload-ylab-stunt/kling-userdoc/file/b428f85315ad3f74325f60e3cd2a97bbe68a85fa2d88a16d10aa4e8decd2f66e.png> | 不裁，缩到 1920×1080 |

带官方视频的 4 个模型由 `bash tools/market-art/videos.sh` 统一出 mp4 + 封面帧（1920×1080，静音，H.264 CRF 25，faststart）：

- `showcase-nanobanana3.mp4`：Nano Banana 3 官方发布页 <https://blog.google/innovation-and-ai/products/gemini-app/nano-banana-3-gemini-app/> 的 Gemini 图片创作演示 <https://storage.googleapis.com/gweb-uniblog-publish-prod/original_videos/NB3-Dec7-InspirationGallery_JF2xwec.mp4>（1920×1080，15 秒），取 2.3s 起 12.5 秒；封面取该段第 9.2 秒（云端帆船 / 玻璃马 / 拼贴 T 恤）。
- `showcase-seedance.mp4`：Seedance 2.5 官方项目页 <https://seed.bytedance.com/seedance2_5> 首屏视频（火焰前的红裙舞者）；官方源只有 1280×720，裁 2.2s 起 10 秒后放大到 1920×1080；封面取该段第 4 秒。
- `showcase-happywan.mp4`：HappyWan 官网 <https://www.happywan.cn/> 首页 modelAnnouncement 视频（1920×1080，169.76 秒，源 `https://cloud.video.taobao.com/vod/q2mtsh_AKy_ASjSofsCLdcCfbGDsNPsk8MCCS0Csgys.mp4`），取 94.05s 起 10 秒；封面取该段第 2 秒（云海上的列车）。
- `showcase-magi2.mp4`：APIMart MAGI-2 模型页 <https://apimart.ai/zh/model/magi-2>「示例 01 · 电影感文生短片」示例视频（1920×1080，7 秒）：<https://getapib.org/preview/example/magi-2-v53-ex1-result.mp4>，整段使用；封面取第 1.5 秒（霓虹车站站台）。

说明：
- HappyWan 官网另有三段 1080×1080 的登录页轮播视频（`loginCarouselItems`），方形不适合 16:9 轮播，选了官方的 16:9 公告视频。
- Seedance 2.5 官方页面和火山官方文档给的示例视频最高就是 1280×720，放大到 1080p 保持与其它轮播一致（不能凭空增细节，但不再成片是 720p）。
- 旧的 `showcase-fashion.jpg`、`showcase-hypit.jpg` 早已不在轮播里（技能仍在「精选技能」里）。
- 部分官方 CDN 在国内直连会超时：`ART_PROXY=http://127.0.0.1:7897 node tools/market-art/build.cjs`。已下载的源图缓存在 `_tmp/market-art/src/`，不会重复下载。
