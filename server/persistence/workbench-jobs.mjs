import { pageBounds, pageRows } from '../core/pagination.mjs'

export function jobReader(values, kind = 'job') {
  return {
    activeCount() {
      let count = 0
      for (const job of values()) if (job.kind === kind && !job.archived) count++
      return count
    },
    runningJobs() {
      return structuredClone(Array.from(values()).filter((job) => job.kind === kind && job.status === 'running'))
    },
    jobList(input) {
      const archived = input?.archived === 'true'
      const jobs = Array.from(values()).filter((job) => job.kind === kind && Boolean(job.archived) === archived)
      jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
      return structuredClone(input ? pageRows(jobs, input, 'jobs') : { ok: true, jobs })
    },
  }
}

export function sqliteJobReader(db, discovery = false) {
  const table = discovery ? 'discoveries' : 'workbench'
  const kind = discovery ? 'company_search' : 'job'
  const jobs = `json_extract(payload, '$.kind') = '${kind}'`
  const archived = "coalesce(json_extract(payload, '$.archived'), 0)"
  const order = "json_extract(payload, '$.createdAt') DESC, json_extract(payload, '$.id') DESC"
  const running = "json_extract(payload, '$.status') = 'running'"
  db.exec(`CREATE INDEX IF NOT EXISTS idx_${kind}_history ON ${table} (${archived}, ${order}) WHERE ${jobs};
    CREATE INDEX IF NOT EXISTS idx_running_${kind} ON ${table} (updated_at DESC) WHERE ${jobs} AND ${running}`)
  const where = `FROM ${table} WHERE ${jobs} AND ${archived} = ?`
  const select = `SELECT payload ${where} ORDER BY ${order}`
  const list = db.prepare(select)
  const pageQuery = db.prepare(select + ' LIMIT ? OFFSET ?')
  const count = db.prepare(`SELECT count(*) AS total ${where}`)
  const active = db.prepare(`SELECT payload FROM ${table} WHERE ${jobs} AND ${running} ORDER BY updated_at DESC`)
  const parse = (row) => JSON.parse(row.payload)
  return {
    activeCount: () => count.get(0).total,
    runningJobs: () => active.all().map(parse),
    jobList(input) {
      if (!input) return { ok: true, jobs: list.all(0).map(parse) }
      const flag = Number(input.archived === 'true')
      const { page, pageSize, offset } = pageBounds(input.page)
      db.exec('SAVEPOINT job_page')
      try {
        const total = count.get(flag).total
        const jobs = pageQuery.all(flag, pageSize, offset).map(parse)
        return { ok: true, jobs, total, page, pageSize }
      } finally {
        db.exec('RELEASE job_page')
      }
    },
  }
}
