/**
 * `str_replace_editor` — the minimal (极简) preset's file editing tool.
 * Direct port of `@deepseek-ai/dsh-tool-str-replace-editor`: absolute paths,
 * `view` (cat -n / 2-level directory listing), `create`, `str_replace`
 * (unique-match), `insert`.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { maybeTruncate } from '../common/text.js'
import { registerTool } from '../common/mcp-tool.js'
import type { RuntimeContext } from '../common/runtime.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'

const DESCRIPTION = `Custom editing tool for viewing, creating and editing files
* State is persistent across command calls and discussions with the user
* If \`path\` is a file, \`view\` displays the result of applying \`cat -n\`. If \`path\` is a directory, \`view\` lists non-hidden files and directories up to 2 levels deep
* The \`create\` command cannot be used if the specified \`path\` already exists as a file
* If a \`command\` generates a long output, it will be truncated and marked with \`<response clipped>\`

Notes for using the \`str_replace\` command:
* The \`old_str\` parameter should match EXACTLY one or more consecutive lines from the original file. Be mindful of whitespaces!
* If the \`old_str\` parameter is not unique in the file, the replacement will not be performed. Make sure to include enough context in \`old_str\` to make it unique
* The \`new_str\` parameter should contain the edited lines that should replace the \`old_str\``

interface Args {
  command: 'view' | 'create' | 'str_replace' | 'insert'
  path: string
  file_text?: string
  insert_line?: number
  new_str?: string
  old_str?: string
  view_range?: number[]
}

function codepointCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function matchOffsets(content: string, search: string): number[] {
  const offsets: number[] = []
  let offset = 0
  while (true) {
    const match = content.indexOf(search, offset)
    if (match < 0) return offsets
    offsets.push(match)
    offset = match + search.length
  }
}

function lineNumbersAt(content: string, offsets: readonly number[]): number[] {
  let line = 1
  let cursor = 0
  return offsets.map((offset) => {
    while (cursor < offset) {
      if (content[cursor] === '\n') line += 1
      cursor += 1
    }
    return line
  })
}

function requirePath(p: string): string {
  if (p.trim().length === 0) throw new Error('path must be a non-empty string')
  if (!path.isAbsolute(p)) {
    throw new Error(`The path ${p} is not an absolute path, it should start with \`/\`. Maybe you meant /${p}?`)
  }
  return p
}

function requiredForCommand(value: string | undefined, parameter: string, command: string, allowEmpty = true): string {
  if (value === undefined) throw new Error(`Parameter \`${parameter}\` is required for command: ${command}`)
  if (!allowEmpty && value.length === 0) throw new Error(`Parameter \`${parameter}\` is empty for command: ${command}`)
  return value
}

async function statExisting(p: string, command: 'view' | 'str_replace' | 'insert'): Promise<'file' | 'directory'> {
  let info
  try {
    info = await fs.stat(p)
  } catch {
    throw new Error(`The path ${p} does not exist. Please provide a valid path.`)
  }
  const type = info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other'
  if (type === 'other') throw new Error(`cannot operate on "${p}": not a regular file or directory`)
  if (type === 'directory' && command !== 'view') {
    throw new Error(`The path ${p} is a directory and only the \`view\` command can be used on directories`)
  }
  return type
}

function formatFileView(p: string, content: string, maxOutputChars: number, viewRange?: number[]): string {
  const allLines = content.split('\n')
  let lines = allLines
  let initialLine = 1
  let finalLine: number | undefined
  let prompt = `Here's the content of ${p} with line numbers (which has a total of ${allLines.length} lines)`
  if (viewRange !== undefined) {
    const [r1, r2] = viewRange
    if (viewRange.length !== 2 || r1 === undefined || r2 === undefined || !viewRange.every(Number.isInteger)) {
      throw new Error('Invalid `view_range`. It should be a list of two integers.')
    }
    initialLine = r1
    finalLine = r2
    if (initialLine < 1 || initialLine > allLines.length) {
      throw new Error(`Invalid \`view_range\`: [${viewRange.join(', ')}]. Its first element \`${initialLine}\` should be within the range of lines of the file: [1, ${allLines.length}]`)
    }
    if (finalLine > allLines.length) {
      throw new Error(`Invalid \`view_range\`: [${viewRange.join(', ')}]. Its second element \`${finalLine}\` should be smaller than the number of lines in the file: \`${allLines.length}\``)
    }
    if (finalLine !== -1 && finalLine < initialLine) {
      throw new Error(`Invalid \`view_range\`: [${viewRange.join(', ')}]. Its second element \`${finalLine}\` should be larger or equal than its first \`${initialLine}\``)
    }
    lines = finalLine === -1 ? allLines.slice(initialLine - 1) : allLines.slice(initialLine - 1, finalLine)
    prompt += ` with view_range=[${initialLine}, ${finalLine}]`
  }
  const numbered = lines.map((line, index) => `${String(initialLine + index).padStart(6, ' ')}  ${line}`).join('\n')
  return maybeTruncate(`${prompt}:\n${numbered}\n`, maxOutputChars)
}

async function listDirectory(dir: string, maxOutputChars: number): Promise<string> {
  async function visit(d: string, depth: number): Promise<string[]> {
    const entries = await fs.readdir(d, { withFileTypes: true })
    const rows: string[] = []
    for (const entry of entries.filter(c =>
      !c.name.startsWith('.') && c.name !== 'node_modules' && c.name !== '__pycache__')) {
      const type = entry.isDirectory() ? 'd' : entry.isFile() ? 'f' : '?'
      rows.push(`${type}\t${path.join(d, entry.name)}`)
      if (entry.isDirectory() && depth < 2) {
        rows.push(...await visit(path.join(d, entry.name), depth + 1))
      }
    }
    return rows
  }
  const rows = [`d\t${dir}`, ...await visit(dir, 1)]
  rows.sort((a, b) => codepointCompare(a.slice(a.indexOf('\t') + 1), b.slice(b.indexOf('\t') + 1)))
  const listing = maybeTruncate(rows.join('\n') + '\n', maxOutputChars)
  return `Here're the files and directories up to 2 levels deep in ${dir}, excluding hidden items, node_modules, and Python cache directories:\n${listing}\n`
}

async function viewPath(ctx: RuntimeContext, p: string, viewRange: number[] | undefined): Promise<string> {
  const abs = requirePath(p)
  const info = await statExisting(abs, 'view')
  if (info === 'directory') {
    if (viewRange !== undefined) throw new Error('The `view_range` parameter is not allowed when `path` points to a directory.')
    return listDirectory(abs, ctx.options.maxOutputChars)
  }
  const content = await fs.readFile(abs, 'utf8')
  return formatFileView(abs, content, ctx.options.maxOutputChars, viewRange)
}

async function createFile(ctx: RuntimeContext, p: string, fileText: string | undefined): Promise<string> {
  const content = requiredForCommand(fileText, 'file_text', 'create')
  const abs = requirePath(p)
  try {
    await fs.stat(abs)
    throw new Error(`File already exists at: ${abs}. Cannot overwrite files using command \`create\`.`)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  await fs.writeFile(abs, content, 'utf8')
  return `New file created successfully at: ${abs}`
}

async function replaceInFile(
  _ctx: RuntimeContext,
  p: string,
  oldStr: string | undefined,
  newStr: string | undefined,
): Promise<string> {
  const abs = requirePath(p)
  const oldValue = requiredForCommand(oldStr, 'old_str', 'str_replace', false)
  const newValue = newStr ?? ''
  await statExisting(abs, 'str_replace')
  const before = await fs.readFile(abs, 'utf8')
  const offsets = matchOffsets(before, oldValue)
  const offset = offsets[0]
  if (offset === undefined) {
    throw new Error(`No replacement was performed, old_str \`${oldValue}\` did not appear verbatim in ${abs}.`)
  }
  if (offsets.length > 1) {
    const lines = lineNumbersAt(before, offsets)
    throw new Error(`No replacement was performed. Multiple occurrences of old_str \`${oldValue}\` in lines [${lines.join(', ')}]. Please ensure it is unique`)
  }
  await fs.writeFile(abs, before.slice(0, offset) + newValue + before.slice(offset + oldValue.length), 'utf8')
  return `The file ${abs} has been edited successfully.`
}

async function insertInFile(
  _ctx: RuntimeContext,
  p: string,
  insertLine: number | undefined,
  newStr: string | undefined,
): Promise<string> {
  if (insertLine === undefined) throw new Error('Parameter `insert_line` is required for command: insert')
  const value = requiredForCommand(newStr, 'new_str', 'insert')
  const abs = requirePath(p)
  await statExisting(abs, 'insert')
  const before = await fs.readFile(abs, 'utf8')
  const lines = before.split('\n')
  if (!Number.isInteger(insertLine) || insertLine < 0 || insertLine > lines.length) {
    throw new Error(`Invalid \`insert_line\` parameter: ${insertLine}. It should be within the range of lines of the file: [0, ${lines.length}]`)
  }
  const after = [...lines.slice(0, insertLine), ...value.split('\n'), ...lines.slice(insertLine)].join('\n')
  await fs.writeFile(abs, after, 'utf8')
  return `The file ${abs} has been edited successfully.`
}

export function registerStrReplaceEditor(server: McpServer, ctx: RuntimeContext): void {
  registerTool(
    server,
    'str_replace_editor',
    DESCRIPTION,
    {
      command: z.enum(['view', 'create', 'str_replace', 'insert'])
        .describe('The commands to run. Allowed options are: `view`, `create`, `str_replace`, `insert`.'),
      path: z.string().describe('Absolute path to file or directory, e.g. `/repo/file.py` or `/repo`.'),
      file_text: z.string().optional()
        .describe('Required parameter of `create` command, with the content of the file to be created.'),
      insert_line: z.number().int().optional()
        .describe('Required parameter of `insert` command. The `new_str` will be inserted AFTER the line `insert_line` of `path`.'),
      new_str: z.string().optional()
        .describe('Optional parameter of `str_replace` command containing the new string (if not given, no string will be added). Required parameter of `insert` command containing the string to insert.'),
      old_str: z.string().optional()
        .describe('Required parameter of `str_replace` command containing the string in `path` to replace.'),
      view_range: z.array(z.number().int()).optional()
        .describe('Optional parameter of `view` command when `path` points to a file. If none is given, the full file is shown. If provided, the file will be shown in the indicated line number range, e.g. [11, 12] will show lines 11 and 12. Indexing at 1 to start. Setting `[start_line, -1]` shows all lines from `start_line` to the end of the file.'),
    },
    async (args: Args) => {
      switch (args.command) {
        case 'view':
          return text(await viewPath(ctx, args.path, args.view_range))
        case 'create':
          return text(await createFile(ctx, args.path, args.file_text))
        case 'str_replace':
          return text(await replaceInFile(ctx, args.path, args.old_str, args.new_str))
        case 'insert':
          return text(await insertInFile(ctx, args.path, args.insert_line, args.new_str))
        default:
          throw new Error(`unknown command: ${String(args.command)}`)
      }
    },
  )
}

function text(t: string) {
  return { content: [{ type: 'text' as const, text: t }] }
}
