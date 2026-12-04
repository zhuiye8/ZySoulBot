import type { ChatModel, ChatResponse, SoulStore, TokenUsage } from '../../shared/ports.ts'
import { BudgetDeferredError, type BudgetGuard } from '../governance/budget.ts'

export interface PriceTable {
  inputPerMillionCny: number
  cachedPerMillionCny: number
  outputPerMillionCny: number
}

export const DEFAULT_PRICE_TABLE: PriceTable = {
  inputPerMillionCny: 1.0,
  cachedPerMillionCny: 0.2,
  outputPerMillionCny: 2.0,
}

export function estimateCostCny(u: TokenUsage, price: PriceTable = DEFAULT_PRICE_TABLE): number {
  const uncached = Math.max(0, u.inputTokens - u.cachedTokens)
  const cost =
    (uncached / 1_000_000) * price.inputPerMillionCny +
    (u.cachedTokens / 1_000_000) * price.cachedPerMillionCny +
    (u.outputTokens / 1_000_000) * price.outputPerMillionCny
  return Number(cost.toFixed(6))
}

export function recordUsage(store: SoulStore, scene: string, res: Pick<ChatResponse, 'model' | 'usage'>, price?: PriceTable): void {
  const { inputTokens, cachedTokens, outputTokens, reasoningTokens } = res.usage
  store.recordTokens({
    scene, model: res.model, inputTokens, cachedTokens, outputTokens, reasoningTokens,
    estCostCny: estimateCostCny(res.usage, price),
  })
}

// 辅助判断均使用同一双消息协议，先记账，再由调用方按自身规则解析或回退。
export async function completePrompt(model: ChatModel, store: SoulStore, prompt: {
  scene: string
  system: string
  user: string
  temperature: number
  maxTokens?: number
  signal?: AbortSignal
  priceTable?: PriceTable
  budgetGuard?: BudgetGuard
}): Promise<string> {
  const budget = prompt.budgetGuard?.()
  if (budget && !budget.allowed) throw new BudgetDeferredError(budget)
  const res = await model.complete({
    messages: [
      { role: 'system', content: prompt.system },
      { role: 'user', content: prompt.user },
    ],
    reasoningEffort: 'low',
    temperature: prompt.temperature,
    maxTokens: prompt.maxTokens,
    signal: prompt.signal,
  })
  recordUsage(store, prompt.scene, res, prompt.priceTable)
  return res.content
}

// 区分未提取到 JSON、Schema 不匹配与语法错误，交由各场景沿用自己的回退和追踪策略。
export function parsePromptObject<T>(content: string, schema: { safeParse(value: unknown): T }): T | null {
  const match = content.match(/\{[\s\S]*\}/)
  return match ? schema.safeParse(JSON.parse(match[0])) : null
}
