import { createServer } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { fail, level, address } from './mail.js'
const ms = 'https://login.microsoftonline.com/common/oauth2/v2.0/'
const gmail = 'https://gmail.googleapis.com/gmail/v1/users/me'
const graph = 'https://graph.microsoft.com/v1.0/me'
export const isApi = (c) => c?.provider === 'gmail' || c?.provider === 'microsoft'
export function scopes(c) {
  const read = level(c.level) > 1,
    send = c.level >= 4
  if (c.provider === 'gmail')
    return [read ? 'readonly' : 'metadata', ...(send ? ['send'] : [])].map(
      (s) => 'https://www.googleapis.com/auth/gmail.' + s,
    )
  return [
    'offline_access',
    'User.Read',
    read ? 'Mail.Read' : 'Mail.ReadBasic',
    ...(send ? ['Mail.Send'] : []),
  ]
}
const random = () => randomBytes(32).toString('base64url')
export async function authorize(input, signal) {
  const google = input.provider === 'gmail'
  const config = {
    provider: input.provider,
    clientId: input.clientId?.trim(),
    level: level(input.level),
    clientSecret: google ? input.clientSecret?.trim() : undefined,
  }
  if (
    !isApi(config) ||
    !config.clientId ||
    !/^[a-z0-9._-]{1,256}$/i.test(config.clientId) ||
    (google && !config.clientSecret)
  )
    fail('请检查桌面应用的客户端 ID 和密钥。')
  const state = random(),
    verifier = random()
  const flow = { config, state, verifier, expires: Date.now() + 300000 }
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    const params = new URLSearchParams(req.url.split('?')[1])
    const code = params.get('code')
    if (
      req.method !== 'GET' ||
      !req.url.startsWith('/?') ||
      params.get('state') !== state ||
      !code ||
      flow.code ||
      Date.now() >= flow.expires
    ) {
      res.statusCode = 400
      res.end('授权无效或已取消，请回到 AuraBot 重新开始。')
      return
    }
    flow.code = code
    res.end('已收到授权，请返回 AuraBot 面板完成绑定。')
    server.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  flow.redirect = `http://${google ? '127.0.0.1' : 'localhost'}:${server.address().port}/`
  flow.url =
    (google ? 'https://accounts.google.com/o/oauth2/v2/auth' : ms + 'authorize') +
    '?' +
    new URLSearchParams({
      response_type: 'code',
      client_id: config.clientId,
      redirect_uri: flow.redirect,
      scope: scopes(config).join(' '),
      state,
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      prompt: 'consent',
      ...(google ? { access_type: 'offline' } : { response_mode: 'query' }),
    })
  const timer = setTimeout(() => flow.close(), 300000)
  timer.unref()
  flow.close = () => {
    clearTimeout(timer)
    server.close()
    server.closeAllConnections()
    signal.removeEventListener('abort', flow.close)
    delete flow.code
    delete flow.verifier
    delete flow.config
  }
  signal.addEventListener('abort', flow.close, { once: true })
  if (signal.aborted) {
    flow.close()
    signal.throwIfAborted()
  }
  return flow
}
async function request(url, options, signal, binary = false) {
  const response = await fetch(url, {
    ...options,
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
  })
  if (!response.ok) {
    await response.body?.cancel()
    fail(`邮箱 API 请求失败（${response.status}），请检查授权、服务开关或配额。`)
  }
  if (response.status === 202 || response.status === 204) return
  const chunks = []
  let n = 0
  for await (const chunk of response.body) {
    n += chunk.length
    if (n > (binary ? 8 : 12) * 1024 * 1024) fail('邮件过大，请在邮箱客户端阅读。')
    chunks.push(chunk)
  }
  const bytes = Buffer.concat(chunks)
  return binary ? bytes : JSON.parse(bytes.toString())
}
async function exchange(c, values, signal) {
  const google = c.provider === 'gmail'
  // A local downgrade does not grant a different OAuth scope (e.g. metadata vs readonly).
  const granted = scopes({ ...c, level: c.grantLevel })
  const body = new URLSearchParams({
    client_id: c.clientId,
    ...(google ? { client_secret: c.clientSecret } : { scope: granted.join(' ') }),
    ...values,
  })
  const token = await request(
    google ? 'https://oauth2.googleapis.com/token' : ms + 'token',
    { method: 'POST', body },
    signal,
  )
  const grants = token.scope
    ?.split(' ')
    .map((s) => s.replace('https://graph.microsoft.com/', '').toLowerCase())
  if (
    !token.access_token ||
    !Number.isFinite(Number(token.expires_in)) ||
    (grants && granted.some((s) => s !== 'offline_access' && !grants.includes(s.toLowerCase())))
  )
    fail('缺少必要的邮箱权限，请重新授权。')
  return {
    access: token.access_token,
    refresh: token.refresh_token ?? c.refresh,
    expires: Date.now() + Number(token.expires_in) * 1000,
  }
}
export async function finish(flow, signal) {
  if (!flow?.code || !flow.config || Date.now() >= flow.expires)
    fail('请先在浏览器授权，超时后重新开始。')
  const c = flow.config
  c.grantLevel = c.level
  const values = {
    grant_type: 'authorization_code',
    code: flow.code,
    redirect_uri: flow.redirect,
    code_verifier: flow.verifier,
  }
  flow.close()
  Object.assign(c, await exchange(c, values, signal))
  if (!c.refresh) fail('未获取离线授权，请撤销旧授权后重新登录。')
  c.email = await profile(
    api(c, signal, (token) => Object.assign(c, token)),
    c,
  )
  return c
}
export async function profile(call, c) {
  if (c.provider === 'gmail') return address((await call('/profile')).emailAddress)
  const user = await call('?$select=mail,userPrincipalName')
  await call('/mailFolders/inbox/messages?$top=1&$select=id')
  return address(user.mail || user.userPrincipalName)
}
const refreshing = new WeakMap()
export function api(c, signal, persist) {
  return async (path, { binary = false, body, check } = {}) => {
    signal.throwIfAborted()
    if (c.expires < Date.now() + 60000) {
      if (!refreshing.has(c))
        refreshing.set(
          c,
          exchange(c, { grant_type: 'refresh_token', refresh_token: c.refresh }, signal)
            .then((token) => {
              signal.throwIfAborted()
              persist(token)
            })
            .finally(() => refreshing.delete(c)),
        )
      await refreshing.get(c)
    }
    const google = c.provider === 'gmail'
    const headers = { Authorization: 'Bearer ' + c.access }
    if (body) {
      if (!check() || ![4, 5].includes(c.level)) fail('草稿已过期或权限已变更。')
      headers['content-type'] = google ? 'application/json' : 'text/plain'
    }
    return request(
      (google ? gmail : graph) + path,
      { headers, method: body ? 'POST' : 'GET', body },
      signal,
      binary,
    )
  }
}
