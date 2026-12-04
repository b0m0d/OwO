# OwO Android App

Android 使用原生 Activity 和系统控件。打开 Windows 的「设置 → 手机控制」，选择一个 OwOBot 工作区和默认模型，主动启用手机控制。在 Android 用同一个 OwO 账号登录并选择该电脑，首次连接在桌面确认。手机和电脑可各自联网，例如手机用移动数据，电脑用家庭宽带。

两端通过出站 HTTPS 访问 `https://owo.dafeiyu.homes`。桌面从账号中继取回请求，使用原有 OwOBot 工作区权限提交任务。会话列表、详情、任务回执和后续消息均受该工作区限制。需要工具审批时，用户仍在桌面完成审批。

电脑退出、休眠或掉线后，App 显示暂不可达及上次同步时间。设备授权可在桌面撤销，关闭手机控制会清除该电脑上的手机授权。Android 退出时清除本机登录信息，并在服务可达时撤销账号会话。已送达的任务按桌面运行规则处理。未确认送达的任务可用同一条发送记录重试。

## 构建

Android 0.1.1（versionCode 2）使用 JDK 17、Android SDK Platform 35 和 Build Tools 35.0.0。在 `agent-sdk/mobile/android` 执行 `./gradlew :app:assembleProductionRelease`，Windows 使用 `gradlew.bat`。输出 `app/build/outputs/apk/production/release/app-production-release-unsigned.apk`，应用 ID 为 `homes.dafeiyu.owo.mobile`。正式变体使用固定官网源和系统 TLS 信任。

[Android CI](../../.github/workflows/mobile-android.yml) 以 `homes.dafeiyu.owo.mobile.qa` 在 API 30 和 35 的模拟器安装 QA APK。每次生成独立的测试 CA。账号中继在隔离环境提供 HTTPS，桌面控制器通过独立网络命名空间连接。Android 走 ADB 反向映射或模拟器 NAT。任务使用实际 OwOBot 手机路由和确定性测试响应。测试证据含安装包、签名、截图和链路记录。

[上线前隔离验收与回滚](preflight/android-release.md) 包括独立 Windows 候选、服务器配置、签名和浏览器下载安装流程。原生中继使用单独的 `/v2/` 路径和 `OWO_NATIVE_MOBILE_RELAY_ENABLED` 开关。
