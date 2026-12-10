# M-Aigent Android 宿主

Kotlin 原生壳，全屏 WebView 承载 M-Aigent 网页 UI（界面与网页持平，
原生层不加第二套界面；未连接状态页按网页同色系/圆角/字体）。

## 功能（第一版 0.2.3.0）

- 全屏 WebView 打开本机 M-Aigent 服务，默认 `http://127.0.0.1:4173`，
  未连接页可改地址；状态栏/导航栏颜色跟随网页深浅色。
- 前台服务保活（`HostService`，START_STICKY），通知显示桥与服务状态。
- 拉起/守护：周期健康检查 `/api/health`；服务没跑时如实提示并持续探测。
  Node 服务本体仍需手机上的运行环境（Termux/容器）拉起，宿主不冒充已拉起。
- 自有桥宿主通道：回环 HTTP `127.0.0.1:3190`，协议 v1
  （`GET /bridge/v1/health`、`POST /bridge/v1/invoke`），
  token 只走 `X-M-Aigent-Bridge-Token` header。
  已实现：`host.device.describe`、`host.notify`、`host.app.list`、
  `host.clipboard.read/write`。
  待授权（无障碍/录屏/定位等，invoke 返回 `AUTHORIZATION_PENDING`）：
  `host.ui.*`、`host.app.launch`、`host.ask`、`host.location`。

## 在 M-Aigent 里配置

设置「工具与审批」→ 自有桥宿主：地址 `http://127.0.0.1:3190`，
token 与宿主 App 里配置的一致（未配置 token 时不校验，仅回环可达）。

## 构建

需要 JDK 17 + Android SDK（platform 34 / build-tools 34）：

```bash
cd android
./gradlew assembleDebug
# APK: app/build/outputs/apk/debug/app-debug.apk
```

debug 签名，仅供自用安装；正式分发需自备签名密钥改 release 配置。
构建产物与 SDK 不进仓库（见根 .gitignore）。
