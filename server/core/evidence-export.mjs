/**
 * 发布证据导出 · 计划 A（evidence-export-v1）
 *
 * 定位：把「真实运行记录」搬运成 release-evidence-v1 契约的三份文件。
 * 本模块**只做字段映射与校验，不生成、不补全、不推断任何字段**：
 * 缺字段就报错，绝不填默认值，也绝不代签 attestation。
 *
 * 为什么单独一层：校验器（release-evidence.mjs）已经完整，缺的是「真实抓取 / T0 / judge
 * 运行结果 → integrity record」的转换；抓取字段名（url / fetchedAt / text / origin）与证据契约
 * （sourceUrl / capturedAt / sourceText / quote / ...）不同名，而且 quote 必须逐字来自同一份
 * PII 清洗后的 sourceText，不能靠猜。
 *
 * 边界与校验器一致：
 *  - 没有真实运行记录 → 拒绝导出（保持 NO_DATA），不交空文件；
 *  - sourceOrigin 只允许 user_directed_fetch（校验器只统计不报错，这里主动拦）；
 *  - 产出前用官方 validate* 再自检一次，防止映射与契约漂移；
 *  - 测试夹具只写 .tmp/，用完即删，绝不进入 .evidence/。
 */
import {
  validateIntegrityEvidence, validateOutcomeEvidence, validateConsistencyEvidence,
} from './release-evidence.mjs'

export const EVIDENCE_EXPORT_VERSION = 'evidence-export-v1'
/** integrity 只接受用户指定抓取的原文；抓取 ≠ 采集，其他来源不进发布证据 */
export const ALLOWED_SOURCE_ORIGINS = Object.freeze(['user_directed_fetch'])
export const OUTCOME_EVENTS = Object.freeze(['sent', 'bounced', 'replied'])

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
const isStr = (v) => typeof v === 'string'
const isNum = (v) => typeof v === 'number' && Number.isFinite(v)
const isBool = (v) => typeof v === 'boolean'

/** 空签署模板：故意留空，由真人填写；本模块永不代签 */
export function emptyAttestationTemplate() {
  return {
    attestedReal: false,
    signedBy: '',
    signedAt: '',
    statement: '',
  }
}

/**
 * 签署是否真的完成。只判断「人已经填了」，不能证明真实性——
 * 真实性由签署人负责，发布前须独立审计（与 RELEASE-CHECKLIST 口径一致）。
 */
export function isAttestationSigned(attestation) {
  return isObj(attestation)
    && attestation.attestedReal === true
    && isStr(attestation.signedBy) && attestation.signedBy.trim().length >= 2
    && isStr(attestation.signedAt) && attestation.signedAt.trim().length >= 8
    && isStr(attestation.statement) && attestation.statement.trim().length >= 10
}

/**
 * 规范化一条 integrity 记录。支持两种输入：
 *  1) 扁平：直接给契约字段（sourceUrl / capturedAt / sourceText / quote / provenance / rules ...）；
 *  2) 组合：{ fetch: fetchOne() 结果, t0: { quote }, judge: { provenance, rules, schemaPass, refused } }
 *
 * 组合只是为了少抄字段，**不做任何推断**：任一部分缺失就报错，绝不从别处补。
 */
export function normalizeIntegrityRecord(input) {
  if (!isObj(input)) return { ok: false, errors: ['record 不是对象'], record: null }

  const composite = 'fetch' in input || 't0' in input || 'judge' in input
  const src = composite
    ? {
        sourceUrl: input.fetch?.url,
        capturedAt: input.fetch?.fetchedAt,
        sourceText: input.fetch?.text,
        sourceOrigin: input.fetch?.origin,
        quote: input.t0?.quote,
        provenance: input.judge?.provenance,
        rules: input.judge?.rules,
        schemaPass: input.judge?.schemaPass,
        refused: input.judge?.refused,
      }
    : {
        sourceUrl: input.sourceUrl ?? input.source_url,
        capturedAt: input.capturedAt ?? input.captured_at,
        sourceText: input.sourceText ?? input.source_text,
        sourceOrigin: input.sourceOrigin ?? input.source_origin,
        quote: input.quote,
        provenance: input.provenance,
        rules: input.rules,
        schemaPass: input.schemaPass ?? input.schema_pass,
        refused: input.refused,
      }

  const errors = []
  if (!isStr(src.sourceUrl) || !src.sourceUrl.trim()) {
    errors.push('sourceUrl 缺失：抓取结果的 url 必须提供')
  }
  if (!isStr(src.capturedAt) || !src.capturedAt.trim()) {
    errors.push('capturedAt 缺失：抓取结果的 fetchedAt 必须提供')
  }
  if (!isStr(src.sourceText) || src.sourceText.length < 8) {
    errors.push('sourceText 缺失或过短：必须是 PII 清洗后的原文（≥8 字符）')
  }
  if (!isStr(src.sourceOrigin) || !ALLOWED_SOURCE_ORIGINS.includes(src.sourceOrigin)) {
    errors.push(`sourceOrigin 必须是 ${ALLOWED_SOURCE_ORIGINS.join('/')}（抓取 ≠ 采集，其他来源不进 integrity）`)
  }
  if (!isStr(src.quote) || src.quote.trim().length < 4) {
    errors.push('quote 缺失或过短：必须来自 T0 规则抽取（≥4 字符）')
  } else if (isStr(src.sourceText) && !src.sourceText.includes(src.quote)) {
    errors.push('quote 不在 sourceText 中：逐字核验失败，不允许伪造引用')
  }
  if (!isObj(src.provenance) || !isNum(src.provenance.matched) || !isNum(src.provenance.total)) {
    errors.push('provenance 缺失或不合法：必须来自真实 judge 运行记录')
  }
  if (!isObj(src.rules) || !isNum(src.rules.passed) || !isNum(src.rules.total)) {
    errors.push('rules 缺失或不合法：必须来自真实 judge 运行记录')
  }
  if (!isBool(src.schemaPass)) errors.push('schemaPass 缺失：必须来自真实 judge 运行记录')
  if (!isBool(src.refused)) errors.push('refused 缺失：必须来自真实 judge 运行记录')

  if (errors.length) return { ok: false, errors, record: null }

  return {
    ok: true,
    errors: [],
    record: {
      sourceUrl: src.sourceUrl,
      capturedAt: src.capturedAt,
      sourceText: src.sourceText,
      sourceOrigin: src.sourceOrigin,
      quote: src.quote,
      provenance: { matched: src.provenance.matched, total: src.provenance.total },
      rules: { passed: src.rules.passed, total: src.rules.total },
      schemaPass: src.schemaPass,
      refused: src.refused,
    },
  }
}

/**
 * 组装并自检 integrity payload。
 * runs 为空 → 拒绝（保持 NO_DATA）；任一条缺字段 → 拒绝整份，不做部分导出。
 */
export function buildIntegrityPayload({ attestation, runs } = {}) {
  const errors = []
  if (!isAttestationSigned(attestation)) {
    errors.push('attestation 未签署：请人工填写 attestedReal / signedBy / signedAt / statement，导出器不代签')
  }
  if (!Array.isArray(runs) || runs.length === 0) {
    errors.push('没有真实运行记录：请保持 NO_DATA，不要导出空文件')
  }

  const records = []
  if (Array.isArray(runs)) {
    runs.forEach((r, i) => {
      const n = normalizeIntegrityRecord(r)
      if (!n.ok) errors.push(...n.errors.map((e) => `runs[${i}]: ${e}`))
      else records.push(n.record)
    })
  }

  const payload = { attestation, records }
  if (errors.length) return { ok: false, errors, payload }

  // 官方校验器再自检一次：映射与契约一旦漂移，这里会红
  const v = validateIntegrityEvidence(payload)
  if (!v.ok) return { ok: false, errors: v.errors, payload }
  return { ok: true, errors: [], payload }
}

/** 规范化一条 outcome 事件：只接受真实 sent / bounced / replied，不生成 */
export function normalizeOutcomeEvent(input) {
  if (!isObj(input)) return { ok: false, errors: ['event 不是对象'], event: null }
  const errors = []
  const event = input.event
  const refId = input.refId ?? input.ref_id
  const occurredAt = input.occurredAt ?? input.occurred_at
  const source = input.source

  if (!OUTCOME_EVENTS.includes(event)) errors.push('event 必须是 sent / bounced / replied')
  if (!isStr(refId) || refId.trim().length < 3) errors.push('refId 缺失或过短（≥3 字符）')
  if (!isStr(occurredAt) || !occurredAt.trim()) errors.push('occurredAt 缺失：必须来自真实发送 / 退信日志')
  if (!isStr(source) || source.trim().length < 3) errors.push('source 缺失（如 SMTP 退信日志 / 邮箱回执）')

  if (errors.length) return { ok: false, errors, event: null }
  return { ok: true, errors: [], event: { event, refId, occurredAt, source } }
}

/** 组装并自检 outcome payload。rows 为空 → 拒绝（保持 NO_DATA） */
export function buildOutcomePayload({ attestation, rows } = {}) {
  const errors = []
  if (!isAttestationSigned(attestation)) {
    errors.push('attestation 未签署：请人工填写 attestedReal / signedBy / signedAt / statement，导出器不代签')
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    errors.push('没有真实发送记录：请保持 NO_DATA，不要导出空文件')
  }

  const events = []
  if (Array.isArray(rows)) {
    rows.forEach((r, i) => {
      const n = normalizeOutcomeEvent(r)
      if (!n.ok) errors.push(...n.errors.map((e) => `rows[${i}]: ${e}`))
      else events.push(n.event)
    })
  }

  const payload = { attestation, events }
  if (errors.length) return { ok: false, errors, payload }

  const v = validateOutcomeEvidence(payload)
  if (!v.ok) return { ok: false, errors: v.errors, payload }
  return { ok: true, errors: [], payload }
}

/**
 * 组装并自检 consistency payload。
 * prevRun / currentRun 原样透传，不加工——一致性比的是真实运行结果序列本身。
 */
export function buildConsistencyPayload({ attestation, prevRun, currentRun } = {}) {
  const errors = []
  if (!isAttestationSigned(attestation)) {
    errors.push('attestation 未签署：请人工填写 attestedReal / signedBy / signedAt / statement，导出器不代签')
  }
  if (!Array.isArray(prevRun) || prevRun.length === 0) errors.push('prevRun 必须是第一次真实运行的非空结果序列')
  if (!Array.isArray(currentRun) || currentRun.length === 0) errors.push('currentRun 必须是第二次真实运行的非空结果序列')
  if (Array.isArray(prevRun) && Array.isArray(currentRun) && prevRun.length !== currentRun.length) {
    errors.push('两次运行结果数量不同：不得用长度差掩盖不一致')
  }

  const payload = { attestation, prevRun, currentRun }
  if (errors.length) return { ok: false, errors, payload }

  const v = validateConsistencyEvidence(payload)
  if (!v.ok) return { ok: false, errors: v.errors, payload }
  return { ok: true, errors: [], payload }
}

/** 按 kind 分发，供 CLI 使用 */
export function buildPayload(kind, input = {}) {
  switch (kind) {
    case 'integrity': return buildIntegrityPayload(input)
    case 'outcome': return buildOutcomePayload(input)
    case 'consistency': return buildConsistencyPayload(input)
    default: return { ok: false, errors: [`未知证据类型：${kind}（只支持 integrity / outcome / consistency）`], payload: null }
  }
}
