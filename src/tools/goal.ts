/**
 * Standard (标准) preset goal tools: `get_goal`, `create_goal`, `update_goal`.
 * Ported from `@deepseek-ai/dsh-tool-goal`; state is session-local.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { registerTool } from '../common/mcp-tool.js'
import type { RuntimeContext } from '../common/runtime.js'
import type { GoalAction } from '../common/stores.js'

const ACTIONS = ['edit', 'pause', 'resume', 'complete', 'blocked'] as [string, ...string[]]

export function registerGoalTools(server: McpServer, ctx: RuntimeContext): void {
  registerTool(
    server,
    'get_goal',
    'Get the exact current goal, or "no goal" when none is set. Call this before create_goal or update_goal to obtain the exact id and revision.',
    {},
    async () => {
      const goal = ctx.goals.get()
      if (goal === null) {
        return { content: [{ type: 'text', text: 'No goal is currently set.' }] }
      }
      return {
        content: [{
          type: 'text',
          text: `Goal: ${goal.objective}\nStatus: ${goal.status}\nGoal id: ${goal.id}\nRevision: ${goal.revision}${goal.maxGoalRounds !== undefined ? `\nMax rounds: ${goal.maxGoalRounds}` : ''}`,
        }],
      }
    },
  )

  registerTool(
    server,
    'create_goal',
    'Create a goal with the given objective; call get_goal afterwards for the exact id and revision.',
    {
      objective: z.string().describe('The concrete completion objective inferred from the direct human request.'),
      max_goal_rounds: z.number().int().optional().describe('Optional positive safe-integer limit on automatic continuation rounds.'),
    },
    async (args: { objective: string; max_goal_rounds?: number }) => {
      if (args.objective.trim().length === 0) throw new Error('objective must be a non-empty string')
      const goal = ctx.goals.create(args.objective, args.max_goal_rounds)
      return { content: [{ type: 'text', text: `Goal created: ${goal.objective} (id: ${goal.id}, revision: ${goal.revision})` }] }
    },
  )

  registerTool(
    server,
    'update_goal',
    'Update the exact current goal revision. edit, pause, and resume require a direct human request.',
    {
      goal_id: z.string().describe('Exact id returned by get_goal.'),
      revision: z.number().int().describe('Exact positive revision returned by get_goal.'),
      action: z.enum(ACTIONS).describe('edit | pause | resume | complete | blocked'),
      objective: z.string().optional().describe('Replacement objective; valid only with action edit.'),
      max_goal_rounds: z.number().int().optional().describe('Replacement cap; valid only with action edit.'),
      blocked_reason: z.string().optional().describe('Concrete blocking condition; required only with action blocked.'),
    },
    async (args: {
      goal_id: string
      revision: number
      action: GoalAction
      objective?: string
      max_goal_rounds?: number
      blocked_reason?: string
    }) => {
      const goal = ctx.goals.update(args.goal_id, args.revision, args.action, args.objective, args.max_goal_rounds, args.blocked_reason)
      return { content: [{ type: 'text', text: `Goal updated: ${goal.objective} (status: ${goal.status}, revision: ${goal.revision})` }] }
    },
  )
}
