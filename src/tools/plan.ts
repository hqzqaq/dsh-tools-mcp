/**
 * Standard (标准) preset plan-mode tools: `plan_mode` / `exit_plan_mode`.
 * The original keeps a session-level mode driven by the dsh UI review bridge;
 * this standalone build toggles a server-side flag and returns the guidance
 * text. exit_plan_mode requires plan mode to be active.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { registerTool } from '../common/mcp-tool.js'
import type { RuntimeContext } from '../common/runtime.js'

const PLAN_SECTION = `You are in plan mode. Stay in plan mode until exit_plan_mode succeeds or the user switches the session mode. Imperative language to implement changes means plan the implementation, not execute it. A user's conversational agreement — including an answer confirming something you asked — approves nothing and does not end plan mode; fold the confirmed decision into the plan and submit it through exit_plan_mode.

Explore first. Use non-mutating reads, searches, static analysis, and checks to ground the plan in the actual repository. Do not edit or write files, change configuration, run formatters or code generation that rewrites tracked files, commit, or otherwise carry out the plan.

Make the plan decision-complete: state the goal and success criteria; group implementation changes by subsystem; identify public API, schema, and data-flow changes; cover edge cases, failure modes, tests, acceptance criteria, and explicit assumptions.

When ready, call exit_plan_mode with the complete plan markdown, starting with a # title. Do not paste the final plan as a plain reply or ask "should I proceed?" through prose.`

export function registerPlanTools(server: McpServer, ctx: RuntimeContext): void {
  registerTool(
    server,
    'plan_mode',
    'Enter plan mode: explore and design before implementing. While active, do not mutate files or run mutating commands.',
    {},
    async () => {
      ctx.plan.enter()
      return { content: [{ type: 'text', text: `You are now in plan mode.\n\n${PLAN_SECTION}` }] }
    },
  )

  registerTool(
    server,
    'exit_plan_mode',
    "Use only in plan mode. Present your plan for the user's review and, on approval, leave plan mode. Send the COMPLETE plan as markdown, starting with a # heading that names it.",
    {
      plan: z.string().describe('The complete plan as markdown, starting with a # heading.'),
    },
    async (args: { plan: string }) => {
      if (!ctx.plan.isActive()) {
        throw new Error('exit_plan_mode can only be used while plan mode is active; call plan_mode first.')
      }
      if (args.plan === undefined || args.plan.trim().length === 0) {
        throw new Error('plan must be a non-empty markdown string starting with a # heading.')
      }
      ctx.plan.exit()
      return {
        content: [{ type: 'text', text: `Plan submitted. You are now out of plan mode; carry out the approved plan from your next step.\n\n${args.plan}` }],
      }
    },
  )
}
