export function pageBounds(requested) {
  const page = Math.max(1, Math.min(100000, Math.trunc(Number(requested) || 1)))
  const pageSize = 25
  return { page, pageSize, offset: (page - 1) * pageSize }
}

export function pageRows(rows, input = {}, key = 'items') {
  const { page, pageSize, offset } = pageBounds(input.page)
  return { ok: true, [key]: rows.slice(offset, offset + pageSize), total: rows.length, page, pageSize }
}
