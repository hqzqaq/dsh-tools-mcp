/**
 * Background job registry used by the standard-mode `job_output` / `job_list` /
 * `job_kill` tools and the one-shot shell's `run_in_background` support.
 */

import { spawn, type ChildProcess } from 'node:child_process'

export type JobStatus = 'running' | 'completed' | 'killed' | 'failed'

export interface Job {
  id: string
  kind: string
  status: JobStatus
  command: string
  createdAt: number
  exitCode: number | null
  output: string
}

let jobSeq = 0

export class JobRegistry {
  private jobs = new Map<string, Job>()
  private procs = new Map<string, ChildProcess>()

  /** Register and start a background process; resolves with the job id. */
  start(kind: string, command: string, cwd: string, shell: 'bash' | 'pwsh'): string {
    const id = `job-${++jobSeq}`
    const job: Job = {
      id,
      kind,
      status: 'running',
      command,
      createdAt: Date.now(),
      exitCode: null,
      output: '',
    }
    this.jobs.set(id, job)
    const args = shell === 'bash'
      ? ['-c', command]
      : ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command]
    const child = spawn(shell === 'bash' ? 'bash' : 'powershell.exe', args, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => { job.output += chunk })
    child.stderr?.on('data', (chunk: string) => { job.output += chunk })
    child.on('error', (err: Error) => {
      job.status = 'failed'
      job.output += `\n[spawn error: ${err.message}]`
      this.procs.delete(id)
    })
    child.on('close', (code: number | null) => {
      job.exitCode = code
      if (job.status === 'running') job.status = 'completed'
      this.procs.delete(id)
    })
    this.procs.set(id, child)
    return id
  }

  get(id: string): Job | undefined {
    const job = this.jobs.get(id)
    return job === undefined ? undefined : { ...job }
  }

  list(): Job[] {
    return [...this.jobs.values()].map(j => ({ ...j })).sort((a, b) => a.createdAt - b.createdAt)
  }

  kill(id: string, reason?: string): Job {
    const job = this.jobs.get(id)
    if (job === undefined) throw new Error(`no background job with id "${id}"`)
    const child = this.procs.get(id)
    if (child !== undefined && job.status === 'running') {
      killTree(child)
      job.status = 'killed'
      job.output += reason ? `\n[job killed: ${reason}]` : '\n[job killed]'
    }
    return { ...job }
  }

  async dispose(): Promise<void> {
    for (const child of this.procs.values()) killTree(child)
    this.procs.clear()
  }
}

/** Kill a child process and its descendants (taskkill /T on Windows). */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      return
    } catch {
      // fall through to child.kill()
    }
  }
  child.kill('SIGKILL')
}
