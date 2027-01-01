# 配置说明

环境变量只管启动、登录和密钥。模型、角色、时区、媒体缓存大小等都在网页后台里设置。

- 用 Docker 部署时，变量写在和 `compose.yaml` 放在一起的 `.env` 里。改完后要重新运行 `docker compose up -d`；`docker compose restart` 不会重新读取 `.env`。
- 不用 Docker 时，程序不会自动读取 `.env`，变量由你自己传入，见[不用 Docker 运行](#不用-docker-运行)。
- 沙盒不读取 `.env`，它的参数写在 Compose 文件里，见[沙盒的变量](#沙盒的变量)。常用的几个可以通过下面的变量修改。

变量的值无效时程序不会启动，日志里每个有问题的变量占一行。

## 由 Compose 读取的变量

这些变量由 Docker Compose 从 `.env` 读取，用来设置容器。

| 变量                       | 默认值      | 说明                                                                                     |
| -------------------------- | ----------- | ---------------------------------------------------------------------------------------- |
| `EKU_VERSION`              | `0.1`       | 使用哪个版本的镜像。`0.1` 表示 0.1 里最新的小版本，写 `0.1.1` 这样的完整版本号就固定不变 |
| `EKU_BIND`                 | `127.0.0.1` | 后台监听的主机地址。默认只有主机自己能打开；`0.0.0.0` 表示其他设备也能访问               |
| `EKU_PORT`                 | `3000`      | 后台在主机上的端口                                                                       |
| `APP_MEM_LIMIT`            | `2g`        | `app` 容器的内存上限，`0` 表示不限制                                                     |
| `SANDBOX_CPUS`             | `1.0`       | 沙盒能使用的 CPU 数。内核不支持 CPU 配额时，Docker 会拒绝启动沙盒，这时设为 `0`          |
| `SANDBOX_EGRESS_TCP_PORTS` | `80,443`    | `bash` 和浏览器可以连接的公网 TCP 端口，最多 15 个。空字符串表示都不允许                 |
| `COMPOSE_PROFILES`         | 空          | 设为 `updater` 时启动更新容器，见[在后台更新](./operations.md#在后台更新)                |

## 程序的变量

### 常用

| 变量                   | 默认值                  | 说明                                                                                                                             |
| ---------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `EKU_MASTER_KEY`       | 无，必填                | 32 字节的 Base64，用来加密数据库里的密钥。更换后，已保存的密钥都要重新填写                                                       |
| `AUTH_MODE`            | `local`                 | 登录方式：`local`（密码）、`oidc` 或 `dev_bypass`（只用于本机开发）                                                              |
| `LOCAL_ADMIN_PASSWORD` | 无                      | `AUTH_MODE=local` 时必填                                                                                                         |
| `PUBLIC_ORIGIN`        | `http://localhost:3000` | 浏览器里看到的后台地址，包含协议，非默认端口也要写上。它决定 Cookie 是否只通过 HTTPS 发送、OIDC 的回调地址，也用来检查请求的来源 |
| `TZ`                   | 容器里是 UTC            | 「系统设置」里没有选择时区时使用，例如 `Asia/Shanghai`                                                                           |
| `LOG_LEVEL`            | `info`                  | `fatal`、`error`、`warn`、`info`、`debug`、`trace` 或 `silent`                                                                   |
| `UPDATER_TOKEN`        | 空                      | 和更新容器共用的令牌，填写后「系统设置」里才有「更新」按钮。更新容器也读取它                                                     |

### OIDC 登录

只在 `AUTH_MODE=oidc` 时使用。

| 变量                     | 默认值           | 说明                                                                         |
| ------------------------ | ---------------- | ---------------------------------------------------------------------------- |
| `OIDC_ISSUER`            | 无，必填         | 提供方的 issuer 地址，程序会读取它下面的 `/.well-known/openid-configuration` |
| `OIDC_CLIENT_ID`         | 无，必填         | 客户端 ID                                                                    |
| `OIDC_CLIENT_SECRET`     | 空               | 客户端密钥，公开客户端可以留空                                               |
| `OIDC_SCOPES`            | `openid profile` | 请求的 scope，用空格分隔                                                     |
| `OIDC_ALLOWED_ROLES`     | 空               | 允许的角色或用户组，用逗号分隔。`.env.example` 里填的是 `admin`              |
| `OIDC_ALLOWED_SUBJECTS`  | 空               | 允许的账号（`sub`），用逗号分隔                                              |
| `OIDC_ALLOW_ANY_ACCOUNT` | 空               | 设为 `true` 时，两个名单可以都为空，提供方的所有账号都是管理员               |
| `OIDC_PROVIDER_NAME`     | 空               | 登录按钮上显示的名称，不填时显示「使用 SSO 登录」                            |

### 只在 Docker 外需要

Docker 部署时，这些变量已经由镜像和 Compose 文件设置好，不需要写进 `.env`。

| 变量                          | 默认值                   | 说明                                                                                         |
| ----------------------------- | ------------------------ | -------------------------------------------------------------------------------------------- |
| `NODE_ENV`                    | `development`            | 正式使用时设为 `production`                                                                  |
| `HOST`                        | `127.0.0.1`              | 监听的地址。默认只有本机能打开后台；`0.0.0.0` 表示网络里的其他设备也能访问，密码会以明文传输 |
| `PORT`                        | `3000`                   | 监听的端口                                                                                   |
| `DATA_DIR`                    | 仓库根目录的 `data`      | 数据库、会话、媒体文件和添加的 Skill 保存在这里                                              |
| `WEB_DIST_DIR`                | 仓库里的 `apps/web/dist` | 构建好的网页后台                                                                             |
| `SANDBOX_URL`                 | `http://127.0.0.1:4100`  | 沙盒的地址                                                                                   |
| `SANDBOX_TOKEN_FILE`          | 无，必填                 | 和沙盒共用的令牌文件，内容是 16 到 4096 个可打印的 ASCII 字符，不能有空格和换行              |
| `SANDBOX_TOKEN`               | 无                       | 直接写令牌，只能在 `NODE_ENV=development` 时代替上面的文件，两者不能同时设置                 |
| `FFMPEG_PATH`、`FFPROBE_PATH` | `ffmpeg`、`ffprobe`      | 不在 `PATH` 里时填写完整路径                                                                 |
| `YT_DLP_PATH`                 | `yt-dlp`                 | 不在 `PATH` 里时填写完整路径                                                                 |

程序创建的文件只有运行它的用户能读取。`DATA_DIR` 不可写时程序不会启动，日志会写明是哪个目录、需要哪个 uid。

## 服务的密钥

模型和搜索服务的密钥可以在后台直接填写，加密后存进数据库；也可以写在 `.env` 里，在后台的「服务与密钥」里把凭证来源选为「环境变量」，只填变量名。

启动时，下面这些变量里有值的会自动添加成服务，程序随后读取它的模型列表：

| 变量                  | 服务          |
| --------------------- | ------------- |
| `GEMINI_API_KEY`      | Google Gemini |
| `OPENAI_API_KEY`      | OpenAI        |
| `DEEPSEEK_API_KEY`    | DeepSeek      |
| `OPENROUTER_API_KEY`  | OpenRouter    |
| `OPENCODE_API_KEY`    | OpenCode Go   |
| `NANOGPT_API_KEY`     | NanoGPT       |
| `MOONSHOT_API_KEY`    | Moonshot      |
| `ZHIPU_API_KEY`       | 智谱          |
| `DASHSCOPE_API_KEY`   | 阿里云百炼    |
| `SILICONFLOW_API_KEY` | SiliconFlow   |
| `XAI_API_KEY`         | xAI           |
| `GROQ_API_KEY`        | Groq          |
| `TYPESAFE_API_KEY`    | TypeSafe      |
| `TAVILY_API_KEY`      | Tavily        |
| `EXA_API_KEY`         | Exa           |
| `FIRECRAWL_API_KEY`   | Firecrawl     |

变量一直保留时，在后台删掉的服务不会再出现；去掉变量启动过一次，之后再填上，就会重新添加。用其他变量名时，在后台添加服务并填写这个名字。程序自己使用的变量不能当作服务的密钥，例如以 `EKU_`、`OIDC_`、`SANDBOX_`、`UPDATER_` 开头的变量。

## 出站代理

要让模型服务的请求经过代理时，在 `.env` 里写：

```bash
NODE_USE_ENV_PROXY=1
HTTP_PROXY=http://host.docker.internal:7890
HTTPS_PROXY=http://host.docker.internal:7890
NO_PROXY=sandbox,updater,localhost,127.0.0.1,host.docker.internal,.qq.com,.qq.com.cn
```

- 不用 Docker 运行时，写在 `.env` 里的 `NODE_USE_ENV_PROXY` 不起作用，要在启动命令里加上 `--use-env-proxy`：`node --use-env-proxy --env-file=.env apps/server/dist/index.js`。
- 容器里的 `127.0.0.1` 指容器自己。代理运行在同一台主机上时，地址写 `host.docker.internal`，并让代理软件接受来自局域网的连接。
- `NO_PROXY` 里要保留 `sandbox`，否则 `bash`、工作区和共享区域不能使用；要保留 `updater`，否则不能[在后台更新](./operations.md#在后台更新)。模型运行在局域网的其他机器上时，把它的地址也加进去。
- 角色打开网页、读取 X 推文、抖音和 B 站内容时不使用这个代理，仍然直接连接。
- 代理软件使用 fake-ip 模式时，所有域名都会解析到 `198.18` 开头的地址，程序会拒绝打开网页和下载图片。请改用 redir-host 模式，或者让这台主机不使用 fake-ip。

## 登录

### 密码

`LOCAL_ADMIN_PASSWORD` 为空时程序不会启动，少于 12 个字符时日志里会有警告。

同一个地址连续输错 5 次后，每次都要等待一段时间才能再试，从 1 秒开始翻倍，最长 60 秒。登录成功，或 15 分钟内没有再输错，就重新计算。

使用反向代理时，所有访问者在程序看来是同一个地址。为了不让别人输错密码时把你也挡住，程序会给登录成功的浏览器存一个 Cookie，这个浏览器以后单独计数。它不能用来登录，修改 `LOCAL_ADMIN_PASSWORD` 或 `EKU_MASTER_KEY` 后失效。

没有登录过的浏览器仍然和其他访问者共用计数。有人一直在猜密码时，可以在反向代理上限制 `/api/auth/login` 的请求频率或来源地址，再重新启动程序，等待时间就会清零。

### OIDC

- 回调地址是 `<PUBLIC_ORIGIN>/api/auth/oidc/callback`。
- 提供方要支持 Discovery 和 PKCE `S256`。有客户端密钥时，密钥放在换取令牌的请求正文里（`client_secret_post`）。
- 程序只读取 ID token。`OIDC_ALLOWED_ROLES` 和其中的 `role`（字符串）或 `groups`（数组）比较，有一个相同就算通过。ID token 里没有 `role` 时按 `member` 处理，所以不要把 `member` 写进名单。不少提供方默认不提供这两项，需要在提供方设置，或者改用 `OIDC_ALLOWED_SUBJECTS`。
- `OIDC_ALLOWED_SUBJECTS` 和 `sub` 比较。
- 后台左下角显示登录账号的名称和头像。头像来自 ID token 里的 `picture`，它要是一个 `http://` 或 `https://` 地址；没有时显示名称的第一个字。在提供方更换头像后，重新登录才会更新。
- 两个名单都有内容时，两个都要通过。只想用 `OIDC_ALLOWED_SUBJECTS` 时，要把 `OIDC_ALLOWED_ROLES` 清空。
- 两个名单都为空时，程序不会启动，因为这样提供方的所有账号都能以管理员身份登录。确实要这样用时，设 `OIDC_ALLOW_ANY_ACCOUNT=true`，启动日志里会有警告。

不知道自己的 `sub` 时，先保留限制登录一次。登录页会提示这个账号没有权限，日志里会记下被拒绝的 `sub`，把它填进名单再重新启动。

### 本机开发

`AUTH_MODE=dev_bypass` 不需要登录，任何能连上的人都是管理员，所以有这些限制：

- `NODE_ENV=production`，或者 `HOST` 不是本机地址时，程序不会启动。
- 连接要来自本机，地址栏里的主机名也要是 `localhost` 或 `127.0.0.1` 这样的本机地址。请求经过代理时，`X-Forwarded-For` 里也只能有本机地址。

### 会话

登录后 7 天内有效。修改登录方式、`LOCAL_ADMIN_PASSWORD`、`EKU_MASTER_KEY`，或者 OIDC 的 issuer、客户端 ID 和名单后，所有已登录的浏览器都要重新登录。

## 沙盒的变量

写在 `compose.yaml` 中 `sandbox` 服务的 `environment` 里，其中 `SANDBOX_EGRESS_TCP_PORTS` 可以直接在 `.env` 里设置。值无效时沙盒不会启动。

| 变量                              | 默认值                | 说明                                                                                                           |
| --------------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------- |
| `SANDBOX_EGRESS_TCP_PORTS`        | `80,443`              | `bash` 和浏览器可以连接的公网 TCP 端口，最多 15 个。空字符串表示都不允许                                       |
| `SANDBOX_WORKSPACE_QUOTA_BYTES`   | `1000000000`（1 GB）  | 每个工作区的总大小，共享区域也按它计算                                                                         |
| `SANDBOX_WORKSPACE_MAX_ENTRIES`   | `100000`              | 每个工作区最多的文件和目录数，共享区域也按它计算                                                               |
| `SANDBOX_QUOTA_CHECK_INTERVAL_MS` | `1000`                | `bash` 运行时每隔多久检查一次用量，范围是 100 到 60000。超出限制的命令会被停止，间隔越长，停止前可能多写的越多 |
| `SANDBOX_FSIZE_BYTES`             | `256000000`（256 MB） | `bash` 能写的单个文件大小                                                                                      |
| `SANDBOX_MAX_READ_BYTES`          | `20000000`（20 MB）   | 角色能读取的最大文件。在后台预览和下载不受它限制                                                               |
| `SANDBOX_MAX_CONCURRENT_RUNS`     | `4`                   | 同时运行的 `bash` 命令数                                                                                       |
| `SANDBOX_NPROC`                   | `320`                 | 沙盒用户的进程和线程数上限，同时运行的命令和浏览器合在一起计算，浏览器大约使用 100 个                          |
| `SANDBOX_BASH_PROC`               | `ro`                  | `bash` 能否读取 `/proc`：`ro`（只读）或 `none`。设为 `none` 时，命令启动不了 Chrome                            |
| `SANDBOX_MIN_LANDLOCK_ABI`        | `2`                   | 内核的 Landlock ABI 低于它时拒绝执行 `bash`，不能小于 2                                                        |
| `LOG_LEVEL`                       | `info`                | 沙盒的日志级别                                                                                                 |

容器的内存、CPU 和进程数由同一处的 `mem_limit`、`cpus` 和 `pids_limit` 限制。

沙盒里还有一个没有窗口的 Chrome。网页要运行脚本才显示正文，或者读取抖音的章节要点时，程序才启动它，读完就关闭。这时沙盒一共使用 350 到 420 MB 内存，所以 `mem_limit` 建议不低于 `1g`，低于它时后台会有一条通知。浏览器的数据和共享内存放在 `/tmp`，它的大小由同一处的 `tmpfs` 限制，建议不低于 `256m`；0.1.6 和更早版本的 `compose.yaml` 里是 `64m`。`SANDBOX_EGRESS_TCP_PORTS` 里没有 443，或者内核不支持 Landlock 时，不使用浏览器。

角色的「工作区」选了「文件和运行命令」时，角色也能写脚本用这个 Chrome 操作网页，例如点击、填写和截图。镜像里装好了 [Playwright](https://playwright.dev)，脚本不用再安装。整个沙盒同时只有一条命令能用它，其他命令最多等 25 秒。命令结束时，网页也会关闭。网站的 Cookie 和存在浏览器里的数据会保存到对话工作区的 `.browser` 目录，下一条命令打开网页时自动恢复，包括命令超时的情况。一个网站 30 天没有再打开，它的数据就会删除。保留的数据有上限：网页设置（localStorage）只保留最近打开的 10 个网站，网站数据库（IndexedDB，包括里面的密钥和文件）一共 50 MB，超出时先删除最久没有打开的；一个网站自己就超过 50 MB 时，只删除它的。脚本同时打开几个浏览器上下文时，只有第一个能用保留的数据库。没有提交的表单、滚动位置和图片缓存不会保留。删除这个目录就能清空。

下面这些由镜像和 Compose 文件设置，一般不用修改：

| 变量                   | 默认值                                         | 说明                                                     |
| ---------------------- | ---------------------------------------------- | -------------------------------------------------------- |
| `SANDBOX_HOST`         | `0.0.0.0`                                      | 监听的地址                                               |
| `SANDBOX_PORT`         | `4100`                                         | 监听的端口，不能同时出现在 `SANDBOX_EGRESS_TCP_PORTS` 里 |
| `WORKSPACES_DIR`       | `/workspaces`                                  | 工作区和共享区域的目录                                   |
| `SANDBOX_HELPER_PATH`  | `/usr/local/libexec/eku/landlock-exec`         | Landlock 辅助程序的路径                                  |
| `SANDBOX_BROWSER_PATH` | `/usr/local/lib/headless-shell/headless-shell` | Chrome 的路径，文件不存在时不使用浏览器                  |
| `SANDBOX_TOKEN_FILE`   | 由入口脚本设置                                 | 和程序共用的令牌文件                                     |

`docker/workspaces` 由沙盒容器在启动时创建并设置权限，属主是 `root:10001`。里面每个对话有一个工作区，`shared` 是共享区域，`.run-tmp` 存放命令运行时的临时文件和没有传完的文件，用完就删除。

## 不用 Docker 运行

```bash
pnpm install
pnpm build
node --env-file=.env apps/server/dist/index.js
```

`.env` 里要有 `NODE_ENV=production`、`EKU_MASTER_KEY`、登录方式和 `SANDBOX_TOKEN_FILE`。后台默认只有本机能打开，要让其他设备访问时设置 `HOST`。没有运行沙盒时，令牌文件也是必需的，只是 `bash`、工作区和共享区域不能用。

## 在 Docker 外运行沙盒

开发时可以直接运行沙盒，令牌要和 `pnpm dev:server` 用的一样：

```bash
mkdir -p data/workspaces
NODE_ENV=development SANDBOX_HOST=127.0.0.1 SANDBOX_TOKEN=local-dev-token-1234 \
  WORKSPACES_DIR="$PWD/data/workspaces" pnpm dev:sandbox
```

`WORKSPACES_DIR` 要写绝对路径。这样可以读写工作区和共享区域的文件。`bash` 只能在启用了 Landlock 的 Linux 上运行，还要先编译辅助程序，并用 `SANDBOX_HELPER_PATH` 指向它：

```bash
gcc -O2 -o data/landlock-exec apps/sandbox/native/landlock-exec.c
```

角色在命令里用 `/shared` 读取共享区域，所以还要建一个链接：

```bash
sudo ln -s "$PWD/data/workspaces/shared" /shared
```

直接运行时没有容器里的防火墙，`bash` 可能访问到你的内网，只适合开发。
