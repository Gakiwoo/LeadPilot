/**
 * v0.9.0 · 用户指定 URL 抓取器（ADR-032）
 *
 * 定位：把「用户手动复制官网文本」升级为「用户指定 URL、系统代抓原文」，
 * 让 T0 → judge → integrity 评测第一次拿到真实原文。它**不是**自动获得的商业数据源：
 *
 * 不可绕过的纪律：
 *  1. 只抓调用方显式指定的 URL：不发现、不爬全站、不猜地址、不抓登录后内容。
 *  2. robots.txt 遵从（命中 Disallow → E4013），每域限速 1 req/s，超时 / 大小上限。
 *  3. 拒绝非 http(s)、带凭据 URL、回环 / 私网 / link-local 地址（SSRF，E4011），
 *     且 DNS 解析出的任一地址落在私网同样拒绝 —— 绝不向这类地址发起请求。
 *  4. 输出 origin=user_directed_fetch；抓到的原文经 sanitizeContext 去 PII 后进入 T0。
 *     抓取失败逐条如实降级为 missing_source，不生成公司事实、不拿演示文本补齐。
 *  5. 商业 6 类数据源仍如实报 0/6，本抓取器单独计数，不并入 0/6。
 *
 * 服务端零额外依赖：Node 内置 fetch / dns / crypto。测试通过注入 fetchImpl / resolveHost 完成。
 */
import { lookup } from 'node:dns/promises'
import { createHash } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { protocol, sanitizeContext } from '../core/protocol.mjs'

const P = protocol.fetchPolicy
export const FETCH_VERSION = P.version
export const FETCH_ORIGIN = P.origin

const envInt = (name, fallback, min, max) => {
  const raw = Number(process.env[name])
  if (!Number.isFinite(raw)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(raw)))
}

export const FETCH_LIMITS = Object.freeze({
  timeoutMs: envInt('LEADPILOT_FETCH_TIMEOUT_MS', P.timeoutMs, 1000, 30000),
  maxBytes: envInt('LEADPILOT_FETCH_MAX_BYTES', P.maxBytes, 1024, 4 * 1024 * 1024),
  maxTextChars: envInt('LEADPILOT_FETCH_MAX_TEXT_CHARS', P.maxTextChars, 200, 60000),
  maxRedirects: envInt('LEADPILOT_FETCH_MAX_REDIRECTS', P.maxRedirects, 0, 5),
  maxUrlChars: P.maxUrlChars,
  perDomainMinIntervalMs: envInt('LEADPILOT_FETCH_MIN_INTERVAL_MS', P.perDomainMinIntervalMs, 0, 10000),
  maxUrlsPerRequest: P.maxUrlsPerRequest,
  maxUrlsPerBatch: P.maxUrlsPerBatch,
  robotsMaxBytes: P.robots.maxBytes,
  robotsCacheMs: envInt('LEADPILOT_FETCH_ROBOTS_CACHE_MS', P.robots.cacheMs, 0, 86400000),
})

const robotsEnabled = () => String(process.env.LEADPILOT_FETCH_ROBOTS ?? '1') !== '0'

function fail(code, reason, extra = {}) {
  return { ok: false, code, reason, ...extra }
}

/* --------------------------------------------------------------- URL / SSRF */

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

function ipv4ToInt(ip) {
  const m = IPV4_RE.exec(ip)
  if (!m) return null
  const parts = m.slice(1).map(Number)
  if (parts.some((n) => n > 255)) return null
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]
}

const IPV4_BLOCKED = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
].map(([base, prefix]) => ({ base: ipv4ToInt(base), prefix }))

function isIpv4BlockedInt(v4) {
  return IPV4_BLOCKED.some(({ base, prefix }) => {
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
    return (v4 & mask) === (base & mask)
  })
}

/** 把 IPv6 字面量（含 :: 压缩与嵌入 IPv4）展开成 8 个 16 位组；无法解析返回 null */
function ipv6Groups(raw) {
  let s = raw
  const v4Tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s)
  if (v4Tail) {
    const n = ipv4ToInt(v4Tail[1])
    if (n === null) return null
    s = `${s.slice(0, -v4Tail[1].length)}${((n >>> 16) & 0xffff).toString(16)}:${(n & 0xffff).toString(16)}`
  }
  const halves = s.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : []
  const parts = [...head, ...tail]
  if (parts.some((x) => !/^[0-9a-f]{1,4}$/.test(x))) return null
  const groups = parts.map((x) => parseInt(x, 16))
  if (halves.length === 1) return groups.length === 8 ? groups : null
  if (groups.length >= 8) return null
  return [...groups.slice(0, head.length), ...Array(8 - groups.length).fill(0), ...groups.slice(head.length)]
}

/**
 * 私网 / 回环 / link-local / 保留段判定（地址字面量）。
 * P0-2：WHATWG URL 会把 [::ffff:127.0.0.1] 规范化成 ::ffff:7f00:1，
 * 旧实现只认点分十进制的 mapped 形式，把回环误判为公网（SSRF 直通内网）。
 */
export function isPrivateAddress(ip) {
  const v = String(ip ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!v) return false
  const v4 = ipv4ToInt(v)
  if (v4 !== null) return isIpv4BlockedInt(v4)
  if (!v.includes(':')) return false
  const g = ipv6Groups(v)
  if (!g) return true // 无法解析的 IPv6 字面量一律保守拒绝
  // IPv4-mapped（::ffff:a.b.c.d / ::ffff:xx:xx）：取末 32 位按 IPv4 规则判定
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return isIpv4BlockedInt(((g[6] << 16) | g[7]) >>> 0)
  }
  // :: / ::1 / IPv4-compatible（::a.b.c.d）整段保守拒绝
  if (g.slice(0, 6).every((x) => x === 0)) return true
  if ((g[0] & 0xfe00) === 0xfc00) return true // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
  return false
}

function hostnameBlobIsBlocked(hostname) {
  const h = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '')
  if (!h) return true
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  if (h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.home.arpa')) return true
  if (h === 'metadata.google.internal' || h === '169.254.169.254') return true
  return false
}

/** 只允许 http(s)、无凭据、长度受限；返回规范化 URL */
export function parseTargetUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return fail('E4011', 'URL 为空或不是字符串')
  const s = raw.trim()
  if (s.length > FETCH_LIMITS.maxUrlChars) return fail('E4011', `URL 超过 ${FETCH_LIMITS.maxUrlChars} 字符上限`)
  let u
  try { u = new URL(s) } catch { return fail('E4011', 'URL 无法解析') }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return fail('E4011', `只允许 http/https，收到 ${u.protocol}`)
  if (u.username || u.password) return fail('E4011', 'URL 不得携带账号或口令')
  if (!u.hostname) return fail('E4011', 'URL 缺少主机名')
  return { ok: true, url: u }
}

/**
 * SSRF 校验：主机名字面量或 DNS 解析结果命中私网/回环即拒绝。
 * resolveHost 可注入（测试用），默认 node:dns。
 */
export async function assertPublicHost(url, opts = {}) {
  const resolveHost = opts.resolveHost ?? ((host) => lookup(host, { all: true, family: 0 }))
  const h = String(url.hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '')
  if (hostnameBlobIsBlocked(h)) return fail('E4011', `主机名被 SSRF 策略拒绝：${h}`)
  const literal = IPV4_RE.test(h) || h.includes(':')
  if (literal) {
    if (isPrivateAddress(h)) return fail('E4011', `地址落在回环/私网/保留段：${h}`)
    return { ok: true, addresses: [{ address: h, family: h.includes(':') ? 6 : 4 }] }
  }
  let addresses
  try { addresses = await resolveHost(h) } catch (err) {
    return fail('E4012', `DNS 解析失败：${h}（${String(err?.message ?? err)}）`)
  }
  const list = Array.isArray(addresses) ? addresses : (addresses ? [addresses] : [])
  if (!list.length) return fail('E4012', `DNS 未返回任何地址：${h}`)
  for (const item of list) {
    const address = String(item?.address ?? item)
    if (isPrivateAddress(address)) {
      return fail('E4011', `域名 ${h} 解析到回环/私网/保留地址 ${address}，拒绝抓取`)
    }
  }
  return { ok: true, addresses: list }
}

/* ----------------------------------------------------------------- robots.txt */

/** 极简 robots.txt 解析：返回 [{ agents:[], rules:[{allow,path}] }] */
export function parseRobots(text) {
  const groups = []
  let current = null
  for (const line0 of String(text ?? '').split(/\r?\n/)) {
    const line = line0.replace(/#.*$/, '').trim()
    if (!line) continue
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/)
    if (!m) continue
    const field = m[1].toLowerCase()
    const value = m[2].trim()
    if (field === 'user-agent') {
      if (!current || (current.rules.length > 0)) {
        current = { agents: [], rules: [] }
        groups.push(current)
      }
      if (value) current.agents.push(value.toLowerCase())
    } else if (field === 'allow' || field === 'disallow') {
      if (!current) { current = { agents: ['*'], rules: [] }; groups.push(current) }
      if (!value) continue // 空 Disallow 表示全部允许
      current.rules.push({ allow: field === 'allow', path: value })
    }
  }
  return groups
}

function robotsPatternToRegex(pattern) {
  const hasEnd = pattern.endsWith('$')
  const body = hasEnd ? pattern.slice(0, -1) : pattern
  const parts = body.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  return new RegExp('^' + parts.join('.*') + (hasEnd ? '$' : ''))
}

/** 最长匹配优先；等长时 Allow 优先；无匹配默认放行 */
export function robotsAllows(groups, pathAndQuery, opts = {}) {
  const ua = String(opts.userAgent ?? P.robots.userAgent).toLowerCase()
  const matchedGroups = (Array.isArray(groups) ? groups : []).filter((g) => (g.agents ?? []).some((a) => {
    if (!a) return false
    if (a === '*') return true
    return ua.includes(a) || a.includes('leadpilotbot')
  }))
  if (!matchedGroups.length) return { allowed: true, matched: null }
  const rules = matchedGroups.flatMap((g) => g.rules ?? [])
  const target = String(pathAndQuery || '/')
  let best = null
  for (const rule of rules) {
    if (!robotsPatternToRegex(rule.path).test(target)) continue
    if (!best || rule.path.length > best.path.length
      || (rule.path.length === best.path.length && rule.allow && !best.allow)) best = rule
  }
  if (!best) return { allowed: true, matched: null }
  return { allowed: Boolean(best.allow), matched: best }
}

/**
 * P2 · robots 裁决统一收口：只有 allowAll=true（显式放行，如 404 / 5xx 且有标注）
 * 或 status='ok' 且规则允许才放行。旧实现把 401/403/3xx 都塞进 groups=[] /
 * allowAll:false，接着 robotsAllows([]) 返回 true —— 禁止类响应反而放行。
 */
export function robotsVerdict(robots, pathAndQuery) {
  if (!robots || robots.allowAll) return { blocked: false, matched: null }
  if (robots.status !== 'ok') {
    return {
      blocked: true,
      code: robots.status === 'ssrf-blocked' ? 'E4011' : 'E4013',
      reason: `robots.txt 未通过校验（${robots.status}）：${robots.note ?? '无法判定，按禁止处理'}`,
      matched: null,
    }
  }
  const verdict = robotsAllows(robots.groups, pathAndQuery)
  if (!verdict.allowed) {
    return {
      blocked: true,
      code: 'E4013',
      reason: `robots.txt 禁止抓取 ${verdict.matched?.path ?? pathAndQuery}`,
      matched: verdict.matched,
    }
  }
  return { blocked: false, matched: null }
}

/* --------------------------------------------------------------- HTML→文本 */

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ',
  ndash: '–', mdash: '—', hellip: '…', copy: '©', reg: '®', trade: '™',
  rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', middot: '·', euro: '€', pound: '£',
}

function decodeEntities(input) {
  return String(input ?? '').replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, g) => {
    if (g.startsWith('#x') || g.startsWith('#X')) {
      const code = Number.parseInt(g.slice(2), 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m
    }
    if (g.startsWith('#')) {
      const code = Number.parseInt(g.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m
    }
    return ENTITIES[g.toLowerCase()] ?? m
  })
}

/** Public static-page contacts; never sent to the model context. */
export function extractPublicContacts(html, pageUrl) {
  const clean = String(html).replace(/<!--[\s\S]*?-->|<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
  const emails = new Map()
  const links = new Set()
  const add = (value, method) => {
    const email = value.toLowerCase().trim()
    if (
      email.length <= 254 &&
      /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(email) &&
      !/\.(png|jpg|jpeg|gif|svg|webp|css|js)$/i.test(email)
    )
      emails.set(email, { email, method })
  }
  for (const tag of clean.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)) {
    const attr = tag[1].match(/(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i)
    if (!attr) continue
    const href = decodeEntities(attr[1] ?? attr[2] ?? attr[3] ?? '')
    if (/^mailto:/i.test(href)) {
      try {
        decodeURIComponent(href.slice(7).split('?')[0])
          .split(/[,;]/)
          .forEach((e) => add(e, 'mailto'))
      } catch {
        /* malformed encoding */
      }
    } else {
      try {
        const url = new URL(href, pageUrl)
        if (
          /^https?:$/.test(url.protocol) &&
          !url.username &&
          !url.password &&
          /contact|about|impressum|kontakt|联系我们|关于我们/i.test(url.pathname + ' ' + htmlToText(tag[2]))
        ) {
          url.hash = ''
          links.add(url.href)
        }
      } catch {
        /* malformed link */
      }
    }
  }
  const text = htmlToText(clean)
  for (const m of text.matchAll(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi))
    add(m[0], 'visible_text')
  return { emails: [...emails.values()].slice(0, 50), links: [...links].slice(0, 50) }
}

/** 只保留可核验正文：去 script/style/注释，保留 title 与 meta description，压缩空白 */
export function htmlToText(html) {
  const src = String(html ?? '')
  const title = decodeEntities((src.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '').trim())
  const desc = decodeEntities(
    (src.match(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)["'][^>]*>/i)?.[1]
      ?? src.match(/<meta[^>]+content=["']([^"']*)["'][^>]*name=["']description["'][^>]*>/i)?.[1] ?? '').trim(),
  )
  let s = src
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg|iframe)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
  s = s.replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer|td|th)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  s = decodeEntities(s)
    .replace(/[ \t\f\v\u00a0]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  const head = [title, desc].filter(Boolean).join(' · ')
  return (head ? `${head}\n` : '') + s
}

/* --------------------------------------------------------------- 抓取实现 */

async function readLimited(res, maxBytes) {
  if (res?.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks = []
    let bytes = 0
    let truncated = false
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = Buffer.from(value)
      if (bytes + chunk.length > maxBytes) {
        chunks.push(chunk.subarray(0, maxBytes - bytes))
        truncated = true
        try { await reader.cancel() } catch { /* 忽略取消失败 */ }
        break
      }
      chunks.push(chunk)
      bytes += chunk.length
    }
    return { buffer: Buffer.concat(chunks), truncated }
  }
  const text = await res.text()
  const buffer = Buffer.from(String(text ?? ''), 'utf8')
  const truncated = buffer.length > maxBytes
  return { buffer: truncated ? buffer.subarray(0, maxBytes) : buffer, truncated }
}

function contentTypeBase(headers) {
  const raw = headers?.get?.('content-type') ?? ''
  return String(raw).split(';')[0].trim().toLowerCase()
}

/* ------------------------- P1-01 · 连接 pin 到已验证 IP（彻底消除 DNS 重绑定） ------------------------- */

/** lookup 只返回 SSRF 校验阶段已验证过的公网地址，连接阶段不再做第二次 DNS 解析 */
function pinnedLookup(addresses) {
  const list = addresses.map((a) => ({ address: String(a.address), family: Number(a.family) === 6 ? 6 : 4 }))
  return (_hostname, options, cb) => {
    if (!list.length) return cb(new Error('SSRF pin 缺失：没有已验证的公网地址'))
    if (options?.all) return cb(null, list)
    const family = Number(options?.family ?? 0)
    const pick = list.find((a) => !family || a.family === family) ?? list[0]
    return cb(null, pick.address, pick.family)
  }
}

/**
 * 默认出站实现：Node 原生 http/https + 固定 lookup，返回标准 Response。
 * hostname 仍是原域名（Host 头与 TLS SNI 不变、证书校验正常），只有解析结果被锁死；
 * B1 的「连接前二次校验」保留作纵深防御，但连接本身已不再受 DNS 重绑定影响。
 */
export function pinnedFetch(url, init = {}, addresses = [], timeoutMs = 10000, maxBytes = FETCH_LIMITS.maxBytes) {
  if (!addresses.length) return globalThis.fetch(url, init)
  const u = new URL(url)
  const request = u.protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise((resolve, reject) => {
    let overflowed = false
    const req = request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: `${u.pathname}${u.search}`,
      method: init?.method ?? 'GET',
      headers: { ...(init?.headers ?? {}), host: u.host },
      servername: u.protocol === 'https:' ? u.hostname : undefined,
      lookup: pinnedLookup(addresses),
      timeout: timeoutMs,
    }, (res) => {
      const chunks = []
      let bytes = 0
      // B6 · P1-3：默认出站必须在 data 阶段就有硬上限。
      // 旧实现无界 chunks.push + Buffer.concat，下游 readLimited 只能「截断后仍报 ok:true」，
      // 既撑内存又让契约里的「响应过大 E4012」分支永远不触发。
      const rejectOverflow = () => {
        if (overflowed) return
        overflowed = true
        try { res.destroy() } catch { /* 忽略销毁失败 */ }
        try { req.destroy() } catch { /* 忽略销毁失败 */ }
        reject(new Error(`响应体超过 ${maxBytes} 字节上限（E4012）`))
      }
      res.on('data', (c) => {
        if (overflowed) return
        if (bytes + c.length > maxBytes) {
          chunks.push(c.subarray(0, Math.max(0, maxBytes - bytes)))
          bytes = maxBytes
          rejectOverflow()
          return
        }
        chunks.push(c)
        bytes += c.length
      })
      res.on('end', () => {
        if (overflowed) return
        const headers = new Headers()
        for (const [k, v] of Object.entries(res.headers ?? {})) {
          if (v === undefined) continue
          try { headers.set(k, Array.isArray(v) ? v.join(', ') : String(v)) } catch { /* 忽略非法响应头 */ }
        }
        const status = Number(res.statusCode ?? 502)
        const hasBody = ![204, 205, 304].includes(status)
        resolve(new Response(hasBody ? Buffer.concat(chunks) : null, { status, headers }))
      })
      // destroy() 触发的 socket error 不得覆盖「响应体超限」这个真实原因
      res.on('error', (err) => { if (!overflowed) reject(err) })
    })
    req.on('timeout', () => req.destroy(new Error(`抓取超时（${timeoutMs}ms）`)))
    req.on('error', (err) => { if (!overflowed) reject(err) })
    req.end()
  })
}

/**
 * 创建抓取器。所有外部依赖可注入，测试无需联网：
 *  - fetchImpl(url, init) -> Response（默认 globalThis.fetch）
 *  - resolveHost(host) -> [{address,family}]（默认 node:dns lookup）
 *  - now() / sleep(ms) 用于限速与 robots 缓存
 */
export function createFetcher(opts = {}) {
  const injectedFetch = opts.fetchImpl ?? null
  // 默认走固定 lookup 的 pinnedFetch；测试注入的 fetchImpl 仍按 (url, init) 工作，
  // 第三个参数多传的「已验证地址列表」不影响既有断言，但可被新的行为级反例捕获。
  const doFetch = (url, init, addresses, timeoutMs, maxBytes) => injectedFetch
    ? injectedFetch(url, init, addresses)
    : pinnedFetch(url, init, addresses, timeoutMs, maxBytes)
  const resolveHost = opts.resolveHost
  const now = opts.now ?? (() => Date.now())
  const sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const ROBOTS_CACHE_MAX = 512
  const HOST_LIMIT_MAX = 2048
  const robotsCache = new Map()
  // P2 · 每域限速状态必须是实例级：旧实现每次 fetchMany 都新建 lastByHost，
  // 连续两次请求抓同一域名时「每域 1 req/s」形同虚设。
  const lastByHost = new Map()
  const counters = { fetched: 0, failed: 0, robotsBlocked: 0, ssrfBlocked: 0, lastFetchAt: null }
  const L = { ...FETCH_LIMITS, ...(opts.limits ?? {}) }

  /** P2 · 两个缓存都要有界：过期项先淘汰，仍超上限时按插入顺序淘汰最旧项 */
  function pruneCaches(current) {
    for (const [origin, rec] of robotsCache) if (current >= rec.expiresAt) robotsCache.delete(origin)
    if (robotsCache.size > ROBOTS_CACHE_MAX) {
      let extra = robotsCache.size - ROBOTS_CACHE_MAX
      for (const origin of robotsCache.keys()) { robotsCache.delete(origin); if (--extra <= 0) break }
    }
    // 已过限速窗口的时间戳无需保留，Map 只留「最近一个窗口内访问过的域」
    for (const [host, at] of lastByHost) if (current - at >= L.perDomainMinIntervalMs) lastByHost.delete(host)
    if (lastByHost.size > HOST_LIMIT_MAX) {
      let extra = lastByHost.size - HOST_LIMIT_MAX
      for (const host of lastByHost.keys()) { lastByHost.delete(host); if (--extra <= 0) break }
    }
  }

  const publicPolicy = () => ({
    version: FETCH_VERSION,
    origin: FETCH_ORIGIN,
    respectRobots: robotsEnabled(),
    timeoutMs: L.timeoutMs,
    maxBytes: L.maxBytes,
    maxTextChars: L.maxTextChars,
    maxRedirects: L.maxRedirects,
    perDomainMinIntervalMs: L.perDomainMinIntervalMs,
    maxUrlsPerRequest: L.maxUrlsPerRequest,
    maxUrlsPerBatch: L.maxUrlsPerBatch,
    allowedContentTypes: P.allowedContentTypes,
    ssrf: P.ssrf,
    userAgent: P.robots.userAgent,
  })

  /**
   * P2 · robots.txt 的 3xx 必须逐跳重判，绝不 fail-open：
   * 旧实现把任何 !res.ok（含 301/302/307/308）当成 unavailable + allowAll:true，
   * 站点一个 302 就能让 Disallow 完全失效，且重定向目标从未过 SSRF 校验。
   * 现在每跳都重新 parseTargetUrl / assertPublicHost / pin 已验证 IP；
   * 缺 Location、目标非法、超跳数一律 fail-closed（拒绝抓取）。
   */
  async function loadRobots(url) {
    if (!robotsEnabled()) return { status: 'disabled', groups: [], allowAll: true, note: 'robots 校验被环境变量关闭' }
    let current = new URL('/robots.txt', url.origin)
    const chain = []
    const timeout = Math.min(L.timeoutMs, 5000)
    const robotsInit = () => ({
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeout),
      headers: { 'user-agent': P.robots.userAgent, accept: 'text/plain' },
    })
    for (let hop = 0; hop <= L.maxRedirects; hop++) {
      // P0-2：每一跳都是一次出站请求，必须独立做 SSRF 校验并复核 DNS（防重绑定）
      const hostCheck = await assertPublicHost(current, { resolveHost })
      if (!hostCheck.ok) {
        counters.ssrfBlocked++
        return {
          status: 'ssrf-blocked', groups: [], allowAll: false, redirects: chain,
          note: `robots.txt 主机校验未通过：${hostCheck.reason}`,
        }
      }
      let res
      try {
        res = await doFetch(current.href, robotsInit(), hostCheck.addresses, timeout)
      } catch (err) {
        // 网络失败 / 超时沿用 shared 契约：放行，但显式标注 unavailable
        return {
          status: 'unavailable', groups: [], allowAll: true, redirects: chain,
          note: `robots.txt 抓取失败：${String(err?.message ?? err)}`,
        }
      }
      if (res.status === 404 || res.status === 410) {
        return { status: 'missing', groups: [], allowAll: true, redirects: chain }
      }
      if (res.status === 401 || res.status === 403) {
        return {
          status: 'forbidden', groups: [], allowAll: false, redirects: chain,
          note: `robots.txt HTTP ${res.status}，视为禁止`,
        }
      }
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers?.get?.('location')
        if (!location) {
          return {
            status: 'redirect-blocked', groups: [], allowAll: false, redirects: chain,
            note: `robots.txt HTTP ${res.status} 重定向缺少 Location，拒绝放行`,
          }
        }
        if (hop === L.maxRedirects) {
          return {
            status: 'redirect-blocked', groups: [], allowAll: false, redirects: chain,
            note: `robots.txt 重定向超过 ${L.maxRedirects} 次上限，拒绝放行`,
          }
        }
        let next
        try { next = new URL(location, current) } catch {
          return {
            status: 'redirect-blocked', groups: [], allowAll: false, redirects: chain,
            note: 'robots.txt 重定向目标无法解析，拒绝放行',
          }
        }
        const parsed = parseTargetUrl(next.href)
        if (!parsed.ok) {
          counters.ssrfBlocked++
          return {
            status: 'ssrf-blocked', groups: [], allowAll: false, redirects: chain,
            note: `robots.txt 重定向目标被 SSRF 策略拒绝：${parsed.reason}`,
          }
        }
        chain.push(current.href)
        current = parsed.url
        continue
      }
      if (!res.ok) {
        return {
          status: 'unavailable', groups: [], allowAll: true, redirects: chain,
          note: `robots.txt HTTP ${res.status}，无法判定，按放行处理并标注`,
        }
      }
      const { buffer } = await readLimited(res, L.robotsMaxBytes)
      return { status: 'ok', groups: parseRobots(buffer.toString('utf8')), allowAll: false, redirects: chain }
    }
    return {
      status: 'redirect-blocked', groups: [], allowAll: false, redirects: chain,
      note: 'robots.txt 重定向链异常，拒绝放行',
    }
  }

  async function robotsFor(url) {
    const origin = url.origin
    pruneCaches(now())
    const cached = robotsCache.get(origin)
    if (cached && now() < cached.expiresAt) return cached.value
    const value = await loadRobots(url)
    robotsCache.set(origin, { value, expiresAt: now() + L.robotsCacheMs })
    return value
  }

  async function followAndFetch(startUrl, opts = {}) {
    let current = startUrl
    const chain = []
    for (let i = 0; i <= L.maxRedirects; i++) {
      // P0-2：连接前再解析一次，拦截「校验时公网、连接前改指私网」的 DNS 重绑定
      const recheck = await assertPublicHost(current, { resolveHost })
      if (!recheck.ok) {
        counters.ssrfBlocked++
        return { ...recheck, redirects: chain }
      }
      let res
      try {
        res = await doFetch(current.href, {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(L.timeoutMs),
          headers: {
            'user-agent': P.robots.userAgent,
            accept: P.allowedContentTypes.join(', '),
            'accept-language': 'en,zh-CN;q=0.8',
          },
        }, recheck.addresses, L.timeoutMs, L.maxBytes)
      } catch (err) {
        return fail('E4012', `抓取失败：${String(err?.message ?? err)}`, { redirects: chain })
      }
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers?.get?.('location')
        if (!location) return fail('E4012', `HTTP ${res.status} 重定向缺少 Location`, { redirects: chain })
        if (i === L.maxRedirects) return fail('E4012', `重定向超过 ${L.maxRedirects} 次上限`, { redirects: chain })
        let next
        try { next = new URL(location, current) } catch { return fail('E4012', '重定向目标无法解析', { redirects: chain }) }
        const parsed = parseTargetUrl(next.href)
        if (!parsed.ok) return { ...parsed, redirects: chain }
        if (opts.siteHost && parsed.url.hostname.replace(/^www\./, '') !== opts.siteHost) return fail('E4012', '联系人发现禁止跨站重定向')
        const hostCheck = await assertPublicHost(parsed.url, { resolveHost })
        if (!hostCheck.ok) return { ...hostCheck, redirects: chain }
        // 重定向目标同样是「用户未显式指定」的跳转：robots 必须重新裁决（含 3xx / 401 / 403 阻断态）
        const nextRobots = await robotsFor(parsed.url)
        const verdict = robotsVerdict(nextRobots, parsed.url.pathname + parsed.url.search)
        if (verdict.blocked) {
          return fail(verdict.code, `robots.txt 禁止重定向目标：${verdict.reason}`, {
            url: startUrl.href, redirects: chain,
            robots: { status: nextRobots.status, note: nextRobots.note },
          })
        }
        chain.push(current.href)
        current = parsed.url
        continue
      }
      return { ok: true, res, finalUrl: current, redirects: chain }
    }
    return fail('E4012', '重定向链异常')
  }

  async function fetchOne(rawUrl, opts = {}) {
    const parsed = parseTargetUrl(rawUrl)
    if (!parsed.ok) return { ...parsed, url: typeof rawUrl === 'string' ? rawUrl : '' }
    const target = parsed.url
    if (opts.siteHost && target.hostname.replace(/^www\./, '') !== opts.siteHost) return fail('E4012', '联系人发现仅允许指定公司站点')
    const hostCheck = await assertPublicHost(target, { resolveHost })
    if (!hostCheck.ok) {
      counters.ssrfBlocked++
      return { ...hostCheck, url: target.href }
    }
    const robots = await robotsFor(target)
    // P2 · 统一裁决：401/403/3xx 链异常/SSRF 命中都不得因 groups=[] 被误判为放行
    const verdict = robotsVerdict(robots, target.pathname + target.search)
    if (verdict.blocked) {
      if (verdict.code === 'E4013') counters.robotsBlocked++
      return fail(verdict.code, verdict.reason, {
        url: target.href,
        robots: { status: robots.status, matched: verdict.matched, note: robots.note },
      })
    }

    const fetched = await followAndFetch(target, opts)
    if (!fetched.ok) {
      counters.failed++
      return { ...fetched, url: target.href }
    }
    const { res, finalUrl, redirects } = fetched
    if (res.status < 200 || res.status >= 300) {
      counters.failed++
      return fail('E4012', `HTTP ${res.status}`, { url: target.href, finalUrl: finalUrl.href, redirects })
    }
    const type = contentTypeBase(res.headers)
    if (type && !P.allowedContentTypes.includes(type)) {
      counters.failed++
      return fail('E4012', `内容类型不支持：${type}`, { url: target.href, finalUrl: finalUrl.href, contentType: type })
    }
    const { buffer, truncated } = await readLimited(res, L.maxBytes)
    if (truncated) {
      // B6 · P1-3：超限不是「截断后可用」，而是内容不满足契约，必须如实拒绝。
      // 注入式 fetchImpl / globalThis.fetch 路径由 readLimited 判定，默认出站由 pinnedFetch 提前断开。
      counters.failed++
      return fail('E4012', `响应体超过 ${L.maxBytes} 字节上限，拒绝返回截断原文`, {
        url: target.href, finalUrl: finalUrl.href, maxBytes: L.maxBytes, redirects,
      })
    }
    const rawText = buffer.toString('utf8')
    const isHtml = type === 'text/html' || type === 'application/xhtml+xml' || (!type && /<html[\s>]/i.test(rawText))
    const plain = isHtml ? htmlToText(rawText) : rawText
    const cleaned = sanitizeContext([plain]).texts[0] ?? ''
    const text = cleaned.slice(0, L.maxTextChars)
    const fetchedAt = new Date(now()).toISOString()
    counters.fetched++
    counters.lastFetchAt = fetchedAt
    return {
      ok: true,
      version: FETCH_VERSION,
      origin: FETCH_ORIGIN,
      url: target.href,
      finalUrl: finalUrl.href,
      fetchedAt,
      status: res.status,
      contentType: type || 'unknown',
      bytes: buffer.length,
      truncated: false, // B6：成功响应一律未截断；超限已在上面返回 E4012
      hash: createHash('sha256').update(buffer).digest('hex'),
      textChars: text.length,
      text,
      ...(opts.discoverContacts ? { publicContacts: extractPublicContacts(rawText, finalUrl.href) } : {}),
      redirects,
      robots: { status: robots.status, matched: null, note: robots.note },
      piiRemoved: sanitizeContext([plain]).removed,
      note: '抓取 ≠ 采集：只抓取调用方显式指定的 URL；原文经 PII 清洗后进入 T0，不生成公司事实。',
    }
  }

  /** 批量抓取：去重 + 每域限速 + robots 缓存；逐条返回成功/失败，绝不整体抛错 */
  async function fetchMany(rawUrls, opts = {}) {
    const input = Array.isArray(rawUrls) ? rawUrls : []
    if (!input.length) return { ok: false, code: 'E4011', reason: 'urls 必须是非空数组', version: FETCH_VERSION, origin: FETCH_ORIGIN }
    // P2 · 调用方只能收紧单次上限，绝不能放宽：旧实现直接被 opts 覆盖，
    // batch.fetchSources 传 targets.length 就把契约的 maxUrlsPerRequest 撑到了 maxUrlsPerBatch。
    const requested = Number(opts.maxUrlsPerRequest)
    const limit = Number.isFinite(requested) && requested > 0
      ? Math.min(Math.trunc(requested), L.maxUrlsPerRequest)
      : L.maxUrlsPerRequest
    if (input.length > limit) {
      return {
        ok: false, code: 'E4011',
        reason: `单次最多抓取 ${limit} 个 URL（配置上限 ${L.maxUrlsPerRequest}，调用方只能收紧），请分批`,
        version: FETCH_VERSION, origin: FETCH_ORIGIN,
      }
    }
    pruneCaches(now())
    const seen = new Set()
    const results = []
    // lastByHost 为实例级：跨请求连续抓同一域名也能维持每域最小间隔
    for (const raw of input) {
      const key = typeof raw === 'string' ? raw.trim() : String(raw ?? '')
      if (!key) { results.push(fail('E4011', 'URL 为空', { url: '' })); continue }
      if (seen.has(key)) { results.push(fail('E4011', 'batch 内重复 URL', { url: key })); continue }
      seen.add(key)
      const parsed = parseTargetUrl(key)
      if (parsed.ok) {
        const host = parsed.url.hostname
        const last = lastByHost.get(host)
        if (last !== undefined) {
          const wait = L.perDomainMinIntervalMs - (now() - last)
          if (wait > 0) await sleep(wait)
        }
        lastByHost.set(host, now())
      }
      results.push(await fetchOne(key, opts))
    }
    const fetched = results.filter((r) => r.ok)
    const failed = results.filter((r) => !r.ok)
    return {
      ok: fetched.length > 0,
      version: FETCH_VERSION,
      origin: FETCH_ORIGIN,
      fetched,
      failed,
      summary: { requested: results.length, fetched: fetched.length, failed: failed.length },
      policy: publicPolicy(),
      note: '抓取 ≠ 采集：只抓取调用方显式指定的 URL；origin=user_directed_fetch；不发现、不爬全站、不抓登录后内容。失败的 URL 逐条如实标注，不编造原文。',
    }
  }

  function health() {
    return {
      version: FETCH_VERSION,
      enabled: true,
      origin: FETCH_ORIGIN,
      policy: publicPolicy(),
      counters: { ...counters },
      note: '用户指定 URL 抓取器：不属于 6 类商业数据源，不并入 0/6；robots 遵从、每域限速、拒绝私网地址。',
    }
  }

  return { version: FETCH_VERSION, origin: FETCH_ORIGIN, policy: publicPolicy(), fetchOne, fetchMany, health }
}
