# 发布桌面客户端

目标：团队成员下载安装包后**双击就能打开**，不被系统拦截。这要求 macOS 版做 **签名 + 公证**，Windows 版做**代码签名**。没有证书时也能构建，但产物是未签名的，只适合内部测试。

## 发布流程

1. 改 `apps/desktop/package.json` 的 `version`，提交。
2. 打 tag 并推送：`git tag desktop-v0.2.0 && git push origin desktop-v0.2.0`
3. GitHub Actions 的 `desktop-release` 会在 macOS / Windows / Linux 上构建，macOS 逐项验证签名和公证，最后创建一个**草稿 Release**。检查产物后手动发布。

也可以在 Actions 页面手动触发 `desktop-release`（不会创建 Release，只产出构建产物）。

## 需要配置的 GitHub 密钥

### macOS（必需，缺任何一项 tag 构建都会直接失败）

| 密钥 | 说明 |
|---|---|
| `MAC_CSC_LINK` | **Developer ID Application** 证书导出的 `.p12`，base64 编码：`base64 -i cert.p12 \| pbcopy` |
| `MAC_CSC_KEY_PASSWORD` | 导出 `.p12` 时设置的密码 |
| `APPLE_API_KEY_P8` | App Store Connect API 密钥（`.p8` 文件）的**完整文本内容** |
| `APPLE_API_KEY_ID` | 该 API 密钥的 Key ID |
| `APPLE_API_ISSUER` | App Store Connect 的 Issuer ID |

获取方式：加入 Apple Developer Program（付费）→ 在「Certificates」创建 *Developer ID Application* 证书 → 在 App Store Connect「用户和访问 → 集成」创建 API 密钥（权限至少 Developer）。

### Windows（可选，缺失则产出未签名的 .exe，SmartScreen 会提示「未知发布者」）

| 密钥 | 说明 |
|---|---|
| `WIN_CSC_LINK` | 代码签名证书（`.pfx`），base64 编码 |
| `WIN_CSC_KEY_PASSWORD` | 证书密码 |

### Linux

不需要签名。

## 在发布机上验证（macOS）

CI 已自动执行下面三项；本机验证下载下来的包时可手动跑：

```bash
codesign --verify --deep --strict --verbose=2 "Niuma Bot.app"   # 签名完整
spctl --assess --type execute --verbose=4 "Niuma Bot.app"        # Gatekeeper 放行（应显示 source=Notarized Developer ID）
xcrun stapler validate "Niuma Bot.app"                            # 公证票据已附上，离线也能打开
```

## 已经验证过的和没有验证的

- 已验证：`build/entitlements.mac.plist` 里的 JIT 两项授权是 hardened runtime 下启动所必需的。不带它们，应用在启动阶段就崩溃（`Failed to reserve virtual memory for CodeRange`）；带上后正常启动。
- **没有验证**：真实的 Developer ID 签名、公证、Windows 签名，以及 `desktop-release` 工作流本身（这些需要你的证书和 GitHub 环境，开发机上无法执行）。首次发布前建议先用 `workflow_dispatch` 跑一遍，确认三个平台都能产出、macOS 的验证步骤通过。
- 带内置本机服务的版本（`NIUMA_BUNDLE_LOCAL=1`）里的 Postgres / Redis 二进制也必须被签名并带 hardened runtime 才能通过公证；electron-builder 会签名 `.app` 里发现的所有 Mach-O 文件，但这一点**没有验证**。并且该版本包含按 CPU 架构编译的二进制，必须在对应架构的机器上分别构建，不能在一台机器上同时产出 arm64 和 x64。默认的纯客户端没有这个限制。

## 没有证书时

- macOS：未签名的包会被 Gatekeeper 拦下。内部测试可以右键 →「打开」，或执行 `xattr -dr com.apple.quarantine "/Applications/Niuma Bot.app"`。**不要把这种包发给团队成员当正式版。**
- 本地构建：`npm run pack -w @openbot/desktop`（目录预览包）、`npm run dist:mac -w @openbot/desktop`。没有证书时 electron-builder 会跳过签名，不会报错。
