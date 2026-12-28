# 参与开发

这个项目由一个人维护，回复可能会慢。小修正可以直接提 PR；新功能或行为改动请先开 issue 讨论，避免做完后才发现方向不合适。

## 准备

需要 Node.js 26 和 pnpm 12（具体版本见 `package.json` 的 `packageManager`）。Windows、macOS、Linux 都可以开发。

```bash
npm install -g pnpm@12
pnpm install
pnpm build
```

本地运行的方法见 [README](./README.md#本地开发)。`packages/shared` 修改后要重新运行 `pnpm --filter @eku-pi/shared build`，因为后端和几个命令行测试使用它构建后的文件。

## 提交前

```bash
pnpm check       # 格式和 lint，用 pnpm check:fix 自动修正
pnpm build
pnpm typecheck
pnpm test
```

有些测试在条件不满足时会自动跳过，CI 里都会运行：

- 沙盒隔离：需要启用了 Landlock 的 Linux、gcc 和 procps。也可以单独运行 `bash apps/sandbox/native/test.sh`，用 root 运行时会多检查目录归属。
- 视频转换：需要 ffmpeg 和 ffprobe。

## 代码约定

- 界面文字用中文，代码注释和标识符用英文。注释写原因和限制，不重复代码的内容。
- 测试不联网，也不使用真实的密钥和账号。外部服务用 `apps/server/src/test-harness` 里的假实现代替；测试访问外网会直接失败。
- 测试数据必须是编造的。不要提交真实的聊天内容、群名、昵称、openid 或密钥。
- 新增 B 站录制样本时，先用 `pnpm --filter @eku-pi/server bilibili:scrub-fixture` 整理，不要直接提交 yt-dlp 的输出，里面可能有登录信息。
- 修改 `apps/server/src/db/schema.ts` 后，运行 `pnpm --filter @eku-pi/server db:generate`，把生成的 SQL 和 `meta/` 一起提交。已经提交过的迁移不要修改。全文索引、触发器这类 drizzle-kit 无法生成的内容，用 `pnpm --filter @eku-pi/server db:generate --custom` 创建空迁移后手写。
- 沙盒容器里不能有密钥，也不能访问数据库。放宽隔离的改动要在 PR 里说明，并补充 `native/test.sh` 或对应的测试。
- 升级 pnpm 时，同时修改 `package.json`、`docker/Dockerfile.app` 和 `docker/Dockerfile.sandbox`，再运行 `pnpm install` 更新锁文件。
- 界面面向谁、每个页面的用途在 [apps/web/PRODUCT.md](./apps/web/PRODUCT.md)，样式和组件约定在 [apps/web/DESIGN.md](./apps/web/DESIGN.md)。

## 代码里的用词

| 词             | 含义                                             |
| -------------- | ------------------------------------------------ |
| she、her       | 正在运行的角色，不限定性别                       |
| owner          | 运行这个程序、使用网页后台的人                   |
| operator       | 被标为「管理员」的聊天用户，提示词里称为「主人」 |
| `role="owner"` | 聊天记录里 QQ 群的群主，和上面的 owner 无关      |
| entity         | 一个接入的对话，即「对话接入」里的一行           |
| turn note      | 每一轮附在消息后面的提示，界面上叫「附注」       |

## 提 PR

一个 PR 只做一件事，说明改了什么、为什么这样改、怎么验证。行为改动要带测试，界面改动请附上使用编造数据的截图。提交的内容按 [MIT](./LICENSE) 授权。

发现安全漏洞时不要开 issue 或 PR，请按 [SECURITY.md](./SECURITY.md) 私下报告。
