# dsh-memory-tencentdb

把 [TencentDB Agent Memory](https://github.com/TencentCloud/TencentDB-Agent-Memory)（npm：`@tencentdb-agent-memory/memory-tencentdb`）的四层长期记忆接入 DeepSeek Harness。

> **说明**：上游 npm 包本身是 **OpenClaw 插件**（`openclaw.extensions`），不能直接装进 DSH。本包是按 DSH 插件机制重写的 **DSH 端适配层**，复用同一套记忆引擎（Memory Gateway + L0→L3 流水线 + v2 数据面 API），与上游 OpenClaw / Hermes 适配器并行，数据目录与协议完全兼容。

- 包名：`@local/memory-tencentdb`（bundle 行 id：`dsh-memory-tencentdb`）
- 安装：`dsh plugin add github:yanyifei-coder/dsh-memory-tencentdb`，或下载仓库后在 DSH **Plugins > Add plugin** 选择目录

## 架构

```
DSH Host
└─ @local/memory-tencentdb（本插件，纯 JS，无 npm 运行时依赖）
   ├─ Gateway 自动拉起  探测 /health → 没有则 spawn node 子进程运行引擎源码（可关）
   ├─ 自动捕获  agent/turn-stopping → 最近一组 user/assistant 文本 → POST /v2/conversation/add (L0)
   ├─ 自动召回  agent/pre-step      → 本轮用户输入 → POST /v2/atomic/search (L1) → 注入 <memory-recall>
   ├─ 画像注入  agent/created       → POST /v2/core/read (L3) → agent.inject()
   └─ 4 个工具  tencentdb_memory_search / tencentdb_conversation_search /
                tencentdb_memory_save / tencentdb_persona
        │  HTTP：Authorization: Bearer <apiKey> + x-tdai-service-id: <serviceId>
        ▼
TencentDB Agent Memory Gateway（Node sidecar，默认 127.0.0.1:8420）
└─ L0 原始对话 → L1 原子记忆 → L2 场景块 → L3 用户画像
   （SQLite + sqlite-vec；L1–L3 抽取需要 OpenAI 兼容 LLM）
```

上游 OpenClaw 插件与 Hermes 适配器（`hermes-plugin/memory/memory_tencentdb`）同样是 Gateway 的客户端；DSH 插件是第三个客户端，并且自带 supervisor（与 Hermes 适配器的 GatewaySupervisor 同模式）。

## Gateway 自动拉起

插件默认（`autoStartGateway: true`）在启动时自动管理 Gateway，无需手工启动服务：

1. 先探测 `endpoint` 的 `/health` —— 已有实例（手动启动的、上次拉起仍存活的、Docker 里的）直接复用，绝不重复拉起；
2. 没有则在**引擎源码查找链**里定位上游包：`config.gatewayEntry` → profile 的 node_modules → 插件目录逐级向上的 node_modules → `~/.memory-tencentdb` 等约定目录；
3. 把引擎源码准备到运行时目录（Node 拒绝剥离 node_modules 下 `.ts` 的类型，所以复制出来并把相对导入 `.js` 后缀改写为 `.ts`，源包版本变化时自动重建）；
4. spawn `node --experimental-transform-types gateway/server.ts`（Node 24 原生 TS 类型剥离，无 esbuild/tsx 子进程），轮询健康（默认最长 20s）；
5. 插件卸载时只停掉**自己拉起**的子进程。

LL1–L3 抽取的 LLM 通过 config 的 `llmApiKey` / `llmBaseUrl` / `llmModel` 注入子进程（留空则继承宿主环境变量 `TDAI_LLM_*`）；`dataDir` 可自定义记忆数据目录（默认 `~/.memory-tencentdb/memory-tdai`，与上游部署共享）。

**引擎依赖的一次性安装**（插件本身零依赖，Gateway 引擎的依赖需要存在于查找链中的某个 node_modules）：

```powershell
npm install --prefix <插件目录的任一上级目录> @tencentdb-agent-memory/memory-tencentdb@1.0.3
```

未安装时插件自动拉起会失败并给出指引（工具返回 `ok:false`，自动捕获/召回静默跳过），也可改用下面的手动模式。

## 功能

| 能力 | 触发 | 说明 |
|---|---|---|
| 自动捕获 | `agent/turn-stopping` | 每轮结束时取最近一组「真实用户输入 → 助手文本」写入 L0（`POST /v2/conversation/add`），按消息 id 去重；fire-and-forget，失败只记 debug 日志。注入的 `<memory-recall>` 上下文、reasoning、tool-call 都不会被捕获。 |
| 自动召回 | `agent/pre-step`（waterfall） | 在本轮进入模型步骤前，用最后一条用户输入查 L1（`POST /v2/atomic/search`），把命中记忆格式化为 `<memory-recall>` 用户上下文消息，插在本轮输入之前（`source.kind: memory-tencentdb`，`form: recall`）。超时/失败/空结果静默跳过，不阻塞对话。默认 2.5s 预算、5 条、2000 字符。 |
| 画像注入 | `agent/created` | 会话建立时异步读取 L3 Persona（`POST /v2/core/read`），通过 `agent.inject()` 注入；不阻塞 agent 创建；Gateway 不可用时静默跳过。 |
| 工具 | 模型调用 | 见下表 |

### 工具

| 工具 | 作用 | 请求 |
|---|---|---|
| `tencentdb_memory_search` | 检索 L1 长期记忆（事实/偏好/决策） | `POST /v2/atomic/search` |
| `tencentdb_conversation_search` | 检索 L0 原始对话 | `POST /v2/conversation/search` |
| `tencentdb_memory_save` | 显式保存一条长期记忆（默认挂到当前 DSH 会话） | `POST /v2/conversation/add` |
| `tencentdb_persona` | 读取 L3 画像 | `POST /v2/core/read` |

参数：`query`（必填）、`limit`（1–20，默认 5）；`memory_save` 接收 `content`（必填）、`role`（`user`/`assistant`）、`session_id`（可选）。工具失败返回 `{ ok: false, error }`，不抛错、不中断回合。

## 安装

### 1. 运行 Memory Gateway

Gateway 是记忆引擎本体（L0–L3、SQLite + sqlite-vec、抽取流水线）。本插件不会自动启动它。

推荐直接用准备好的脚本（在任意目录执行，示例用 `memory-tencentdb-gateway`）：

```powershell
mkdir memory-tencentdb-gateway -Force
cd memory-tencentdb-gateway
npm install --ignore-scripts @tencentdb-agent-memory/memory-tencentdb@1.0.3
# 从本仓库下载 start-gateway.ps1 与 rewrite-imports.mjs
powershell -ExecutionPolicy Bypass -File start-gateway.ps1
# 另开终端验证
curl.exe http://127.0.0.1:8420/health
```

手动方式（等价于脚本内部步骤）：

```powershell
cd memory-tencentdb-gateway
$env:TDAI_DATA_DIR     = "$PWD\data"
$env:TDAI_GATEWAY_HOST = '127.0.0.1'
$env:TDAI_GATEWAY_PORT = '8420'
# 可选：L1/L2/L3 抽取需要 OpenAI 兼容 LLM（不配则只有 L0 写入/对话检索）
$env:TDAI_LLM_API_KEY  = 'sk-...'
$env:TDAI_LLM_BASE_URL = 'https://api.openai.com/v1'
$env:TDAI_LLM_MODEL    = 'gpt-4o'
# 首次：把 src 拷出 node_modules 并把相对导入 .js 后缀改写为 .ts
Copy-Item 'node_modules\@tencentdb-agent-memory\memory-tencentdb\src' 'gateway-src' -Recurse -Force
node rewrite-imports.mjs
# 用 Node 24+ 原生 TS 类型剥离启动（不用 tsx：esbuild 需 spawn 子进程）
node --experimental-transform-types 'gateway-src\gateway\server.ts'
```

说明：

- Node 需 ≥ 24（原生 TS 类型剥离）；上游 `engines` 要求 ≥ 22.16，tsx 方式适用 22.16+ 但在 DSH 沙箱内会 spawn EPERM。
- `npm install` 加 `--ignore-scripts`：上游 postinstall 是 OpenClaw 补丁脚本（需要 bash，且与 Gateway 无关）；核心依赖均为预编译二进制分发。
- **不要用 tsx/`node --import tsx` 跑 server.ts**：tsx 依赖 esbuild，esbuild 启动要 spawn 子进程（stdio 管道），在 DSH 的 Windows 沙箱里是 spawn EPERM。本目录的 `compile-gateway.mjs`（sucrase/esbuild-wasm 实验脚本）已不再需要，可忽略。
- standalone 模式默认不校验 Bearer（插件默认 `apiKey: 'local'` 即可）。若 Gateway 设置了 `TDAI_GATEWAY_API_KEY`，需把插件 `config.apiKey` 改成同一个值。
- 未配置 `TDAI_LLM_*` 时 Gateway 仍可启动（`/health` 里 `embeddingService: false`），L1–L3 抽取为空；L0 写入与 `/v2/conversation/*` 仍可用。
- 也可用 Docker（如 `agentmemory/hermes-memory:1.0.0-beta`，容器内 8420 端口）或远端部署；把插件 `config.endpoint` 指向可达地址即可（注意端口映射）。
- 数据目录由 `TDAI_DATA_DIR` 决定；默认 `~/.memory-tencentdb/memory-tdai`。

### 2. 安装插件 bundle

- 方式 A：`plugin_manager` `action: install_bundle`，`target:` 指向本仓库的本地克隆目录
- 方式 B：Plugins > Add plugin，选择本仓库的本地克隆目录

### 3. 验证

- 新会话里问一句和之前相关的问题，或直接让模型调用 `tencentdb_memory_search`。
- Gateway 健康：`curl http://127.0.0.1:8420/health`。
- 首次安装后插件行 `dsh-memory-tencentdb` 应为启用状态。

> 更新插件后需重启 DSH（宿主按包名缓存已加载的模块代）。

## 配置（`cordis.patch.yml` 的 config）

| 字段 | 默认 | 说明 |
|---|---|---|
| `endpoint` | `http://127.0.0.1:8420` | Gateway 地址 |
| `apiKey` | `local` | Bearer token |
| `serviceId` | `default` | `x-tdai-service-id` 请求头 |
| `autoCapture` | `true` | 自动写入 L0 |
| `autoRecall` | `true` | pre-step 自动检索并注入 L1 |
| `injectPersona` | `true` | 会话建立时注入 L3 |
| `recallLimit` | `5` | 召回条数（1–20） |
| `recallMaxChars` | `2000` | 召回注入字符预算 |
| `recallTimeoutMs` | `2500` | 召回超时（100–30000） |
| `requestTimeoutMs` | `8000` | 工具请求超时 |
| `captureMaxChars` | `4000` | 单条 L0 消息最大字符 |
| `sessionPrefix` | `dsh` | L0 会话 id 前缀 |
| `autoStartGateway` | `true` | 自动拉起/复用 Gateway 子进程 |
| `gatewayStartTimeoutMs` | `20000` | 拉起后健康等待上限 |
| `gatewayEntry` | （空） | 显式指定引擎 server.ts 路径（覆盖查找链） |
| `nodePath` | （空） | 显式 node 可执行文件（默认取 PATH 里的 node） |
| `dataDir` | （空） | 记忆数据目录（默认 `~/.memory-tencentdb/memory-tdai`） |
| `llmApiKey` | （空） | 注入子进程的 `TDAI_LLM_API_KEY`（明文存于 profile patch，介意可用宿主环境变量） |
| `llmBaseUrl` | （空） | 注入子进程的 `TDAI_LLM_BASE_URL` |
| `llmModel` | （空） | 注入子进程的 `TDAI_LLM_MODEL` |

## 验证记录

- `node --check`：`index.js` / `lib/client.js` / `lib/turns.js` / `lib/tools.js` / `test/smoke.mjs` 全部通过。
- `node test/smoke.mjs`：61 项检查通过（mock Gateway，覆盖 4 个工具、自动召回注入、自动捕获与去重、画像注入、Gateway 不可达/HTTP 错误/信封错误路径、纯函数边界）。
- 真实 Gateway 端到端：见下方“实测结果”。
- DSH profile 安装与工具可见性：见下方“实测结果”。

### 实测结果

- **bundle 安装**：`plugin_manager install_bundle` → `application: applied`（2026-12-15，Windows / Desktop 档案）。
- **工具注册**：`cordis_inspect_query` `Tool.listTools` 里确认 4 个工具（`tencentdb_memory_search` / `tencentdb_conversation_search` / `tencentdb_memory_save` / `tencentdb_persona`）已进入模型工具表。
- **Gateway**：`npm install --ignore-scripts @tencentdb-agent-memory/memory-tencentdb@1.0.3` + `start-gateway.ps1`（Node 24 原生 TS 类型剥离）→ `GET /health` 返回 `{"status":"ok","version":"0.1.0","vectorStore":true,"embeddingService":false}`。
- **v2 API 端到端**（Node fetch，与插件同路径）：
  - `POST /v2/conversation/add`（session `dsh-e2e-utf8`）→ `accepted_ids` 返回；
  - 中文内容往返无损：写入「我喜欢用 TypeScript 写工具脚本，偏好简洁回答」→ `POST /v2/conversation/search` 命中并原样返回；
  - `POST /v2/atomic/search` → `{"items":[]}`（未配 LLM，L1 为空，符合预期）；
  - `POST /v2/core/read` → `content: null`（无 persona，符合预期）。
- **待验证**：自动召回注入与自动捕获的宿主内真实触发（需要 Gateway 配置 LLM 后产生 L1 才有可召回内容；L0 捕获与画像注入代码路径已由 mock 冒烟测试覆盖）。渲染后的插件行图标与详情页尚未用浏览器核对。

## 已知限制

- 不自动启动 Gateway（避免在 DSH Host 进程内加载原生模块 / LLM 重依赖）；Gateway 未运行时自动行为静默跳过、工具返回 `ok:false`。
- 自动召回只走 L1 `atomic/search`；未调用上游 v1 `/recall`（返回预格式化文本），也未做短期上下文压缩（offload / Mermaid canvas）。
- 未暴露 L2 场景读写、L1 更新/删除（上游 SDK 有，本插件 v1 范围未提供工具）。
- 召回是否命中取决于 Gateway 是否已抽取 L1：默认每 N 轮触发 L1 抽取（上游 `pipeline.everyNConversations=5`），刚说的事实可能要过几轮才被召回。
- DSH 会话 id 会清洗为 `[A-Za-z0-9._-]` 并截断到 120 字符后作为 L0 会话 id（`dsh-<sessionId>`）。
- 多个 DSH 进程共享同一 Gateway 时共享同一份记忆。

## 上游参考

- 仓库：https://github.com/TencentCloud/TencentDB-Agent-Memory
- npm 包：https://www.npmjs.com/package/@tencentdb-agent-memory/memory-tencentdb
- TS SDK：https://www.npmjs.com/package/@tencentdb-agent-memory/memory-sdk-ts

## License

本插件 MIT。TencentDB Agent Memory 为腾讯 MIT 开源项目；记忆引擎与 Gateway 版权归上游。
