# Niuma Bot Desktop

基于 Electron 的 Niuma Bot 桌面客户端（macOS / Windows / Linux）。

## 功能

- **服务器连接与切换**：支持连接本机开发服务（`http://localhost:3000`）或远程自建 Niuma Bot 服务器，提供连通性与延迟检测、历史服务器列表管理。
- **系统托盘常驻**：关闭窗口时默认最小化到托盘，托盘菜单支持快速打开/隐藏、切换服务器、开机自启动与退出。
- **全局快捷对话**：默认 `Cmd/Ctrl + Shift + K` 在任意应用中唤出 Niuma Bot 并直接打开 `⌘K` 快捷对话弹窗（可在设置页修改或禁用）。
- **本机服务托管**：内置 `API (:4000)` / `Worker` / `Web (:3000)` 进程管理器，支持自动识别或选择 Niuma Bot 仓库目录、一键启停/重启、单服务控制、实时日志过滤查看、启动桌面端时自动拉起，以及退出时自动清理整个进程树。
- **原生通知与未读角标**：后台收到任务完成、审批或人工接管通知时发送系统原生通知，点击直达对应对话，并同步未读角标到 Dock / 托盘。

## 定位与首次使用

桌面端是**团队 Niuma Bot 服务器的客户端**：首次打开先填服务器地址（由团队管理员提供，就是浏览器里打开 Niuma Bot 登录页的网址），「检测」通过后点「连接」，用服务端账号登录即可。

**邀请链接**：团队管理员在网页「团队设置 → 成员」点「复制链接」，发给成员；点开 `niumabot://connect?url=…` 后桌面端会自动填好服务器地址并检测，成员确认后点「连接」。链接不会自动连接，防止被恶意链接带到陌生服务器。

「本机服务托管」是可选的单机试用：只有用带内置服务的安装包（见下），并在该页点「一键启动并打开」之后，应用才会在每次打开时先拉起本机服务。

## 开发运行

先启动 Niuma Bot 服务（或准备远程服务地址），然后运行：

```bash
npm run dev:desktop
```

## 测试

```bash
npm test -w @openbot/desktop   # 邀请链接解析、连接错误翻译、节点桥接依赖的证书链行为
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

默认打包的是**纯客户端**（不含 server、数据库）。要带上本机内置服务（Postgres、Redis、API、Web，安装包会大 400MB+），加环境变量：

```bash
NIUMA_BUNDLE_LOCAL=1 npm run dist:mac -w @openbot/desktop
```

打包产物位于 `apps/desktop/release/`。
