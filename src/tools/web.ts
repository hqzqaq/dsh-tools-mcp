/**
 * Standard (标准) preset web tools: `web_search` (and optional `web_fetch`).
 * The original preset enables search and disables fetch (`fetch: false`);
 * this build mirrors that and exposes `web_fetch` only with --with-web-fetch.
 *
 * Search backends: duckduckgo (default, no key), tavily or bing
 * (--search-provider + --search-api-key).
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { ProxyAgent } from 'undici'
import { registerTool } from '../common/mcp-tool.js'
import type { RuntimeContext } from '../common/runtime.js'

const MAX_QUERIES = 4
const MAX_RESULTS = 8
const SEARCH_TIMEOUT_MS = 30_000

/** Build a fetch-compatible dispatcher honoring --proxy. */
function dispatcherFor(ctx: RuntimeContext): { dispatcher?: ProxyAgent } {
  const proxy = ctx.options.proxy
  if (proxy === undefined || proxy.length === 0) return {}
  return { dispatcher: new ProxyAgent(proxy) }
}

async function httpFetch(ctx: RuntimeContext, url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, {
    ...init,
    ...dispatcherFor(ctx),
  })
}

interface WebSearchArgs {
  queries: string[]
}

interface Source {
  title: string
  url: string
  snippet: string
}

async function searchDuckDuckGo(ctx: RuntimeContext, query: string): Promise<Source[]> {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`
  const res = await httpFetch(ctx, url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (dsh-tools-mcp; +https://github.com/deepseek-ai/deepseek-harness)' },
    signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
  })
  const html = await res.text()
  const sources: Source[] = []
  // Parse the minimal ddg HTML result blocks.
  const resultRe = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g
  const strip = (s: string): string => s
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
  for (const m of html.matchAll(resultRe)) {
    const rawUrl = m[1]
    const decoded = decodeURIComponent(rawUrl.replace(/^\/\/duckduckgo\.com\/l\/\?uddg=/, ''))
    const url = decoded.startsWith('http') ? decoded.split('&rut=')[0] : rawUrl
    sources.push({ title: strip(m[2]), url, snippet: strip(m[3]) })
    if (sources.length >= MAX_RESULTS) break
  }
  return sources
}

async function searchTavily(ctx: RuntimeContext, query: string, apiKey: string): Promise<Source[]> {
  const res = await httpFetch(ctx, 'https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_key: apiKey, query, max_results: MAX_RESULTS }),
    signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`tavily search failed: HTTP ${res.status}`)
  const data = (await res.json()) as { results?: { title?: string; url?: string; content?: string }[] }
  return (data.results ?? []).map(r => ({ title: r.title ?? '', url: r.url ?? '', snippet: r.content ?? '' }))
}

async function searchBing(ctx: RuntimeContext, query: string, apiKey: string): Promise<Source[]> {
  const res = await httpFetch(
    ctx,
    `https://api.bing.microsoft.com/v7.0/search?q=${encodeURIComponent(query)}&count=${MAX_RESULTS}`,
    { headers: { 'Ocp-Apim-Subscription-Key': apiKey }, signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS) },
  )
  if (!res.ok) throw new Error(`bing search failed: HTTP ${res.status}`)
  const data = (await res.json()) as { webPages?: { value?: { name?: string; url?: string; snippet?: string }[] } }
  return (data.webPages?.value ?? []).map(r => ({ title: r.name ?? '', url: r.url ?? '', snippet: r.snippet ?? '' }))
}

function mergeSources(all: Source[]): Source[] {
  const seen = new Set<string>()
  const out: Source[] = []
  for (const s of all) {
    if (seen.has(s.url)) continue
    seen.add(s.url)
    out.push(s)
    if (out.length >= MAX_RESULTS) break
  }
  return out
}

export function registerWebTools(server: McpServer, ctx: RuntimeContext): void {
  registerTool(
    server,
    'web_search',
    `Search the web for current information. Provide 1-${MAX_QUERIES} queries in the required queries array. Returns an optional summary answer and a list of source URLs.`,
    {
      queries: z.array(z.string())
        .describe(`Required search queries; accepts 1-${MAX_QUERIES} items and merges their results.`),
    },
    async (args: WebSearchArgs) => {
      const queries = args.queries ?? []
      if (queries.length === 0) throw new Error('queries must contain at least 1 query')
      if (queries.length > MAX_QUERIES) throw new Error(`queries must contain at most ${MAX_QUERIES} queries`)
      const { searchProvider, searchApiKey } = ctx.options
      const all: Source[] = []
      for (const q of queries) {
        const sources = searchProvider === 'tavily'
          ? await searchTavily(ctx, q, searchApiKey ?? '')
          : searchProvider === 'bing'
            ? await searchBing(ctx, q, searchApiKey ?? '')
            : await searchDuckDuckGo(ctx, q)
        all.push(...sources)
      }
      const sources = mergeSources(all)
      const lines = sources.map((s, i) => `${i + 1}. [${s.title}](${s.url})\n   ${s.snippet}`)
      const text = sources.length === 0
        ? 'No search results.'
        : `Search results for: ${queries.join(' | ')}\n\n${lines.join('\n')}`
      return { content: [{ type: 'text', text }] }
    },
  )

  if (ctx.options.withWebFetch) {
    registerTool(
      server,
      'web_fetch',
      'Fetch the content of a specific HTTP(S) URL and return it decoded to text.',
      {
        url: z.string().describe('The HTTP(S) URL to fetch.'),
      },
      async (args: { url: string }) => {
        const url = args.url.trim()
        if (!/^https?:\/\//i.test(url)) throw new Error('url must be an HTTP(S) URL')
        const res = await httpFetch(ctx, url, {
          headers: { 'User-Agent': 'Mozilla/5.0 (dsh-tools-mcp)' },
          redirect: 'follow',
          signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
        })
        const body = await res.text()
        const text = body
          .replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 20000)
        return {
          content: [{ type: 'text', text: `HTTP ${res.status} — ${url}\n\n${text}` }],
        }
      },
    )
  }
}
