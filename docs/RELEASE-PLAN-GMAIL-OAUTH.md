# 发布计划 B · Gmail OAuth 接入（F5 / AC-08）

> 基线：`8f2462a` · 2026-11-29 · 目标：把设置页的静态 scope 表变成真实授权流程；MVP 只申请 `gmail.compose`（sensitive），建草稿不发送
>
> **本文中的行号是制定计划时的快照**，执行时以实际代码为准；数字口径以 `npm test` / `npm run gate` 实跑输出为准。
>
> 配套计划：[`docs/RELEASE-PLAN-EVIDENCE.md`](RELEASE-PLAN-EVIDENCE.md)（计划 A，证据导出工具链）
>
> 外部依赖：Google 同意屏审核 2–6 周。代码可先做并用 stub fetch 验证，真跑要等审核通过。

---

## 0. 必须先拍板的决策：refresh_token 存哪里

| 方案 | 做法 | 代价 | 推荐度 |
|---|---|---|---|
| **MVP 内存 token** | `access_token` 仅内存，不持久化 `refresh_token`；重启需重新授权 | 用户体验差一点；不破「不保存凭据」纪律，可先过代码关 | ★ 推荐 |
| Tauri Rust 侧 DPAPI | 凭据交给桌面外壳用 Windows DPAPI 加密 | 依赖桌面外壳批次，当前没有 | 后续 |
| 服务端凭据表 | SQLite 新增 `oauth_credentials` + Node 侧加密 | 违反「服务端不保存任何凭据」（`server/index.mjs:11`） | ✗ |

**约束依据**：

- `settings.gmail` 当前明文落 `localStorage`（`repository.ts:33,51`，`persistence.ts:21-38`），不能放 token。
- `shared/model-protocol.json:378-382` 的 `piiExclusion.rejectRequestFields` 明确含 `refresh_token/access_token/api_key`，违反返回 400 `E6004`。
- 全仓没有 DPAPI / 加密实现，没有凭据表（`server/persistence/store.mjs:148-182` 的 8 张表均不合适）。

---

## 1. 现状

- `src/components/settings/SettingsView.tsx:333-357` 的 Gmail 区块是**纯静态展示**：四级 scope 表是硬编码数组，没有按钮、不读 `settings.gmail`。
- `settings.gmail.connected` 默认值 `false`（`store/defaults.ts:32`），没有任何授权动作会置位；只被 `TopBar.tsx:51-52` 与 `OutreachView.tsx:54` 读来显示状态。
- `src/services/adapters.ts:100-102` 的 `GmailAdapter.createDraft` 是 mock，恒返回 `demo:true`（`:124-128`），且 `EmailComposer.tsx:143-165` 当前只调 `addOutreach` 写本地队列，**没有调用 mock adapter**。
- `server/app.mjs:86-96` 硬编码「除 `GET /health` 外全部 Bearer 鉴权」——浏览器 OAuth 回跳不带 Authorization 头，callback 会被 401 `E6009`。

---

## 2. 执行步骤

### 步骤 1 · 后端 OAuth 路由

- 新建 `server/routes/oauth.mjs`，走 `server/http/router.mjs:8-34` 表驱动注册。
- `GET /v1/oauth/start`：生成随机 `state` + PKCE `code_verifier`（仅内存持有），返回授权 URL。
- `GET /v1/oauth/callback`：校验 `state` 与内存记录一致、交换 code，只返回非敏感的连接状态；**任何响应/审计/日志都不回显 token**。
- `redirect_uri` 固定 `http://127.0.0.1:<port>/...`，禁止开放重定向。

### 步骤 2 · callback 免鉴权白名单

- 改 `server/app.mjs:86-96`：仅 `GET /v1/oauth/callback` 且 `loopbackPeer(req) && !looksProxied(req)` 时免鉴权。
- 依据 `server/http/security.mjs:21-35,151-157`：经反向代理会被 `looksProxied` 判为对外，callback 同样 401——这是正确行为，不要放宽。
- `cors()` 只放 GET/POST/OPTIONS，callback 是 GET，无需扩展。

### 步骤 3 · 前端服务封装

- `src/services/gateway-client.ts` 新增 start/callback/status 封装，走现有 `jsonFetch`（`:184-211`，AbortController 超时 + Bearer + JSON 形状校验 + 降级对象）。
- `adapters.ts` 靠 `:156-158` 的 `export *` 自动转出，**不要改**；组件/store 只能从 `@/services/adapters` import，直连实现会被门禁拦截（`check-release-gates.mjs:81-102`）。

### 步骤 4 · UI 与状态

- `SettingsView.tsx:333-357` 加「连接 Gmail」按钮、授权状态卡、`scope` 展示。
- `settings.gmail.connected` 只能由授权成功 action 置位；`mockGmailAdapter.createDraft` 恒 `demo:true`，**不得置位 connected**。
- `OutreachView.tsx:41-63` 的 DemoBanner 与「内测导出通道说明」保持原样，直到真实授权接通。

### 步骤 5 · 凭据纪律

- token 不进 `localStorage`、不进审计、不进 judge/write_email 请求体（400 `E6004`）。
- 组件/store 中不出现 `refresh_token` / `access_token` 字面量。
- `shared/model-protocol.json` 的 `piiExclusion` 与 `forbidDirectSend:true` 不动。

### 步骤 6 · 测试

**前端**（新建 `tests/frontend/gmail-oauth.test.ts` 或扩 `b9-frontend.test.ts`，沿用 `vi.stubGlobal('fetch')`，不引 jsdom）：

- token 交换失败 / HTML 错误页 / 401 / 403 → `connected` 不得为 true，不伪造成功；
- `state` 不匹配 → 拒绝授权态；
- `localStorage` 写入内容不含 `refresh_token` / `access_token`；
- mock 草稿恒 `demo:true`。

**后端**（`tests/server/cloud.test.mjs` HTTP 安全段 + `tests/server/startup-security.test.mjs`）：

- callback 缺 `state` / state 不符 → 400；
- 非回环 `redirect_uri` → 拒绝；
- code 交换失败不返回 token；
- 对外监听 + 无 token 时 callback → 401；
- 凭据不落盘可用 `b7-hardening.test.mjs` 的临时目录夹具验证。

### 步骤 7 · 门禁

在 `scripts/check-release-gates.mjs` 补静态断言：

- 组件/store 不出现 `refresh_token|access_token`；
- callback 路由必须有 `state` 校验；
- scope 白名单只允许 `gmail.compose`（MVP 阶段）；
- `connected` 不得由 mock 置位。

---

## 3. 验证清单

- [ ] 本地用 stub fetch 跑通 start → callback → 建草稿全流程
- [ ] 所有反例变红后还原复绿（改坏实现抽样）
- [ ] `npm run gate` 全绿；新增断言在场
- [ ] `npm run typecheck` / `npm test` / `npm run build` 全绿
- [ ] `F5 ❌ → 🟡`（代码真实、外部审核未过），`AC-08` 同步
- [ ] `shared/release-compliance.json` 的 `oauth_casa` **保持 `not_started`**——需要 Google 审核通过函 + CASA 报告编号，脚本不得代填
- [ ] `releaseEligible=false` / `accuracyClaim=false` / 商业源 `0/6` 一条未动

---

## 4. 不做什么

- 不做 `gmail.send`、不做回复检测、不做自动发送调度（都是 V1，需 CASA Tier 2）。
- 不把 `gmail.readonly` 纳入 MVP scope。
- 不在服务端保存任何凭据；不在前端明文持久化 token。
- 不把 `oauth_casa` 合规项改成 `completed`。
- 不解除任何发布门禁。

---

## 5. 外部流程（与代码并行，代码无法代办）

| 项 | 证据 | 负责方 | 周期 |
|---|---|---|---|
| Google 同意屏验证 | 审核通过函 | 安全 / 法务 | 2–6 周 |
| CASA Tier 2（V1 `gmail.send` 前置） | 第三方安全评估报告编号 | 安全 / 法务 | 4–8 周，年费数千美元 |

代码侧的 `oauth_casa` 合规项在审核通过前**必须保持 `not_started`**。
