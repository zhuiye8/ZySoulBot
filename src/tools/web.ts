// 探索类联网工具：web_search（支持 Responses API 内置搜索或 Streamable-HTTP MCP）与 SSRF 防护 web_fetch。
// 工具结果严格截断并附带 1 行 foldSummary，避免大段网页正文污染后续轮次 Token。
import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { jsonPost, readBoundedBytes, requestSignal } from '../transport/http.ts'
import { z } from 'zod'
import { resolveEnvValue } from '../shared/time.ts'
import { toolSpec, type InMemoryToolRegistry } from './registry.ts'

const MAX_WEB_FETCH_BYTES = 512 * 1024
const MAX_WEB_REDIRECTS = 3
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>

export interface WebSearchConfig {
  /** 优先使用 Streamable-HTTP MCP（如百炼 WebSearch / EnhancedSearch） */
  mcp?: {
    url: string
    apiKey?: string
    toolName?: string
  }
  /** 兜底走支持 web_search 工具的 Responses API 端点 */
  responses?: {
    baseUrl: string
    apiKey: string
    model: string
  }
  fetchImpl?: typeof fetch
  lookupImpl?: DnsLookupFn
  maxFetchBytes?: number
  timeoutMs?: number
}

const SearchArgsSchema = z.object({
  query: z.string().min(1).max(160),
})

const FetchArgsSchema = z.object({
  url: z.string().url().max(600),
})

// Apply the same IPv4 restrictions to native, compatible, mapped and NAT64 addresses.
const blocked = new BlockList()
const ipv4Subnets: Array<[string, number]> = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 3],
]
for (const [address, prefix] of ipv4Subnets) {
  blocked.addSubnet(address, prefix, 'ipv4')
  for (const network of ['::', '::ffff:', '64:ff9b::']) {
    blocked.addSubnet(network + address, 96 + prefix, 'ipv6')
  }
}
const ipv6Subnets: Array<[string, number]> = [
  ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['100::', 64], ['2001:db8::', 32],
]
for (const [address, prefix] of ipv6Subnets) blocked.addSubnet(address, prefix, 'ipv6')

export function isPublicIpAddress(rawIp: string): boolean {
  const address = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0] ?? ''
  const family = isIP(address)
  return family !== 0 && !blocked.check(address, family === 6 ? 'ipv6' : 'ipv4')
}

// SSRF 防护（P0-SEC-02）：规范化末尾点，拦截本机/内网域名、IPv4、IPv6 及 IPv4-mapped IPv6
export function isSafePublicUrl(rawUrl: string): boolean {
  let u: URL
  try {
    u = new URL(rawUrl)
  } catch {
    return false
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!host) return false
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
  ) {
    return false
  }
  if (isIP(host)) return isPublicIpAddress(host)
  return true
}

async function resolveAndVerifyHost(
  hostname: string,
  lookupImpl: DnsLookupFn,
): Promise<{ address: string; family: number } | null> {
  const clean = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  const ipKind = isIP(clean)
  if (ipKind) {
    return isPublicIpAddress(clean) ? { address: clean, family: ipKind } : null
  }
  const records = await lookupImpl(clean)
  return records.every((r) => isPublicIpAddress(r.address)) ? records[0] ?? null : null
}

interface WebReply {
  status: number
  contentType: string
  location: string | null
  body: AsyncIterable<Uint8Array> | null
  discard(): void
}

const userAgent = 'ZySoulBot/0.1 (companion reader)'

function pinnedPublicHttpGet(
  url: URL,
  pinned: { address: string; family: number },
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<WebReply> {
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest
  // The verified address is the only connection candidate. URL hostname still supplies Host, SNI and the certificate name.
  url.username = url.password = ''
  return new Promise((resolve, reject) => {
    const req = request(url, {
      agent: false,
      family: pinned.family,
      lookup: (_hostname, _options, cb) => cb(null, pinned.address, pinned.family),
      headers: { 'User-Agent': userAgent },
      signal,
    }, (res) => {
      resolve({
        status: res.statusCode ?? 0,
        contentType: res.headers['content-type'] ?? '',
        location: res.headers.location ?? null,
        body: res,
        discard: () => { res.destroy() },
      })
    })
    req.on('error', reject)
    req.setTimeout(timeoutMs, () => req.destroy(new Error('Request timeout')))
    req.end()
  })
}

async function fetchTestReply(fetchImpl: typeof fetch, url: string, signal: AbortSignal): Promise<WebReply> {
  const res = await fetchImpl(url, { headers: { 'User-Agent': userAgent }, redirect: 'manual', signal })
  return {
    status: res.status,
    contentType: res.headers.get('content-type') ?? '',
    location: res.headers.get('location'),
    body: res.body,
    discard: () => { void res.body?.cancel().catch(() => {}) },
  }
}

export function stripHtmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ')
    .trim()
}

// 极简 Streamable-HTTP MCP Client（零依赖）：一次 JSON-RPC tools/call 请求
async function callStreamableMcp(
  cfg: NonNullable<WebSearchConfig['mcp']>,
  query: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  const key = cfg.apiKey ? resolveEnvValue(cfg.apiKey) : ''
  const res = await fetchImpl(cfg.url, {
    ...jsonPost({
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: {
        name: cfg.toolName || 'bailian_web_search',
        arguments: { query },
      },
    }, { Accept: 'application/json, text/event-stream', ...(key ? { Authorization: `Bearer ${key}` } : {}) }),
    signal: requestSignal(timeoutMs, signal),
  })
  if (!res.ok) throw new Error(`MCP HTTP ${res.status}`)
  const raw = await res.text()
  // Streamable-HTTP 可能返回纯 JSON 或 SSE（data: {...}）
  const jsonLine = raw.trim().startsWith('{')
    ? raw.trim()
    : raw.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).find((l) => l.startsWith('{')) ?? ''
  if (!jsonLine) throw new Error('MCP empty response')
  const parsed = JSON.parse(jsonLine) as {
    result?: { content?: Array<{ type?: string; text?: string }> }
    error?: { message?: string }
  }
  if (parsed.error) throw new Error(parsed.error.message || 'MCP error')
  const texts = (parsed.result?.content ?? []).map((c) => c.text ?? '').filter(Boolean)
  return texts.join('\n').trim()
}

function isGeminiSearchBase(baseUrl: string, model: string): boolean {
  return /generativelanguage\.googleapis\.com/i.test(baseUrl)
    || (/\/v1beta\/openai\/?$/i.test(baseUrl) && /^gemini-/i.test(model.trim()))
}

async function callGeminiGoogleSearch(
  cfg: NonNullable<WebSearchConfig['responses']>,
  query: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  const nativeBase = cfg.baseUrl.replace(/\/+$/, '').replace(/\/openai$/i, '')
  const key = resolveEnvValue(cfg.apiKey)
  const url = `${nativeBase}/models/${encodeURIComponent(cfg.model)}:generateContent`
  const res = await fetchImpl(url, {
    ...jsonPost({
      systemInstruction: {
        parts: [{ text: '只用简洁中文总结搜索到的最新客观事实，不带客套话，控制在 400 字以内。' }],
      },
      contents: [{ role: 'user', parts: [{ text: query }] }],
      tools: [{ google_search: {} }],
    }, { 'x-goog-api-key': key }),
    signal: requestSignal(timeoutMs, signal),
  })
  if (!res.ok) throw new Error(`Gemini search HTTP ${res.status}`)
  const data = (await res.json()) as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string; thought?: boolean }> }
    }>
  }
  const parts = data.candidates?.[0]?.content?.parts ?? []
  return parts
    .filter((p) => !p.thought && typeof p.text === 'string' && p.text.trim())
    .map((p) => p.text!.trim())
    .join('\n')
    .trim()
}

async function callResponsesSearch(
  cfg: NonNullable<WebSearchConfig['responses']>,
  query: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  if (isGeminiSearchBase(cfg.baseUrl, cfg.model)) {
    return callGeminiGoogleSearch(cfg, query, fetchImpl, timeoutMs, signal)
  }
  const base = cfg.baseUrl.replace(/\/+$/, '')
  const key = resolveEnvValue(cfg.apiKey)
  const res = await fetchImpl(`${base}/responses`, {
    ...jsonPost({
      model: cfg.model,
      instructions: '只用简洁中文总结搜索到的最新客观事实，不带客套话，控制在 400 字以内。',
      input: query,
      tools: [{ type: 'web_search' }],
      reasoning: { effort: 'low' },
    }, { Authorization: `Bearer ${key}` }),
    signal: requestSignal(timeoutMs, signal),
  })
  if (!res.ok) throw new Error(`Responses search HTTP ${res.status}`)
  const data = (await res.json()) as {
    output?: Array<{ type?: string; content?: Array<{ text?: string }> }>
  }
  const parts: string[] = []
  for (const item of data.output ?? []) {
    if (item.type !== 'message') continue
    for (const c of item.content ?? []) {
      if (c.text) parts.push(c.text)
    }
  }
  return parts.join('\n').trim()
}

export function registerWebTools(registry: InMemoryToolRegistry, cfg: WebSearchConfig = {}): void {
  const fetchImpl = cfg.fetchImpl ?? globalThis.fetch
  const lookupImpl: DnsLookupFn = cfg.lookupImpl ?? ((host) => dnsLookup(host, { all: true, verbatim: true }))
  const testFetch = cfg.fetchImpl && cfg.fetchImpl !== globalThis.fetch ? cfg.fetchImpl : null
  const maxFetchBytes = cfg.maxFetchBytes ?? MAX_WEB_FETCH_BYTES
  const timeoutMs = cfg.timeoutMs ?? 20_000

  if (cfg.mcp || cfg.responses) {
    registry.register({
      layer: 'explore',
      spec: toolSpec('web_search', '上网搜索实时信息（天气、新闻、百科、不认识的新词或梗）。', {
        query: '搜索关键词',
      }, ['query']),
      async execute(args, ctx) {
        const { query } = SearchArgsSchema.parse(args)
        let text = ''
        if (cfg.mcp) {
          try {
            text = await callStreamableMcp(cfg.mcp, query, fetchImpl, timeoutMs, ctx.signal)
          } catch (e) {
            if (!cfg.responses) throw e
          }
        }
        if (!text && cfg.responses) {
          text = await callResponsesSearch(cfg.responses, query, fetchImpl, timeoutMs, ctx.signal)
        }
        if (!text) {
          return { output: `搜索「${query}」没有拿到结果。`, foldSummary: `搜了「${query}」：无结果` }
        }
        const clipped = text.slice(0, 2200)
        const brief = clipped.replace(/\s+/g, ' ').slice(0, 60)
        return {
          output: clipped,
          foldSummary: `搜了「${query}」：${brief}`,
        }
      },
    })
  }

  registry.register({
    layer: 'explore',
    spec: toolSpec('web_fetch', '读取一个公开网页的正文内容（例如对方发来的链接）。', {
      url: '以 http:// 或 https:// 开头的公开网址',
    }, ['url']),
    async execute(args, ctx) {
      const { url } = FetchArgsSchema.parse(args)
      let currentUrl = url
      for (let hop = 0; hop <= MAX_WEB_REDIRECTS; hop++) {
        if (!isSafePublicUrl(currentUrl)) return { output: '不能访问内网或非公开网址。', isError: true }
        const parsed = new URL(currentUrl)
        // Only an explicitly injected test transport may skip DNS. Real sockets always pin the verified result.
        const pinned = testFetch && !cfg.lookupImpl ? null : await resolveAndVerifyHost(parsed.hostname, lookupImpl)
        if (!pinned && (!testFetch || cfg.lookupImpl)) {
          return { output: '域名解析指向内网或非公开地址，已被拦截。', isError: true }
        }
        let reply: WebReply
        try {
          if (testFetch) reply = await fetchTestReply(testFetch, currentUrl, requestSignal(timeoutMs, ctx.signal))
          else reply = await pinnedPublicHttpGet(parsed, pinned!, timeoutMs, ctx.signal)
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err)
          return { output: `${testFetch ? '网页请求被拒绝或失败' : '网页打开失败'}：${reason.slice(0, 120)}`, isError: true }
        }
        if (REDIRECT_STATUSES.has(reply.status)) {
          reply.discard()
          if (!reply.location || hop >= MAX_WEB_REDIRECTS) return { output: '网页重定向次数过多或目标无效。', isError: true }
          try {
            currentUrl = new URL(reply.location, currentUrl).toString()
          } catch {
            return { output: '网页重定向地址格式无效。', isError: true }
          }
          continue
        }
        if (reply.status < 200 || reply.status >= 300) {
          reply.discard()
          return { output: `网页打开失败（HTTP ${reply.status}）。`, isError: true }
        }
        let raw: string
        try {
          const { bytes } = await readBoundedBytes(reply.body, maxFetchBytes)
          raw = bytes.toString('utf8')
        } catch (error) {
          if (testFetch) throw error
          const reason = error instanceof Error ? error.message : String(error)
          return { output: `网页打开失败：${reason.slice(0, 120)}`, isError: true }
        }
        const text = (reply.contentType.includes('html') ? stripHtmlToText(raw) : raw.trim()).slice(0, 2200)
        return { output: text || '页面没有可读正文。', foldSummary: `读了网页 ${parsed.hostname}：${text.slice(0, 50)}` }
      }
      return { output: '网页重定向次数过多或目标无效。', isError: true }
    },
  })
}
