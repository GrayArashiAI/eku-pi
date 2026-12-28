# 更新记录

版本号写在根目录的 `package.json` 里，标签是 `v` 加版本号。1.0 之前，第二位数字变化表示更新时需要手动处理（修改 `.env`、Compose 文件或设置），第三位数字变化表示可以直接更新。

更新前先停止容器并备份，方法见[运行维护](./docs/operations.md)。数据库在启动时自动升级，升级后的数据库不能给旧版本使用。

## 0.1.1（2026-12-28）

- 提供构建好的镜像（`ghcr.io/grayarashiai/eku-pi` 和 `eku-pi-sandbox`），支持 x86_64 和 ARM64，部署时不用再下载源码。`compose.yaml` 默认使用这些镜像；想继续自己构建时，在 `.env` 里加上 `COMPOSE_FILE=compose.yaml:compose.build.yaml`。
- 附上可以导入的角色[艾可](./examples/personas/eku.json)。
- 用密码登录成功过的浏览器单独计算输错密码的次数。使用反向代理时，别人不断输错密码不会再把它挡住。

## 0.1.0（2026-12-28）

首个公开版本。
