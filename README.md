# Eku π

自托管的聊天 Agent 平台。它把大模型角色接进 QQ 群聊和私聊，角色自己判断什么时候说话，可以上网、看图、记事；所有配置和每一轮的完整记录都在中文网页后台里。

对话部分基于 [pi SDK](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)（`@earendil-works/pi-coding-agent`），目前支持的聊天平台只有 QQ 官方机器人，不支持 OneBot、NapCat 等使用个人 QQ 号的方式。项目面向个人自托管：能登录后台的人都是管理员，没有多用户权限。

Eku 取自作者的聊天角色艾可（Eku），π 取自 pi SDK。

## 功能

- **发言判断**：群里收到消息后，由判断模型决定要不要回应、是否插话，并按最近的发言占比调整说话的频率。每条消息为什么回、为什么没回，都能在后台查看。
- **长期记忆**：从聊天里整理记忆，自动合并、遗忘，角色需要时用工具回忆。记忆可以在后台查看和修改。
- **看图和视频**：把收到的图片、动图和视频转成文字描述，角色也可以重看原图。
- **上网**：联网搜索、打开网页、读 B 站视频的信息和字幕、看 X 上的单条推文。每个角色可以单独开关。
- **定时唤醒**：角色给自己定时，管理员也可以在后台替它定时。
- **表情包**：在后台整理表情包并写说明，按角色选择能发哪些。
- **Skill**：从 GitHub 添加 Skill，再按角色启用。
- **工作区和命令**：每个对话有自己的工作区，角色可以在里面读写文件、把文件发到聊天里，也可以运行 `bash`，都在独立的沙盒容器里进行。`bash` 默认禁用。
- **记录和用量**：查看每一轮的提示词、工具调用、token 用量和估算费用。
- **失败时换模型**：每种用途可以排多个模型，前一个失败时自动换下一个。

目前不能接入 MCP 或自定义工具，可以用 Skill 配合沙盒里的 `bash` 代替。

用户在「用户与群组」里标为「管理员」后，提示词会把这个人称为角色的「主人」。在后台「对话记录」里直接给角色写字的人也一样。

## 用 Docker 部署

需要一台 Linux 主机，装有 Docker 和 Docker Compose v2。构建镜像时要能访问 Docker Hub、GitHub、npm 和 Debian 软件源，运行时要能访问 QQ 和你选用的模型服务。镜像在本机构建，项目不提供现成的镜像。ARM64 主机可以构建，但还没有实际测试过。

`bash` 工具依赖内核的 Landlock 功能，需要 5.19 以上的内核；按端口限制 `bash` 的出站连接需要 6.7 以上。内核不满足时其他功能照常可用，只有 `bash` 会被拒绝执行。

1. 取得代码，准备配置文件和目录：

   ```bash
   git clone https://github.com/GrayArashiAI/eku-pi.git
   cd eku-pi
   git checkout "$(git describe --tags --abbrev=0)"   # 使用最新的发布版
   cp .env.example .env
   chmod 600 .env
   mkdir -p docker/data docker/secrets
   ```

2. 生成主密钥，填到 `.env` 的 `EKU_MASTER_KEY`。它用来加密保存在数据库里的密钥，丢失后这些密钥都要重新填写，所以请另外保存一份。

   ```bash
   openssl rand -base64 32
   # 没有 openssl 但装了 Node.js 时：
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   ```

3. 在 `.env` 里填写 `LOCAL_ADMIN_PASSWORD`，这是后台的登录密码，不填就无法启动。建议至少 12 个字符，可以用 `openssl rand -hex 16` 生成。密码里有 `$`、`#` 或空格时，要用单引号括起来。

4. 生成两个容器共用的令牌文件，再把它和数据目录交给 `app` 容器的用户（uid 1000）：

   ```bash
   (umask 077; printf '%s' "$(openssl rand -hex 32)" > docker/secrets/sandbox_token)
   sudo chown 1000:1000 docker/data docker/secrets/sandbox_token
   sudo chmod 700 docker/data
   ```

   令牌是 16 到 4096 个可打印的 ASCII 字符，不能有空格和结尾换行。

   使用 rootless Docker 或 Podman 时，容器里的 uid 1000 对应主机上的另一个 uid，属主要改成那个 uid。系统启用了 SELinux 时，要给 `compose.yaml` 里的目录挂载加上 `:Z`，再运行 `sudo chcon -t container_file_t docker/secrets/sandbox_token`，让两个容器都能读取令牌文件。这些环境还没有测试过。

5. 构建并启动：

   ```bash
   docker compose up -d --build
   ```

6. 在本机打开 `http://localhost:3000`，用刚才的密码登录。

默认只有主机自己能打开这个页面。主机在远处时，可以先用 SSH 转发，再在自己的电脑上打开 `http://localhost:3000`：

```bash
ssh -L 3000:127.0.0.1:3000 <用户>@<主机>
```

长期使用建议加上 HTTPS 反向代理，见[下文](#https-反向代理)。只在可信的家庭网络里用时，也可以在 `.env` 里设 `EKU_BIND=0.0.0.0`，让其他设备直接访问。这样密码会以明文经过网络，而且 Docker 开放的端口不受 ufw 等防火墙的限制，不要在公网主机上这样设置。端口用 `EKU_PORT` 修改。

### 第一次配置

登录后，「运行总览」会列出配置步骤：

1. **服务与密钥**：添加模型服务。`.env` 里已经填了 `GEMINI_API_KEY` 这类常见变量时，启动后会自动添加对应的服务，变量名见[配置说明](./docs/configuration.md#服务的密钥)。
2. **模型组合**：为各个用途选择模型，至少要选「主对话」，见[下表](#需要哪些模型)。
3. **角色设定**：填写名称和提示词，选择角色能用的工具。
4. **机器人账号**：填写 QQ 机器人的 AppID 和 AppSecret，再点「连接」，见 [QQ 机器人接入](./docs/qq-bot.md)。
5. **对话接入**：选择群或私聊，绑定角色和模型组合。没有接入的群和私聊不会得到回复，但是收到的文字仍会保存，见[安全问题](./SECURITY.md#密钥和数据保存在哪里)。

QQ 默认只把 @ 机器人的消息发过来。要让角色听到群里的其他消息，需要群主在手机 QQ 的机器人设置里打开「获取群内全部消息」。

### 需要哪些模型

只有「主对话」是必需的。群聊建议再配置「发言判断」，否则角色不会主动接话。想让角色主动接话、看懂图片，目前最好准备一个 Google 的密钥。

**程序不限制花费。** 请在服务商的后台设置额度，或者使用预付费。

| 用途       | 是否需要 | 可以用的模型                                                                 | 留空时                                                                                       |
| ---------- | -------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 主对话     | 必需     | 任意语言模型                                                                 | 无法回复                                                                                     |
| 发言判断   | 群聊推荐 | 判断类模型，推荐 Google 服务里的 `gemini-decision-2`，默认的门槛是按它调整的 | 群里只回应 @、回复和以名字开头的消息，私聊不受影响；「发出前安全检查」等依赖判断的功能不工作 |
| 看图理解   | 推荐     | Google 服务里能看图的模型                                                    | 图片和视频没有文字描述；主对话模型能看图时，仍然可以直接看图片                               |
| 联网搜索   | 推荐     | Tavily、Exa、Firecrawl、SearXNG，或 DeepSeek 官方服务的搜索                  | 使用主对话模型自带的搜索，只有 Gemini 3 以上的模型和 DeepSeek 官方服务有                     |
| 记忆整理   | 推荐     | 能稳定按格式输出的语言模型                                                   | 不整理记忆                                                                                   |
| 记忆检索   | 推荐     | 任意语言模型，选响应快的                                                     | 角色没有回忆工具                                                                             |
| 语音转文字 | 可选     | 转写类模型                                                                   | 没有字幕的 B 站视频读不到说话内容                                                            |
| 上下文压缩 | 可选     | 任意语言模型                                                                 | 使用主对话模型                                                                               |

B 站视频的字幕要先在「系统设置」里填写 B 站登录（SESSDATA）才能读取，搜索和视频信息不需要。

有的服务不接受以工具调用结尾的请求。遇到这种情况时，在「服务与密钥」里编辑该模型的参数，打开「会话闭合」。

## HTTPS 反向代理

从其他设备访问后台时，建议在前面放一个 HTTPS 反向代理，并保留默认的 `EKU_BIND`，让 3000 端口只对本机开放。

1. 在 `.env` 里把 `PUBLIC_ORIGIN` 设为浏览器里看到的地址，例如 `PUBLIC_ORIGIN=https://bot.example.com`。它决定登录 Cookie 是否只通过 HTTPS 发送，也决定 OIDC 的回调地址。
2. 配置代理。用 Caddy 时：

   ```
   bot.example.com {
       reverse_proxy 127.0.0.1:3000
   }
   ```

   用 nginx 时，在 HTTPS 的 `server` 里写：

   ```nginx
   client_max_body_size 100m;
   location / {
       proxy_pass http://127.0.0.1:3000;
       proxy_set_header Host $http_host;
   }
   ```

   nginx 默认只允许上传 1 MB，导入表情包时不够用，所以要调大。
3. 重新运行启动命令，让新的 `.env` 生效。`docker compose restart` 不会重新读取 `.env`。

程序不会自己发送 HSTS 头，需要时在代理里添加。

代理后面的所有访问共用一个密码错误计数。有人不断输错密码时，用密码登录过的浏览器不受影响，没有登录过的浏览器会暂时登录不了。后台能从公网访问时，建议在代理里限制 `/api/auth/login` 的请求频率，或者改用 OIDC 登录。

## 用 OIDC 登录

已经有身份提供方时，可以用 OIDC 代替密码：

1. 在提供方创建一个客户端，回调地址填 `<PUBLIC_ORIGIN>/api/auth/oidc/callback`。提供方要支持 Discovery 和 PKCE `S256`。
2. 在 `.env` 里设置 `AUTH_MODE=oidc`，填写 `OIDC_ISSUER`、`OIDC_CLIENT_ID`，有密钥时再填 `OIDC_CLIENT_SECRET`。
3. 限制谁能登录。只有自己用时，最简单的做法是把 `OIDC_ALLOWED_ROLES` 清空，在 `OIDC_ALLOWED_SUBJECTS` 里填自己的 `sub`。

两个名单都为空时，程序不会启动。名单的匹配规则和查找 `sub` 的方法见[配置说明](./docs/configuration.md#oidc)。

## 备份和升级

数据库在启动时自动升级，升级后的数据库不能给旧版本使用。每次升级前请先停止容器，再备份 `.env`、`docker/data`、`docker/workspaces` 和 `docker/secrets`。具体命令、退回旧版本的方法和调试工具见[运行维护](./docs/operations.md)。

## 常见问题

先看日志：

```bash
docker compose logs app sandbox
```

- **`sandbox` 反复重启**：后台仍然可以使用，只是 `bash` 和工作区文件不能用。先看 `sandbox` 的日志。沙盒需要 iptables 的 conntrack 和 multiport 模块（系统启用 IPv6 时还需要 ip6tables）来设置防火墙，设置失败就会退出。
- **启动时提示不支持 CPU 配额（`CFS`）**：在 `.env` 里设 `SANDBOX_CPUS=0`，再运行启动命令。
- **日志里说 `DATA_DIR` 不可写**：按第 4 步把 `docker/data` 的属主改成 uid 1000。
- **日志里说缺少或拒绝某个变量**：按提示修改 `.env`，再运行启动命令。每个有问题的变量占一行。
- **输入正确的密码后又回到登录页**：`PUBLIC_ORIGIN` 是 https 地址，却用 http 打开了页面。请用 `PUBLIC_ORIGIN` 的地址访问。
- **保存或登录时提示 403**：请求被当成了来自其他网站。把 `PUBLIC_ORIGIN` 设成浏览器里的地址，并让代理传递原来的 `Host`。
- **登录提示 429**：密码连续输错太多次，按提示等待后再试，每次最长等 60 秒。自己没有输错却一直出现，说明有别人在试密码，见 [HTTPS 反向代理](#https-反向代理)。重新启动 `app` 容器会清除计数。
- **其他设备打不开页面**：默认只有主机自己能访问，见上面的 `EKU_BIND` 和反向代理。
- **`bash` 不可用**：在「角色设定」里打开角色，「能力」的「工作区」要选「文件和运行命令」；仍然不可用时，下面会显示原因，沙盒日志里也有 `bash isolation unavailable`。可以用 `cat /sys/kernel/security/lsm` 查看是否启用了 `landlock`；有的系统没有这个文件，这时以沙盒日志为准。
- **群里只有 @ 才回复**：先看「对话接入」里这个群是否标着「仅收 @ 消息」，再看模型组合里有没有配置「发言判断」。详见 [QQ 机器人接入](./docs/qq-bot.md#只有--才有反应)。

## 本地开发

需要 Node.js 26 和 pnpm 12（`npm install -g pnpm@12`）。

```bash
pnpm install
pnpm build
pnpm test        # 测试不联网，不需要真实账号和密钥
pnpm check       # 格式和 lint
pnpm typecheck
```

`.env` 只供 Docker Compose 使用，`pnpm dev:server` 不会读取它，变量要写在 shell 里。先生成一个开发用的主密钥并保留下来，以后每次都用同一个：

```bash
export EKU_MASTER_KEY=<openssl rand -base64 32 的输出>
AUTH_MODE=dev_bypass SANDBOX_TOKEN=local-dev-token-1234 pnpm dev:server
```

PowerShell：

```powershell
$env:EKU_MASTER_KEY = '<32 字节的 Base64>'
$env:AUTH_MODE = 'dev_bypass'
$env:SANDBOX_TOKEN = 'local-dev-token-1234'
pnpm dev:server
```

再开一个终端运行 `pnpm dev:web`，打开 `http://localhost:5173`。后端不在 `http://127.0.0.1:3000` 时，用 `EKU_API_URL` 指定它的地址。

- `dev_bypass` 不需要登录，只接受本机的访问，也不能和 `NODE_ENV=production` 一起用。
- shell 里已有的 `GEMINI_API_KEY`、`OPENAI_API_KEY` 等变量会在首次启动时自动添加成服务，程序会用它们读取模型列表。不想这样就先清除这些变量。
- 数据默认保存在仓库根目录的 `data/`。
- 收到的视频需要 ffmpeg 和 ffprobe 处理，B 站工具需要 yt-dlp。找不到时只影响对应的功能。
- 没有沙盒时，除 `bash` 和工作区文件外都能使用。运行沙盒的方法见[配置说明](./docs/configuration.md#在-docker-外运行沙盒)。

## 目录结构

- `apps/server`：后端，包括 API、登录、数据库、QQ 适配器、消息网关、对话和工具
- `apps/web`：网页后台（React、Vite、Tailwind CSS）
- `apps/sandbox`：沙盒里的执行服务，`bash` 由它通过 Landlock 辅助程序运行
- `packages/shared`：前后端和沙盒共用的类型、校验规则和协议
- `compose.yaml`：Docker 部署用的 Compose 文件
- `docker`：两个 Dockerfile；部署后这里还会有 `data`、`workspaces` 和 `secrets`

## 文档

- [配置说明](./docs/configuration.md)：全部环境变量、登录方式、沙盒参数
- [QQ 机器人接入](./docs/qq-bot.md)
- [运行维护](./docs/operations.md)：备份、升级、退回旧版本、调试工具
- [参与开发](./CONTRIBUTING.md)
- [安全问题](./SECURITY.md)：如何私下报告漏洞，以及沙盒能保护什么
- [更新记录](./CHANGELOG.md)

## 声明

B 站功能通过 yt-dlp 实现，X 的推文通过 FxTwitter 的公开接口读取。本项目与哔哩哔哩、腾讯、X 均无关联。请只使用自己的账号，并遵守各平台的服务条款。

## 开源协议

[MIT](./LICENSE)。第三方内容的许可见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
