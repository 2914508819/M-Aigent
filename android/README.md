# M-Aigent Android 宿主（小包 + 组件下载）

Kotlin 原生壳，APK 本体约 0.7MB。首次启动在简单下载界面把运行组件
（Node 运行时 / M-Aigent 服务包 / Magpie）下载到 App 私有目录，之后
APK 自己主动拉起 M-Aigent 服务，不依靠 DSHA/Termux 先拉起再连接。

## 架构（0.2.4.1）

```
MainActivity（全屏 WebView，UI 与网页持平）
  └─ http://127.0.0.1:4173
HostService（主进程，前台保活 + 看门狗）
  ├─ 自有桥宿主通道 127.0.0.1:3190（host_* 能力）
  └─ 守护 NodeService：健康检查失败自动（退避）重新拉起
首次启动（组件未下载）：下载界面列组件/大小/进度/校验/失败重试，
  默认源 GitHub Release v<版本>（Prefs download_base_url 可改），
  components.json 提供 size+SHA-256 校验，落 files/components/
NodeService（:node 独立进程，前台服务）
  ├─ System.load 下载的 libnodebridge.so → libnode.so（Node 26, arm64）
  │   node::Start(files/components/server/<版本>/apps/server/server.mjs)
  └─ Magpie 下载到 files/components/magpie/，服务经
      MAIGENT_MAGPIE_BINARY + MAIGENT_MAGPIE_LINKER=1 由
      /system/bin/linker64 拉起（下载的二进制不能直接 exec，W^X）
数据：files/data（MAIGENT_DATA_DIR）、files/workspace（MAIGENT_ROOT），
升级解包不覆盖数据。
```

- Node 只能在一个进程里启动一次：NodeService 进程在 Node 退出后
  自行结束，看门狗拉起新进程，崩了自动拉回。
- 为什么不用官方 nodejs-mobile：它只到 Node 18，没有服务端需要的
  `node:sqlite`。现 pin 预编译 Node 26 arm64 libnode
  （`@downdraft/native-mobile-android-arm64@0.12.0`，MIT，
  SHA-256 在 `scripts/prepare-native.mjs` 里校验）。
- Magpie arm64 由固定源码交叉编译（`GOOS=linux GOARCH=arm64
  CGO_ENABLED=0`），模型管理不降级；构建机没有 vendor 源码/Go 时
  脚本如实警告并跳过，App 以 `MAIGENT_AUTO_START_EMBEDDED=0` 降级运行。
- 自有桥能力：已实现 `host.device.describe`、`host.notify`、
  `host.app.list`、`host.clipboard.read/write`；待授权（无障碍/录屏等，
  invoke 返回 `AUTHORIZATION_PENDING`）：`host.ui.*`、`host.app.launch`、
  `host.ask`、`host.location`。token 只走 `X-M-Aigent-Bridge-Token` header。
- 在 M-Aigent 设置「工具与审批 → 自有桥宿主」填 `http://127.0.0.1:3190`。

## 构建

```bash
npm run build                      # 前端 dist
# 准备可下载组件（进 gitignored 目录），上传到 GitHub Release v<版本>
ZIG=<zig> JAVA_HOME=<jdk17> MAGPIE_GO=<go> \
NDK_CLANG=<ndk>/toolchains/llvm/prebuilt/linux-x86_64/bin/aarch64-linux-android26-clang++ \
node android/scripts/prepare-native.mjs
node android/scripts/prepare-components.mjs   # android/dist-components/

cd android && ./gradlew assembleDebug   # 标准 Gradle 路线（需 NDK/CMake）
# 或手动管线（Gradle 守护进程跑不了的环境）：
bash android/scripts/build-apk-manual.sh
```

debug 签名仅自用；正式分发需自备签名。仅 arm64-v8a，minSdk 26。
APK 约 0.7MB；组件下载约 Node 23MB + 服务包 6MB + Magpie 40MB（可选）。

## 限制

- 真机未实测：组件下载、System.load 下载的 .so、linker 拉 Magpie、
  前台保活需装机验证；GitHub Release 组件需先上传才有默认源；
  排查日志在 App 私有目录 `files/logs/node-server.log`。
- 服务在 App 私有目录运行，shell_exec 用 `/system/bin/sh`，
  没有 git/npm，一键更新在 APK 内不可用（更新靠装新 APK）。
