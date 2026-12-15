export function workbenchRoutes({ workbench, respond, team }) {
  const { json, readBody } = respond
  const send = (res, result) =>
    json(
      res,
      result.ok === false ? 400 : 200,
      result.company ? { ...result, company: { ...result.company, drafts: [] } } : result,
    )
  return [
    {
      method: 'GET',
      path: /^\/v1\/workbench\/drafts\/([^/]+)$/,
      handler: (_req, res, _url, params) => send(res, workbench.getDraft(params[1])),
    },
    {
      method: 'POST',
      path: /^\/v1\/workbench\/jobs\/([^/]+)\/archive$/,
      handler: async (req, res, _url, params) =>
        send(res, workbench.archiveJob(params[1], (await readBody(req))?.archived)),
    },
    {
      method: 'POST',
      path: /^\/v1\/workbench\/companies\/([^/]+)\/assign$/,
      handler: async (req, res, _url, params) =>
        send(
          res,
          workbench.assignOwner(
            decodeURIComponent(params[1]),
            await readBody(req),
            req.principal,
            team.info(req.principal).members,
            { drafts: false },
          ),
        ),
    },
    {
      method: 'POST',
      path: /^\/v1\/workbench\/companies\/([^/]+)\/verify-email$/,
      handler: async (_req, res, _url, params) => send(res, await workbench.verifyEmail(decodeURIComponent(params[1]))),
    },
    {
      method: 'GET',
      path: '/v1/workbench/companies',
      handler: (_req, res, url) => send(res, workbench.companies(Object.fromEntries(url.searchParams))),
    },
    { method: 'GET', path: '/v1/workbench/metrics', handler: (_req, res) => send(res, workbench.metrics()) },
    {
      method: 'GET',
      path: /^\/v1\/workbench\/companies\/([^/]+)$/,
      handler: (_req, res, _url, params) =>
        send(res, workbench.company(decodeURIComponent(params[1]), { drafts: false })),
    },
    {
      method: 'POST',
      path: /^\/v1\/workbench\/companies\/([^/]+)$/,
      handler: async (req, res, _url, params) =>
        send(res, workbench.updateCompany(decodeURIComponent(params[1]), await readBody(req), { drafts: false })),
    },
    {
      method: 'POST',
      path: /^\/v1\/workbench\/companies\/([^/]+)\/outcomes$/,
      handler: async (req, res, _url, params) =>
        send(res, workbench.recordOutcome(decodeURIComponent(params[1]), await readBody(req))),
    },
    {
      method: 'GET',
      path: '/v1/workbench/jobs',
      handler: (_req, res, url) => send(res, workbench.jobs(Object.fromEntries(url.searchParams))),
    },
    {
      method: 'POST',
      path: '/v1/workbench/jobs',
      handler: async (req, res) => send(res, workbench.createJob(await readBody(req))),
    },
    {
      method: 'POST',
      path: /^\/v1\/workbench\/jobs\/([^/]+)\/(pause|resume|retry-failed)$/,
      handler: (_req, res, _url, params) => send(res, workbench.control(params[1], params[2])),
    },
    {
      method: 'GET',
      path: '/v1/workbench/drafts',
      handler: (_req, res, url) => send(res, workbench.draftSummaries(Object.fromEntries(url.searchParams))),
    },
    {
      method: 'POST',
      path: '/v1/workbench/drafts/export',
      handler: async (req, res) => send(res, workbench.exportDrafts(await readBody(req))),
    },
    {
      method: 'POST',
      path: /^\/v1\/workbench\/drafts\/([^/]+)$/,
      handler: async (req, res, _url, params) => send(res, workbench.editDraft(params[1], await readBody(req))),
    },
  ]
}
