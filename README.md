# M·Aigent · 你的专属工作空间

> **Muse 精简源码交接版**：先读 [Muse 交接书](<MUSE-HANDOFF.md>)。主项目源码、测试、依赖锁完整保留，Magpie 平台二进制、上游源码与缓存不随此包附带；按交接书第 6 节下载固定来源、核对 SHA-256 并构建。下面正文是历史阶段文档，其中“外接网关／只读”不再代表最新产品要求。最新方向是 M·Aigent 私有管理的内置 Magpie；前端仍有已记录的类型错误，尚未全链验收。

从零构建的个人 Agent 工作空间。保留已认可的 React + TypeScript 界面，当前已有 **真实项目目录、服务端 SQLite 会话、builtin / Skill / 官方 SDK MCP / 统一系统桥 / 调用 journal 后端，以及独立 Magpie 的首轮只读接入**；未替换或修改原有 DSHA。

**Node.js / TypeScript 主脑负责决策、调度并发出结构化指令，系统操作由统一桥接层承接。** 首桥 `local-system` 是 Node in-process 实现，委托现有目录适配器。Rust 是可选桥实现，不是唯一通道，也无需增加 Go。模型 loop、工具 UI、通用程序执行、多 OS 与设备接入尚未完成。

产品约定见 [开放构建书](./开放构建书.md)，总体分工见 [核心框架设计](./核心框架设计.md)，后端能力见 [工具与技能契约](./工具与技能契约.md)。Agent 任务决策与子代理协助、文件与多媒体管理、Mit 快照和 Agent 工作台的初衷与后续路线，集中记录在 [项目目标与后续工具路线](./开放构建书.md#二项目目标与后续工具路线)。

## 工作台 UI 约定

M·Aigent 是开发工具，界面以**内容、操作和实际状态优先**；保留已认可的配色、卡片与导航风格，不在功能页占用空间展示宣传式大标题、英文眉题和泛化介绍。宣传表达留给后期官网。

- 状态、工具、路由从紧凑页签工具栏开始，必要的演示/未接入徽标与操作同栏；设置直接呈现实际分区，页名保留为可访问的 `sr-only h1`。
- 路由保持五页签；实际 App 绑定连接状态、模型/管理目录与聚合用量，刷新、搜索、统计范围和连接操作留在局部工具栏。独立草稿组件保留隔离测试，不在真实目录中假扮已保存配置。工具页仍是配置示例，未绑定后端目录。
- 对话空态只保留小号“开始对话”、新建项目/新建会话/继续推进三入口、目录事实和输入区；侧栏及项目概览不再放宣传卡，原型说明入口仍保留。
- 工具栏允许窄屏换行，页签保持横向滚动；必要说明、未同步/未接入、禁用原因、草稿状态和错误反馈继续明确呈现。

## 路由 · 默认对接 Magpie 的精简管理界面

**M·Aigent 默认调用 Magpie 的网关地址，路由页就是 Magpie 的简化版管理界面。** Magpie 已负责供应商、模型/账号池候选、路由策略与 fallback；本项目不另建一套模型路由引擎。Agent 任务决策、工具、会话与多 Agent 协作仍由 M·Aigent 主脑负责。

打开 <http://127.0.0.1:4173/#routing>。保持已认可的自有 UI 与固定顶栏 **供应商｜用量｜脱敏｜插件｜设置**，不是 iframe 或外跳；配置真源与网关执行留在 Magpie。**当前仅完成首轮同源只读接入**，不是完整管理移植，后续在同一门面内逐步接入管理操作。

- **供应商**：读取真实模型入口并支持搜索；模型能力和窗口仅是目录声明。供应商与路由组目录使用单独提供的管理密钥，逐项核实能力；未读取不当作空目录。
- **用量**：今日／近 7 天／近 30 天的聚合、请求趋势及供应商/模型维度；范围是当前网关身份可见记录，不是 M·Aigent 独占用量。不请求明细或正文，输出删除 session、key、account 等维度。未知显示“—”，真实 `0` 保留，USD 费用仅为已计价估算，未计价请求另列。
- **脱敏、插件**：明确尚未接入；未读取规则或插件目录，也不保存、下载、安装或执行插件。脚本 admin 白名单不覆盖完整 GUI 管理。
- **设置**：显式连接、重新核对和断开；默认地址 `http://127.0.0.1:3425`，只接受 HTTP(S) 字面 loopback 根地址。模型访问密钥与独立 `adminKey` 分开，不互相代用；提交即清空输入，密钥仅留 Node 内存，断开、重新连接或服务重启后清除，不写磁盘/浏览器存储、不借用现有 Magpie cookie。

**默认对接 Magpie 是产品约定，不代表启动自动连接或已接通推理。** 当前服务启动时默认未连接。显式连接先**不带凭据**验证根服务标识，再读取各自通道；“已连接”仅代表根标识通过，`inference: not_tested` 不代表任何模型已可用。通道独立显示鉴权、权限、版本不支持、读取失败与未知状态，读取失败不拿旧结果冒充本次成功。重新连接/断开取消旧世代请求；未知结果先刷新状态，不自动重放连接。

配置保存、完整 Web 管理身份、推理与 Agent loop 继续分阶段推进。后续薄推理适配调用 Magpie 暴露的逻辑模型入口，承接流式回复、工具往返与取消；候选选择、账号池和 fallback 仍由网关执行，不在 Agent 中再复制一层。原草稿领域与无参组件仍用于隔离回归；实际 App 使用同源客户端，不把草稿展示成远端配置。现场接通与检查结果见 [验证记录](./验证记录.md)，身份和字段来源见 [路由设计与接口观察](./路由研究与页面草案.md)。既有 Magpie 保持原样。

## 运行

依赖清单要求 Node.js **22.12+**，推荐 Node.js 24 LTS；会话与工具 journal 使用 Node 内置 `node:sqlite`，不同 Node / OS 的兼容性仍需分别验证。当前开发环境为 Android 内的 Linux ARM64 容器，不等同原生 Android APK。

```sh
npm ci
npm run build
npm start
```

打开 <http://127.0.0.1:4173/>。一个 Node 进程同时提供生产页面与同源 API，默认仅监听 loopback。`npm run preview` 是 `npm start` 的别名，不是独立 Vite preview；与原 DSHA 的 `3080` 服务互相独立。

```sh
npm test              # 领域、UI、会话、目录/API、builtin/桥、Skill、MCP、journal/runtime 全组
npm run typecheck     # Web + core 声明严格检查
npm run format:check  # 仅检查，不改写全库
npm run build         # 类型检查 + 生产构建

# 单独核对本轮核心能力组
node --test tests/capabilities.test.mjs tests/skills.test.mjs tests/mcp.test.mjs tests/tool-journal.test.mjs tests/tool-runtime.test.mjs
```

`npm run typecheck` 串行运行 `typecheck:web` 与 `typecheck:core`；[core 检查配置](./apps/core/tsconfig.json) 对 `.d.mts` 契约声明启用 strict，且不跳过依赖声明检查，不等于所有 `.mjs` 实现已纳入 TypeScript 静态检查。

开发时先启动上述 Node 服务，再另开终端运行 `npm run dev`，访问 <http://127.0.0.1:4174/>；Vite 将 `/api` 代理到 `4173`。也可用 `npm run dev:server` 监听后端变化，与 `npm start` 择一。生产页面读取构建产物，前端源码改动后需重新构建并刷新。路由五页签通过 Node 同源只读适配连接独立 Magpie，自有工作台保持精简的页头与视觉方向。后端改动也需有序重启原服务，勿在同一数据目录并开第二实例；工具页仍未绑定后端能力目录和调用接口。

### 服务与能力配置

| 环境变量                      | 默认值                          | 含义                                                |
| ----------------------------- | ------------------------------- | --------------------------------------------------- |
| `MAIGENT_HOST`                | `127.0.0.1`                     | 监听地址                                            |
| `MAIGENT_PORT`                | `4173`                          | 页面与 API 端口                                     |
| `MAIGENT_ROOT`                | 服务用户 home（现场为 `/root`） | 默认会话工作根、新项目父目录                        |
| `MAIGENT_DATA_DIR`            | 仓库下 `.data`                  | 目录登记、会话 SQLite 和调用 journal                |
| `MAIGENT_CAPABILITIES_CONFIG` | 未设置                          | 可信宿主能力 JSON；默认 bundled skills、无 MCP 连接 |

根目录须已存在，服务核对实际路径。更换根目录要配套独立数据目录，避免将旧登记/会话绑定到新根。**同一数据目录仅供单个运行实例使用**；当前无跨进程 catalog 写锁或远程认证，未完成公网、多用户部署。

能力配置可通过环境变量，或宿主调用 `createApp({ capabilityOptions: { configPath } })` 传入。最小配置如下；省略 `skills` 时仍使用默认 bundled root：

```json
{
  "schemaVersion": 1,
  "mcpServers": []
}
```

```sh
MAIGENT_CAPABILITIES_CONFIG=/absolute/path/capabilities.json npm start
```

- 根字段仅 `schemaVersion`、`skills`、`mcpServers`，配置读取有大小与结构校验。
- 可选 `skills` 数组的条目如 `{ "id": "local", "directory": "./skills" }`，也可带对应项目的 `projectId`；显式数组替换默认来源，空数组关闭默认技能。相对目录按配置文件所在目录解析，不扫描无关用户目录。
- `mcpServers` 条目有 `id`、可选 `label` 和 `transport`。当前支持 `stdio`（`command`、可选 `args/cwd/env`）与 `streamable-http`（`url`、可选 `headers`）；启动与凭据配置来自可信宿主，不是模型参数或工具页示例表单。
- 宿主可通过 `capabilityOptions.skillRoots`、`mcpServers`、`systemBridge`、`additionalBridges` 注入来源与实现。第二个测试桥只验证契约可替换，不代表另一个 OS 或设备已接入。
- 此能力配置不管理模型供应商；Magpie 只读连接走独立固定业务接口，没有任意 HTTP 执行器或通用 shell / 脚本配置。stdio 只继承官方 SDK 的小型默认环境白名单加显式 `env`，不扩散复制整个父进程环境；诊断不返回 headers、env 或远端错误正文。

## 对话、项目与数据

- **新对话**：使用默认工作根，创建服务端空会话，不创建新目录；侧栏、首页卡片与 Ctrl / ⌘ + J 保持现有入口。
- **新建项目**：询问名称并预览路径，服务确认真实目录与登记后才进入项目会话。重名或已有文件、目录、符号链接使用后缀，不接管陌生目录。
- **继续推进**：列出默认工作区与真实登记项目，选择时核对目录；会话从服务端读取，当前浏览器可记住自己的最后选择。
- **消息**：用户消息与明确的存储回执同事务写入 SQLite。回执原意为“消息已保存至服务端，尚未调用 AI、读取附件或启动任务”，不是 AI 回答，也不自动派发工具。
- **响应丢失**：项目创建查原 `operationId`，消息按原消息 ID 核对并重试；工具调用查原 `callId`，不生成新 ID 盲目再派发。
- **旧历史**：浏览器保留原始备份，设置页经确认迁移到服务端；未登记的旧示例项目归入 root 历史，不创建目录，不覆盖已存会话。旧示例与真实目录保持可辨。
- **附件**：目前只保存文件名称，没有读取或上传内容；图片、视频预览和文件编辑属于后续产品路线。
- **重置浏览器演示**：不删除真实目录或服务端会话；偏好、旧版备份、待发送记录与服务端事实的边界以现有设置页说明为准。

### 数据分别在哪里

```text
工作根/
  项目目录/                 真实产物目录，含用于恢复核对的隐藏归属标记
数据目录/（默认 .data/）
  catalog.json              项目与目录创建操作；临时写入 + 重命名提交
  chat.sqlite               会话、消息与旧历史迁移记录
  tool-calls.sqlite         工具调用元数据、状态与去重指纹；没有原参数或原始结果
```

目录缺失保留登记/会话并显示缺失，不悄悄重建。会话 SQLite 和 journal 对既有损坏、异常 Schema/版本或路径变化给出错误并保留原文件，不自动重置数据库。

浏览器 LocalStorage 仍保存 UI 缓存、偏好、工具/记忆示例、旧历史备份和消息 outbox；当前标签页 SessionStorage 保存目录/会话创建恢复信息。清浏览器数据会丢本地未发送内容与备份，但不会删除已确认的服务端会话；不同客户端连接同一后端可加载相同已存历史，这不等于已实现公网认证或实时推送。

## 当前后端能力

### Magpie 同源只读适配

[Magpie 适配器](./apps/server/magpie-adapter.mjs) 使用 Node 原生 `http/https.request`，只发固定 GET：根标识、`/v1/models`、`/v1/magpie/usage`，以及显式管理身份下的 `/v1/magpie/admin/providers` 与 `/routing-groups`。没有任意 URL、路径或请求头代理，也不伪造浏览器身份；普通模型访问 key、脚本 admin key 和 Web key/cookie 为不同通道。

单次响应默认上限 4 MiB、并发上限 8；请求设总时限，连接总预算不超过 20 秒，严格核对 JSON MIME 与 UTF-8，拒绝重定向。传输、结构和上游错误转成本地固定错误码/文案，不返回上游错误全文。模型分页未完整、目录读取中或配置文件读取异常不当作完整空列表。供应商响应只投影 ID、名称、启用状态、协议名与已选模型；删除上游请求头、额外 body、账号、密钥掩码、代理和凭据路径等非展示信息。

适配状态与凭据仅在当前 Node 进程内；启动不自动连接，不从环境或既有配置发现凭据。服务关闭先取消在途网关请求，再释放其他子系统。连接数据不进入会话、工具 journal 或浏览器偏好。

### builtin 与统一系统桥

默认 builtin 为 `system.describe`、`workspace.inspect`、`project.create`、`project.inspect`、`skill.load`、`skill.resource.read`。前四项经 `local-system` 系统桥；Skill 工具读取明确配置来源的文本。注册、参数/结果校验、发现、释放与运行记录分层。

Node 发出含协议版本、操作 ID、能力名与参数的结构化指令，桥实现返回成功、失败、确认取消或结果未知。当前首桥为 Node in-process 委托，不是 Rust、stdio 或原生手机桥；平台描述只说明当前 Node 执行环境。

### Skill

显式 roots 下按一层目录发现标准技能文件，先返回摘要，再由 `skill.load` 加载完整原文，按需以 `skill.resource.read` 读取相对文本资源。名称、说明、YAML、来源可见性、同名冲突、大小、UTF-8、路径、符号链接与读取期间变化均有对应处理；正文与资源返回 SHA-256 指纹。

默认单个文本上限 256 KiB；脚本资源只按文本读取，不执行。加载技能不代表用户任务已完成，也不扩大宿主权限。默认内容见 [工作区核对技能](./skills/workspace-inspection/SKILL.md)。

### 官方 SDK MCP

依赖锁定官方 `@modelcontextprotocol/client` **2.4.0**，使用公开 `Client`、stdio 与 Streamable HTTP transports，不使用 DSHA MCP 封装、不 patch SDK。按 `connectionId + remoteName` 路由，保留服务端原名，定义与结果不转成私有 Schema 或纯文本。

**保留的是 SDK 实际返回值，不承诺网络到宿主全链路全字段保留。** SDK codecs 会按协议/版本处理字段，某些未知字段可能被移除；SDK 支持的 `content`、`structuredContent`、`isError`、`_meta` 等保持原结构。已知 2.4.0 边界包括 `outputSchema + input_required` 抛 `ProtocolError`，signal abort 可表现为 `SdkError(RequestTimeout)`；不 patch、不自动重放。可返回的 input_required 标为等待输入，但输入续接与恢复 UI 尚未实现。

### journal、查询与取消

journal 保存调用标识、会话/项目、来源、名称、指纹、状态、时间与机器错误码，不保存参数、技能正文、凭据、原始结果或交互 `requestState`。原结果只在有界进程内缓存，重启或淘汰后可能 `resultAvailable: false`。

已登记同 `callId` 不重复派发，内容/上下文冲突报错；重启把 queued / running 标为 `outcome_unknown`。超时、取消或关闭请求不证明实际操作停止，晚到确认与原操作核对要分别处理；先查询原调用，不换 ID 盲目重放。不把去重记录承诺成任意外部副作用“恰好一次”。

## HTTP 接口

路由实现见 [服务端应用](./apps/server/app.mjs)。

| 方法与路径                                  | 用途                                                         |
| ------------------------------------------- | ------------------------------------------------------------ |
| `GET /api/health`                           | 服务信息与当前工作根                                         |
| `GET /api/model-gateway`                    | 当前网关连接、各通道及只读能力状态；无凭据                   |
| `POST /api/model-gateway/connect`           | 显式连接并核对；仅 address、apiKey、adminKey                 |
| `POST /api/model-gateway/disconnect`        | 空 JSON 体断开、清凭据并取消旧请求                           |
| `GET /api/model-gateway/models`             | 模型入口与声明能力的白名单目录                               |
| `GET /api/model-gateway/providers`          | 独立管理身份下的供应商只读投影                               |
| `GET /api/model-gateway/groups`             | 独立管理身份下的路由组只读投影                               |
| `GET /api/model-gateway/usage?period&tz`    | 有界聚合用量，period 仅 today、7d、30d；tz 为有效 IANA 时区  |
| `GET /api/workspace`                        | 经系统桥读取工作根与登记项目                                 |
| `POST /api/projects`                        | 经系统桥创建项目，保留目录业务操作恢复                       |
| `GET /api/projects/operations/:operationId` | 查原项目创建操作                                             |
| `GET / POST /api/conversations`             | 列出 / 创建服务端会话                                        |
| `GET /api/conversations/:id`                | 获取会话及已存消息                                           |
| `POST /api/conversations/:id/messages`      | 存用户消息与存储回执                                         |
| `POST /api/conversations/import`            | 幂等迁移已确认的旧历史                                       |
| `GET /api/capabilities`                     | 桥、工具、Skill、MCP 连接与诊断；`agentLoopConnected: false` |
| `GET /api/bridges`                          | 已注册桥与实际能力                                           |
| `GET /api/skills`                           | 可见技能摘要与诊断                                           |
| `GET /api/mcp/connections`                  | 脱敏连接摘要，默认无连接                                     |
| `POST /api/tool-calls`                      | 调用已注册 builtin / MCP                                     |
| `GET /api/tool-calls/:callId`               | 原调用状态及尚缓存的结果                                     |
| `POST /api/tool-calls/:callId/cancel`       | 请求停止原调用，不等于确认停止                               |

能力/技能查询及工具调用查询可带 `?conversationId=...`，默认根会话 `root-first-chat`。调用请求显式携带 `conversationId`；取消的 JSON 体也显式携带。变更接口要求 JSON、`X-M-Aigent: 1`，浏览器 Origin 须同源，没有任意 shell 或任意文件读写接口。

以下只读平台调用示例会经过工具 runtime 与系统桥；它不启动模型循环：

```sh
curl -s http://127.0.0.1:4173/api/capabilities
curl -s http://127.0.0.1:4173/api/tool-calls \
  -H 'Content-Type: application/json' -H 'X-M-Aigent: 1' \
  -d '{"callId":"inspect-system-001","conversationId":"root-first-chat","tool":{"kind":"builtin","toolId":"system.describe"},"arguments":{}}'
curl -s 'http://127.0.0.1:4173/api/tool-calls/inspect-system-001?conversationId=root-first-chat'
```

MCP 引用使用 `{ "kind": "mcp", "connectionId": "已连接ID", "remoteName": "服务端原名" }`，当前不接受 http / script 工具引用。更完整契约与边界见 [工具与技能契约](./工具与技能契约.md)。

## 尚未接入与保持原型的部分

- Magpie 精简管理门面的配置写入、正式 GUI 管理身份、经默认网关的模型推理、Agent 工具 loop、任务决策与子代理协助；模型目录和用量已可只读接入，聊天仍不自动执行任务。网关模型/账号池路由沿用 Magpie，不另建第二层。
- 工具页面仍为 MCP / HTTP API / 脚本 / 内置的本地配置示例，尚未绑定本轮后端目录/调用 API。
- 状态页任务 / 授权 / 设备 / 记忆仍有示例或本地偏好，不代表系统授权、预算或设备真实上线。
- HTTP 通用执行、脚本/程序执行、Rust 独立桥、浏览器与手机设备桥、多 OS 验证。
- SSE / WebSocket、远程认证、多用户、Android 后台常驻、APK 与桌面壳。

## 浏览器与行为验证

[Playwright 配置](./playwright.config.ts)包含桌面 1440×1000 与手机 390×844 场景，使用独立临时目录及 `4181` 测试服务，不将测试项目写入用户工作根。

```sh
npx playwright install chromium
npm run build
npm run test:e2e
```

可通过 `CHROMIUM_EXECUTABLE` 指向已有浏览器。历史容器曾在 Chromium 首次建页时出现 `SIGTRAP`；当前是否通过真实像素验证、DOM/Lightpanda 行为及本轮各组测试结果，以 [验证记录](./验证记录.md) 为准。具体通过、失败与未验边界单独记录，不以测试源码、构建或截图代替完整功能验收。

## 结构

```text
apps/
  core/                         模型无关能力基础设施
    capability-service.mjs      默认桥、builtin、Skill、MCP 与 journal 装配
    bridges.mjs                 统一系统桥目录、指令与结果校验
    local-system-bridge.mjs     Node in-process 首桥，委托目录适配器
    tool-runtime.mjs            注册、分发、调用/查询/取消和有界结果缓存
    skills.mjs                  显式 roots、标准正文与文本资源读取
    mcp-client.mjs              官方 SDK Client 与连接生命周期
    tool-journal.mjs            SQLite 元数据、去重与重启状态
  server/
    server.mjs                  Node 入口与退出收尾
    app.mjs                     页面与同源 API
    local-directory-adapter.mjs 真实目录与项目操作恢复
    chat-store.mjs              SQLite 会话、消息与迁移
    magpie-adapter.mjs          分身份、有界、仅内存凭据的网关只读适配
  shared/                       项目名称规则与会话契约
  web/                          已认可 React / TypeScript UI
    src/conversation-runtime.ts 会话 API、旧历史迁移与快照合并
    src/gateway-runtime.ts      Magpie 同源客户端与白名单 DTO
    src/store.ts                浏览器缓存、偏好与旧版备份
    dist/                       npm run build 产物
skills/                         默认 bundled skills
.data/                          默认服务数据，不打入源码包
tests/                          领域、UI、目录/会话、核心契约与浏览器场景
```

Node.js 的可移植性不等于多系统桥、原生设备或完整 Agent 已完成；后续按实际能力与验证证据逐步扩展。
