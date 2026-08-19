/**
 * Standard (标准) preset skill tool: `skill`.
 * The original loads skills from the dsh skill registry (repository plugins +
 * filesystem discovery). This standalone build scans a `--skills-dir` for
 * `SKILL.md` subdirectories and serves their frontmatter + body.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { registerTool } from '../common/mcp-tool.js'
import type { RuntimeContext } from '../common/runtime.js'

interface SkillSummary {
  name: string
  path: string
  description: string
}

function isSkillName(name: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9-_/]*$/.test(name)
}

async function discoverSkills(dir: string): Promise<SkillSummary[]> {
  const out: SkillSummary[] = []
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const skillDir = path.join(dir, entry.name)
    const md = path.join(skillDir, 'SKILL.md')
    try {
      const raw = await fs.readFile(md, 'utf8')
      const description = extractFrontmatter(raw).description
        ?? raw.split('\n').find(l => l.trim().length > 0)?.slice(0, 200)
        ?? '(no description)'
      out.push({ name: entry.name, path: skillDir, description })
    } catch {
      // not a skill directory
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

function extractFrontmatter(raw: string): { description?: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)
  if (m === null) return {}
  const out: { description?: string } = {}
  for (const line of m[1].split('\n')) {
    const dm = /^description\s*:\s*(.+)$/.exec(line.trim())
    if (dm !== null) out.description = dm[1].replace(/^["']|["']$/g, '').trim()
  }
  return out
}

export function registerSkillTool(server: McpServer, ctx: RuntimeContext): void {
  registerTool(
    server,
    'skill',
    'Load the full instructions for an available skill. Call this with the exact skill name from the available skills list before acting on a task that names or clearly matches that skill.',
    {
      name: z.string().describe('The exact skill name from the available skills list.'),
    },
    async (args: { name: string }) => {
      const dir = ctx.options.skillsDir
      if (dir === null) {
        throw new Error('No skills directory is configured. Start the server with --skills-dir <path> to enable skills.')
      }
      if (!isSkillName(args.name)) throw new Error(`invalid skill name "${args.name}"`)
      const skills = await discoverSkills(dir)
      const summary = skills.find(s => s.name === args.name)
      if (summary === undefined) {
        const names = skills.map(s => s.name).join(', ') || '(none found)'
        throw new Error(`skill "${args.name}" is unknown or no longer available. Available: ${names}`)
      }
      const content = await fs.readFile(path.join(summary.path, 'SKILL.md'), 'utf8')
      return {
        content: [{ type: 'text', text: `# Skill: ${summary.name}\n\n${content}` }],
      }
    },
  )
}
