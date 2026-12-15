/**
 * PRD 8.2 / AC-03 · 持久化存储契约
 *
 * 目标：任务游标、结果缓存、调用审计在进程重启后仍可恢复，且「额度不重复扣」。
 * 三种实现共用同一接口，health 会如实暴露 mode，绝不把 memory 说成已持久化。
 *
 *  - sqlite：Node 22 内置 node:sqlite（实验特性，零额外依赖），默认值
 *  - json  ：node:sqlite 不可用时的文件兜底，原子 rename 写入
 *  - memory：仅测试用，重启即丢
 */
import { jobReader, sqliteJobReader } from './workbench-jobs.mjs'
import { draftReader, sqliteDraftReader } from './draft-pages.mjs'
import { validateJsonState } from './schema.mjs'
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createRequire } from 'node:module'

/**
 * 必须用同步内建模块探测，不能用 `await import('node:sqlite')`：
 * Vite 的模块解析器会把动态 import 的 `node:` 前缀剥掉、重写成 `import('sqlite')`，
 * 导致 Vitest 下探测失败、createStore() 静默退到 JSON 兜底而与生产行为不一致。
 * process.getBuiltinModule（Node 22.3+）与 createRequire 都是运行时访问，不经过 Vite 重写。
 */
function probeSqlite() {
  try {
    const mod = typeof process.getBuiltinModule === 'function'
      ? process.getBuiltinModule('node:sqlite')
      : createRequire(import.meta.url)('node:sqlite')
    if (mod?.DatabaseSync) return { ctor: mod.DatabaseSync, error: null }
    return { ctor: null, error: 'node:sqlite 未提供 DatabaseSync' }
  } catch (err) {
    return { ctor: null, error: String(err?.message ?? err) }
  }
}

const probe = probeSqlite()
const SqliteDatabaseSync = probe.ctor
export const sqliteProbeError = probe.error

const clone = (v) => (v === undefined || v === null ? v : structuredClone(v))

/**
 * 点数账本的通用内存实现（memory / json 共用）。
 * state 必须是调用方持有的可变对象：{ ledgerAccounts, ledgerEntries, ledgerIdem }；
 * json 实现把 state 直接序列化到磁盘，onWrite 传入 flush 即可获得原子写入。
 * idem_key 唯一约束在这里以 Map/Object 查找模拟，SQLite 实现由 UNIQUE 索引保证。
 */
function makeLedgerTables(state, onWrite) {
  const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k)
  let inTransaction = false
  const LEDGER_KEYS = ['ledgerAccounts', 'ledgerEntries', 'ledgerIdem']
  // 只快照账本三张表：事务期间不碰 tasks/cache/audit，避免误回滚其它写入
  const snapshot = () => Object.fromEntries(LEDGER_KEYS.map((key) => [key, clone(state[key])]))
  const restore = (snap) => { for (const key of LEDGER_KEYS) state[key] = snap[key] }
  const flush = () => { if (!inTransaction) onWrite() }
  return {
    /**
     * P2 · memory / json 也提供真正的事务边界：SQLite 用 BEGIN IMMEDIATE，
     * 这里用「内存快照 + 失败回滚 + 事务末单次落盘」，保证 reserve/settle 这类
     * 多步写不会留下「账户已改、流水没写」的半写状态，也不会把半写状态刷到磁盘。
     */
    ledgerTransact(fn) {
      if (inTransaction) return fn() // 嵌套调用不重复快照
      const snap = snapshot()
      inTransaction = true
      try {
        const result = fn()
        inTransaction = false
        onWrite()
        return result
      } catch (err) {
        inTransaction = false
        restore(snap)
        try { onWrite() } catch { /* 回滚落盘失败不改变原始错误 */ }
        throw err
      }
    },
    ledgerAccount(account) { return clone(state.ledgerAccounts[account] ?? null) },
    ledgerAccountPut(account, rec) { state.ledgerAccounts[account] = clone(rec); flush() },
    ledgerEntryByIdem(key) { return clone(state.ledgerIdem[key] ?? null) },
    ledgerAppend(entry) {
      if (hasOwn(state.ledgerIdem, entry.idem_key)) return false
      const full = clone(entry)
      state.ledgerEntries.push(full)
      state.ledgerIdem[full.idem_key] = full
      flush()
      return true
    },
    ledgerEntries(refId, limit = 200) {
      return state.ledgerEntries.filter((e) => e.ref_id === refId).slice(-limit).map(clone)
    },
    ledgerAllEntries(limit = 500) { return state.ledgerEntries.slice(-limit).map(clone) },
    ledgerStats() {
      return { accounts: Object.keys(state.ledgerAccounts).length, entries: state.ledgerEntries.length }
    },
  }
}

const emptyLedgerState = () => ({ ledgerAccounts: {}, ledgerEntries: [], ledgerIdem: {} })

export function createMemoryStore(opts = {}) {
  const now = opts.now ?? (() => Date.now())
  const workbench = new Map()
  const discoveries = new Map()
  const tasks = new Map()
  const cache = new Map()
  const ledgerState = emptyLedgerState()
  const companyRecords = new Map()
  // B7 / P2-1：G2 全局黑名单与不可逆终态必须服务端持久化，不能靠调用方每次传参。
  const suppressions = new Map()
  let outcomes = []
  let audit = []
  return {
    discoveryUpsert(id, payload) { discoveries.set(id, clone(payload)) },
    workbenchUpsert(id, payload) { workbench.set(id, clone(payload)) },
    discoveryGet(id) { return clone(discoveries.get(id) ?? null) },
    workbenchGet(id) { return clone(workbench.get(id) ?? null) },
    discoveryList() { return [...discoveries.values()].map(clone) },
    workbenchList() { return [...workbench.values()].map(clone) },
    discoveryJobs: jobReader(() => discoveries.values(), 'company_search'),
    ...jobReader(() => workbench.values()),
    ...draftReader(() => workbench.values()),
    mode: 'memory',
    dbPath: null,
    ...makeLedgerTables(ledgerState, () => {}),
    taskUpsert(id, payload) { tasks.set(id, clone(payload)) },
    taskGet(id) { return clone(tasks.get(id) ?? null) },
    taskList() { return [...tasks.values()].map(clone) },
    taskDelete(id) { tasks.delete(id) },
    cacheGet(key) {
      const hit = cache.get(key)
      if (!hit) return null
      if (hit.expiresAt <= now()) { cache.delete(key); return null }
      return clone(hit.value)
    },
    cacheSet(key, value, ttlMs) { cache.set(key, { value: clone(value), expiresAt: now() + ttlMs }) },
    cacheStats() { return { entries: cache.size } },
    auditAppend(entry) { audit.push(clone(entry)); if (audit.length > 2000) audit.shift() },
    auditList(limit = 500) { return audit.slice(-limit).map(clone) },
    // v0.7.0 批量 SDR 管道：导入的客户库与发送结果事件
    companyUpsert(domain, payload) { companyRecords.set(domain, clone(payload)) },
    companyGet(domain) { return clone(companyRecords.get(domain) ?? null) },
    companyList() { return [...companyRecords.values()].map(clone) },
    companyDelete(domain) { companyRecords.delete(domain) },
    outcomeAppend(entry) { outcomes.push(clone(entry)); if (outcomes.length > 10000) outcomes.shift() },
    outcomeList(limit = 500) { return outcomes.slice(-limit).map(clone) },
    suppressionUpsert(domain, payload) { suppressions.set(domain, clone(payload)) },
    suppressionGet(domain) { return clone(suppressions.get(domain) ?? null) },
    suppressionList() { return [...suppressions.values()].map(clone) },
    close() {
      workbench.clear(); discoveries.clear(); tasks.clear(); cache.clear(); audit = []; outcomes = []; companyRecords.clear(); suppressions.clear()
      Object.assign(ledgerState, emptyLedgerState())
    },
  }
}

function createSqliteStore(opts) {
  const { dbPath, now } = opts
  const abs = resolve(dbPath)
  mkdirSync(dirname(abs), { recursive: true })
  const db = new SqliteDatabaseSync(abs)
  if (db.prepare('PRAGMA user_version').get().user_version > 1) { db.close(); throw new Error('不支持此数据库版本，拒绝修改') }
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS workbench (
      id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS discoveries (
      id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cache (
      key TEXT PRIMARY KEY, payload TEXT NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ledger_accounts (
      account TEXT PRIMARY KEY, granted INTEGER NOT NULL, held INTEGER NOT NULL,
      spent INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ledger_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      idem_key TEXT NOT NULL UNIQUE, ref_id TEXT NOT NULL, account TEXT NOT NULL,
      kind TEXT NOT NULL, amount INTEGER NOT NULL,
      granted_after INTEGER NOT NULL, held_after INTEGER NOT NULL, spent_after INTEGER NOT NULL,
      at INTEGER NOT NULL, meta TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ledger_ref ON ledger_entries(ref_id);
    CREATE TABLE IF NOT EXISTS companies (
      domain TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS outcomes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, domain TEXT NOT NULL,
      event TEXT NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_outcomes_at ON outcomes(at);
    CREATE TABLE IF NOT EXISTS suppressions (
      domain TEXT PRIMARY KEY, payload TEXT NOT NULL, at INTEGER NOT NULL
    );
  `)
  db.exec('PRAGMA user_version = 1')
  const q = {
    discoveryUpsert: db.prepare('INSERT INTO discoveries(id,payload,updated_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at'),
    workbenchUpsert: db.prepare('INSERT INTO workbench(id,payload,updated_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at'),
    discoveryGet: db.prepare('SELECT payload FROM discoveries WHERE id = ?'),
    workbenchGet: db.prepare('SELECT payload FROM workbench WHERE id = ?'),
    discoveryList: db.prepare('SELECT payload FROM discoveries ORDER BY updated_at DESC'),
    workbenchList: db.prepare('SELECT payload FROM workbench ORDER BY updated_at DESC'),
    taskUpsert: db.prepare('INSERT INTO tasks(id,payload,updated_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at'),
    taskGet: db.prepare('SELECT payload FROM tasks WHERE id = ?'),
    taskList: db.prepare('SELECT payload FROM tasks ORDER BY updated_at DESC'),
    taskDelete: db.prepare('DELETE FROM tasks WHERE id = ?'),
    cacheGet: db.prepare('SELECT payload, expires_at FROM cache WHERE key = ?'),
    cacheSet: db.prepare('INSERT INTO cache(key,payload,expires_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET payload=excluded.payload, expires_at=excluded.expires_at'),
    cacheDelete: db.prepare('DELETE FROM cache WHERE key = ?'),
    cacheCount: db.prepare('SELECT COUNT(*) AS c FROM cache'),
    auditAdd: db.prepare('INSERT INTO audit(payload,at) VALUES(?,?)'),
    auditList: db.prepare('SELECT payload FROM audit ORDER BY id DESC LIMIT ?'),
    ledgerAccountGet: db.prepare('SELECT granted, held, spent, updated_at FROM ledger_accounts WHERE account = ?'),
    ledgerAccountPut: db.prepare('INSERT INTO ledger_accounts(account,granted,held,spent,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(account) DO UPDATE SET granted=excluded.granted, held=excluded.held, spent=excluded.spent, updated_at=excluded.updated_at'),
    ledgerEntryByIdem: db.prepare('SELECT * FROM ledger_entries WHERE idem_key = ?'),
    ledgerAppend: db.prepare('INSERT OR IGNORE INTO ledger_entries(idem_key,ref_id,account,kind,amount,granted_after,held_after,spent_after,at,meta) VALUES(?,?,?,?,?,?,?,?,?,?)'),
    ledgerEntries: db.prepare('SELECT * FROM ledger_entries WHERE ref_id = ? ORDER BY id DESC LIMIT ?'),
    ledgerAllEntries: db.prepare('SELECT * FROM ledger_entries ORDER BY id DESC LIMIT ?'),
    ledgerAccountCount: db.prepare('SELECT COUNT(*) AS c FROM ledger_accounts'),
    ledgerEntryCount: db.prepare('SELECT COUNT(*) AS c FROM ledger_entries'),
    companyUpsert: db.prepare('INSERT INTO companies(domain,payload,updated_at) VALUES(?,?,?) ON CONFLICT(domain) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at'),
    companyGet: db.prepare('SELECT payload FROM companies WHERE domain = ?'),
    companyList: db.prepare('SELECT payload FROM companies ORDER BY updated_at ASC'),
    companyDelete: db.prepare('DELETE FROM companies WHERE domain = ?'),
    outcomeAdd: db.prepare('INSERT INTO outcomes(domain,event,payload,at) VALUES(?,?,?,?)'),
    outcomeList: db.prepare('SELECT payload FROM outcomes ORDER BY id DESC LIMIT ?'),
    suppressionUpsert: db.prepare('INSERT INTO suppressions(domain,payload,at) VALUES(?,?,?) ON CONFLICT(domain) DO UPDATE SET payload=excluded.payload, at=excluded.at'),
    suppressionGet: db.prepare('SELECT payload FROM suppressions WHERE domain = ?'),
    suppressionList: db.prepare('SELECT payload FROM suppressions ORDER BY at ASC'),
  }
  const parse = (row) => { try { return JSON.parse(row.payload) } catch { return null } }
  const parseEntry = (row) => {
    if (!row) return null
    let meta = {}
    try { meta = JSON.parse(row.meta) } catch { /* meta 损坏不影响流水主体 */ }
    return {
      idem_key: row.idem_key, ref_id: row.ref_id, account: row.account,
      kind: row.kind, amount: Number(row.amount),
      granted_after: Number(row.granted_after), held_after: Number(row.held_after),
      spent_after: Number(row.spent_after), at: Number(row.at), meta,
    }
  }
  const ledgerTables = {
    /** 账本写操作必须原子：BEGIN IMMEDIATE 保证并发下账户余额与流水一致 */
    ledgerTransact(fn) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const result = fn()
        db.exec('COMMIT')
        return result
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    },
    ledgerAccount(account) {
      const row = q.ledgerAccountGet.get(account)
      return row ? { account, granted: Number(row.granted), held: Number(row.held), spent: Number(row.spent), updated_at: Number(row.updated_at) } : null
    },
    ledgerAccountPut(account, rec) {
      q.ledgerAccountPut.run(account, rec.granted, rec.held, rec.spent, rec.updated_at)
    },
    ledgerEntryByIdem(key) { return parseEntry(q.ledgerEntryByIdem.get(key)) },
    ledgerAppend(e) {
      const r = q.ledgerAppend.run(e.idem_key, e.ref_id, e.account, e.kind, e.amount,
        e.granted_after, e.held_after, e.spent_after, e.at, JSON.stringify(e.meta ?? {}))
      return Number(r.changes) === 1
    },
    ledgerEntries(refId, limit = 200) { return q.ledgerEntries.all(refId, limit).map(parseEntry).reverse() },
    ledgerAllEntries(limit = 500) { return q.ledgerAllEntries.all(limit).map(parseEntry).reverse() },
    ledgerStats() {
      return {
        accounts: Number(q.ledgerAccountCount.get()?.c ?? 0),
        entries: Number(q.ledgerEntryCount.get()?.c ?? 0),
      }
    },
  }
  return {
    discoveryUpsert(id, payload) { q.discoveryUpsert.run(id, JSON.stringify(payload), now()) },
    workbenchUpsert(id, payload) { q.workbenchUpsert.run(id, JSON.stringify(payload), now()) },
    discoveryGet(id) { const row = q.discoveryGet.get(id); return row ? parse(row) : null },
    workbenchGet(id) { const row = q.workbenchGet.get(id); return row ? parse(row) : null },
    discoveryList() { return q.discoveryList.all().map(parse).filter(Boolean) },
    workbenchList() { return q.workbenchList.all().map(parse).filter(Boolean) },
    discoveryJobs: sqliteJobReader(db, true),
    ...sqliteJobReader(db),
    ...sqliteDraftReader(db),
    mode: 'sqlite',
    dbPath: abs,
    ...ledgerTables,
    taskUpsert(id, payload) { q.taskUpsert.run(id, JSON.stringify(payload), now()) },
    taskGet(id) { const row = q.taskGet.get(id); return row ? parse(row) : null },
    taskList() { return q.taskList.all().map(parse).filter(Boolean) },
    taskDelete(id) { q.taskDelete.run(id) },
    cacheGet(key) {
      const row = q.cacheGet.get(key)
      if (!row) return null
      if (Number(row.expires_at) <= now()) { q.cacheDelete.run(key); return null }
      return parse(row)
    },
    cacheSet(key, value, ttlMs) { q.cacheSet.run(key, JSON.stringify(value), now() + ttlMs) },
    cacheStats() { return { entries: Number(q.cacheCount.get()?.c ?? 0) } },
    auditAppend(entry) { q.auditAdd.run(JSON.stringify(entry), now()) },
    auditList(limit = 500) { return q.auditList.all(limit).map(parse).filter(Boolean).reverse() },
    companyUpsert(domain, payload) { q.companyUpsert.run(domain, JSON.stringify(payload), now()) },
    companyGet(domain) { const row = q.companyGet.get(domain); return row ? parse(row) : null },
    companyList() { return q.companyList.all().map(parse).filter(Boolean) },
    companyDelete(domain) { q.companyDelete.run(domain) },
    outcomeAppend(entry) {
      q.outcomeAdd.run(String(entry.domain ?? ''), String(entry.event ?? ''), JSON.stringify(entry), Number(entry.at ?? now()))
    },
    outcomeList(limit = 500) { return q.outcomeList.all(limit).map(parse).filter(Boolean).reverse() },
    suppressionUpsert(domain, payload) { q.suppressionUpsert.run(domain, JSON.stringify(payload), Number(payload?.at ?? now())) },
    suppressionGet(domain) { const row = q.suppressionGet.get(domain); return row ? parse(row) : null },
    suppressionList() { return q.suppressionList.all().map(parse).filter(Boolean) },
    close() { db.close() },
  }
}

function createJsonStore(opts) {
  const { filePath, now } = opts
  const abs = resolve(filePath)
  let state = { schemaVersion: 1, workbench: {}, discoveries: {}, tasks: {}, cache: {}, audit: [], companies: {}, outcomes: [], suppressions: {}, ...emptyLedgerState() }
  if (existsSync(abs)) {
    try {
      const loaded = validateJsonState(JSON.parse(readFileSync(abs, 'utf8')))
      const ledger = emptyLedgerState()
      state = {
        schemaVersion: 1,
        workbench: loaded.workbench ?? {},
        discoveries: loaded.discoveries ?? {},
        tasks: loaded.tasks ?? {}, cache: loaded.cache ?? {}, audit: loaded.audit ?? [],
        companies: loaded.companies ?? {}, outcomes: loaded.outcomes ?? [],
        suppressions: loaded.suppressions ?? {},
        ledgerAccounts: loaded.ledgerAccounts ?? ledger.ledgerAccounts,
        ledgerEntries: loaded.ledgerEntries ?? ledger.ledgerEntries,
        ledgerIdem: loaded.ledgerIdem ?? ledger.ledgerIdem,
      }
    } catch (err) {
      throw new Error(`存储文件损坏或版本不支持，拒绝重建或覆盖：${String(err?.message ?? err)}`)
    }
  }
  function flush() {
    mkdirSync(dirname(abs), { recursive: true })
    const tmp = `${abs}.tmp`
    writeFileSync(tmp, JSON.stringify(state), 'utf8')
    renameSync(tmp, abs)
  }
  return {
    discoveryUpsert(id, payload) { state.discoveries[id] = clone(payload); flush() },
    workbenchUpsert(id, payload) { state.workbench[id] = clone(payload); flush() },
    discoveryGet(id) { return clone(state.discoveries[id] ?? null) },
    workbenchGet(id) { return clone(state.workbench[id] ?? null) },
    discoveryList() { return Object.values(state.discoveries).map(clone) },
    workbenchList() { return Object.values(state.workbench).map(clone) },
    discoveryJobs: jobReader(() => Object.values(state.discoveries), 'company_search'),
    ...jobReader(() => Object.values(state.workbench)),
    ...draftReader(() => Object.values(state.workbench)),
    mode: 'json',
    dbPath: abs,
    ...makeLedgerTables(state, flush),
    taskUpsert(id, payload) { state.tasks[id] = clone(payload); flush() },
    taskGet(id) { return clone(state.tasks[id] ?? null) },
    taskList() { return Object.values(state.tasks).map(clone) },
    taskDelete(id) { delete state.tasks[id]; flush() },
    cacheGet(key) {
      const hit = state.cache[key]
      if (!hit) return null
      if (hit.expiresAt <= now()) { delete state.cache[key]; flush(); return null }
      return clone(hit.value)
    },
    cacheSet(key, value, ttlMs) { state.cache[key] = { value: clone(value), expiresAt: now() + ttlMs }; flush() },
    cacheStats() { return { entries: Object.keys(state.cache).length } },
    auditAppend(entry) {
      state.audit.push(clone(entry))
      if (state.audit.length > 2000) state.audit.shift()
      flush()
    },
    auditList(limit = 500) { return state.audit.slice(-limit).map(clone) },
    companyUpsert(domain, payload) { state.companies[domain] = clone(payload); flush() },
    companyGet(domain) { return clone(state.companies[domain] ?? null) },
    companyList() { return Object.values(state.companies).map(clone) },
    companyDelete(domain) { delete state.companies[domain]; flush() },
    outcomeAppend(entry) {
      state.outcomes.push(clone(entry))
      if (state.outcomes.length > 10000) state.outcomes.shift()
      flush()
    },
    outcomeList(limit = 500) { return state.outcomes.slice(-limit).map(clone) },
    suppressionUpsert(domain, payload) { state.suppressions[domain] = clone(payload); flush() },
    suppressionGet(domain) { return clone(state.suppressions[domain] ?? null) },
    suppressionList() { return Object.values(state.suppressions).map(clone) },
    close() { flush() },
  }
}

/** 选择实现。sqlite 不可用时明确回退并标注 mode=json，绝不静默降级为 memory。 */
export function createStore(opts = {}) {
  const mode = opts.mode ?? process.env.LEADPILOT_STORE ?? 'sqlite'
  const dbPath = opts.dbPath ?? process.env.LEADPILOT_DB_PATH ?? './data/leadpilot.db'
  const now = opts.now ?? (() => Date.now())
  if (mode === 'memory') return createMemoryStore({ now })
  if (mode === 'json') return createJsonStore({ filePath: dbPath, now })
  if (mode === 'sqlite' && !SqliteDatabaseSync) {
    // eslint-disable-next-line no-console
    console.warn(`[LeadPilot] node:sqlite 不可用（${sqliteProbeError ?? 'unknown'}），回退 JSON 文件持久化。`)
    return createJsonStore({ filePath: dbPath.replace(/\.db$/, '.json'), now })
  }
  return createSqliteStore({ dbPath, now })
}

export const sqliteAvailable = Boolean(SqliteDatabaseSync)
