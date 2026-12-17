import tls from 'node:tls'
import { generate } from 'selfsigned'
import { SMTPServer } from 'smtp-server'
import { text } from 'node:stream/consumers'
export async function fixture() {
  const { private: key, cert } = await generate([{ name: 'commonName', value: 'localhost' }], {
    algorithm: 'sha256',
    extensions: [
      { name: 'basicConstraints', cA: true },
      {
        name: 'subjectAltName',
        altNames: [
          { type: 7, ip: '127.0.0.1' },
          { type: 2, value: 'localhost' },
        ],
      },
    ],
  })
  const old = tls.getCACertificates('default')
  tls.setDefaultCACertificates([...old, cert])
  const sent = [],
    commands = [],
    sockets = new Set()
  const data = { sent, commands, smtpLogins: 0, validity: 71, delay: 0 }
  const smtp = new SMTPServer({
    secure: true,
    key,
    cert,
    logger: false,
    disableReverseLookup: true,
    onAuth(auth, session, done) {
      data.smtpLogins++
      if (auth.password !== 'test-only') return done(Error('Bad password'))
      done(null, { user: auth.username })
    },
    async onData(stream, session, done) {
      sent.push({ user: session.user, to: session.envelope.rcptTo[0].address, body: await text(stream) })
      done()
    },
  })
  smtp.on('error', () => {})
  const imap = tls.createServer({ key, cert }, (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    const write = (s) => socket.write(s + '\r\n')
    const caps = 'IMAP4rev1 AUTH=PLAIN SASL-IR'
    write(`* OK [CAPABILITY ${caps}] ready`)
    let input = '',
      user = '',
      authTag = ''
    socket.on('data', (chunk) => {
      input += chunk.toString()
      while (input.includes('\r\n')) {
        const end = input.indexOf('\r\n'),
          line = input.slice(0, end)
        input = input.slice(end + 2)
        const [tag, cmd, ...args] = authTag ? [authTag, 'AUTHENTICATE', 'PLAIN', line] : line.split(' ')
        authTag = ''
        const ok = () => write(tag + ' OK done')
        if (cmd !== 'AUTHENTICATE' && cmd !== 'LOGIN') commands.push(line)
        if (cmd === 'CAPABILITY') write('* CAPABILITY ' + caps)
        else if (cmd === 'AUTHENTICATE') {
          if (!args[1]) {
            authTag = tag
            write('+ ')
            continue
          }
          const [, name, pass] = Buffer.from(args[1] ?? '', 'base64')
            .toString()
            .split('\0')
          if (pass !== 'test-only') {
            write(tag + ' NO [AUTHENTICATIONFAILED] denied ' + pass)
            continue
          }
          user = name
        } else if (cmd === 'LIST') write('* LIST (\\HasNoChildren) "/" "INBOX"')
        else if (cmd === 'EXAMINE') {
          write('* FLAGS (\\Seen)')
          write('* 1 EXISTS')
          write(`* OK [UIDVALIDITY ${data.validity}] valid`)
          write('* OK [UIDNEXT 10] next')
          write(tag + ' OK [READ-ONLY] ready')
          continue
        } else if (cmd === 'UID' && args[0] === 'SEARCH') write('* SEARCH 9')
        else if (cmd === 'UID' && args[0] === 'FETCH') {
          const raw = Buffer.from(
            [
              'From: Sam <sam@example.org>',
              'To: ' + user,
              'Subject: Hi ' + user,
              'Content-Type: multipart/mixed; boundary=xyz',
              '',
              '--xyz',
              'Content-Type: text/html; charset=utf-8',
              '',
              '<b>你好 ' + user + '</b><img src="https://example.invalid/track"><script>evil()</script>',
              '--xyz',
              'Content-Type: text/plain; name="demo.txt"',
              'Content-Disposition: attachment; filename="demo.txt"',
              '',
              'file',
              '--xyz--',
              '',
            ].join('\r\n'),
          )
          const env = `(NIL "Hi ${user}" (("Sam" NIL "sam" "example.org")) NIL ((NIL NIL "reply" "example.org")) NIL NIL NIL NIL "<demo@example.org>")`
          const response = () => {
            if (socket.destroyed) return
            if (line.includes('BODY.PEEK[]')) write(`* 1 FETCH (UID 9 BODY[] {${raw.length}}\r\n${raw})`)
            else write(`* 1 FETCH (UID 9 FLAGS () RFC822.SIZE ${raw.length} ENVELOPE ${env})`)
            ok()
          }
          if (data.delay) setTimeout(response, data.delay)
          else response()
          continue
        } else if (cmd === 'LOGOUT') {
          write('* BYE')
          ok()
          socket.end()
          continue
        } else if (cmd !== 'NOOP') {
          write(tag + ' BAD unsupported')
          continue
        }
        ok()
      }
    })
  })
  const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  await listen(imap)
  await listen(smtp)
  data.config = (name = 'alice', level = 1) => ({
    provider: 'custom',
    level,
    email: name + '@example.org',
    password: 'test-only',
    imap: { host: '127.0.0.1', port: imap.address().port },
    smtp: { host: '127.0.0.1', port: smtp.server.address().port },
  })
  data.close = () => {
    for (const s of sockets) s.destroy()
    imap.close()
    smtp.close()
    tls.setDefaultCACertificates(old)
  }
  return data
}
