import { pageRows } from '../core/pagination.mjs'
import { randomUUID } from 'node:crypto'
import { normalizeDomain, isDomain } from './batch.mjs'
import { parseTargetUrl } from './fetch.mjs'

const ROLES = {
  en: { distributor: 'distributor', importer: 'importer', wholesaler: 'wholesaler' },
  de: { distributor: 'Vertrieb Händler', importer: 'Importeur', wholesaler: 'Großhändler' },
  fr: { distributor: 'distributeur', importer: 'importateur', wholesaler: 'grossiste' },
  es: { distributor: 'distribuidor', importer: 'importador', wholesaler: 'mayorista' },
}
const COUNTRIES = new Set([
  'ALL',
  'US',
  'GB',
  'DE',
  'FR',
  'ES',
  'IT',
  'NL',
  'BE',
  'PL',
  'CA',
  'AU',
  'BR',
  'MX',
  'IN',
  'JP',
  'KR',
  'SG',
  'ZA',
])
const DIRECTORY_DOMAINS = [
  'linkedin.com',
  'facebook.com',
  'instagram.com',
  'youtube.com',
  'wikipedia.org',
  'amazon.com',
  'alibaba.com',
  'made-in-china.com',
  'ebay.com',
]
const bad = (reason) => ({ ok: false, code: 'DISCOVERY_INVALID', reason })
const words = (input, max, length) =>
  Array.isArray(input) &&
  input.length > 0 &&
  input.length <= max &&
  input.every((s) => typeof s === 'string' && s.trim() && s.length <= length)
const text = (value, max) =>
  String(value ?? '')
    .replace(/<[^>]*>/g, ' ')
    .trim()
    .slice(0, max)

export function planDiscovery(input = {}) {
  if (!words(input.keywords, 3, 80)) return bad('请输入 1–3 个产品关键词，每个不超过 80 字')
  const { country = 'ALL', language = 'en', role = 'distributor', maxRequests = 5, excludes = [] } = input
  if (!COUNTRIES.has(country) || !ROLES[language]?.[role]) return bad('目标国家、语言或客户类型不受支持')
  if (!Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests > 30)
    return bad('每个任务的请求预算必须为 1–30 次')
  if (
    !Array.isArray(excludes) ||
    excludes.length > 5 ||
    excludes.some((s) => typeof s !== 'string' || !s.trim() || s.length > 40)
  )
    return bad('排除词最多 5 个，每个 1–40 字')
  const keywords = [...new Set(input.keywords.map((s) => s.trim()))]
  // Keyword variants are supplied by the user; only buyer-role terms are translated deterministically.
  const roleTerms = [...new Set([ROLES.en[role], ROLES[language][role]])]
  const queries = keywords.flatMap((keyword) => roleTerms.map((term) => `${keyword} ${term}`))
  return {
    ok: true,
    config: { keywords, country, language, role, maxRequests, excludes: excludes.map((s) => s.trim()) },
    queries,
  }
}

export function createDiscovery({
  store,
  provider,
  fetcher,
  batch,
  now = () => Date.now(),
  schedule = (fn, ms) => setTimeout(fn, ms),
  autoRun = true,
  dailyLimit = 100,
} = {}) {
  const busy = new Set()
  const timers = new Map()
  const verifying = new Set()
  let closed = false
  let providerBusy = false
  let nextRequestAt = 0
  const save = (job) => {
    job.updatedAt = new Date(now()).toISOString()
    store.discoveryUpsert(job.id, job)
    return job
  }
  const get = (id) => store.discoveryGet(id)
  const summary = (job) => {
    const { candidates, ...rest } = job
    const verified = candidates.filter((c) => c.verification?.ok).length
    const verificationAttempted = candidates.filter((c) => c.verification).length
    const accepted = candidates.filter((c) => c.status === 'accepted')
    const reviewedCount = candidates.filter((c) => c.status === 'accepted' || c.status === 'rejected').length
    const contactRecords = accepted.map((c) => store.companyGet(c.domain)).filter(Boolean)
    const contactDiscoveryAttempted = contactRecords.filter((c) => c.contactDiscovery).length
    const contactFound = contactRecords.filter((c) => c.contactDiscovery && c.discoveredContacts?.length).length
    return {
      ...rest,
      verificationAttempted,
      reviewedCount,
      contactDiscoveryAttempted,
      contactFound,
      candidateCount: candidates.length,
      verifiedCount: verified,
      acceptedCount: candidates.filter((c) => c.status === 'accepted').length,
      rejectedCount: candidates.filter((c) => c.status === 'rejected').length,
    }
  }
  // Never replay an uncertain paid request after a crash. Its reserved attempt stays consumed.
  for (const job of store.discoveryList().filter((j) => j.kind === 'company_search' && j.status === 'running')) {
    job.status = 'paused'
    job.error = '服务重启，已保留游标；上次未完成请求可能已计费，继续将占用新的一次预算'
    save(job)
  }
  function wake(id, ms = 1100) {
    if (closed || !autoRun || timers.has(id)) return
    timers.set(
      id,
      schedule(() => {
        timers.delete(id)
        void step(id).catch(() => {
          const job = get(id)
          if (job?.status === 'running') {
            job.status = 'failed'
            job.error = '任务执行异常；已保存进度，请重试'
            save(job)
          }
        })
      }, ms),
    )
  }
  function profiles() {
    return { ok: true, profiles: store.workbenchList().filter((p) => p.kind === 'target_profile' && !p.archived) }
  }
  function saveProfile(input = {}) {
    if (
      !input ||
      typeof input !== 'object' ||
      typeof input.name !== 'string' ||
      !input.name.trim() ||
      input.name.length > 80
    )
      return bad('画像名称为必填，最多 80 字')
    const planned = planDiscovery(input.config ?? {})
    if (!planned.ok) return planned
    const prior = input.id ? store.workbenchGet(`profile:${input.id}`) : null
    if (input.id && (!prior || prior.kind !== 'target_profile' || prior.archived)) return bad('画像不存在或已归档')
    if (prior && input.expectedVersion !== prior.version) return bad('画像已更新，请重新载入后保存')
    if (!prior && profiles().profiles.length >= 100) return bad('最多保存 100 个有效画像，请先归档不用的画像')
    const profile = {
      kind: 'target_profile',
      id: prior?.id ?? randomUUID(),
      name: input.name.trim(),
      config: planned.config,
      version: (prior?.version ?? 0) + 1,
      updatedAt: new Date(now()).toISOString(),
      archived: false,
    }
    store.workbenchUpsert(`profile:${profile.id}`, profile)
    return { ok: true, profile }
  }
  function archiveProfile(id, version) {
    const prior = store.workbenchGet(`profile:${id}`)
    if (!prior || prior.kind !== 'target_profile' || prior.version !== version) return bad('画像不存在或版本已变化')
    store.workbenchUpsert(`profile:${id}`, { ...prior, archived: true, version: prior.version + 1 })
    return { ok: true }
  }
  function create(input) {
    if (store.discoveryList().filter((j) => j.kind === 'company_search' && !j.archived).length >= 100)
      return bad('最多保留 100 个有效搜索任务，请先归档不用的任务')
    const profile = input?.profileId ? store.workbenchGet(`profile:${input.profileId}`) : null
    if (
      input?.profileId &&
      (!profile || profile.kind !== 'target_profile' || profile.archived || input.profileVersion !== profile.version)
    )
      return bad('画像已变化或已归档，请重新载入')
    const planned = planDiscovery(profile ? profile.config : input)
    if (!planned.ok) return planned
    if (!provider.health().configured)
      return { ok: false, code: 'SEARCH_UNCONFIGURED', reason: '请先配置服务端 LEADPILOT_BRAVE_API_KEY' }
    const job = save({
      id: randomUUID(),
      kind: 'company_search',
      createdAt: new Date(now()).toISOString(),
      config: planned.config,
      profileSnapshot: profile ? { id: profile.id, version: profile.version, name: profile.name } : null,
      queries: planned.queries,
      queryIndex: 0,
      offset: 0,
      requestsUsed: 0,
      pagesCompleted: 0,
      filteredCount: 0,
      duplicateCount: 0,
      status: 'paused',
      candidates: [],
      error: null,
    })
    return { ok: true, job: summary(job) }
  }
  function control(id, action) {
    const job = get(id)
    if (!job || job.kind !== 'company_search') return bad('搜索任务不存在')
    if (job.archived) return bad('请先恢复归档搜索任务')
    if (action === 'pause') {
      if (job.status === 'running') {
        job.status = 'paused'
        save(job)
      }
    } else if (action === 'resume') {
      if (!provider.health().configured) return bad('搜索服务尚未配置')
      if (job.status === 'completed' || job.requestsUsed >= job.config.maxRequests)
        return bad('任务已完成或预算已耗尽；请创建新任务')
      job.status = 'running'
      job.error = null
      save(job)
      wake(id)
    } else return bad('不支持的任务操作')
    return { ok: true, job: summary(job) }
  }
  async function step(id) {
    let job = get(id)
    if (closed || !job || job.status !== 'running' || busy.has(id)) return
    if (providerBusy || now() < nextRequestAt) {
      wake(id)
      return
    }
    if (job.requestsUsed >= job.config.maxRequests) {
      job.status = 'budget_exhausted'
      save(job)
      return
    }
    const dayId = `search-budget:${new Date(now() + 8 * 3600000).toISOString().slice(0, 10)}`
    const daily = get(dayId) ?? { id: dayId, kind: 'search_budget', attempts: 0 }
    if (daily.attempts >= dailyLimit) {
      job.status = 'paused'
      job.error = '服务端今日搜索请求预算已用尽，明日可继续'
      save(job)
      return
    }
    busy.add(id)
    providerBusy = true
    nextRequestAt = now() + 1100
    // Reserve both budgets durably before dispatch; ambiguity on crash never yields free retries.
    daily.attempts += 1
    store.discoveryUpsert(dayId, daily)
    job.requestsUsed += 1
    save(job)
    try {
      const query = job.queries[job.queryIndex]
      let result
      try {
        result = await provider.search({
          query,
          country: job.config.country,
          language: job.config.language,
          offset: job.offset,
        })
      } catch {
        result = { ok: false, reason: '搜索服务不可达，稍后重试' }
      }
      if (closed) return
      job = get(id) // Preserve pause/review actions made while the request was in flight.
      if (!result.ok) {
        if (job.status === 'running') job.status = 'failed'
        job.error = result.reason
        save(job)
        return
      }
      const known = new Map(job.candidates.map((c) => [c.domain, c]))
      for (const hit of result.hits ?? []) {
        const parsed = parseTargetUrl(hit.url)
        if (!parsed.ok) {
          job.filteredCount++
          continue
        }
        const url = parsed.url
        url.hash = ''
        const domain = normalizeDomain(url.hostname)
        const haystack = `${text(hit.title, 300)} ${text(hit.description, 1000)} ${url.href}`.toLowerCase()
        if (
          !isDomain(domain) ||
          DIRECTORY_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`)) ||
          /\/(news|blog|jobs|careers)(\/|$)|\.(pdf|docx?|xlsx?)$/i.test(url.pathname) ||
          job.config.excludes.some((w) => haystack.includes(w.toLowerCase()))
        ) {
          job.filteredCount++
          continue
        }
        const evidence = {
          query,
          url: url.href,
          title: text(hit.title, 300),
          snippet: text(hit.description, 1000),
          discoveredAt: new Date(now()).toISOString(),
        }
        if (known.has(domain)) {
          const c = known.get(domain)
          if (c.searchEvidence.length < 5) c.searchEvidence.push(evidence)
          job.duplicateCount++
          continue
        }
        if (job.candidates.length >= 300) {
          job.filteredCount++
          continue
        }
        const c = {
          id: randomUUID(),
          domain,
          url: url.href,
          suggestedName: text(hit.title, 200),
          status: 'pending',
          searchEvidence: [evidence],
          verification: null,
        }
        known.set(domain, c)
        job.candidates.push(c)
      }
      job.pagesCompleted++
      if (result.hasMore && job.offset < 9) job.offset++
      else {
        job.queryIndex++
        job.offset = 0
      }
      if (job.queryIndex >= job.queries.length) job.status = 'completed'
      else if (job.requestsUsed >= job.config.maxRequests) job.status = 'budget_exhausted'
      save(job)
    } finally {
      busy.delete(id)
      providerBusy = false
      if (!closed && get(id)?.status === 'running') wake(id)
    }
  }
  async function verify(id, candidateId) {
    const job = get(id)
    const candidate = job?.candidates?.find((c) => c.id === candidateId)
    if (!candidate) return bad('候选公司不存在')
    if (job.archived) return bad('请先恢复归档任务')
    const lock = `${id}:${candidateId}`
    if (verifying.has(lock)) return bad('该官网正在核验，请稍后刷新')
    if (candidate.status === 'accepted') return bad('已入库客户请在客户列表中补资料')
    verifying.add(lock)
    try {
      const result = await fetcher.fetchMany([candidate.url])
      if (closed) return bad('服务正在停止，请稍后重试')
      const page = result.fetched?.[0]
      const fresh = get(id)
      const c = fresh.candidates.find((c) => c.id === candidateId)
      if (c.status === 'accepted') return bad('该候选已入库')
      const sameSite = page && normalizeDomain(new URL(page.finalUrl).hostname) === candidate.domain
      c.verification =
        page && sameSite
          ? {
              ok: true,
              url: page.finalUrl,
              text: page.text,
              fetchedAt: page.fetchedAt,
              hash: page.hash,
              matchedKeywords: fresh.config.keywords.filter((k) => page.text.toLowerCase().includes(k.toLowerCase())),
            }
          : {
              ok: false,
              reason: page
                ? '页面跳转至其他域名，请核实官网归属'
                : (result.failed?.[0]?.reason ?? result.reason ?? '官网抓取失败'),
            }
      save(fresh)
      return { ok: Boolean(c.verification.ok), reason: c.verification.reason, candidate: c }
    } finally {
      verifying.delete(lock)
    }
  }
  function review(id, candidateId, input = {}) {
    const job = get(id)
    const c = job?.candidates?.find((c) => c.id === candidateId)
    if (!c) return bad('候选公司不存在')
    if (job.archived) return bad('请先恢复归档任务')
    if (c.status === 'accepted') return { ok: true, job: summary(job), alreadyAccepted: true }
    if (input.action === 'reject') {
      c.status = 'rejected'
      c.rejectionNote = typeof input.note === 'string' ? input.note.trim().slice(0, 1000) : ''
      c.reviewedAt = new Date(now()).toISOString()
      save(job)
      return { ok: true, job: summary(job) }
    }
    if (
      input.action !== 'accept' ||
      input.confirmed !== true ||
      !c.verification?.ok ||
      !String(c.verification.text).trim()
    )
      return bad('请先核验官网，再确认公司信息与客户匹配依据')
    if (
      typeof input.companyName !== 'string' ||
      !input.companyName.trim() ||
      input.companyName.length > 200 ||
      typeof input.note !== 'string' ||
      !input.note.trim() ||
      input.note.length > 1000
    )
      return bad('请填写公司名称及人工核验依据（最多 1000 字）')
    const country = typeof input.country === 'string' ? input.country.trim().slice(0, 80) : ''
    const imported = batch.importCompanies({
      rows: [
        {
          company_name: input.companyName.trim(),
          domain: c.domain,
          country,
          product_hint: job.config.keywords[0],
          source_url: c.verification.url,
          fetched_at: c.verification.fetchedAt,
          raw_text: c.verification.text,
          contact_grade: 'C',
        },
      ],
    })
    if (!imported.ok || imported.summary?.accepted !== 1)
      return {
        ok: false,
        code: 'DISCOVERY_IMPORT_REJECTED',
        reason: imported.duplicates?.[0]?.reason ?? imported.rejected?.[0]?.reason ?? '导入失败；已有客户不会被覆盖',
      }
    const rec = store.companyGet(c.domain)
    store.companyUpsert(c.domain, {
      ...rec,
      discoveryOrigin: 'web_search',
      discovery: {
        provider: 'brave',
        jobId: id,
        searchEvidence: c.searchEvidence,
        reviewNote: input.note.trim(),
        reviewedAt: new Date(now()).toISOString(),
        countrySource: country ? 'human_reviewed' : 'unknown',
      },
    })
    c.status = 'accepted'
    c.reviewedAt = new Date(now()).toISOString()
    save(job)
    return { ok: true, job: summary(job) }
  }
  return {
    create,
    archiveJob(id, archived) {
      const job = get(id)
      if (!job || job.kind !== 'company_search' || typeof archived !== 'boolean') return bad('任务或归档参数不合法')
      if (job.status === 'running' || busy.has(id) || [...verifying].some((key) => key.startsWith(`${id}:`)))
        return bad('请先暂停并等待当前请求结束后再归档')
      job.archived = archived
      save(job)
      return { ok: true }
    },
    profiles,
    saveProfile,
    archiveProfile,
    control,
    step,
    verify,
    review,
    health: () => ({
      ...provider.health(),
      dailyLimit,
      dailyAttempts: get(`search-budget:${new Date(now() + 8 * 3600000).toISOString().slice(0, 10)}`)?.attempts ?? 0,
    }),
    list: (input) => {
      const jobs = store
        .discoveryList()
        .filter((j) => j.kind === 'company_search' && Boolean(j.archived) === (input?.archived === 'true'))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
        .map(summary)
      return input ? pageRows(jobs, input, 'jobs') : jobs
    },
    snapshot(id, page = 1) {
      const job = get(id)
      if (!job || job.kind !== 'company_search') return bad('搜索任务不存在')
      const pageNo = Math.max(1, Math.min(15, Math.trunc(Number(page) || 1)))
      return {
        ok: true,
        job: summary(job),
        page: pageNo,
        pageSize: 20,
        candidates: job.candidates.slice((pageNo - 1) * 20, pageNo * 20).map((c) => ({
          ...c,
          existingCustomer: store.companyGet(c.domain)
            ? { status: store.companyGet(c.domain).status, companyName: store.companyGet(c.domain).companyName }
            : null,
        })),
      }
    },
    close() {
      closed = true
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
      for (const job of store.discoveryList().filter((j) => j.kind === 'company_search' && j.status === 'running')) {
        job.status = 'paused'
        save(job)
      }
    },
  }
}
