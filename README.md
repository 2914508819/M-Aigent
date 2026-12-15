# M-Aigent

M-Aigent 是一个个人 Agent 工作空间，居中核心工具调用器：
Node.js / TypeScript 后端 + React 前端，内嵌
[Magpie](https://github.com/yetone/magpie) 做模型与供应商管理，
自身负责会话、项目目录、工具调用、子代理、定时任务与对话界面。
主体可驻留手机侧（Android APK 内嵌 Node 拉起服务），也可跑在
桌面 / 服务器上，浏览器访问。

当前版本 **3.0.5**（三段式，单一来源 `package.json`；
旧四段式 0.2.7.0 起去掉前置 0 改三段）。许可证 Apache-2.0，
见 [LICENSE](LICENSE)。

## ⚠️ 安全须知（先读这一节）

M-Aigent 是**单用户、本机自用**的个人 Agent，不是可公开部署的
多用户服务。它手里握着文件读写、shell 执行、手机无障碍操作等
高权限能力，安全模型建立在「只有你自己能碰到它」之上：

- **仅本机，勿公网**：服务默认只监听 `127.0.0.1:4173`，且
  **没有任何登录认证**。不要把 `MAIGENT_HOST` 改成 `0.0.0.0`
  后直接暴露到局域网或公网——那等于把无认证的 shell 与文件
  访问送给任何能连上的人。确需远程访问，请走 SSH 隧道 /
  Tailscale 等自有加密通道，并自行承担风险；远程认证与
  多用户隔离尚未实现。
- **自有桥 token 必须设置**：手机宿主桥（`127.0.0.1:3190`）
  能截屏、点击、输入、读剪贴板。桥只走本机回环，但
  **未设置 token 时桥不做鉴权**，同机其他应用也能调用。
  请在 APK 设置与 M-Aigent 设置（或 `MAIGENT_BRIDGE_TOKEN` /
  `MAIGENT_BRIDGE_TOKEN_FILE`）两端填同一个强随机 token；
  token 只走 `X-M-Aigent-Bridge-Token` header，不要写进
  URL、日志、截图或仓库。
- **`script_run` 不是安全边界**：它在 worker + Node `vm` 里
  跑 JS，无 require/process/网络，是防误操作与限资源
  （60s / 64MB）的隔离，**不是能抵御恶意代码的沙箱**
  （Node 官方亦明确 `vm` 不是安全机制）。真正的边界是
  权限档位与审批卡：不信任的代码不要批准执行。
- **拉码构建的供应链风险**：APK 会从配置的拉取源下载服务
  源码归档、在设备上装依赖并构建运行；源码归档本身没有
  签名/哈希锁定，信任来自 HTTPS 与拉取源账号本身（依赖包
  按 lockfile 的 sha512 校验，运行组件在清单提供时按
  SHA-256 校验）。只指向你自己控制的仓库/服务器，仓库账号
  被盗或拉取源被篡改时，拉到的代码会在你手机上以
  M-Aigent 的权限运行。

## 架构

```text
前端（React，apps/web）
  对话 / 状态 / 工具 / 路由 / 设置，移动优先、悬浮底栏
        │ 同源 HTTP API（默认 127.0.0.1:4173）
后端（Node，apps/server + apps/core）
  会话 SQLite、Agent 工具循环、权限档位、子代理、定时任务
  ├─ 推理直连供应商（Responses / Chat Completions，不经代理转发）
  ├─ 内嵌 Magpie 子进程（模型/供应商/账号池管理，路由页全幅内嵌原生界面）
  └─ 工具层：builtin / 自有桥 host_* / MCP / 技能
Android 宿主（android/，Kotlin，APK 约 1.3MB）
  小包 + 组件下载（Node 运行时 / Magpie）+ 服务代码拉取构建管理
  自有桥宿主通道 127.0.0.1:3190（回环、token 只走 header）
```

## 功能

- **对话**：SQLite 会话存储，模型列表来自内嵌 Magpie、选择记忆；
  Markdown（GFM + 数学公式）渲染、流式输出、思考折叠、回复版本
  `<2/2>` 切换、长按分支/编辑/删除回滚、生成中追加纠偏；
  对话搜索（标题 + 正文、按项目过滤、点击定位高亮）。
  助手回复是输出气泡：回复中的 `<message_break/>` 把不同信息块
  分成多条气泡依次推送（默认人设话少只报结果、多信息块分气泡）；
  气泡浅灰（夜间浅白），文件/媒体卡单独发送、不包进气泡。
  启动时记录级损坏（长回复、附件 mime 参数、指纹/孤儿行等）自愈
  修复并打日志，不再误报数据库损坏砖机；结构损坏仍报错保原件。
- **附件与文件卡**：图片/视频/音频/文件上传与粘贴，图片多模态组装；
  回复里引用项目文件生成预览卡（内容节选、点开全屏预览、直接下载，
  返回键关预览）。
- **工具与权限**：盾牌菜单选档位（仅可查看 / 工作区内修改 /
  完全权限 / Auto review / 关闭工具），后端强制；非完全权限时等待
  审批在应用内像通知一样弹出（可直接允许/拒绝），处理后记录留在对话里
  自动收起，历史审批与工具步骤按时间交错；工具轮次上限默认 50 可调，
  重复调用/连续失败提前停止。工具页绑定真实后端，可启停、看 schema
  与脱敏日志。
- **子代理（后台模式）**：`subagent_spawn/list/send/close`，独立会话
  跑自己的 Agent 循环，并发默认上限 3、嵌套深度 1。子代理授权档位
  直接继承主对话（主对话完全权限则子代理也是，不单独授权）；确需
  审批时在应用内像通知一样弹出（不是系统通知）。主代理留在前台
  接问题、聊天、汇报，把多步骤的活优化成规范任务说明派给子代理干；
  完成后结果以隐藏交接通知回到主代理，由主代理汇总汇报，不冒充
  助手消息、任务流不进对话输出，完整记录在状态页。完全权限下进入
  后台静默模式，二级顶栏只报「工具：中文名 [风险]」，右端子代理
  监视器圆环转圈表示有子代理在干活，点击看子代理对话项。后台任务
  完成/失败且 App 不在前台时发系统通知（「任务完成」渠道，同主对话
  分组，点开定位到主对话；设置「任务结束通知」可关，默认开）；
  审批仍只在应用内弹出，不走系统通知。
- **定时任务**：每天几点 / 间隔 / cron，到点自动开会话跑 Agent，
  运行记录可查，无人值守需审批的工具自动拒绝。
- **人设与记忆**：`SYSTEM.md` / `SOUL.md` / `MEMORY.md` 全局 +
  项目级，状态页可编辑，发送时按序注入；打包默认系统提示词与人设。
- **状态页**：任务 / 授权 / 设备 / 记忆，全部真实数据。
- **更新**：设置页一键全自动更新（拉取 → 依赖 → 构建 → 重启 →
  页面刷新）；内嵌 Magpie 自更新禁用，由 M-Aigent 管理重建。

## 工具列表

能力注册成工具、在内嵌 Node 进程内执行，不往 APK 塞二进制
（Android SELinux W^X 禁止执行 App 数据目录文件）。
开发规范见 **[工具 / 插件开发契约](docs/tool-plugin-contract.md)**。

| 组 | 工具 |
|---|---|
| 文件 | `file_list` `file_read` `file_write` `shell_exec` |
| 计算（0.2.6.0） | `http_fetch` `http_request` `http_download` `json_query` `script_run` `sqlite_query` `sqlite_exec` |
| 记忆 | `memory_read` `memory_search` `memory_append` `memory_write` |
| 子代理 | `subagent_spawn` `subagent_list` `subagent_send` `subagent_close` |
| 自有桥（手机宿主） | `host_device` `host_apps` `host_launch` `host_notify` `host_clipboard_read/write` `host_ui_dump` `host_screenshot` `host_click` `host_swipe` `host_type` `host_key`（`host_ask` / `host_location` 待接入） |
| 内建浏览器（手机宿主） | `browser_open` `browser_read` `browser_click` `browser_type` `browser_screenshot` `browser_eval` `browser_push` |
| 扩展 | 官方 SDK MCP 客户端、Skill 加载 |

计算工具说明：`http_*` 等价 curl（拒绝本机/内网地址防 SSRF）；
`json_query` 等价 jq 路径查询；`script_run` 在 worker + vm 里跑
JS（无 require/process/网络，60s / 64MB 上限），含
TextEncoder/TextDecoder、atob/btoa、Buffer 只读子集与 crypto，
并支持 readFiles/writeFiles + emit 文件窄通道（注意：worker+vm
只是防误操作隔离，不是安全沙箱，见「安全须知」）；`sqlite_*`
读写拆分、参数化。`shell_exec` 被 SELinux 拦截时返回明确提示
并指路注册工具。

## Android APK：拉取构建

Kotlin 原生壳，四页 **首页 / 能力 / 设置 / 终端**，全屏沉浸、
手动启动、实时日志。详见 [android/README.md](android/README.md)。

- APK 本体小包，首次启动下载运行组件（Node 26 arm64 / Magpie，
  GitHub Release，SHA-256 校验）。
- **服务代码由 APK 拉取构建管理**：拉取源可配置——默认 git 仓库
  main，后续可指向自有服务器（git 在大陆可能失联时的保险）；
  无 git 二进制，下源码归档解包，内嵌 Node 在设备上装依赖
  （lockfile 闭包、sha512 校验）+ esbuild-wasm 构建前端
  （`scripts/android-build.mjs`，不用原生绑定），构建成功才
  原子切换，失败保留旧版。更新 = 首页点拉取构建，不用发新 APK。
  拉取源即代码执行源，供应链风险见「安全须知」。
- Magpie 为 Android 目标外部链接构建（无 TLS 段对齐问题），
  经 `/system/bin/linker64` 拉起。
- **无障碍能力**：截屏 / 点击 / 滑动 / 输入 / 节点树 / 全局按键，
  经自有桥暴露为 `host_ui_*` 等工具。权限阶梯
  **无障碍 → ADB（Shizuku 检测与入口，API 绑定待接）→ Root
  （su 检测与授权验证）**，能力页显示当前档位与升级入口。
- **内建浏览器**：宿主内共享 WebView，AI 经 `browser_*` 工具
  打开/读取/点击/输入/截图（只开公开 http/https，本机/局域网
  地址拒绝），工具开关在能力·工具页正常开关列表里；AI 用
  `browser_push` 把网页卡片推送到对话（不强制全屏）：卡片是
  实时小窗，可见时约每秒刷新内建浏览器当前画面与标题/网址
  （推送截图作首帧与兜底），用户点卡片打开的是内建浏览器
  当前页面本身（借浏览器用、用完交还，不跳回卡片旧网址；
  浏览器还没有页面时才按卡片网址打开），对话里的链接默认
  用内建浏览器打开该链接，外部浏览器在内建
  浏览器右上角菜单里，地址框收在顶栏放大镜圆按钮里、点开
  展开；接管条平时隐藏、点击/滑动页面才显示，未接管时页面
  只看不能点（触摸被护罩拦下），点「接管」后 AI 的浏览器
  工具暂停、页面才可操作。交还唤醒的轮次在对话里实时显示
  工具步骤与输出，不再干完才出现。接管/交还只静默通知 AI、不进对话
  页面；AI 用 `browser_push assist=true` 请求协助时停下工作
  并进入 3 分钟接手倒计时，用户接管取消倒计时、交还唤醒
  AI 核对页面继续，超时没接手则唤醒 AI 自己继续。关闭页面
  静默恢复，页面保留后台可用。点击/提交等导航结束
  再回报当前页，返回 `navigated` 区分「点了」与「跳了」，
  不再拿跳转前的旧网址冒充当前页面。
- 文件下载走系统下载目录；终端页可跑 shell 命令与一键诊断 Magpie。

## 本地运行（桌面 / 服务器）

要求：Node.js **22.12+**（推荐 24 LTS；会话存储用内置
`node:sqlite`）；Go **1.26.8**（仅构建内嵌 Magpie 时需要，
版本以 `scripts/magpie-source-lock.json` 为准）。

```sh
npm ci
```

内嵌 Magpie 源码与二进制不随仓库分发，按固定来源恢复
（`github.com/yetone/magpie`，提交
`3964cda07f0c29973e19d9f7984f4ce0d996222f`，源码包 SHA-256
`dfc5b3ffba118da3d8ee3ed9397126e3055d4c8cfbe7d08250df94fc57d68af7`，
内嵌版本 `0.1.4989-maigent.1`）：

```sh
mkdir -p .cache/downloads vendor
curl -L -o .cache/downloads/magpie-3964cda07f0c29973e19d9f7984f4ce0d996222f.tar.gz \
  https://github.com/yetone/magpie/archive/3964cda07f0c29973e19d9f7984f4ce0d996222f.tar.gz
sha256sum .cache/downloads/magpie-3964cda07f0c29973e19d9f7984f4ce0d996222f.tar.gz
tar -xzf .cache/downloads/magpie-3964cda07f0c29973e19d9f7984f4ce0d996222f.tar.gz -C vendor
mv vendor/magpie-3964cda07f0c29973e19d9f7984f4ce0d996222f vendor/magpie
npm run build:magpie
npm run build
npm start
```

打开 <http://127.0.0.1:4173/>。首次使用在「路由」页 Magpie
界面添加供应商与模型，再回对话页选模型。供应商密钥只存本机
数据目录，不进仓库。

启动器：`./start.sh` / `stop.sh`（Linux/macOS/Termux），
`start.bat` / `stop.bat`（Windows）；已运行直接开页面，
日志 `.data/logs/server.log`。
开发模式：`npm start` 后另开终端 `npm run dev`，
访问 <http://127.0.0.1:4174/>。

## 配置

| 环境变量 | 默认值 | 含义 |
|---|---|---|
| `MAIGENT_HOST` | `127.0.0.1` | 监听地址 |
| `MAIGENT_PORT` | `4173` | 页面与 API 端口 |
| `MAIGENT_ROOT` | 用户 home | 默认工作根、新项目父目录 |
| `MAIGENT_DATA_DIR` | 仓库下 `.data` | 会话 SQLite、内嵌 Magpie 数据 |
| `MAIGENT_CAPABILITIES_CONFIG` | 未设置 | 可信宿主能力配置 JSON（skills / MCP） |
| `MAIGENT_MODEL` | 未设置 | 默认模型（`provider/model`） |
| `MAIGENT_BRIDGE_URL` / `_TOKEN` / `_TOKEN_FILE` | 未设置 | 自有桥宿主回环地址与凭据（只走 header；**token 未设置时桥不鉴权，务必设置**，见「安全须知」） |

服务默认只监听本机回环且无登录认证，**请勿直接暴露公网**
（改 `MAIGENT_HOST` 前先读「安全须知」）；远程认证与多用户
部署尚未完成。同一数据目录只供单个运行实例。

## 版本与升级

三段式 `major.minor.patch`，每段 10 进 1：小更新 +0.0.1，
大改 +0.1，推送前先叠版本号（旧四段式 0.2.7.0 起改为
2.7.0，历史记录里的旧版本号不回改）。单一来源 `package.json`
的 `version`，关于页、健康检查、APK 版本跟随；Android
`versionCode` = major×100 + minor×10 + patch（3.0.5 → 305）。
运行组件（Node/Magpie）版本独立，不随应用版本走。
git 安装在设置页一键更新；APK 端点拉取构建。
内嵌 Magpie 升级：更新 `scripts/magpie-source-lock.json` 后
在关于页重建，或手动恢复源码跑 `npm run build:magpie`。

## 目录结构

```text
apps/
  core/     工具运行时、builtin/计算工具、自有桥、MCP、Skill、子代理
  server/   Node 服务：同源 API、会话、Agent 循环、内嵌 Magpie、更新
  shared/   前后端共享契约
  web/      React 前端（对话 / 状态 / 工具 / 路由 / 设置）
android/    Kotlin 宿主 APK（拉取构建、无障碍、自有桥宿主）
docs/       工具 / 插件开发契约
scripts/    android-build、启动器、桥守护、Magpie 构建与源码锁
skills/     内置 Skill
tests/      单元与集成测试
vendor/ runtime/ .data/   本地生成，不入库
```

## 测试

```sh
npm run typecheck
npm test
npm run build
npm run test:e2e
```

## 许可证

M-Aigent 本身采用 **Apache License 2.0**，全文见
[LICENSE](LICENSE)；`package.json` 的 `license` 字段与之一致。
内嵌 Magpie 为 MIT，见 `references/magpie/LICENSE` 与
`references/magpie/THIRD_PARTY_NOTICES`，其余第三方组件
（Node 运行时等）遵循各自许可证。
