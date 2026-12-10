# M-Aigent

M-Aigent 是一个个人 Agent 工作空间：Node.js / TypeScript 后端 + React 前端，
内嵌 [Magpie](https://github.com/yetone/magpie) 做模型与供应商管理，
自身负责会话、项目目录、工具调用基础设施与对话界面。

## 功能现状

- **对话**：服务端 SQLite 会话与消息存储；对话页可选择模型并发送消息，
  推理直连供应商的 Responses / Chat Completions 接口（不经网关代理转发），
  回复与失败信息都会保存到会话。AI 回复以 Markdown（GFM）渲染：
  表格、任务列表、代码块（语言标签 / 复制 / 高亮）、图片灯箱；
  流式期间纯文本显示、思考过程折叠，完成后完整渲染。
- **模型选择**：对话页的模型列表直接来自内嵌 Magpie 的服务接口
  （`/v1/models`），选择会被记住并随消息发送。
- **路由页**：直接全幅内嵌 Magpie 原生完整界面（同源 `/magpie/`），
  供应商、账号池、路由组、用量、插件等都在 Magpie 界面里管理。
  内嵌版禁用 Magpie 自更新（见下文「升级」），底栏不显示 Agent 入口，
  默认打开供应商页。
- **项目与目录**：真实项目目录登记与恢复核对，会话按项目组织。
- **工具与 Agent 循环**：builtin 工具、Skill 加载、官方 SDK MCP 客户端、
  统一系统桥与调用 journal；对话输入框盾牌菜单选授权档位（仅可查看 /
  工作区内修改 / 完全权限（高风险）/ Auto review EXP / 关闭工具），
  全局默认存后端、每个对话可覆盖，设置页同一套档位联动；
  工具步骤与审批按发生顺序交错展示在回复时间线里；
  工具轮次上限默认 50 轮（设置「工具与审批」可调 10/25/50/100/不限），
  同一工具相同参数连续调用或工具连续失败会被重复检测提前停止并说明，
  接近上限时提示 AI 收尾；
  工具页绑定真实后端目录（内置 / 自有桥 / DSHA（过渡）/ MCP / 技能 / 调用日志），可启停单个工具、
  查看参数 schema 与脱敏调用日志。
- **DSHA HTTP 桥**：按 DSHA 工具契约（BRIDGE_PROTOCOL=3）接屏幕操作、设备、
  交互、传感器与虚拟屏基础端点，GET + query、凭据只走 `X-Token` header、
  错误按文本前缀映射统一响应包；设置「工具与审批」填桥地址（默认
  `http://127.0.0.1:3090`）与 token（私有存储不回显），或填
  `bridge_headers` 文件路径（默认 `/root/.dsh/.bridge_headers`，与 token
  二选一）；capability 以 `device.*` 命名对齐、模型面保留
  `android_*`/`app_*` 别名，超时按端点分级（ask 阻塞不设上限）。
  未配置时工具不可用，
  只读默认开启、动作类走审批。MCP 层保持官方 SDK 统一定义，DSHA 工具是
  M-Aigent 自有契约的内置工具组，不冒充 MCP 定义；设备 shell 通道未接。
  DSHA 是过渡通道：桥层为独立适配模块（`apps/core/dsha-bridge.mjs`），
  自有桥宿主接入后移除 DSHA 适配与状态展示，核心不动。
- **自有桥**：M-Aigent 自己的本机桥（`apps/core/own-bridge.mjs` +
  `apps/core/service-supervisor.mjs` + 独立进程 `scripts/bridge.mjs`），
  替代 DSHA 过渡通道。桥本体是独立进程，带拉起服务能力：
  `node scripts/bridge.mjs status|start|stop|restart|watch`，
  `watch` 为守护模式，健康检查发现服务被系统杀掉后自动拉回
  （退避重试、端口被占不乱杀）；状态页设备页签可健康检查 /
  拉起 / 重启 / 停止服务与开启 / 停止守护。宿主通道为本机回环
  HTTP 协议（`GET /bridge/v1/health`、`POST /bridge/v1/invoke`，
  默认 `http://127.0.0.1:3190`，只接受回环地址），凭据只走
  `X-M-Aigent-Bridge-Token` header 或本地 token 文件、不进 URL；
  工具以 `host_*` 命名、按同一套授权档位审批。Android 宿主
  App 在仓库 `android/`（Kotlin 全屏 WebView + **内嵌 Node 26
  arm64 运行时** + 前台服务守护，构建见 `android/README.md`）：
  APK 自己解包服务代码、用内嵌 Node 主动拉起服务（崩了看门狗
  自动拉回），Magpie arm64 一并打包，不依靠 DSHA/Termux 拉起。
  已实现
  device / notify / 应用列表 / 剪贴板，截屏 / 点击等需无障碍 /
  录屏授权的能力如实返回 `AUTHORIZATION_PENDING` 待授权。
- **附件与多媒体**：输入框 + 号选文件、粘贴图片、拖拽上传（最多 6 个，
  图片 10MB / 视频 50MB / 音频 30MB，类型白名单）；图片缩略图预览，
  发送后消息内展示图片/视频/音频播放器与文件下载卡片。图片附件按
  responses `input_image` / chat `image_url` 多模态组装给模型，不支持
  图片的上游自动仅发文本并提示。助手在回复里用 `![说明](相对路径)`
  引用项目内媒体即可播放，`[文件名](相对路径)` 给下载卡片；媒体服务
  只读项目目录内、支持 Range 拖动。附件存数据目录按会话隔离，分支
  复制、删除会话/项目清理。
- **定时任务**：状态页任务页签可新建/编辑/暂停/删除/立即运行，
  支持每天几点、间隔分钟与 5 段 cron 表达式（本机时区）；到点自动
  在所选项目开新会话跑 Agent 循环（带工具），结果落会话、运行记录
  （开始/结束/状态/错误）在状态页可查。默认授权档位为工作区内修改，
  完全权限须显式选择并有警告；无人值守时需要审批的工具自动拒绝并
  记录，不挂起。关机错过的执行默认跳过并记录，可选重启后补跑一次；
  同一任务不重叠，同时运行上限 2 个。任务与记录存数据目录
  `scheduled-tasks.json`。
- **子代理**：主对话可用 `subagent_spawn` 把自包含任务派给后台子代理
  并继续聊天，子代理在同一项目、独立会话里跑自己的 Agent 循环
  （同模型或指定模型，授权档位不超过主对话），完成后结果以交接消息
  回到主对话；`subagent_list` / `subagent_send` / `subagent_close`
  查看、追加、停止。并发默认上限 3（设置可调 1/2/3/5），嵌套深度
  上限 1（子代理不能再派子代理）；子代理的审批卡标注来源并回到主
  对话处理，无人值守（定时任务派的）自动拒绝。状态页任务页签可看
  子代理列表、停止、点进子会话。
- **文件预览与对话追加**：对话里的文件卡点开只读预览（Markdown 渲染、
  文本/代码高亮、图片大图、音视频播放、PDF 内嵌，移动端全屏）；AI
  干活中可直接在输入框追加纠偏（空输入只有暂停，有内容时暂停与发送
  并排），追加进入当前轮次下一轮被模型看到，来不及则自动下一轮。
- **对话搜索**：抽屉顶部搜索框按标题 + 正文关键词搜历史会话，可按
  项目过滤；结果显示会话标题/项目/命中片段/时间，点击跳回原会话并
  定位高亮命中消息。服务端参数化查询（通配符转义、分页上限 50），
  不做语义向量搜索。
- **状态页（真实数据）**：任务页签显示子代理、定时任务、运行记录、进行中
  生成与最近工具调用日志；授权页签显示真实授权档位、工具开关
  统计与自有桥 / DSHA 能力状态；设备页签显示本机平台/Node/版本/运行时长/
  数据目录与自有桥真实状态（宿主连接、服务守护与拉起/重启/停止操作；
  DSHA 桥仅作过渡通道标注可移除），其余平台待接入如实标注。
- **人设与记忆**：`SYSTEM.md`（系统提示词）/ `SOUL.md`（人设）/
  `MEMORY.md`（记忆）全局存数据目录、项目级存项目目录，状态页
  「记忆」可查看/编辑/搜索；发送时按「系统提示词 → 人设 → 记忆 →
  历史」注入（全局在前、项目在后，长度上限防爆）。全局
  `SYSTEM.md` / `SOUL.md` 首次创建时写入打包默认（英文系统提示词
  改编自宝宝的英文原文、身份为 M-Aigent 并移除产品专属段落；人设
  为中文干净版宝宝人设），已有用户文件不覆盖（上一版中文默认
  原样未改的会自动升级为英文默认），
  状态页可一键恢复默认；项目级与记忆默认只有注释、空白不注入。
  助手有 `memory_read` /
  `memory_search` / `memory_append` / `memory_write` 工具，只碰
  `MEMORY.md`，写入按授权档位审批。
- **设置 · 关于与更新**：显示 M-Aigent、内嵌 Magpie、Node 等版本；
  一键全自动更新（拉取 → 按需 `npm ci` → 构建前端 → 自动重启 →
  页面自动刷新），另有重启服务与重建内嵌 Magpie 按钮。
- **启动器**：`start.sh` / `start.bat` 一键拉起服务并打开浏览器，
  `stop.sh` / `stop.bat` 一键停止（见「启动器」）。

尚未完成：远程认证与多用户部署、MCP 连接的页面内配置（目前来自可信
本机配置）。服务默认只监听本机回环地址，请勿直接暴露到公网。

## 快速开始

要求：

- Node.js **22.12+**（推荐 24 LTS；会话存储使用 Node 内置 `node:sqlite`）
- Go **1.26.8**（仅构建内嵌 Magpie 时需要，版本以
  `scripts/magpie-source-lock.json` 为准）

```sh
npm ci
```

### 恢复并构建内嵌 Magpie

内嵌 Magpie 的源码与二进制不随仓库分发，按固定来源恢复：

- 来源：`github.com/yetone/magpie`
- 固定提交：`3964cda07f0c29973e19d9f7984f4ce0d996222f`
- 源码包 SHA-256：
  `dfc5b3ffba118da3d8ee3ed9397126e3055d4c8cfbe7d08250df94fc57d68af7`
- 内嵌版本号：`0.1.4989-maigent.1`

```sh
mkdir -p .cache/downloads vendor
curl -L -o .cache/downloads/magpie-3964cda07f0c29973e19d9f7984f4ce0d996222f.tar.gz \
  https://github.com/yetone/magpie/archive/3964cda07f0c29973e19d9f7984f4ce0d996222f.tar.gz
# 校验 SHA-256，必须与上面一致再继续
sha256sum .cache/downloads/magpie-3964cda07f0c29973e19d9f7984f4ce0d996222f.tar.gz
tar -xzf .cache/downloads/magpie-3964cda07f0c29973e19d9f7984f4ce0d996222f.tar.gz -C vendor
mv vendor/magpie-3964cda07f0c29973e19d9f7984f4ce0d996222f vendor/magpie
npm run build:magpie
```

`build:magpie` 会再次校验源码包 SHA-256、模块名与 Go 版本，
产物写入 `runtime/magpie/<platform>-<arch>/`（含 LICENSE 与
THIRD_PARTY_NOTICES）。Go 不在 PATH 时可用
`npm run build:magpie -- --go /path/to/go` 或设置 `MAGPIE_GO`。

### 构建并启动

```sh
npm run build
npm start
```

打开 <http://127.0.0.1:4173/>。一个 Node 进程同时提供前端页面与同源 API，
内嵌 Magpie 作为子进程在随机本机端口运行，数据目录与外部 Magpie 隔离。

### 启动器（不用终端）

不想敲命令时，双击或运行仓库根目录的启动脚本：

- Linux / macOS / 安卓 Termux：`./start.sh` 启动，`./stop.sh` 停止
- Windows：双击 `start.bat` 启动，`stop.bat` 停止

启动器行为：服务已在运行时直接打开页面，不重复启动；端口被其他程序
占用时会明确报错、不会乱杀进程；首次启动自动 `npm ci` 并构建前端；
服务在后台运行，日志写到 `.data/logs/server.log`，进程号记录在
`.data/server.pid`（停止脚本据此精确停止）。端口/地址可用
`MAIGENT_PORT` / `MAIGENT_HOST` 环境变量调整；设置 `MAIGENT_NO_OPEN=1`
可不自动打开浏览器。安卓端直接装 `android/` 构建的 APK
（内嵌 Node 主动拉起服务），或在 Termux 里跑 `start.sh`。

首次使用：在「路由」页的 Magpie 界面里添加供应商与模型，
然后回到对话页选择模型即可聊天。供应商密钥只保存在本机数据目录，
不会写入仓库。

开发模式：先 `npm start`，再另开终端 `npm run dev`，
访问 <http://127.0.0.1:4174/>（Vite 将 `/api` 代理到 4173）。

## 配置

| 环境变量                      | 默认值         | 含义                                    |
| ----------------------------- | -------------- | --------------------------------------- |
| `MAIGENT_HOST`                | `127.0.0.1`    | 监听地址                                |
| `MAIGENT_PORT`                | `4173`         | 页面与 API 端口                         |
| `MAIGENT_ROOT`                | 用户 home      | 默认工作根、新项目父目录                |
| `MAIGENT_DATA_DIR`            | 仓库下 `.data` | 会话 SQLite、目录登记、内嵌 Magpie 数据 |
| `MAIGENT_CAPABILITIES_CONFIG` | 未设置         | 可信宿主能力配置 JSON（skills / MCP）   |
| `MAIGENT_MODEL`               | 未设置         | 默认模型（`provider/model`）            |
| `MAIGENT_BRIDGE_URL`          | 未设置         | 自有桥宿主回环地址（覆盖设置页配置）    |
| `MAIGENT_BRIDGE_TOKEN`        | 未设置         | 自有桥宿主 token（只走 header）         |
| `MAIGENT_BRIDGE_TOKEN_FILE`   | 未设置         | 自有桥 token 本地文件路径               |

同一数据目录只供单个运行实例使用。更换工作根时请配套独立数据目录。

## 升级

版本号为四段式（当前 **0.2.4.1**），每段 10 进 1：小更新末段
+0.0.0.1，任一段满 10 向前一段进 1（如 0.1.10.0 按 10 进 1 应为
0.2.0.0，段位不写两位数）；大改动 +0.1（第三段进 1）。每次推送前
先叠版本号。版本号的单一来源是
`package.json` 的 `version` 字段，关于页、健康检查与 MCP 客户端标识
都跟随它，不要在别处写死。

- **M-Aigent**：git 克隆安装在「设置 · 关于与更新」里点「一键更新并
  自动重启」即可全自动完成：检查 → 拉取 → 依赖有变化时 `npm ci` →
  构建前端 → 自动重启服务 → 页面轮询健康检查、恢复后自动刷新，
  全程显示进度步骤，不用人工重启。任一步失败都会停在当前版本并
  给出手动恢复指引（日志在 `.data/logs/server.log`，重启状态在
  `.data/logs/restart-status.json`）。关于页另有单独的「重启服务」
  按钮。解压包安装无法在线更新，请改用 git 克隆或重新下载最新代码。
- **内嵌 Magpie**：自更新在嵌入模式下被禁用（更新入口隐藏、更新接口拦截），
  避免二进制被替换后脱离 M-Aigent 管理。升级方式是更新
  `scripts/magpie-source-lock.json` 的固定提交与校验值后，
  在关于页点「重建并更新 Magpie」，或手动重新恢复源码并运行
  `npm run build:magpie`。内嵌子进程意外退出时会自动重启。

## 目录结构

```text
apps/
  core/       能力基础设施：系统桥、工具运行时、Skill、MCP、journal
  server/     Node 服务：同源 API、会话存储、内嵌 Magpie 运行时与管理、
              直连供应商对话、关于与更新
  shared/     前后端共享契约
  web/        React + TypeScript 前端（对话 / 状态 / 工具 / 路由 / 设置）
scripts/      启动器、自有桥守护、重启守护、内嵌 Magpie 构建脚本与固定源码锁
start.sh / stop.sh / start.bat / stop.bat  一键启动/停止
references/   内嵌 Magpie 的许可证与第三方声明
skills/       内置 Skill
tests/        单元与集成测试（含 Playwright E2E 场景）
vendor/       恢复的 Magpie 源码（本地生成，不入库）
runtime/      构建出的 Magpie 二进制（本地生成，不入库）
.data/        运行数据（本地生成，不入库）
```

## 测试

```sh
npm run typecheck   # Web + core 类型检查
npm test            # 全部单元/集成测试
npm run build       # 类型检查 + 前端生产构建
npm run test:e2e    # Playwright 场景（需先 npx playwright install chromium）
```

## 许可证

M-Aigent 本身的许可证尚未确定。内嵌 Magpie 为 MIT 许可证，
见 `references/magpie/LICENSE` 与 `references/magpie/THIRD_PARTY_NOTICES`。
