import { createBackup, restoreBackup } from '../server/persistence/backup.mjs'
const [action, source, destination, format = 'sqlite'] = process.argv.slice(2)
try {
  if (!source || !destination || !['backup', 'restore'].includes(action))
    throw new Error(
      '用法：npm run storage:backup -- backup <源文件> <新备份目录> [sqlite|json]；或 restore <备份目录> <新数据库文件>',
    )
  const result =
    action === 'backup' ? await createBackup({ source, destination, format }) : restoreBackup({ source, destination })
  console.log(JSON.stringify({ ok: true, action, format: result.format }))
} catch (e) {
  console.error(String(e.message))
  process.exitCode = 1
}
