# M-Aigent 工具 / 插件开发契约

契约版本：**1**（2026-12-11，v0.2.6.0 起）
适用范围：自带工具（builtin）、桥能力（bridge）、MCP 工具、技能（skill）四类扩展。

## 0. 为什么是工具，不是二进制

Android 上 SELinux W^X 禁止执行 App 数据目录里的文件（`untrusted_app` 对
`app_data_file` 无 `execute`，与 `noexec` 挂载无关，`chmod` 无效），toybox
又没有 curl/jq/python/sqlite。结论：**能力注册成工具、在内嵌 Node 进程内
执行**，不往 APK 塞 `lib*.so` 二进制。好处：权限档位、审批卡、工具日志、
开关全部复用现有机制；坏处：工具代码与服务同进程，必须守本契约的上限与
隔离要求。

## 1. 工具定义（builtin）

一个工具就是一个定义对象，经 `ToolRuntime.registerBuiltin(definition)` 注册
（`apps/core/tool-runtime.mjs`）。字段：

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | 稳定标识，点分小写，如 `http.fetch`。**发布后不改名**，改名=新工具。 |
| `name` | 是 | 模型可见名，下划线，如 `http_fetch`。全局唯一。 |
| `description` | 是 | 给模型看的用途说明，写清输入、输出、限制。 |
| `inputSchema` | 是 | JSON Schema（2020-12），`additionalProperties: false`，每个参数设上限（maxLength/maximum/maxItems）。 |
| `outputSchema` | 建议 | 至少 `{ type: 'object' }`；返回值必须是普通 JSON（无函数/BigInt/Buffer）。 |
| `risk` | 是 | `read` / `write` / `execute`，驱动权限档位（见 §3）。 |
| `sideEffects` | 是 | `none` / `write` / `execute` / `idempotent` / `unknown`，驱动失败时记 `failed` 还是 `outcome_unknown`。 |
| `requiresApproval` | 否 | `true` 时即使 read 也走审批卡。 |
| `timeoutMs` | 否 | 工具自带超时上限提示；运行时硬上限 120s。 |
| `defaultEnabled` | 否 | 工具页默认开关，缺省开。 |
| `group` | 否 | `bridge` 等分组，未配置时工具页显示不可用原因。 |
| `execute(args, context)` | 是 | 执行入口，返回 JSON 对象或抛 `AppError`。 |

`context` 由宿主注入，模型不可伪造：`{ projectId, conversationId, callId,
signal, timeoutMs }`。项目目录只能经宿主的 `resolveProjectDirectory(projectId)`
解析，模型只给相对路径。

## 2. 注册

- 自带工具按域分文件放 `apps/core/*-tools.mjs`，导出
  `xxxToolDefinitions(resolveProjectDirectory) -> definition[]`，在
  `apps/core/capability-service.mjs` 里统一 `registerBuiltin`。
- `id` 或 `name` 重复注册直接抛 `TOOL_CONFLICT`，不允许覆盖。
- 注册返回注销函数；注销后在途调用在分发前被拒（`TOOL_NOT_FOUND`）。
- 工具页、设置开关、模型工具表都从同一注册表生成，不另维护名单。

## 3. 权限档位

`risk` 与用户权限模式的映射（`apps/server/agent-loop.mjs` 后端强制）：

| risk | 仅可查看 | 工作区内修改 | Auto review | 完全权限 |
|---|---|---|---|---|
| `read` | 允许 | 允许 | 允许 | 允许 |
| `write` | 拒绝 | 允许 | 审批卡 | 允许 |
| `execute` | 拒绝 | 审批卡 | 审批卡 | 允许 |

- 定时任务/子代理无人值守时，需要审批的工具自动拒绝并说明，不静默执行。
- 一个工具只能有一个 risk：读写拆成两个工具（如 `sqlite_query` read /
  `sqlite_exec` write、`http_fetch` read / `http_request` write），不做
  「参数决定风险」。
- 工具开关（工具页）独立于权限档位：关掉的工具模型看不见。

## 4. 执行约束（红线）

1. **路径封闭**：文件类工具只接受项目目录内相对路径，词法 `../` 拒绝 +
   realpath 防符号链接逃逸；写目标是符号链接直接拒。复用
   `workspace-tools.mjs` 导出的 `projectRoot / lexicalTarget /
   existingTarget / displayPath`，不要自己拼路径。
2. **上限齐全**：输入大小、输出大小、超时、条数都要有硬上限并写进
   schema 与 description。参考值：响应 256KB（最大 1MB）、下载 10MB、
   脚本 60s/64MB worker、SQL 结果 500 行。
3. **可取消**：长操作监听 `context.signal`，取消后真的停（终止 worker /
   中止 fetch / 杀进程组），不留孤儿。
4. **错误诚实**：已知无副作用的失败抛
   `knownToolError(status, code, message)`（`details.knownFailure`），
   运行时记 `failed`；可能已产生副作用的失败不要标，记
   `outcome_unknown` 且不自动重放。错误码大写下划线，消息给人看、说明
   下一步。
5. **不碰密钥**：工具不读、不回显 token/密码类配置；HTTP 工具剥
   `cookie` 请求头与 `set-cookie` 响应头，本机/内网地址一律拒绝（防
   SSRF 打桥与本地服务），重定向逐跳复检。
6. **隔离执行**：跑任意代码必须进 worker/子进程并设资源上限
   （`script_run`：worker_threads + vm，无 require/process/fs/网络，
   codeGeneration 关闭；编码 API 在 context 内实现，不注入宿主对象；
   文件只经 readFiles/writeFiles + emit 窄通道，宿主侧校验落盘）。
   注意 vm 不是安全沙箱，真正的边界是审批档位；
   文档与 description 不得宣称「沙箱安全」。
7. **不放宽系统安全**：不改 SELinux、不请求多余 Android 权限、不把
   任意用户内容当可执行输入绕过审批。

## 5. 四类扩展的边界

| 类型 | 入口 | 适用 |
|---|---|---|
| builtin | `apps/core/*-tools.mjs` + 注册表 | 进程内能做的计算/文件/网络 |
| bridge | 自有桥协议（`own-bridge.mjs`，宿主 App 实现 `host.*`） | 手机硬件/系统能力（截屏、点击、通知） |
| MCP | 官方 SDK（`mcp-client.mjs`），原生 schema 不改形 | 外部工具服务 |
| skill | `skills/` 目录指令包，只加载文本不执行脚本 | 流程知识 |

新能力先问：进程内能做吗？能 → builtin；要手机系统 → bridge；
已有外部服务 → MCP；只是教模型怎么做 → skill。

## 6. 版本与兼容

- 契约版本写在本文件头；破坏性变更（字段语义、权限映射、错误模型）
  升契约版本并在本文注明迁移方式。
- 工具 `id`/`name` 是兼容面：不改名、不改参数语义；加可选参数可以，
  删参数/改必填要新工具或大版本。
- 应用版本三段递增（小更新 +0.0.1，大改 +0.1，段满 10 进 1；
  旧四段式 0.2.7.0 起改三段 2.7.0），
  单一版本源 `package.json`，Android `versionCode` 同步。
- 组件（Node/Magpie）版本独立；纯工具变更不升组件版本、不用重下。

## 7. 新增工具清单（checklist）

1. 定义文件 + 注册（§1、§2），risk/sideEffects 想清楚（§3）。
2. 上限、取消、路径封闭、错误码（§4）。
3. 测试 `tests/<域>-tools.test.mjs`：正常路径、拒绝路径（越界/超限/
   私网）、risk 声明。`npm test` 相关文件先跑通。
4. description 里写明限制，模型不用猜。
5. 升版本、构建、真机验收顺序写进交付说明。

## 8. 现有计算工具（v0.2.6.0）

| 工具 | risk | 等价物 | 说明 |
|---|---|---|---|
| `http_fetch` | read | `curl -sSL` | GET/HEAD，重定向链回报，JSON 自动解析 |
| `http_request` | write | `curl -X` | POST/PUT/PATCH/DELETE |
| `http_download` | write | `curl -o` | 落项目目录，sha256，上限 10MB |
| `json_query` | read | `jq` | `.a.b[0]` 路径，keys/length/type |
| `script_run` | execute | 解释器 | JS worker+vm，input/logs/return，编码 API，readFiles/writeFiles+emit 窄通道 |
| `sqlite_query` | read | `sqlite3` 只读 | SELECT/WITH/PRAGMA/EXPLAIN，readOnly 打开 |
| `sqlite_exec` | write | `sqlite3` 写 | CREATE/INSERT/UPDATE/DELETE，参数化 |

未做（需求书 P1/P2 后置项）：`git`（无二进制，待桥或纯 JS 实现评估）、
`ffmpeg`（体积大）、`ssh`（待设备互联）、长任务句柄（后台提交+轮询）、
流式大文件写入。做之前先按 §5 选型，不要直接塞二进制。
