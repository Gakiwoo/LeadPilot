import { pageRows } from '../core/pagination.mjs'
import { emailKey, emailBlocked } from '../core/email-policy.mjs'
import { randomUUID } from 'node:crypto'
import { normalizeDomain, isDomain } from './batch.mjs'
import { validateEmailDraft } from '../core/protocol.mjs'
import { customerEvidence, customerWorkflow } from '../core/customer-evidence.mjs'

const failure = (reason) => ({ ok: false, code: 'WORKBENCH_INVALID', reason })
const terminal = (rec) => customerWorkflow.terminalStatuses.includes(rec.status)
const stopped = (rec) => terminal(rec) || ['won', 'not_interested'].includes(rec.status)
export function createWorkbench({
  store,
  batch,
  now = () => Date.now(),
  emailVerifier,
  autoRun = true,
  schedule = (fn, ms) => setTimeout(fn, ms),
} = {}) {
  const timers = new Map()
  const processing = new Set()
  const verifying = new Set()
  let closed = false
  const stamp = () => new Date(now()).toISOString()
  const read = (domain) => {
    const normalized = normalizeDomain(String(domain ?? ''))
    return isDomain(normalized) ? store.companyGet(normalized) : null
  }
  const entities = (kind) => store.workbenchList().filter((e) => e.kind === kind)
  const saveJob = (job) => {
    job.updatedAt = stamp()
    store.workbenchUpsert(`job:${job.id}`, job)
    return job
  }
  const jobById = (id) => store.workbenchGet(`job:${id}`)
  const draftById = (id) => store.workbenchGet(`draft:${id}`)
  const jobSummary = (job) => ({
    ...job,
    summary: Object.fromEntries(
      ['pending', 'running', 'succeeded', 'degraded', 'failed'].map((s) => [
        s,
        job.items.filter((i) => i.status === s).length,
      ]),
    ),
  })
  for (const job of entities('job').filter((j) => j.status === 'running')) {
    job.status = 'paused'
    job.items = job.items.map((i) => (i.status === 'running' ? { ...i, status: 'pending', uncertain: true } : i))
    job.note = '服务重启，保留当前条目及请求标识；请继续或核对已保存结果'
    saveJob(job)
  }
  const draftsFor = (domain) =>
    entities('draft')
      .filter((d) => d.domain === domain)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
  const nextAction = (rec) => {
    if (stopped(rec) || rec.status === 'bounced') return '停止跟进'
    if (rec.nextFollowAt && rec.nextFollowAt <= new Date(now() + 8 * 3600000).toISOString().slice(0, 10))
      return '今天跟进'
    if (['sent', 'delivered', 'opened'].includes(rec.status)) return '等待回复'
    if (['replied', 'interested', 'quoted'].includes(rec.status)) return '人工跟进'
    if (rec.missingSource || !rec.rawText) return '补官网资料'
    if (!rec.contactEmail) return '查找邮箱'
    if (!rec.judgement) return '研判资料'
    if (!rec.latestDraftId) return '生成草稿'
    return '审核草稿'
  }
  function companySummary(rec) {
    const score = customerEvidence(rec)
    return {
      domain: rec.domain,
      companyName: rec.companyName,
      country: rec.country,
      status: rec.status,
      ownerId: rec.ownerId ?? '',
      owner: rec.owner ?? '',
      contactEmail: rec.contactEmail || '',
      contactGrade: rec.contactGrade ?? 'C',
      hasSource: Boolean(!rec.missingSource && rec.rawText),
      hasJudgement: Boolean(rec.judgement),
      note: rec.note ?? '',
      nextFollowAt: rec.nextFollowAt ?? '',
      lastContactAt: rec.lastContactAt ?? null,
      productHint: rec.productHint ?? '',
      nextAction: nextAction(rec),
      score: score.composite,
      coveredDimensions: score.coveredDimensions,
      crmRevision: rec.crmRevision ?? 0,
      latestDraftId: rec.latestDraftId ?? null,
      discoveryOrigin: rec.discoveryOrigin ?? rec.origin,
      generationAttemptedAt: rec.generationAttemptedAt ?? null,
    }
  }
  function companies(input = {}) {
    const query = String(input.query ?? '')
      .toLowerCase()
      .trim()
    const status = String(input.status ?? '')
    const page = Math.max(1, Math.trunc(Number(input.page) || 1))
    const all = store
      .companyList()
      .filter(
        (c) =>
          (!query ||
            `${c.companyName} ${c.domain} ${c.country} ${c.contactEmail ?? ''}`.toLowerCase().includes(query)) &&
          (!status || c.status === status),
      )
      .map(companySummary)
    all.sort(
      (a, b) => (a.nextFollowAt || '9999').localeCompare(b.nextFollowAt || '9999') || a.domain.localeCompare(b.domain),
    )
    return { ok: true, total: all.length, page, pageSize: 25, companies: all.slice((page - 1) * 25, page * 25) }
  }
  function company(domain, options = {}) {
    const rec = read(domain)
    if (!rec) return failure('客户不存在')
    return {
      ok: true,
      company: {
        ...rec,
        emailVerification: rec.emailVerification?.email === rec.contactEmail ? rec.emailVerification : undefined,
        crmRevision: rec.crmRevision ?? 0,
        scoreCard: customerEvidence(rec),
        nextAction: nextAction(rec),
        draftCount: draftsFor(rec.domain).length,
        drafts: options.drafts === false ? [] : draftsFor(rec.domain),
      },
    }
  }
  function updateCompany(domain, input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return failure('请求内容必须为对象')
    const rec = read(domain)
    if (!rec) return failure('客户不存在')
    if (input.expectedRevision !== (rec.crmRevision ?? 0)) return failure('客户资料已被更新，请刷新后再保存')
    const patch = {}
    for (const [key, limit] of Object.entries({ companyName: 200, country: 80, productHint: 120, note: 5000 })) {
      if (input[key] === undefined) continue
      if (typeof input[key] !== 'string' || input[key].length > limit || (key === 'companyName' && !input[key].trim()))
        return failure(`${key} 格式或长度不合法`)
      patch[key] = input[key].trim()
    }
    if (input.nextFollowAt !== undefined) {
      const date = input.nextFollowAt
      if (
        typeof date !== 'string' ||
        (date &&
          (!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
            !Number.isFinite(Date.parse(date)) ||
            new Date(date).toISOString().slice(0, 10) !== date))
      )
        return failure('下次跟进日期不合法')
      if (date && stopped(rec)) return failure('已停止联系的客户不能设置跟进提醒')
      patch.nextFollowAt = date
    }
    if (input.contactEmail !== undefined) {
      const email = String(input.contactEmail).trim().toLowerCase()
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return failure('联系人邮箱格式不正确')
      if (email && emailBlocked(store, email)) return failure('该邮箱已有明确无效的验证结果，请先重新核验')
      if (email && (rec.bouncedEmails ?? []).includes(email)) return failure('该邮箱已有退信记录，不能再次选用')
      if (email !== String(rec.contactEmail ?? '').toLowerCase()) {
        if (terminal(rec)) return failure('终态客户不可更换联系人')
        patch.contactEmail = email
        patch.contactGrade = 'C'
        patch.gradeSource = 'default_conservative'
        patch.contactName = ''
        patch.selectedContactSource = { origin: 'manual', at: stamp() }
        patch.piiFields = [...new Set([...(rec.piiFields ?? []), 'contact_email'])]
      }
    }
    store.companyUpsert(rec.domain, { ...rec, ...patch, crmRevision: (rec.crmRevision ?? 0) + 1, updatedAt: stamp() })
    return company(rec.domain)
  }
  function recordOutcome(domain, input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return failure('请求内容必须为对象')
    const rec = read(domain)
    if (!rec) return failure('客户不存在')
    if (typeof input.eventId !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(input.eventId))
      return failure('结果回写必须带稳定的 eventId')
    const prior = store.workbenchGet(`outcome:${input.eventId}`)
    if (prior)
      return prior.domain === rec.domain && prior.event === input.event
        ? { ok: true, duplicate: true }
        : failure('eventId 已用于其他结果')
    if (terminal(rec)) return failure('该客户为不可逆终态，禁止继续流转')
    if (typeof input.note !== 'string' || input.note.length > 2000) return failure('请提供结果备注，最多 2000 字')
    const from = Object.hasOwn(customerWorkflow.manualTransitions, input.event)
      ? customerWorkflow.manualTransitions[input.event]
      : null
    if (from) {
      if (
        input.event === 'new' &&
        (!rec.contactEmail ||
          rec.contactGrade === 'D' ||
          !rec.lastBouncedEmail ||
          rec.contactEmail.toLowerCase() === rec.lastBouncedEmail.toLowerCase() ||
          (rec.bouncedEmails ?? []).includes(rec.contactEmail.toLowerCase()))
      )
        return failure('退信客户须先选用另一个未退信邮箱，再人工确认重新开发')
      if (input.confirmed !== true || !from.includes(rec.status))
        return failure('请人工确认，且客户必须处于允许的前置阶段')
      const next = {
        ...rec,
        status: input.event,
        crmRevision: (rec.crmRevision ?? 0) + 1,
        statusLog: [
          ...(rec.statusLog ?? []),
          { from: rec.status, to: input.event, at: stamp(), automated: false, note: input.note, operator: '本地用户' },
        ],
      }
      if (['won', 'not_interested'].includes(input.event)) next.nextFollowAt = ''
      store.companyUpsert(rec.domain, next)
    } else {
      const r = batch.importOutcomes({
        events: [{ domain: rec.domain, event: input.event, confirmed: input.confirmed, note: input.note }],
      })
      if (!r.applied?.length) return failure(r.rejected?.[0]?.reasons?.join('；') ?? '结果回写失败')
      if (terminal(read(rec.domain))) store.companyUpsert(rec.domain, { ...read(rec.domain), nextFollowAt: '' })
    }
    store.workbenchUpsert(`outcome:${input.eventId}`, {
      kind: 'recorded_outcome',
      id: input.eventId,
      domain: rec.domain,
      event: input.event,
      at: stamp(),
    })
    return { ok: true }
  }
  function metrics() {
    const all = store.companyList()
    const logs = all.flatMap((c) => (c.statusLog ?? []).map((l) => ({ ...l, domain: c.domain })))
    const count = (event) => new Set(logs.filter((l) => l.to === event).map((l) => l.domain)).size
    const today = new Date(now() + 8 * 3600000).toISOString().slice(0, 10)
    return {
      ok: true,
      total: all.length,
      sent: count('sent'),
      replied: count('replied'),
      bounced: count('bounced'),
      interested: count('interested'),
      won: count('won'),
      due: all.filter((c) => c.nextFollowAt && c.nextFollowAt <= today && !stopped(c) && c.status !== 'bounced').length,
      hasOutcomes: logs.some((l) => ['sent', 'replied', 'bounced'].includes(l.to)),
      note: '按真实客户状态日志中的唯一公司统计；草稿导出不计入已发送。',
    }
  }
  function createJob(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return failure('请求内容必须为对象')
    if (!['judge', 'generate', 'fetch', 'contacts'].includes(input.type)) return failure('任务类型不支持')
    if (
      !Array.isArray(input.domains) ||
      !input.domains.length ||
      input.domains.length > 500 ||
      input.domains.some((d) => typeof d !== 'string')
    )
      return failure('请选择 1–500 家客户')
    const domains = [...new Set(input.domains.map(normalizeDomain))]
    if (domains.some((d) => !read(d) || stopped(read(d)))) return failure('客户不存在或已停止联系，请调整选择')
    const job = saveJob({
      kind: 'job',
      id: randomUUID(),
      type: input.type,
      status: 'paused',
      createdAt: stamp(),
      items: domains.map((domain) => ({ domain, status: 'pending', attempts: 0, reason: '' })),
    })
    return { ok: true, job: jobSummary(job) }
  }
  function wake(id) {
    if (!autoRun || closed || timers.has(id)) return
    timers.set(
      id,
      schedule(() => {
        timers.delete(id)
        void step(id).catch(() => {
          const job = jobById(id)
          if (job && !closed) {
            job.status = 'paused'
            job.note = '处理异常，进度已保存，请刷新检查后继续'
            saveJob(job)
          }
        })
      }, 250),
    )
  }
  function control(id, action) {
    const job = jobById(id)
    if (!job) return failure('批次不存在')
    if (job.archived) return failure('请先恢复归档批次')
    if (action === 'pause') {
      if (job.status === 'running') {
        job.status = 'paused'
        saveJob(job)
      }
    } else if (action === 'resume' || action === 'retry-failed') {
      if (processing.has(id)) return failure('当前条目仍在执行，请稍后继续')
      if (action === 'retry-failed')
        job.items = job.items.map((i) =>
          ['failed', 'degraded'].includes(i.status) ? { ...i, status: 'pending', uncertain: false } : i,
        )
      if (!job.items.some((i) => i.status === 'pending')) return failure('没有待处理项目；重试只处理失败或降级项目')
      job.status = 'running'
      saveJob(job)
      wake(id)
    } else return failure('不支持的批次操作')
    return { ok: true, job: jobSummary(job) }
  }
  async function step(id) {
    let job = jobById(id)
    if (closed || !job || job.status !== 'running' || processing.size) {
      if (!closed && job?.status === 'running') wake(id)
      return
    }
    const item = job.items.find((i) => i.status === 'pending')
    if (!item) {
      job.status = 'completed'
      saveJob(job)
      return
    }
    processing.add(id)
    item.status = 'running'
    if (!item.uncertain) item.attempts++
    item.uncertain = false
    const ref = `${job.id}:${item.domain}:a${item.attempts}`
    saveJob(job)
    let outcome = { status: 'failed', reason: '客户不存在或已停止联系' }
    try {
      const rec = read(item.domain)
      if (rec && !stopped(rec)) {
        let result
        if (job.type === 'generate') {
          result = await batch.generateDrafts({ domains: [item.domain], batchId: ref })
          const row = result.items?.[0]
          outcome = {
            status: row?.bucket ?? 'failed',
            reason: row?.reason ?? result.reason ?? '',
            draftId: row?.draftId ?? null,
          }
        } else if (job.type === 'judge') {
          result = await batch.runJudgeBatch({ domains: [item.domain], batchId: ref })
          const row = result.items?.[0]
          outcome = { status: row?.bucket ?? 'failed', reason: row?.reason ?? result.reason ?? '' }
        } else if (job.type === 'contacts') {
          result = await batch.discoverContacts({ domain: item.domain })
          outcome = {
            status: result.ok && result.candidates?.length ? 'succeeded' : 'failed',
            reason: result.ok
              ? `发现 ${result.candidates?.length ?? 0} 个邮箱，需人工选用`
              : (result.reason ?? '联系人发现失败'),
          }
        } else {
          result = await batch.fetchSources({ domains: [item.domain], limit: 1 })
          outcome = {
            status: result.items?.[0]?.ok ? 'succeeded' : 'failed',
            reason: result.items?.[0]?.reason ?? result.reason ?? '',
          }
        }
      }
    } catch {
      outcome = { status: 'failed', reason: '请求失败，已保留进度；可单独重试' }
    } finally {
      processing.delete(id)
      if (!closed) {
        job = jobById(id)
        Object.assign(
          job.items.find((i) => i.domain === item.domain),
          outcome,
          { finishedAt: stamp() },
        )
        if (!job.items.some((i) => i.status === 'pending')) job.status = 'completed'
        saveJob(job)
        if (job.status === 'running') wake(id)
      }
    }
  }
  function editDraft(id, input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return failure('请求内容必须为对象')
    const draft = draftById(id)
    if (!draft) return failure('草稿不存在')
    if (input.expectedVersion !== draft.version) {
      if (input.subject === draft.subject && input.body === draft.body) return { ok: true, draft }
      return { ok: false, code: 'DRAFT_CONFLICT', reason: '草稿已有新版本；本机文字已保留，请核对服务端版本后处理' }
    }
    if (
      typeof input.subject !== 'string' ||
      typeof input.body !== 'string' ||
      input.subject.length > 500 ||
      input.body.length > 30000
    )
      return failure('主题或正文格式不合法或超长')
    if (input.subject === draft.subject && input.body === draft.body) return { ok: true, draft }
    const version = draft.version + 1
    const errors = validateEmailDraft({ subject: input.subject, body: input.body }).errors
    const next = {
      ...draft,
      subject: input.subject,
      body: input.body,
      version,
      updatedAt: stamp(),
      validationErrors: errors,
      versions: [
        ...draft.versions,
        { version, subject: input.subject, body: input.body, at: stamp(), reason: '人工编辑' },
      ].slice(-30),
    }
    store.workbenchUpsert(`draft:${id}`, next)
    return { ok: true, draft: next }
  }
  function exportDrafts(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return failure('请求内容必须为对象')
    if (!Array.isArray(input.items) || !input.items.length || input.items.length > 100)
      return failure('请选择 1–100 份草稿')
    const resolved = []
    const unique = new Set()
    for (const item of input.items) {
      const draft = draftById(item.id)
      if (!draft || draft.version !== item.version || unique.has(item.id))
        return failure('草稿已变化、不存在或重复，请刷新并重新确认')
      const rec = read(draft.domain)
      if (!rec || stopped(rec)) return failure('客户已停止联系，不能导出草稿')
      if (
        draft.sourceSnapshot &&
        (draft.sourceSnapshot.url !== rec.sourceUrl ||
          (draft.sourceSnapshot.hash && rec.sourceHash
            ? draft.sourceSnapshot.hash !== rec.sourceHash
            : draft.sourceSnapshot.fetchedAt !== rec.fetchedAt))
      )
        return failure('官网资料已更新，请核对并重新生成草稿')
      unique.add(item.id)
      resolved.push({
        ...draft,
        grade: rec.contactGrade,
        confirmed: item.confirmed === true,
        sender: input.sender,
        footer: input.footer,
      })
    }
    const result = batch.exportDrafts({ items: resolved })
    if (result.ok) {
      for (const [index, allowed] of resolved.entries()) {
        if (result.blocked?.some((b) => b.index === index)) continue
        const draft = draftById(allowed.id)
        store.workbenchUpsert(`draft:${draft.id}`, {
          ...draft,
          exports: [...(draft.exports ?? []), { at: stamp(), version: draft.version }].slice(-100),
        })
      }
    }
    return result
  }
  return {
    assignOwner(domain, input, actor, members = []) {
      const rec = read(domain)
      if (!rec || !input || typeof input.ownerId !== 'string' || !actor || actor.role === 'viewer')
        return failure('客户、成员或权限不合法')
      if (input.expectedRevision !== (rec.crmRevision ?? 0)) return failure('负责人已变化，请刷新后重试')
      const member = members.find((m) => m.id === input.ownerId)
      if (input.ownerId && (!member || member.role === 'viewer')) return failure('负责人必须为当前团队的管理员或编辑者')
      if (actor.role !== 'admin' && (input.ownerId !== actor.id || (rec.ownerId && rec.ownerId !== actor.id)))
        return failure('只能领取未分配客户；转交或释放客户需管理员操作')
      store.companyUpsert(rec.domain, {
        ...rec,
        ownerId: input.ownerId,
        owner: member?.name ?? '',
        crmRevision: (rec.crmRevision ?? 0) + 1,
        assignmentLog: [
          ...(rec.assignmentLog ?? []),
          { from: rec.ownerId ?? '', to: input.ownerId, actor: actor.id, at: stamp() },
        ].slice(-200),
      })
      return company(rec.domain)
    },
    async verifyEmail(domain) {
      const rec = read(domain)
      if (!rec?.contactEmail || !emailVerifier) return failure('请先选用邮箱')
      if (verifying.has(rec.domain)) return failure('当前邮箱正在验证，请稍后刷新')
      const email = rec.contactEmail
      verifying.add(rec.domain)
      try {
        const result = await emailVerifier.verify(email)
        const current = read(domain)
        if (!current || current.contactEmail !== email || (current.crmRevision ?? 0) !== (rec.crmRevision ?? 0))
          return failure('验证期间客户资料已变化，请重新验证')
        const prior = store.workbenchGet(emailKey(email))
        store.workbenchUpsert(emailKey(email), {
          kind: 'email_verification',
          email,
          latest: result,
          conclusive: result.status === 'unknown' ? (prior?.conclusive ?? null) : result,
        })
        store.companyUpsert(current.domain, {
          ...current,
          emailVerification: result,
          ...(result.status === 'invalid' ? { contactGrade: 'D' } : {}),
          crmRevision: (current.crmRevision ?? 0) + 1,
        })
        return { ok: true, verification: result }
      } finally {
        verifying.delete(rec.domain)
      }
    },
    companies,
    company,
    updateCompany,
    recordOutcome,
    metrics,
    createJob,
    control,
    step,
    editDraft,
    exportDrafts,
    archiveJob(id, archived) {
      const job = jobById(id)
      if (!job || typeof archived !== 'boolean') return failure('批次或归档参数不合法')
      if (job.status === 'running' || processing.has(id)) return failure('请先暂停并等待当前条目结束后再归档')
      job.archived = archived
      saveJob(job)
      return { ok: true }
    },
    jobs: (input) => {
      const jobs = entities('job')
        .filter((j) => Boolean(j.archived) === (input?.archived === 'true'))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
        .map(jobSummary)
      return input ? pageRows(jobs, input, 'jobs') : { ok: true, jobs }
    },
    getDraft(id) {
      const draft = draftById(id)
      return draft ? { ok: true, draft } : failure('草稿不存在')
    },
    draftSummaries(input = {}) {
      const query = String(input.query ?? '')
        .toLowerCase()
        .trim()
      const domain = input.domain ? normalizeDomain(String(input.domain)) : ''
      const drafts = entities('draft')
        .filter(
          (d) =>
            (!domain || d.domain === domain) &&
            (!query || `${d.domain} ${d.to} ${d.subject}`.toLowerCase().includes(query)),
        )
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))
        .map(({ id, domain, to, subject, version, updatedAt, draftSource }) => ({
          id,
          domain,
          to,
          subject,
          version,
          updatedAt,
          draftSource,
        }))
      return pageRows(drafts, input, 'drafts')
    },
    drafts: (domain) => ({
      ok: true,
      drafts: domain
        ? draftsFor(normalizeDomain(domain))
        : entities('draft').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    }),
    close() {
      closed = true
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
      for (const job of entities('job').filter((j) => j.status === 'running')) {
        job.status = 'paused'
        job.items = job.items.map((i) => (i.status === 'running' ? { ...i, status: 'pending', uncertain: true } : i))
        saveJob(job)
      }
    },
  }
}
