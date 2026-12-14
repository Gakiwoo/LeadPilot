import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, copyFileSync, constants, chmodSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { validateJsonState } from './schema.mjs'
const sqlite = () => createRequire(import.meta.url)('node:sqlite')
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
export function inspectSnapshot(path, format) {
  if (format === 'json') {
    validateJsonState(JSON.parse(readFileSync(path, 'utf8')))
    return true
  }
  if (format !== 'sqlite') throw new Error('format 必须为 sqlite 或 json')
  const db = new (sqlite().DatabaseSync)(path, { readOnly: true })
  try {
    const result = db.prepare('PRAGMA integrity_check').all()
    if (result.length !== 1 || Object.values(result[0])[0] !== 'ok') throw new Error('SQLite 完整性校验失败')
    const names = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all()
        .map((r) => r.name),
    )
    if (!names.has('tasks') || !names.has('companies')) throw new Error('不是 LeadPilot 存储文件')
    if (db.prepare('PRAGMA user_version').get().user_version > 1) throw new Error('不支持此数据库版本')
    return true
  } finally {
    db.close()
  }
}
export async function createBackup({ source, destination, format }) {
  source = resolve(source)
  destination = resolve(destination)
  inspectSnapshot(source, format)
  mkdirSync(destination, { mode: 0o700 }) // Fail if present: never overwrite a prior backup.
  const filename = format === 'sqlite' ? 'snapshot.db' : 'snapshot.json'
  const target = join(destination, filename)
  if (format === 'sqlite') {
    const { DatabaseSync, backup } = sqlite()
    if (typeof backup !== 'function') throw new Error('SQLite 备份需要 Node >=22.16')
    const db = new DatabaseSync(source, { readOnly: true })
    try {
      await backup(db, target)
    } finally {
      db.close()
    }
    chmodSync(target, 0o600)
  } else writeFileSync(target, readFileSync(source), { flag: 'wx', mode: 0o600 })
  inspectSnapshot(target, format)
  const manifest = {
    contract: 'leadpilot-backup-v1',
    format,
    filename,
    createdAt: new Date().toISOString(),
    sha256: sha(readFileSync(target)),
  }
  writeFileSync(join(destination, 'manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx', mode: 0o600 })
  return manifest
}
export function restoreBackup({ source, destination }) {
  source = resolve(source)
  destination = resolve(destination)
  const manifest = JSON.parse(readFileSync(join(source, 'manifest.json'), 'utf8'))
  if (
    manifest.contract !== 'leadpilot-backup-v1' ||
    !['sqlite', 'json'].includes(manifest.format) ||
    manifest.filename !== (manifest.format === 'sqlite' ? 'snapshot.db' : 'snapshot.json')
  )
    throw new Error('备份清单格式不合法')
  const file = join(source, manifest.filename)
  if (sha(readFileSync(file)) !== manifest.sha256) throw new Error('备份摘要不一致，拒绝恢复')
  inspectSnapshot(file, manifest.format)
  copyFileSync(file, destination, constants.COPYFILE_EXCL) // Restore only to a new file.
  chmodSync(destination, 0o600)
  inspectSnapshot(destination, manifest.format)
  return { ok: true, format: manifest.format }
}
