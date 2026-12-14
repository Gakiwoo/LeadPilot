export function pageRows(rows, input = {}, key = 'items') {
  const page = Math.max(1, Math.min(100000, Math.trunc(Number(input.page) || 1)))
  const pageSize = 25
  return { ok: true, [key]: rows.slice((page - 1) * pageSize, page * pageSize), total: rows.length, page, pageSize }
}
