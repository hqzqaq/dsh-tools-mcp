/**
 * Thin wrapper around McpServer.registerTool.
 *
 * The SDK's generic inference over nested zod shapes triggers TS2589
 * ("type instantiation is excessively deep") in several tool schemas, so this
 * helper pins the schema and callback types to non-generic positions. Runtime
 * validation is unchanged — the SDK still wraps the shape with z.object().
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'

export type ToolText = { type: 'text'; text: string }
export type ToolImage = { type: 'image'; data: string; mimeType: string }
export type ToolResultContent = ToolText | ToolImage

export interface ToolResult {
  content: ToolResultContent[]
}

export type ToolSchema = Record<string, unknown>

export function registerTool(
  server: McpServer,
  name: string,
  description: string,
  inputSchema: ToolSchema,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  cb: (args: any) => Promise<ToolResult> | ToolResult,
): void {
  server.registerTool(
    name,
    { description, inputSchema: inputSchema as never },
    cb as never,
  )
}
