/**
 * Standard (标准) preset task-list tool: `todo_write`.
 * Ported from `@deepseek-ai/dsh-tool-todo`.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { registerTool } from '../common/mcp-tool.js'
import type { RuntimeContext } from '../common/runtime.js'
import type { TodoStatus } from '../common/stores.js'

const STATUSES = ['pending', 'in_progress', 'completed'] as [string, ...string[]]

interface TodoWriteArgs {
  todos: { content: string; status: TodoStatus }[]
}

export function registerTodoTool(server: McpServer, ctx: RuntimeContext): void {
  registerTool(
    server,
    'todo_write',
    'Write the complete task list, replacing any previous list. Use it to lay out a plan, update progress, and mark tasks complete.',
    {
      todos: z.array(z.object({
        content: z.string().describe('What the task is — a short imperative line.'),
        status: z.enum(STATUSES).describe('pending (not started) | in_progress (now) | completed (done).'),
      })).describe('The COMPLETE task list, replacing any previous list.'),
    },
    async (args: TodoWriteArgs) => {
      const valid = args.todos.every(t =>
        typeof t.content === 'string' && STATUSES.includes(t.status),
      )
      if (!valid) throw new Error('todos must be an array of { content: string, status: pending|in_progress|completed }')
      const snapshot = ctx.todos.replace(args.todos)
      const { counts } = snapshot
      return {
        content: [{
          type: 'text',
          text: `Todo list updated: ${counts.pending} pending, ${counts.inProgress} in progress, ${counts.completed} completed.`,
        }],
      }
    },
  )
}
