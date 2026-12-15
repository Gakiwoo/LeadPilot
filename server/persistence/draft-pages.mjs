import { pageBounds } from '../core/pagination.mjs'

const fields = ['updatedAt', 'id', 'domain', 'to', 'subject', 'version', 'draftSource']
const searchText = (domain, to, subject) => `${domain} ${to} ${subject}`.toLowerCase()
const descending = (a, b) => (a === b ? 0 : a > b ? -1 : 1)

export function draftReader(values) {
  return {
    draftByGenerationRef(ref) {
      for (const row of values()) {
        if (row.kind === 'draft' && row.generationRef === ref) return structuredClone(row)
      }
      return null
    },
    draftCount(domain) {
      let count = 0
      for (const row of values()) if (row.kind === 'draft' && row.domain === domain) count++
      return count
    },
    draftPage({ domain, query, page: requested }) {
      const { page, pageSize, offset } = pageBounds(requested)
      const rows = []
      for (const row of values()) {
        if (row.kind !== 'draft' || (domain && row.domain !== domain)) continue
        if (query && !searchText(row.domain, row.to, row.subject).includes(query)) continue
        rows.push(row)
      }
      rows.sort((a, b) => descending(a.updatedAt, b.updatedAt) || descending(a.id, b.id))
      const drafts = rows
        .slice(offset, offset + pageSize)
        .map((row) => Object.fromEntries(fields.filter((key) => row[key] !== undefined).map((key) => [key, row[key]])))
      return { ok: true, drafts, total: rows.length, page, pageSize }
    },
  }
}

export function sqliteDraftReader(db) {
  const field = (key) => `json_extract(payload, '$.${key}')`
  const kind = `${field('kind')} = 'draft'`
  const order = `${field('updatedAt')} DESC, ${field('id')} DESC`
  const searchFields = ['domain', 'to', 'subject'].map(field).join(', ')
  // Keep search metadata in the indexes so filtering never needs the draft body.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_draft_recent ON workbench (${order}, ${searchFields}) WHERE ${kind};
    CREATE INDEX IF NOT EXISTS idx_draft_domain_recent ON workbench
    (${field('domain')}, ${order}, ${field('to')}, ${field('subject')}) WHERE ${kind}`)
  db.function('draft_search_text', { deterministic: true }, searchText)
  const select = fields.map((key) => `${field(key)} AS "${key}"`).join(', ')
  function statements(byDomain, byQuery) {
    let where = `FROM workbench WHERE ${kind}`
    if (byDomain) where += ` AND ${field('domain')} = ?`
    if (byQuery) where += ` AND instr(draft_search_text(${searchFields}), ?) > 0`
    return {
      count: db.prepare(`SELECT count(*) AS total ${where}`),
      rows: db.prepare(`SELECT ${select} ${where} ORDER BY ${order} LIMIT ? OFFSET ?`),
    }
  }
  const ref = field('generationRef')
  db.exec(`CREATE INDEX IF NOT EXISTS idx_draft_generation_ref ON workbench (${ref}, updated_at DESC)
    WHERE ${kind} AND ${ref} IS NOT NULL`)
  const generation = db.prepare(`SELECT payload FROM workbench WHERE ${kind} AND ${ref} = ?
    ORDER BY updated_at DESC LIMIT 1`)
  const global = [statements(false, false), statements(false, true)]
  const customer = [statements(true, false), statements(true, true)]
  return {
    draftByGenerationRef(ref) {
      const row = generation.get(ref)
      return row ? JSON.parse(row.payload) : null
    },
    draftCount: (domain) => customer[0].count.get(domain).total,
    draftPage({ domain, query, page: requested }) {
      const { page, pageSize, offset } = pageBounds(requested)
      const sql = (domain ? customer : global)[Number(Boolean(query))]
      const args = [domain, query].filter(Boolean)
      db.exec('SAVEPOINT draft_page')
      try {
        const total = sql.count.get(...args).total
        const drafts = sql.rows.all(...args, pageSize, offset)
        for (const row of drafts) if (row.draftSource === null) delete row.draftSource
        return { ok: true, drafts, total, page, pageSize }
      } finally {
        db.exec('RELEASE draft_page')
      }
    },
  }
}
