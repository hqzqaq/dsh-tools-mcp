/**
 * Standard (标准) preset discovery tools: `glob` and `grep`.
 * Ported from `@deepseek-ai/dsh-tool-fs-search`; the original shells out to a
 * packaged ripgrep binary, this standalone build walks the tree with node:fs
 * and matches with a glob-to-regexp compiler (glob) / JS RegExp (grep).
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { registerTool } from '../common/mcp-tool.js'
import type { RuntimeContext } from '../common/runtime.js'
import { resolvePath } from '../common/runtime.js'

const GLOB_MAX_RESULTS = 100
const GREP_MAX_MATCHES = 250
const GREP_MAX_LINE_BYTES = 2000
const VCS_DIRS = new Set(['.git', '.hg', '.svn'])

// ── glob ────────────────────────────────────────────────────────────────────

/** Compile a gitignore-style glob (subset) to a RegExp against posix paths. */
function globToRegExp(pattern: string): RegExp {
  let re = ''
  let i = 0
  const hasSeparator = pattern.includes('/')
  if (!hasSeparator) {
    // Pattern with no "/" matches basenames at any depth.
    re = '(?:^|/)'
  } else if (pattern.startsWith('./')) {
    pattern = pattern.slice(2)
  }
  while (i < pattern.length) {
    const c = pattern[i]
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        // `**` crosses directory boundaries
        if (pattern[i + 2] === '/') { re += '(?:[^/]+/)*'; i += 3; continue }
        re += '.*'
        i += 2
        continue
      }
      re += '[^/]*'
      i += 1
    } else if (c === '?') {
      re += '[^/]'
      i += 1
    } else if (c === '{') {
      const end = pattern.indexOf('}', i)
      if (end >= 0) {
        const alts = pattern.slice(i + 1, end).split(',').map(a => a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        re += `(?:${alts.join('|')})`
        i = end + 1
        continue
      }
      re += '\\{'
      i += 1
    } else if (c === '[') {
      const end = pattern.indexOf(']', i)
      if (end >= 0) {
        re += pattern.slice(i, end + 1).replace(/[\\^]/g, '\\$&')
        i = end + 1
        continue
      }
      re += '\\['
      i += 1
    } else {
      re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      i += 1
    }
  }
  return new RegExp(`^${re}$`)
}

interface GlobArgs {
  pattern: string
  path?: string
}

async function runGlob(ctx: RuntimeContext, args: GlobArgs): Promise<{ root: string; paths: string[] }> {
  const root = args.path === undefined
    ? ctx.options.root
    : resolvePath(ctx.options.root, args.path, ctx.options.allowOutsideRoot)
  const re = globToRegExp(args.pattern)

  const found: { rel: string; mtime: number }[] = []
  async function walk(dir: string): Promise<void> {
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory() && VCS_DIRS.has(entry.name)) continue
      const abs = path.join(dir, entry.name)
      const rel = path.relative(root, abs).split(path.sep).join('/')
      if (entry.isFile()) {
        if (re.test(rel)) {
          let mtime = 0
          try { mtime = (await fs.stat(abs)).mtimeMs } catch { /* ignore */ }
          found.push({ rel, mtime })
        }
      } else if (entry.isDirectory()) {
        await walk(abs)
      }
    }
  }
  await walk(root)
  found.sort((a, b) => b.mtime - a.mtime)
  const paths = found.map(f => f.rel)
  return { root, paths: paths.slice(0, GLOB_MAX_RESULTS) }
}

function formatGlob(paths: string[]): string {
  if (paths.length === 0) return 'No files matched.'
  return `${paths.length} matching file${paths.length === 1 ? '' : 's'}:\n${paths.join('\n')}`
}

// ── grep ────────────────────────────────────────────────────────────────────

interface GrepMatch {
  path: string
  lineNumber: number
  line: string
}

interface GrepArgs {
  pattern: string
  path?: string
  include?: string
}

async function runGrep(ctx: RuntimeContext, args: GrepArgs): Promise<{ matches: GrepMatch[] }> {
  const root = args.path === undefined
    ? ctx.options.root
    : resolvePath(ctx.options.root, args.path, ctx.options.allowOutsideRoot)
  let re: RegExp
  try {
    re = new RegExp(args.pattern)
  } catch (err) {
    throw new Error(`invalid regular expression: ${(err as Error).message}`)
  }
  const includeRe = args.include === undefined ? null : globToRegExp(args.include)

  const matches: GrepMatch[] = []
  const isFile = (await fs.stat(root).catch(() => null))?.isFile() ?? false

  async function searchFile(file: string): Promise<void> {
    const rel = path.relative(ctx.options.root, file).split(path.sep).join('/')
    let content: string
    try {
      content = await fs.readFile(file, 'utf8')
    } catch {
      return
    }
    const lines = content.split('\n')
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        const line = lines[i].length > GREP_MAX_LINE_BYTES
          ? lines[i].slice(0, GREP_MAX_LINE_BYTES) + '... (line truncated)'
          : lines[i]
        matches.push({ path: rel, lineNumber: i + 1, line })
        if (matches.length >= GREP_MAX_MATCHES) return
      }
    }
  }

  async function walk(dir: string): Promise<void> {
    if (matches.length >= GREP_MAX_MATCHES) return
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (matches.length >= GREP_MAX_MATCHES) return
      if (entry.isDirectory() && VCS_DIRS.has(entry.name)) continue
      const abs = path.join(dir, entry.name)
      if (entry.isFile()) {
        if (includeRe !== null) {
          const rel = path.relative(root, abs).split(path.sep).join('/')
          if (!includeRe.test(rel)) continue
        }
        await searchFile(abs)
      } else if (entry.isDirectory()) {
        await walk(abs)
      }
    }
  }

  if (isFile) await searchFile(root)
  else await walk(root)
  return { matches }
}

function formatGrep(matches: GrepMatch[]): string {
  if (matches.length === 0) return 'No matches found.'
  const byFile = new Map<string, GrepMatch[]>()
  for (const m of matches) {
    const list = byFile.get(m.path) ?? []
    list.push(m)
    byFile.set(m.path, list)
  }
  const lines: string[] = []
  for (const [file, ms] of byFile) {
    lines.push(file)
    for (const m of ms) lines.push(`${String(m.lineNumber).padStart(5)}: ${m.line}`)
    lines.push('')
  }
  return lines.join('\n').trimEnd()
}

// ── registration ────────────────────────────────────────────────────────────

export function registerSearchTools(server: McpServer, ctx: RuntimeContext): void {
  registerTool(
    server,
    'glob',
    'Find files whose paths match a glob pattern. Returns matching file paths — never directories — including hidden and ignored files (VCS metadata directories are excluded). '
      + `Up to ${GLOB_MAX_RESULTS} paths come back in modification-time order. This tool does not enumerate directory entries.`,
    {
      pattern: z.string()
        .describe('Glob pattern to match file paths against (e.g. "**/*.ts", "src/**/*.test.js"). A pattern with no "/" matches the basename at any depth, so "*" and "*.ts" both search the whole tree; include a separator to anchor the depth.'),
      path: z.string().optional()
        .describe('Directory to search in. Defaults to the workspace root; a relative path resolves against it.'),
    },
    async (args: GlobArgs) => {
      const { paths } = await runGlob(ctx, args)
      return { content: [{ type: 'text', text: formatGlob(paths) }] }
    },
  )

  registerTool(
    server,
    'grep',
    'Search file contents with a regular expression. Returns matching lines with line numbers, grouped by file. '
      + `Returns the first ${GREP_MAX_MATCHES} matches. Use read on a matched file for surrounding context.`,
    {
      pattern: z.string().describe('Regular expression to search for.'),
      path: z.string().optional()
        .describe('File or directory to search. Defaults to the workspace root; a relative path resolves against it.'),
      include: z.string().optional()
        .describe('One glob filter for which files to search (e.g. "*.ts", "*.{js,jsx}"). Not a list; negation is not supported.'),
    },
    async (args: GrepArgs) => {
      const { matches } = await runGrep(ctx, args)
      return { content: [{ type: 'text', text: formatGrep(matches) }] }
    },
  )
}
