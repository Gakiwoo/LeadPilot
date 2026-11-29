# 发布计划 C · 界面诚信止血（假按钮 / 假承诺）

> 基线：`534af3b` · 2026-11-29 · 目标：消除「界面承诺了但点了没反应 / 文案说有能力但代码没有」的用户信任损耗
>
> **本文中的行号是制定计划时的快照**，执行时以实际代码为准；数字口径以 `npm test` / `npm run gate` 实跑输出为准。
>
> 前序计划：[`RELEASE-PLAN-EVIDENCE.md`](RELEASE-PLAN-EVIDENCE.md)（A · 证据导出）、[`RELEASE-PLAN-GMAIL-OAUTH.md`](RELEASE-PLAN-GMAIL-OAUTH.md)（B · Gmail OAuth）

---

## 0. 为什么先做这批

这批不是「缺功能」，是**功能清单里写了、界面上摆了、点了却是空响应**。对种子用户的伤害比「明确没做」更大——点一次就发现是空壳。成本极低（纯前端文案/按钮状态），信任收益最高，可与计划 A / B 并行。

处理原则只有两条：

1. **低成本能做成真功能的，做真**（保存视图、清空重置已有真实现）。
2. **做不了真的，明确标「规划中」并禁用/改文案**，绝不靠 toast 假装已经执行。

---

## 1. 逐项处置

### A · 做成真功能（2 项）

#### A1 · CRM「保存视图」持久化

- 现状：`CrmView.tsx:72` 点击只弹 toast「演示：视图配置未持久化」；`view` 是组件内 `useState`（`:13`）。
- 做法：把 `crmView: 'table' | 'board'` 加入 store 的 UI slice（`src/store/slices/ui.ts` + `src/store/types.ts`），随现有 `PersistedState` 持久化（`src/data/repository.ts:9-25`）。**不升 version**——沿用 F11 模板/序列的可选字段策略，老快照缺失时由 `demo-bootstrap` 兜底为 `'table'`。
- 交互：「保存视图」按钮真正写入并持久化；切换表格/看板时读该字段初始化；toast 改为「视图已保存，刷新后保持」。
- 边界：只持久化视图选择，不持久化列配置（列拖拽本身还没做，见 B4）。

#### A2 · 设置页「清除与导出」文案对应的真实能力

- 现状：`SettingsView.tsx:383` 声称「支持一键导出全部数据、清空客户数据、关闭统计上报；日志导出自动脱敏」，实际只有「清空并重置演示数据」按钮（`:385`）。
- 做法（最小真功能）：把文案改成与实际一致——只保留「重置演示数据」的描述；或者真做「导出全部数据」：从 `useAppStore.getState()` 取 `companies / tasks / outreach / settings / templates / sequences`，生成 Blob 触发下载 JSON，**导出前剥离敏感字段**（`settings.gmail` 的邮箱、`contacts` 的完整邮箱按现有脱敏规则处理）。
- 建议选前者（改文案），因为导出全部真实用户数据涉及隐私口径，应随桌面外壳批次一起设计；本批只做「不谎称」。
- 若选后者：新增 `src/store/slices/settings.ts` 的 `exportAllData()` action + 行为级反例（导出 JSON 不含完整邮箱/token），并加门禁断言。

### B · 明确标记「规划中」，不再假装执行（6 项）

#### B1 · BYOK Toggle 文案（`SettingsView.tsx:125`）

- 现状：desc 说「DPAPI 加密存本地、1-token 探活、支持 DeepSeek + OpenAI」，实际只改本地 state。
- 改为：「当前为演示开关：不保存任何密钥、不发起探活。真实 BYOK（DPAPI 存储 + 探活）属桌面外壳批次；服务端 Key 只从环境变量读取。」

#### B2 · Gmail 凭据存储卡片（`SettingsView.tsx:353`）

- 现状：声称 refresh_token 用 DPAPI 写 SQLite，全仓无此实现。
- 改为：「当前未接入 Gmail 授权，无凭据产生。规划：access_token 仅内存、refresh_token 由桌面外壳用 Windows DPAPI 加密，服务端不接触 token。」与 `RELEASE-PLAN-GMAIL-OAUTH.md` 的方案决策对齐。

#### B3 · 本地数据卡片（`SettingsView.tsx:382`）

- 现状：声称「桌面版为本地 SQLite，可选 SQLCipher」。
- 改为：「当前为浏览器 localStorage（key `leadpilot.state.v1`）。桌面外壳（SQLite / SQLCipher）属发布批次，尚未接入。」

#### B4 · 「后台运行」按钮（`ExecutionView.tsx:43`）

- 现状：点击只弹 toast「Tauri 待接入」。
- 改为：按钮加 `disabled` + title「需桌面外壳（Tauri）支持，当前未接入」，并去掉 showToast 假响应；或改为 `<span className="opacity-50">后台运行 · 规划中</span>` 非按钮形态。**推荐 disabled 按钮**，保留未来接线位置。

#### B5 · 「放宽条件」chips（`ExecutionView.tsx:102`）

- 现状：点击只弹 toast「已记录放宽项…需云端支持」，无实际记录。
- 改为：三个 chip 加 `disabled` + title「续采放宽需云端任务编排器支持，当前未实现」；或保留展示但明确标「规划中」，去掉「已记录」的假话。

#### B6 · 「批量生成开发信」按钮（`CompanyList.tsx:203`）

- 现状：点击只打开**第一家**的单封编辑器，toast 却说「批量生成开发信」。
- 改为：文案改成「打开第一封开发信」+ toast 同步；真正的批量入口是旁边的「批量建草稿（≤50）」（`:204`）。若产品要保留「批量生成开发信」入口，需在 `EmailComposer` 支持队列化编辑——成本较高，本批不做。

---

## 2. 门禁与测试

### 新增静态断言（`scripts/check-release-gates.mjs`）

沿用现有「产品文案扫描」范式（`:209-228`），新增一组「界面诚信护栏」：

- 组件中不得出现 `showToast` -only 的假操作：扫描 `SettingsView.tsx` / `ExecutionView.tsx` / `CompanyList.tsx` / `CrmView.tsx`，命中「演示：…未持久化」「已记录…需云端支持」「Tauri 外壳待接入」等假响应文案即 FAIL。
- `SettingsView.tsx` 不得出现 `DPAPI` / `SQLCipher` / `1-token 探活` 的不加限定描述（必须有「规划中 / 未接入」同段出现）。
- `CompanyList.tsx` 的「批量生成开发信」按钮不得只调 `openComposer`。
- 新增：`A1` 的 `crmView` 字段必须在 `store/types.ts` + `persistence` 的可选字段清单中，否则 FAIL（防「改了按钮没接持久化」）。

### 行为级测试

- `tests/frontend/store-actions.test.ts`：新增 `crmView` 的读写与持久化反例（坏 JSON / 老快照缺字段 → `'table'` 兜底）。
- `tests/frontend/b9-frontend.test.ts` 或新建 `tests/frontend/ui-honesty.test.ts`：用 `vi.stubGlobal` 注入假 store，断言假按钮不再触发假 toast、`disabled` 状态正确。
- 改坏实现抽样（真实执行、逐字节还原）：把 B1 文案改回旧版 → 门禁红；把 A1 的持久化字段删掉 → 门禁红 + store 测试红。

---

## 3. 验证清单

- [ ] `npm run gate` 全绿（新增 4–5 条界面诚信断言）；发布边界不变
- [ ] `npm test` 全绿（新增测试）；`npm run typecheck` / `npm run build` 通过
- [ ] 逐个点击 6 个曾为假响应的控件：要么真执行、要么明确 disabled + 规划中，不再有「已执行」的假 toast
- [ ] 「保存视图」刷新后保持；老 localStorage 快照（`leadpilot.state.v1` 无 `crmView`）不崩溃、默认表格
- [ ] `releaseEligible=false` / `accuracyClaim=false` / 商业源 `0/6` 一条未动

---

## 4. 不做什么

- 不实现 Gmail OAuth / DPAPI / Tauri 外壳（那是计划 B 和桌面批次）。
- 不实现列拖拽 / 双语扩展 / 小时级节流（那是 P2 体验项）。
- 不新增真实批量编辑器队列（B6 只改文案，不改交互形态）。
- 不解除任何发布门禁；不把任何 `not_started` 外部合规项改成 `completed`。
