/**
 * Standard (标准) preset background-job tools: `job_output`, `job_list`,
 * `job_kill`. Ported from `@deepseek-ai/dsh-tool-jobs`.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { registerTool } from '../common/mcp-tool.js'
import type { RuntimeContext } from '../common/runtime.js'

const WAIT_DEFAULT_MS = 30_000
const WAIT_CAP_MS = 10 * 60_000

interface JobOutputArgs {
  job_id: string
  wait?: boolean
  timeout_ms?: number
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function registerJobTools(server: McpServer, ctx: RuntimeContext): void {
  registerTool(
    server,
    'job_output',
    'Read a background job. Stream jobs return only output since the previous read; '
      + 'terminal jobs return the full output accumulated so far.',
    {
      job_id: z.string().describe('Job id returned by the tool that started the background work.'),
      wait: z.boolean().optional().describe('Block until the job reaches a terminal status or the timeout expires. A timed-out wait returns [status: running] and leaves the job alive.'),
      timeout_ms: z.number().optional().describe('Max wait in milliseconds (only meaningful with wait: true). Defaults to 30000; capped at 600000.'),
    },
    async (args: JobOutputArgs) => {
      let job = ctx.jobs.get(args.job_id)
      if (job === undefined) throw new Error(`no background job with id "${args.job_id}"`)
      if (args.wait === true && job.status === 'running') {
        const timeout = Math.min(args.timeout_ms ?? WAIT_DEFAULT_MS, WAIT_CAP_MS)
        const deadline = Date.now() + timeout
        while (job.status === 'running' && Date.now() < deadline) {
          await sleep(200)
          job = ctx.jobs.get(args.job_id)!
        }
      }
      const output = job.output.trimEnd()
      const status = job.status === 'running' ? '[status: running]' : `[status: ${job.status}]`
      return {
        content: [{ type: 'text', text: output.length > 0 ? `${output}\n${status}` : status }],
      }
    },
  )

  registerTool(
    server,
    'job_list',
    'List your background jobs (running and finished) with their ids, kinds, and statuses.',
    {},
    async () => {
      const jobs = ctx.jobs.list()
      if (jobs.length === 0) return { content: [{ type: 'text', text: 'No background jobs.' }] }
      const lines = jobs.map(j => `${j.id}\t${j.kind}\t${j.status}\t${j.command}`)
      return { content: [{ type: 'text', text: lines.join('\n') }] }
    },
  )

  registerTool(
    server,
    'job_kill',
    'Request cancellation of a running background job by job id. Returns immediately; the job settles as killed once its work actually stops.',
    {
      job_id: z.string().describe('Job id returned by the tool that started the background work.'),
      reason: z.string().optional().describe('Optional short reason, recorded in the log and forwarded to the job.'),
    },
    async (args: { job_id: string; reason?: string }) => {
      const job = ctx.jobs.kill(args.job_id, args.reason)
      return { content: [{ type: 'text', text: `Job ${job.id} (${job.command}) killed.` }] }
    },
  )
}
