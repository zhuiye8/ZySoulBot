// 灵魂原生轻量 Agent Loop（手脑合一 + 静前动后保 Prefix Cache + 冻结工具定义与执行期能力掩码 + 步数耗尽受限收尾）。
import { createHash } from 'node:crypto'
import type {
  ChatMessage,
  ChatModel,
  ChatResponse,
  ImagePart,
  ReasoningEffort,
  SoulStore,
  StoredMessage,
  TokenUsage,
  ToolArtifact,
  ToolLayer,
  ToolRegistry,
  ToolRunContext,
} from '../../shared/ports.ts'

import { recordUsage } from './model.ts'
import type { PriceTable } from './model.ts'
import type { BudgetGuard } from '../governance/budget.ts'

export { completePrompt, DEFAULT_PRICE_TABLE, estimateCostCny } from './model.ts'
export type { PriceTable } from './model.ts'

export type LoopStopReason = 'completed' | 'exhausted' | 'failed' | 'cancelled' | 'budget_deferred'

export interface AgentLoopInput {
  traceId: string
  scene: string
  staticSystemPrompt: string
  history: StoredMessage[]
  dynamicFacts: string
  userText: string
  images?: ImagePart[]
  isGroup: boolean
  /** 发给模型的冻结工具定义层（跨场景一致以保 Prefix Cache） */
  toolLayers: ToolLayer[]
  /** P1-CACHE-01 & P2-LOOP-01：当轮实际允许执行的工具层集合（默认等于 toolLayers） */
  allowedLayers?: ToolLayer[]
  reasoningEffort: ReasoningEffort
  temperature?: number
  maxSteps?: number
  maxToolOutputChars?: number
  toolCtx: ToolRunContext
  signal?: AbortSignal
  budgetGuard?: BudgetGuard
}

export interface AgentLoopResult {
  reply: string
  toolSummaries: string[]
  artifacts: ToolArtifact[]
  steps: number
  totalUsage: TokenUsage
  finishReason: string
  stopReason: LoopStopReason
  toolsHash: string
}

function parseHistoryTimeMs(createdAt: string): number {
  if (!createdAt) return Number.NaN
  return Date.parse(createdAt.includes('T') ? createdAt : createdAt.replace(' ', 'T'))
}

export function formatHistoryTimeGap(gapMs: number): string | null {
  const hours = gapMs / 3_600_000
  if (!Number.isFinite(hours) || hours < 6) return null
  if (hours >= 24) return `[隔了${Math.floor(hours / 24)}天]`
  return `[隔了${Math.floor(hours)}小时]`
}

// 将历史消息渲染为稳定的前缀序列（绝不把大段工具原始返回放进历史）。
// 相邻历史消息跨度 ≥ 6 小时时插入由已存 createdAt 确定性计算的时间标记，绝不破坏 Prefix Cache。
export function buildHistoryMessages(history: StoredMessage[], isGroup: boolean): ChatMessage[] {
  const out: ChatMessage[] = []
  let prevTimeMs = Number.NaN
  for (const m of history) {
    if (m.role === 'summary') {
      out.push({ role: 'user', content: `[早先对话梗概] ${m.content}` })
      prevTimeMs = Number.NaN
      continue
    }
    const curTimeMs = parseHistoryTimeMs(m.createdAt)
    if (Number.isFinite(prevTimeMs) && Number.isFinite(curTimeMs)) {
      const marker = formatHistoryTimeGap(curTimeMs - prevTimeMs)
      if (marker) out.push({ role: 'user', content: marker })
    }
    if (Number.isFinite(curTimeMs)) prevTimeMs = curTimeMs
    if (m.role === 'user') {
      const text = isGroup && m.userName ? `${m.userName}: ${m.content}` : m.content
      out.push({ role: 'user', content: text })
      continue
    }
    const text = m.toolSummary ? `[${m.toolSummary}]\n${m.content}` : m.content
    out.push({ role: 'assistant', content: text })
  }
  return out
}

// 构建严格的“静前动后”三明治消息数组，保证 System + History 字节级命中 Prefix Cache。
export function buildSandwichMessages(opts: {
  staticSystemPrompt: string
  history: StoredMessage[]
  dynamicFacts: string
  userText: string
  images?: ImagePart[]
  isGroup: boolean
}): ChatMessage[] {
  const messages: ChatMessage[] = [
    { role: 'system', content: opts.staticSystemPrompt },
    ...buildHistoryMessages(opts.history, opts.isGroup),
  ]
  const tailParts: string[] = []
  if (opts.dynamicFacts.trim()) {
    tailParts.push(`[当下事实]\n${opts.dynamicFacts.trim()}\n[/当下事实]`)
  }
  tailParts.push(opts.userText)
  messages.push({
    role: 'user',
    content: tailParts.join('\n\n'),
    ...(opts.images?.length ? { images: opts.images } : {}),
  })
  return messages
}

export async function runAgentLoop(deps: {
  model: ChatModel
  tools: ToolRegistry
  store: SoulStore
  priceTable?: PriceTable
}, input: AgentLoopInput): Promise<AgentLoopResult> {
  const maxSteps = input.maxSteps ?? 4
  const maxToolChars = input.maxToolOutputChars ?? 2500
  const availableSpecs = deps.tools.list(input.toolLayers)
  const declaredNames = new Set(availableSpecs.map((s) => s.name))
  const execAllowedLayers = new Set(input.allowedLayers ?? input.toolLayers)
  const toolsHash = createHash('sha256').update(JSON.stringify(availableSpecs)).digest('hex').slice(0, 12)

  const workingMessages = buildSandwichMessages({
    staticSystemPrompt: input.staticSystemPrompt,
    history: input.history,
    dynamicFacts: input.dynamicFacts,
    userText: input.userText,
    images: input.images,
    isGroup: input.isGroup,
  })

  const totalUsage: TokenUsage = {
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
  }
  const toolSummaries: string[] = []
  const artifacts: ToolArtifact[] = []
  const completedCalls = new Map<string, number>()
  let steps = 0
  let finalReply = ''
  let lastFinish = 'stop'
  let stopReason: LoopStopReason = 'exhausted'
  const knownOutcomes: string[] = []

  const recordStepUsage = (res: { model: string; usage: TokenUsage }): void => {
    totalUsage.inputTokens += res.usage.inputTokens
    totalUsage.cachedTokens += res.usage.cachedTokens
    totalUsage.outputTokens += res.usage.outputTokens
    totalUsage.reasoningTokens += res.usage.reasoningTokens
    totalUsage.totalTokens += res.usage.totalTokens
    recordUsage(deps.store, input.scene, res, deps.priceTable)
  }

  while (steps < maxSteps) {
    if (input.signal?.aborted) {
      stopReason = 'cancelled'
      break
    }
    if (input.budgetGuard?.().allowed === false) {
      stopReason = 'budget_deferred'
      break
    }
    steps += 1
    let res: ChatResponse
    try {
      res = await deps.model.complete({
        messages: workingMessages,
        tools: availableSpecs.length > 0 ? availableSpecs : undefined,
        toolChoice: availableSpecs.length > 0 ? 'auto' : undefined,
        reasoningEffort: input.reasoningEffort,
        temperature: input.temperature ?? 0.75,
        signal: input.signal,
      })
    } catch (error) {
      if (!knownOutcomes.length || input.signal?.aborted) throw error
      stopReason = 'failed'
      deps.store.logTrace({ traceId: input.traceId, event: 'tool_followup_failed', level: 'warn', data: { error: String(error).slice(0, 160) } })
      break
    }
    lastFinish = res.finishReason
    recordStepUsage(res)

    if (res.finishReason === 'error' || res.finishReason === 'timeout') {
      stopReason = 'failed'
      finalReply = knownOutcomes.length ? '' : res.content.trim()
      break
    }

    if (res.toolCalls.length === 0) {
      finalReply = res.content.trim()
      stopReason = 'completed'
      break
    }

    // 工具调用步骤只活在 workingMessages 里，回合结束即抛弃，绝不污染长期历史
    workingMessages.push({
      role: 'assistant',
      content: res.content,
      toolCalls: res.toolCalls,
      ...(res.reasoningContent ? { reasoningContent: res.reasoningContent } : {}),
      ...(res.extraContent ? { extraContent: res.extraContent } : {}),
    })

    for (const tc of res.toolCalls) {
      const tool = deps.tools.get(tc.name)
      // P2-LOOP-01：分发前同时校验“是否在本次声明的工具列表中”与“是否在当前场景执行权限内”
      if (!tool || !declaredNames.has(tc.name)) {
        const msg = `未知或未声明的工具：${tc.name}`
        workingMessages.push({ role: 'tool', toolCallId: tc.id, content: msg })
        deps.store.logTrace({ traceId: input.traceId, event: 'tool_missing', level: 'warn', data: { name: tc.name } })
        continue
      }
      if (!execAllowedLayers.has(tool.layer)) {
        const msg = `工具「${tc.name}」在当前场景被能力策略限制，不可执行。`
        workingMessages.push({ role: 'tool', toolCallId: tc.id, content: msg })
        deps.store.logTrace({ traceId: input.traceId, event: 'tool_masked', level: 'warn', data: { name: tc.name, layer: tool.layer } })
        continue
      }
      let parsedArgs: unknown = {}
      try {
        parsedArgs = tc.arguments.trim() ? JSON.parse(tc.arguments) : {}
      } catch (e) {
        const errMsg = `工具参数 JSON 解析失败：${(e as Error).message}`
        workingMessages.push({ role: 'tool', toolCallId: tc.id, content: errMsg })
        deps.store.logTrace({ traceId: input.traceId, event: 'tool_bad_args', level: 'warn', data: { name: tc.name, error: errMsg } })
        continue
      }

      try {
        const ordinal = (completedCalls.get(tc.name) ?? 0) + 1
        const out = await tool.execute(parsedArgs, { ...input.toolCtx, toolOrdinal: ordinal })
        if (!out.isError) {
          completedCalls.set(tc.name, ordinal)
          if (out.artifact) artifacts.push(out.artifact)
        }
        const clipped = out.output.length > maxToolChars
          ? `${out.output.slice(0, maxToolChars)}\n…（已截断，原长 ${out.output.length} 字）`
          : out.output
        workingMessages.push({ role: 'tool', toolCallId: tc.id, content: clipped })
        if (out.foldSummary) toolSummaries.push(out.foldSummary.slice(0, 120))
        deps.store.logTrace({
          traceId: input.traceId,
          event: 'tool_called',
          level: out.isError ? 'warn' : 'info',
          data: { name: tc.name, chars: out.output.length, folded: out.foldSummary ?? null },
        })
        if (input.scene === 'chat' && out.chatReply) {
          knownOutcomes.push(out.chatReply.text)
          // Earlier steps may have results the user still needs to hear.
          if (out.chatReply.completesRequest && steps === 1 && res.toolCalls.length === 1) {
            finalReply = out.chatReply.text
            stopReason = 'completed'
          }
        }
      } catch (e) {
        const errText = `工具执行异常：${(e as Error).message}`
        workingMessages.push({ role: 'tool', toolCallId: tc.id, content: errText })
        deps.store.logTrace({
          traceId: input.traceId,
          event: 'tool_error',
          level: 'error',
          data: { name: tc.name, error: errText.slice(0, 200) },
        })
      }
    }
    if (stopReason === 'completed') break
  }

  // P1-LOOP-01：步数耗尽仍无文本收尾时，保留一次无工具受限收尾预算（保持 tools 数组不变以保前缀缓存）
  const needsWrap = stopReason === 'exhausted' && !finalReply && !input.signal?.aborted
  if (needsWrap && input.budgetGuard?.().allowed === false) stopReason = 'budget_deferred'
  if (needsWrap && stopReason === 'exhausted') {
    try {
      const wrapRes = await deps.model.complete({
        messages: [
          ...workingMessages,
          { role: 'user', content: '（工具步骤已用完，请直接用简短自然的话收尾答复，不要再调用工具。）' },
        ],
        tools: availableSpecs.length > 0 ? availableSpecs : undefined,
        toolChoice: availableSpecs.length > 0 ? 'none' : undefined,
        reasoningEffort: 'low',
        temperature: input.temperature ?? 0.7,
        signal: input.signal,
      })
      recordStepUsage(wrapRes)
      lastFinish = wrapRes.finishReason
      finalReply = wrapRes.content.trim()
    } catch {
      // 收尾失败保持 exhausted
    }
  }

  return {
    reply: stopReason === 'cancelled' || stopReason === 'budget_deferred' ? '' : finalReply || knownOutcomes.join('\n'),
    toolSummaries,
    artifacts,
    steps,
    totalUsage,
    finishReason: lastFinish,
    stopReason,
    toolsHash,
  }
}
