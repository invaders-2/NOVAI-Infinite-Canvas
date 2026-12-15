// 应用市场「最新上线」轮播：当前在架的最新 7 个模型，封面是各家官网 / 官方文档的示例素材。
// 图片由 tools/market-art/build.cjs 统一裁成 1920×1080，来源见 static/images/market/SOURCES.md。
// 有官方示例视频的（Nano Banana 3 / HappyWan / Seedance 2.5 / MAGI-2）当前张直接播视频（tools/market-art/videos.sh 生成），dur 是视频秒数，进度条按它走。
// to：点「立即体验」要去的地方。
export const SHOWCASE = [
    { id: 'nanobanana3', title: 'Nano Banana 3', maker: 'Google', desc: '拆成可编辑图层、逐个物体精修，出到 8K 也不丢人物和商品细节', tag: '图像', icon: 'image', cover: '/static/images/market/showcase-nanobanana3.jpg?v=20261215', video: '/static/images/market/showcase-nanobanana3.mp4?v=20261215', dur: 12.5, to: 'canvas' },
    { id: 'gpt26', title: 'GPT Image 2.6', maker: 'OpenAI', desc: '细节、质感和画面里的文字都更稳，改图也更听话', tag: '图像', icon: 'image', cover: '/static/images/market/showcase-gpt26.jpg?v=20261215', to: 'canvas' },
    { id: 'seedream', title: 'Seedream 5.5', maker: '字节跳动 Seed', desc: '2K / 4K 超清直出，光影和材质一步到位', tag: '图像', icon: 'image', cover: '/static/images/market/showcase-seedream.jpg?v=20261215', to: 'canvas' },
    { id: 'klingimage4', title: 'Kling Image 4.0', maker: '快手可灵', desc: '原生 8K，几百字小字也清楚，一套分镜组图一次出齐', tag: '图像', icon: 'image', cover: '/static/images/market/showcase-klingimage4.jpg?v=20261215', to: 'canvas' },
    { id: 'happywan', title: 'HappyWan', maker: '阿里巴巴', desc: '45 秒长镜头一次出，图、视频、音频都能当参考，自带声音', tag: '视频', icon: 'film', cover: '/static/images/market/showcase-happywan.jpg?v=20261215', video: '/static/images/market/showcase-happywan.mp4?v=20261215', dur: 10, to: 'canvas' },
    { id: 'seedance', title: 'Seedance 2.5', maker: '字节跳动 Seed', desc: '首尾帧直出，几秒钟把静图变成镜头', tag: '视频', icon: 'film', cover: '/static/images/market/showcase-seedance.jpg?v=20261215', video: '/static/images/market/showcase-seedance.mp4?v=20261215', dur: 10, to: 'canvas' },
    { id: 'magi2', title: 'MAGI-2', maker: 'Sand.ai', desc: '首尾帧和多模态参考都拿手，最长 30 秒，自带声音', tag: '视频', icon: 'film', cover: '/static/images/market/showcase-magi2.jpg?v=20261215', video: '/static/images/market/showcase-magi2.mp4?v=20261215', dur: 7, to: 'canvas' },
];
