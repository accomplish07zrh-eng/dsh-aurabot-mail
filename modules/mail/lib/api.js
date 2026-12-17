import vendor from '../dist/vendor.cjs'
import { clean, draft, fail, parseMessage, sender, warning } from './mail.js'
const gmailHeaders =
  '?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date&fields=id,labelIds,sizeEstimate,payload(headers)'
async function gmailHeader(call, id) {
  const m = await call('/messages/' + encodeURIComponent(id) + gmailHeaders)
  const get = (name) => m.payload.headers.find((h) => h.name.toLowerCase() === name)?.value
  const from = await vendor.simpleParser(Buffer.from('From: ' + clean(get('from'), 1000) + '\r\n\r\n'))
  return {
    id: m.id,
    subject: clean(get('subject')),
    from: sender(from.from?.value[0]),
    date: clean(get('date')),
    bytes: m.sizeEstimate,
    unread: m.labelIds.includes('UNREAD'),
  }
}
const contains = (text, term) => text.toLowerCase().includes(term.toLowerCase())
export async function apiList(call, c, { subject = '', from = '', unread, limit = 10 }) {
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 30 ||
    clean(subject) !== subject ||
    clean(from) !== from
  )
    fail('请检查搜索词和数量（1 至 30）。')
  const matches = (m) =>
    contains(m.subject, subject) && contains(m.from.name + ' ' + m.from.address, from)
  let rows = [],
    more = false
  if (c.provider === 'gmail') {
    const query = new URLSearchParams({
      labelIds: 'INBOX',
      maxResults: String((subject || from) && c.level === 1 ? 50 : limit),
    })
    if (unread) query.append('labelIds', 'UNREAD')
    // Metadata-only grants cannot use Gmail q. Filter header values locally instead.
    if (c.level > 1 && (subject || from))
      query.set(
        'q',
        Object.entries({ subject, from })
          .filter(([, v]) => v)
          .map(([k, v]) => `${k}:"${v.replace(/["\\]/g, ' ')}"`)
          .join(' '),
      )
    const result = await call('/messages?' + query)
    const ids = result.messages ?? []
    more = !!result.nextPageToken
    for (let i = 0; i < ids.length && rows.length < limit; i += 5) {
      const chunk = await Promise.all(ids.slice(i, i + 5).map((m) => gmailHeader(call, m.id)))
      rows.push(...chunk.filter((m) => c.level > 1 || matches(m)))
      if (i + 5 < ids.length && rows.length >= limit) more = true
    }
  } else {
    const query = new URLSearchParams({
      $top: String(subject || from ? 100 : limit),
      $select: 'id,subject,from,receivedDateTime,isRead',
      $orderby: 'receivedDateTime desc',
    })
    if (unread) query.set('$filter', 'receivedDateTime ge 1900-01-01T00:00:00Z and isRead eq false')
    const page = await call('/mailFolders/inbox/messages?' + query)
    more = !!page['@odata.nextLink']
    rows = page.value
      .map((m) => ({
        id: m.id,
        subject: clean(m.subject),
        from: sender(m.from?.emailAddress),
        date: m.receivedDateTime,
        unread: !m.isRead,
      }))
      .filter(matches)
  }
  return { ok: true, warning, messages: rows.slice(0, limit), partial: more || rows.length > limit }
}
async function raw(call, c, id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_=+\/-]{1,1024}$/.test(id)) fail('请使用列表中的邮件编号。')
  if (c.provider === 'gmail') {
    const data = await call('/messages/' + encodeURIComponent(id) + '?format=raw&fields=raw,labelIds')
    if (!data.labelIds?.includes('INBOX')) fail('请重新查收件箱。')
    return Buffer.from(data.raw, 'base64url')
  }
  return call('/mailFolders/inbox/messages/' + encodeURIComponent(id) + '/$value', { binary: true })
}
export async function apiRead(call, c, { id }) {
  return parseMessage(await raw(call, c, id), id)
}
export async function apiDraft(call, c, signal, args) {
  if (!args.replyToId) return draft(c, signal, args)
  const bytes = await raw(call, c, args.replyToId)
  if (bytes.length > 8 * 1024 * 1024) fail('原信过大，请手动起草。')
  const m = await vendor.simpleParser(bytes, {
    skipHtmlToText: true,
    skipTextToHtml: true,
    skipImageLinks: true,
  })
  return draft(c, signal, args, {
    subject: m.subject,
    messageId: m.messageId,
    from: m.from?.value,
    replyTo: m.replyTo?.value,
  })
}
export async function apiSend(call, c, message, check) {
  const { to, subject, text, inReplyTo } = message
  const bytes = await new vendor.MailComposer({
    from: c.email,
    to,
    subject,
    text,
    inReplyTo,
    references: inReplyTo,
    disableFileAccess: true,
    disableUrlAccess: true,
  })
    .compile()
    .build()
  const google = c.provider === 'gmail'
  const body = google ? JSON.stringify({ raw: bytes.toString('base64url') }) : bytes.toString('base64')
  try {
    await call(google ? '/messages/send' : '/sendMail', {
      body,
      check: () => check() && Date.now() < message.expires,
    })
  } catch {
    fail('发信服务未确认投递，请核对邮箱。不会自动重试。')
  }
}
