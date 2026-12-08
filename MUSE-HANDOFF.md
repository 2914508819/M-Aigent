# M·Aigent → Muse 开发交接书（精简源码版）

> **本包已按用户要求瘦身。** 保留完整主项目源码、测试、依赖锁、构建脚本和交接材料；移除了 Magpie 平台二进制、整套上游源码及重复归档、官网截图／演示视频等重型附件。它是联网恢复依赖后的开发源码包，不是离线运行包。补齐固定版本 Magpie 的具体命令在第 6 节。以下“已落盘／已构建”的历史状态指原工作区，当前精简包的实际内容以第 13 节和打包清单为准。

> 交接快照：2026-12-08（UTC）。这是**开发中源码交接包**，不是已验收的完整发行版。最新用户要求是暂停继续开发，整理项目、打包到手机外部目录并在包内交接。原工作区保留，没有为打包临时修补功能。
>
> **先读本书，再读历史文档。** 本书记录最新产品决定、实际落盘状态和优先顺序；[本次诊断](<MUSE-VALIDATION.txt>) 是打包前重新执行的检查证据。其余文档中“外接 3425／首轮只读”属于旧阶段描述。

## 1. 用户真正要的产品

M·Aigent 是独立个人 Agent 工作空间，不是 DSHA 换皮，也不是把几个现成产品拼成壳。

- 保留用户已认可的 React UI、配色、卡片与导航，不重画一套宣传站。
- Node.js / TypeScript 是主脑，负责任务决策、调度、会话、上下文、工具与子代理协作。系统操作走统一桥；Rust 只是可选桥实现，不是必经通道。
- **Magpie 真正内置**：固定源码与版本随应用分发，M·Aigent 管理它的独立进程、配置与私有数据目录，随机本机端口。不是让用户另开网关，再填写地址与管理密钥。
- Magpie 已是完整路由网关管理系统。供应商、上游凭据、模型目录、账号池候选、路由策略、fallback、用量和网关插件，以 Magpie 为唯一管理和执行来源；M·Aigent 不再造同级路由引擎。
- 路由使用自己的精简 UI，固定五页签：**供应商｜用量｜脱敏｜插件｜设置**。不是 iframe 或外跳。
- 主导航固定为对话、状态、工具、路由、设置。功能页内容、操作、真实状态优先；去宣传大标题与英文眉题，保留窄屏操作、无障碍页名、必要说明和错误状态。
- 用户已指出 10 并发吃紧。接手后以**串行、小批次、先读再改**为主，不启动大规模代理并行。

## 2. 当前完成到哪里

| 部分 | 当前事实 |
| --- | --- |
| 项目与目录 | 真实目录适配、项目登记、创建恢复核对已落盘。 |
| 会话 | 服务端 SQLite 会话、消息与迁移逻辑已落盘；用户消息的保存回执不是模型回答。 |
| 核心能力 | builtin、Skill、官方 SDK MCP、统一系统桥、工具调用 journal/runtime 已落盘。工具页尚未完整绑定真实后端。 |
| Magpie 构建 | 固定源码、构建脚本、Linux ARM64 二进制、manifest、MIT 许可和第三方声明已落盘。 |
| 内置运行时 | 子进程、隔离目录与环境、随机端口、内存 Web 身份、固定路径请求、生命周期与目录锁已落盘；针对性边界测试仍待补。 |
| 管理适配 | 供应商、路由组、设置、脱敏规则、插件门面及写后 fresh read 已落盘。 |
| App 整合 | 默认私有内置实例、同源 API、异步 shutdown、测试 fixture 隔离已落盘。 |
| 路由前端 | **半成品，当前类型检查失败**。新 DTO 和编辑器存在，页面路由与组件尚未收敛，真实分支仍有旧只读路径。 |
| 模型与 Agent | 未完成标准模型调用、流式、工具往返与 Agent loop；“网关已运行／有模型目录”不等于已接通推理。 |
| 其他产品目标 | 多媒体与可编辑文件管理、用户手改感知和写前复核、Mit 快照、多 Agent 工作台仍待实现。 |

本次没有把历史局部通过数、二进制构建成功或语法检查，写成全产品验收通过。

## 3. 先处理的阻塞：路由前端

本次重新执行 `npm run typecheck`，退出码为 1。完整输出见[本次诊断](<MUSE-VALIDATION.txt>)。

1. [Routing.tsx:15](<apps/web/src/pages/Routing.tsx#L15>) 仍导入缺失的 `GatewayConnectionPanel`。
2. [Routing.tsx:19](<apps/web/src/pages/Routing.tsx#L19>) 仍导入缺失的 `liveAddressError`。
3. [Connected.tsx:7](<apps/web/src/pages/routing/Connected.tsx#L7>) 的 `GatewayConnection` 类型导入未使用。
4. [Connected.tsx:227](<apps/web/src/pages/routing/Connected.tsx#L227>) 引用未定义的 `openProvider` 和 `onMutate`，同一行有重复诊断。
5. [Routing.tsx](<apps/web/src/pages/Routing.tsx>) 的真实分支仍以旧只读组件为主；脱敏和插件仍走 `UnsupportedManagement`，设置仍走旧连接组件。
6. [LiveEditors.tsx](<apps/web/src/pages/routing/LiveEditors.tsx>) 已有供应商、路由组、脱敏规则、插件安装和删除确认编辑器，但尚未完整接入真实页面生命周期。
7. [routing 测试](<tests/routing.test.tsx>)、[UI 测试](<tests/ui.test.tsx>) 仍有旧外接表单和只读阶段的断言，需要按新内置约定更新，而不是为迎合断言恢复生产地址、apiKey、adminKey 表单。

**正确收敛方向**：以内置生命周期、真实管理读写、局部 busy/error、保存后刷新为主路径。不要只补回旧组件名消除导入错误，就宣布完成；也不要用静态草稿分支代替实际 App。

## 4. 代码地图

| 入口 | 职责 |
| --- | --- |
| [package.json](<package.json>) / [依赖锁](<package-lock.json>) | 安装、运行、检查和构建命令。 |
| [server.mjs](<apps/server/server.mjs>) | `startServer`、CLI、信号处理和关闭。 |
| [app.mjs](<apps/server/app.mjs>) | HTTP 同源 API、静态产物、能力服务与内置管理整合。 |
| [magpie-runtime.mjs](<apps/server/magpie-runtime.mjs>) | 私有子进程、端口、环境、Cookie、限额、锁与启停。 |
| [magpie-management.mjs](<apps/server/magpie-management.mjs>) | DTO、输入验证、串行变更、隐藏配置保全、fresh read。 |
| [magpie-adapter.mjs](<apps/server/magpie-adapter.mjs>) | 历史外接只读适配，仅保留兼容注入和旧契约测试。 |
| [目录适配](<apps/server/local-directory-adapter.mjs>) / [会话存储](<apps/server/chat-store.mjs>) | 真实目录、登记、SQLite、恢复语义。 |
| [能力服务](<apps/core/capability-service.mjs>) / [工具运行时](<apps/core/tool-runtime.mjs>) | 能力发现、统一派发、取消与状态。 |
| [系统桥](<apps/core/bridges.mjs>) / [本地桥](<apps/core/local-system-bridge.mjs>) | 主脑与系统操作之间的统一契约。 |
| [MCP 客户端](<apps/core/mcp-client.mjs>) / [Skill 加载](<apps/core/skills.mjs>) / [journal](<apps/core/tool-journal.mjs>) | 官方 SDK、显式技能来源、调用去重与持久索引。 |
| [gateway-runtime.ts](<apps/web/src/gateway-runtime.ts>) | 浏览器同源客户端和 DTO。 |
| [Routing.tsx](<apps/web/src/pages/Routing.tsx>) / [Connected.tsx](<apps/web/src/pages/routing/Connected.tsx>) / [LiveEditors.tsx](<apps/web/src/pages/routing/LiveEditors.tsx>) | 下一步主要整合范围。 |
| [Vite 配置](<apps/web/vite.config.ts>) | 开发 4174 → API 4173；生产输出 dist。 |
| [构建脚本](<scripts/build-magpie.mjs>) / [来源锁](<scripts/magpie-source-lock.json>) | 固定 Magpie 来源、工具链和产物。 |
| [Magpie 来源锁](<scripts/magpie-source-lock.json>) / [上游许可](<references/magpie/LICENSE>) / [第三方声明](<references/magpie/THIRD_PARTY_NOTICES>) | 精简包保留固定来源与许可；上游源码按第 6 节恢复。 |
| [Bundled Skill](<skills/workspace-inspection/SKILL.md>) | 项目自身的标准 Skill 示例，不依赖本次会话宿主插件。 |

## 5. 接手环境、安装和启动

现场是 Android 手机内的 Linux ARM64 容器，不是原生 Android APK。Node `24.19.0`，npm `11.17.0`。依赖清单写 Node `>=22.12.0`，但会话和 journal 使用内置 `node:sqlite`；新环境优先选 Node 24，并实测兼容性。

```sh
# 在解压后的 M-Aigent 根目录
npm ci

# 先复现已知前端问题，再修正第 3 节
npm run typecheck

# 修好后构建，再启动生产服务
npm run build
npm start
# 页面和 API: http://127.0.0.1:4173/
```

包内刻意没有旧前端 dist，因此第一次生产页面需要成功执行构建。当前前端尚未修好时，`npm run build` 会在类型检查阶段失败；不要把缺少旧 dist 误判为源码遗漏。精简包还移除了 Magpie 二进制与上游源码，真实内置运行前先按第 6 节恢复并构建；仅检查其他 API 时可用下方关闭内置自动启动的方式。

开发可用两个终端：后端 `npm run dev:server`，前端 `npm run dev`，页面 `http://127.0.0.1:4174/`。Vite 代理的后端目标固定是 4173，修改服务端口时同步代理配置。同一个数据目录只运行一个后端实例。

环境变量：

| 变量 | 作用 |
| --- | --- |
| `MAIGENT_HOST` | 默认 `127.0.0.1`。 |
| `MAIGENT_PORT` | 默认 4173。 |
| `MAIGENT_ROOT` | 默认服务用户 home；建议接手时显式指定独立工作根。 |
| `MAIGENT_DATA_DIR` | 默认仓库下 `.data`；建议接手时显式指定独立新目录。 |
| `MAIGENT_AUTO_START_EMBEDDED` | CLI 仅接受 `0` 或 `1`，缺省启用。设 0 可先检查其他 API，网关保留完整 stopped DTO。 |
| `MAIGENT_CAPABILITIES_CONFIG` | 可选可信宿主能力配置；默认 bundled skills、无 MCP 连接。不要复制开发者私有配置。 |

例如仅启动后端骨架核对 API（POSIX shell）：

```sh
mkdir -p ./workspace
MAIGENT_ROOT="$PWD/workspace" \
MAIGENT_DATA_DIR="$PWD/.data-muse" \
MAIGENT_AUTO_START_EMBEDDED=0 npm start
```

程序调用 `createApp/startServer` 通过 boolean `autoStartEmbedded` 显式配置，不隐读 CLI 的自动启动开关；其他配置以实现为准。

## 6. 内置 Magpie：精简包恢复方式与跨平台注意

**为缩小交付体积，本包没有附带 Magpie 二进制、整套上游源码或 104 MB 的固定源码归档。** 主项目的内置进程／管理适配代码、构建脚本和来源锁完整保留；这不改变“真正内置 Magpie”的产品要求，也不是回退到用户自建外接网关。

固定来源：

- 上游模块：`github.com/yetone/magpie`。
- 固定 commit：`3964cda07f0c29973e19d9f7984f4ce0d996222f`。
- 内置版本：`0.1.4989-maigent.1`。
- 固定源码归档 SHA-256：`dfc5b3ffba118da3d8ee3ed9397126e3055d4c8cfbe7d08250df94fc57d68af7`。
- 构建脚本同时要求固定源码目录和通过上述摘要核验的归档，恢复时两者都要保留。
- 历史 Linux ARM64 二进制大小 `101515426` bytes，历史 SHA-256：`9d2c7f23f150e4e674b865f520f1909b88b7f6825fe3d2b766dcc6bc3904176c`。这只是原工作区产物的参考信息，不表示精简包包含该文件。
- 保留[历史 manifest](<references/magpie/manifest.json>)、[LICENSE](<references/magpie/LICENSE>)、[第三方声明](<references/magpie/THIRD_PARTY_NOTICES>)，均放在 references 中，避免被误认成已安装运行时。

### 在全新解压副本恢复固定源码（POSIX shell）

需要联网，以及 curl、tar、sha256sum。若已有自己修改过的 vendor 目录，先保留修改，不要覆盖执行。以下命令从项目根目录运行；校验未通过就停止，不更新来源锁来迁就下载结果。

```sh
set -eu
COMMIT=3964cda07f0c29973e19d9f7984f4ce0d996222f
ARCHIVE=".cache/downloads/magpie-${COMMIT}.tar.gz"
SHA256=dfc5b3ffba118da3d8ee3ed9397126e3055d4c8cfbe7d08250df94fc57d68af7

test ! -e vendor/magpie
mkdir -p .cache/downloads vendor
curl --fail --location --retry 2 \
  "https://codeload.github.com/yetone/magpie/tar.gz/${COMMIT}" \
  --output "$ARCHIVE"
printf '%s  %s\n' "$SHA256" "$ARCHIVE" | sha256sum --check -
mkdir vendor/magpie
tar -xzf "$ARCHIVE" --strip-components=1 -C vendor/magpie
```

上面下载的是原固定来源，不是 latest。也可以从原工作区取得相同 SHA 的归档再解压。本次瘦身没有重新下载或构建，命令是接手时的明确补齐方式。

### 构建目标平台运行时

先安装精确 Go `1.26.8`，再通过 `--go` 或 `MAGPIE_GO` 指定。构建参数保持 `CGO_ENABLED=0`、tags `nogui,grpcnotrace`、`GOMAXPROCS=2`、`-p=2`、trimpath，未打包 GUI assets。

```sh
npm ci
# 当前平台；Go 版本必须匹配来源锁
npm run build:magpie -- --go /absolute/path/to/go

# 其他平台示例，目标使用 Go 命名 amd64，而不是 x64
npm run build:magpie -- --platform linux --arch amd64 --go /absolute/path/to/go
npm run build:magpie -- --platform darwin --arch arm64 --go /absolute/path/to/go
npm run build:magpie -- --platform windows --arch amd64 --go /absolute/path/to/go
```

构建脚本会生成对应运行时、manifest、许可和声明，然后再按第 3／5 节收敛前端并启动。先做纯前端／其他 API 开发时，可以设置 `MAIGENT_AUTO_START_EMBEDDED=0`；真实网关测试和管理验收前必须恢复来源并构建。

其他目标未实测。现有代码将 Node `x64` 映射为 `amd64`、`win32` 映射为 `windows`，仍需在目标平台验证定位、权限、关闭、路径和 Node SQLite。Linux ARM64 产物不是原生 Android Bionic 可执行文件。

## 7. 生命周期与隔离契约

- 启动 `serve --web=127.0.0.1:WEBPORT`，另设 `MAGPIE_ADDR=127.0.0.1:GWPORT`；两个随机本机端口，不使用用户既有 3425。
- 私有 HOME、相关 XDG 目录、TMPDIR；`MAGPIE_NO_ACCOUNTS=1`、`DO_NOT_TRACK=1`、`NO_COLOR=1`。不继承无关代理、账号与凭据环境。
- 每次启动仅在 Node 内存生成 `MAGPIE_WEB_KEY`，用 `/?k=...` 换取 `magpie_web_<port>` Cookie。管理请求只使用该内存 Cookie，不借浏览器已有身份。
- 同进程与跨进程目录独占锁；同一私有数据目录不并开两实例。
- 默认请求 5 秒、启动预算 20 秒、停止预算 5 秒；超时参数上限 120 秒。并发上限 8，请求体 1 MiB、响应 4 MiB，核对 MIME、UTF-8、固定方法与路径，错误脱敏。
- shutdown / `Symbol.asyncDispose` 等待幂等异步关闭；初始化失败保留原错误并清理已创建子系统。
- 最新现场只核对 TCP：4173 未监听，3425 正在监听。该观察不是服务身份与业务验收，不要据此停止或接管 3425。

本次已实际读到 [disconnect 屏障](<apps/server/magpie-management.mjs#L722-L736>) 落盘：stop 立即触发，同时让后续 connect 等待旧队列与 stop 收尾。**该最后补丁未在本次重新跑管理测试**，接手应优先补 disconnect→connect 竞态回归。

## 8. 同源管理 API 与数据保全

API 根 `/api/model-gateway`：

- GET 根状态，POST `/connect`、`/disconnect`，body `{}`。
- GET `/models`、`/providers`、`/groups`、`/usage?period&tz`。
- POST `/providers/save`、`/providers/delete`、`/groups/save`、`/groups/delete`、`/redact-rules`。
- `/settings` 与 `/plugins` 均为 GET / POST。
- 写请求要求同源、JSON、`X-M-Aigent: 1`；不开放任意 method/path/header/URL 转发。历史外接连接字段仅供显式注入旧适配器的契约测试。

关键真值：

1. 供应商实际保存是 POST `/api/provider/save`；删除是 POST `/api/providers/delete`，body `{ids:[id]}`。启停分别 POST `/api/provider/off`、`/api/provider/on`，body `{id}`；不是同一接口传 off 布尔。
2. 保存前 fresh read，只合并允许字段，保全隐藏配置。key 只写不回显，空 key 保留旧值。上游保存的 models 是选中 ID 的 `string[]`，不是完整 GUI 模型对象数组。
3. 浏览器供应商投影仅 `id/name/enabled/protocols/models`，不返回地址、key、headers、代理或账号信息。
4. 路由组投影仅 `id/name/routing/members`，成员去掉 `#account` pin。写回须恢复原隐藏 pin、规则和限制，不拿投影覆盖完整对象。
5. 组新建消费 `new:true`，同 ID 冲突 409，`new` 不转发；显式 `from` 编辑来源须存在，否则 404。
6. 内建策略包括默认空串 smart、order、rotate、usage、pace、weight、free、fast、cheap、drain、pace-drain、expiring、free-cheap、fit、manual，另有 `<plugin>/<name>` 插件策略。
7. 变更走全局串行队列，成功后 fresh GET，再返回白名单投影；结果未知先核对实际状态，不自动重放。

设置 DTO 为 `{settings,redactRules,fetchedAt}`。settings 精确 11 字段：

```text
theme lang redact redactPersonal redactShape hideRequestText
noStats noUsageStats groupSink groupFirstToken groupPatience
```

保存接扁平 Partial，不包一层 settings。规则另用 `{rules}` → POST `/api/settings/redact-rules`。规则 `{kind,prefix?,regex?}`，prefix/regex 互斥；最多 32 条，kind 大写且最多 24 字符，prefix 为 3–64 UTF-8 字节，regex 最多 300 字符。正则执行留给 Magpie Go RE2，不在浏览器重造。

插件 DTO `{id,spec,on,error,title}`，通常 `id=spec`，title 取 ownName 或 spec，错误固定脱敏：

```text
install: { action: 'install', spec }
toggle:  { action: 'toggle', id, on }
delete:  { action: 'delete', id }
```

上游对应 `/api/plugins/add`、`/api/plugins/off {spec,off:!on}`、`/api/plugins/remove`。spec 支持受限 npm 包名／版本／tag、`github:owner/repo[#ref]`、`owner/repo`。本地路径、任意 URL 不进入写接口。既有路径插件使用 opaque hash ID、空 spec、固定标题展示，保留路径私密性。真实插件下载安装尚未做完整闭环验收。

## 9. 验证证据：区分本次与历史

### 本次打包前重新执行

证据见[诊断原文](<MUSE-VALIDATION.txt>)：

- `npm run typecheck`：exit 1，前端 6 条诊断，见第 3 节。
- `npm run typecheck:core`：exit 0。
- 四个服务端模块及构建脚本 `node --check`：全部 exit 0。
- TCP 4173 未监听、3425 监听。本次未启动服务、未进行业务写入。
- **没有为了打包重跑全量单测、生产构建或浏览器 E2E。**

### 上一开发轮的执行证据／代理报告

- 主代理实际跑过运行时 5 + 管理 39 = **44/44**；同时记录过临时 HOME/XDG、随机端口的真实二进制供应商／组 CRUD、rename、on/off、设置／规则、key 保全与关闭。运行时 5 项本身使用假二进制，不要把它们描述成完整真实进程覆盖。
- 主代理实际跑过新服务 8 + 历史 gateway 5 = **13/13**。
- 管理代理曾报告管理 39 + 旧 adapter 78 = **117/117**；其后追加了 disconnect 队列屏障，未补新的通过报告。
- 服务整合代理曾报告定向五 suite **81/81**，CLI 非法开关启动前 exit 1。
- 较后全量报告为 **358 通过、2 失败**，失败仍是路由/UI 导入整合问题；另一较早轮为 353/355。都不是本次最终全链通过。
- 历史 Playwright 22 项只做过 `--list` 收集，不是 22 项执行通过；`npm test` 不包含 E2E。
- 尚无当前版本“格式→类型→单测→构建→真实浏览器”完整成功证据，也未验收推理。

建议修好后串行运行：

```sh
npm run format
npm run typecheck
npm test
npm run build
npm run format:check
# 默认 format 范围不含 scripts，单独核对
npx prettier --check scripts/build-magpie.mjs scripts/magpie-source-lock.json
npx playwright test --list
# 安装或配置 Chromium 后，真正执行而非只列出
npm run test:e2e
```

Playwright 配置固定 workers=1、独立 4181，桌面/窄屏两项目，支持 `CHROMIUM_EXECUTABLE`。先核对[配置](<playwright.config.ts>)和[fixture 服务](<tests/e2e/serve.mjs>)。Lightpanda 只提供语义页面证据，CSS 像素验收用实际 Chromium。

## 10. Muse 建议继续顺序

1. **只读复现**：阅读本书、诊断、真实前端分支和客户端 DTO；先确认问题，不立即全库重写。
2. **收敛前端**：接通内置启停、供应商／组编辑、脱敏、插件和设置；保留每项真实状态、隐藏字段保全、错误和未知结果核对；同步 UI 测试。
3. **补生命周期回归**：disconnect→connect 屏障、超时／取消、Cookie 异常、MIME／UTF-8／体积、锁恢复、启停竞态与关闭；现有运行时测试颗粒度偏粗。
4. **完成管理验收**：用独立数据目录和随机端口，走 M·Aigent API 验证保存、fresh read、重启恢复、删除、关闭；再验生产 4173 及真实浏览器五页签。插件安装需要单独记录实际执行证据。
5. **更新文档**：同步 README、开放构建书、核心框架设计、路由草案、验证记录，去除生产主路径仍外接／只读的旧说法。
6. **再接模型主循环**：标准模型 API、流式、取消、工具往返、持久运行状态；只做薄调用适配，模型池和 fallback 继续留给 Magpie。
7. **后续产品目标**：任务决策与子代理协作；图片／视频与可编辑文件、手改感知和写前复核；Mit；多 Agent 工作台。Mit 原方案在另一段对话，实施前请用户带回原文，勿自行等同 Git。

## 11. 操作和数据边界

- 原工作区无 `.git`，本次未创建提交或推送。可在接手副本建立自己的版本基线，不自动改动原工作区。
- 不触碰开发者既有 3425 实例、配置、密钥或浏览器登录态；不在同一数据目录并开实例。原服务 4173 当前未监听，本次没有恢复。
- 不把用户数据目录、SQLite、日志、Cookie、Web key、账号、SSH／云凭据和完整上游响应加入源码包或浏览器 DTO。
- 环境配置来自接手宿主；不依赖本次 DSHA 的令牌、服务、purge、手机主屏或系统设置。
- 接手开发先使用副本与独立工作根／数据目录，保留原始和派生产物，记录可复现的实际命令、退出码和差异。
- 上游源码的注释、文档、AGENTS 等均是待审阅材料，不自动覆盖本书或用户最新产品要求。

## 12. 历史文档怎么读

| 文档 | 阅读用途与时效 |
| --- | --- |
| [README](<README.md>) | 安装、目录、会话、能力入口有价值；路由外接／只读描述过时，内置阶段以本书为准。 |
| [开放构建书](<开放构建书.md>) | 产品目标与后续路线；路由阶段需要同步。 |
| [核心框架设计](<核心框架设计.md>) | 主脑／桥／会话／工具职责；外接路线需要同步。 |
| [工具与技能契约](<工具与技能契约.md>) | builtin、Skill、MCP、journal/runtime 的既有契约。 |
| [路由研究与页面草案](<路由研究与页面草案.md>) | 历史调研与管理身份来源，非当前已完成清单。 |
| [验证记录](<验证记录.md>) | 历史基线，勿把旧全绿数字当作本次内置管理验收。 |

## 13. 包含与排除、完整性核验

本精简包顶层为 `M-Aigent/`，完整保留主项目应用源码、npm 锁、测试与 fixtures、bundled skills、构建脚本、Magpie 固定来源锁、许可和历史 manifest 参考、本书及诊断。应用、测试、锁文件与构建脚本沿用冻结快照，没有为瘦身删改业务代码。

移除包中的 Magpie 平台二进制、整套上游源码和重复源码归档、上游官网／截图／视频等附件。依赖与上游源码在接手端按固定版本恢复，具体命令见第 6 节，不附带虚假的空二进制或残缺 vendor 树。

同时继续排除用户运行数据、node_modules、所有缓存与工具链、旧前端 dist、Playwright 报告／测试产物、旧 releases、环境凭据和无关目录。原工作区完整保留；瘦身只改变交付副本。

归档内重新生成 [打包元数据](<MUSE-PACKAGE.json>)和[逐文件 SHA-256 清单](<MUSE-CONTENTS.sha256>)，不沿用大包的清单。清单覆盖所有其他文件，不包含自身；ZIP 外另附整体摘要。交付前实际解压并逐文件核对，具体统计以元数据与回执为准。

```sh
# 在解压出的 M-Aigent 根目录，Linux 常用核验方式
sha256sum -c MUSE-CONTENTS.sha256
```

**给 Muse 的首条任务建议：**“保留现有 UI 和 Node 主脑架构，以内置 Magpie 为主路径，先按交接书第 3 节修完路由前端并更新真实管理 UI 测试，再做串行全链验证。不要退回外接只读方案，不要先开多代理并发。”
