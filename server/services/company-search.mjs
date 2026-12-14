/** Brave is queried server-side only. Requests and retries have explicit attempt budgets. */
export function createCompanySearch({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const key = String(env.LEADPILOT_BRAVE_API_KEY ?? '').trim()
  let lastSuccessAt = null
  async function search({ query, country, language, offset }) {
    if (!key) return { ok: false, code: 'SEARCH_UNCONFIGURED', reason: '请配置服务端 LEADPILOT_BRAVE_API_KEY' }
    const url = new URL('https://api.search.brave.com/res/v1/web/search')
    for (const [k, v] of Object.entries({
      q: query,
      country,
      search_lang: language,
      count: 20,
      offset,
      result_filter: 'web',
    }))
      url.searchParams.set(k, String(v))
    try {
      const response = await fetchImpl(url.href, {
        headers: { 'X-Subscription-Token': key, accept: 'application/json' },
        signal: AbortSignal.timeout(15000),
        redirect: 'error',
      })
      if (!response.ok)
        return {
          ok: false,
          code: `SEARCH_HTTP_${response.status}`,
          reason:
            response.status === 429 ? '搜索服务限流或配额不足；稍后手动重试' : '搜索服务拒绝请求，请检查配置和账户额度',
        }
      // Bound provider response before parsing; never surface provider error bodies or credentials.
      const reader = response.body.getReader()
      const chunks = []
      let bytes = 0
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          bytes += value.byteLength
          if (bytes > 2 * 1024 * 1024) {
            await reader.cancel()
            return { ok: false, code: 'SEARCH_RESPONSE_LIMIT', reason: '搜索响应超过大小上限' }
          }
          chunks.push(value)
        }
      } finally {
        reader.releaseLock()
      }
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (!Array.isArray(payload.web?.results)) {
        if (payload.type === 'search' && payload.query && !payload.web) return { ok: true, hits: [], hasMore: false }
        return { ok: false, code: 'SEARCH_INVALID_RESPONSE', reason: '搜索响应格式异常，未推进分页游标' }
      }
      lastSuccessAt = new Date().toISOString()
      return {
        ok: true,
        hits: payload.web.results
          .slice(0, 20)
          .map((hit) => ({ url: hit.url, title: hit.title, description: hit.description })),
        hasMore: payload.query?.more_results_available === true,
      }
    } catch {
      return { ok: false, code: 'SEARCH_UNAVAILABLE', reason: '搜索请求超时或服务不可达；稍后手动重试' }
    }
  }
  return {
    search,
    health: () => ({
      provider: 'brave',
      configured: Boolean(key),
      lastSuccessAt,
      note: '配置状态不等于网络探活；请求预算按尝试次数统计，并非账单金额。',
    }),
  }
}
