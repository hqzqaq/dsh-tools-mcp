/**
 * One-shot shell tools of the standard (标准) preset: `bash` on POSIX and
 * `pwsh` on win32, executing a fresh shell per call with
 * `description` / `workdir` / `run_in_background` support.
 */

import { spawn } from 'node:child_process'
import path from 'node:path'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { registerTool } from '../common/mcp-tool.js'
import type { RuntimeContext } from '../common/runtime.js'
import { appendStatusMarker, maybeTruncate } from '../common/text.js'
import { resolveShellBackend } from './persistent-shell.js'

interface ShellArgs {
  command: string
  description: string
  timeoutMs?: number
  workdir?: string
  run_in_background?: boolean
}

function buildDescription(backend: 'bash' | 'pwsh', backgroundEnabled: boolean): string {
  const shellName = backend === 'bash' ? 'bash' : 'PowerShell'
  const bg = backgroundEnabled
    ? 'Set `run_in_background: true` for long-running commands: the call returns a job id immediately; read its output with `job_output` and stop it with `job_kill`.'
    : 'Long-running commands must finish within the timeout.'
  const base = backend === 'bash'
    ? 'Execute a bash command (`bash -c`) and return its stdout/stderr. '
    : 'Execute a PowerShell command (`powershell -Command`) and return its stdout/stderr. '
  return base + 'The command runs in a fresh shell (no state carries over between calls); use the persistent shell in minimal mode for stateful sessions. ' + bg + ` Please avoid commands that may produce a very large amount of output. Run long lived commands in the background (e.g. 'sleep 10 &' or start a server in the background).`
}

export function registerOneShotShell(server: McpServer, ctx: RuntimeContext): void {
  const backend = resolveShellBackend(ctx.options.shell)
  const name = backend === 'bash' ? 'bash' : 'pwsh'
  const description = buildDescription(backend, true)

  registerTool(
    server,
    name,
    description,
    {
      command: z.string().describe(`The ${backend === 'bash' ? 'bash' : 'PowerShell'} command to execute.`),
      description: z.string()
        .describe('Clear, concise description of what this command does in active voice, 5-10 words (shown in the UI). Examples: "ls" → "List files in current directory"; "git status" → "Show working tree status".'),
      timeoutMs: z.number().optional()
        .describe('Timeout in milliseconds. The executor kills the command on expiry.'),
      workdir: z.string().optional()
        .describe('Working directory for this command. Defaults to the session workspace; a relative path is resolved against it.'),
      run_in_background: z.boolean().optional()
        .describe('Run in the background and return a job id immediately (collect with job_output, stop with job_kill). No timeout applies.'),
    },
    async (args: ShellArgs) => {
      if (args.command.trim().length === 0) throw new Error('invalid command: expected a non-empty string')
      if (args.description.trim().length === 0) throw new Error('invalid description: expected a non-empty string')

      if (args.run_in_background === true) {
        const cwd = resolveWorkdir(ctx, args.workdir)
        const id = ctx.jobs.start('bash', args.command, cwd, backend)
        return {
          content: [{
            type: 'text',
            text: `Started background job ${id}. Collect its output with \`job_output\` (job_id: ${id}) and stop it with \`job_kill\`.`,
          }],
        }
      }

      const timeout = args.timeoutMs ?? 120_000
      return await runForeground(ctx, args.command, timeout, resolveWorkdir(ctx, args.workdir), backend)
    },
  )
}

function resolveWorkdir(ctx: RuntimeContext, workdir?: string): string {
  if (workdir === undefined) return ctx.options.root
  return path.isAbsolute(workdir) ? workdir : path.resolve(ctx.options.root, workdir)
}

function runForeground(
  ctx: RuntimeContext,
  command: string,
  timeoutMs: number,
  cwd: string,
  backend: 'bash' | 'pwsh',
): Promise<{ content: { type: 'text'; text: string }[] }> {
  return new Promise((resolve, reject) => {
    const args = backend === 'bash' ? ['-c', command] : ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command]
    const child = spawn(backend === 'bash' ? 'bash' : 'powershell.exe', args, {
      cwd,
      windowsHide: true,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (c: string) => { out += c })
    child.stderr?.on('data', (c: string) => { out += c })

    const timer = setTimeout(() => {
      killTree(child)
      const partial = maybeTruncate(out, ctx.options.maxOutputChars)
      resolve({
        content: [{
          type: 'text',
          text: appendStatusMarker(
            `The command timed out after ${Math.round(timeoutMs / 1000)} seconds. Below is partial output:\n${partial}`,
            undefined,
          ),
        }],
      })
    }, timeoutMs)

    child.on('error', (err: Error) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code: number | null) => {
      clearTimeout(timer)
      const marker = code !== null && code !== 0 ? `[exit code: ${code}]` : undefined
      resolve({
        content: [{ type: 'text', text: appendStatusMarker(maybeTruncate(out, ctx.options.maxOutputChars), marker) }],
      })
    })
  })
}

function killTree(child: import('node:child_process').ChildProcess): void {
  if (child.pid === undefined) return
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      return
    } catch {
      // fall through
    }
  }
  child.kill('SIGKILL')
}
