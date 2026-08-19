/**
 * Mode definitions mapping the deepseek-harness agent presets to tool sets.
 *
 * minimal (极简) — fixed-prompt, two-tool coding agent: persistent shell
 *   (`bash` on POSIX / `pwsh` on win32) + `str_replace_editor`.
 * standard (标准) — the full coding agent: shell, filesystem read/write/edit,
 *   glob/grep, background jobs, todo, ask_user_question, web_search, goals,
 *   plan mode and skills.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { RuntimeContext } from './common/runtime.js'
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

export type Mode = 'minimal' | 'standard'

export interface ModeInfo {
  id: Mode
  label: string
  description: string
  register: (server: McpServer, ctx: RuntimeContext) => void
}

export const MODES: Record<Mode, ModeInfo> = {
  minimal: {
    id: 'minimal',
    label: '极简模式 (minimal)',
    description:
      '仅提供持久 shell（POSIX 为 bash，win32 为 pwsh）与 str_replace_editor 的双工具编码 Agent。'
      + '提示词固定、不加载额外上下文，行为最可控。',
    register(server, ctx) {
      registerPersistentShellTool(server, ctx)
      registerStrReplaceEditor(server, ctx)
    },
  },
  standard: {
    id: 'standard',
    label: '标准模式 (standard)',
    description:
      '功能完整的编码 Agent：Shell 执行、文件读写编辑、文件与网页检索（glob/grep/web_search）、'
      + '后台任务、任务列表、提问、目标、计划模式与技能。',
    register(server, ctx) {
      registerOneShotShell(server, ctx)
      registerFsTools(server, ctx)
      registerSearchTools(server, ctx)
      registerJobTools(server, ctx)
      registerTodoTool(server, ctx)
      registerWebTools(server, ctx)
      registerAskUserTool(server)
      registerGoalTools(server, ctx)
      registerPlanTools(server, ctx)
      registerSkillTool(server, ctx)
    },
  },
}

export function resolveMode(raw: string): Mode {
  const value = raw.trim().toLowerCase()
  if (value === 'minimal' || value === 'min') return 'minimal'
  if (value === 'standard' || value === 'std') return 'standard'
  throw new Error(
    `unknown mode "${raw}". Supported modes: minimal (极简), standard (标准).`,
  )
}
