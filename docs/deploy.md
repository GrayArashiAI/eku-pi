# 部署

最快的方法在 [README](../README.md#快速开始) 里。这一页是完整的说明，包括每一步在做什么、怎样从其他设备访问，以及遇到问题时怎么办。

## 需要什么

- 一台 Linux 主机，装有 Docker 和 Docker Compose v2。镜像支持 x86_64 和 ARM64。
- 聊天模型和判断模型的 API 密钥。没有判断模型时，角色不会在群里主动接话，见[需要哪些模型](./models.md)。
- 能访问 QQ 和你选用的模型服务。下载镜像时还要能访问 `ghcr.io`。
- `bash` 工具和打开网页用的浏览器依赖内核的 Landlock 功能，需要 5.19 以上的内核；按端口限制它们的出站连接需要 6.7 以上。内核不满足时其他功能照常可用，只是 `bash` 会被拒绝执行，要运行脚本才显示正文的网页读不到内容。

## 安装

1. 建一个目录，下载最新版本的 Compose 文件和配置示例：

   ```bash
   mkdir eku-pi && cd eku-pi
   curl -fLO https://github.com/GrayArashiAI/eku-pi/releases/latest/download/compose.yaml
   curl -fL -o .env https://github.com/GrayArashiAI/eku-pi/releases/latest/download/env.example
   chmod 600 .env
   mkdir -p docker/data docker/secrets
   ```

2. 生成主密钥，填到 `.env` 的 `EKU_MASTER_KEY`。它用来加密保存在数据库里的密钥，丢失后这些密钥都要重新填写，所以请另外保存一份。

   ```bash
   openssl rand -base64 32
   ```

3. 在 `.env` 里填写 `LOCAL_ADMIN_PASSWORD`，这是后台的登录密码，不填就无法启动。建议至少 12 个字符，可以用 `openssl rand -hex 16` 生成。密码里有 `$`、`#` 或空格时，要用单引号括起来。

4. 生成两个容器共用的令牌文件，再把它和数据目录交给 `app` 容器的用户（uid 1000）：

   ```bash
   (umask 077; printf '%s' "$(openssl rand -hex 32)" > docker/secrets/sandbox_token)
   sudo chown 1000:1000 docker/data docker/secrets/sandbox_token
   sudo chmod 700 docker/data
   ```

   令牌是 16 到 4096 个可打印的 ASCII 字符，不能有空格和结尾换行。

5. 启动：

   ```bash
   docker compose up -d
   ```

6. 在本机打开 `http://localhost:3000`，用刚才的密码登录。

使用 rootless Docker 或 Podman 时，容器里的 uid 1000 对应主机上的另一个 uid，属主要改成那个 uid。系统启用了 SELinux 时，要给 `compose.yaml` 里的目录挂载加上 `:Z`，再运行 `sudo chcon -t container_file_t docker/secrets/sandbox_token`，让两个容器都能读取令牌文件。这些环境还没有测试过。

### 选择版本

`compose.yaml` 默认使用 0.1 里最新的小版本，这些版本之间可以直接更新。要固定在某一个版本时，在 `.env` 里写 `EKU_VERSION=0.1.1`。更新方法见[运行维护](./operations.md#升级)。

### 从源码构建

想修改代码，或者主机访问不了 `ghcr.io` 时，可以自己构建镜像。构建时要能访问 Docker Hub、GitHub、npm 和 Debian 软件源。

```bash
git clone https://github.com/GrayArashiAI/eku-pi.git
cd eku-pi
git checkout "$(git describe --tags --abbrev=0)"   # 使用最新的发布版
cp .env.example .env
```

在 `.env` 里加上一行，让之后的 `docker compose` 命令都使用自己构建的镜像：

```bash
COMPOSE_FILE=compose.yaml:compose.build.yaml
```

其余步骤和上面相同，启动命令换成 `docker compose up -d --build`。

## 从其他设备访问

默认只有主机自己能打开后台。主机在远处时，可以先用 SSH 转发，再在自己的电脑上打开 `http://localhost:3000`：

```bash
ssh -L 3000:127.0.0.1:3000 <用户>@<主机>
```

长期使用建议加上 HTTPS 反向代理，见[下文](#https-反向代理)。只在可信的家庭网络里用时，也可以在 `.env` 里设 `EKU_BIND=0.0.0.0`，让其他设备直接访问。这样密码会以明文经过网络，而且 Docker 开放的端口不受 ufw 等防火墙的限制，不要在公网主机上这样设置。端口用 `EKU_PORT` 修改。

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
   location / {
       proxy_pass http://127.0.0.1:3000;
       proxy_set_header Host $http_host;
   }
   ```

   后台上传文件时会分成小块，每块不到 1 MB，不用调大代理的请求大小上限。
3. 重新运行启动命令，让新的 `.env` 生效。`docker compose restart` 不会重新读取 `.env`。

程序不会自己发送 HSTS 头，需要时在代理里添加。

代理后面的所有访问共用一个密码错误计数。有人不断输错密码时，用密码登录过的浏览器不受影响，没有登录过的浏览器会暂时登录不了。后台能从公网访问时，建议在代理里限制 `/api/auth/login` 的请求频率，或者改用 OIDC 登录。

## 用 OIDC 登录

长期使用时推荐用 OIDC 代替密码，后台能从公网访问时更应该这样做。你需要有一个身份提供方，例如 Keycloak、Authentik 或 Pocket ID，它要支持 Discovery 和 PKCE `S256`。下面以后台地址 `https://bot.example.com`、只允许自己登录为例。

1. 在提供方创建一个客户端（有的叫应用），使用授权码（Authorization Code）方式，回调地址填：

   ```
   https://bot.example.com/api/auth/oidc/callback
   ```

   然后记下客户端 ID、客户端密钥和 issuer 地址。

2. 在 `.env` 里修改这些变量：

   ```bash
   PUBLIC_ORIGIN=https://bot.example.com
   AUTH_MODE=oidc
   OIDC_ISSUER=https://sso.example.com
   OIDC_CLIENT_ID=eku-pi
   OIDC_CLIENT_SECRET='客户端密钥'
   OIDC_ALLOWED_ROLES=
   OIDC_ALLOWED_SUBJECTS=unknown
   ```

   - `OIDC_ISSUER`：Keycloak 的是 `https://<主机>/realms/<realm>`，Authentik 的是 `https://<主机>/application/o/<应用的 slug>/`，Pocket ID 的就是它的网址。在后面加上 `/.well-known/openid-configuration`，浏览器能打开就说明填对了。`app` 容器也要能访问这个地址。
   - `OIDC_ALLOWED_SUBJECTS`：允许登录的账号 ID，也就是 `sub`。还不知道自己的 `sub` 时，先像上面这样填一个不存在的。

3. 运行 `docker compose up -d`，打开后台登录一次。页面会提示这个账号没有权限，同时日志里会记下你的 `sub`：

   ```bash
   docker compose logs app | grep 'OIDC account refused'
   ```

4. 把 `sub` 的值填进 `OIDC_ALLOWED_SUBJECTS`，多个账号用逗号分隔，再运行一次 `docker compose up -d`，就可以登录了。

想按用户组限制时，把组名填进 `OIDC_ALLOWED_ROLES`，并把 `OIDC_ALLOWED_SUBJECTS` 清空。提供方要在 ID token 里提供 `groups`，很多提供方默认不提供。两个名单都为空时，程序不会启动。完整的规则见[配置说明](./configuration.md#oidc)。

登录不了时，把 `AUTH_MODE` 改回 `local`，再运行 `docker compose up -d`，就能继续用原来的密码登录。

## 常见问题

先看日志：

```bash
docker compose logs app sandbox
```

- **镜像下载不下来**：确认主机能访问 `ghcr.io`，不能时可以[从源码构建](#从源码构建)。
- **`sandbox` 反复重启**：后台仍然可以使用，只是 `bash`、工作区和共享区域不能用。先看 `sandbox` 的日志。沙盒需要 iptables 的 conntrack 和 multiport 模块（系统启用 IPv6 时还需要 ip6tables）来设置防火墙，设置失败就会退出。
- **启动时提示不支持 CPU 配额（`CFS`）**：在 `.env` 里设 `SANDBOX_CPUS=0`，再运行启动命令。
- **日志里说 `DATA_DIR` 不可写**：按[安装](#安装)的第 4 步把 `docker/data` 的属主改成 uid 1000。
- **日志里说缺少或拒绝某个变量**：按提示修改 `.env`，再运行启动命令。每个有问题的变量占一行。
- **输入正确的密码后又回到登录页**：`PUBLIC_ORIGIN` 是 https 地址，却用 http 打开了页面。请用 `PUBLIC_ORIGIN` 的地址访问。
- **保存或登录时提示 403**：请求被当成了来自其他网站。把 `PUBLIC_ORIGIN` 设成浏览器里的地址，并让代理传递原来的 `Host`。
- **登录提示 429**：密码连续输错太多次，按提示等待后再试，每次最长等 60 秒。自己没有输错却一直出现，说明有别人在试密码，见 [HTTPS 反向代理](#https-反向代理)。重新启动 `app` 容器会清除计数。
- **其他设备打不开页面**：默认只有主机自己能访问，见[从其他设备访问](#从其他设备访问)。
- **`bash` 不可用**：在「角色设定」里打开角色，「能力」的「工作区」要选「文件和运行命令」；仍然不可用时，下面会显示原因，沙盒日志里也有 `bash isolation unavailable`。可以用 `cat /sys/kernel/security/lsm` 查看是否启用了 `landlock`；有的系统没有这个文件，这时以沙盒日志为准。
- **群里只有 @ 才回复**：先看「对话接入」里这个群是否标着「仅收 @ 消息」，再看模型组合里有没有配置「发言判断」。详见 [QQ 机器人接入](./qq-bot.md#只有--才有反应)。
