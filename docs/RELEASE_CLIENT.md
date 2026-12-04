# 客户端发版：两条更新路径一起同步

每次发版，GitHub Release 与 NOVAI 更新服务器（`https://api.novai.club/updates`）必须同时更新，
否则会出现「一部分用户走 GitHub、一部分走服务器，版本对不上」。

## 步骤

1. 改版本号、补更新说明：
   ```bash
   python3 tools/bump_version.py 2.0.23 --write
   # 在 update-notes.json 顶部补 2.0.23 条目
   python3 tools/sync_update_notes.py
   ```
2. 提交、打 tag、推送（tag 会触发 build-win / build-mac / build-electron）：
   ```bash
   git add -A && git commit -m "release: 2.0.23"
   git tag -a v2.0.23 -m 'NOVAI 2.0.23'
   git push origin release v2.0.23
   ```
3. 等云端资产传完后，同步到更新服务器并校验：
   ```bash
   tools/sync_update_mirror.sh v2.0.23 --wait
   ```
   - 等 `latest.yml`、`latest-mac.yml`、`latest-linux.yml` 和安装包都出现；
   - 调服务器上的 `/opt/novai-gateway/deploy/sync-updates.sh` 同步资产（`latest*.yml` 强制覆盖）；
   - 校验三个 manifest 的版本号与 tag 一致，且引用的安装包 HTTP 可下载。
4. 任一步失败就停下修，不要只发 GitHub 或只发服务器。

## 服务器侧
- 更新目录：`/var/lib/novai-gateway/data/updates`
- 同步脚本：`/opt/novai-gateway/deploy/sync-updates.sh <tag>`
- 默认 SSH：`ubuntu@43.160.235.8`（`NOVAI_DEPLOY_HOST` / `NOVAI_DEPLOY_KEY` 可覆盖）
- 网关：`/updates/latest*.yml` 与安装包，客户端优先查这里，失败回 GitHub。
