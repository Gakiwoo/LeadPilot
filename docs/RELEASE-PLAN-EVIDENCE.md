# 发布计划 A · 证据导出工具链（解锁内测资格）

> 基线：`8f2462a` · 2026-11-29 · 目标：让 `npm run gate` 的 5 条 BLOCKED 减少 3 条
>
> **状态：工具链已落地**（`server/core/evidence-export.mjs` + `scripts/export-evidence.mjs` + `npm run evidence:export`，16 条反例 + 4 条门禁护栏）。真实样本仍需人工采集与签署，未达 100/30 条前判定保持 `NO_DATA/BLOCKED`。
>
> **本文中的行号是制定计划时的快照**，执行时以实际代码为准；数字口径以 `npm test` / `npm run gate` 实跑输出为准。
>
> 配套计划：[`docs/RELEASE-PLAN-GMAIL-OAUTH.md`](RELEASE-PLAN-GMAIL-OAUTH.md)（计划 B，Gmail OAuth 接入）

---

## 0. 现状与目标

| 判据 | 当前 | 目标 |
|---|---|---|
| `internalPreviewReady` | `false` · `NO_DATA` | integrity PASSED + 一致性 PASSED（≥100 条真实原文） |
| `externalValidated` | `false` · `NO_DATA` | outcome PASSED（≥30 条真实发送，退信率 ≤3%） |

校验链路**已经完整**（`server/core/release-evidence.mjs` + `scripts/check-release-evidence.mjs` + `server/core/eval.mjs`），全仓搜索确认**没有任何生产导出代码**把真实抓取/T0/发送结果写成 `.evidence/*.json`——只有测试夹具。断点在导出侧，不在校验侧。

### 先修的 bug

`server/core/release-evidence.mjs:36` 的 `ROOT = resolve(new URL('..', import.meta.url))` 从 `server/core/` 向上一级解析到 `server/`，所以 `defaultEvidenceDir()`（:228-230）实际指向 `server/.evidence/`。而 `.gitignore:28` 忽略的是仓库根的 `/.evidence/`，`docs/RELEASE-CHECKLIST.md:26` 与 `.env.example` 也声明仓库根。**默认路径落盘的证据既不被 git 忽略，也不在文档声明的位置**——必须先统一，否则后面全白做。

---

## 1. 红线（一条不能破）

- 脚本只搬运和校验真实运行记录，**绝不生成、补全、推断任何字段**；缺失字段报错，不填默认值。
- 夹具只写 `.tmp/`，用完 `rmSync` 删除，绝不进入生产门禁默认读取的 `.evidence/`。
- 不把 `releaseEligible` / `accuracyClaim` 改成 `true`；不宣称准确率。
- attestation 由人工签署，脚本只生成空模板，不代签。

---

## 2. 执行步骤

### 步骤 1 · 修证据目录路径

- 文件：`server/core/release-evidence.mjs`
- 改 `defaultEvidenceDir()` 指向仓库根，或修正 `ROOT` 的计算层级。
- 同步更新 `.gitignore`（确保默认目录被忽略）、`.env.example:91-103`、`docs/RELEASE-CHECKLIST.md:26`。
- 验证：`npm run evidence:check` 打印的目录与 `RELEASE-CHECKLIST` 声明一致；`git check-ignore -v <默认目录>/integrity.json` 命中。

### 步骤 2 · integrity 导出器

- 新建 `scripts/export-evidence.mjs`（或拆成 `server/core/evidence-export.mjs` + CLI 壳）。
- 输入：人工整理的「真实运行记录」JSON，来自 `/v1/sources/fetch` 抓取结果与 T0/judge 的真实响应。
- 字段映射（抓取结果字段名与证据契约不同名，必须显式转换）：

| 证据字段 | 来源 |
|---|---|
| `sourceUrl` | `fetchOne().url`（`:684`），不是 `finalUrl` |
| `capturedAt` | `fetchOne().fetchedAt`（`:686`） |
| `sourceText` | `fetchOne().text`（PII 清洗后，`:675-676`） |
| `sourceOrigin` | `fetchOne().origin`，必须等于 `user_directed_fetch` |
| `quote` | `server/core/t0.mjs:81-93` 的 `toQuote()` 产物，保证是 `sourceText` 的逐字子串 |
| `provenance` / `rules` / `schemaPass` / `refused` | 真实 judge 运行记录；**没有就报错，不生成** |

- 注意：抓取结果里的 `hash` 是原始 HTTP buffer 的 sha256，不是 `text` 的哈希，校验器的去重哈希（`sourceUrl+quote+sourceText`）与它无关——不要误用。
- `sourceOrigin` 在校验器里没有白名单（`:158`，只影响「抓取来源样本 0」BLOCKED），导出器要主动校验它。

### 步骤 3 · 导出前自检

复用校验器逻辑，在写文件前拦截：

- `sourceText.includes(quote)`（大小写敏感，无 normalize）；
- `sourceUrl` 非私网字面量、`capturedAt` 合法 ISO；
- `sha256(url+quote+text)` 去重；
- `records` 非空、`provenance/rules` 数值合法、`schemaPass/refused` 是 boolean；
- attestation 四字段齐备（`attestedReal===true`、`signedBy`≥2、`signedAt` 合法、`statement`≥10）。

依据：`server/core/release-evidence.mjs:102-170`。

### 步骤 4 · consistency 导出

- 同一输入两次真实运行的响应序列 → `prevRun` / `currentRun`。
- 两者必须非空且长度相等（`:213-219`）；不校验元素形状，但保留原始响应不要加工。
- 协议里的 `minRuns:2` 定义但代码未引用，顺手在导出器里校验。

### 步骤 5 · outcome 导出

- 从真实 SMTP 日志转 `sent` / `bounced` / `replied` 事件（`:190` 的 `OUTCOME_EVENTS` 只认这三个，比 `model-protocol.json:309` 的 batch 契约更窄）。
- `refId` 唯一且 ≥3 字符、`source` ≥3 字符、`occurredAt` 合法。
- `replied` 不计入 30 条样本（`eval.mjs:448`，`sampleSize = sent + bounced`）；`windowSize=100` 只能缩小不能放大。

### 步骤 6 · attestation 模板

- CLI 生成空签署模板，人工填写 `signedBy` / `signedAt` / `statement`。
- 脚本绝不代签、不填 `attestedReal=true`。

### 步骤 7 · 门禁与测试

- 新建 `tests/server/evidence-export.test.mjs`：缺字段拒绝、quote 伪造拒绝、重复拒绝、空数组拒绝、私网 URL 拒绝、非 `user_directed_fetch` 拒绝。沿用 `mkdtempSync` + `rmSync` 范式。
- 在 `scripts/check-release-gates.mjs` 新增静态断言：导出器不得含 `synthetic|mock|fixture|fake|dummy|placeholder` 生成逻辑、不得写 `.tmp/` 以外夹具、默认目录与 `.gitignore` 一致。
- 依据：`check-release-gates.mjs:994-1062` 的现有反例范式。

---

## 3. 验证清单

- [ ] `npm run evidence:check -- --self-test` 通过（证明校验器真会拒绝伪造）
- [ ] `.tmp/` 夹具证明判定随真实输入变化（`NO_DATA` → `PASSED/BLOCKED`）
- [ ] 真实证据落盘后 `npm run evidence:check` 显示 integrity / consistency PASSED
- [ ] `npm run gate`：BLOCKED 从 5 条降到 2 条（剩 provider 快照 + 外部合规）
- [ ] `npm run typecheck` / `npm test` / `npm run build` 全绿
- [ ] `releaseEligible=false` / `accuracyClaim=false` / 商业源 `0/6` 一条未动

---

## 4. 不做什么

- 不改 `server/core/release-evidence.mjs` 的校验规则（除路径修复与来源白名单加固），校验器已经是对的。
- 不生成、不内嵌任何真实或合成的评测样本。
- 不碰外部合规清单（`shared/release-compliance.json`），那 4 项只能由真人填证据。
- 不解除任何发布门禁。
