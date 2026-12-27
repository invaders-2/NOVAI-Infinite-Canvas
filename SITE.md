# Shotpad 官网维护说明（SITE.md）

最后更新：2026-12-23
当前分支：feat/shotpad-site-1223（基线 4abfc8b5）
官网：https://shotpad.cn　·　API：https://api.shotpad.cn　·　客服邮箱：support@shotpad.cn

本仓库是 Shotpad 的独立静态官网，用于 Waffo Pancake 商业资质（KYB）审核。全站品牌、域名与客服邮箱已经统一为 Shotpad；不再使用旧品牌、旧域名或旧支付通道的名称。

## 1. 文件说明

| 路径 | 说明 |
| --- | --- |
| index.html | 首页。导航与页脚都链向 /pricing；FAQ 已改一次性预付积分包口径。 |
| pricing.html | 价格页。中英双语，六档一次性预付整数积分包，与 Waffo Pancake 后台一致。 |
| docs.html | 帮助文档（v2.0.36 图文教程）。 |
| community.html | 社区演示页。 |
| legal/terms.html | 服务条款（中文 + English）。 |
| legal/privacy.html | 隐私政策（中文 + English），说明记录商户 Waffo 与不保存卡号。 |
| legal/refund.html | 积分与退款政策（中文 + English）。 |
| legal/acceptable-use.html | 可接受使用政策（中文 + English）。 |
| site.css / site.js | 首页样式与交互；下载链接读 downloads.json，不再读 release.json。 |
| images/logo.svg | Shotpad Symbol White（图标 / favicon）。 |
| images/logo-horizontal.svg | Shotpad Horizontal White（导航 / 页脚横版标志）。 |
| images/logo.svg 原文件 | 品牌素材来自 Shotpad 品牌包 02-Logos；没有复制 4K 片尾视频、VI PDF 或预览文件。 |
| tools/verify_shotpad_site.py | 本任务新增的机器验收脚本。 |

## 2. 价格（Waffo Pancake 六档一次性整数积分包）

| USD | Credits | 单价 |
| --- | --- | --- |
| $5.00 | 500 | $0.01 / credit |
| $10.00 | 1,000 | $0.01 / credit |
| $20.00 | 2,000 | $0.01 / credit |
| $50.00 | 5,000 | $0.01 / credit |
| $100.00 | 10,000 | $0.01 / credit |
| $200.00 | 20,000 | $0.01 / credit |

均为一次性预付积分包，无自动续费，未用积分不过期；1 credit = $0.01，每次生成前在应用内明码标价。
支付由 Waffo（Waffo.com Limited）作为记录商户（Merchant of Record）处理；支持 Visa / Mastercard / AMEX / JCB、Apple Pay、Google Pay、微信支付、支付宝，适用税费由 Waffo 代收代缴。

## 3. 合规红线

- 全站唯一客服邮箱 support@shotpad.cn；不得加入其他邮箱。
- 核心 HTML 不得再出现旧品牌名、旧支付通道名、旧域名。
- index.html / docs.html / community.html / pricing.html / legal/refund.html / legal/privacy.html 不得介绍被禁止的能力；
  只有 legal/terms.html 与 legal/acceptable-use.html 的「禁止内容」条款里可以把它作为明确禁止项写明。
- 站内链接使用无扩展名绝对路径：/pricing、/docs、/legal/terms、/legal/privacy、/legal/refund、/legal/acceptable-use、/community。

## 4. 验收

    python3 tools/verify_shotpad_site.py --port 4199

脚本自动在 127.0.0.1:4199 起临时静态服务（按 Nginx try_files $uri $uri.html =404 语义），逐条 GET 核心路由与所有站内 href/src/poster 引用，要求全部 HTTP 200 且 404 为 0。

本地 Nginx 部署时需要：

    location / { try_files $uri $uri.html =404; }

## 5. 2026-12-23 改动摘要

- 品牌统一：页面标题、导航、页脚、弹窗、FAQ、帮助文档、社区页、四份条款页。
- 加 Shotpad Symbol White 站标与 Horizontal White 导航 / 页脚横版标志。
- pricing.html 重写：中英双语 6 档整数积分包 + Waffo 记录商户说明；删除旧的非整数档位。
- 四份合规页按 Waffo 口径重写，全部中英双语；退款政策仅保留「重复扣款」「付款成功但积分未到账」两种例外。
- FAQ 去掉旧会员口径，改为一次性积分包并链向 /pricing。
- 新增 tools/verify_shotpad_site.py；补齐首页缺失的 arctic.webp 海报，使站内引用无 404。
- 旧支付通道版验收脚本与旧价格对齐脚本已删除，避免旧品牌残留。

### 没有做的事

- 没有 push、没有合 main、没有部署。
- 没有改动基线 worktree（fix/…-site）或其分支。

## 正式版下载同步
首页与文档共用 assets/downloads.js。网关主机的 shotpad-downloads.path 监听 Electron 三份 latest*.yml，shotpad-downloads.timer 每 30 秒补查。由 /usr/local/lib/shotpad/sync_downloads.py（系统 Python 3 + PyYAML）核对文件名、大小和 SHA-512，按平台原子发布 current/downloads.json。安装包先上传，最后发布正式清单。回滚也以正式清单为准。排查用 journalctl -u shotpad-downloads.service。部署新站时保留线上 downloads.json，deploy 目录不可放到站点公开目录。
