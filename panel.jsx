const { Card, Btn } = ui
const levels = [
  '',
  '1 · 只查列表',
  '2 · 可读正文',
  '3 · 可起草与回复',
  '4 · 面板确认后可发信',
  '5 · Bot 自主发信',
]
const hints = [
  '',
  '仅返回主题、发件人、时间、大小和未读状态。',
  '增加正文和附件信息。读信保留未读状态。',
  '增加临时草稿，面板可预览和复制。发信关闭。',
  '增加发信。每封都要在这里核对并确认。',
  '此 Bot 可以自行决定收件人和内容，直接发送邮件，无需你逐封确认。',
]
const field = {
  width: '100%',
  minWidth: 0,
  boxSizing: 'border-box',
  padding: '9px 11px',
  color: 'inherit',
  background: 'var(--ab-card-2)',
  border: '1px solid var(--ab-line-2)',
  borderRadius: 8,
}
const stack = { display: 'grid', gap: 12, minWidth: 0, overflowWrap: 'anywhere' }
const row = { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }
export default function MailPanel({ running, accounts = [] }) {
  const [bots, setBots] = React.useState([]),
    [key, select] = React.useState(''),
    [error, setError] = React.useState('')
  const reload = React.useCallback(async () => {
    try {
      const r = await call('/bots')
      if (!r.ok) throw Error()
      setBots(r.bots)
      select((k) => (r.bots.some((b) => b.key === k) ? k : r.bots.length === 1 ? r.bots[0].key : ''))
      setError('')
    } catch {
      setError('读取失败，请刷新账号。')
    }
  }, [])
  React.useEffect(() => {
    if (running) reload()
  }, [running, reload])
  if (!running) return <div className="ab-note">启用邮箱连接器后即可绑定邮箱。</div>
  return (
    <>
      <Card title="邮箱连接器" desc="每只 Bot 独立设置。仅主人私聊可查信。L5 额外允许 Bot 自主发信。">
        <div style={row}>
          <select
            aria-label="选择 Bot"
            style={{ ...field, flex: '1 1 200px' }}
            value={key}
            onChange={(e) => select(e.target.value)}
          >
            <option value="" disabled>
              {bots.length ? '选择 Bot' : '请先登录 Bot 并刷新'}
            </option>
            {bots.map((b) => {
              const nick = accounts.find(
                (a) => a.platform === b.platform && a.id === b.id && a.selfId === b.selfId,
              )?.nickname
              return (
                <option value={b.key} key={b.key}>
                  {nick ? nick + ' · ' : ''}
                  {b.platform} / {b.selfId} ({b.id}) ·{' '}
                  {!b.connected ? '离线' : b.bound ? '已绑定' : '未绑定'}
                </option>
              )
            })}
          </select>
          <Btn onClick={reload}>刷新账号</Btn>
        </div>
        {error && <div className="ab-note err">{error}</div>}
      </Card>
      {key && <Mailbox key={key} botKey={key} reload={reload} />}
    </>
  )
}
function Mailbox({ botKey, reload }) {
  const [state, set] = React.useState(),
    [busy, lock] = React.useState(false),
    [notice, say] = React.useState(''),
    [error, warn] = React.useState(''),
    [confirm, ask] = React.useState('')
  const [form, change] = React.useState({
    email: '',
    password: '',
    clientId: '',
    clientSecret: '',
    provider: 'qq',
    level: 1,
    imap: { host: '', port: 993 },
    smtp: { host: '', port: 465 },
  })
  const [oauth, show] = React.useState(null)
  const update = (partial) => {
    show(null)
    change({ ...form, ...partial })
    say('')
    warn('')
    ask('')
  }
  async function run(path, values = {}, message = '') {
    if (busy) return
    lock(true)
    say('')
    warn('')
    ask('')
    try {
      const r = await call('/' + path, { botKey, ...values })
      if (!r?.ok) {
        warn(r?.message || '操作失败，请刷新。')
        return
      }
      if (path === 'authorize') {
        show({ url: r.url, id: r.flowId })
        return
      }
      set(r)
      say(message)
      if (path !== 'test') {
        show(null)
        change((f) => ({ ...f, password: '', clientSecret: '', level: r.level ?? 1 }))
      }
      if (['connect', 'finish', 'forget'].includes(path)) reload()
    } catch {
      warn(path === 'send' ? '未能确认发送结果。请先检查邮箱。' : '无法连接插件，请重试。')
    } finally {
      lock(false)
    }
  }
  React.useEffect(() => {
    run('state')
  }, [botKey])
  const button = (text, fn, disabled = false) => (
    <Btn disabled={disabled || busy} onClick={fn}>
      {text}
    </Btn>
  )
  const permission = (
    <div>
      <label>
        邮箱权限
        <select
          aria-label="邮箱权限"
          disabled={busy}
          style={field}
          value={form.level}
          onChange={(e) => update({ level: Number(e.target.value) })}
        >
          {levels.map(
            (n, i) =>
              i > 0 && (
                <option key={i} value={i}>
                  {n}
                </option>
              ),
          )}
        </select>
      </label>
      <div className="ab-note">{hints[form.level]}</div>
    </div>
  )
  const msg = state?.pending
  const provider = state?.provider ?? form.provider
  const api = ['gmail', 'microsoft'].includes(provider)
  const oauthButtons = oauth ? (
    <div style={row}>
      <a href={oauth.url} rel="noopener noreferrer" target="_blank">
        打开官方授权页 ↗
      </a>
      {button('完成授权', () => run('finish', { flowId: oauth.id }, '授权成功。'))}
      {button('重新开始', () => show(null))}
    </div>
  ) : (
    button(state?.bound ? '重新授权当前邮箱' : '生成授权链接', () =>
      run(
        'authorize',
        state?.bound
          ? { level: form.level }
          : { provider, clientId: form.clientId, clientSecret: form.clientSecret, level: form.level },
      ),
    )
  )
  return (
    <Card
      title={state?.bound ? state.email : '绑定邮箱'}
      desc={
        state?.bound
          ? `${state.connected ? 'Bot 在线' : 'Bot 离线'} · ${state.enabled ? '已启用' : '已暂停'} · ${levels[state.level]}`
          : '授权码仅在本机加密保存。查询结果会进入当前 Bot 的模型上下文。'
      }
    >
      <div style={stack}>
        {!state ? (
          button('重新读取', () => run('state'))
        ) : !state.bound ? (
          <>
            <label>
              邮箱服务
              <select
                aria-label="邮箱服务"
                style={field}
                disabled={busy}
                value={form.provider}
                onChange={(e) =>
                  update({ provider: e.target.value, password: '', clientId: '', clientSecret: '' })
                }
              >
                <option value="qq">QQ 邮箱</option>
                <option value="gmail">Gmail · Google API</option>
                <option value="microsoft">Outlook / Hotmail / Microsoft 365 · Graph</option>
                <option value="custom">自定义 IMAP / SMTP（TLS）</option>
              </select>
            </label>
            {api ? (
              <>
                <div className="ab-note">
                  {provider === 'gmail'
                    ? '在 Google Cloud 启用 Gmail API，创建桌面应用 OAuth 客户端。'
                    : '在 Microsoft Entra 注册移动和桌面应用，回调设为 http://localhost，支持个人及组织账户。'}{' '}
                  请在运行 DSH 的电脑上打开授权页，登录后返回此处完成授权，链接 5 分钟内有效。
                </div>
                <label>
                  客户端 ID
                  <input
                    style={field}
                    disabled={busy}
                    value={form.clientId}
                    onChange={(e) => update({ clientId: e.target.value })}
                  />
                </label>
                {provider === 'gmail' && (
                  <label>
                    客户端密钥
                    <input
                      style={field}
                      type="password"
                      autoComplete="new-password"
                      disabled={busy}
                      value={form.clientSecret}
                      onChange={(e) => update({ clientSecret: e.target.value })}
                    />
                  </label>
                )}
                {permission}
                {oauthButtons}
              </>
            ) : (
              <>
                {form.provider === 'qq' ? (
                  <div className="ab-note">
                    在 QQ 邮箱网页版的设置中开启 IMAP/SMTP 服务并生成授权码。请勿填写 QQ 登录密码。
                  </div>
                ) : (
                  <>
                    <div className="ab-note">
                      请仅填写可信邮箱服务商的主机名。收发共用下方凭据，仅支持直连 TLS。
                    </div>
                    {['imap', 'smtp'].map((k) => (
                      <div key={k} style={{ display: 'grid', gridTemplateColumns: '1fr 85px', gap: 8 }}>
                        <label>
                          {k.toUpperCase()} 主机
                          <input
                            style={field}
                            disabled={busy}
                            value={form[k].host}
                            onChange={(e) => update({ [k]: { ...form[k], host: e.target.value } })}
                          />
                        </label>
                        <label>
                          端口
                          <input
                            type="number"
                            style={field}
                            disabled={busy}
                            value={form[k].port}
                            onChange={(e) =>
                              update({ [k]: { ...form[k], port: Number(e.target.value) } })
                            }
                          />
                        </label>
                      </div>
                    ))}
                  </>
                )}
                <label>
                  邮箱地址
                  <input
                    type="email"
                    disabled={busy}
                    style={field}
                    placeholder="name@qq.com"
                    value={form.email}
                    onChange={(e) => update({ email: e.target.value })}
                  />
                </label>
                <label>
                  客户端授权码
                  <input
                    style={field}
                    disabled={busy}
                    type="password"
                    autoComplete="new-password"
                    value={form.password}
                    onChange={(e) => update({ password: e.target.value })}
                  />
                </label>
                {permission}
                <div style={row}>
                  {button('测试连接', () => run('test', form, '所选权限的连接测试通过。'))}
                  {button('验证并绑定', () => run('connect', form, '绑定成功。'))}
                </div>
              </>
            )}
          </>
        ) : (
          <>
            <div className="ab-note">
              {api
                ? provider === 'gmail'
                  ? 'Gmail API'
                  : 'Microsoft Graph'
                : `${state.imap.host}:${state.imap.port} · ${state.smtp.host}:${state.smtp.port} · TLS`}
              <br />
              查信结果会进入当前 Bot 的模型上下文。降级、暂停或解绑都会清空临时草稿。
            </div>
            {permission}
            {api && (
              <div style={stack}>
                <div className="ab-note">
                  首次开放读信或发信需重新授权，L4 切换 L5
                  可直接应用。降低权限立即在本机生效，如需撤销云端旧授权，请到服务商账户设置操作。重新授权将清空草稿。
                </div>
                {oauthButtons}
              </div>
            )}
            {state.level !== form.level &&
              (!api ||
                form.level < state.level ||
                (state.level === 2 && form.level === 3) ||
                (state.level === 4 && form.level === 5)) && (
                <div>
                  {button('应用权限', () => run('level', { level: form.level }, '权限已更新。'))}
                </div>
              )}
            <div style={row}>
              {button('刷新状态和草稿', () => run('state'))}
              {button('测试连接', () => run('test', {}, '当前权限连接正常。'), !state.connected)}
              {button(
                state.enabled ? '暂停连接' : '恢复连接',
                () => run('enabled', { enabled: !state.enabled }),
                !state.enabled && !state.connected,
              )}
              {button('解除绑定', () => ask('forget'))}
            </div>
            {confirm === 'forget' && (
              <div style={row}>
                {button('确认清除当前邮箱凭据', () => run('forget', {}, '已解绑。'))}
                {button('取消', () => ask(''))}
              </div>
            )}
            {state.level >= 3 &&
              state.enabled &&
              (msg ? (
                <div style={{ ...stack, ...field }}>
                  <strong>待审草稿 · {new Date(msg.expires).toLocaleTimeString()} 过期</strong>
                  <div>
                    发件人　{state.email}
                    <br />
                    收件人　<bdi>{msg.to}</bdi>
                    <br />
                    主题　<bdi>{msg.subject}</bdi>
                  </div>
                  <div style={{ whiteSpace: 'pre-wrap', maxHeight: 320, overflow: 'auto' }}>
                    {msg.text}
                  </div>
                  <div style={row}>
                    {button('丢弃草稿', () => run('discard', { draftId: msg.id }))}
                    {state.level >= 4 &&
                      form.level >= 4 &&
                      (confirm === msg.id ? (
                        <>
                          {button('确认发给 ' + msg.to, () =>
                            run('send', { draftId: msg.id, confirm: true }, '发信服务器已接受邮件。'),
                          )}
                          {button('取消', () => ask(''))}
                        </>
                      ) : (
                        button('核对并发送', () => ask(msg.id))
                      ))}
                  </div>
                </div>
              ) : (
                <div className="ab-note">
                  私聊让 Bot 写信后，点「刷新状态和草稿」预览。只保留最新一份，15 分钟有效。
                </div>
              ))}
          </>
        )}
        <div role="status" className={'ab-note' + (error ? ' err' : '')}>
          {busy ? '处理中…' : error || notice}
        </div>
      </div>
    </Card>
  )
}
