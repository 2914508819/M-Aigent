# M-Aigent

M-Aigent 是一个个人 Agent 工作空间：Node.js / TypeScript 后端 + React 前端，
内嵌 [Magpie](https://github.com/yetone/magpie) 做模型与供应商管理，
自身负责会话、项目目录、工具调用基础设施与对话界面。

## 功能现状

- **对话**：服务端 SQLite 会话与消息存储；对话页可选择模型并发送消息，
  推理直连供应商的 Responses / Chat Completions 接口（不经网关代理转发），
  回复与失败信息都会保存到会话。
- **模型选择**：对话页的模型列表直接来自内嵌 Magpie 的服务接口
  （`/v1/models`），选择会被记住并随消息发送。
- **路由页**：直接全幅内嵌 Magpie 原生完整界面（同源 `/magpie/`），
  供应商、账号池、路由组、用量、插件等都在 Magpie 界面里管理。
  内嵌版禁用 Magpie 自更新（见下文「升级」），底栏不显示 Agent 入口，
  默认打开供应商页。
- **项目与目录**：真实项目目录登记与恢复核对，会话按项目组织。
- **工具基础设施**：builtin 工具、Skill 加载、官方 SDK MCP 客户端、
  统一系统桥与调用 journal（后端已接入，工具页 UI 仍在完善）。
- **设置 · 关于与更新**：显示 M-Aigent、内嵌 Magpie、Node 等版本，
  提供检查/更新 M-Aigent 与重建内嵌 Magpie 的按钮。

尚未完成：流式输出、完整的 Agent 工具循环、工具页与后端目录的完整绑定、
远程认证与多用户部署。服务默认只监听本机回环地址，请勿直接暴露到公网。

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

首次使用：在「路由」页的 Magpie 界面里添加供应商与模型，
然后回到对话页选择模型即可聊天。供应商密钥只保存在本机数据目录，
不会写入仓库。

开发模式：先 `npm start`，再另开终端 `npm run dev`，
访问 <http://127.0.0.1:4174/>（Vite 将 `/api` 代理到 4173）。

## 配置

| 环境变量                      | 默认值         | 含义                                     |
| ----------------------------- | -------------- | ---------------------------------------- |
| `MAIGENT_HOST`                | `127.0.0.1`    | 监听地址                                 |
| `MAIGENT_PORT`                | `4173`         | 页面与 API 端口                          |
| `MAIGENT_ROOT`                | 用户 home      | 默认工作根、新项目父目录                 |
| `MAIGENT_DATA_DIR`            | 仓库下 `.data` | 会话 SQLite、目录登记、内嵌 Magpie 数据  |
| `MAIGENT_CAPABILITIES_CONFIG` | 未设置         | 可信宿主能力配置 JSON（skills / MCP）    |
| `MAIGENT_MODEL`               | 未设置         | 默认模型（`provider/model`）             |

同一数据目录只供单个运行实例使用。更换工作根时请配套独立数据目录。

## 升级

- **M-Aigent**：git 克隆安装可在「设置 · 关于与更新」里检查并拉取更新，
  更新后重启服务生效；解压包安装请重新下载最新代码。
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
scripts/      内嵌 Magpie 构建脚本与固定源码锁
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
