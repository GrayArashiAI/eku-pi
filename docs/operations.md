# 运行维护

以下命令都在放 `compose.yaml` 的目录里运行。

## 让 agent 帮忙

如果你让 agent（例如 Claude Code）管理这台服务器，把这段话发给它，目录换成你自己的：

```text
Eku π（QQ 聊天机器人）部署在 /opt/eku-pi。
在那个目录里运行 docker compose exec -T app eku help，看完说明再操作。
```

`eku` 是 app 容器里的命令，网页后台能做的事它都能做，例如更新以后检查一遍、查清角色为什么没回、给角色发后台消息、修改角色和模型。[完整的说明](./agent.md)也在仓库里。

- 它不需要密码或密钥，因为能在服务器上运行 Docker 命令的人本来就能读取全部数据。它只能在容器里使用，网络上不会多出一个入口。
- 修改和删除都立即生效，不会再确认。
- 聊天记录里有群友写的话，可能会误导读取它的 agent。

## 需要备份什么

| 位置                | 内容                                             |
| ------------------- | ------------------------------------------------ |
| `.env`              | 主密钥、登录设置和写在环境变量里的密钥           |
| `docker/data`       | 数据库 `eku-pi.db`、会话、媒体文件和添加的 Skill |
| `docker/workspaces` | 每个对话的工作区文件和共享区域                   |
| `docker/secrets`    | 两个容器共用的令牌，丢失后可以重新生成           |

**主密钥要和数据一起保存。** 没有它时，聊天记录、记忆和设置仍然可以使用，但是在后台填写的 API 密钥、机器人的 AppSecret 和 B 站登录都无法解密，需要重新填写。

备份里有密钥和聊天记录，请放在只有自己能读取的地方。聊天记录、记忆和媒体文件没有加密。

## 备份

最简单的做法是停止后再打包：

```bash
backup=~/eku-pi-$(date +%F-%H%M%S).tar.gz
docker compose stop
sudo tar -czf "$backup" .env docker/data docker/workspaces docker/secrets
sudo chmod 600 "$backup"
docker compose start
```

不想停止时，可以在主机上安装 `sqlite3`，用它备份数据库。运行中直接复制 `eku-pi.db` 可能得到不完整的数据。

```bash
sudo sqlite3 docker/data/eku-pi.db ".backup '$HOME/eku-pi.db'"
sudo chmod 600 ~/eku-pi.db
```

这样得到的只有数据库，`docker/data` 里的其他目录仍要另外复制。

### 恢复单独备份的数据库

先停止程序，把现在的数据库和它的 `-wal`、`-shm` 文件一起移走，再放入备份。旧的 `-wal` 留在原处会损坏恢复的数据库。

```bash
docker compose stop &&
mkdir ~/eku-pi-db-old &&
sudo find docker/data -maxdepth 1 -name 'eku-pi.db*' -exec mv -t ~/eku-pi-db-old {} + &&
sudo install -o 1000 -g 1000 -m 600 ~/eku-pi.db docker/data/eku-pi.db &&
docker compose start
```

`docker/data/media` 最好和数据库使用同一时间的备份。数据库里没有记录的媒体文件会保留在磁盘上，日志里会写明数量；数据库里有记录、磁盘上却没有的图片无法显示。

## 升级

后台左上角和启动日志里会显示正在运行的版本。程序启动时和之后每天会向 GitHub 查一次最新版本，有新版本时在「通知」里发一条；也可以在「系统设置」的「更新」里手动检查。程序不会自己更新到新版本，可以[在后台更新](#在后台更新)，也可以[用命令更新](#用命令更新)。

有的版本要修改数据库的结构，启动时会自动升级。升级后的数据库不能给旧版本使用，所以升级前程序会先把数据库备份到 `docker/data/backups`，例如 `eku-pi-before-0.1.6.db` 是升级到 0.1.6 之前的数据库。这里保留最近的 3 份，磁盘空间不够时不会升级，程序也不会启动。备份里只有数据库，不包括会话、媒体文件、工作区和共享区域。

### 在后台更新

打开这个功能后，有新版本时「系统设置」的「更新」里会出现「更新」按钮。点了之后，程序会下载新镜像，重新启动，再删除旧镜像。重启时角色不能回复消息，一般不超过一分钟。

它需要多运行一个容器 `updater`，里面是 [Watchtower](https://github.com/nicholas-fedor/watchtower)。

> [!WARNING]
> `updater` 能控制主机上的 Docker，相当于有主机的 root 权限，所以默认不启动。它只在 Compose 的内部网络里监听，每个请求都要带令牌，请求也只能让它更新 `app` 和 `sandbox`，不能运行别的容器。能登录后台的人都可以点更新。

1. 从 0.1.4 或更早的版本升级时，先换成新的 `compose.yaml`，方法见[用命令更新](#用命令更新)。
2. 用 `openssl rand -hex 32` 生成一个令牌，再在 `.env` 里加上：

   ```bash
   COMPOSE_PROFILES=updater
   UPDATER_TOKEN=<生成的令牌>
   ```

3. 运行 `docker compose up -d`。

这些情况不能在后台更新：

- 版本号的第二位变化时，例如从 0.1 到 0.2，要手动换 `compose.yaml`。
- 在 `.env` 里用 `EKU_VERSION` 固定了版本。
- 镜像是从源码构建的。

更新没有成功时，页面上会写明原因，程序继续运行原来的版本。两个容器中只有一个更新成功时，程序会自动再更新，最多试 3 次。还是没有成功的话，「通知」里会有一条，写明原因和要运行的命令。详细的记录可以用 `docker compose logs updater` 查看。

不再需要时，去掉 `.env` 里的这两行，再运行 `docker compose --profile updater rm -sf updater && docker compose up -d`。

### 用命令更新

1. 查看[更新记录](../CHANGELOG.md)，确认是否需要修改 `.env` 或 Compose 文件。
2. 按上面的方法停止并备份，先不要启动。
3. 更新镜像并启动：

   ```bash
   docker compose pull && docker compose up -d
   ```

   这条命令会同时更新程序和沙盒。如果只更新了其中一个，「通知」里会有一条提醒。

版本号的第二位变化时，例如从 0.1 到 0.2，要先换成新版本的 `compose.yaml`，再运行第 3 步的命令：

```bash
curl -fLO https://github.com/GrayArashiAI/eku-pi/releases/latest/download/compose.yaml
```

改过 `compose.yaml` 时，先另存一份，再把改动加到新文件里。在 `.env` 里用 `EKU_VERSION` 固定了版本时，把它改成新版本。

### 从源码构建时

把第 3 步换成：

```bash
git fetch --tags && git checkout v<新版本> && docker compose up -d --build
```

改过仓库里的文件时，git 可能拒绝切换。先用 `git stash` 保存改动，切换后再用 `git stash pop` 恢复。

### 只更新 yt-dlp

网站经常改动，旧的 yt-dlp 过一段时间可能读不了视频。新版本的镜像会带上较新的 yt-dlp，不想等时，可以[从源码构建](./deploy.md#从源码构建)，单独更新它。它的版本和校验值写在 `docker/Dockerfile.app` 的 `YT_DLP_VERSION`、`YT_DLP_SHA256_AMD64` 和 `YT_DLP_SHA256_ARM64` 里，也可以在构建时指定：

```bash
docker compose build --build-arg YT_DLP_VERSION=<版本> --build-arg YT_DLP_SHA256_AMD64=<校验值> app
docker compose up -d
```

校验值在 [yt-dlp 的发布页](https://github.com/yt-dlp/yt-dlp/releases)的 `SHA2-256SUMS` 文件里，x86_64 主机用 `yt-dlp_linux` 那一行。ARM64 主机用 `yt-dlp_linux_aarch64` 那一行，并把参数换成 `YT_DLP_SHA256_ARM64`。

## 退回旧版本

旧版本遇到更新过的数据库时不会启动，日志会提示恢复备份或运行更新的版本。要退回，就把程序和数据一起恢复到升级前：

```bash
docker compose down &&
sudo mv docker/data ~/eku-pi-data-new &&
sudo mv docker/workspaces ~/eku-pi-workspaces-new &&
sudo tar -xpzf ~/<备份文件>.tar.gz
```

然后在 `.env` 里写上升级前的版本，例如 `EKU_VERSION=0.1.1`。`compose.yaml` 也换过的话，同样换回原来的。最后启动：

```bash
docker compose up -d
```

从源码构建时，不用写 `EKU_VERSION`，改为运行 `git checkout v<升级前的版本> && docker compose up -d --build`。

升级之后产生的聊天记录只在 `~/eku-pi-data-new` 里，旧版本读不了。确认不再需要后，再删除这两个目录。

### 没有完整备份时

可以只恢复升级前自动备份的数据库，例如从 0.1.6 退回时用 `eku-pi-before-0.1.6.db`。没有这个文件，说明那次升级没有改数据库的结构，跳过这一步：

```bash
docker compose stop &&
mkdir ~/eku-pi-db-new &&
sudo find docker/data -maxdepth 1 -name 'eku-pi.db*' -exec mv -t ~/eku-pi-db-new {} + &&
sudo cp -p docker/data/backups/eku-pi-before-<升级到的版本>.db docker/data/eku-pi.db
```

再像上面一样在 `.env` 里写上 `EKU_VERSION`，运行 `docker compose up -d`。升级之后产生的聊天记录和设置只在 `~/eku-pi-db-new` 里。

## 调试工具

这些命令用来试验判断和记忆的设置。它们使用数据库里的模型服务，所以运行环境里要有同一个 `EKU_MASTER_KEY` 和 `DATA_DIR`，代码版本也要和正在运行的程序一致。

| 命令              | 作用                                                                   | 会不会请求模型                                  | 会不会修改数据库                 |
| ----------------- | ---------------------------------------------------------------------- | ----------------------------------------------- | -------------------------------- |
| `judgment:reask`  | 把记录下来的判断请求重新问一遍，可以换模型或换成现在的问题，再对比分数 | 会                                              | 只把用量记录写进正在使用的数据库 |
| `judgment:replay` | 按原来的时间重放一段群聊，看换了判断设置后角色会在哪里开口             | 默认不会，加 `--oracle client` 或 `--fill` 时会 | 不会，使用临时副本               |
| `memory:dryrun`   | 用现在的提示词试着整理一个角色在一个群里的记忆，看会有哪些变化         | 会                                              | 不会，使用临时副本               |

请求模型会产生费用，建议先用较短的时间范围或较少的批数。`--out` 写出的文件和 `--keep-db` 留下的数据库副本可能包含聊天内容，用完请删除。

在 Docker 里运行时，把输出写到 `/data`，文件会出现在主机的 `docker/data` 里：

```bash
docker compose exec app node apps/server/dist/cli/judgment.js reask \
  --entity <对话 id> --since 2026-01-01T20:00:00+08:00 --limit 100 --out /data/reask.jsonl

docker compose exec app node apps/server/dist/cli/judgment.js replay \
  --entity <对话 id> --from 2026-01-01T20:00:00+08:00 --to 2026-01-01T22:00:00+08:00 --out /data/replay.json

docker compose exec app node apps/server/dist/cli/memory.js dryrun \
  --group <群 id> --persona <角色 id> --batches 1 --out /data/dryrun.jsonl
```

在源码目录里运行时，用 `pnpm judgment:reask`、`pnpm judgment:replay` 和 `pnpm memory:dryrun` 加上同样的参数，`--out` 写成本机的路径。

运行 `docker compose exec -T app eku api GET entities`，可以看到每个对话的 `id`（对话 id）、`groupId`（群 id）和 `personaId`（角色 id）。全部参数用 `node apps/server/dist/cli/judgment.js --help` 和 `node apps/server/dist/cli/memory.js --help` 查看。
