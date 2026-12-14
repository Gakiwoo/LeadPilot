# LeadPilot 技术架构与决策记录（ADR）

> 对应 PRD v1.1 第 9 章 · 基线版本 v0.9.0 · 2026-11-09（v0.9.0：ADR-032 用户指定抓取落地；ADR-033 B8 三步管道同源与批量出信；ADR-034 B9 演示 KPI 口径与文档动态化；ADR-035 B10 AC-05 三重指纹去重；ADR-036 P3-6 客户端 store 按 slice 拆分；ADR-037 F11 模板库；ADR-038 F11 多步序列只排期不执行；ADR-031 评测口径与 v0.8.0 决策保留；CI run `42646714121` 全绿）

> **目录分层（v0.9.1 重构）**：ADR 正文记录的是做决策当时的路径，保留原样不追改（决策理由与文件位置无关）。当前实际布局见 README「工程结构」，映射如下：
> `server/{protocol,t0,ledger,eval,baseline,data-sources,release-evidence}.mjs` → `server/core/`；
> `server/{gateway,orchestrator,batch,fetch}.mjs` → `server/services/`；
> `server/store.mjs` → `server/persistence/`；
> `server/index.mjs` 的路由与鉴权拆为 `server/app.mjs` + `server/http/` + `server/routes/`，入口只保留启动引导；
> `src/tests/` → `tests/frontend/`，`server/tests/` → `tests/server/`；
> `src/{App,main}.tsx` → `src/app/`，`src/components/{Sidebar,TopBar}.tsx` → `src/components/layout/`，`src/components/ui.tsx` → `src/components/ui/index.tsx`。

## 0. 架构总览（本次交付边界）

```
┌──────────────────── 浏览器 / 未来 Tauri WebView ────────────────────┐
│ React 18 + TS + Tailwind + Zustand                                  │
│ ┌──────────────────────────────────────────────────────────────┐  │
│ │ components/  四大页面 · 详情抽屉 · 开发信编辑器                 │  │
│ ├──────────────────────────────────────────────────────────────┤  │
│ │ store/       Zustand 单一状态源（本地 / 云端运行器切换）         │  │
│ ├──────────────────────────────────────────────────────────────┤  │
│ │ domain/      ★纯函数领域层：评分 / 证据 / 状态机 / 合规         │  │
│ │              （无 React、无 IO、无随机、全部可单测）             │  │
│ ├──────────────────────────────────────────────────────────────┤  │
│ │ services/    gateway-client（真实 HTTP/SSE）+ Mock 适配器        │  │
│ │ data/        演示数据 + Repository 抽象（localStorage）          │  │
│ └──────────────────────────────────────────────────────────────┘  │
└───────┬──────────────────────────────────┬───────────────────────┘
        │ REST（探测 / 判断 / 写信 / 控制）  │ SSE（任务事件单向推送）
┌───────▼──────────────────────────────────▼───────────────────────┐
│ server/ · Node 22 原生 http，零额外依赖（127.0.0.1:5181）         │
│  index.mjs        Bearer 鉴权 · CORS 白名单 · 每分钟限流           │
│  gateway.mjs      T0/T1/T2 路由 · 降级链 · 熔断 · 缓存 · 审计      │
│                   · 模型快照锁定（E6008）                          │
│  protocol.mjs     schema / 证据 / PII / 计费 / Prompt（共享协议）   │
│  orchestrator.mjs 6 阶段任务状态机 · 游标 · 并发上限 3 · 硬超时     │
│  store.mjs        tasks/cache/audit 持久化 · 重启恢复（AC-03）     │
│  t0.mjs           T0 规则事实抽取（可核验引用，不调模型）         │
│  data-sources.mjs 6 类数据源注册表 · health · 显式 demo/blocked    │
│  eval.mjs         8 项评测 + P0 发布门禁                          │
│  ⚠ 数据源适配器 / Playwright 集群 / Gmail 仍未接入                │
└──────────────────────────────────────────────────────────────────┘
                    ▲ 单一真源：shared/model-protocol.json
```

**关键边界**：评分计算、客户库、状态、合规校验全部在客户端（PRD 5.2「采集在云端，判断与发送在本地」）。服务端只负责「取事实 + 让模型做离散判断 + 把受限输出送回来」，**客户端不信任服务端结论，会再跑一次 schema + 证据校验**，然后才交给 `buildScoreCard` 合成。合规尾巴与发送前校验始终在客户端代码里，服务端与模型都不接触发件人手机号和地址。

---

## ADR-001 · 纯 Web 基线先行，Tauri 2 外壳后置

**决策**：本次不引入 Tauri/Electron，用 Vite dev server 直接跑，目录预留 `src-tauri/` 接入点。

**理由**：
- 本次要验证的是「评分可信度」这个产品假设，不是安装包与原生能力。外壳不产生任何信息量，却会引入 Rust 工具链、WebView2 分发、签名与自动更新的调试成本。
- PRD 9.2 推荐 Tauri 2 的三条理由（15MB vs 150MB、内存、DPAPI/SQLite/通知）都成立，但都属于**发布阶段**约束，不影响领域逻辑与 UI 代码的写法。
- 纯 Web 产物可以直接被 Tauri 2 作为 `frontendDist` 复用，不是返工。

**高级工程师判断（对 PRD 9.2 的补充）**：Tauri vs Electron 不该按「技术先进性」选，按团队约束选——
- 团队有 Rust 经验 / 按 10 周排期 / 安装包体积直接影响下载转化 → **Tauri 2**（同意 PRD 结论）；
- 团队无 Rust 且要求 6 周内出可用验证版本 → **Electron**，先把产品跑通再谈优化，不要为技术洁癖拖慢验证（同意 PRD 的反方意见）。

**接入点**：`src-tauri/tauri.conf.json` 指向 `dist/`，Rust 侧提供 `sqlite`、`dpapi`、`notification`、`updater` 四个 command；前端只通过 `Repository` 与 `GmailAdapter` 调用，不直接碰原生 API。

## ADR-002 · 领域层必须是纯函数

**决策**：`src/domain/` 禁止 import React、zustand、fetch、Date.now()（除状态日志）、Math.random()（除 ID）。

**理由**：PRD 6.7.2 要求「同一输入必须得到同一分数」。评分引擎一旦掺入 IO 或时间，就失去可复现性与可审计性，也无法在 CI 里跑 385 家基准集回归。

**后果**：所有模型结果以「已验证的离散枚举」形式从外部传入 `buildScoreCard(features, judgement, options)`；引擎本身不知道模型存在。前端 32 个测试里没有任何 mock server；服务端 48 个测试才负责验证网关、编排器、T0 抽取、数据源注册表、安全边界与持久化。

## ADR-003 · 不用「采样 3 次取中位数」稳定分数

**决策**：`temperature=0` + 固定 prompt/schema 版本 + 结果缓存 30 天；投票仅用于 T2 疑难样本。

**理由**：与 PRD 6.7.2 一致——成本 ×3，且中位数只压随机方差，压不住系统性偏差（例如对德国中型企业普遍高估采购意愿）。系统性偏差只能靠 385 家基准集校准。本基线把版本留痕（`model_id / model_version / prompt_version / schema_version`）写进受限输出协议，为将来做 diff 报告留了字段。

## ADR-004 · 适配器接口与真实替换点

| 接口 | 当前实现 | 真实上线替换 | 前置条件 |
|---|---|---|---|
| `DataSourceAdapter.search/detail` | `mockDataSourceAdapter`（零请求） | SerpAPI / Bing / Google CSE + Playwright 集群 + 代理池 | 数据源合同、robots 合规、同域 ≤1 req/s 限速 |
| `SSE 任务编排` | ✅ `server/orchestrator.mjs` 真实状态机 + SSE + 本地持久化（AC-03 已闭环）；本地 `createTaskRunner` 仍可切换 | 把 6 类数据源适配器接进编排器；多实例部署时把 `store.mjs` 换成 Redis/共享库 | 多实例部署、页面快照对象存储 |
| `LLMAdapter.chat` | ✅ `server/gateway.mjs` 真实调用链（Key 从环境变量读）；前端 `mockLlmAdapter` 仅作接口占位 | 补齐 DPA / ZDR、BYOK 的 DPAPI 加密、点数账本持久化 | 385 家基准集跑分后再定最终 provider 组合 |
| `T1 开发信生成` | ✅ `/v1/email/generate` 真实 T1；失败显式回退本地模板 | 加 T0 锚点抽取与 2 版差异化 Prompt | F6-2 硬约束回归集 |
| `邮箱验证器` | 演示数据里的 MX/SMTP 结果 | 自建 MX + SMTP 探测服务 | IP 信誉养护 2–3 周，禁止大规模 RCPT 爆破 |
| `GmailAdapter.createDraft` | 返回 `demo: true` 的本地草稿 ID | `users.drafts.create` + OAuth PKCE loopback | Google sensitive scope 验证（2–6 周） |
| `邮件发送 / 回复检测` | 未实现（V1） | `gmail.send` + `gmail.metadata` | CASA Tier 2（4–8 周，年费数千美元） |

**降级姿态（F0-4）**：`buildScoreCard` 的 `modelAvailable: false` 分支实现「分数变区间 + 置信度低 + 界面标注未经模型校验」；服务端无 Key 时返回 `503 E6005` 而非一段假判断；写信失败时正文为 `null` 并显式回退本地模板。三层都有单测与冒烟覆盖。

## ADR-005 · Repository 抽象保持与 SQLite 同构

**决策**：`data/repository.ts` 只暴露 `load / save / clear`，持久化的是 PRD 第 10 章 9 张表的聚合形式；Tauri 侧换成 SQLite 时仅替换该实现。

**理由**：桌面版要求「断电/崩溃后重启可续跑」（8.2），本质是持久化契约而非数据库选型。把契约收在一个 40 行的接口里，比在 20 个组件里散落 localStorage 调用安全得多。

**已知限制**：localStorage 有容量上限，`save` 已在配额超限时降级为「剥离 sourceTexts/evidence 再存」，并在再次失败时静默放弃——不伪造保存成功。桌面版不做此妥协。

**索引建议（PRD 10 章）**：`company(domain)` 唯一索引去重、`company(total_score DESC, can_send DESC)` 支撑默认排序、`company(status)` / `company(country)` 支撑筛选；1 万客户规模无需引入额外数据库。

## ADR-006 · 合规规则放在 domain 层，UI 无权绕过

**决策**：退订全局黑名单、退订尾巴注入、字数/禁词校验、G1–G4 闸门、`BATCH_DIRECT_SEND_ENABLED = false` 全部在 `domain/compliance.ts`，UI 只消费结果。

**理由**：PRD 11.2 明确「写进代码，不靠自觉」。如果规则放在按钮的 `disabled` 条件里，任何一次新页面开发都可能漏掉；放在纯函数里则可以被 8 个单测锁死，且未来任何发送入口都必须调用 `checkSendGates`。

**数据最小化**：`minimizeForModel(features, profile)` 从协议层剔除邮箱 / 电话 / 联系人姓名 / 邮件正文 / Gmail 凭据。真实接入后，网关应直接消费这个 payload，禁止业务代码自行拼装请求体。

## ADR-007 · 列表渲染策略

PRD 指定 TanStack Table + 虚拟滚动。本次基线用原生 `<table>`，并在 `CompanyList` 的行上启用 `content-visibility: auto` + `contain-intrinsic-size`，用于降低离屏行的样式与布局成本。

**注意口径**：只有客户名单（`CompanyList`）用了这套 CSS；CRM 主表（`CrmView`）目前是**全量渲染、无虚拟滚动、无分页**，1,000 行的实际表现**尚未压测**（见下方「性能基线」表中 AC-13 的 ⚠️）。不要据本条 ADR 认为「1,000 行已流畅」。

**何时升级**：出现列拖拽排序、列宽记忆、单元格编辑、分组聚合需求时（PRD F3-1 要求），换 TanStack Table + TanStack Virtual，不要继续手写。当前实现刻意没做这几项，详见 `PRD-COVERAGE.md`。

## ADR-008 · 测试顺序执行

`vite.config.ts` 设 `fileParallelism: false`，`cacheDir` 指向项目内。原因：当前 Windows 会话的 fs 代理不允许多个 Vitest worker 并发写 SSR 转换缓存（报 EPERM，且会随机漏跑一个测试文件）。改为顺序执行后 6 个文件 / 80 个测试稳定全绿、0 skipped。这是环境适配，不是产品约束；CI 环境可去掉。

**v0.3.0 补充教训**：本地全绿 ≠ 仓库可构建。首次推 GitHub 后 CI 在干净检出上报 `TS2307: Cannot find module '@/data/*'`，根因是 `.gitignore` 写了 `data/`（无前导斜杠会匹配任意层级目录），把源码 `src/data/` 一起排除，首提交漏掉 `demo-data.ts` / `repository.ts`；本地文件都在所以全部通过。改为 `/data/` 锚定仓库根并补回文件后 CI 全绿。**规则：忽略本地运行产物一律用 `/` 锚定根目录；首次接入 CI 必须做一次干净检出验证。**

## ADR-009 · 共享协议单一真源，禁止前后端各写一份枚举

**决策**：`shared/model-protocol.json` 同时被 `src/domain/llm-judgement.ts`、`src/domain/constants.ts`、`src/services/adapters.ts`、`server/protocol.mjs`、`server/gateway.mjs`、`server/eval.mjs` 读取。

**理由**：PRD 6.7.3 的 wire 字段是 `source_url / fetched_at`，而前端内部用 `sourceUrl / fetchedAt`；若靠人肉同步，必然出现「前端放行的枚举后端判越界」。首次校准就发现了 3 处漂移（证据字段名、`LLMAdapter` 缺 `embed/search/fetch`、禁词表双份）。

**后果**：`normalizeEvidence` 兼容两种命名；`validateSchema` 拒绝 `score/total_score/rating/points`；禁词与字数上限也收进 `emailPolicy`，服务端 Prompt、服务端校验、客户端校验三处共用一份。`model_version` 含 `-latest` 直接判非法（生产必须锁快照）。

## ADR-010 · 服务端网关用 Node 原生 http，不引入 Express / Redis

**决策**：`server/index.mjs` 用 `node:http` 手写路由；任务状态放进程内 `Map`，但**每个状态变更都同步写入 `Store` 接口**（见 ADR-013），缓存与审计同样落盘。

**理由**：这一阶段要验证的是**协议与降级链是否正确**，不是吞吐。零额外依赖意味着 `npm install` 后 `node server/index.mjs` 直接可跑，冒烟脚本可在任何机器复现。引入 Redis/BullMQ 只会让「E6005 是否真的没调 provider」这件事更难证明。

**边界与升级条件（v0.3.0 修订）**：单实例下 AC-03 已闭环（ADR-013）；多实例部署时 `Map` 仍是进程内状态，必须把 `Store` 换成共享 Redis / PostgreSQL，并在任务上加租约与幂等键。HTTP 层与 SSE 契约不用改。

## ADR-011 · 自由文本清洗，结构化字段硬拒

**决策**：`assertNoPii` 对结构化字段命中邮箱 / 电话 / 凭据即拒绝整个请求（400 E6004）；对 `sourceTexts` 这类官网自由文本，先用 `sanitizeContext` 替换为 `[email removed]` 再发模型，审计记 `piiRemoved` 数量。

**理由**：官网页面天然夹带 `info@company.com`，一刀切拒绝会丢掉整页事实；但请求体里出现 `contact_email` 字段说明调用方越界拼装，必须硬拦。两者处置不同，不能共用一个布尔开关。

## ADR-012 · 真实编排与真实采集必须在 UI 上分开标注

**决策**：任务配置页提供「本地演示运行器 / 云端编排器（SSE）」显式切换。云端模式的 SSE 事件是真实的，但**不写入任何客户记录**，执行页常驻紫色说明条；本地模式写入带 `demo: true` 的演示客户。

**理由**：最容易骗人的不是「纯假数据」，而是「真 SSE + 假候选域名」的混合体。编排器事件里出现 `candidate-N.demo.local` 占位域名，如果客户端顺势生成一批看起来像真的公司，用户就无法分辨哪一层是真的。

**后果**：云端模式下任务可暂停 / 续跑 / 中止、游标跨进程持久化（ADR-013），但 `companyIds` 始终为空；需要完整名单链路就切回本地运行器。切回真实数据源后，这条 UI 说明必须同步撤掉。

## ADR-013 · 持久化收在一个 Store 接口里，AC-03 单实例闭环

**决策**：新增 `server/store.mjs`，统一 `taskUpsert/taskGet/taskList/taskDelete/cacheGet/cacheSet/cacheStats/auditAppend/auditList/close` 十个方法，三种实现可替换：`sqlite`（Node 22 内置 `node:sqlite`，WAL，默认）、`json`（原子 rename 兜底）、`memory`（仅测试）。`createApp` 创建一次 store，注入 gateway 与 orchestrator。

**理由**：AC-03 要的是「杀进程后游标还在、点数不重复扣」，本质是**持久化契约**而不是数据库选型。把契约收成一个接口，编排器只管状态机，网关只管缓存，升级到共享库时两处业务代码都不用改。SQLite 三张表 `tasks/cache/audit` 足够覆盖 1 万客户规模，且零额外依赖。

**恢复语义**：`hydrate()` 把重启前 `running/queued` 的任务一律降为 `paused`（不自动续跑、不重复扣点），保留 `cursor / pointsUsed / progress`，并追加一条可核验日志；`/health.persistence` 如实报 `mode / durable / recoveredTasks`。`memory` 永远不会被说成已持久化。

**踩过的坑**：不能用 `await import('node:sqlite')` 做能力探测——Vite 的模块解析器会把 `node:` 前缀剥掉重写成 `import('sqlite')`，导致 Vitest 下探测失败、测试被 skip、`createStore()` 静默退到 JSON 兜底而与生产行为不一致。改用 `process.getBuiltinModule('node:sqlite')`（`createRequire` 兜底）这类不经过 Vite 重写的同步运行时访问；`sqliteProbeError` 一并导出便于诊断。

**升级条件**：多实例部署、任务租约与幂等键、点数账本事务化。单实例不需要 Redis。

## ADR-014 · 模型快照锁定，禁止浮动指针

**决策**：`shared/model-protocol.json` 置 `rules.requirePinnedModelVersion = true`；真实调用 = `provider API Key` **且** `LEADPILOT_MODEL_VERSION_<PROVIDER_KEY>` 指向具体快照 ID。含 `-latest` 判未锁定，返回 `E6008` 且不进入降级链；`/v1/gateway/health` 逐 provider 暴露 `pinned / modelVersion / ready`。

**理由**：PRD 6.7.2 要求「同一输入必须得到同一分数」，`temperature=0` 只能压随机方差，压不住供应商悄悄换底座。评测门禁与 30 天结果缓存都建立在「模型版本可复现」之上；浮动指针会让 385 家基准集的结论一夜作废。基线**不预置任何猜测版本号**——版本号必须由运维从 provider 官网查得后注入，宁可 E6008 降级也不猜。

**后果**：`configuredCount`（有 Key）与 `pinnedCount`（锁快照）是两个独立数字，设置页分列展示。`callOnce()` 使用 `pinnedModel` 而非协议里的默认 `model`；审计留痕 `model_version` 为具体 ID。

## ADR-015 · 服务端安全边界写进启动前置校验

**决策**：本地回环 + 未设 token 时免鉴权（`/health` 始终可探活）；一旦设置 `LEADPILOT_API_TOKEN` 或非本机监听，`/v1/*` 强制 Bearer（401 `E6009`）。CORS 按 Origin 白名单逐请求决定 `Allow-Origin`，绝不默认通配；每 IP 每分钟限流（429 `E6010` + `Retry-After`）。**非本机监听 + 无 token / CORS `*`：启动前直接 `process.exit(1)`，不静默放行。**

**理由**：`LEADPILOT_HOST=0.0.0.0` 是运维最常见的一行改动，如果服务悄悄启动成无鉴权公网端点，网关里所有 PII 与数据最小化努力都白费。把约束放在启动前置校验比放在中间件里更难被绕过。

**SSE 鉴权**：`EventSource` 不能带 Authorization，把 token 拼进 query 会泄漏到日志与浏览器历史。前端改为 `fetch` 流式读取并解析 `event/data` 帧，服务端 SSE 走同一套 `authOk()`。

**已知限制**：`VITE_LEADPILOT_TOKEN` 会暴露在浏览器 bundle，只适用于本机开发 / 可信内网；公网生产必须由同源反向代理注入凭据，前端不持有长期 token。详见 `.env.example` 注释。

## ADR-016 · T0 事实抽取必须是确定性规则层

**决策**：新增 `server/t0.mjs` 与共享协议的 `t0Extraction` 词表。输入是「调用方已经拿到的原文」（`url / text / fetched_at`），输出客户类型 / 进口信号 / 规模 / 产品词 / 负面信号 / 开发信锚点，每条事实携带 `quote / source_url / fetched_at`；未命中维度进 `noSignalFields`，绝不补零。不调用模型、不联网、不推断、不翻译、不做同义扩展。

**理由**：PRD 6.7.1 的「模型不生产事实」必须落在链路最底层。规则分的输入如果来自模型自由文本，幻觉会沿评分链一路传到综合分，且无法用 `temperature=0` 复现。T0 用确定性规则 + 逐字可核验引用，才能给 385 家基准集提供稳定输入。词表放在 `shared/model-protocol.json`，遵守 ADR-009 单一真源。

**硬约束**：`quote` 必须是清洗后原文的连续子串，产出后逐条用 `text.includes(quote)` 复核，任何一条不过直接丢弃；`no_signal` 明确注释「无记录 ≠ 没进口」，不得据此推 `no_import_evidence` 负面标记或给 0 分。输出 `extractor='rules'` 与网关 `judge()` 严格区分，禁止混称模型结果。

**接入点**：`POST /v1/t0/extract`（400 `E6004` 拦截非法来源 / PII）；`gateway.writeEmail()` 收到 `sources` 时锚点优先取 T0 quote，返回 `anchorSource='t0-rules'` 与 `t0` 元数据，**所有降级路径也如实上报**，不因 T0 成功而伪造模型正文。前端 `extractFactsWithGateway()` 提供对称入口，但当前客户端没有真实原文，不主动调用——避免制造「有原文」的假象。

**升级条件**：词表是基线定义，必须与 385 家人工标注基准集一起校准 `extraction_recall ≥ 0.70` 后冻结；真实数据源接入后再把「原文抓取」接在 T0 之前。

## ADR-017 · 数据源注册表可插拔，但绝不半接入

**决策**：新增 `server/data-sources.mjs`，注册 PRD 的 6 类源，统一 `search / healthCheck` 契约，逐源暴露 `unconfigured / not_implemented / ready / unhealthy`。编排器只消费 `health()` 与 `planBatch()`：无 ready 源 → `sourceMode='demo'` + 占位域名；**有 ready 源也返回 `sourceMode='blocked'` + 空 domains + 立即暂停任务**。异步 `collect()` 已实现且单测覆盖，但编排器当前不调用。

**理由**：最容易骗人的不是纯假数据，而是「真 SSE + 假候选域名」的混合体（ADR-012）。如果一注入实现就自动渲染出「看起来像真公司」的名单，而域名去重、T0 原文抓取、客户端写入契约都还没评审，产品最核心的可信度资产就没了。宁可显式 `blocked` 并暂停，也不产出半真半假的中间态。

**后果**：`health()` 如实报 `0/6 已接入`，`/health` 与 `/v1/gateway/health` 同步暴露，设置页与执行页逐源显示「未接入」；任务快照带 `sourceMode` 与 `dataSources`，SSE 事件同源。真实接入时必须一次性完成：6 类 adapter 实现 → 代理池与限速 → 域名去重 → T0 原文 → 客户端写入契约 → 端到端回归，然后才允许把 `blocked` 改为放行。

## ADR-018 · 依赖漏洞按暴露面分级，不盲目跨 major

**现状**：`npm audit` 报 6 项（3 moderate / 1 high / 2 critical），**全部在 dev 工具链**：`vite 5.4.21`、`vitest 2.1.9`、`esbuild`、`tinypool`、`vite-node`、`@vitest/mocker`。`npm audit fix`（不带 `--force`）实测零效果，所有修复都要求 `vite@8.3.6` / `vitest@5.1.0` 跨 major。

**决策**：不执行 `audit fix --force`。改为按暴露面收敛：
- `vite.config.ts` 的 `server` 与 `preview` 显式绑定 `127.0.0.1`（esbuild dev server 任意站点读响应、Vite optimized deps `.map` 路径穿越都要求攻击者能访问到 dev server）；
- CI 只跑 `npm ci` + 构建 + 服务端冒烟，不启动、不暴露 dev server；
- 不启用 Vitest UI server（任意文件读/执行的前提），`fileParallelism: false` 且不向 worker 传入外部可控 options（tinypool 原型污染 RCE 的前提）；
- 生产 `dist/` 是纯静态资源，不含 Vite dev server 与 Vitest，这 6 项不进入运行时产物。

**理由**：跨 3 个 major 会同时改动 Vite 插件 API、Vitest 配置格式与 TS 构建链，回归面远大于「本机开发服务器被局域网访问」这一实际风险。安全修复应先把暴露面关掉，再择期做有完整回归保障的版本升级，而不是为了把 audit 数字清零引入不可控变更。

**升级条件（单独分支，勿与功能改动混做）**：确认 `@vitejs/plugin-react` / Tailwind / PostCSS 兼容 Vite 8 → 升级 → 回归 `typecheck / test / build / smoke / verify:restart` → 人工核对前端 dev 启动与 HMR → 复核 `npm audit`。每季度或 Vite/Vitest 发布安全补丁时重跑审计。

## ADR-019 · 前端服务层单一入口，业务代码不得直连实现

**现状**：v0.4.0 之前，`useAppStore.ts` / `SettingsView.tsx` / `EmailComposer.tsx` 直接 import `@/services/gateway-client`，`CompanyList.tsx` 直连 `email-generator`，`useAppStore.ts` 直连 `task-runner`。`adapters.ts` 虽定义了 `LLMAdapter` / `DataSourceAdapter` / `GmailAdapter`，但并未成为真正的边界，替换实现要改多个组件。

**决策**：`src/services/adapters.ts` 作为唯一入口，`export *` re-export `gateway-client` / `task-runner` / `email-generator`；组件、store、`App.tsx` 一律只从 `@/services/adapters` 取能力。`scripts/check-release-gates.mjs` 静态扫描 `src/components` / `src/store` / `src/App.tsx`，发现直连具体实现的 import 即在 CI 报错。

**理由**：PRD F0-3 要求「业务代码只依赖接口」。纯靠文档约定会被下一次快速改动破坏，必须做成可执行门禁。re-export 而不是重命名包装，避免引入一层无意义的转发函数与类型漂移。

**后果**：新增服务实现时，必须在 `adapters.ts` 加一行 re-export；CI 同时断言这三个 re-export 存在。`src/services/` 内部仍可互相 import（无循环依赖），边界只约束业务侧。测试文件不在扫描范围内，允许直接测具体实现。

## ADR-020 · 385 家标注契约先落地，标注数据绝不合成

**现状**：`eval.mjs` 的八项指标与 P0 门禁已真实实现，但 `baselineManifest().status` 恒为 `NOT_LABELED`，`evaluateBaseline([])` 返回 `NO_DATA`。研发很容易为了「让 CI 变绿」生成一批合成标注。

**决策**：新增 `shared/baseline-contract.json`（字段、枚举、构成比例、双标独立性、禁用评分字段与 PII）与 `server/baseline.mjs`（json / jsonl / csv 解析 + 导入校验）。`POST /v1/eval/baseline/validate` 只校验不落库、不返回样本；`GET /v1/eval/baseline/contract` 只返回口径。仓库只保留 `scripts/fixtures/invalid-baseline-sample.json`，每条 id 带 `INVALID-FIXTURE` 前缀，专门用来证明校验器会拒绝。`npm run validate:baseline -- --self-test` 与 `npm run gate` 都会断言这个反例被拒。

**硬约束**：导入校验通过 ≠ 评测通过。响应体 `releaseEligible` 恒为 `false`；`manifest.releaseEligible` 同样恒假，直到模型预测与真实人工标注配对跑过 `/v1/eval/run` 且三项 P0 全部达标才允许改。`LEADPILOT_BASELINE_FILE` 只在显式配置时读取，不扫描目录「找」标注集。

**理由**：标注集是外部人力产物，不是代码可生产的。把契约与校验器先做出来，能让 M0 拿到标注数据时立刻可导入，同时把「用假数据凑数」这条路在 CI 里堵死。

## ADR-021 · 点数账本事务化，范围严格限定为云端任务生命周期（v0.5.0；范围已由 ADR-024 扩展）

> **v0.6.0 修订注**：本节描述的「gateway 仅审计估值」边界在 v0.6.0 已被 ADR-024 有意扩展：
> `judge / write_email` 现在也进入同一本账。本节的账务不变量（`available = granted - held - spent`、
> `idem_key` 幂等、`BEGIN IMMEDIATE`、失败不静默）全部保留，仅 `scope` 与 `auditOnlyConsumers`
> 的取值发生变化；阅读时以 ADR-024 和 `shared/model-protocol.json` 的当前值为准。

**现状**：`pointsUsed` 只在 `orchestrator.finish()` 里赋值，创建任务时 `pointsUsed: 0`；前端另有本地 `pointsBalance: 2000` 自行扣减/退还。服务端没有账本，AC-03 只保证任务游标不重复推进，不保证额度不重复冻结。

**决策**：新增 `server/ledger.mjs` 与 `store.mjs` 的 `ledger_accounts` / `ledger_entries` 表。`available = granted - held - spent` 恒等式不允许为负。四类操作全部幂等：`reserve`（创建任务前预扣）、`settle`（完成/中止按达成比例实扣并退还差额）、`release`（未启动全额退还）、`charge`（保留给未来的单次计费）。SQLite 用 `BEGIN IMMEDIATE` 包住每次写，json/memory 用同步单线程写入；`idem_key` 由 UNIQUE 索引 / 内存映射保证唯一，同 key 不同金额返回 `E4002`。预扣不足返回 `402 E4001` 且**不创建任务**，绝不「先跑起来再补扣」。

**范围边界**：账本只覆盖 `task_reserve / task_settle / task_release`。`gateway` 的 `judge` / `write_email` 审计里的 `points` 仍按 `pointCost()` 折算，是**估值**，不进账本：成功响应带 `billing: { charged:false, scope:'audit-only' }`，`/health.billing.auditOnlyConsumers` 与 `/v1/points` 同步说明，`npm run gate` 会断言 `scope` 没被悄悄扩大。把审计估值扩成真实扣费需单独评审（涉及预扣额度上界、provider 失败退款、缓存命中计费口径）。

**理由**：账本一旦被半接入，最难查的不是「少扣了」，而是「界面显示扣了、账本没扣」这类口径漂移。宁可把范围写窄并显式标注，也不做看起来全覆盖的假账。

**后果**：`scripts/verify-restart.mjs` 新增三条断言：预扣已落盘且只有一条 `reserve` 流水、跨进程 `held/available` 不变、续跑后冻结额不变。前端本地 `pointsBalance` 仍是**演示计数器**，只服务本地运行器，与服务端账本不是同一账本，文档中不得混称。

## ADR-022 · T0 → judge 事实链，规则与模型冲突由代码裁决

**现状**：v0.4.0 的 T0 抽取只服务写信锚点；`judge()` 的 `<facts>` 仍是客户端手填的规则特征，`<context>` 依赖 `sourceTexts`（无 URL / 无抓取时间）。T0 与 judge 是两条平行链路，规则事实没有成为模型判断的输入。

**决策**：`POST /v1/judge` 新增可选 `sources`（`{url,text,fetched_at}`）。传入时：
1. `extractFacts()` 先跑规则抽取；非法来源直接 `E6004`，不向任何 provider 发请求；
2. `<context>` 由 `sources` 清洗后的原文构成，保证 T0 的 `quote` 逐字可核验；
3. `buildJudgeMessages()` 注入 `<t0_facts extractor="rules">`，明确要求模型不得与规则事实矛盾、不得把 `no_signal` 维度改写成确定结论；缓存键加 `:t0:<rulesVersion>` 后缀；
4. 模型返回并通过 `validateSchema` + `verifyEvidence` 后，`reconcileWithT0()` 做代码级裁决：冲突取规则值、置信度归零、证据换成 T0 引用，`notes_for_human` 标待复议；`no_signal` 维度被模型改成确定值时回退 `no_signal` / `unknown`；
5. 所有返回路径带 `t0.used` / `t0.ok` / `t0.reconciliation`，降级时不伪造 `reconciliation`。

**边界**：调用方未提供 `sources` 时如实返回 `t0.used=false`。**前端演示数据的 `sourceTexts` 没有真实 URL 与抓取时间，绝不拿来伪造 `sources`**；「云端判断」按钮保持无事实链，设置页明确显示「已接线，但需调用方提供可核验来源」。真实数据源接入后，由采集层产出 `sources` 再打开这条链。

**理由**：PRD 6.7.1 的 T0 是「检索供事实」，不是与 T1 并行的第二套结论。规则层与模型层必须串成一条可追溯链，且冲突处理必须由代码决定（与 6.7.4 的 α 冲突纪律一致），不能让模型自己解释掉矛盾。

## ADR-023 · 并发上限由唯一启动闸门执行，FIFO 用单调序号

**现状（v0.5.0 缺陷）**：`createTask()` 在 `running >= MAX_CONCURRENT` 时把任务标为 `queued` 并 `emit('queued')`，但 `finish() / pause() / resume() / hydrate()` 后没有任何出队逻辑；`queued` 是永久态。同时 `resume()` 直接 `start()`，可绕过并发上限；排队任务在 `createdAt` 就写入 `startedMs`，排队一小时会让首个 tick 立即触发硬超时。

**决策**：
1. `start(task, opts)` 成为**唯一启动闸门**，`createTask / resume / pumpQueue` 全部经过它；`!opts.dequeued && activeCount() >= maxConcurrent` 一律转 `queued` 并返回 `false`，绝不谎报运行。
2. `pumpQueue()` 在 `finish / pause / abort(→finish)` 释放槽位时按 FIFO 补位；出队不重复预扣（预扣在 `createTask` 已完成）。
3. FIFO 用 `nextSeq()` 单调递增序号并持久化到 `serialize()`；**不用 `createdAt` / `id` 排序**——同一毫秒创建的任务 `createdAt` 相同，而 `id` 带随机后缀会打乱先后（该缺陷由新增单测直接抓出）。
4. 硬超时只统计 `elapsedMs + (now - startedMs)` 的累计运行时长；排队与暂停期间 `startedMs = null`，不消耗预算。重启后 `elapsedMs` 从落盘值恢复，原 queued 任务降为 `paused` 且不自动出队（AC-03）。
5. 前端 `hello` 事件改用快照的权威 `status`，新增 `started / queued` 事件处理；`controlCloudTask` 返回服务端 task 状态，`resumeTask` 不再把 `queued` 乐观标成 `running`。

**边界**：`maxConcurrent` 默认 3，可由 `createOrchestrator({ maxConcurrent })` 注入（仅用于确定性测试），`/health.orchestrator` 如实暴露 `running / queued / maxConcurrent / queueMode`。排队期间不产生任何采集进度，也不会写入客户记录。

**理由**：PRD 9.1 的并发上限若只在创建时检查，就是「看起来有限流、实际会卡死」。状态与真实槽位必须始终一致，且 UI 不得比服务端更乐观。

## ADR-024 · 网关调用计费闭环：一次调用一条生命周期，失败不扣点

**现状**：v0.5.0 账本只覆盖云端任务；`judge / write_email` 审计里的 `points` 是 `pointCost()` 折算估值，成功响应固定带 `billing: { charged:false, scope:'audit-only' }`。点数余额与真实模型调用脱节。

**决策**：`createApp()` 把**同一个 ledger 实例**注入 `createGateway({ store, ledger })`。计费流程：
1. 只有 `chainFor()` 确认存在可用 provider 链之后才 `reserveBilling()`；预扣额度按 `billing.gatewayBilling.reservePoints[T0/T1/T2] = 8/16/40`。无 Key / 未锁快照 / 校验拒绝 / 需同意 / 缓存命中一律不预扣，`billing.charged=false` 且带明确 `reason`。
2. 只有内容通过 `validateSchema + verifyEvidence` / `validateEmailDraft` 的成功响应才 `settleBilling()`；`billingPoints()` 对 PRD 公式结果（T1 可能是 1.6 点）向上取整为整数点，响应同时给出 `estimatedPoints` 与 `chargedPoints`，超额按预扣上限封顶并标 `capped=true`。
3. 降级链耗尽、内容被拒、抛异常一律 `releaseBilling()` 全额退还；失败尝试仍留在调用审计。异常路径也用 `try/catch` 包住，避免 `held` 点数永久冻结。
4. `requestId` 作为计费幂等键；已结算/已释放的键显式返回 `E4005`（HTTP 409），而不是靠 `reserve` 的幂等命中再跑一次 provider 并再次宣称「已扣点」。陈旧预扣超时自动回收。预扣不足返回 `E4001`（HTTP 402），且不发起任何外部请求。
5. 未注入 ledger 的独立网关（部分单测）保持 `billing.scope='audit-only'`，`gateway.health().billingMode` 如实暴露。

**边界**：`pointCost()` 保留原始小数折算作为审计估值；账本只收整数点。`byokChargesPoints=false` 但 BYOK 通道尚未接入，文档不得提前宣称支持。这是**本地测试账本**，不是支付结算系统；`releaseEligible` 与发布门禁不受计费改动影响。

**理由**：把「审计估值」升级成「真实扣点」会立刻暴露一堆边界（失败算不算钱、缓存算不算钱、重试算不算钱、小数点数怎么记）。先把这些口径写死并做成可执行断言，再谈对外计费。

## ADR-025 · 评测版本 diff 用纯函数实现，删掉「需在 CI 中生成」占位说明

**现状**：`evaluateBaseline()` 返回的 `diff` 是字符串——要么「未提供基线版本号」，要么「需在 CI 中读取历史评测归档后生成」。这是一句永远不会被执行的计划，容易被误读成「已有 diff 能力」。

**决策**：新增纯函数 `diffEvalRuns(prev, current)`（无 IO / 无时间 / 无随机 / 不改输入）与 `POST /v1/eval/diff`。逐指标比较 8 项 Eval，给出 `prevValue / currentValue / delta / prevPassed / currentPassed / measurementLost / thresholdCrossed / regression / improvement`；P0 数值下降、跨阈值转失败、已测量变未测量、上一版 `PASSED` 而本次非 `PASSED` 一律判回退。非法归档 → `400 E4006`；任一归档 `NO_DATA` → `NO_BASELINE`，`delta` 全为 `null`，不宣称「无回退」。`evaluateBaseline()` 改为返回可执行的 `diffEndpoint / diffVersion / diffNote`，源码里不得再出现「需在 CI」字符串（`npm run gate` 静态断言）。

**边界**：仓库**不内嵌任何历史评测归档**，diff 只消费调用方显式提交的两份归档；测试里构造的 archive 是纯函数输入夹具，不是 385 家人工标注集。`diffPassed=true` **不等于可发布**，`releaseEligible` 恒 `false`——标注集、双标独立、数据源沙箱与合规项是 diff 无法证明的。

**理由**：占位字符串是「文档债」里最危险的一种：它让看代码的人以为能力已在路线图上落地。宁可返回 `NO_BASELINE`，也不要一句无法执行的承诺。

## ADR-026 · CI action 升级与干净检出清单补全

**决策**：`actions/checkout@v4 → v5`、`actions/setup-node@v4 → v5`，消除 Node 20 弃用提示；`node-version: '22'` 保持不变，与 `node:sqlite` 持久化基线一致。干净检出清单补入此前漏列的 `server/gateway.mjs` / `server/orchestrator.mjs` / `src/store/useAppStore.ts` / `src/types/index.ts` 与两个关键视图组件——v0.3.0 的 `data/` 教训说明「本地全绿」不等于「仓库可构建」，清单必须覆盖所有会被 import 的关键源码。

**B3-3 修订（取代上面的「清单补全」做法）**：硬编码清单永远追不上新增文件，故改为 `npm run check:tracked`（`scripts/check-clean-checkout.mjs`）全量枚举 `src / server / shared / scripts` 下 60 个源码/配置，与 `git ls-files` 逐项对账；CI 的 `Tracked sources sanity` 直接调用该脚本。同时把 `actions/checkout` / `actions/setup-node` 从浮动 major tag 固定到不可变 commit SHA（`v5.1.0` → `fbc6f399…`，`v5.0.0` → `a0853c24…`）；启动前置安全校验补了真实子进程反例 `server/tests/startup-security.test.mjs`，`it.skipIf` 条件跳过全部消除。

**边界**：`ubuntu-latest` 的镜像迁移属于 GitHub 平台侧，不锁定镜像版本；依赖漏洞分级维持 ADR-018 结论，不在本轮跨 major 升级 Vite / Vitest。

## ADR-027 · 定位锁定「自动获客」，批量导入是投喂通道而非形态降级

**背景**：v0.6.0 后曾评估用「用户自带 CSV / 官网原文」替代数据源采购，并把产品降为「研判提效」以绕开 4 项外部依赖。用户拍板：**定位不变，目标用户为批量 SDR**。

**决策**：
- `shared/model-protocol.json` 顶层新增 `batchPipeline`，显式固化 `positioning: "auto_prospecting"`、`targetUser: "bulk_sdr"`、`stage: "internal_preview"`，并由 `npm run gate` 断言，防止后续迭代悄悄漂移到另一个产品。
- 批量 SDR 手上的展会名录 / 海关导出 / CRM 存量本来就是线索来源，**导入是标准入口，不是「替我找」的替代品**。自动化对象是「批量补全 → 批量研判 → 批量出信 → 批量触达与回写」。
- `origin` 恒为 `user_imported`；出现 `system_collected` / `auto_collected` / `scraped` / `crawled` 的行直接拒绝（400 `E4007`）。`GET /v1/import/companies` 的响应固定带「不代表系统采集结果」。
- 数据源 `0/6` 仍由 `/health.dataSources` 单独如实上报；本管道不发起任何抓取、不写 `system_collected`。

**边界**：四项外部依赖（385 家标注集、数据源合同/沙箱、OAuth + CASA Tier 2、EV 签名）从「阻塞研发」重分类为**「发布门禁」**——研发可以先跑内测拿真实反馈，但判据本身一条未撤，`releaseEligible` 恒 `false`。这是**排期口径**变化，不是定位变化，也不是「可发布」。`docs/PM-REVIEW.md` 第七节 Go / No-Go 四条判据原文保留，新增第十三节说明重分类。

## ADR-028 · 导入 ≠ 采集，导出 ≠ 发送；合规尾巴由调用方注入

**决策**：
- `server/batch.mjs` 的导入路径：CSV 引号/CRLF/BOM 解析 → 域名规范化（去 scheme / userinfo / www / 端口 / 路径 / 尾点）→ 批内与库内去重 → 逐行 `accepted/rejected/duplicates` 带 `rowIndex + reason`，单行失败不拖垮整批。缺少 `source_url + fetched_at + raw_text` 三件套的行标 `missingSource`，**不拿演示文本补齐、不进 T0 事实链**。
- 联系人邮箱 / 姓名允许本地持久化（客户库本来就存），但登记 `piiFields`，且 `stripPiiForModel()` 只输出 `domain/country/productHint/sourceMode`；`assertNoPii` 仍是发往 provider 前的硬闸门。**本地存储 ≠ 外发模型**。
- 导出选 **mbox**：零依赖、单文件、主流邮件客户端可导入，天然适合批量。响应固定带 `exportedIsNotSent: true` 与 `statusAfterExport: "drafted"`，文件头写 `X-LeadPilot-Status: drafted` / `X-LeadPilot-Origin: user_imported` / `X-LeadPilot-Note: exported-not-sent`。
- 合规闸门：D 级禁发、C 级需逐条 `confirmed`、正文走 `validateEmailDraft`（禁词/字数/占位符）、`sender` 五项身份字段齐全且 footer 必须包含 name/company/postalAddress/unsubscribe、每日草稿导出 100 封上限。**footer 由调用方在本地注入，服务端只校验存在性，不代生成、不落库**。
- 导出事件记 `event: 'exported'`，只用于日限计数，**不进入退信率分子/分母，绝不把导出量说成已发送量**。

**边界**：不调用任何邮件 API，不提供「批量直接发送」（`forbidDirectSend: true`），状态不自动置 `sent`。OAuth / CASA 仍是正式发布门禁。

## ADR-029 · 批量研判降级不进成功桶，熔断用真实事件而非估算

**决策**：
- `POST /v1/batch/judge` 对每条记录先跑 `extractFacts()`（确定性规则、不联网、不调模型），再调真实 `gateway.judge()`，`requestId = batchId:domain` 复用网关计费幂等键。
- 结果按 `succeeded / degraded / failed` 分桶；`E6005`（无 provider）/ `E6008`（未锁快照）/ `needsConsent` 一律 `degraded`，`modelJudgement` 保持 `null`，**不写回 `companies.judgement`**。T0 事实可以交付，但响应必须写明「规则事实不是模型结论」。
- 发送结果回写只放行 `sent / bounced / replied`，`unsubscribed / invalid` 需逐条 `confirmed` 且为不可逆终态；服务端白名单与前端 `AUTOMATIC_TRANSITIONS` / `AUTO_EVENT` 由 `npm run gate` 做静态一致性断言，杜绝两端漂移。
- 退信率取最近 100 条 `sent/bounced` 事件，`rate = bounced / (sent + bounced)`；**样本为 0 时返回 `null`，不伪造 0%**；`> 0.03` 置 `circuitOpen=true`，后续导出返回 423 `E4010`。

## ADR-030 · 客户库与结果事件纳入统一持久化，且不污染 AC-03

**决策**：`server/store.mjs` 三种实现（sqlite / json / memory）统一新增 `companyUpsert/companyGet/companyList/companyDelete` 与 `outcomeAppend/outcomeList`；SQLite 新增 `companies` / `outcomes` 两张表并对 `outcomes.at` 建索引。批量管道与编排器**共用同一 store / gateway / ledger**，不产生第二本账。

**边界**：`companies` 只存调用方导入的线索与研判结果；`outcomes` 只存事件元数据，不存邮件正文、不存发件人身份。AC-03 的任务游标 / 账本恢复路径不变，`npm run verify:restart` 在新增两张表后仍全链路 PASS。

---

## ADR-031 · 评测口径改为 integrity + outcome，385 标注契约降级 legacy（v0.8.0）

**背景**：用户拍板不做 385 家人工标注基准集。人工标注测的是「准确率」，没有人类真值就无法测，任何零人工方案都不能宣称 accuracy。

**决策**：
- `shared/model-protocol.json` 新增 `evalGates.integrity`（`integrity-gate-v1`）：可溯源率 ≥95%、规则遵从 100%、schema 合法率 ≥99%、证据逐字可核验率 ≥95%、拒答率 ≤5%，全部由代码计算，`minSamples=100`，无真实样本返回 `NO_DATA`。
- 新增 `evalGates.outcome`（`outcome-gate-v1`）：真实发送硬退信率 ≤3%（P0）、回复率仅观测；`minSamples=30`，样本不足标 `INSUFFICIENT`。
- 新增 `evaluateConsistency()`：同一输入两次运行结果一致率 ≥0.98，证明可复现，不做准确率推断。
- `evaluateBaseline()` 与 `shared/baseline-contract.json` 保留为 legacy（`status=legacy` / `enabled=false`），标注导入校验器与双人独立标注约束原样保留，将来真导入人工标注可直接复用。
- 新增 `releaseStatus()` 三状态：`internalPreviewReady`（integrity PASSED）、`externalValidated`（outcome PASSED）、`releaseEligible`（恒 `false`，正式发布仍需外部合规项）。三者互不等价。
- `npm run gate` 增加断言：无样本必须 `NO_DATA`、证据不足必须 `BLOCKED`、小样本不得 PASSED、退信率超限必须 BLOCKED、发布状态三分离、**产品文案不得出现准确率数字断言**（`src/` + README 静态扫描）。

**后果**：产品对外口径中「准确率 / Kappa / AUC」永久不可用；`integrity` 通过只证明没编造、没违规、可复现；`outcome` 达标只证明邮箱质量与发送合规。**本 ADR 修订 ADR-020 的验收口径**：契约保留、不再作为当前发布前置。同时修订 ADR-016 的「T0 词表须随 385 家基准集校准后冻结」：改为在用户投喂的真实原文样本上校准 `extraction_recall`，不再依赖人工标注。

## ADR-032 · 商业数据源不做采购：用户投喂 + 用户指定抓取 + 免费富化（v0.8.0 决策，v0.9.0 落地）

**背景**：用户拍板不做商业数据源采购（6 类源保持 `0/6`）。但「不做采购」不等于「继续用手填演示数据」，否则评分链永远没有真实原文。v0.9.0 已把「用户指定 URL 抓取」真正落地为代码。

**决策**：
- 唯一数据入口：用户投喂（CSV / 粘贴，`source_url + fetched_at + raw_text` 三件套已接入 T0）+ **用户指定公开页面抓取**（`server/fetch.mjs`，`user-directed-fetch-v1`）+ 免费公开富化（GLEIF LEI / Wikidata / 各国开放注册库，逐条带来源与抓取时间；富化仍是后续任务）。
- 抓取器硬约束：只抓调用方显式指定的 URL（不发现、不爬全站、不猜地址、不抓登录后内容）；robots.txt 遵从（命中 `Disallow` → `E4013`，404/410 放行，401/403 禁止）；每域 ≤1 req/s；超时 8s、响应 ≤512KB、正文 ≤20000 字；重定向最多 3 次且每次重定向都重新做 SSRF 校验；只接受 `text/html` / `application/xhtml+xml` / `text/plain`；**拒绝回环 / 私网 / link-local / 保留段地址（含 DNS 解析到私网），命中即 `E4011` 且不发起任何请求**；抓取结果经 `sanitizeContext` 去 PII 后进入 T0，并带 `source_url + fetched_at + sha256` 三件套。
- 商业 6 类源继续 `unconfigured`，`health()` 如实报 `0/6`；抓取器**单独计数**（`/v1/sources/health`、`/health.fetch`、`/health.batch.userDirectedFetch`），不并入 6 类源凑数。
- 抓取失败（robots 拒绝 / 超时 / 反爬 / 内容类型）逐行标 `missing_source` 并记录 `sourceFetchError`，**绝不生成看起来像真公司的候选**，也不拿演示文本补齐。
- 批量管道新增 `POST /v1/batch/fetch-sources`：只对已导入且缺原文的公司执行，抓取成功把原文写回 company（`sourceOrigin=user_directed_fetch`），公司 `origin` 仍是 `user_imported`。
- 合规边界：只抓用户指定 URL、不抓登录后内容、限速、原文可删除；PII 入库登记并在发模型前剥离（`stripPiiForModel` 与 `sanitizeContext` 双闸门）。

**后果**：`origin` 仍只能 `user_imported`；抓取得到的来源标 `user_directed_fetch`，**不得写成 `system_collected`**。`npm run gate` 断言：robots 遵从、限速 > 0、SSRF 命中不发起请求、批量抓取后公司 origin 不变、文档固化。合规上仍需就 robots / ToS / PIPL·GDPR 取得法律意见（保留在 `releasePolicy.remainingExternalBlockers`）。**本 ADR 修订 ADR-017 的接入路径**：不是「等 6 类 adapter」，而是「先让用户指定的真实页面进入评分链」。

---

## ADR-033 · B8 三步管道同源：批量出信走服务端客户库，草稿来源可机读（v0.9.0 增量）

**背景**：独立评估 P2-6 指出，v0.7.0 的「导入 → 研判 → 导出」三步里，前两步读服务端 `companies`，第三步却从前端演示草稿库 `useAppStore.outreach` 拼导出项。结果是：导出项可以与云端客户库无关、C 级确认按演示 `draftId` 计、批量写信没有服务端实现，所谓「自动获客管道」在数据层是断的。用户明确要求定位仍是「自动获客」、目标用户仍是批量 SDR，因此不能用「改成研判提效」绕开，必须把出信补进同一条链。

**决策**：

- 新增 `POST /v1/batch/generate-drafts`：`server/batch.mjs` 的 `generateDrafts()` 只从 `store.companyList()` 取目标，与导入 / 研判共用同一批规范化 `domain`；`requestId = batchId:domain:email` 复用网关计费幂等键。单批默认 20、上限 50；`batchSize` 非法或超限显式 `E4014`，**不静默截断**。
- **前置失败不调模型**：缺 `source_url + fetched_at + raw_text` 三件套、`contact_email` 或 `product_hint` 逐条 `failed`，`subject/body = null`、不发起任何 provider 调用。锚点取经 `sanitizeContext` 清洗的官网原文连续子串，交给 `gateway.writeEmail()` 的 T0 规则抽取二次校准。只有 `ok=true` 且正文通过 F6-2 校验才计入 `succeeded`；`E6005 / E6008` / 内容校验失败一律 `degraded`，**不伪造正文**。
- **评级随导入带**：CSV 可带 `contact_grade`（A/B/C/D），非法值整行拒绝；缺省按 C 级保守处理并标 `gradeSource=default_conservative`，导出前须逐条人工确认。`listCompanies()` 只回传 `hasContactEmail / productHint / contactGrade` 等能力标记，不回传邮箱本身。
- **草稿来源可机读**：`draftSource` 白名单 `provider / local-template / unspecified`，非法值 `E4015`（导出顶层真返回 `E4015`，不是笼统 `E4009`）。`buildMbox()` 逐封写 `X-LeadPilot-Draft-Source`；`local-template` 额外写 `X-LeadPilot-Demo: template-not-model`。
- **本地模板是显式降级入口，不是模型替身**：`buildImportedTemplateDraft()` 只在用户点击后调用，禁词表从 `shared/model-protocol.json` 单一真源构造（与服务端 `validateEmailDraft` 同源），缺主营产品返回 `null` 不编造，正文不含合规尾巴 / 发件人身份 / 占位符。跨层反例把模板正文直接喂给服务端 F6-2 校验，杜绝前后端各写一套口径。
- **前端收敛**：`BatchPipelinePanel.tsx` 不再读 `useAppStore.outreach`、不再用 `checkSendGates` 从演示库拼导出项；候选只来自 `generateDraftsBatch()` 的 `succeeded` 项或显式本地模板。换批次 / 导入 / 生成模板一律清空 C 级逐条确认，避免一次确认跨批复用。服务端 `checkExportGates` 仍是最终合规闸门（G2 抑制表 / D 级 / C 级 / footer / 日限）。
- **可观测**：`state()` 与 `/health.batch.generateDrafts`、`/v1/batch/health` 暴露端点、批量上限与白名单；`npm run gate` 新增 6 条 B8 行为级断言，把「不得退回演示草稿库」「缺前置零调用」「非法来源 E4015」变成 CI 硬约束。

**后果**：`origin` 仍只能 `user_imported`，抓取仍不等于采集；出信端点不写回客户状态、不发送任何邮件；只有 `/v1/export/eml` 才把状态置 `drafted`。本地模板草稿带 DEMO 头，不得计作模型产出或评测样本。**本 ADR 不解除任何 Go / No-Go 判据**：`releaseEligible=false`、商业源 `0/6`、`accuracyClaim=false`、integrity / outcome `NO_DATA` 全部不变；评分仍按 §17.1 的 3.7 / 5.0 口径，待后续复核。

**验证**：273 单测（B8 新增 25 个反例，含 14 家 HTTP 端到端与跨层模板校验）/ 75 门禁 / 53 冒烟 / AC-03 全绿；三处「改坏实现会红」抽样（去掉 `draftSource` 白名单、缺前置仍调 provider、超限静默截断）分别精准触发失败用例，还原后逐字节一致。

---

## ADR-034 · B9 演示 KPI 单一口径与文档数字动态化（v0.9.0 增量）

**背景**：独立评估 P2-7 指出 `OutreachView` 与 `CrmView` 各自计算「回复率 / 退信率」，两页出现 69% vs 80% 的矛盾，还把本地演示数据当作业务 KPI 与 `NO_DATA` 并存。P2-5 指出 220 个用例里 `cloud.test.mjs` 占 138，前端服务层 / 仓储层 / 组件口径没有回归锁定。P3-1 / P3-2 指出文档把「54 项自检 / 四条阻断 / CI 15 步 / 89 tracked」写死，与实跑持续漂移。P3-6（`index.mjs` 729 行、`useAppStore.ts` 671 行巨石重构）按报告明确要求**独立批次，不与修复混做**，B9 不纳入。

**决策**：

- 新增 `src/domain/metrics.ts`（纯函数、无 React / IO / 时间 / 随机）：`computeRateStats()` 用一份状态白名单与一个分母，`bounced` 计入发送尝试、`opened` 计入但不算回复；两页与「已发送记录」列表（`isSentStatus()`）全部复用，跨页口径不可能再漂移。
- `kpiDisplay(input, real)`：只有 `real.source === 'server_outcomes'` 且 `sampleSize > 0` 才显示原值；否则结果型 KPI 一律置灰显示 `—`，附「演示数据 · 非真实发送结果；真实 outcome 由服务端 `/v1/import/outcomes` 回写」。`localCounterKpi()` 保留本地计数但强制标演示。`StatTile` 新增 `demo` prop，逐卡渲染「演示」徽标并弱化色阶。两页共 9 张卡全部经 `toTileProps()` 透出，不留裸数字 KPI。
- **不引入 jsdom / testing-library**：测试环境仍是 `environment: 'node'`。P2-5 用 `vi.stubGlobal` 注入 `localStorage` / `fetch`，补 20 个行为级反例，覆盖坏 JSON / 版本不符 / 配额降级 / 双重写失败 / 服务不可达不伪造在线 / HTML 错误页降级 / E6009 指引 / 合规尾巴不代生成，以及 KPI 置灰与跨页一致性。组件渲染正确性由 5 张真实截图抽检承担，不伪装成单测。
- 文档数字改为**动态表述**：`PRD-COVERAGE.md` 明确各批次数字是历史快照、当前以命令实跑为准，门禁项数与 `BLOCKED` 条数不再写死；`ASSESSMENT-2026-11-10.md` 顶部加历史快照口径说明，并对当时即误记的三处（CI 15 步 / 89 tracked / 65 源码配置假通过）就地校正。
- 截图链可复现：`scripts/capture-screenshots.mjs` 新增 `LEADPILOT_CDP_ATTACH=1`，连接已运行的 CDP 实例而不 spawn / kill 浏览器，绕开本机 node 无法创建子进程的已知环境故障；5 张 PNG 已重生成并逐张抽检。

**后果**：界面上「演示」与「真实结果」第一次可机读区分；`releaseEligible=false`、`accuracyClaim=false`、商业源 `0/6`、integrity / outcome `NO_DATA` 全部不变。gate 新增 4 条**防回退静态护栏**（9 张 KPI 全部走统一口径、行为级测试纳入 vitest include、文档不再写死旧数字、attach 模式存在）；行为级保证由 `src/tests/b9-*.test.ts` 在 CI `Unit tests` 步骤执行，两者边界在门禁脚本注释里写明，不把静态检查冒充行为验证。

**验证**：293 单测 / 79 门禁 / 53 冒烟 / 13 证据自检 / build `358.15 kB` / `check:tracked` 82 源码·97 tracked / AC-03 全绿；三处「改坏实现会红」抽样（KPI 不置灰、退信移出分母、配额不降级）分别精准触发失败，还原后逐字节一致。

---

## ADR-035 · AC-05 三重指纹去重（B10 增量）

**背景**：AC-05 一直是 ⚠️ —— 去重只看规范化域名。真实脏数据最常见的形态恰恰是「同一家公司在不同国别后缀 / 经销域名下再次出现」（`rhein-hydraulik.de` 与 `rhein-hydraulik-gmbh.de`），只看域名必然漏。PRD 要求的是**三重指纹：域名 + 公司名归一化 + 国家**。

同时存在一个结构性问题：去重规则要在两个地方生效（服务端导入管道、客户端任务出库），两侧各写一套实现必然漂移 —— 这正是 ADR-023（共享协议单一真源）当初要防的事。

**决策**：

- 规则本身进 `shared/dedupe-contract.json`（`dedupe-fingerprint-v1`）：归一化管线步骤、法律实体后缀表、国家别名表、判重规则与 `minNameKeyLength / maxSuffixStrips` 两个阈值。两侧只实现归一化动作，不各自定义规则。
- 客户端 `src/domain/dedupe.ts`、服务端 `server/core/dedupe.mjs` 各一份等价实现（纯函数，无 IO / 随机 / 时间依赖），**用同一份跨语言夹具 `tests/fixtures/dedupe-parity.json`（16 条）对齐**：两侧测试各自比对同一夹具，等价性由传递性保证，不需要跨语言 import。夹具与契约版本号三方一致，单边改规则会两侧同时红。
- 归一化只抹「不该影响判定的差异」：NFC、小写、全角转半角、标点转空格、折叠空白、剥尾部法律后缀（可多次，如 `GmbH & Co. KG`）。**法律后缀按字符数倒序匹配**，否则中文「股份有限公司」会被「有限公司」先吃掉、留下「股份」残词。拉丁后缀要求词边界，避免 `Dallas` 被 `as` 切掉；剥完短于 `minNameKeyLength` 就停止剥离 —— 宁可少判重，也不把公司名清空成误合并。**不做音译、不做同义词表**。
- 判重顺序：域名相同 → 判重；域名不同但「公司名归一化 + 国家」相同 → 判重（`basis=name_country`）。缺公司名或缺国家 → 不参与 name_country 判重，只按域名判；三项全缺 → 记 `uncheckable` 如实上报，不静默当唯一。
- **去重只做判定、不删数据**：被判重的一律进 `duplicates`，带 `reason + basis + matchedIndex`（指回首次出现的那条），由调用方决定如何呈现。导入管道据此给出 `partial=true`，不静默丢行。
- 接线两处：`server/services/batch.mjs` 的 `validateRows(rows, { existingDomains, existingFingerprints })` 同时做批内与库内判重，`existingFingerprints()` 从 `store.companyList()` 算出（`companyName` / `name` 两种字段名都认）；`src/store/useAppStore.ts` 的 `startTask` 出库前先算库内已有指纹再过滤，并在任务日志里写明「候选 N → 跳过 M（库内已存在 X / 本批内重复 Y）」。
- `normalizeDomain` 的规范实现从 `server/services/batch.mjs` 迁到 `server/core/dedupe.mjs`，`batch.mjs` 只做转出，消除第二份实现（对外导出路径不变，既有调用方与测试不受影响）。
- 顺带修一个被新规则暴露的真实缺陷：`buildDemoCompanies` 的变体标签只有 4 个，120 档生成时第 5 个变体起标签退化成空串，公司与变体 0 同名同国 —— 三重指纹会正确地把它判成重复，导致演示候选池凭空缩水。标签扩到 8 个并加测试锁住「120 档去重后不缩水」。

**后果**：AC-05 从 ⚠️ 升 ✅（覆盖范围明确写在 `PRD-COVERAGE.md`：所有会产生客户记录的入口都经过这两个函数；真实商业源仍 0/6，接入后同样走该入口）。同行名同国的真实不同公司会被判重，代价是有意接受的 —— 因此每条判重都留 `reason`，且不同国家绝不合并。`releaseEligible=false`、`accuracyClaim=false`、商业源 `0/6` 全部不变，本轮不解除任何 Go / No-Go 判据。gate 新增 6 条静态护栏（唯一真源 / 无第二份实现 / 已接进导入管道 / 已接进任务出库 / 夹具两侧共用 / 文档口径），行为级保证由 28 个反例在 CI `Unit tests` 执行，两者边界在门禁脚本注释里写明，不把静态检查冒充行为验证。

**验证**：321 单测（新增 28）/ 85 门禁 / 冒烟 53 / build / `check:tracked` 全绿，CI `45969154967` 九步全过；三处「改坏实现会红」抽样（客户端只按域名判重、服务端库内不查指纹、后缀不按长度倒序）分别精准触发失败，还原后三个文件 SHA-256 逐一比对一致。

---

## ADR-036 · P3-6 客户端 store 按 slice 拆分（行为等价重构）

**背景**：独立评估的 P3-6 指出两处巨石：`server/index.mjs` 729 行与 `src/store/useAppStore.ts` 671 行（B10 后 719 行），并要求**独立批次，不与修复混做**。服务端那半已由目录分层批次拆成 `app.mjs` + `http/` + `routes/`；客户端 store 一直留着，成了仓库里唯一还在的巨石。

风险点不在「拆」，而在「拆的过程中顺手改语义」：store 管着扣点、状态机红线、合规闸门、撤销副作用，任何一处笔误都是资损或合规事故，而当时的测试只覆盖了 `addOutreach` 的三条终态用例。

**决策**：

- **先补特征测试，再动刀。** 顺序固定为「先绿 → 再重构 → 再绿」：先写 30 条 `tests/frontend/store-actions.test.ts`，在**未重构的代码**上跑绿，把现状逐条钉住；重构后这套断言必须一字不差通过，以此证明是行为等价重构。断言只描述「现在是什么样」，不描述「我认为应该是什么样」。
- 按域拆成 7 个 slice + 4 个支撑模块，组合根只做组装：
  - `slices/ui.ts`（视图/抽屉/筛选/选中/Toast）、`slices/task.ts`（启动与暂停继续中止，唯一扣点处）、`slices/company.ts`（状态机与撤销）、`slices/outreach.ts`（草稿队列 + G2 硬拦）、`slices/settings.ts`（设置与点数镜像）、`slices/gateway.ts`（网关探测与重新研判）、`slices/reset.ts`（演示重置，唯一跨全字段的动作）；
  - `cloud-events.ts`（SSE 事件 → 任务进度）、`persistence.ts`（节流落盘）、`runtime.ts`（运行器/定时器/SSE 游标等生命周期句柄）、`demo-bootstrap.ts` + `defaults.ts`（演示数据与初始常量）、`types.ts`（对外契约）。
- **对外形状一个字都不改**：`AppState` 仍是原来那个扁平对象，组件继续 `useAppStore((s) => s.xxx)`，`ViewKey` 等类型仍从 `useAppStore` 导出，`src/app/router.ts` 与全部业务组件零改动。
- 三条实现层面的取舍：
  - 生命周期句柄（`TaskRunner` / Timer / `cloudClose` / `cloudCursor`）**必须留在模块作用域**（`runtime.ts`），不能进 state。否则每次 `setState` 都会让 React 去 diff 一个运行器实例，持久化也会试图把它塞进 localStorage。`cloudCursor` 同时被 task slice（续跑回传）和 cloud-events（收事件更新）读写，所以只能有一份。
  - `cloud-events` 改成工厂注入 `set / get`（`createCloudEventHandler`），不再直接 `useAppStore.setState`，否则 slice 要反向 import 组合根形成循环依赖。
  - 初始数据（companies / tasks / outreach / settings）**只由 `demo-bootstrap` 提供**，slice 内不写占位值；组合根把它们放在 spread 的最后，防止被切片的默认值盖掉。
- 类型用 `Pick<AppState, ...>` 声明每个 slice 负责的字段，编译器兜住「某个动作忘了实现」与「实现了但没并回 AppState」两类漏项。
- 门禁护栏同步调整：AC-05 那条「已接进任务出库」原本按文件路径读 `useAppStore.ts`，拆分后**真的变红了**（证明断言有效），改为按 `src/store` 目录聚合扫描 —— 断言的是「这条链路接了去重」，不是「某一行必须待在某个文件里」。新增 4 条 P3-6 护栏：组合根 ≤ 80 行且不自写动作、13 个 slice/支撑文件齐备、对外契约未变、特征测试在仓库且纳入 vitest include。

**后果**：`useAppStore.ts` 从 719 行降到 55 行，最长切片 `slices/task.ts` 约 230 行。前端产物从 `365.94 kB / gzip 124.78 kB` 微增到 `366.60 kB / gzip 125.21 kB`（+0.66 kB / +0.43 kB），来自新增的模块边界与重新导出，属于可接受代价，不引入任何运行时开销。行为零变化：351 单测（含 30 条特征测试）、89 门禁、53 冒烟全绿，`releaseEligible=false`、商业源 `0/6` 等发布边界一条未动。

**验证**：三处「改坏实现会红」抽样迁移到 slice 上验证灵敏度未被稀释 —— `slices/task.ts` 去掉筛选重置、`slices/company.ts` 的 undo 不回滚黑名单、`slices/ui.ts` 切视图不清选中，各自精准触发 1 条失败，还原后三个文件 SHA-256 逐一一致。CI `45995277625` 九步全过。

**未做**：`src/components/settings/SettingsView.tsx`（419 行）等组件级拆分不在本批次内；`slices/task.ts` 仍是最长的切片，若后续继续增长可再按「本地运行器 / 云端编排」拆两片。

---

## ADR-037 · 模板库：模板只管措辞，合规尾巴与身份永远由代码注入（F11 第一步）

**背景**：`F11 模板库与多步序列`在 `PRD-COVERAGE` 里一直是 ❌，而当时 `buildImportedTemplateDraft` 是个写死的单模板 —— 用户每写一次同类邮件都要从头敲。这是当时唯一「纯本地可做、且直接面向用户」的功能缺口，不依赖任何外部 provider、OAuth 或法律意见，所以单独作为一批。

**风险不在「写模板功能」，而在「让模板有机会破坏合规」**：模板是用户可编辑的自由文本，一旦允许它自带签名块或退订语句，就会和代码注入的合规尾巴拼成双尾巴，F6-2 校验会判不合规，而用户完全不知道为什么。

**决策**：

- 域层 `src/domain/email-template.ts` 纯函数，三项职责分开：`renderTemplate`（只替换不做补全）、`materializeTemplate`（把填不上的洞变成可拦形态）、`validateTemplate`（保存闸门）。
- **变量白名单只有七个**（`company / product / anchor / senderName / senderCompany / market / advantage`）。白名单外一律报错，不静默留空 —— 留着 `{{foo}}` 进正文，用户看到的是一封带花括号的信，比报错糟得多。
- **缺值不编造**：`renderTemplate` 缺变量时保留原文并如实报 `missingVars`，与 B8「没有 productHint 就不生成模板」同一条纪律。
- **模板不得自带退订语句或发件人身份**，否则判非法。这里踩到一个真实冲突：`validateEmail.hasSenderIdentity` 用 `COMPANY_SUFFIX` 全局匹配 `Ltd/Inc/Co/GmbH`，而 `{{company}}` 填的是**客户**公司名，真实值经常就是「Rhein Hydraulik GmbH」。若把变量注入的身份也算进去，所有引用公司名的合法模板会被整片误杀。因此身份探针分两次渲染：**专有名词类变量（`company` / `senderName` / `senderCompany`）在身份检测这一轮保持占位符不替换**，能命中的就只剩「模板自己写死的签名块」。
- **缺变量的洞必须变成方括号**：`{{product}}` 逃得过 `validateEmail.hasPlaceholder`（它认的是 `[...]`），一封带花括号的信就这样混过 F7-2 闸门发出去。`materializeTemplate` 统一转成 `[待填：product]`，让那道闸门必然拦住。这条有正反两向断言锁死。
- store 侧 `slices/templates.ts`：**保存动作自己调 `validateTemplate`**，不靠 UI 层自觉 —— 再好的校验函数，只要写入口绕开它就是装饰。内置模板按 id 前缀 `tpl_builtin_` 判定，**不可覆盖、不可删除**，只能「复制为我的模板」再改（允许就地改的话，用户改坏一次就再也拿不回出厂措辞）。
- 持久化 `PersistedState.templates` 设为**可选字段、不升 version**：v1 早期快照没有它，升版本会把老用户数据整份丢弃。内置模板由 `demo-bootstrap` 永远补齐，不做「有持久化就只用持久化的」——那样用户删光自建模板时基线会连带消失。

**后果**：`F11` 从 ❌ 升到 🟡。前端产物 `366.60 → 379.70 kB`（gzip `125.21 → 130.10 kB`），主要是模板库面板与表单。单测 351 → 408（域层 40 + store 20 + 既有），门禁 89 → 97，冒烟 53/53 不变。

**验证**：两处变异抽样 —— 把 `saveTemplate` 的 `if (!checked.ok)` 短路（门禁 1 红 + store 测试 3 红）、把 `fillGaps` 退回 `{{name}}`（门禁 1 红 + 域层测试 2 红），还原后两个文件 SHA-256 逐一一致。另有一处变异验证「误杀反例」有效：把身份探针的豁免列表清空，那条「引用 {{company}} 不算写死身份」的用例立刻变红。

**未做**：多步序列（follow-up 排期 / 自动节奏）不做，所以 F11 只到 🟡 不到 ✅ —— 序列一旦要做，必须先与 F8 状态机、F7-2 闸门、G3 额度队列对齐，否则会出现「自动排期绕过人工确认」这种红线问题。

> 注（ADR-038 后续）：多步序列的 **follow-up 排期已落地**，`planFollowUp` 为纯函数、零执行能力；「自动节奏」仍按本条决策不做，F11 整体仍 🟡。本条保留当时的批次语境，当前状态以 ADR-038 为准。

---

## ADR-038 多步序列：只排期、不执行，把「自动节奏」明确排除在产品之外（F11 第二步）

**背景**：F11 在 `PRD-COVERAGE` 里长期停在 🟡，ADR-037 落完模板库后，剩下的是「多步序列」。它是当前唯一还没做、且不依赖任何外部条件（Gmail OAuth / 代码签名 / 法务意见）的功能缺口——F5、AC-08、AC-15 都卡在外部，只有这个能靠本地闭环做完。

**风险不在「写排期」，而在「让排期长出执行能力」**：一旦序列自己到点建草稿、到点改状态，就同时绕过了 F7-2 发送闸门（占位符、禁词、合规尾巴、黑名单）与 F8 状态机的不可逆终态保护。这类做法的收益是「省一次点击」，代价是「退订客户仍被自动跟进」，属于红线问题。

**决策**：
- 域层 `src/domain/follow-up.ts` 是**纯函数**：`validateSequence` 负责保存闸门，`planFollowUp` 只回答「第几步 / 最早哪天 / 用哪封模板」，`now` 由调用方传入。
- **零执行能力**：无定时器、无 `fetch`、不调 `addOutreach`、不改 `company.status`。门禁用剥掉注释后的静态扫描锁死这四条。
- **终止集合显式列出**（退订 / 无意向 / 硬退信 / 已回复 / 有意向 / 已报价 / 已成单），不做「不认识的状态就放过」；每条给不同原因，不糊一句「已终止」。
- **上限可达**：总跨度上限 90 天，必须严格小于「步数上限 3 × 单步上限 60 = 180」，否则这条校验永远触发不了（我自己第一版写成 180，正好等于最大值，是死代码，被测试当场抓出来）。
- **模板引用不静默替换**：模板被删掉后该步骤直接判非法，由用户重选，而不是悄悄换成第一封。
- **内置序列只读**：按 `seq_builtin_` 前缀拒绝覆盖与删除，只能「复制为我的序列」再改，与模板库同一纪律。
- store 侧 `slices/sequences.ts` 的 `saveSequence` **自己调校验**，不靠 UI 自觉。
- 落点两处：模板库弹窗新增「跟进序列」页签（编辑 + 排期预览），客户详情新增只读进度条（`planFollowUp` 实时推算）。只写配置不接界面等于「配了但没用」，门禁专门有一条防这个。
- 持久化 `PersistedState.sequences` 为**可选字段、不升 version**；内置序列由 `demo-bootstrap` 永远补齐。

**后果**：F11 从「模板库 ✅ / 序列 ❌」变成「两项都已落地，整体仍 🟡」——因为「自动节奏」在决策层面就不做，且产品本身不具备发送能力。前端产物 `379.70 → 394.32 kB`（gzip `130.10 → 135.01 kB`），CSS `30.67 → 31.89 kB`，主要来自序列面板与详情进度条。单测 `411 → 449`（域层 23 + store 15），门禁 `97 → 103`（新增 6 条序列护栏），行为零变化。

**验证**：两处变异抽样——把 `planFollowUp` 的终止状态判断短路（域层 2 条红）、把 `saveSequence` 的 `if (!checked.ok)` 短路（store 3 条红），还原后 38/38 复绿。另一处属于「测试抓到了实现 bug」而非变异：跨度上限写成 180 时，`expect(MAX_SEQUENCE_SPAN_DAYS).toBeLessThan(MAX_STEP_GAP_DAYS * MAX_SEQUENCE_STEPS)` 直接失败，据此把上限改成 90。

**未做**：不做自动节奏、不做定时提醒、不做「每个客户单独选序列」（需要在客户表加字段与一套选择 UI，而当前没有真实数据说明用户需要多序列并存）。序列页签目前只服务「默认第一条序列」，若后续出现多序列并存需求，再在客户表加 `sequenceId`。

---

## 性能目标对照（PRD 8.1）

| 指标 | PRD 目标 | 基线状态 |
|---|---|---|
| 首屏可交互 | ≤ 3 s | ✅ 本地构建 353.78 kB JS / gzip 119.45 kB（B3 定稿实跑 `npm run build`），冷启动远低于 3 s |
| 列表筛选响应 | ≤ 150 ms | ✅ 内存过滤 + 排序，48–168 行实测无感 |
| 详情抽屉打开 | ≤ 300 ms | ✅ 本地数据直读，不含网络 |
| 1,000 行渲染 ≤ 200 ms | 目标 | ⚠️ 未压测（演示数据上限 168 家），需 TanStack Virtual 后复测 |
| 首条结果 ≤ 40 s / 全量 ≤ 12 min | 目标 | ❌ 依赖云端采集，Mock 运行器约 5 s 完成，不代表真实性能 |
| 内存 ≤ 500 MB / 安装包 ≤ 60 MB | 目标 | ❌ 依赖 Tauri 外壳，未评估 |

## 安全边界

- 本基线**不保存任何 API Key / token / 凭据**；设置页的 BYOK 只是开关，不落密钥。服务端 Key 只从 `process.env` 读取，不写日志、不回传前端、不进审计记录。`.env.example` 只有空值样板，`.gitignore` 排除 `.env` / `data/` / `*.db` / `.workbuddy/`。
- `mockLlmAdapter.healthCheck()` 返回 `ok: false`；真实网关不可达时 `probeGateway()` 返回 `offline`，顶栏 / 侧栏明确显示，任何依赖它的代码都会走降级分支。
- 调用审计只记元数据（provider / 模型 / 快照版本 / token 数 / 点数 / 延迟 / 是否降级 / `piiRemoved`），**绝不记 prompt、官网原文、客户邮箱或发件人身份**；冒烟脚本会断言审计条目里没有 `prompt` 字段。审计本身落在持久化 store，但内容仍只有元数据。
- **诊断日志同样受此约束（B5）**：`LEADPILOT_DEBUG=1` 时网关只输出请求元数据（provider / 模型 / 消息长度）与失败元数据（响应长度 / 是否以 JSON 起始 / 片段不可逆指纹），**不回显 prompt 或模型响应正文**——真实 provider 返回非 JSON 时常把 `<context>` 原文片段与客户邮箱回带在解释里。debug 开关从网关注入的 `env` 读取，与其他配置同源；行为级反例见 `server/tests/prompt-sources.test.mjs`。
- HTTP 层：Bearer 鉴权 / CORS 白名单 / 每分钟限流 / 256 KB 请求体上限 / 启动前置安全校验，见 ADR-015。
- 模型层：结构化字段命中 PII 直接 400 `E6004`；官网自由文本先 `sanitizeContext` 清洗再发模型（ADR-011）；浮动模型指针拒绝调用（ADR-014）。
- 所有演示公司带 `demo: true` 标记；界面常驻演示黄条，无关闭入口。
- 日志、CSV 导出、Toast 均不输出本地绝对路径或内部 ID；服务端错误文案用统一模板，不回显堆栈。

## ADR-039 · 独立关键词搜索与人工审核入库

新增 Brave Web Search 接口与 discoveries 持久化表，独立于旧演示编排器，不向旧任务注入假候选。搜索工作器逐页执行，服务进程内全局串行并至少间隔 1.1 秒；同时限制单任务与服务每日尝试请求数。预占次数落盘后才出站，失败不推进页游标，重启暂停，手动续跑占用新的请求预算。面向单进程，尚无跨进程租约。

发现来源记录 query / URL / title / snippet / 时间。候选按规范化域名合并，搜索地域与公司所在国家分离。官网原文复用 robots、SSRF 与响应大小限制；跨域落点不采信为同一公司的官网证据。人工确认名称、依据与官网归属后走既有导入校验和去重，联系人仍为空、默认 C 级，再衔接官网邮箱发现。保存 discoveryOrigin=web_search 与审核来源，不覆盖已存在客户。

旧六源注册表与旧演示任务的状态保持其原有语义；真实搜索另有 /v1/discovery/health，自述配置与最近成功时间。API Key 仅存服务端环境。任务与候选分页读取，失败重试和预算均在服务端强制执行，前端刷新不重建任务。金额成本未配置时不估算；审核入库率是人工工作流指标，不宣称准确率。

## ADR-040 · 真实客户统一工作台、持久化批次与草稿

前端新增 customers 组件域，列表、CRM 与发信中心默认共用服务端 companies；不将真实客户硬映射到要求完整 RuleFeatures 的演示 Company 类型。受保护的 workbench 接口提供摘要分页、完整档案、备注 / 跟进资料编辑、人工结果记录和历史。metadata 的 crmRevision 与草稿 version 分别提供并发修改保护。

新增 workbench 持久化表 / JSON 域，存储 job、draft、recorded_outcome。批次逐项调用现有 batch 服务，逐家落盘；成功草稿带稳定 generationRef，崩溃后恢复时优先读取已保存结果。重启暂停，保留不确定请求标识，不自动推进下一家。后台工作器仅保证当前进程内串行，暂不支持多进程共同消费。保留旧同步端点用于兼容，其默认生成队列跳过已尝试项。

真实资料卡使用单独版本的部分数据政策，不填充假语义 / 海关 / SMTP 特征来调用完整演示评分。原文引用必须与 URL、抓取日期和连续子串匹配；规模 / 进口用固定枚举映射，缺维度为 null，少于三维不显示参考总分，采购概率不计算。编辑与产品词由用户负责确认，任何分数都不宣称客户准确率。

草稿保留最近 30 个版本与最近 100 条导出日志。原始生成来源与编辑历史分别记录，正文不混入发件人身份。按已保存 ID、版本、服务端联系人与当前原文快照导出；重新导出不把 sent / replied 等进展回退为 drafted。结果 eventId 幂等，人工销售阶段共用 shared/customer-workflow.json；退信邮箱记为 D 并禁止复用，更换未退信邮箱后须人工重新开发，退订 / 无效永不恢复。SQLite / JSON 重启恢复与不绑定端口的请求处理链在替身网关上验证；实网和浏览器验收另行进行。
