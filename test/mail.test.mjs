import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fixture } from './fixture.mjs'
import { apply, toolSummary } from '../modules/mail/lib/index.js'
import { configuration } from '../modules/mail/lib/mail.js'
function host(root, accounts) {
  const handlers = {},
    events = {},
    scopes = []
  const ctx = {
    logger: console,
    dataDir: (...p) => join(root, ...p),
    bots: {
      list: () => accounts,
      get: (id, platform) => accounts.find((b) => b.id === id && b.platform === platform),
    },
    botScope: () => ({
      signal: new AbortController().signal,
      onDispose: (fn) => {
        scopes.push(fn)
        return () => {}
      },
    }),
    on: (k, fn) => (events[k] = fn),
    setInterval() {},
    server: {
      get: (k, fn) => (handlers[k] = fn),
      post: (k, fn) => (handlers[k] = fn),
      body: async (r) => r,
    },
    turnFromOwner: () => ctx.owner,
    owner: true,
    tool: (factory) => (ctx.tools = factory),
  }
  apply(ctx)
  const where = (b) => ({
    sessionId: 't',
    selfId: b.selfId,
    session: { authority: 5, platformTurn: true, bot: { ...b } },
    target: { type: 'private', platform: b.platform, botId: b.id },
  })
  const post = (key, path, opts = {}) => handlers['/' + path]({ botKey: key, ...opts })
  return {
    ctx,
    events,
    scopes,
    where,
    post,
    tools: (b) => ctx.tools(where(b)),
    keys: () => handlers['/bots']().bots.map((b) => b.key),
  }
}
test('QQ preset pins both endpoints and defaults to list only', () => {
  const c = configuration({
    provider: 'qq',
    email: 'test@qq.com',
    password: 'demo',
    imap: { host: 'other' },
  })
  assert.deepEqual(c.imap, { host: 'imap.qq.com', port: 993 })
  assert.deepEqual(c.smtp, { host: 'smtp.qq.com', port: 465 })
  assert.equal(c.level, 1)
  assert.equal(configuration({ ...c, level: 5 }).level, 5)
  assert.throws(() => configuration({ ...c, level: 6 }))
  assert.throws(() => configuration({ ...c, email: 'a@b.com\r\nCc:b@c.com' }))
})
test('TLS mail and AuraBot permissions', async (t) => {
  const f = await fixture(),
    root = mkdtempSync(join(tmpdir(), 'mail-unit-'))
  const one = { platform: 'qq', id: 'same', selfId: '123', status: 'online' },
    two = { ...one, platform: 'other', selfId: '456' },
    accounts = [one, two]
  const { ctx, events, where, keys, tools, post } = host(root, accounts)
  const [a, b] = keys()
  t.after(() => {
    events.dispose()
    f.close()
    rmSync(root, { recursive: true, force: true })
  })
  await t.test('authentication failure does not persist or echo credentials', async () => {
    const result = await post(a, 'connect', { ...f.config(), password: 'invalid-secret' })
    assert.equal(result.ok, false)
    assert.doesNotMatch(JSON.stringify(result), /invalid-secret/)
    assert.equal((await post(a, 'state')).bound, false)
    assert.equal((await post('../', 'connect', f.config())).ok, false)
  })
  await t.test('default list has no SMTP, body, draft or cross-account data', async () => {
    const state = await post(a, 'connect', f.config())
    assert.equal(state.ok, true, JSON.stringify(state))
    assert.equal(f.smtpLogins, 0)
    assert.doesNotMatch(JSON.stringify(state), /test-only/)
    assert.equal((await post(b, 'connect', f.config())).ok, false)
    assert.equal((await post(b, 'connect', f.config('bob', 2))).ok, true)
    assert.equal(tools(one).length, 1)
    assert.equal(tools(two).length, 2)
    assert.doesNotMatch(toolSummary({ tools: ['mail_list'] }), /正文|起草/)
    const [alice, bob] = await Promise.all([
      tools(one)[0].execute({ unread: true, from: 'sam', subject: 'Hi', botKey: b }),
      tools(two)[0].execute({}),
    ])
    assert.equal(alice.messages[0].subject, 'Hi alice@example.org')
    assert.equal(bob.messages[0].subject, 'Hi bob@example.org')
    assert.equal(alice.messages[0].id, '71:9')
    assert.ok(
      f.commands.some((c) => c.includes('UNSEEN') && c.includes('SUBJECT') && c.includes('FROM')),
    )
    assert.ok(!f.commands.some((c) => c.includes('BODY.PEEK')))
    const dir = join(root, 'connections')
    for (const n of readdirSync(dir))
      assert.doesNotMatch(readFileSync(join(dir, n), 'utf8'), /test-only|alice@example/)
  })
  await t.test('owner only, no groups, synthetic turns, mixed ranks or switched account', async () => {
    const w = where(one)
    for (const patch of [
      { authority: 4 },
      { authority: 1 },
      { platformTurn: false },
      { participantRanks: [5, 4] },
      { bot: two },
    ])
      assert.deepEqual(ctx.tools({ ...w, session: { ...w.session, ...patch } }), [])
    assert.deepEqual(ctx.tools({ ...w, target: { ...w.target, type: 'group' } }), [])
    const old = tools(one)[0]
    ctx.owner = false
    assert.equal((await old.execute()).ok, false)
    ctx.owner = true
    one.selfId = '789'
    assert.equal(tools(one).length, 0)
    assert.equal((await old.execute()).ok, false)
    one.selfId = '123'
  })
  await t.test('HTML mail, attachment metadata, PEEK, stale UIDVALIDITY', async () => {
    const reader = tools(two)[1]
    const r = await reader.execute({ id: '71:9' })
    assert.match(r.text, /你好 bob/)
    assert.doesNotMatch(r.text, /track|evil|script/)
    assert.equal(r.attachments[0].filename, 'demo.txt')
    assert.ok(f.commands.some((c) => c.includes('BODY.PEEK[]')))
    f.validity = 72
    assert.equal((await reader.execute({ id: '71:9' })).ok, false)
    f.validity = 71
  })
  const compose = { to: 'guest@example.org', subject: '你好', text: '请查收' }
  await t.test('draft-only tier cannot send, including a forged panel request', async () => {
    await post(a, 'level', { level: 3 })
    const tool = tools(one)[2]
    assert.ok(tool)
    assert.equal((await tool.execute({ ...compose, to: 'a@example.org,b@example.org' })).ok, false)
    assert.equal(
      (await tool.execute({ ...compose, subject: 'test\r\nBcc: user@example.org' })).ok,
      false,
    )
    assert.ok((await tool.execute(compose)).ok)
    const { pending } = await post(a, 'state')
    assert.equal((await post(a, 'send', { draftId: pending.id, confirm: true })).ok, false)
    assert.equal(f.smtpLogins, 0)
  })
  await t.test('only the reviewed draft can be submitted, at most once', async () => {
    const upgraded = await post(a, 'level', { level: 4 })
    assert.equal(upgraded.level, 4, JSON.stringify(upgraded))
    assert.equal(f.sent.length, 0)
    const tool = tools(one)[2]
    assert.ok((await tool.execute({ replyToId: '71:9', text: '回复正文' })).ok)
    const { pending } = await post(a, 'state')
    assert.equal(pending.to, 'reply@example.org')
    assert.equal(pending.inReplyTo, '<demo@example.org>')
    const request = { draftId: pending.id, confirm: true, to: 'wrong@example.org' }
    assert.equal((await post(a, 'send', { ...request, draftId: upgraded.pending.id })).ok, false)
    assert.equal((await post(b, 'send', request)).ok, false)
    assert.equal((await post(a, 'send', { draftId: pending.id })).ok, false)
    const results = await Promise.all([post(a, 'send', request), post(a, 'send', request)])
    assert.equal(results.filter((r) => r.ok).length, 1)
    assert.equal(f.sent.length, 1)
    assert.equal(f.sent[0].to, pending.to)
    assert.equal(f.sent[0].user, 'alice@example.org')
    assert.match(f.sent[0].body, /In-Reply-To: <demo@example.org>/i)
    assert.equal((await post(a, 'send', request)).ok, false)
  })
  await t.test('L5 delivers new mail and replies without approval, L4 does not', async () => {
    assert.equal(tools(one).length, 3)
    const before = f.sent.length
    assert.equal((await post(a, 'level', { level: 5 })).level, 5)
    const direct = tools(one).find((t) => t.name === 'mail_send')
    assert.match(toolSummary({ tools: [direct.name] }), /无需确认/)
    assert.equal((await direct.execute({ ...compose, botKey: b })).ok, true)
    assert.equal(f.sent[before].user, 'alice@example.org')
    assert.equal(f.sent[before].to, compose.to)
    assert.equal((await post(a, 'state')).pending, undefined)
    assert.ok((await direct.execute({ replyToId: '71:9', text: '收到。' })).ok)
    assert.equal(f.sent[before + 1].to, 'reply@example.org')
    assert.equal((await direct.execute({ ...compose, replyToId: '71:9' })).ok, false)
    assert.equal((await direct.execute({ ...compose, to: 'bad@a.com,other@b.com' })).ok, false)
    assert.equal(
      tools(two).some((t) => t.name === 'mail_send'),
      false,
    )
    ctx.owner = false
    assert.equal((await direct.execute(compose)).ok, false)
    ctx.owner = true
    one.selfId = 'switch'
    assert.equal((await direct.execute(compose)).ok, false)
    one.selfId = '123'
    assert.equal(f.sent.length, before + 2)
  })
  await t.test(
    'bot-only turns expose only direct send and check scope, owner room and noTools',
    async () => {
      const w = where(one)
      const background = {
        sessionId: 'sys',
        session: { bot: { ...one }, authority: 0, participantRanks: [], platformTurn: false },
        actors: () => [],
        chat: { kind: 'system', chatId: 'system:test#qq/same', noTools: false },
      }
      const [send] = ctx.tools(background)
      assert.deepEqual(
        ctx.tools(background).map((t) => t.name),
        ['mail_send'],
      )
      const before = f.sent.length
      assert.equal((await send.execute({ replyToId: '71:9', text: 'private' })).ok, false)
      assert.ok((await send.execute(compose)).ok)
      for (const patch of [
        { noTools: true },
        { roomTarget: w.target },
        { chatId: 'system:test#other/same' },
      ])
        assert.deepEqual(ctx.tools({ ...background, chat: { ...background.chat, ...patch } }), [])
      assert.deepEqual(ctx.tools({ ...w, target: { ...w.target, type: 'group' } }), [])
      assert.deepEqual(ctx.tools({ ...w, session: { ...w.session, authority: 4 } }), [])
      const proactive = {
        ...background,
        target: w.target,
        chat: { kind: 'private' },
        session: { ...background.session, platformTurn: true },
      }
      assert.deepEqual(
        ctx.tools(proactive).map((t) => t.name),
        ['mail_send'],
      )
      assert.ok((await ctx.tools(proactive)[0].execute(compose)).ok)
      ctx.owner = false
      assert.deepEqual(ctx.tools(proactive), [])
      ctx.owner = true
      assert.equal(f.sent.length, before + 2)
      await post(a, 'level', { level: 4 })
      assert.deepEqual(ctx.tools(background), [])
      assert.deepEqual(ctx.tools(proactive), [])
      assert.equal((await send.execute(compose)).ok, false)
    },
  )
  await t.test('downgrade while looking up the original stops L5 before submission', async () => {
    await post(a, 'level', { level: 5 })
    const direct = tools(one)[3],
      before = f.sent.length
    f.delay = 200
    const pending = direct.execute({ replyToId: '71:9', text: 'cancel' })
    await new Promise((r) => setTimeout(r, 60))
    await post(a, 'level', { level: 4 })
    f.delay = 0
    assert.equal((await pending).ok, false)
    assert.equal(f.sent.length, before)
  })
  await t.test('downgrade cancels ongoing read and removes draft and stale tools', async () => {
    const old = tools(one)
    await old[2].execute(compose)
    f.delay = 220
    const reading = old[1].execute({ id: '71:9' })
    await new Promise((r) => setTimeout(r, 75))
    const result = await post(a, 'level', { level: 1 })
    assert.ok(!result.pending)
    assert.equal((await reading).ok, false)
    f.delay = 0
    assert.equal((await old[2].execute(compose)).ok, false)
    assert.equal(tools(one).length, 1)
    assert.equal(tools(two).length, 2)
  })
  await t.test('pause persists, resume, disconnect and forget are isolated', async () => {
    await post(a, 'enabled', { enabled: false })
    events.dispose()
    const h = host(root, accounts)
    assert.equal(h.tools(one).length, 0)
    assert.equal(h.tools(two).length, 2)
    await h.post(a, 'enabled', { enabled: true })
    assert.equal(h.tools(one).length, 1)
    const old = h.tools(two)[1]
    h.events['bot/offline'](two)
    assert.equal((await old.execute({ id: '71:9' })).ok, false)
    h.events['bot/online'](two)
    await h.post(a, 'forget')
    assert.equal(h.tools(one).length, 0)
    assert.equal(h.tools(two).length, 2)
    h.events.dispose()
  })
})

for (const provider of ['gmail', 'microsoft'])
  test(provider + ' loopback PKCE, grants, refresh, inbox and send', async (t) => {
    const google = provider === 'gmail',
      one = { platform: 'qq', id: 'id', selfId: '123', status: 'online' }
    const root = mkdtempSync(join(tmpdir(), 'mail-oauth-')),
      h = host(root, [one]),
      [a] = h.keys()
    const original = global.fetch,
      post = (path, args) => h.post(a, path, args)
    const requests = [],
      sent = []
    const mime =
      'Subject: Meeting\r\nFrom: Sam <sam@example.org>\r\nMessage-ID: <server@example.org>\r\n\r\nagenda'
    let consent,
      refreshes = 0
    t.after(() => {
      global.fetch = original
      h.events.dispose()
      rmSync(root, { recursive: true, force: true })
    })
    global.fetch = async (input, options) => {
      const url = new URL(input)
      requests.push(url)
      if (url.pathname.endsWith('/token')) {
        const body = options.body
        if (body.get('grant_type') === 'authorization_code') {
          assert.equal(body.get('code'), 'verified')
          assert.equal(body.get('redirect_uri'), consent.get('redirect_uri'))
          const { createHash } = await import('node:crypto')
          assert.equal(
            createHash('sha256').update(body.get('code_verifier')).digest('base64url'),
            consent.get('code_challenge'),
          )
        } else {
          assert.equal(body.get('refresh_token'), 'refresh-value')
          refreshes++
        }
        return Response.json({
          access_token: 'access-value',
          refresh_token: 'refresh-value',
          expires_in: 3600,
          scope: consent.get('scope'),
        })
      }
      assert.equal(url.host, google ? 'gmail.googleapis.com' : 'graph.microsoft.com')
      assert.equal(options.headers.Authorization, 'Bearer access-value')
      if (options.method === 'POST') {
        assert.ok(url.pathname.endsWith(google ? '/messages/send' : '/sendMail'))
        sent.push(Buffer.from(google ? JSON.parse(options.body).raw : options.body, 'base64').toString())
        return google ? Response.json({ id: 'sent' }) : new Response(null, { status: 202 })
      }
      if (url.pathname.endsWith('/profile') || url.pathname.endsWith('/me'))
        return Response.json({ emailAddress: 'owner@example.org', mail: 'owner@example.org' })
      if (url.pathname.endsWith('/messages'))
        return Response.json(
          google
            ? { messages: [{ id: 'abcd' }] }
            : {
                value: [
                  {
                    id: 'abcd',
                    subject: 'Meeting',
                    from: { emailAddress: { name: 'Sam', address: 'sam@example.org' } },
                    isRead: false,
                  },
                ],
              },
        )
      if (url.searchParams.get('format') === 'metadata')
        return Response.json({
          id: 'abcd',
          labelIds: ['INBOX', 'UNREAD'],
          payload: {
            headers: [
              { name: 'From', value: 'Sam <sam@example.org>' },
              { name: 'Subject', value: 'Meeting' },
            ],
          },
        })
      if (url.searchParams.get('format') === 'raw')
        return Response.json({ raw: Buffer.from(mime).toString('base64url'), labelIds: ['INBOX'] })
      if (url.pathname.endsWith('/$value')) return new Response(mime)
      throw Error('Unexpected endpoint')
    }
    async function connect(level) {
      const r = await post('authorize', {
        level,
        provider,
        clientId: 'desktop-id',
        clientSecret: 'fake-client-secret',
      })
      assert.ok(r.ok)
      assert.doesNotMatch(r.url, /fake-client-secret/)
      consent = new URL(r.url).searchParams
      const cb = new URL(consent.get('redirect_uri'))
      cb.hostname = '127.0.0.1'
      assert.equal((await original(cb + '?state=bad&code=no')).status, 400)
      assert.equal((await original(cb + '?state=' + r.flowId + '&code=verified')).status, 200)
      const bound = await post('finish', { flowId: r.flowId })
      assert.equal(bound.level, level, JSON.stringify(bound))
      assert.doesNotMatch(JSON.stringify(bound), /secret|refresh-value|access-value/)
      assert.equal((await post('finish', { flowId: r.flowId })).ok, false)
      return consent.get('scope')
    }
    const readOnly = await connect(1)
    assert.match(readOnly, google ? /gmail.metadata/ : /Mail.ReadBasic/)
    assert.doesNotMatch(readOnly, /send/i)
    assert.equal((await post('level', { level: 4 })).ok, false)
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    t.mock.timers.tick(3560000)
    const [l, r] = await Promise.all([
      h.tools(one)[0].execute({ subject: 'Meet' }),
      h.tools(one)[0].execute({ from: 'sam' }),
    ])
    assert.equal(l.messages[0].subject, 'Meeting')
    assert.equal(r.messages.length, 1)
    assert.equal(refreshes, 1)
    assert.ok(
      !requests.some(
        (u) =>
          u.searchParams.has('q') ||
          u.searchParams.get('format') === 'raw' ||
          u.pathname.endsWith('/$value'),
      ),
    )
    assert.match(await connect(4), /send/i)
    const tools = h.tools(one)
    assert.equal((await tools[1].execute({ id: 'abcd' })).text.trim(), 'agenda')
    assert.equal((await tools[2].execute({ replyToId: 'abcd', text: 'Got it' })).to, 'sam@example.org')
    const pending = (await post('state')).pending
    assert.equal(sent.length, 0)
    assert.ok((await post('send', { draftId: pending.id, confirm: true })).ok)
    assert.equal(sent.length, 1)
    assert.match(sent[0], /To: sam@example.org/)
    assert.equal(tools.length, 3)
    assert.equal((await post('level', { level: 5 })).level, 5)
    const send = h.tools(one)[3]
    assert.ok((await send.execute({ to: 'person@example.org', subject: 'Test', text: 'Direct' })).ok)
    assert.equal(sent.length, 2)
    assert.match(sent[1], /To: person@example.org/)
    assert.equal((await post('level', { level: 4 })).level, 4)
    assert.equal(
      (await send.execute({ to: 'other@example.org', subject: 'Test', text: 'Denied' })).ok,
      false,
    )
    assert.equal(sent.length, 2)
    assert.match(await connect(5), /send/i)
    assert.equal(h.tools(one).length, 4)
    assert.equal((await post('level', { level: 1 })).level, 1)
    assert.equal((await tools[1].execute({ id: 'abcd' })).ok, false)
    assert.equal(h.tools(one).length, 1)
    t.mock.timers.tick(3560000)
    assert.ok((await h.tools(one)[0].execute({})).ok)
    assert.equal(refreshes, 2)
  })
