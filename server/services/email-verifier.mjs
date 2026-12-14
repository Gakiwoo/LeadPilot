import { Resolver } from 'node:dns/promises'
import { isPrivateAddress } from './fetch.mjs'
export function createEmailVerifier({
  resolverFactory = () => new Resolver({ timeout: 2000, tries: 1 }),
  now = () => Date.now(),
} = {}) {
  return {
    async verify(value) {
      const email = String(value ?? '')
        .trim()
        .toLowerCase()
      const base = { email, checkedAt: new Date(now()).toISOString(), smtpVerified: false, deliverable: null }
      if (email.length > 254 || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(email))
        return { ...base, status: 'invalid', reason: '邮箱格式不合法' }
      const domain = email.split('@')[1]
      if (/\.(local|localhost|internal|test|invalid)$/.test(domain))
        return { ...base, status: 'invalid', reason: '保留或本地域名不能用作公网邮箱' }
      const resolver = resolverFactory()
      let timer
      try {
        return await Promise.race([
          (async () => {
            let mx
            try {
              mx = await resolver.resolveMx(domain)
            } catch (e) {
              if (e.code === 'ENOTFOUND') return { ...base, status: 'invalid', reason: '邮箱域名不存在' }
              if (e.code !== 'ENODATA') throw e
              mx = []
            }
            if (mx.some((m) => m.exchange === '.' || m.exchange === ''))
              return { ...base, status: 'invalid', reason: '域名声明不接收邮件（Null MX）' }
            if (mx.length)
              return {
                ...base,
                status: 'mx_found',
                mx: mx.slice(0, 10),
                reason: '已发现邮件服务记录；未验证此邮箱存在或可投递',
              }
            const ips = await Promise.allSettled([resolver.resolve4(domain), resolver.resolve6(domain)])
            const addresses = ips.flatMap((r) => (r.status === 'fulfilled' ? r.value : []))
            if (addresses.some((ip) => !isPrivateAddress(ip)))
              return {
                ...base,
                status: 'implicit_mx',
                reason: '没有 MX，但存在公网地址；可能使用隐式邮件路由，需人工核实',
              }
            if (ips.some((r) => r.status === 'rejected' && !['ENODATA', 'ENOTFOUND'].includes(r.reason.code)))
              throw new Error('DNS_UNAVAILABLE')
            return { ...base, status: 'invalid', reason: '未发现 MX 或公网邮件路由地址' }
          })(),
          new Promise((resolve) => {
            timer = setTimeout(() => {
              resolver.cancel()
              resolve({ ...base, status: 'unknown', reason: 'DNS 查询超时，请稍后重试' })
            }, 5000)
          }),
        ])
      } catch {
        return { ...base, status: 'unknown', reason: 'DNS 查询失败；不能据此认定邮箱无效' }
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
