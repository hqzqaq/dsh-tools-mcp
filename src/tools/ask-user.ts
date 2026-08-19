/**
 * Standard (标准) preset interaction tool: `ask_user_question`.
 *
 * The original tool routes through the dsh UI question bridge. Under MCP
 * stdio there is no interactive channel, so the tool returns the questions in
 * a structured form and instructs the model to present them to the user and
 * continue once the user replies in conversation.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { registerTool } from '../common/mcp-tool.js'

interface Question {
  id: string
  question: string
  header?: string
  options?: { label: string; description?: string }[]
  multi_select?: boolean
}

const DESCRIPTION = `Ask the user a question before continuing. This tool returns the question so you can relay it: present the questions to the user in your reply, wait for their next message, and then continue with the answer.`

export function registerAskUserTool(server: McpServer): void {
  registerTool(
    server,
    'ask_user_question',
    DESCRIPTION,
    {
      questions: z.array(z.object({
        id: z.string().describe('Stable id for this question; echoed in the answer.'),
        question: z.string().describe('The specific question to ask the user.'),
        header: z.string().optional().describe('Optional short heading for the question, such as "Confirm" or "Choose Mode".'),
        options: z.array(z.object({
          label: z.string().describe('Short user-facing option label.'),
          description: z.string().optional().describe('One sentence explaining the tradeoff or impact.'),
        })).optional()
          .describe('Optional choices to show the user. If you recommend one, put it first and append "(Recommended)" to that label.'),
        multi_select: z.boolean().optional().describe('Whether the user may select more than one option. Defaults to false.'),
      })).describe('Questions to ask the user before continuing.'),
    },
    async (args: { questions: Question[] }) => {
      const qs = args.questions ?? []
      if (qs.length === 0) throw new Error('questions must contain at least 1 question')
      const rendered = qs.map((q) => {
        const header = q.header ? ` [${q.header}]` : ''
        const options = q.options?.length
          ? `\nOptions:\n${q.options.map((o, i) => `  ${i + 1}. ${o.label}${o.description ? ` — ${o.description}` : ''}`).join('\n')}`
          : ''
        const multi = q.multi_select ? ' (multi-select)' : ''
        return `- id: ${q.id}${header}${multi}: ${q.question}${options}`
      }).join('\n')
      return {
        content: [{
          type: 'text',
          text: `Ask the user these question(s) in your reply, then wait for their answer before continuing:\n\n${rendered}\n\nWhen the user answers, proceed with the response keyed by question id.`,
        }],
      }
    },
  )
}
