/**
 * MCP tool wrapper over the persistent shell (minimal mode).
 * Registers as `bash` on POSIX and `pwsh` on win32, matching the
 * platform-gating of the original `@deepseek-ai/dsh-tool-bash-persistent`
 * / `@deepseek-ai/dsh-tool-pwsh-persistent`.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { registerTool } from '../common/mcp-tool.js'
import type { RuntimeContext } from '../common/runtime.js'
import { resolveShellBackend } from './persistent-shell.js'

const DEFAULT_DESCRIPTION = 'Run commands in a persistent shell. State, including the current directory and exported environment variables, persists across calls for this agent.'

export function registerPersistentShellTool(
  server: McpServer,
  ctx: RuntimeContext,
  forcedName?: 'bash' | 'pwsh',
): void {
  const backend = forcedName ?? resolveShellBackend(ctx.options.shell)
  const name = backend === 'bash' ? 'bash' : 'pwsh'
  const shellKind = backend === 'bash' ? 'bash' : 'PowerShell'
  const description = `${DEFAULT_DESCRIPTION}\n* You don't have access to the internet via this tool.\n* State is persistent across command calls and discussions with the user.\n* To inspect a particular line range of a file, e.g. lines 10-25, try 'sed -n 10,25p /path/to/the/file'.\n* Please avoid commands that may produce a very large amount of output.\n* Please run long lived commands in the background, e.g. 'sleep 10 &' or start a server in the background.`

  registerTool(
    server,
    name,
    description,
    {
      command: z.string().describe(`The ${shellKind} command to run. Relative path is preferred in the command.`),
    },
    async (args: { command: string }) => {
      const text = await ctx.shell.exec(args.command)
      return { content: [{ type: 'text', text }] }
    },
  )
}
