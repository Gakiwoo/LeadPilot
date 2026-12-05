/**
 * P0-1 · 服务端「已导入客户」只读视图的行为反例。
 *
 * 核心约束：导入客户只能以服务端真实摘要的形式存在，**不得**被塞进 `companies`
 * 去冒充完整客户档案（那必须编造 sizeTier / features / scoreCard，违反「缺数据不补零」）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store/useAppStore'

afterEach(() => { vi.unstubAllGlobals() })

const respond = (body: unknown) => ({
  ok: true, status: 200, text: async () => JSON.stringify(body),
})

describe('P0-1 · 服务端导入客户只读视图', () => {
  it('在线时只保存服务端返回的摘要，不把导入客户塞进 companies', async () => {
    vi.stubGlobal('fetch', async () => respond({
      ok: true, count: 1,
      companies: [{
        domain: 'acme.example', companyName: 'Acme Trading', country: 'Germany', status: 'new',
        missingSource: false, hasJudgement: false, piiFields: ['contact_email'],
        contactGrade: 'B', hasSource: true,
      }],
    }))

    await useAppStore.getState().loadServerCompanies()
    const s = useAppStore.getState()
    expect(s.serverCompaniesStatus).toBe('ok')
    expect(s.serverCompanies).toHaveLength(1)
    expect(s.serverCompanies[0]?.domain).toBe('acme.example')
    // 关键：导入客户不得混入本地客户库（Company 需要 features / scoreCard，硬映射就是编造）
    expect(s.companies.some((c) => c.domain === 'acme.example')).toBe(false)
  })

  it('云端不可达时标 offline，且不清空已加载的列表', async () => {
    vi.stubGlobal('fetch', async () => respond({
      ok: true, count: 1,
      companies: [{
        domain: 'keep.example', companyName: 'Keep BV', country: 'NL', status: 'new',
        missingSource: false, hasJudgement: false, piiFields: [],
      }],
    }))
    await useAppStore.getState().loadServerCompanies()
    expect(useAppStore.getState().serverCompanies).toHaveLength(1)

    vi.stubGlobal('fetch', async () => { throw new Error('ECONNREFUSED') })
    await useAppStore.getState().loadServerCompanies()
    const s = useAppStore.getState()
    expect(s.serverCompaniesStatus).toBe('offline')
    expect(s.serverCompanies).toHaveLength(1) // 短暂不可达不能让用户以为导入的客户消失了
  })

  it('服务端返回 HTML 错误页时不当作成功', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: true, status: 200, text: async () => '<html>502</html>' }))
    await useAppStore.getState().loadServerCompanies()
    expect(useAppStore.getState().serverCompaniesStatus).toBe('offline')
  })
})
