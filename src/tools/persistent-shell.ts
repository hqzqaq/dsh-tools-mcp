/**
 * Persistent shell tool backend (`bash` on POSIX, `pwsh` on win32) — the two
 * model-facing shells of the minimal (极简) preset.
 *
 * The original `@deepseek-ai/dsh-tool-bash-persistent` drives a PTY-owned
 * terminal session; this standalone build drives a long-lived child shell
 * through stdio pipes. State (cwd, exported variables) persists across calls;
 * commands are serialized and delimited by random markers so completion and
 * exit codes are captured reliably. On timeout or shell exit the shell is
 * reset and the next call starts fresh — matching the original semantics.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendStatusMarker, maybeTruncate, trimTrailingNewline } from '../common/text.js'
import type { RuntimeOptions } from '../common/runtime.js'

const TIMEOUT_CODE = 'PERSISTENT_SHELL_TIMEOUT'
const POLL_INTERVAL_MS = 20

const SHELL_RESET_MESSAGE =
  'The persistent shell was reset; the next shell call starts from the workspace with a fresh current directory and environment.'

export function resolveShellBackend(requested: RuntimeOptions['shell']): 'bash' | 'pwsh' {
  if (requested !== 'auto') return requested
  return process.platform === 'win32' ? 'pwsh' : 'bash'
}

function quoteForShell(value: string, backend: 'bash' | 'pwsh'): string {
  if (backend === 'bash') {
    // $'...' single-quote escaping, safe inside double quotes in printf arg.
    return `$'${value
      .replaceAll('\\', '\\\\')
      .replaceAll("'", "\\'")
      .replaceAll('\r', '\\r')
      .replaceAll('\n', '\\n')}'`
  }
  // pwsh single-quoted string escaping ('' doubles a quote).
  return `'${value.replaceAll("'", "''")}'`
}

function wrapCommand(command: string, backend: 'bash' | 'pwsh', start: string, end: string): string {
  if (backend === 'bash') {
    // Keep the wrapper on one physical line (mirrors the original; an
    // interactive bash would print PS2 for embedded newlines).
    return `printf '%s\\n' ${quoteForShell(start, 'bash')}; eval -- ${quoteForShell(command, 'bash')}; __dsh_status=$?; printf '%s%s\\n' ${quoteForShell(end, 'bash')} "$__dsh_status"`
  }
  return [
    `Write-Output ${quoteForShell(start, 'pwsh')}`,
    `& { ${command.replace(/\r?\n/g, '\n')} }`,
    `$__dsh_status = $LASTEXITCODE`,
    `if ($null -eq $__dsh_status) { $__dsh_status = 0 }`,
    `Write-Output (${quoteForShell(end, 'pwsh')} + "$__dsh_status")`,
  ].join('\n')
}

export class PersistentShell {
  private backend: 'bash' | 'pwsh'
  private child: ChildProcess | null = null
  private buffer = ''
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
      env: process.env,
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
      // A terminal merges stderr into the visible stream; do the same.
      if (this.pending !== null) this.onData(chunk)
      else this.buffer += chunk
    })
    child.on('error', (err: Error) => {
      this.lastError = err.message
      this.onShellExit()
    })
    child.on('close', () => this.onShellExit())
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    if (this.pending !== null && this.pending.signal.aborted) return
  }

  private onShellExit(): void {
    // Mark the shell as exited and leave any in-flight command to resolve
    // gracefully in waitForMarker with the captured output — matching the
    // original dsh behavior for `exit` / shell death mid-command.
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

    const controller = new AbortController()
    const onAbort = (): void => controller.abort(new Error('command aborted'))
    upstream?.addEventListener('abort', onAbort, { once: true })

    const timeout = setTimeout(() => {
      controller.abort(new Error(TIMEOUT_CODE))
    }, this.options.shellTimeoutMs)

    try {
      this.spawnShell()
      const start = `__DSH_PERSISTENT_${this.backend.toUpperCase()}_START_${randomUUID()}__`
      const end = `__DSH_PERSISTENT_${this.backend.toUpperCase()}_END_${randomUUID()}:`
      const wrapped = wrapCommand(command, this.backend, start, end)
      this.buffer = ''
      this.exited = false

      const result = await new Promise<string>((resolve, reject) => {
        this.pending = { resolve, reject, signal: controller.signal }
        this.child!.stdin?.write(wrapped + '\n')
        void this.waitForMarker(start, end, resolve, reject, controller.signal)
      })
      return result
    } finally {
      clearTimeout(timeout)
      upstream?.removeEventListener('abort', onAbort)
      if (this.pending !== null) this.pending = null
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
      if (this.pending === null) return // shell exited; the exit handler rejects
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
          const body = startIdx < 0
            ? trimTrailingNewline(this.buffer.slice(0, idx))
            : trimTrailingNewline(this.buffer.slice(startIdx + start.length, idx))
          const rendered = maybeTruncate(body, this.options.maxOutputChars)
          const marker = status !== 0 ? `[exit code: ${status}]` : undefined
          resolve(appendStatusMarker(rendered, marker))
          return
        }
      }
      if (this.exited) {
        // Shell died mid-command (e.g. `exit`); report whatever was captured,
        // stripping any echoed start marker like the original partialOutput.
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
