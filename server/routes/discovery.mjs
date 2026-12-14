export function discoveryRoutes({ discovery, respond }) {
  const { json, readBody } = respond
  const send = (res, result) => json(res, result.ok === false ? 400 : 200, result)
  return [
    {
      method: 'POST',
      path: /^\/v1\/discovery\/jobs\/([^/]+)\/archive$/,
      handler: async (req, res, _url, params) =>
        send(res, discovery.archiveJob(params[1], (await readBody(req))?.archived)),
    },
    { method: 'GET', path: '/v1/discovery/profiles', handler: (_req, res) => send(res, discovery.profiles()) },
    {
      method: 'POST',
      path: '/v1/discovery/profiles',
      handler: async (req, res) => send(res, discovery.saveProfile(await readBody(req))),
    },
    {
      method: 'POST',
      path: /^\/v1\/discovery\/profiles\/([^/]+)\/archive$/,
      handler: async (req, res, _url, params) =>
        send(res, discovery.archiveProfile(params[1], (await readBody(req)).expectedVersion)),
    },
    { method: 'GET', path: '/v1/discovery/health', handler: (_req, res) => json(res, 200, discovery.health()) },
    {
      method: 'GET',
      path: '/v1/discovery/jobs',
      handler: (_req, res, url) => send(res, discovery.list(Object.fromEntries(url.searchParams))),
    },
    {
      method: 'POST',
      path: '/v1/discovery/jobs',
      handler: async (req, res) => send(res, discovery.create(await readBody(req))),
    },
    {
      method: 'GET',
      path: /^\/v1\/discovery\/jobs\/([^/]+)$/,
      handler: (_req, res, url, params) => send(res, discovery.snapshot(params[1], url.searchParams.get('page'))),
    },
    {
      method: 'POST',
      path: /^\/v1\/discovery\/jobs\/([^/]+)\/(pause|resume)$/,
      handler: (_req, res, _url, params) => send(res, discovery.control(params[1], params[2])),
    },
    {
      method: 'POST',
      path: /^\/v1\/discovery\/jobs\/([^/]+)\/candidates\/([^/]+)\/verify$/,
      handler: async (_req, res, _url, params) => send(res, await discovery.verify(params[1], params[2])),
    },
    {
      method: 'POST',
      path: /^\/v1\/discovery\/jobs\/([^/]+)\/candidates\/([^/]+)\/review$/,
      handler: async (req, res, _url, params) => send(res, discovery.review(params[1], params[2], await readBody(req))),
    },
  ]
}
