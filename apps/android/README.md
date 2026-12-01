# Niuma Bot for Android

Android 8.0 及以上的原生客户端。使用现有 Niuma Bot 后端，可浏览 Bot、历史单聊和群聊，发送文本与图片/视频/文件附件，实时接收回复和工具进度，预览并保存/分享 Bot 返回的图片、视频、音频、PDF、Markdown、文件及网页成果，查看对话交付物列表，停止运行，处理普通审批、查看通知以及切换团队。

## 安装与登录

1. 在 Android 手机上打开 `OpenBot-debug.apk` 并按系统提示安装。它是调试签名版本。
2. 打开 Niuma Bot。默认服务器为 `https://openbot.mylover.space`，也可以输入另一台 Niuma Bot 服务器的 HTTPS 地址。
3. 如果使用了 Cloudflare Access，先点击「验证 Cloudflare Access」，完成后再登录 Niuma Bot。Access 使用内置认证窗口，工作区和对话使用 Android 原生界面。会话凭据由 Android Keystore 中的设备密钥保护。

目前覆盖对话（含图片/视频/文件附件与交付物预览、历史执行过程折叠、群聊 `@提及` 与群看板、重新生成回复、新建群聊）、Bot 管理（自定义/模板创建、设置、定时任务开关与立即运行、记忆增删、删除 Bot）、全局搜索（话题/消息/成果）、成果库、交互问卷、凭据安全授权、完整审批与永久规则、统一待办收件箱（含全局实时事件同步）以及对话重命名与删除。远程桌面及后台推送暂由现有网页提供。

## 本地构建

使用 JDK 17 或更新版本，并安装 Android SDK Platform 36 与 Build Tools 36.0.0。Android Studio 可直接打开 `apps/android`。也可用下面的命令离线构建调试 APK，不下载 Gradle 插件。

```sh
cd apps/android
./build-debug.sh
```

构建产物位于 `app/build/outputs/apk/debug/OpenBot-debug.apk`。
