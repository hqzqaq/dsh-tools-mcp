#!/usr/bin/env node
/**
 * dsh-tools-mcp — MCP server wrapping the deepseek-harness minimal (极简) and
 * standard (标准) mode tools.
 *
 * Usage:
 *   node dist/index.js --mode minimal   # default: persistent shell + str_replace_editor
 *   node dist/index.js --mode standard  # full coding-agent tool set
 *
 * MCP client config (e.g. mcp.json / WorkBuddy connectors):
 *   {
 *     "command": "node",
 *     "args": ["D:/develop/project/dsh-tools-mcp/dist/index.js", "--mode", "standard", "--cwd", "D:/develop/project/dsh-tools-mcp"]
 *   }
 */

import path from 'node:path'
import process from 'node:process'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { RuntimeContext, type RuntimeOptions, type ShellBackend } from './common/runtime.js'
import { MODES, resolveMode, type Mode } from './mode.js'
import type { McpServer as McpServerType } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { RuntimeContext as RuntimeContextType } from './common/runtime.js'
import { registerStrReplaceEditor } from './tools/str-replace-editor.js'
import { registerPersistentShellTool } from './tools/shell-tool.js'
import { registerOneShotShell } from './tools/one-shot-shell.js'
import { registerFsTools } from './tools/fs.js'
import { registerSearchTools } from './tools/fs-search.js'
import { registerJobTools } from './tools/jobs.js'
import { registerTodoTool } from './tools/todo.js'
import { registerWebTools } from './tools/web.js'
import { registerAskUserTool } from './tools/ask-user.js'
import { registerGoalTools } from './tools/goal.js'
import { registerPlanTools } from './tools/plan.js'
import { registerSkillTool } from './tools/skill.js'

const VERSION = '0.1.0'

type Registrar = (server: McpServerType, ctx: RuntimeContextType) => void

interface CliArgs {
  mode: Mode
  root: string
  shell: ShellBackend
  shellTimeoutMs: number
  maxOutputChars: number
  skillsDir: string | null
  searchProvider: RuntimeOptions['searchProvider']
  searchApiKey?: string
  proxy?: string
  withWebFetch: boolean
  allowOutsideRoot: boolean
  toolsOverride: string[] | null
  help: boolean
}

function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = {
    mode: 'minimal',
    root: process.cwd(),
    shell: 'auto',
    shellTimeoutMs: 300_000,
    maxOutputChars: 16_000,
    skillsDir: null,
    searchProvider: 'duckduckgo',
    withWebFetch: false,
    allowOutsideRoot: false,
    toolsOverride: null,
    help: false,
  }

  const takeValue = (name: string, inline?: string): string => {
    if (inline !== undefined) return inline
    const next = argv.shift()
    if (next === undefined) throw new Error(`missing value for ${name}`)
    return next
  }

  while (argv.length > 0) {
    const raw = argv.shift()!
    const eq = raw.indexOf('=')
    const flag = eq >= 0 ? raw.slice(0, eq) : raw
    const inline = eq >= 0 ? raw.slice(eq + 1) : undefined
    switch (flag) {
      case '--mode':
      case '--preset': out.mode = resolveMode(takeValue(flag, inline)); break
      case '--cwd':
      case '--root': out.root = path.resolve(takeValue(flag, inline)); break
      case '--shell': {
        const v = takeValue(flag, inline)
        if (v !== 'auto' && v !== 'bash' && v !== 'pwsh') throw new Error(`--shell must be auto|bash|pwsh, got "${v}"`)
        out.shell = v
        break
      }
      case '--shell-timeout-ms': out.shellTimeoutMs = Number(takeValue(flag, inline)); break
      case '--max-output-chars': out.maxOutputChars = Number(takeValue(flag, inline)); break
      case '--skills-dir': out.skillsDir = path.resolve(takeValue(flag, inline)); break
      case '--search-provider': {
        const v = takeValue(flag, inline)
        if (v !== 'duckduckgo' && v !== 'tavily' && v !== 'bing') throw new Error(`--search-provider must be duckduckgo|tavily|bing, got "${v}"`)
        out.searchProvider = v
        break
      }
      case '--search-api-key': out.searchApiKey = takeValue(flag, inline); break
      case '--proxy': out.proxy = takeValue(flag, inline); break
      case '--with-web-fetch': out.withWebFetch = true; break
      case '--allow-outside-root': out.allowOutsideRoot = true; break
      case '--tools': {
        out.toolsOverride = takeValue(flag, inline).split(',').map(s => s.trim()).filter(s => s.length > 0)
        break
      }
      case '--help':
      case '-h': out.help = true; break
      case '--version':
      case '-v': console.log(VERSION); process.exit(0); break
      default:
        throw new Error(`unknown option: ${flag}`)
    }
  }
  return out
}

function printHelp(): void {
  console.log(`dsh-tools-mcp v${VERSION} — deepseek-harness tools wrapped as MCP

Usage:
  node dist/index.js [options]

Options:
  --mode <minimal|standard>   Agent preset mode (default: minimal).
                              minimal  = 极简: 持久 shell (bash/pwsh) + str_replace_editor
                              standard = 标准: bash/pwsh, read/write/edit/read_image,
                                         glob/grep, job_*, todo_write, ask_user_question,
                                         web_search, goal_*, plan_mode/exit_plan_mode, skill
  --cwd <path>                Workspace root for file tools (default: process.cwd()).
  --shell <auto|bash|pwsh>    Shell backend. auto = pwsh on win32, bash elsewhere.
  --shell-timeout-ms <n>      Persistent shell command timeout (default 300000).
  --max-output-chars <n>      Output truncation cap (default 16000).
  --skills-dir <path>         Enable the skill tool over a SKILL.md directory.
  --search-provider <duckduckgo|tavily|bing>  Web search backend (default duckduckgo).
  --search-api-key <key>      API key for tavily/bing.
  --proxy <url>               HTTP(S) proxy for web tools, e.g. http://127.0.0.1:7897.
  --with-web-fetch            Also expose web_fetch (the original standard preset disables it).
  --allow-outside-root        Let file tools touch paths outside --cwd (default: confined).
  --tools <a,b,c>             Override the mode tool set with an explicit tool list
                              (tool names or suite names: fs, search, jobs, todo, web,
                              ask-user, goal, plan, skill).
  --help, --version           Show this help / version.

MCP client config:
  { "command": "node", "args": ["<abs>/dist/index.js", "--mode", "standard", "--cwd", "<workspace>"] }
`)
}

async function main(): Promise<void> {
  let args: CliArgs
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (err) {
    console.error(`dsh-tools-mcp: ${(err as Error).message}`)
    printHelp()
    process.exit(2)
  }
  if (args.help) {
    printHelp()
    process.exit(0)
  }

  // Resolve the shell backend up-front so --tools bash/pwsh can pin it.
  if (args.toolsOverride !== null) {
    const shellPinned = args.toolsOverride.filter(t => t === 'bash' || t === 'pwsh')
    if (shellPinned.length > 0 && args.shell === 'auto') {
      args.shell = shellPinned[shellPinned.length - 1] as ShellBackend
    }
  }

  const mode = MODES[args.mode]
  const options: RuntimeOptions = {
    root: args.root,
    maxOutputChars: args.maxOutputChars,
    shellTimeoutMs: args.shellTimeoutMs,
    shell: args.shell,
    skillsDir: args.skillsDir,
    searchProvider: args.searchProvider,
    searchApiKey: args.searchApiKey,
    proxy: args.proxy,
    withWebFetch: args.withWebFetch,
    allowOutsideRoot: args.allowOutsideRoot,
  }
  const ctx = new RuntimeContext(options)

  const server = new McpServer(
    { name: 'dsh-tools-mcp', version: VERSION },
    {
      instructions: [
        `Mode: ${mode.label} (${mode.id}).`,
        mode.description,
        `Workspace root: ${args.root}`,
        args.allowOutsideRoot ? 'File tools may access any absolute path.' : 'File tools are confined to the workspace root (use --allow-outside-root to lift).',
      ].join('\n'),
    },
  )

  if (args.toolsOverride !== null) {
    registerOverride(server, ctx, args.toolsOverride)
  } else {
    mode.register(server, ctx)
  }

  const transport = new StdioServerTransport()
  await server.connect(transport)
  console.error(`[dsh-tools-mcp] ${mode.label} active, root=${args.root}`)

  const shutdown = async (): Promise<void> => {
    await ctx.dispose()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown())
  process.on('SIGTERM', () => void shutdown())
}

/**
 * --tools override: maps tool names (and suite names) to registration
 * functions. Suite registrars register several tools at once, so a requested
 * tool name registers its whole suite — the requested tools are guaranteed
 * present, and extra suite tools are harmless.
 */
function registerOverride(server: McpServerType, ctx: RuntimeContextType, names: string[]): void {
  const suiteFor: Record<string, Registrar> = {
    // suite names
    shell: (s, c) => registerPersistentShellTool(s, c),
    'one-shot': (s, c) => registerOneShotShell(s, c),
    fs: (s, c) => registerFsTools(s, c),
    search: (s, c) => registerSearchTools(s, c),
    jobs: (s, c) => registerJobTools(s, c),
    todo: (s, c) => registerTodoTool(s, c),
    web: (s, c) => registerWebTools(s, c),
    'ask-user': (s) => registerAskUserTool(s),
    goal: (s, c) => registerGoalTools(s, c),
    plan: (s, c) => registerPlanTools(s, c),
    skill: (s, c) => registerSkillTool(s, c),
    // individual tool names → their suite
    str_replace_editor: (s, c) => registerStrReplaceEditor(s, c),
    bash: (s, c) => registerPersistentShellTool(s, c, 'bash'),
    pwsh: (s, c) => registerPersistentShellTool(s, c, 'pwsh'),
    read: (s, c) => registerFsTools(s, c),
    write: (s, c) => registerFsTools(s, c),
    edit: (s, c) => registerFsTools(s, c),
    read_image: (s, c) => registerFsTools(s, c),
    glob: (s, c) => registerSearchTools(s, c),
    grep: (s, c) => registerSearchTools(s, c),
    job_output: (s, c) => registerJobTools(s, c),
    job_list: (s, c) => registerJobTools(s, c),
    job_kill: (s, c) => registerJobTools(s, c),
    todo_write: (s, c) => registerTodoTool(s, c),
    ask_user_question: (s) => registerAskUserTool(s),
    web_search: (s, c) => registerWebTools(s, c),
    web_fetch: (s, c) => registerWebTools(s, c),
    get_goal: (s, c) => registerGoalTools(s, c),
    create_goal: (s, c) => registerGoalTools(s, c),
    update_goal: (s, c) => registerGoalTools(s, c),
    plan_mode: (s, c) => registerPlanTools(s, c),
    exit_plan_mode: (s, c) => registerPlanTools(s, c),
  }

  // Deduplicate by module to avoid double-registering a suite.
  const seen = new Set<string>()
  for (const name of names) {
    const reg = suiteFor[name]
    if (reg === undefined) {
      console.error(`[dsh-tools-mcp] warning: unknown tool "${name}" in --tools; ignoring`)
      continue
    }
    // Both bash and pwsh register the same underlying suite — only register once.
    const dedupeKey = name === 'bash' || name === 'pwsh' ? 'persistent-shell' : name
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    reg(server, ctx)
  }
}

main().catch((err) => {
  console.error(`[dsh-tools-mcp] fatal: ${(err as Error).stack ?? err}`)
  process.exit(1)
})
