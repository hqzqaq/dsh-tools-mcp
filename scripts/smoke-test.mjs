/**
 * Smoke test for dsh-tools-mcp. Spawns the built server in minimal and
 * standard modes over stdio, lists tools, and exercises a representative
 * subset of each mode.
 *
 * Run: node scripts/smoke-test.mjs   (after `npm run build`)
 */

import { spawn } from 'node:child_process'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const SERVER = path.resolve(import.meta.dirname, '../dist/index.js')
const isWin = process.platform === 'win32'

function startServer(args) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER, ...args],
  })
  const client = new Client({ name: 'smoke-test', version: '0.1.0' })
  return { client, transport }
}

async function connect(client, transport) {
  await client.connect(transport)
}

function call(client, name, args) {
  return client.callTool({ name, arguments: args })
}

let failures = 0
function check(label, cond, detail = '') {
  if (cond) {
    console.log(`  ✓ ${label}`)
  } else {
    failures += 1
    console.error(`  ✗ ${label} ${detail}`)
  }
}

const workdir = await mkdtemp(path.join(tmpdir(), 'dsh-mcp-test-'))

// ── minimal mode ────────────────────────────────────────────────────────────
console.log('\n[1] minimal mode (极简)')
{
  const { client, transport } = startServer(['--mode', 'minimal', '--cwd', workdir])
  await connect(client, transport)
  const tools = await client.listTools()
  const names = tools.tools.map(t => t.name)
  const shellName = isWin ? 'pwsh' : 'bash'
  check(`tools = {${names.join(', ')}}`, names.includes(shellName) && names.includes('str_replace_editor'), JSON.stringify(names))
  check('shell tool is persistent (single command arg)', tools.tools.find(t => t.name === shellName)?.inputSchema.properties.command !== undefined)

  const shellCmd = isWin ? 'Write-Output hello-minimal' : 'echo hello-minimal'
  const r1 = await call(client, shellName, { command: shellCmd })
  check('persistent shell runs commands', r1.content?.[0]?.text?.includes('hello-minimal'), JSON.stringify(r1.content))

  // str_replace_editor roundtrip
  const target = path.join(workdir, 'sample.txt')
  const c1 = await call(client, 'str_replace_editor', { command: 'create', path: target, file_text: 'line one\nline two\nline three' })
  check('create file', c1.content?.[0]?.text?.includes('created'), JSON.stringify(c1.content))

  const v1 = await call(client, 'str_replace_editor', { command: 'view', path: target })
  check('view shows numbered lines', v1.content?.[0]?.text?.includes('1  line one'), JSON.stringify(v1.content))

  const s1 = await call(client, 'str_replace_editor', { command: 'str_replace', path: target, old_str: 'line two', new_str: 'line TWO' })
  check('str_replace', s1.content?.[0]?.text?.includes('edited'), JSON.stringify(s1.content))

  const amb = await call(client, 'str_replace_editor', { command: 'str_replace', path: target, old_str: 'line', new_str: 'x' })
  check('str_replace rejects ambiguous match', amb.isError === true, JSON.stringify(amb))

  const i1 = await call(client, 'str_replace_editor', { command: 'insert', path: target, insert_line: 2, new_str: 'inserted line' })
  check('insert', i1.content?.[0]?.text?.includes('edited'), JSON.stringify(i1.content))

  const v2 = await call(client, 'str_replace_editor', { command: 'view', path: target, view_range: [1, 3] })
  check('view_range works', v2.content?.[0]?.text?.includes('view_range=[1, 3]'), JSON.stringify(v2.content))

  await client.close()
}

// ── standard mode ───────────────────────────────────────────────────────────
console.log('\n[2] standard mode (标准)')
{
  const { client, transport } = startServer(['--mode', 'standard', '--cwd', workdir])
  await connect(client, transport)
  const tools = await client.listTools()
  const names = tools.tools.map(t => t.name)
  const shellName = isWin ? 'pwsh' : 'bash'
  const expected = [
    shellName, 'read', 'write', 'edit', 'read_image', 'glob', 'grep',
    'job_output', 'job_list', 'job_kill', 'todo_write', 'ask_user_question',
    'web_search', 'get_goal', 'create_goal', 'update_goal',
    'plan_mode', 'exit_plan_mode', 'skill',
  ]
  const missing = expected.filter(n => !names.includes(n))
  check(`all ${expected.length} standard tools present`, missing.length === 0, `missing: ${missing.join(', ')}`)

  // write / read / edit
  const w1 = await call(client, 'write', { file_path: 'hello.txt', content: 'alpha\nbeta\ngamma' })
  check('write', w1.content?.[0]?.text?.includes('Created'), JSON.stringify(w1.content))

  const r1 = await call(client, 'read', { file_path: 'hello.txt' })
  check('read envelope', r1.content?.[0]?.text?.includes('<type>file</type>') && r1.content?.[0]?.text?.includes('2: beta'), JSON.stringify(r1.content))

  const e1 = await call(client, 'edit', { file_path: 'hello.txt', old_string: 'beta', new_string: 'BETA' })
  check('edit', e1.content?.[0]?.text?.includes('updated'), JSON.stringify(e1.content))

  // glob / grep
  const g1 = await call(client, 'glob', { pattern: '*.txt' })
  check('glob finds files', g1.content?.[0]?.text?.includes('hello.txt'), JSON.stringify(g1.content))

  const gp1 = await call(client, 'grep', { pattern: 'BETA', include: '*.txt' })
  check('grep finds matches', gp1.content?.[0]?.text?.includes('BETA'), JSON.stringify(gp1.content))

  // todo
  const t1 = await call(client, 'todo_write', { todos: [{ content: 'first', status: 'in_progress' }, { content: 'second', status: 'pending' }] })
  check('todo_write', t1.content?.[0]?.text?.includes('1 pending, 1 in progress'), JSON.stringify(t1.content))

  // background job via one-shot shell
  const bgCmd = isWin ? 'Start-Sleep -Seconds 2; Write-Output job-done' : 'sleep 2; echo job-done'
  const b1 = await call(client, shellName, { command: bgCmd, description: 'background test job', run_in_background: true })
  check('background job started', b1.content?.[0]?.text?.includes('job-'), JSON.stringify(b1.content))
  const jobId = /job-\d+/.exec(b1.content?.[0]?.text ?? '')?.[0]
  if (jobId) {
    const l1 = await call(client, 'job_list', {})
    check('job_list shows the job', l1.content?.[0]?.text?.includes(jobId), JSON.stringify(l1.content))
    const o1 = await call(client, 'job_output', { job_id: jobId, wait: true, timeout_ms: 8000 })
    check('job_output waits for completion', o1.content?.[0]?.text?.includes('job-done'), JSON.stringify(o1.content))
  }

  // goal roundtrip
  const g2 = await call(client, 'create_goal', { objective: 'finish the smoke test' })
  check('create_goal', g2.content?.[0]?.text?.includes('goal-'), JSON.stringify(g2.content))
  const goalId = /goal-\d+/.exec(g2.content?.[0]?.text ?? '')?.[0]
  const g3 = await call(client, 'get_goal', {})
  check('get_goal', g3.content?.[0]?.text?.includes('finish the smoke test'), JSON.stringify(g3.content))
  if (goalId) {
    const g4 = await call(client, 'update_goal', { goal_id: goalId, revision: 1, action: 'complete' })
    check('update_goal', g4.content?.[0]?.text?.includes('completed'), JSON.stringify(g4.content))
  }

  // plan mode
  const p1 = await call(client, 'plan_mode', {})
  check('plan_mode enters', p1.content?.[0]?.text?.includes('plan mode'), JSON.stringify(p1.content))
  const p2 = await call(client, 'exit_plan_mode', { plan: '# Smoke Test Plan\n\nDo the thing.' })
  check('exit_plan_mode', p2.content?.[0]?.text?.includes('Smoke Test Plan'), JSON.stringify(p2.content))

  // ask_user_question
  const a1 = await call(client, 'ask_user_question', { questions: [{ id: 'q1', question: 'Proceed?' }] })
  check('ask_user_question passthrough', a1.content?.[0]?.text?.includes('q1'), JSON.stringify(a1.content))

  await client.close()
}

// ── --tools override ────────────────────────────────────────────────────────
console.log('\n[3] --tools override')
{
  const { client, transport } = startServer(['--mode', 'standard', '--cwd', workdir, '--tools', 'todo_write,glob,str_replace_editor'])
  await connect(client, transport)
  const tools = await client.listTools()
  const names = tools.tools.map(t => t.name)
  const wanted = ['todo_write', 'glob', 'grep', 'str_replace_editor'] // glob suite pulls grep in
  const missing = wanted.filter(n => !names.includes(n))
  check(`override exposes {${names.join(', ')}}`, missing.length === 0, `missing: ${missing.join(', ')}`)
  check('override hides read', !names.includes('read'))
  await client.close()
}

await rm(workdir, { recursive: true, force: true })

console.log(`\n${failures === 0 ? 'ALL TESTS PASSED' : `${failures} CHECK(S) FAILED`}`)
process.exit(failures === 0 ? 0 : 1)
