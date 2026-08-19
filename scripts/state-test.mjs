// Verify persistent-shell statefulness + web_search (network permitting).
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const SERVER = path.resolve(import.meta.dirname, '../dist/index.js')
const workdir = await realpath(await mkdtemp(path.join(tmpdir(), 'dsh-mcp-state-')))
await writeFile(path.join(workdir, 'keep.txt'), 'hello\n')

const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER, '--mode', 'minimal', '--cwd', workdir] })
const client = new Client({ name: 'state-test', version: '0.1.0' })
await client.connect(transport)

const call = (name, args) => client.callTool({ name, arguments: args })
const shell = process.platform === 'win32' ? 'pwsh' : 'bash'
const q = (s) => `'${s.replaceAll("'", "''")}'`
const cd = process.platform === 'win32'
  ? `Set-Location ${q(workdir)}`
  : `cd ${q(workdir)}`
const pwd = process.platform === 'win32' ? '(Get-Location).Path' : 'pwd'
const envSet = process.platform === 'win32' ? '$env:DSH_TEST_VAR = "persisted-value"' : 'export DSH_TEST_VAR=persisted-value'
const envGet = process.platform === 'win32' ? '$env:DSH_TEST_VAR' : 'echo $DSH_TEST_VAR'
const failCmd = process.platform === 'win32'
  ? "Write-Output 'boom'; $global:LASTEXITCODE = 3"
  : "echo boom; (exit 3)"

let failures = 0
const check = (label, cond, detail = '') => {
  console.log(`${cond ? '  ✓' : '  ✗'} ${label} ${detail}`)
  if (!cond) failures += 1
}

console.log(`[state] persistent shell (${shell})`)
const r1 = await call(shell, { command: `${cd}; ${pwd}` })
check('cd works', r1.content[0].text.includes(workdir), JSON.stringify(r1.content))

const r2 = await call(shell, { command: pwd })
check('cwd persists across calls', r2.content[0].text.includes(workdir), JSON.stringify(r2.content))

const r3 = await call(shell, { command: envSet })
check('export/env-set ok', !r3.isError, JSON.stringify(r3.content))

const r4 = await call(shell, { command: envGet })
check('env persists across calls', r4.content[0].text.includes('persisted-value'), JSON.stringify(r4.content))

const r7 = await call(shell, { command: failCmd })
check('exit code marker [exit code: 3]', r7.content[0].text.includes('[exit code: 3]'), JSON.stringify(r7.content))

const r5 = await call(shell, { command: 'exit' })
check('exit resets shell gracefully', r5.content[0].text.includes('shell exited'), JSON.stringify(r5.content))

const r6 = await call(shell, { command: pwd })
check('shell recovers after reset', !r6.isError && r6.content[0].text.includes(workdir), JSON.stringify(r6.content))

await client.close()

// web_search smoke (network permitting; use proxy if given)
try {
  const args = ['--mode', 'standard', '--cwd', workdir]
  if (process.env.PROXY) args.push('--proxy', process.env.PROXY)
  const transport2 = new StdioClientTransport({ command: process.execPath, args: [SERVER, ...args] })
  const client2 = new Client({ name: 'web-test', version: '0.1.0' })
  await client2.connect(transport2)
  const res = await client2.callTool({ name: 'web_search', arguments: { queries: ['deepseek harness'] } })
  const text = res.content[0]?.text ?? ''
  check('web_search returns sources', text.includes('http') || text.includes('No search results'), JSON.stringify(res.content).slice(0, 200))
  await client2.close()
} catch (err) {
  console.log('  ! web_search skipped (network unavailable):', err.message)
}

await rm(workdir, { recursive: true, force: true })
console.log(failures === 0 ? 'STATE TESTS PASSED' : `${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
