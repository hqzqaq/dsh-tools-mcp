/**
 * Standard (标准) preset filesystem tools: `read`, `write`, `edit`,
 * `read_image`. Ported from `@deepseek-ai/dsh-tool-fs` with the same
 * envelopes, caps and messages.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { registerTool } from '../common/mcp-tool.js'
import type { RuntimeContext } from '../common/runtime.js'
import { resolvePath } from '../common/runtime.js'

const READ_LIMIT = 2000
const READ_MAX_LINE_LENGTH = 2000
const READ_MAX_BYTES = 50 * 1024

const LANG_BY_EXTENSION: Readonly<Record<string, string>> = {
  ts: 'ts', tsx: 'tsx', mts: 'ts', cts: 'ts',
  js: 'js', jsx: 'jsx', mjs: 'js', cjs: 'js',
  py: 'py', rb: 'rb', go: 'go', rs: 'rs', java: 'java', kt: 'kt',
  json: 'json', yaml: 'yaml', yml: 'yaml', toml: 'toml',
  md: 'md', html: 'html', css: 'css', sh: 'sh', bash: 'sh', ps1: 'powershell',
}

function langFromPath(p: string): string | undefined {
  const ext = path.extname(p).slice(1).toLowerCase()
  return LANG_BY_EXTENSION[ext]
}

// ── read ────────────────────────────────────────────────────────────────────

interface ReadArgs {
  file_path: string
  offset?: number
  limit?: number
}

function parsePositiveInteger(value: number, name: string): number {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`)
  }
  return value
}

async function runRead(ctx: RuntimeContext, args: ReadArgs): Promise<string> {
  if (args.file_path.trim().length === 0) throw new Error('file_path must be a non-empty string')
  const offset = args.offset === undefined ? 1 : parsePositiveInteger(args.offset, 'offset')
  const limit = args.limit === undefined ? READ_LIMIT : parsePositiveInteger(args.limit, 'limit')
  if (limit > READ_LIMIT) throw new Error(`limit must be less than or equal to ${READ_LIMIT}`)

  const abs = resolvePath(ctx.options.root, args.file_path, ctx.options.allowOutsideRoot)
  let stat
  try {
    stat = await fs.stat(abs)
  } catch {
    throw new Error(`file not found: ${abs}`)
  }
  if (!stat.isFile()) throw new Error(`cannot read "${abs}": not a regular file`)

  const raw = await fs.readFile(abs, 'utf8')
  const allLines = raw.split('\n')
  // All lines are "numbered" by their position; total excludes the trailing empty line.
  const totalLines = raw.endsWith('\n') ? allLines.length - 1 : allLines.length
  const numbered = allLines.map((text, i) => ({ number: i + 1, text }))

  const out: { number: number; text: string }[] = []
  let bytes = 0
  let truncatedByBytes = false
  for (const line of numbered) {
    if (line.number < offset) continue
    if (out.length >= limit) break
    const text = line.text.length > READ_MAX_LINE_LENGTH
      ? `${line.text.substring(0, READ_MAX_LINE_LENGTH)}... (line truncated to ${READ_MAX_LINE_LENGTH} chars)`
      : line.text
    const lineBytes = Buffer.byteLength(text, 'utf8') + (out.length > 0 ? 1 : 0)
    if (bytes + lineBytes > READ_MAX_BYTES) {
      truncatedByBytes = true
      break
    }
    bytes += lineBytes
    out.push({ number: line.number, text })
  }

  const endLine = out.at(-1)?.number ?? Math.max(0, offset - 1)
  let footer: string
  if (truncatedByBytes) {
    footer = `(Output capped. Showing lines ${offset}-${endLine}. Use offset=${endLine + 1} to continue.)`
  } else if (endLine < totalLines) {
    footer = `(Showing lines ${offset}-${endLine} of ${totalLines}. Use offset=${endLine + 1} to continue.)`
  } else {
    footer = `(End of file - total ${totalLines} lines)`
  }
  const body = out.length > 0 ? `${out.map(l => `${l.number}: ${l.text}`).join('\n')}\n\n${footer}` : footer
  return `<path>${abs}</path>
<type>file</type>
<content>
${body}
</content>`
}

// ── write ───────────────────────────────────────────────────────────────────

interface WriteArgs {
  file_path: string
  content: string
}

async function runWrite(ctx: RuntimeContext, args: WriteArgs): Promise<string> {
  if (args.file_path.trim().length === 0) throw new Error('file_path must be a non-empty string')
  const abs = resolvePath(ctx.options.root, args.file_path, ctx.options.allowOutsideRoot)
  let existed = true
  try {
    await fs.access(abs)
  } catch {
    existed = false
  }
  await fs.mkdir(path.dirname(abs), { recursive: true })
  await fs.writeFile(abs, args.content, 'utf8')
  const verb = existed ? 'Updated' : 'Created'
  return `<path>${abs}</path>
<type>file</type>
<content>
${verb} file
</content>`
}

// ── edit ────────────────────────────────────────────────────────────────────

interface EditArgs {
  file_path: string
  old_string: string
  new_string: string
  replace_all?: boolean
}

async function runEdit(ctx: RuntimeContext, args: EditArgs): Promise<string> {
  if (args.file_path.trim().length === 0) throw new Error('file_path must be a non-empty string')
  if (args.old_string.length === 0) throw new Error('old_string must be a non-empty string')
  if (args.old_string === args.new_string) throw new Error('old_string and new_string must differ')
  const abs = resolvePath(ctx.options.root, args.file_path, ctx.options.allowOutsideRoot)
  let before: string
  try {
    before = await fs.readFile(abs, 'utf8')
  } catch {
    throw new Error(`file not found: ${abs}`)
  }
  const replaceAll = args.replace_all ?? false
  const count = before.split(args.old_string).length - 1
  if (count === 0) throw new Error(`old_string did not appear verbatim in ${abs}.`)
  if (!replaceAll && count > 1) {
    throw new Error(`old_string appears ${count} times in ${abs}; provide a more specific old_string or set replace_all to true.`)
  }
  const after = replaceAll ? before.split(args.old_string).join(args.new_string) : before.replace(args.old_string, args.new_string)
  await fs.writeFile(abs, after, 'utf8')
  return replaceAll
    ? `The file ${abs} has been updated. All occurrences were successfully replaced.`
    : `The file ${abs} has been updated successfully.`
}

// ── read_image ──────────────────────────────────────────────────────────────

interface ReadImageArgs {
  file_path: string
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml', ico: 'image/x-icon',
}

async function runReadImage(ctx: RuntimeContext, args: ReadImageArgs): Promise<{ content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] }> {
  if (args.file_path.trim().length === 0) throw new Error('file_path must be a non-empty string')
  const abs = resolvePath(ctx.options.root, args.file_path, ctx.options.allowOutsideRoot)
  const data = await fs.readFile(abs)
  const ext = path.extname(abs).slice(1).toLowerCase()
  const mimeType = MIME_BY_EXT[ext] ?? 'application/octet-stream'
  return {
    content: [
      { type: 'text', text: `Image loaded from ${abs} (${data.length} bytes, ${mimeType}).` },
      { type: 'image', data: data.toString('base64'), mimeType },
    ],
  }
}

// ── registration ────────────────────────────────────────────────────────────

export function registerFsTools(server: McpServer, ctx: RuntimeContext): void {
  registerTool(
    server,
    'read',
    'Read a UTF-8 text file and return line-numbered content.',
    {
      file_path: z.string().describe('Path to read, resolved against the workspace root.'),
      offset: z.number().optional().describe('1-based first line to return. Defaults to 1.'),
      limit: z.number().optional().describe(`Maximum number of lines to return. Defaults to ${READ_LIMIT}.`),
    },
    async (args: ReadArgs) => ({ content: [{ type: 'text', text: await runRead(ctx, args) }] }),
  )

  registerTool(
    server,
    'write',
    'Create or fully replace a UTF-8 text file.',
    {
      file_path: z.string().describe('Path to write, resolved against the workspace root.'),
      content: z.string().describe('Full UTF-8 text content to write.'),
    },
    async (args: WriteArgs) => ({ content: [{ type: 'text', text: await runWrite(ctx, args) }] }),
  )

  registerTool(
    server,
    'edit',
    'Edit an existing UTF-8 text file by replacing literal text.',
    {
      file_path: z.string().describe('Path to edit, resolved against the workspace root.'),
      old_string: z.string().describe('Literal text to replace. Must match exactly.'),
      new_string: z.string().describe('Literal replacement text. Use an empty string to delete the match.'),
      replace_all: z.boolean().optional().describe('Replace all matches. Defaults to false; when false, old_string must appear exactly once.'),
    },
    async (args: EditArgs) => ({ content: [{ type: 'text', text: await runEdit(ctx, args) }] }),
  )

  registerTool(
    server,
    'read_image',
    'Read an image file and return it as an image content block.',
    {
      file_path: z.string().describe('Path to the image, resolved against the workspace root.'),
    },
    async (args: ReadImageArgs) => runReadImage(ctx, args),
  )
}

export { langFromPath }
