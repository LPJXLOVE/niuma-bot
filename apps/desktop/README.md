# Niuma Bot Desktop

基于 Electron 的 Niuma Bot 桌面客户端（macOS / Windows / Linux）。

## 功能

- **服务器连接与切换**：支持连接本机开发服务（`http://localhost:3000`）或远程自建 Niuma Bot 服务器，提供连通性与延迟检测、历史服务器列表管理。
- **系统托盘常驻**：关闭窗口时默认最小化到托盘，托盘菜单支持快速打开/隐藏、切换服务器、开机自启动与退出。
- **全局快捷对话**：默认 `Cmd/Ctrl + Shift + K` 在任意应用中唤出 Niuma Bot 并直接打开 `⌘K` 快捷对话弹窗（可在设置页修改或禁用）。
- **本机服务托管**：内置 `API (:4000)` / `Worker` / `Web (:3000)` 进程管理器，支持自动识别或选择 Niuma Bot 仓库目录、一键启停/重启、单服务控制、实时日志过滤查看、启动桌面端时自动拉起，以及退出时自动清理整个进程树。
- **原生通知与未读角标**：后台收到任务完成、审批或人工接管通知时发送系统原生通知，点击直达对应对话，并同步未读角标到 Dock / 托盘。

## 开发运行

先启动 Niuma Bot 服务（或准备远程服务地址），然后运行：

```bash
npm run dev:desktop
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

打包产物位于 `apps/desktop/release/`。
