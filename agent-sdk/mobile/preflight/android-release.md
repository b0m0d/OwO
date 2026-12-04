# OwO Android 0.1.1 上线前验收

## 隔离的账号服务

在同一服务器的独立工作目录，以验收专用服务账号执行。使用含中继源码的评审提交。选择一个未占用的本机账号端口和 TLS 端口，下例为 18790 和 18443。测试账号仅存在于新数据库。

```bash
umask 077
qa="$(mktemp -d)"
printf 'QA directory %s\n' "$qa"
accounts="$PWD/agent-sdk/services/accounts"
npm --prefix "$accounts" ci --omit=dev --ignore-scripts --no-audit --no-fund
env -i PATH="$PATH" OWO_ACCOUNT_DB="$qa/accounts.sqlite" node "$accounts/admin.mjs" qa-mobile-a@example.test
env -i PATH="$PATH" OWO_ACCOUNT_DB="$qa/accounts.sqlite" node "$accounts/admin.mjs" qa-mobile-b@example.test
env -i PATH="$PATH" OWO_ACCOUNT_ORIGIN=https://owo.dafeiyu.homes \
  OWO_ACCOUNT_DB="$qa/accounts.sqlite" OWO_ACCOUNT_PORT=18790 OWO_ACCOUNT_PREVIEW=1 \
  OWO_NATIVE_MOBILE_RELAY_ENABLED=1 node "$accounts/server.mjs"
```

在第二个终端把 `qa` 设为上一步打印的绝对目录，并把 `OWO_TLS_CERT` 和 `OWO_TLS_KEY` 设为现有证书和密钥的路径。用下面的配置启动一个独立的 Nginx 进程。服务端私钥留在服务器，启动账号需拥有证书文件读取权限。

```bash
install -d -m 700 "$qa/nginx"
cat > "$qa/nginx/nginx.conf" <<EOF
pid $qa/nginx/nginx.pid;
error_log $qa/nginx/error.log warn;
events {}
http {
    access_log off;
    server {
        listen 127.0.0.1:18443 ssl;
        server_name owo.dafeiyu.homes;
        ssl_certificate "$OWO_TLS_CERT";
        ssl_certificate_key "$OWO_TLS_KEY";
        client_max_body_size 769k;
        location / {
            proxy_pass http://127.0.0.1:18790;
            proxy_set_header Host \$host;
            proxy_cache off;
        }
    }
}
EOF
nginx -p "$qa/nginx/" -c nginx.conf -t
nginx -p "$qa/nginx/" -c nginx.conf
fixed_origin=(--noproxy '*' --connect-to owo.dafeiyu.homes:443:127.0.0.1:18443)
curl --fail --silent --show-error "${fixed_origin[@]}" https://owo.dafeiyu.homes/account/api/health
for path in /account/api/mobile/session /account/api/mobile/v2/devices; do
  curl --silent --show-error "${fixed_origin[@]}" -w ' HTTP %{http_code}\n' "https://owo.dafeiyu.homes$path"
done
```

健康检查应返回 200，两个未登录请求应返回 `login_required` 和 401。使用 Android 和 Windows 正常登录验证账号密码、Windows PKCE 授权、同账号发现与退出。正式配置的客户端固定使用 443 和官网域名，因此精确安装包的身份验收需在独立 IP 或测试 VM 的 443 上提供相同域名的有效 TLS，通过仅供测试手机和电脑使用的 DNS 解析访问隔离副本。在两端记录使用的解析结果和网络路径。浏览器也需确认实际登录跳转到隔离副本。

隔离实例关闭时，在本机运行 `nginx -p "$qa/nginx/" -c nginx.conf -s quit`，在账号服务终端停止 Node，再按验收数据保留要求处理测试目录。

## 独立 Windows 候选

从 [Windows CI](../../../.github/workflows/mobile-windows-preflight.yml) 取同一可执行源码提交的 `owo-desktop-mobile-preflight-<commit>` 产物，或在干净 Windows 构建机运行以下命令。基线安装包的 SHA-256 为 `ce56ab6f66ecade389a67316794d1e75a73e8202136fdf85806e14083fcc1484`。

```powershell
.\agent-sdk\mobile\preflight\desktop-preflight.ps1 -BaselineInstaller 'D:\build-input\OwO-Agent-Setup-0.1.6-x64.exe' -Output 'D:\qa-output\owo-android'
```

脚本核对基线、沿用该包中验证过的核心及 CLI / 输入网关组件，并构建当前评审提交的 Electron、网页工作台和 OwOBot。候选使用独立 App ID 和文件名。独立 Windows 候选供隔离验收，现行 0.1.6 安装包继续由原发布通道提供。用一次性 Windows VM 安装候选，避免账号深链协议和本机正式安装互相覆盖。Windows CI 的安装冒烟测试覆盖真实账号登录页，任务端到端测试由下面的跨网验收完成。

## 签名和同一 APK 下载验收

| 构建 | 应用 ID | 证书 |
| --- | --- | --- |
| CI QA Debug | `homes.dafeiyu.owo.mobile.qa` | 每个 CI 执行器的 Android 调试证书 |
| 评审 APK | `homes.dafeiyu.owo.mobile` | 本地评审证书，使用正式 HTTPS 配置 |
| 公网 APK | `homes.dafeiyu.owo.mobile` | 发布负责人确认并长期保管的稳定发布证书 |

正式发布前确定稳定签名证书。评审证书与正式证书不同时，使用干净真机验收正式证书签发的 APK。后续升级沿用已经发布的证书。签名库和密码存放于发布负责人的受控环境。

```bash
zipalign -f -P 16 4 app-production-release-unsigned.apk aligned.apk
apksigner sign --ks "$OWO_ANDROID_KEYSTORE" --ks-key-alias "$OWO_ANDROID_KEY_ALIAS" --out OwO-0.1.1.apk aligned.apk
apksigner verify --verbose --print-certs OwO-0.1.1.apk
aapt dump badging OwO-0.1.1.apk
sha256sum OwO-0.1.1.apk
wc -c < OwO-0.1.1.apk
```

1. 在获准的公网 HTTPS 验收地址放置同一 APK，使用版本化文件名和 MIME 类型 `application/vnd.android.package-archive`。在 Android 关闭 Wi-Fi，以 Chrome 访问公网验收页，点下载，用系统安装器安装，再从启动器打开。保留入口、系统安装器和 App 的截图。
2. 核对从 Android 下载到本机的实际文件及已安装的单 APK。两份文件应匹配候选 SHA-256 和稳定证书。以实际下载文件名替换命令中的名称。

   ```bash
   adb pull /sdcard/Download/OwO-0.1.1.apk downloaded.apk
   installed="$(adb shell pm path homes.dafeiyu.owo.mobile | tr -d '\r' | sed -n 's/^package://p')"
   adb pull "$installed" installed.apk
   sha256sum OwO-0.1.1.apk downloaded.apk installed.apk
   apksigner verify --print-certs downloaded.apk
   apksigner verify --print-certs installed.apk
   ```

3. Android 保持移动数据、Windows 使用独立宽带或 Wi-Fi，经测试 DNS 访问隔离账号实例。以同一测试账号登录两端，选定桌面工作区并主动开启手机控制。手机发现电脑，桌面批准设备。提交会进入审批的测试任务，记录手机线程 ID、桌面任务和运行 ID、待审批状态、桌面决定及最终状态。还需验证另一个工作区不可见、另一个账号不可见、桌面离线及恢复、撤销、手机退出和重试幂等。
4. 记录两端网络与 TLS 公网入口、源码提交、应用 ID、版本、字节数、SHA-256、证书指纹、Windows 安装包哈希和截图。模拟器 QA 记录与上述公网签名验收分别保存。

## 发布和回滚

1. 由发布负责人备份账号数据库和官网当前首页，准备一个可回退的账号服务版本。启用公开 Android 下载前，为目标用户提供包含手机控制的桌面发布版本。先保持新中继关闭，确认账号、桌面会话与 0.1.6 用量正常。[Nginx 配置片段](relay-nginx.conf)对新建任务和桌面回执单独放宽请求体，其他旧接口继续沿用已有约束。应用配置前执行 `nginx -t`。账号中继队列驻留在单实例内存，发布和重启会使未确认的回执过期。Android 会以原命令 ID 重试，桌面的任务回执继续负责去重。
2. 审核隔离验收结果后开启 `OWO_NATIVE_MOBILE_RELAY_ENABLED=1`。官网先上传同一签名 APK，验证公网端回读的哈希、证书、MIME 和 Android 系统安装。以当前线上首页应用官网补丁，保留 Windows 0.1.6 链接和原动效。然后将 Android 行的「待发布」换成 `<a href="/downloads/OwO-0.1.1.apk" download>下载 APK</a>`。保留持有稳定签名密钥的升级路径。
3. 回滚官网 Android 入口到「待发布」或逆向应用官网补丁。将 `OWO_NATIVE_MOBILE_RELAY_ENABLED` 关闭并重启账号服务；必要时恢复已备份的 Nginx 路由配置。桌面可关闭手机控制并撤销授权。已有桌面任务和账号数据由原运行规则处理。发布的 Android 包继续用同一正式证书升级。
