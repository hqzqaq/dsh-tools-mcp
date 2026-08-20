// Verify the bash backend (--shell bash) persistent shell.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const SERVER = path.resolve(import.meta.dirname, '../dist/index.js')
const workdir = await mkdtemp(path.join(tmpdir(), 'dsh-bash-'))
const t = new StdioClientTransport({ command: process.execPath, args: [SERVER, '--mode', 'minimal', '--shell', 'bash', '--cwd', workdir] })
const c = new Client({ name: 'bash-test', version: '1' })
await c.connect(t)

const call = (name, args) => c.callTool({ name, arguments: args })
let failures = 0
const check = (label, cond, detail = '') => {
  console.log(`${cond ? '  ✓' : '  ✗'} ${label} ${detail}`)
  if (!cond) failures += 1
}

const r1 = await call('bash', { command: 'echo bash-backend-ok; export DSH_X=1; cd /tmp && pwd' })
check('bash runs + state changes', r1.content[0].text.includes('bash-backend-ok'), JSON.stringify(r1.content))

const r2 = await call('bash', { command: 'echo "DSH_X=$DSH_X"; pwd' })
check('bash cwd+env persist', r2.content[0].text.includes('DSH_X=1') && r2.content[0].text.includes('/tmp'), JSON.stringify(r2.content))

// Test pager environment
const rPager = await call('bash', { command: 'echo "PAGER=$PAGER GIT_PAGER=$GIT_PAGER"' })
check('pagers default to cat', rPager.content[0].text.includes('PAGER=cat GIT_PAGER=cat'), JSON.stringify(rPager.content))

// Test multi-line heredoc
const rMultiline = await call('bash', {
  command: `cat << 'HEREDOC'
line 1 with quotes "hello" and 'world'
line 2 with $special
HEREDOC`
})
check('multiline heredoc works', rMultiline.content[0].text.includes('line 1 with quotes') && rMultiline.content[0].text.includes('line 2 with $special'), JSON.stringify(rMultiline.content))

// Test guardCommand blocking
const rGuard = await call('bash', { command: 'rm -rf /' })
check('guardCommand blocks rm -rf /', rGuard.isError === true || rGuard.content[0].text.includes('destructive command detected') || rGuard.content[0].text.includes('permission denied'), JSON.stringify(rGuard))

const r3 = await call('bash', { command: 'exit 5' })
check('bash exit resets', r3.content[0].text.includes('[shell exited: code 5]'), JSON.stringify(r3.content))

const r4 = await call('bash', { command: 'echo recovered; pwd' })
check('bash recovers after reset', r4.content[0].text.includes('recovered'), JSON.stringify(r4.content))

await c.close()
await rm(workdir, { recursive: true, force: true })
console.log(failures === 0 ? 'BASH BACKEND PASSED' : `${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
