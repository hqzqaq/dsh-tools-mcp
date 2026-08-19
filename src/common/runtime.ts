/**
 * Shared runtime state for the dsh-tools-mcp server: the workspace root,
 * persistent shell, job registry, todo/goal/plan stores and web search config.
 */

import path from 'node:path'
import { PersistentShell } from '../tools/persistent-shell.js'
import { JobRegistry } from './registry.js'
import { GoalStore, PlanState, TodoStore } from './stores.js'

export type ShellBackend = 'auto' | 'bash' | 'pwsh'

export interface RuntimeOptions {
  /** Workspace root; file tools resolve relative paths against it. */
  root: string
  /** Cap on returned characters before clipping (default 16000). */
  maxOutputChars: number
  /** Wall-clock limit for one persistent-shell command (default 300000). */
  shellTimeoutMs: number
  /** Which shell backend the persistent / one-shot shell tools use. */
  shell: ShellBackend
  /** Optional directory scanned for skills (SKILL.md subdirectories). */
  skillsDir: string | null
  /** Web search provider. */
  searchProvider: 'duckduckgo' | 'tavily' | 'bing'
  /** API key for tavily / bing search providers. */
  searchApiKey?: string
  /** HTTP(S) proxy URL (e.g. http://127.0.0.1:7897) used by web tools. */
  proxy?: string
  /** Expose web_fetch in standard mode (the original preset disables it). */
  withWebFetch: boolean
  /** Allow file tools to touch paths outside `root` (default false). */
  allowOutsideRoot: boolean
}

/** Resolve a tool-supplied path against the workspace root. */
export function resolvePath(root: string, input: string, allowOutsideRoot: boolean): string {
  const p = input.trim()
  if (p.length === 0) throw new Error('path must be a non-empty string')
  const abs = path.isAbsolute(p) ? p : path.resolve(root, p)
  if (!allowOutsideRoot) {
    const rel = path.relative(root, abs)
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(
        `path ${abs} is outside the workspace root ${root}. ` +
        `Start the server with --allow-outside-root to permit it.`,
      )
    }
  }
  return abs
}

export class RuntimeContext {
  readonly options: RuntimeOptions
  readonly shell: PersistentShell
  readonly jobs = new JobRegistry()
  readonly todos = new TodoStore()
  readonly goals = new GoalStore()
  readonly plan = new PlanState()

  constructor(options: RuntimeOptions) {
    this.options = options
    this.shell = new PersistentShell(options)
  }

  async dispose(): Promise<void> {
    await this.shell.dispose()
    await this.jobs.dispose()
  }
}
