import { readFileSync } from 'node:fs'
import { extractFacts } from './t0.mjs'
import { sanitizeContext } from './protocol.mjs'
export const customerWorkflow = JSON.parse(
  readFileSync(new URL('../../shared/customer-workflow.json', import.meta.url), 'utf8'),
)

/** Partial-data scorecard: no fabricated semantic/market/customs/contact verification inputs. */
export function customerEvidence(rec) {
  const policy = customerWorkflow.scorePolicy
  const raw = sanitizeContext([String(rec.rawText ?? '')]).texts[0] ?? ''
  const sourceReady = !rec.missingSource && raw.trim() && rec.sourceUrl && rec.fetchedAt
  const keywords = [
    ...new Set(
      [...(Array.isArray(rec.keywords) ? rec.keywords : []), ...String(rec.productHint ?? '').split(/[,，\n]/)]
        .filter((x) => typeof x === 'string' && x.trim())
        .map((s) => s.trim()),
    ),
  ].slice(0, 10)
  const t0 = sourceReady
    ? extractFacts({
        company_id: rec.domain,
        sources: [{ url: rec.sourceUrl, text: raw, fetched_at: rec.fetchedAt }],
        keywords,
      })
    : null
  const facts = t0?.ok ? t0.facts : null
  const verify = (evidence) =>
    (Array.isArray(evidence) ? evidence : [])
      .map((e) => ({ quote: e.quote, sourceUrl: e.sourceUrl ?? e.source_url, fetchedAt: e.fetchedAt ?? e.fetched_at }))
      .filter(
        (e) =>
          typeof e.quote === 'string' &&
          e.quote.length >= 4 &&
          e.sourceUrl === rec.sourceUrl &&
          e.fetchedAt === rec.fetchedAt &&
          raw.includes(e.quote),
      )
  const factField = (name, valueKey) => {
    const model = rec.judgement?.[name]
    if (model && verify(model.evidence).length)
      return { value: model[valueKey], evidence: verify(model.evidence), source: 'model_verified' }
    const fact = facts?.[name]
    return { value: fact?.no_signal ? null : fact?.[valueKey], evidence: verify(fact?.evidence), source: 'rules' }
  }
  const size = factField('size_estimate', 'tier')
  const imports = factField('import_signal', 'value')
  const type = factField('customer_type', 'value')
  const matches = sourceReady ? keywords.filter((k) => raw.toLowerCase().includes(k.toLowerCase())) : []
  const keywordEvidence = matches.map((k) => {
    const i = raw.toLowerCase().indexOf(k.toLowerCase())
    return {
      quote: raw.slice(Math.max(0, i - 40), i + k.length + 80),
      sourceUrl: rec.sourceUrl,
      fetchedAt: rec.fetchedAt,
    }
  })
  const dims = [
    {
      key: 'match',
      label: '产品词覆盖',
      score: sourceReady && keywords.length ? Math.round((matches.length / keywords.length) * 100) : null,
      evidence: keywordEvidence,
      explanation: keywords.length
        ? `已配置产品词 ${keywords.length} 个，原文逐字命中 ${matches.length} 个；分数 = 命中数 / 配置词数 × 100`
        : '尚未配置产品词，无法计算',
    },
    {
      key: 'propensity',
      label: '采购时机',
      score: null,
      evidence: [],
      explanation: '缺少可验证的采购频次、金额与时间信号，暂不计算',
    },
    {
      key: 'size',
      label: '公司规模',
      score: size.evidence.length ? (policy.size[size.value] ?? null) : null,
      evidence: size.evidence,
      explanation: size.evidence.length ? `证据档位 ${size.value}；固定映射 S=55、M=75、L=90、XL=80` : '缺少规模证据',
    },
    {
      key: 'import',
      label: '进口信号',
      score: imports.evidence.length ? (policy.import[imports.value] ?? null) : null,
      evidence: imports.evidence,
      explanation: imports.evidence.length
        ? `证据枚举 ${imports.value}；确认=100、推断=70、反证=0；无信号不补零`
        : '缺少进口证据，无记录不等于未进口',
    },
    {
      key: 'contact',
      label: '联系方式质量',
      score: null,
      evidence: [],
      explanation: rec.contactEmail
        ? `现有邮箱等级 ${rec.contactGrade ?? 'C'}；未具备真实投递验证结果，不计算质量分`
        : '尚未选用联系人邮箱',
    },
  ]
  const available = dims.filter((d) => typeof d.score === 'number')
  const denominator = available.reduce((sum, d) => sum + policy.weights[d.key], 0)
  const composite =
    available.length >= policy.minimumCompositeDimensions
      ? Math.round(available.reduce((sum, d) => sum + d.score * policy.weights[d.key], 0) / denominator)
      : null
  return {
    version: policy.version,
    dimensions: dims,
    coveredDimensions: available.length,
    composite,
    compositeLabel: '已有证据维度参考分',
    explanation: '部分资料评分，仅反映已有证据；少于 3 个维度不显示综合参考分，不代表采购概率。缺失维度不补零。',
    customerType: type,
    modelAvailable: Boolean(rec.judgement),
    facts,
  }
}
