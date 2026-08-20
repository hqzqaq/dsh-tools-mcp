/**
 * Persistent shell tool backend (`bash` on POSIX, `pwsh` on win32) — the two
 * model-facing shells of the minimal (极简) preset.
 *
 * Enhanced with:
 * 1. Pager env vars (PAGER/GIT_PAGER/MANPAGER) to prevent interactive hangs.
 * 2. Temporary script file execution to faithfully preserve multi-line scripts.
 * 3. Hard buffer limit (8MB) with scrollback truncation to guard against OOM.
 * 4. Heuristic guard against destructive commands (e.g. rm -rf /, fork bombs).
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendStatusMarker, maybeTruncate, trimTrailingNewline } from '../common/text.js'
import type { RuntimeOptions } from '../common/runtime.js'

const TIMEOUT_CODE = 'PERSISTENT_SHELL_TIMEOUT'
const POLL_INTERVAL_MS = 20
const HARD_LIMIT_CHARS = 8 * 1024 * 1024 // 8MB scrollback buffer guard

const LOST_PREFIX_MESSAGE =
  '<response clipped><NOTE>The beginning of this command output was dropped by the terminal scrollback limit. The following text is the earliest retained output.</NOTE>\n'

const SHELL_RESET_MESSAGE =
  'The persistent shell was reset; the next shell call starts from the workspace with a fresh current directory and environment.'

export function resolveShellBackend(requested: RuntimeOptions['shell']): 'bash' | 'pwsh' {
  if (requested !== 'auto') return requested
  return process.platform === 'win32' ? 'pwsh' : 'bash'
}

function quoteForBash(value: string): string {
  return `$'${value
    .replaceAll('\\', '\\\\')
    .replaceAll("'", "\\'")
    .replaceAll('\r', '\\r')
    .replaceAll('\n', '\\n')}'`
}

function quoteForPwsh(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

interface CommandMarkers {
  start: string
  end: string
}

function createMarkers(backend: 'bash' | 'pwsh'): CommandMarkers {
  const nonce = randomUUID()
  return {
    start: `__DSH_PERSISTENT_${backend.toUpperCase()}_START_${nonce}__`,
    end: `__DSH_PERSISTENT_${backend.toUpperCase()}_END_${nonce}:`,
  }
}

async function writeCommandScript(
  command: string,
  backend: 'bash' | 'pwsh',
  marker: CommandMarkers,
): Promise<string> {
  const ext = backend === 'bash' ? 'sh' : 'ps1'
  const scriptPath = join(tmpdir(), `dsh-script-${randomUUID()}.${ext}`)
  let scriptContent = ''
  if (backend === 'bash') {
    scriptContent = [
      `printf '%s\\n' ${quoteForBash(marker.start)}`,
      command,
      '__dsh_status=$?',
      `printf '%s%s\\n' ${quoteForBash(marker.end)} "$__dsh_status"`,
      '',
    ].join('\n')
  } else {
    scriptContent = [
      `Write-Output ${quoteForPwsh(marker.start)}`,
      '& {',
      command.replace(/\r?\n/g, '\n'),
      '}',
      '$__dsh_status = $LASTEXITCODE',
      'if ($null -eq $__dsh_status) { $__dsh_status = 0 }',
      `Write-Output (${quoteForPwsh(marker.end)} + "$__dsh_status")`,
      '',
    ].join('\n')
  }
  await writeFile(scriptPath, scriptContent, 'utf8')
  return scriptPath
}

/**
 * Heuristic guard against obviously destructive commands.
 */
function guardCommand(command: string, workspaceRoot: string): void {
  const dangerous = [
    { pattern: /\brm\s+(-[a-zA-Z]+\s+)*\/(?:\s|;|&&|\|\||$)/, reason: 'rm -rf / or root directory deletion' },
    { pattern: /\brm\s+(-[a-zA-Z]+\s+)*\/\*/, reason: 'rm -rf /* or recursive root contents deletion' },
    { pattern: /\bmkfs(\.[a-zA-Z0-9_-]+)?\b/, reason: 'filesystem formatting' },
    { pattern: /\bdd\s+.*\bof=\/dev\//, reason: 'direct raw write to device file' },
    { pattern: /:\(\)\s*\{\s*:\|:&\s*\};:/, reason: 'fork bomb' },
  ]
  const hit = dangerous.find(({ pattern }) => pattern.test(command))
  if (hit !== undefined) {
    throw new Error(`permission denied: destructive command detected (${hit.reason}). Workspace: \`${workspaceRoot}\`.`)
  }
}

export class PersistentShell {
  private backend: 'bash' | 'pwsh'
  private child: ChildProcess | null = null
  private buffer = ''
  private bufferClipped = false
  private pending: { resolve: (v: string) => void; reject: (e: Error) => void; signal: AbortSignal } | null = null
  private exited: boolean = false
  private lastError: string | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private options: RuntimeOptions

  constructor(options: RuntimeOptions, backendOverride?: 'bash' | 'pwsh') {
    this.options = options
    this.backend = backendOverride ?? resolveShellBackend(options.shell)
  }

  get backendName(): 'bash' | 'pwsh' {
    return this.backend
  }

  private spawnShell(): void {
    if (this.child !== null && this.child.exitCode === null) return
    this.buffer = ''
    this.bufferClipped = false
    this.exited = false
    this.lastError = null

    const backend = this.backend
    const args = backend === 'bash'
      ? ['--noprofile', '--norc']
      : ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '-']
    const file = backend === 'bash'
      ? 'bash'
      : process.env.DSH_PWSH_PATH ?? (process.platform === 'win32' ? 'powershell.exe' : 'pwsh')

    const child = spawn(file, args, {
      cwd: this.options.root,
      env: {
        ...process.env,
        // Disable interactive pagers (e.g. less in git diff/log) to prevent hangs
        PAGER: 'cat',
        GIT_PAGER: 'cat',
        MANPAGER: 'cat',
      },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')

    if (backend === 'pwsh') {
      // Force UTF-8 on both ends so CJK output survives the pipe on Windows.
      child.stdin?.write(
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n'
        + '$OutputEncoding = [System.Text.Encoding]::UTF8\n',
      )
    }

    child.stdout?.on('data', (chunk: string) => this.onData(chunk))
    child.stderr?.on('data', (chunk: string) => {
      // Terminal merges stderr into visible output
      this.onData(chunk)
    })
    child.on('error', (err: Error) => {
      this.lastError = err.message
      this.onShellExit()
    })
    child.on('close', () => this.onShellExit())
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    // Hard buffer ceiling to avoid out-of-memory on massive stdout streams
    if (this.buffer.length > HARD_LIMIT_CHARS) {
      this.buffer = this.buffer.slice(this.buffer.length - HARD_LIMIT_CHARS)
      this.bufferClipped = true
    }
  }

  private onShellExit(): void {
    this.exited = true
  }

  /**
   * Run one command in the persistent shell, returning the model-facing text
   * (output + exit marker). Commands are serialized per server.
   */
  exec(command: string, signal?: AbortSignal): Promise<string> {
    const run = this.queue.then(() => this.execNow(command, signal))
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }

  private async execNow(command: string, upstream?: AbortSignal): Promise<string> {
    if (command.trim().length === 0) throw new Error('command must be a non-empty string')
    guardCommand(command, this.options.root)

    const controller = new AbortController()
    const onAbort = (): void => controller.abort(new Error('command aborted'))
    upstream?.addEventListener('abort', onAbort, { once: true })

    const timeout = setTimeout(() => {
      controller.abort(new Error(TIMEOUT_CODE))
    }, this.options.shellTimeoutMs)

    let scriptPath: string | undefined
    try {
      this.spawnShell()
      const marker = createMarkers(this.backend)
      scriptPath = await writeCommandScript(command, this.backend, marker)
      this.buffer = ''
      this.bufferClipped = false
      this.exited = false

      const invocation = this.backend === 'bash'
        ? `source ${quoteForBash(scriptPath)}\n`
        : `. ${quoteForPwsh(scriptPath)}\n`

      const result = await new Promise<string>((resolve, reject) => {
        this.pending = { resolve, reject, signal: controller.signal }
        this.child!.stdin?.write(invocation)
        void this.waitForMarker(marker.start, marker.end, resolve, reject, controller.signal)
      })
      return result
    } finally {
      clearTimeout(timeout)
      upstream?.removeEventListener('abort', onAbort)
      if (this.pending !== null) this.pending = null
      if (scriptPath !== undefined) {
        unlink(scriptPath).catch(() => undefined)
      }
    }
  }

  private async waitForMarker(
    start: string,
    end: string,
    resolve: (v: string) => void,
    reject: (e: Error) => void,
    signal: AbortSignal,
  ): Promise<void> {
    while (true) {
      if (this.pending === null) return
      if (signal.aborted) {
        const timedOut = signal.reason !== undefined && String(signal.reason).includes(TIMEOUT_CODE)
        const snapshot = this.buffer
        await this.reset(timedOut ? 'persistent shell command timed out' : 'persistent shell command aborted')
        const partial = maybeTruncate(snapshot, this.options.maxOutputChars)
        const message = timedOut
          ? `Your command timed out after ${Math.round(this.options.shellTimeoutMs / 1000)} seconds. Below is partial output:`
          : 'Your command was aborted. Below is partial output:'
        resolve(appendStatusMarker(`${message}\n${partial}\n${SHELL_RESET_MESSAGE}`, undefined))
        return
      }
      const idx = this.buffer.indexOf(end)
      if (idx >= 0) {
        const statusMatch = /^(\d+)\r?\n/.exec(this.buffer.slice(idx + end.length))
        if (statusMatch !== null) {
          const status = Number(statusMatch[1])
          const startIdx = this.buffer.lastIndexOf(start, idx)
          const incomplete = startIdx < 0 || this.bufferClipped
          const body = startIdx < 0
            ? trimTrailingNewline(this.buffer.slice(0, idx))
            : trimTrailingNewline(this.buffer.slice(startIdx + start.length, idx).replace(/^\r?\n/, ''))
          let rendered = maybeTruncate(body, this.options.maxOutputChars)
          if (incomplete && body.length > 0) {
            rendered = LOST_PREFIX_MESSAGE + rendered
          }
          const marker = status !== 0 ? `[exit code: ${status}]` : undefined
          resolve(appendStatusMarker(rendered, marker))
          return
        }
      }
      if (this.exited) {
        let body = this.buffer
        const startIdx = body.lastIndexOf(start)
        if (startIdx >= 0) body = body.slice(startIdx + start.length).replace(/^\r?\n/, '')
        const marker = this.lastError !== null
          ? `[shell error: ${this.lastError}]`
          : this.child !== null && this.child.exitCode !== null
            ? `[shell exited: code ${this.child.exitCode}]`
            : '[shell exited]'
        resolve(appendStatusMarker(`${maybeTruncate(body, this.options.maxOutputChars)}\n${SHELL_RESET_MESSAGE}`, marker))
        return
      }
      await pause()
    }
  }

  /** Kill the current shell; the next exec starts a fresh one. */
  async reset(reason: string): Promise<void> {
    const child = this.child
    this.child = null
    this.exited = true
    if (child !== null && child.exitCode === null) {
      await new Promise<void>((resolveKill) => {
        killTree(child)
        child.once('close', () => resolveKill())
        setTimeout(resolveKill, 1500)
      })
    }
    void reason
  }

  async dispose(): Promise<void> {
    await this.reset('server shutdown')
  }
}

function killTree(child: ChildProcess): void {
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

function pause(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS))
}
