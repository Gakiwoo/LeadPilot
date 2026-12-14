import { verifyToken } from './security.mjs'
export function createTeam({ env = process.env, security, store } = {}) {
  const raw = env.LEADPILOT_TEAM_MEMBERS
  let members = []
  if (raw) {
    try {
      members = JSON.parse(raw)
    } catch {
      throw new Error('LEADPILOT_TEAM_MEMBERS 必须为合法 JSON')
    }
    if (
      !Array.isArray(members) ||
      !members.length ||
      members.length > 50 ||
      members.some(
        (m) =>
          !m ||
          !/^[a-zA-Z0-9_-]{1,60}$/.test(m.id) ||
          typeof m.name !== 'string' ||
          !m.name.trim() ||
          m.name.length > 80 ||
          !['admin', 'editor', 'viewer'].includes(m.role) ||
          typeof m.token !== 'string' ||
          m.token.length < 24,
      ) ||
      new Set(members.map((m) => m.id)).size !== members.length ||
      new Set(members.map((m) => m.token)).size !== members.length
    )
      throw new Error('团队成员配置无效；成员 ID、角色及至少 24 字符的独立令牌必须完整且唯一')
  }
  function identify(req) {
    const authorization = String(req.headers?.authorization ?? '')
    const token = authorization.startsWith('Bearer ')
      ? authorization.slice(7)
      : String(req.headers?.['x-leadpilot-token'] ?? '')
    const user = members.find((m) => verifyToken(token, m.token))
    if (user) return { id: user.id, name: user.name, role: user.role }
    if (security.authOk(req) && (!members.length || security.sec.token))
      return { id: 'system-admin', name: '管理员', role: 'admin' }
    return null
  }
  function allows(user, method, path) {
    if (!user) return false
    if (user.role === 'admin') return true
    const shared = /^\/v1\/(workbench|discovery|team)(\/|$)/.test(path)
    if (method === 'GET') return shared
    if (user.role === 'viewer') return false
    return /^\/v1\/(workbench|discovery|contacts)(\/|$)/.test(path) || path === '/v1/import/companies'
  }
  return {
    identify,
    allows,
    info: (user) => ({
      ok: true,
      enabled: Boolean(members.length),
      user,
      members: members.map(({ id, name, role }) => ({ id, name, role })),
      note: '同一团队共享客户库；角色控制读写，不提供跨组织或按负责人隔离。',
    }),
    audit(user, method, path) {
      store.auditAppend({
        kind: 'team_request',
        actor: user.id,
        role: user.role,
        method,
        path,
        at: Date.now(),
        note: '已授权请求记录，不代表业务操作成功',
      })
    },
  }
}
