// 原生 OpenAI 兼容 ChatModel 适配器（零重型 SDK）：支持 tools、reasoning_effort、视觉图片与 cached_tokens 精确统计。
import { SoulError } from '../shared/errors.ts'
import { resolveEnvValue } from '../shared/time.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { jsonPost, requestSignal } from '../transport/http.ts'
import { httpError } from './http.ts'
import type {
  ChatMessage,
  ChatModel,
  ChatRequest,
  ChatResponse,
  FinishReason,
  ToolCall,
  TokenUsage,
} from '../shared/ports.ts'

export interface OpenAIChatOptions {
  id?: string
  baseUrl: string
  apiKey: string
  model: string
  timeoutMs?: number
  maxRetries?: number
  fetchImpl?: typeof fetch
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function isGeminiTarget(baseUrl: string, model: string): boolean {
  return /generativelanguage\.googleapis\.com/i.test(baseUrl) || /(?:^|\/)gemini-/i.test(model.trim())
}

function normalizeReasoningEffort(effort: ChatRequest['reasoningEffort'], baseUrl: string, model: string): string | undefined {
  if (!effort) return undefined
  // Gemini OpenAI 兼容层接受 minimal/low/medium/high/xhigh，不接受 max
  if (effort === 'max' && isGeminiTarget(baseUrl, model)) return 'high'
  return effort
}

function serializeMessage(m: ChatMessage): Record<string, unknown> {
  if (m.role === 'tool') {
    return { role: 'tool', tool_call_id: m.toolCallId ?? '', content: m.content }
  }
  if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
    return {
      role: 'assistant',
      content: m.content || null,
      ...(m.reasoningContent !== undefined ? { reasoning_content: m.reasoningContent } : {}),
      ...(m.extraContent ? { extra_content: m.extraContent } : {}),
      tool_calls: m.toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: { name: tc.name, arguments: tc.arguments },
        ...(tc.extraContent ? { extra_content: tc.extraContent } : {}),
      })),
    }
  }
  if (m.role === 'user' && m.images && m.images.length > 0) {
    return {
      role: 'user',
      content: [
        { type: 'text', text: m.content },
        ...m.images.map((im) => ({
          type: 'image_url',
          image_url: { url: `data:${im.mimeType};base64,${im.data}` },
        })),
      ],
    }
  }
  return {
    role: m.role,
    content: m.content,
    ...(m.role === 'assistant' && m.extraContent ? { extra_content: m.extraContent } : {}),
  }
}

function parseUsage(raw: unknown): TokenUsage {
  const u = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const pDetails = (u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object'
    ? u.prompt_tokens_details
    : {}) as Record<string, unknown>
  const cDetails = (u.completion_tokens_details && typeof u.completion_tokens_details === 'object'
    ? u.completion_tokens_details
    : {}) as Record<string, unknown>
  const inputTokens = Number(u.prompt_tokens ?? u.input_tokens ?? 0)
  const outputTokens = Number(u.completion_tokens ?? u.output_tokens ?? 0)
  const totalTokens = Number(u.total_tokens ?? inputTokens + outputTokens)
  const explicitReasoning = Number(cDetails.reasoning_tokens ?? 0)
  // Gemini OpenAI 兼容层有时把思考 token 计入 total_tokens 而省略 completion_tokens_details.reasoning_tokens
  const inferredReasoning = explicitReasoning > 0
    ? explicitReasoning
    : Math.max(0, totalTokens - inputTokens - outputTokens)
  return {
    inputTokens,
    cachedTokens: Number(pDetails.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0),
    outputTokens,
    reasoningTokens: inferredReasoning,
    totalTokens,
  }
}

function mapFinishReason(raw: unknown): FinishReason {
  const s = String(raw ?? 'stop')
  if (s === 'tool_calls') return 'tool_calls'
  if (s === 'length') return 'length'
  if (s === 'content_filter') return 'content_filter'
  return 'stop'
}

export function createOpenAIChatModel(opts: OpenAIChatOptions): ChatModel {
  const base = opts.baseUrl.replace(/\/+$/, '')
  const apiKey = resolveEnvValue(opts.apiKey)
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  const timeoutMs = opts.timeoutMs ?? 60_000
  const maxRetries = opts.maxRetries ?? 2

  return {
    id: opts.id ?? 'openai-chat',
    model: opts.model,
    async complete(req: ChatRequest): Promise<ChatResponse> {
      const reasoningEffort = normalizeReasoningEffort(req.reasoningEffort, base, opts.model)
      const payload: Record<string, unknown> = {
        model: opts.model,
        messages: req.messages.map(serializeMessage),
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        // 不传 maxTokens 时不发 max_tokens，避免推理模型思考吃光正文导致静默截断
        ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
      }
      if (req.tools && req.tools.length > 0) {
        payload.tools = req.tools.map((t) => ({
          type: 'function',
          function: { name: t.name, description: t.description, parameters: t.parameters },
        }))
        payload.tool_choice = req.toolChoice ?? 'auto'
      }

      let lastErr: unknown
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const signal = requestSignal(timeoutMs, req.signal)
        try {
          const res = await fetchImpl(`${base}/chat/completions`, {
            ...jsonPost(payload, { Authorization: `Bearer ${apiKey}` }),
            signal,
          })
          if (!res.ok) {
            const err = await httpError(res, 'LLM', 200, true)
            if ((err.kind === 'ratelimit' || err.kind === 'unavailable') && attempt < maxRetries) {
              await delay(err.retryAfterMs ?? 500 * (attempt + 1))
              lastErr = err
              continue
            }
            throw err
          }

          const data = (await res.json()) as {
            model?: string
            choices?: Array<{
              finish_reason?: string
              message?: {
                content?: string | null
                reasoning_content?: string | null
                extra_content?: unknown
                tool_calls?: Array<{
                  id?: string
                  extra_content?: unknown
                  function?: { name?: string; arguments?: unknown }
                }>
              }
            }>
            usage?: unknown
          }
          const choice = data.choices?.[0]
          if (!choice?.message) {
            throw new SoulError('protocol', 'LLM response missing choices[0].message')
          }
          const finishReason = mapFinishReason(choice.finish_reason)
          const content = String(choice.message.content ?? '')
          const toolCalls: ToolCall[] = (choice.message.tool_calls ?? [])
            .filter((tc) => Boolean(tc?.function?.name))
            .map((tc, i) => ({
              id: String(tc.id || `call_${i}`),
              name: String(tc.function!.name),
              arguments: typeof tc.function?.arguments === 'string'
                ? tc.function.arguments
                : JSON.stringify(tc.function?.arguments ?? {}),
              ...(isRecord(tc.extra_content) ? { extraContent: tc.extra_content } : {}),
            }))

          // 截断时若正文为空且无工具调用，显式报错（杜绝静默空回复）
          if (finishReason === 'length' && !content.trim() && toolCalls.length === 0) {
            throw new SoulError('protocol', 'LLM truncated with empty content (finish_reason=length)')
          }

          return {
            content,
            toolCalls,
            finishReason,
            usage: parseUsage(data.usage),
            model: String(data.model || opts.model),
            ...(typeof choice.message.reasoning_content === 'string'
              ? { reasoningContent: choice.message.reasoning_content }
              : {}),
            ...(isRecord(choice.message.extra_content)
              ? { extraContent: choice.message.extra_content }
              : {}),
          }
        } catch (e) {
          if (e instanceof SoulError) throw e
          const name = (e as Error)?.name
          if (name === 'AbortError' || name === 'TimeoutError') {
            throw new SoulError('timeout', 'LLM request timed out or aborted')
          }
          lastErr = new SoulError('unavailable', `LLM fetch failed: ${(e as Error)?.message ?? String(e)}`)
          if (attempt < maxRetries) {
            await delay(400 * (attempt + 1))
            continue
          }
          throw lastErr
        }
      }
      throw lastErr
    },
  }
}
