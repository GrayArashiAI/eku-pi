# 第三方内容

Eku π 的代码按 [MIT](./LICENSE) 授权。这里列出仓库里参考的内容、会进入构建结果的内容，以及镜像里的其他程序。许可文本保留英文原文。

## 仓库里的内容

### OpenCode

`apps/web/src/styles/theme.css` 里的配色、阴影和字重参考了 [OpenCode](https://github.com/anomalyco/opencode) 公开的设计变量。本项目与 OpenCode 没有关联。

```text
MIT License

Copyright (c) 2025 opencode

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### GitHub 图标

网页后台里的 GitHub 图标来自 [Octicons](https://github.com/primer/octicons)（MIT，Copyright (c) GitHub Inc.），是 GitHub 的商标，这里只用来链接到仓库。

## 网页后台的构建结果

构建网页后台时，打包进去的库和字体的许可全文会写进 `apps/web/dist/third-party-licenses.md`，其中包括 Inter 和 Geist Mono 字体（SIL Open Font License 1.1）、Lucide 图标（ISC，部分图标来自 Feather，MIT）、React、TanStack Query 和 Zod（MIT）。

构建出的 CSS 里还有 Tailwind CSS 的基础样式（MIT，Copyright (c) Tailwind Labs, Inc.），许可全文在 `apps/web/dist/tailwindcss-license.txt`。

分发构建结果时请保留这两个文件，并附上本文件和 [LICENSE](./LICENSE)。

## 服务器的依赖

服务器使用的 npm 包没有放进仓库，各自的许可在 `node_modules` 里对应的目录中。其中 sharp（Apache-2.0）会安装 libvips 的预编译文件，后者按 LGPL-3.0-or-later 授权。

## 镜像里的其他程序

镜像 `eku-pi` 和 `eku-pi-sandbox` 里还有下面这些程序。它们由 `docker` 目录里的 Dockerfile 从各自的发布方下载，没有修改过，不在仓库里，并按自己的许可授权。需要源代码时，可以从这里取得：

| 程序                                                         | 许可                                                                                                                                                                                                              | 源代码                                                                                              |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| yt-dlp（只在 `eku-pi` 里）                                   | 源代码是 Unlicense；镜像使用的 Linux 可执行文件包含 GPLv3+ 的代码，整体按 GPLv3+ 授权。其中各个组件的许可见它的 [THIRD_PARTY_LICENSES.txt](https://github.com/yt-dlp/yt-dlp/blob/master/THIRD_PARTY_LICENSES.txt) | <https://github.com/yt-dlp/yt-dlp>，使用 `docker/Dockerfile.app` 里 `YT_DLP_VERSION` 对应的标签     |
| ffmpeg、git、iptables、util-linux、jq、curl 等 Debian 软件包 | 各自的许可在镜像的 `/usr/share/doc/<软件包>/copyright` 里，其中 ffmpeg、git、iptables 等按 GPL 授权                                                                                                               | <https://sources.debian.org>，旧版本在 <https://snapshot.debian.org>；软件包的版本用 `dpkg -l` 查看 |
| libvips（随 sharp 安装，只在 `eku-pi` 里）                   | LGPL-3.0-or-later                                                                                                                                                                                                 | <https://github.com/lovell/sharp-libvips>                                                           |
| Node.js                                                      | MIT 等，见镜像的 `/usr/local/LICENSE`                                                                                                                                                                             | <https://github.com/nodejs/node>                                                                    |

再次分发这些镜像，或者分发自己构建的镜像时，同样需要遵守这些程序的许可。
