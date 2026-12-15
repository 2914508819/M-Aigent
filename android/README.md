# M-Aigent Android 宿主（小包 + 拉取构建管理）

Kotlin 原生壳，APK 本体约 1.2MB。首次启动只下载运行组件（Node 运行时 /
Magpie）到 App 私有目录；**服务代码由 APK 拉取构建管理**（0.2.5.0 方向）：
从可配置拉取源拉源码归档，内嵌 Node 在设备上装依赖 + 构建前端，之后
APK 自己拉起服务。更新 = 首页「更新（重新拉取构建）」，不用再发组件包、
不用装新 APK。不依靠外部运行时。

## 架构（0.2.5.0）

```
MainActivity 四页（首页/能力/设置/终端，能力页顶栏 tab 分设备/工具，顶部标题栏 + 底部四页导航，紫色系、深浅色）
  ├─ 首页：运行卡片（状态点 + 大「启动 M-Aigent」+
  │   重启/停止并排，手动启动、打开 App 不自启动）、实际 Web 端口 /
  │   运行环境双卡、快捷入口（模型配置/访问地址）、访问地址卡片
  │   （本机/局域网/自有桥，点复制）、组件下载（进度/校验/重试）、
  │   启动日志卡片（黑底等宽、每行 [HH:mm:ss] 真实时间戳、1 秒刷新实时
  │   滚动自动跟底、上滑暂停跟随、下载日志导出；每次启动全新日志文件、
  │   旧会话文件删除、旧进程迟到日志按会话 id 丢弃不混入），服务健康后「进入对话」开
  │   全屏 WebView（http://127.0.0.1:4173）
  ├─ 设备：本机信息；设备互联占位待接入
  ├─ 工具：自有桥能力开关（持久化；关闭后 health 不声明、invoke
  │   返回 CAPABILITY_DISABLED）
  └─ 设置：通知/无障碍/录屏/悬浮窗/电池优化权限入口与授权状态，
      服务地址、组件下载源、自有桥 token
HostService（主进程，前台保活 + 看门狗）
  ├─ 自有桥宿主通道 127.0.0.1:3190（host_* 能力）
  └─ 仅当用户已手动启动（service_desired 标记）才守护 NodeService：
      健康检查失败自动（退避）重新拉起；手动停止后不再拉
首次启动（组件未下载）：首页下载 Node/Magpie，默认源 GitHub Release
  v<组件版本>（设置页可改下载源），components.json 提供
  size+SHA-256 校验，落 files/components/
服务代码拉取构建（SourcePull + BuildService :build 进程）
  ├─ 拉取源二选一（设置页）：git 仓库（默认本仓库 main）/ 自有服务器
  │   git 在大陆可能失联，自有服务器是保险；同格式归档 .zip/.tar.gz
  ├─ 无 git 二进制：下仓库归档 tarball 解包（GitHub/Gitea
  │   /archive/refs/heads/<ref>.tar.gz），干净快照、无历史/增量
  ├─ 自有服务器：填归档 URL，或基址 + /maigent-source.tar.gz；
  │   包已含 dist+node_modules（如 prepare-native 的
  │   maigent-server.zip 改名上传）则跳过构建
  ├─ 否则内嵌 Node 跑源码内 scripts/android-build.mjs：按
  │   package-lock 闭包下依赖 tarball（sha512 校验、.deps-cache
  │   缓存、android-arm64 原生绑定）+ vite build（跳过 typecheck）
  └─ 暂存 source/next 构建成功才切换 source/current（旧版留
      source/prev）；失败不动现行版本。旧服务包用户首次拉取前
      继续用旧包，不会被升级卡死
NodeService（:node 独立进程，前台服务）
  ├─ System.load 下载的 libnodebridge.so → libnode.so（Node 26, arm64）
  │   node::Start(files/source/current/apps/server/server.mjs)
  └─ Magpie 下载到 files/components/magpie/，服务经
      MAIGENT_MAGPIE_BINARY + MAIGENT_MAGPIE_LINKER=1 由
      /system/bin/linker64 拉起（下载的二进制不能直接 exec，W^X；Magpie 必须 -buildmode=pie，非 PIE 会被 linker 拒绝导致 MAGPIE_EXITED）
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
- 自有桥能力：已实现 `host.device.describe`、`host.notify`、`host.task.notify`
  （任务结束系统通知，App 前台不发；非模型工具）、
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
APK 约 1.2MB；组件下载约 Node 23MB + Magpie 40MB（可选）；首次拉取构建另下源码 + 依赖（缓存复用）。

## 限制

- 真机未实测：组件下载、System.load 下载的 .so、linker 拉 Magpie、
  前台保活需装机验证；GitHub Release 组件需先上传才有默认源；
  排查日志在 App 私有目录 `files/logs/node-server.log`。
- 服务在 App 私有目录运行，shell_exec 用 `/system/bin/sh`，
  没有 git/npm 二进制：更新靠 APK 拉取归档 + 内嵌 Node 构建
  （scripts/android-build.mjs 是小型安装器，只装 lock 闭包）。
  构建需联网下依赖（npm registry）；自有服务器预构建包可免构建，
  但依赖缓存 miss 时仍要连 registry。
