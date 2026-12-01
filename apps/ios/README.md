# Niuma Bot for iPhone

Niuma Bot 的 SwiftUI 客户端，支持 iOS 17 及以上。使用现有 Niuma Bot 后端，可查看 Bot、历史单聊和群聊，发送文本与图片/视频/文件附件，实时接收回复和工具进度，预览并保存/分享 Bot 返回的图片、视频、音频、PDF、Markdown、文件及网页成果，查看对话交付物列表，停止运行，处理普通审批和查看通知。

## 在 iPhone 上运行

1. 用 Xcode 16 或更新版本打开 `OpenBot.xcodeproj`。
2. 在 OpenBot target 的 Signing & Capabilities 里选择开发团队。若 Bundle ID 已被占用，换成你自己的唯一标识。
3. 选中已配对的 iPhone，点击 Run。真机也需要启用 Developer Mode。
4. 默认连接 `https://openbot.mylover.space`。也可以输入任意运行 Niuma Bot 的 HTTPS 地址。使用 Cloudflare Access 时，先在 App 内完成 Access 验证，再用 Niuma Bot 账号登录。Access 登录页只用于认证。

iOS 模拟器可用 `http://127.0.0.1:4000` 连接同一台 Mac 上的 Niuma Bot API。真机使用 HTTPS。会话保存在 iPhone 的钥匙串里，Cloudflare Tunnel token 无需填入 App。

目前覆盖对话（含图片/视频/文件附件与交付物预览、历史执行过程折叠、群聊 `@提及` 与群看板、重新生成回复、新建群聊）、Bot 管理（自定义/模板创建、设置、定时任务开关与立即运行、记忆增删、删除 Bot）、全局搜索（话题/消息/成果）、成果库、交互问卷、凭据安全授权、完整审批与永久规则、统一待办收件箱（含全局实时事件同步）以及对话重命名与删除。远程桌面和 iOS 后台推送暂由现有网页提供。
