# Niuma Bot Desktop

基于 Electron 的 Niuma Bot 桌面客户端（macOS / Windows / Linux）。

## 功能

- **单机使用或连接服务器**：安装包自带数据库和 Niuma Bot 服务，装上就能在本机用；也可以连接团队自建的 Niuma Bot 服务器，提供连通性与延迟检测、历史服务器列表管理。
- **系统托盘常驻**：关闭窗口时默认最小化到托盘，托盘菜单支持快速打开/隐藏、切换服务器、开机自启动与退出。
- **全局快捷对话**：默认 `Cmd/Ctrl + Shift + K` 在任意应用中唤出 Niuma Bot 并直接打开 `⌘K` 快捷对话弹窗（可在设置页修改或禁用）。
- **本机服务托管**：管理 `Postgres` / `Redis` / `API` / `Worker` / `Web` 进程，一键启停/重启、单服务控制、实时日志过滤查看、启动时自动拉起；退出或崩溃时数据库正常关闭，不留下占着端口的进程。开发时（不带内置服务的包）可以选择 Niuma Bot 仓库目录，用仓库里的服务。
- **原生通知与未读角标**：后台收到任务完成、审批或人工接管通知时发送系统原生通知，点击直达对应对话，并同步未读角标到 Dock / 托盘。

## 定位与首次使用

macOS、Windows、Linux 的安装包都是**单机版**：自带数据库（Postgres、Redis）和 Niuma Bot 服务，不需要服务器、Docker、Node 或源码。

第一次打开会先问用户怎么用（`renderer/welcome.html`），选择会记在 `config.json` 的 `startMode` 里，以后打开直接进对应的页面（规则见 `src/boot-mode.ts`）：

- **在这台电脑上使用**：启动内置服务。第一次会初始化数据库，大约十几秒，然后进入网页，创建管理员账号就可以用。数据保存在本机的应用数据目录里（macOS：`~/Library/Application Support/Niuma Bot/data`）。
- **连接团队服务器**：进入连接页，填团队管理员给的地址（就是浏览器里打开 Niuma Bot 登录页的网址），检测后连接。还没连上之前不会启动本机服务。连接页上有「改为在这台电脑上使用」可以改选。

连上团队服务器之后再打开应用，会直接进团队服务器。想切回本机，可以在菜单的「切换服务器」里选「本机服务」，或者在「本机服务托管」页点「一键启动并打开」。

单机版用专用端口（网页 38930、API 38940，见 `src/bundled-ports.json`），不会和你自己在跑的开发服务（3000、4000）冲突。端口被别的程序占用时，启动页会列出占用的程序，可以一键结束。

**邀请链接**：团队管理员在网页「团队设置 → 成员」点「复制链接」，发给成员；点开 `niumabot://connect?url=…` 后桌面端会自动填好服务器地址并检测，成员确认后点「连接」。链接不会自动连接，防止被恶意链接带到陌生服务器。

单机版里不需要 Docker 的功能都能直接用（模型 Bot、本机 Agent 引擎、定时任务、连接器等）。从访达 / Dock 打开的应用拿不到终端里的 PATH，桌面端启动时会用你的登录 shell 读一次 PATH 交给本机服务（`src/shell-env.ts`），所以用 npm、nvm、volta、安装脚本装在 `~/.local/bin` 等位置的 Codex、Claude Code、Antigravity 都能检测到。**云电脑**仍需要本机装好 Docker，并在「本机服务托管」页点「构建云电脑镜像」。

**本机服务怎么管理**：数据库由看护进程（`src/pg-supervisor.ts`）通过 `pg_ctl` 启停（Windows 上 Postgres 拒绝在管理员权限下直接运行，`pg_ctl` 会先降权）；Redis 停止时发 `SHUTDOWN` 命令（`src/redis-shutdown.ts`），写盘后自己退出（Windows 上没有 SIGTERM，不这样只能强制结束）；其余服务都挂着 `src/lifeline.ts`。桌面端崩溃或被任务管理器 / `kill -9` 结束时，数据库和 Redis 都会正常关闭、数据写盘，其余服务也跟着退出，不会留下占着端口的进程。

**Windows**：Redis 官方没有 Windows 版，打包时用 MSYS2 从官方源码编译（和 macOS / Linux 同一个版本），带上它依赖的 MSYS2 运行库。Postgres 依赖的 VC++ 运行库（`vcruntime140.dll` 等）也一起带上，干净的 Windows 不需要另装。本机 Agent 用 npm 装的（`codex.cmd`、`claude.cmd`）会解析出实际的脚本直接用 node 运行，不经过 `cmd.exe`（提示词里的换行、引号不会被改写），见 `apps/server/src/lib/command.ts`。

## 开发运行

先启动 Niuma Bot 服务（或准备远程服务地址），然后运行：

```bash
npm run dev:desktop
```

## 测试

```bash
npm test -w @openbot/desktop   # 启动模式选择、登录 shell PATH、Windows 端口占用解析、Redis 关闭、邀请链接、连接错误翻译、证书链
```

## 打包发布

```bash
# 当前平台目录预览包（不生成安装器，最快验证）
npm run pack -w @openbot/desktop

# macOS (.dmg + .zip)
npm run dist:mac -w @openbot/desktop

# Windows (NSIS .exe)
npm run dist:win -w @openbot/desktop

# Linux (.AppImage)
npm run dist:linux -w @openbot/desktop
```

默认打包的是**单机版**（带上内置的 Postgres、Redis、API、Web，安装包会大 400MB+）。只连接团队服务器的纯客户端：

```bash
NIUMA_BUNDLE_THIN=1 npm run dist:mac -w @openbot/desktop
```

Windows 上打单机版需要先装 [MSYS2](https://www.msys2.org/)（默认 `C:\msys64`，别的位置用 `MSYS2_ROOT` 指定）并装好 `gcc make`（`pacman -S gcc make`），以及 Visual Studio 的 C++ 组件（提供可随应用分发的 VC++ 运行库）。没有 MSYS2 时会自动打纯客户端。打完可以检查依赖是否都带上了：`node scripts/check-win-deps.mjs`（只读文件，macOS 上也能检查 Windows 的包）。

内置的 Postgres、Redis 是按 CPU 架构编译的，**只能打和本机相同架构的包**（Apple 芯片的 Mac 打 arm64，Intel Mac 打 x64）；用 `--x64` / `--arm64` 交叉打包会被 `scripts/check-bundle-arch.cjs` 拦下。

打包后检查内置服务能不能全部拉起来（用安装包自己的 Electron，数据放临时目录，跑完删掉）：

```bash
ELECTRON_RUN_AS_NODE=1 "release/mac-arm64/Niuma Bot.app/Contents/MacOS/Niuma Bot" scripts/smoke-bundle.mjs
```

打包产物位于 `apps/desktop/release/`。

## CI 与发布

`.github/workflows/desktop-release.yml` 在五个平台上打包：macOS arm64 / x64、Linux x64 / arm64、Windows x64。每个平台打完都会用安装包自己的 Electron 跑 `scripts/smoke-bundle.mjs`：

- 拉起全部内置服务，创建管理员，调一遍主要接口；
- 停止后检查端口都已释放、停止耗时不超过 30 秒、Redis 是收到 `SHUTDOWN` 正常退出的（退出码 0）。

Windows 还会跑 `check-win-deps.mjs`，检查每个 exe / dll 依赖的库都在包里或是系统自带的。

平时手动触发或推送代码时，签名证书（macOS 公证、Windows 代码签名）是可选的：没配置也照样打包，只是安装包没有签名，只适合内部测试。**打 tag 正式发布时 macOS 必须有证书**，缺了构建直接失败，不会发出未签名的 Mac 版。需要哪些密钥、怎么打 tag 发布，见 [RELEASING.md](RELEASING.md)。

**CI 覆盖不到的**：在干净的 Windows 电脑上（没装 Visual Studio、MSYS2）从安装包安装、从开始菜单打开、用 npm 装的 Codex / Claude Code 实际跑任务，这一步目前要手动验证。安装包在真机 Windows 上装好、内置服务全部启动这一步已经验证过（见 [RELEASING.md](RELEASING.md)）。
