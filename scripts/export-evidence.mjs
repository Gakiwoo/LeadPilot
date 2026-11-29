/**
 * 发布证据导出 CLI · 计划 A
 *
 *   npm run evidence:export -- --kind integrity --input runs.json --attestation sign.json
 *   npm run evidence:export -- --kind integrity --input runs.json --print
 *   npm run evidence:export -- --emit-template --out sign.json
 *
 * 纪律（与 RELEASE-CHECKLIST 一致）：
 *  - 只搬运和校验真实运行记录，不生成、不补全、不推断任何字段；
 *  - attestation 必须由真人填写，脚本只生成空模板、绝不代签；
 *  - 未签署或输入缺字段 → 退出码 1，且不写 .evidence/；
 *  - 写入前后都用官方校验器自检，映射与契约漂移会在这里红。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  EVIDENCE_CONTRACT_VERSION, EVIDENCE_FILES, defaultEvidenceDir,
  validateIntegrityEvidence, validateOutcomeEvidence, validateConsistencyEvidence,
} from '../server/core/release-evidence.mjs'
import {
  EVIDENCE_EXPORT_VERSION, buildPayload, emptyAttestationTemplate,
} from '../server/core/evidence-export.mjs'

const args = process.argv.slice(2)
const argOf = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}
const has = (name) => args.includes(name)
const fail = (msg, code = 1) => {
  console.error(`✗ ${msg}`)
  process.exit(code)
}
const readJson = (path, label) => {
  if (!existsSync(path)) fail(`${label} 文件不存在：${path}`)
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (err) {
    fail(`${label} 解析失败：${String(err?.message ?? err)}`)
  }
}

if (has('--emit-template')) {
  const out = argOf('--out')
  const template = emptyAttestationTemplate()
  const body = JSON.stringify(template, null, 2)
  if (out) {
    const abs = resolve(out)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, `${body}\n`, 'utf8')
    console.log(`已生成空签署模板：${abs}`)
    console.log('请人工填写 attestedReal=true / signedBy / signedAt / statement 后再用于导出；脚本不会代签。')
  } else {
    console.log(body)
  }
  process.exit(0)
}

const kind = argOf('--kind')
if (!['integrity', 'outcome', 'consistency'].includes(kind)) {
  fail('必须指定 --kind integrity|outcome|consistency')
}

const inputPath = argOf('--input')
if (!inputPath) fail('必须指定 --input <真实运行记录.json>')
const rawInput = readJson(inputPath, '输入记录')

const attestationPath = argOf('--attestation')
const attestation = attestationPath ? readJson(attestationPath, '签署文件') : emptyAttestationTemplate()

// 未签署时：把「规范化后的待签 payload + 空模板」打到 stdout，绝不写 .evidence
if (!attestationPath) {
  const seed = kind === 'integrity'
    ? { attestation: emptyAttestationTemplate(), runs: rawInput.runs ?? rawInput }
    : kind === 'outcome'
      ? { attestation: emptyAttestationTemplate(), rows: rawInput.rows ?? rawInput }
      : { attestation: emptyAttestationTemplate(), prevRun: rawInput.prevRun, currentRun: rawInput.currentRun }
  const built = buildPayload(kind, seed)
  console.error('✗ attestation 未提供：拒绝写出证据文件。')
  console.error('  导出器不代签。请先人工签署：')
  console.error(`  npm run evidence:export -- --emit-template --out ${kind}.attestation.json`)
  console.error('  然后编辑该文件，再用 --attestation 指向它重跑。')
  console.error('\n规范化后的待签 payload（供审阅，未写盘）：')
  console.log(JSON.stringify({ ...built.payload, attestation: emptyAttestationTemplate() }, null, 2))
  process.exit(1)
}

const input = kind === 'integrity'
  ? { attestation, runs: rawInput.runs ?? rawInput }
  : kind === 'outcome'
    ? { attestation, rows: rawInput.rows ?? rawInput }
    : { attestation, prevRun: rawInput.prevRun, currentRun: rawInput.currentRun }

const built = buildPayload(kind, input)
if (!built.ok) {
  console.error(`✗ ${kind} 校验未通过，未写任何文件：`)
  for (const e of built.errors) console.error(`  - ${e}`)
  process.exit(1)
}

// 写入前再用官方校验器复核一次（buildPayload 内部已做，这里保持显式）
const verifiers = {
  integrity: validateIntegrityEvidence,
  outcome: validateOutcomeEvidence,
  consistency: validateConsistencyEvidence,
}
const verified = verifiers[kind](built.payload)
if (!verified.ok) {
  console.error(`✗ ${kind} 官方校验未通过，未写任何文件：`)
  for (const e of verified.errors) console.error(`  - ${e}`)
  process.exit(1)
}

if (has('--print')) {
  console.log(JSON.stringify(built.payload, null, 2))
  console.log(`\n（--print 模式：未写盘。契约 ${EVIDENCE_CONTRACT_VERSION} · 导出器 ${EVIDENCE_EXPORT_VERSION}）`)
  process.exit(0)
}

const outDir = resolve(argOf('--out-dir') ?? defaultEvidenceDir())
mkdirSync(outDir, { recursive: true })
const outPath = join(outDir, EVIDENCE_FILES[kind])
writeFileSync(outPath, `${JSON.stringify(built.payload, null, 2)}\n`, 'utf8')
console.log(`✓ 已导出 ${kind} 证据：${outPath}`)
console.log(`  契约 ${EVIDENCE_CONTRACT_VERSION} · 导出器 ${EVIDENCE_EXPORT_VERSION} · 条目 ${(built.payload.records ?? built.payload.events ?? built.payload.prevRun ?? []).length}`)
console.log('  下一步：npm run evidence:check 查看真实判定（证据达标 ≠ 可发布）。')
