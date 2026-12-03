# OwO 手机 App 0.1

Android 使用原生 Activity 和系统控件。iPhone 使用 SwiftUI。两端连接桌面选定的一个 OwOBot 工作区，可查看会话、提交新任务、补充要求和查看任务状态。首次连接由桌面批准设备。需要工具审批的任务仍在桌面处理。

## 使用入口

1. 手机和 Windows 加入同一个允许设备互访的 Tailscale 私网。桌面需要 MagicDNS 和 Tailscale HTTPS。
2. 用同一个 OwO 账号在两端登录。Windows 打开「设置 → 手机控制」，选择工作区和默认模型，再启用手机控制。
3. 手机 App 在电脑列表选择该设备。在 Windows 的「手机控制」确认申请，手机进入会话。
4. 电脑休眠、OwO 退出、私网中断时，App 显示离线或上次同步时间。输入保留在当前 App 会话，恢复连接后由用户发送。
5. 在 Windows 的设备列表撤销授权，或关闭手机控制。退出手机账号会清除本机登录数据，并在账号服务可达时撤销服务器会话。已经接收的任务沿用桌面运行规则。

账号服务验证两端会话属于同一个账号，并向 App 签发仅适用于该桌面当前连接的短期访问凭证。手机任务正文通过 Tailscale HTTPS 直接抵达桌面。设备身份和工作区范围由桌面继续校验。手机首版的写入操作限定为新任务和后续消息。

## Android 构建

需 JDK 17、Android SDK Platform 35 和 Build Tools 35.0.0。将 `ANDROID_HOME` 指向 SDK 目录。在 `agent-sdk/mobile/android` 执行以下命令。macOS 或 Linux 使用 `./gradlew`。

```powershell
.\gradlew.bat :app:assembleQaDebug
.\gradlew.bat :app:assembleProductionRelease
```

| 变体 | 应用 ID | 入口与输出 |
|---|---|---|
| QA Debug | `homes.dafeiyu.owo.mobile.qa` | 独立回环账号服务。输出 `app/build/outputs/apk/qa/debug/app-qa-debug.apk`，由 Android 调试证书签名。 |
| Production Release | `homes.dafeiyu.owo.mobile` | 配置为 `https://owo.dafeiyu.homes`。输出 `app/build/outputs/apk/production/release/app-production-release-unsigned.apk`，使用发布通道指定的证书签名。 |

签名前用 SDK 的 `zipalign` 对齐，然后使用保管在库外的签名库。首次选择面向用户的 Android 签名证书后，应保留该证书用于同一应用后续升级。

```text
zipalign -f -P 16 4 app-production-release-unsigned.apk OwO-0.1.0-aligned.apk
apksigner sign --ks <keystore> --ks-key-alias <alias> --out OwO-0.1.0.apk OwO-0.1.0-aligned.apk
apksigner verify --verbose --print-certs OwO-0.1.0.apk
adb install -r OwO-0.1.0.apk
```

记录应用 ID、versionName、versionCode、文件字节数、APK SHA-256、证书 SHA-256 和源码提交。用相同的签名 APK 从 Android 启动器打开，核对登录、同账号发现、首次确认、任务回执、断线、撤销和跨账号隔离。APK 下载通过后再开放网页入口。实验室的调试签名包只用于独立测试账号。

[`mobile-android.yml`](../../.github/workflows/mobile-android.yml) 在 Android API 30 和 35 的模拟器上安装 APK。测试连接真实账号服务、桌面网关与 OwOBot 手机路由，使用临时账号和确定性的本地代理响应。两套 APK 证据保存在各自的 Actions 产物中。

## iOS 构建与测试

在装有 Xcode 和 iOS 模拟器的 Mac 上，从仓库根目录执行以下命令。选择一个 iPhone 模拟器，将其启动后把 `booted` 用于安装和启动。

```bash
xcodebuild -project agent-sdk/mobile/ios/OwO.xcodeproj -scheme OwO -configuration Debug \
  -sdk iphonesimulator -derivedDataPath /tmp/owo-ios CODE_SIGNING_ALLOWED=NO build
xcrun simctl install booted /tmp/owo-ios/Build/Products/Debug-iphonesimulator/OwO.app
xcrun simctl launch booted homes.dafeiyu.owo.mobile
xcrun simctl io booted screenshot /tmp/owo-iphone.png
```

模拟器可通过 `SIMCTL_CHILD_OWO_MOBILE_QA=1 xcrun simctl launch …` 使用本机回环测试服务。Release 构建使用正式账号服务。设备安装需要匹配的开发者团队、签名证书和描述文件。可验证渠道就绪前在官网显示 iOS 待发布。

## 发布与回滚

1. 以当前 `agent-frame` 为基线复核评审分支。账号服务部署先保持 `OWO_NATIVE_MOBILE_ENABLED` 关闭，确认现有账号登录、会话和计量正常。对升级前的数据库做一致性备份。
2. 在隔离账号服务和隔离 Windows 构建中开启 `OWO_NATIVE_MOBILE_ENABLED=1`，启用桌面手机控制并验收。以生产签名候选 APK 在目标 Android 真机和实际私网跨网环境复测。验证同一任务和运行 ID、桌面审批、撤销及跨账号隔离。用自有测试账号即可，凭据和任务内容留在受控环境。
3. 只在验证完成后，将签名 APK 上传到新版本专用下载路径。核对公开 URL 的 HTTPS、实际字节、签名和 SHA-256。从当前部署的首页应用 `website/index.html` 与 `website/assets/css/mobile-download.css` 的补丁。在 Android 行把「待发布」替换为指向该 APK 的下载链接。已部署 Windows 下载链接使用当前发布版本。
4. 网页回滚时将 Android 行恢复为「待发布」，或还原发布前首页与新增样式。服务回滚时关闭 `OWO_NATIVE_MOBILE_ENABLED` 并重启账号服务，必要时在桌面关闭手机控制或撤销设备。已有账号存储格式兼容，账号数据库按实际故障和备份计划处理。已经安装的 Android 客户端继续用相同发布签名升级。
