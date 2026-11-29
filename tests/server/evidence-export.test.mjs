/**
 * 计划 A · 证据导出器行为级反例
 *
 * 纪律：每个用例都必须「改坏实现就红」，不写只读常量。
 * 覆盖：缺字段拒绝、quote 伪造拒绝、重复拒绝、私网 URL 拒绝、非 user_directed_fetch 拒绝、
 * 未签署拒绝、空数组拒绝、consistency 长度不等拒绝、outcome refId 重复拒绝，
 * 以及「合法输入能产出且被官方校验器接受」的正向路径。
 *
 * 所有样本都是「应当被拒绝」或最小合法夹具，只存在于内存；不写 .evidence/，不入库。
 */
import { describe, expect, it } from 'vitest'
import {
  buildIntegrityPayload, buildOutcomePayload, buildConsistencyPayload,
  normalizeIntegrityRecord, isAttestationSigned, emptyAttestationTemplate,
  ALLOWED_SOURCE_ORIGINS,
} from '../../server/core/evidence-export.mjs'

const SIGNED = {
  attestedReal: true,
  signedBy: '测试签署人',
  signedAt: '2026-11-29T10:00:00.000Z',
  statement: '本人确认本文件内证据来自真实运行与真实抓取结果，非合成、非推测。',
}

const goodRun = (over = {}) => ({
  fetch: {
    url: 'https://vendor.example/about',
    fetchedAt: '2026-11-12',
    text: 'about: we import hydraulic fittings from asia and distribute across europe',
    origin: 'user_directed_fetch',
    ...(over.fetch ?? {}),
  },
  t0: { quote: 'we import hydraulic fittings', ...(over.t0 ?? {}) },
  judge: {
    provenance: { matched: 1, total: 1 },
    rules: { passed: 2, total: 2 },
    schemaPass: true,
    refused: false,
    ...(over.judge ?? {}),
  },
})

describe('证据导出 · attestation', () => {
  it('空模板未签署；attestedReal 不为 true 一律视为未签', () => {
    const tpl = emptyAttestationTemplate()
    expect(isAttestationSigned(tpl)).toBe(false)
    expect(isAttestationSigned({ ...SIGNED, attestedReal: false })).toBe(false)
    expect(isAttestationSigned({ ...SIGNED, signedBy: '' })).toBe(false)
    expect(isAttestationSigned({ ...SIGNED, statement: '太短' })).toBe(false)
    expect(isAttestationSigned(SIGNED)).toBe(true)
  })

  it('未签署拒绝导出，且不产出可写文件', () => {
    const r = buildIntegrityPayload({ attestation: emptyAttestationTemplate(), runs: [goodRun()] })
    expect(r.ok).toBe(false)
    expect(r.errors.join('\n')).toContain('attestation 未签署')
  })
})

describe('证据导出 · integrity', () => {
  it('合法组合输入可产出，并被官方校验器接受', () => {
    const r = buildIntegrityPayload({ attestation: SIGNED, runs: [goodRun()] })
    expect(r.ok).toBe(true)
    expect(r.payload.records).toHaveLength(1)
    expect(r.payload.records[0].sourceOrigin).toBe('user_directed_fetch')
    expect(r.payload.records[0].quote).toBe('we import hydraulic fittings')
  })

  it('空 runs 拒绝：没有真实记录时保持 NO_DATA，不交空文件', () => {
    const r = buildIntegrityPayload({ attestation: SIGNED, runs: [] })
    expect(r.ok).toBe(false)
    expect(r.errors.join('\n')).toContain('没有真实运行记录')
  })

  it('缺 judge 字段逐条报错，不做默认值补全', () => {
    const run = goodRun()
    delete run.judge.provenance
    delete run.judge.schemaPass
    const r = buildIntegrityPayload({ attestation: SIGNED, runs: [run] })
    expect(r.ok).toBe(false)
    const text = r.errors.join('\n')
    expect(text).toContain('provenance 缺失')
    expect(text).toContain('schemaPass 缺失')
  })

  it('quote 不在 sourceText 中 → 伪造引用拒绝', () => {
    const run = goodRun({ t0: { quote: 'this sentence is not in the source' } })
    const n = normalizeIntegrityRecord(run)
    expect(n.ok).toBe(false)
    expect(n.errors.join('\n')).toContain('逐字核验失败')
  })

  it('sourceOrigin 非 user_directed_fetch → 拒绝（抓取 ≠ 采集）', () => {
    const run = goodRun({ fetch: { origin: 'commercial_source' } })
    const n = normalizeIntegrityRecord(run)
    expect(n.ok).toBe(false)
    expect(n.errors.join('\n')).toContain('sourceOrigin 必须是')
    expect(ALLOWED_SOURCE_ORIGINS).toEqual(['user_directed_fetch'])
  })

  it('私网 sourceUrl → 拒绝', () => {
    const run = goodRun({ fetch: { url: 'http://127.0.0.1/admin' } })
    const r = buildIntegrityPayload({ attestation: SIGNED, runs: [run] })
    expect(r.ok).toBe(false)
    expect(r.errors.join('\n')).toContain('回环/私网')
  })

  it('两条完全重复的证据 → 拒绝（不允许复制凑样本）', () => {
    const r = buildIntegrityPayload({ attestation: SIGNED, runs: [goodRun(), goodRun()] })
    expect(r.ok).toBe(false)
    expect(r.errors.join('\n')).toContain('完全重复')
  })
})

describe('证据导出 · outcome', () => {
  it('合法事件可产出并被官方校验器接受', () => {
    const r = buildOutcomePayload({
      attestation: SIGNED,
      rows: [
        { event: 'sent', refId: 'smtp-001', occurredAt: '2026-11-12', source: 'smtp-log' },
        { event: 'bounced', refId: 'smtp-002', occurredAt: '2026-11-12', source: 'smtp-bounce-log' },
      ],
    })
    expect(r.ok).toBe(true)
    expect(r.payload.events).toHaveLength(2)
  })

  it('refId 重复 → 拒绝', () => {
    const r = buildOutcomePayload({
      attestation: SIGNED,
      rows: [
        { event: 'sent', refId: 'smtp-001', occurredAt: '2026-11-12', source: 'smtp-log' },
        { event: 'bounced', refId: 'smtp-001', occurredAt: '2026-11-12', source: 'smtp-log' },
      ],
    })
    expect(r.ok).toBe(false)
    expect(r.errors.join('\n')).toContain('refId 重复')
  })

  it('非法事件类型 / 缺 source → 拒绝', () => {
    const r = buildOutcomePayload({
      attestation: SIGNED,
      rows: [{ event: 'opened', refId: 'x-001', occurredAt: '2026-11-12' }],
    })
    expect(r.ok).toBe(false)
    const text = r.errors.join('\n')
    expect(text).toContain('sent / bounced / replied')
    expect(text).toContain('source 缺失')
  })

  it('空 events 拒绝', () => {
    const r = buildOutcomePayload({ attestation: SIGNED, rows: [] })
    expect(r.ok).toBe(false)
    expect(r.errors.join('\n')).toContain('没有真实发送记录')
  })
})

describe('证据导出 · consistency', () => {
  it('两次等长运行可产出', () => {
    const r = buildConsistencyPayload({
      attestation: SIGNED,
      prevRun: [{ score: 80 }, { score: 60 }],
      currentRun: [{ score: 80 }, { score: 60 }],
    })
    expect(r.ok).toBe(true)
    expect(r.payload.prevRun).toHaveLength(2)
  })

  it('长度不等 → 拒绝（不得用长度差掩盖不一致）', () => {
    const r = buildConsistencyPayload({
      attestation: SIGNED,
      prevRun: [{ score: 80 }],
      currentRun: [{ score: 80 }, { score: 60 }],
    })
    expect(r.ok).toBe(false)
    expect(r.errors.join('\n')).toContain('数量不同')
  })

  it('空运行序列 → 拒绝', () => {
    const r = buildConsistencyPayload({ attestation: SIGNED, prevRun: [], currentRun: [] })
    expect(r.ok).toBe(false)
    expect(r.errors.join('\n')).toContain('prevRun 必须是')
  })
})
