export function validateJsonState(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('存储必须为 JSON 对象')
  if (value.schemaVersion !== undefined && value.schemaVersion !== 1) throw new Error('不支持此存储版本')
  for (const key of [
    'tasks',
    'cache',
    'companies',
    'suppressions',
    'discoveries',
    'workbench',
    'ledgerAccounts',
    'ledgerIdem',
  ]) {
    if (value[key] !== undefined && (!value[key] || typeof value[key] !== 'object' || Array.isArray(value[key])))
      throw new Error(`存储字段 ${key} 损坏`)
  }
  for (const key of ['audit', 'outcomes', 'ledgerEntries'])
    if (value[key] !== undefined && !Array.isArray(value[key])) throw new Error(`存储字段 ${key} 损坏`)
  return value
}
