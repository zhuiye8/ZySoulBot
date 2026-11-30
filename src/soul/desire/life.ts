// 统一生活决策引擎：动机池（0 token）→ 状态连续骰子（含精力/睡眠债/时段/驱力/冷却/忙碌）→ 一次生活抉择。
// 同步提供：活动开场思绪、自然主动措辞（带残句拦截）、概率日记触发与每日反思。
import { z } from 'zod'
import type {
  ActivityDef,
  BodyState,
  ChatModel,
  DesireRecord,
  ScheduleRecord,
  SoulStore,
} from '../../shared/ports.ts'
import { nowLocal, timeHHMM, todayLocal } from '../../shared/time.ts'
import { timeSlotOf } from '../body/engine.ts'
import { MemoryEngine } from '../memory/engine.ts'
import type { PersonaPack } from '../persona/pack.ts'
import { estimateCostCny } from '../agent/loop.ts'
import type { PriceTable } from '../agent/loop.ts'

export interface LifeMotive {
  kind: 'promise' | 'missing' | 'social_desire' | 'clear_air' | 'make_amends'
  userId: string
  fact: string
  weight: number
  ref?: string
}

export interface RollFactors {
  base: number
  drive: number
  energy: number
  time: number
  motive: number
  cooldown: number
  busy: number
}

export interface LifeRollResult {
  p: number
  factors: RollFactors
  hit: boolean
}

export type LifeChoice =
  | { kind: 'nothing' }
  | { kind: 'stay' }
  | { kind: 'activity'; activityId: string }
  | { kind: 'speak'; userId: string; motive: LifeMotive }
  | { kind: 'pursue_desire'; desireId: string }

export function looksTruncated(text: string): boolean {
  const t = text.trim()
  if (!t) return true
  if (/[。！？…!?~」』"')）]$/.test(t)) return false
  if (/[，,、；;：:]$/.test(t)) return true
  if (/[对把被给跟和与在从向往为以之其而但如果虽然因为所这那哪怎什]$/.test(t)) return true
  return false
}

const NIGHT_BOUND_DESIRE_RE = /(深夜|半夜|今晚|这么晚|夜里醒着|还不睡|没睡)/

const SLOT_LABEL: Record<string, string> = {
  morning: '上午',
  noon: '中午',
  afternoon: '下午',
  evening: '晚上',
  night: '深夜',
}

// ── 1) 纯代码收集社交动机（0 token，纯事实描述）────────────────────────
export function collectSocialMotives(opts: {
  now: Date
  promises: ScheduleRecord[]
  people: Array<{
    userId: string
    name: string
    lastAtMs?: number
    lastText?: string
    lastRole?: 'user' | 'assistant' | 'summary'
    unansweredCount?: number
    lastMsgAtMs?: number
    stage?: string
    turns?: number
    disengagement?: number
    tensions?: Array<{
      id?: string
      source?: 'user' | 'self'
      text: string
      severity: number
      clearAirAsked?: boolean
      createdAt: string
    }>
  }>
  socialDesires: DesireRecord[]
}): LifeMotive[] {
  const out: LifeMotive[] = []
  const byId = new Map(opts.people.map((p) => [p.userId, p]))
  const nameOf = new Map(opts.people.map((p) => [p.userId, p.name]))
  const idByName = new Map(opts.people.map((p) => [p.name, p.userId]))

  const isHostile = (uid: string): boolean => byId.get(uid)?.stage === 'hostile'
  const isUnansweredBlocked = (uid: string): boolean => {
    const person = byId.get(uid)
    if (!person || person.lastRole !== 'assistant') return false
    // 已经连发 >=2 条对方未回 → 严格暂停主动打扰，直到对方回复
    if ((person.unansweredCount ?? 1) >= 2) return true
    // 已发 1 条未回 → 至少间隔 18 小时才允许再轻问一句
    if (person.lastMsgAtMs !== undefined) {
      const gapH = (opts.now.getTime() - person.lastMsgAtMs) / 3_600_000
      if (gapH < 18) return true
    }
    return false
  }

  for (const pr of opts.promises) {
    if (isHostile(pr.userId)) continue
    out.push({
      kind: 'promise',
      userId: pr.userId,
      fact: `你和${nameOf.get(pr.userId) ?? '他'}定过的事：「${pr.text}」，时间差不多到了`,
      weight: 0.78,
      ref: pr.id,
    })
  }

  for (const p of opts.people) {
    // v2.1 反向愧疚弥补动机（即使关系未冷，做错了事也想主动补救）
    const selfTension = p.tensions?.find((t) => t.source === 'self')
    if (selfTension && p.stage !== 'hostile') {
      out.push({
        kind: 'make_amends',
        userId: p.userId,
        fact: `你之前有件事对${p.name}过意不去：「${selfTension.text}」，心里一直惦记着想弥补一下`,
        weight: 0.62,
        ref: selfTension.id,
      })
    }

    if (p.stage === 'hostile') continue
    const userTensions = (p.tensions ?? []).filter((t) => t.source !== 'self')
    const topTension = userTensions.slice().sort((a, b) => b.severity - a.severity)[0]
    const strained = p.stage === 'distant' || (topTension !== undefined && topTension.severity >= 0.4)

    if (strained) {
      // 关系冷淡/带心结时不寒暄；仅在未深度情感抽离（disengagement <= 0.6）、原本相处较深、
      // 且该心结未破冰过（!clearAirAsked）时，在 6~72 小时窗口内最多产生 1 次 clear_air 动机。
      if (topTension && !topTension.clearAirAsked && (p.disengagement ?? 0) <= 0.6 && (p.turns ?? 0) >= 25) {
        const at = Date.parse(topTension.createdAt.replace(' ', 'T'))
        const ageH = Number.isFinite(at) ? (opts.now.getTime() - at) / 3_600_000 : 0
        if (ageH >= 6 && ageH <= 72) {
          out.push({
            kind: 'clear_air',
            userId: p.userId,
            fact: `你和${p.name}之间还有个没说开的疙瘩（「${topTension.text}」），心里一直有点放不下`,
            weight: 0.48,
            ref: topTension.id,
          })
        }
      }
      continue
    }

    if (p.lastAtMs === undefined) continue
    if (isUnansweredBlocked(p.userId)) continue
    const hours = (opts.now.getTime() - p.lastAtMs) / 3_600_000
    if (hours < 6) continue
    const span = hours >= 48 ? `${Math.floor(hours / 24)} 天` : `${Math.round(hours)} 小时`
    out.push({
      kind: 'missing',
      userId: p.userId,
      fact: `你和${p.name}上次说话是 ${span} 前${p.lastText ? `，最后提到「${p.lastText.slice(0, 24)}」` : ''}`,
      weight: Math.min(0.65, 0.3 + hours / 72),
    })
  }

  const nowHour = opts.now.getHours()
  const isNightNow = nowHour >= 22 || nowHour < 6
  for (const d of opts.socialDesires) {
    let target = d.aboutUser
    if (!target) {
      for (const [nm, uid] of idByName) {
        if (nm.length >= 2 && nm !== uid && d.want.includes(nm)) {
          target = uid
          break
        }
      }
    }
    if (!target || isHostile(target) || isUnansweredBlocked(target)) continue
    const createdMs = Date.parse(d.createdAt.replace(' ', 'T'))
    const ageH = Number.isFinite(createdMs) ? Math.max(0, (opts.now.getTime() - createdMs) / 3_600_000) : 0
    // 拦截过期的深夜场景型念头（例如凌晨种下“对方深夜醒着干嘛”，白天 16:48 绝不拿出来问“你那边现在是深夜吧”）
    if (ageH >= 4 && !isNightNow && NIGHT_BOUND_DESIRE_RE.test(d.want)) continue
    const ageLabel = ageH >= 24
      ? `${Math.floor(ageH / 24)} 天前`
      : ageH >= 1
        ? `${Math.round(ageH)} 小时前`
        : '刚才'
    out.push({
      kind: 'social_desire',
      userId: target,
      fact: `你心里有件事想跟${nameOf.get(target) ?? '他'}说（${ageLabel}、${d.createdAt.slice(5, 16)} 冒出的念头）：「${d.want}」`,
      weight: Math.min(0.75, 0.4 + d.strength * 0.35),
      ref: d.id,
    })
  }

  return out.sort((a, b) => b.weight - a.weight)
}

// ── 2) 状态连续骰子（纯代码可审计，含真实精力因子）─────────────────────
function timeFactor(now: Date): number {
  const h = now.getHours()
  if (h >= 2 && h < 6) return 0.2
  if (h >= 6 && h < 9) return 0.8
  if (h >= 9 && h < 12) return 1.1
  if (h >= 12 && h < 14) return 0.8
  if (h >= 14 && h < 18) return 1.15
  if (h >= 18 && h < 22) return 1.0
  return 0.45
}

function driveFactor(state: BodyState): number {
  const dev = (k: string, base: number): number => Math.max(0, (state.drives[k] ?? base) - base)
  const push = dev('companionship', 0.5) * 1.2 + dev('curiosity', 0.78) + dev('creative', 0.72)
  return Math.max(0.35, Math.min(1.6, 0.65 + push))
}

function energyFactor(state: BodyState): number {
  // 精力低或睡眠债高 → 真实压低主动活性，让她歇着
  const fatigue = Math.max(0, state.sleepDebt - 0.3) * 0.8
  const raw = 0.25 + state.energy * 0.95 - fatigue
  return Math.max(0.15, Math.min(1.15, raw))
}

function motiveFactor(motives: LifeMotive[], desireCount: number): number {
  const top = motives.length ? Math.max(...motives.map((m) => m.weight)) : 0
  const desireBoost = Math.min(0.3, desireCount * 0.1)
  if (motives.length === 0 && desireCount === 0) return 0.35
  return Math.min(1.6, 0.5 + top + desireBoost)
}

function cooldownFactor(lastActMs: number | undefined, now: Date): number {
  if (!lastActMs) return 1
  const min = (now.getTime() - lastActMs) / 60_000
  if (min < 20) return 0.25
  if (min < 60) return 0.6
  if (min < 180) return 0.85
  return 1
}

export function lifeRoll(opts: {
  state: BodyState
  motives: LifeMotive[]
  actionableDesireCount: number
  now: Date
  lastActMs?: number
  random?: () => number
}): LifeRollResult {
  const busy = Boolean(opts.state.activity && Date.parse(opts.state.activity.endsAt) > opts.now.getTime())
  const factors: RollFactors = {
    base: 0.08,
    drive: Number(driveFactor(opts.state).toFixed(2)),
    energy: Number(energyFactor(opts.state).toFixed(2)),
    time: Number(timeFactor(opts.now).toFixed(2)),
    motive: Number(motiveFactor(opts.motives, opts.actionableDesireCount).toFixed(2)),
    cooldown: Number(cooldownFactor(opts.lastActMs, opts.now).toFixed(2)),
    busy: busy ? 0.22 : 1,
  }
  const raw = factors.base * factors.drive * factors.energy * factors.time * factors.motive * factors.cooldown * factors.busy
  const p = Number(Math.max(0, Math.min(0.42, raw)).toFixed(3))
  const hit = (opts.random ?? Math.random)() < p
  return { p, factors, hit }
}

// ── 3) 人设包活动筛选与时长浮动 ────────────────────────────────────────
export function activitiesForSlot(activities: ActivityDef[], now: Date): ActivityDef[] {
  const slot = timeSlotOf(now)
  return activities.filter((a) => a.times.length === 0 || a.times.includes(slot))
}

export function pickActivityDuration(def: ActivityDef, state: BodyState, random = Math.random): number {
  const [lo, hi] = def.durationMin
  const bias = Math.max(0, Math.min(1, state.energy * 0.7 + (state.drives.curiosity ?? 0.7) * 0.3))
  const t = bias * 0.65 + random() * 0.35
  return Math.round(lo + (hi - lo) * t)
}

// ── 4) 一次生活抉择（严格硬校验所有 ID）─────────────────────────────────
const LifeDecisionSchema = z.object({
  do: z.enum(['nothing', 'stay', 'activity', 'speak', 'pursue_desire']),
  id: z.string().optional(),
  userId: z.string().optional(),
})

export async function decideLifeAction(
  deps: { model: ChatModel; store: SoulStore; persona: PersonaPack; priceTable?: PriceTable },
  inp: {
    traceId: string
    now: Date
    bodyFacts: string
    currentActivity: BodyState['activity']
    candidateActivities: Array<{ id: string; label: string; place: string; minutes: number }>
    motives: LifeMotive[]
    actionableDesires: DesireRecord[]
  },
  signal?: AbortSignal,
): Promise<LifeChoice> {
  const system = `你就是${deps.persona.name}。${deps.persona.summary || deps.persona.identity.slice(0, 120)}
现在是 ${timeHHMM(inp.now)}。下面是你此刻的状态、可以做的日常活动、心里的事和想做的念头。
想做什么由你自己决定，什么都不做（nothing）完全正常。只输出严格 JSON，不要其他文字。`

  const actLines = inp.candidateActivities
    .map((a) => `- [${a.id}] ${a.label}（${a.place}，约 ${a.minutes} 分钟）`)
    .join('\n')
  const motiveLines = inp.motives
    .map((m) => `- [对象=${m.userId}] ${m.fact}`)
    .join('\n')
  const desireLines = inp.actionableDesires
    .map((d) => `- [${d.id}] (${d.exitKind}) ${d.want}（起因：${d.why}）`)
    .join('\n')

  const curActLine = inp.currentActivity
    ? `你正在做：${inp.currentActivity.label}${inp.currentActivity.thinking ? `（心里在想：${inp.currentActivity.thinking}）` : ''}。\n\n`
    : ''

  const user = `${curActLine}此刻状态：\n${inp.bodyFacts}

这个时候能做的日常事：
${actLines || '（无）'}

心里惦记着的人和事：
${motiveLines || '（没什么特别惦记的）'}

心里一直想做的念头（体验/创作/造本领）：
${desireLines || '（暂时没有）'}

选一种输出 JSON：
${inp.currentActivity ? '- 接着做手上这件事 → {"do":"stay"}\n' : ''}- 什么都不做 → {"do":"nothing"}
- 去做上面一件日常事 → {"do":"activity","id":"编号"}
- 找上面某个人说点什么 → {"do":"speak","userId":"对象ID"}
- 现在就去推进心里那个念头 → {"do":"pursue_desire","id":"念头编号"}`

  try {
    const res = await deps.model.complete({
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      reasoningEffort: 'low',
      temperature: 0.7,
      signal,
    })
    deps.store.recordTokens({
      scene: 'life',
      model: res.model,
      inputTokens: res.usage.inputTokens,
      cachedTokens: res.usage.cachedTokens,
      outputTokens: res.usage.outputTokens,
      reasoningTokens: res.usage.reasoningTokens,
      estCostCny: estimateCostCny(res.usage, deps.priceTable),
    })
    const m = res.content.match(/\{[\s\S]*\}/)
    if (!m) return { kind: 'nothing' }
    const parsed = LifeDecisionSchema.safeParse(JSON.parse(m[0]))
    if (!parsed.success) return { kind: 'nothing' }

    const d = parsed.data
    if (d.do === 'stay' && inp.currentActivity) return { kind: 'stay' }
    if (d.do === 'activity' && d.id && inp.candidateActivities.some((a) => a.id === d.id)) {
      return { kind: 'activity', activityId: d.id }
    }
    if (d.do === 'pursue_desire' && d.id && inp.actionableDesires.some((x) => x.id === d.id)) {
      return { kind: 'pursue_desire', desireId: d.id }
    }
    if (d.do === 'speak' && d.userId) {
      const hit = inp.motives.find((x) => x.userId === d.userId)
      if (hit) return { kind: 'speak', userId: hit.userId, motive: hit }
    }
    return { kind: 'nothing' }
  } catch (e) {
    deps.store.logTrace({
      traceId: inp.traceId,
      event: 'life_decide_error',
      level: 'warn',
      data: { error: (e as Error).message.slice(0, 160) },
    })
    return { kind: 'nothing' }
  }
}

// 剥离活动思绪里偶发混入的括号舞台动作旁白，如「（指尖悬在半空）原来如此」→「原来如此」
export function stripStageDirections(text: string): string {
  return text
    .replace(/^[（(][^）)]{1,32}[）)]\s*/u, '')
    .replace(/\s*[（(][^）)]{1,24}[）)]\s*/gu, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

// ── 5) 活动思绪 & 自然主动措辞 ───────────────────────────────────────
export async function composeActivityThinking(
  deps: { model: ChatModel; store: SoulStore; persona: PersonaPack; priceTable?: PriceTable },
  inp: { def: ActivityDef; bodyFacts: string },
  signal?: AbortSignal,
): Promise<string> {
  try {
    const res = await deps.model.complete({
      messages: [
        {
          role: 'system',
          content: `你就是${deps.persona.name}。${deps.persona.identity.slice(0, 800)}
你正在${inp.def.place}，${inp.def.label}。这是一个人的时候，没人看着你。
只用一句话写出你心里此刻冒出来的念头（≤60字）：直接写心声，不要用括号写动作旁白，也不要套用「A和B不是一回事」这类抽象哲理句。`,
        },
        { role: 'user', content: `此刻状态：\n${inp.bodyFacts}` },
      ],
      reasoningEffort: 'low',
      temperature: 0.85,
      signal,
    })
    deps.store.recordTokens({
      scene: 'life',
      model: res.model,
      inputTokens: res.usage.inputTokens,
      cachedTokens: res.usage.cachedTokens,
      outputTokens: res.usage.outputTokens,
      reasoningTokens: res.usage.reasoningTokens,
      estCostCny: estimateCostCny(res.usage, deps.priceTable),
    })
    const cleaned = stripStageDirections(res.content.trim().replace(/^["'「]|["'」]$/g, ''))
    return cleaned.slice(0, 100)
  } catch {
    return ''
  }
}

export async function composeOutreach(
  deps: { model: ChatModel; store: SoulStore; persona: PersonaPack; priceTable?: PriceTable },
  inp: { traceId: string; purpose: string; relationFacts: string; memoryFacts: string; bodyFacts: string; recentLife?: string; now?: Date },
  signal?: AbortSignal,
): Promise<string | null> {
  const now = inp.now ?? new Date()
  const slotLabel = SLOT_LABEL[timeSlotOf(now)] ?? ''
  const greetings = deps.persona.greeting.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean)
  const anchor = greetings.length > 0 ? greetings[Math.floor(Math.random() * greetings.length)]! : ''
  const system = `你就是${deps.persona.name}。${deps.persona.identity.slice(0, 1000)}
现在时间是 ${nowLocal(now)}（${slotLabel}）。你想主动给对方发一条 QQ 消息（不是回复，是你先开口）。
要点：
- 分清「现在是${slotLabel} ${timeHHMM(now)}」和「以前聊天时的时间」，不要把半夜的旧话题说成此刻是深夜。
- 如果只是好久没聊，优先顺手分享一件你最近刚做过的小事或刚看到的东西来自然搭话，不要干巴巴重复上次没聊完的旧问题。
- 口语简短轻快（1–2 句），不用破折号「——」，不用「我这边……所以今天想再问问你」这类书面回访腔。`
  const user = [
    `现在时间：${nowLocal(now)}（${slotLabel}）`,
    `缘由：${inp.purpose}`,
    ...(inp.recentLife?.trim() ? [`你最近刚做过的事（可以顺手聊起）：\n${inp.recentLife.trim()}`] : []),
    `关于眼前人：\n${inp.relationFacts}`,
    ...(inp.memoryFacts ? [`记得的相关事：\n${inp.memoryFacts}`] : []),
    `此刻状态：\n${inp.bodyFacts}`,
    ...(anchor ? [`平时开口的语气参考（别照抄）：${anchor}`] : []),
  ].join('\n\n')

  try {
    const res = await deps.model.complete({
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      reasoningEffort: 'low',
      temperature: 0.8,
      signal,
    })
    deps.store.recordTokens({
      scene: 'outreach',
      model: res.model,
      inputTokens: res.usage.inputTokens,
      cachedTokens: res.usage.cachedTokens,
      outputTokens: res.usage.outputTokens,
      reasoningTokens: res.usage.reasoningTokens,
      estCostCny: estimateCostCny(res.usage, deps.priceTable),
    })
    const text = res.content.trim()
    if (!text || looksTruncated(text)) return null
    return text
  } catch (e) {
    deps.store.logTrace({
      traceId: inp.traceId,
      event: 'outreach_compose_error',
      level: 'warn',
      data: { error: (e as Error).message.slice(0, 160) },
    })
    return null
  }
}

// ── 6) 概率日记权重 & 每日反思 ─────────────────────────────────────────
export function diaryProbability(now: Date): number {
  const h = now.getHours()
  if (h >= 23 || h < 4) return 0.09
  if (h >= 20) return 0.025
  return 0.004
}

export function shouldConsiderDiary(now: Date, random = Math.random): boolean {
  return random() < diaryProbability(now)
}

const ReflectSchema = z.object({
  insights: z.array(z.string().min(4).max(120)).max(2).default([]),
})

export async function reflectOnToday(
  deps: { model: ChatModel; store: SoulStore; persona: PersonaPack; priceTable?: PriceTable },
  opts: { traceId: string; now?: Date; signal?: AbortSignal },
): Promise<number> {
  const now = opts.now ?? new Date()
  const day = todayLocal(now)
  const todays = deps.store.recentMemories(40).filter((m) => m.createdAt.startsWith(day) && m.kind !== 'insight')
  if (todays.length < 2) return 0

  try {
    const res = await deps.model.complete({
      messages: [
        {
          role: 'system',
          content: `你是${deps.persona.name}。睡前安静回顾今天记下的事，提炼 0–2 条你真正想明白的小感悟（用第一人称，不是流水账总结；没什么悟出来就给空数组）。只输出 JSON：{"insights":["..."]}`,
        },
        { role: 'user', content: todays.map((m) => `- ${m.text}`).join('\n') },
      ],
      reasoningEffort: 'low',
      temperature: 0.6,
      signal: opts.signal,
    })
    deps.store.recordTokens({
      scene: 'reflect',
      model: res.model,
      inputTokens: res.usage.inputTokens,
      cachedTokens: res.usage.cachedTokens,
      outputTokens: res.usage.outputTokens,
      reasoningTokens: res.usage.reasoningTokens,
      estCostCny: estimateCostCny(res.usage, deps.priceTable),
    })
    const m = res.content.match(/\{[\s\S]*\}/)
    if (!m) return 0
    const parsed = ReflectSchema.safeParse(JSON.parse(m[0]))
    if (!parsed.success) return 0

    // P1-MEM-01：睡前反思统一走 MemoryEngine.remember，受 L2_internal tier 封顶（season）与 3-gram 去重保护
    const memory = new MemoryEngine(deps.store)
    let added = 0
    for (const text of parsed.data.insights) {
      const saved = memory.remember({
        kind: 'insight',
        text,
        about: [],
        sensitivity: 'open',
        tier: 'season',
        disclosable: 'when-asked',
        consented: false,
        source: 'life',
        provenance: 'L2_internal',
        threadKey: 'life',
        affect: null,
        createdAt: nowLocal(now),
      })
      if (saved) added += 1
    }
    if (added > 0) {
      deps.store.logTrace({ traceId: opts.traceId, event: 'reflect_done', level: 'info', data: { count: added, day } })
    }
    return added
  } catch (e) {
    deps.store.logTrace({
      traceId: opts.traceId,
      event: 'reflect_error',
      level: 'warn',
      data: { error: (e as Error).message.slice(0, 160) },
    })
    return 0
  }
}
