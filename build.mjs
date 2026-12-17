import { build } from 'esbuild'
import { zipSync } from 'fflate'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs'
const root = 'modules/mail/'
const text = (path) => readFileSync(path, 'utf8').replaceAll('\r\n', '\n')
const pkg = JSON.parse(text(root + 'package.json'))
const tag = `mail-v${pkg.version}`
await build({
  entryPoints: ['panel.jsx'],
  format: 'iife',
  globalName: 'Panel',
  bundle: true,
  outfile: root + 'dist/panel.js',
  charset: 'utf8',
  target: 'es2022',
  footer: { js: 'return Panel.default;' },
})
const { metafile } = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `module.exports={
 ImapFlow:require('imapflow').ImapFlow,
 SMTPConnection:require('nodemailer/lib/smtp-connection'),
 MailComposer:require('nodemailer/lib/mail-composer'),
 htmlToText:require('html-to-text').htmlToText,
 simpleParser:require('mailparser').simpleParser
}`,
  },
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  outfile: root + 'dist/vendor.cjs',
  metafile: true,
})
const packages = new Set(
  Object.keys(metafile.inputs)
    .map((p) => p.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)/)?.[1])
    .filter(Boolean),
)
const notices = [...packages].sort().map((dir) => {
  const { name, version, license } = JSON.parse(text(dir + '/package.json'))
  const file = readdirSync(dir).find((x) => /^licen[sc]e(-MIT)?(\.\w+)?$/i.test(x))
  if (!file) throw Error('Missing license ' + dir)
  return `${name} ${version} (${license})\n${file ? text(dir + '/' + file) : ''}`
})
const files = { 'THIRD_PARTY.txt': Buffer.from(notices.join('\n\n')) }
for (const path of [
  'package.json',
  'lib/index.js',
  'lib/mail.js',
  'lib/api.js',
  'lib/oauth.js',
  'dist/panel.js',
  'dist/vendor.cjs',
  'README.md',
  'LICENSE',
])
  files[path] = Buffer.from(text(['README.md', 'LICENSE'].includes(path) ? path : root + path))
const bytes = zipSync(files, { level: 9, mtime: new Date(2020, 0, 1) })
mkdirSync('dist', { recursive: true })
writeFileSync(`dist/${tag}.zip`, bytes)
const artifact = {
  url: `https://github.com/accomplish07zrh-eng/dsh-aurabot-mail/releases/download/${tag}/${tag}.zip`,
  sha256: createHash('sha256').update(bytes).digest('hex'),
  size: bytes.length,
}
writeFileSync(
  'dist/versions.json',
  JSON.stringify({ [pkg.name]: { version: pkg.version, artifact } }, null, 2) + '\n',
)
console.log(tag, artifact.sha256, bytes.length)
