// 统一对话与自主回合管线（严格强类型，彻底消灭 as never）。
// 包含：极短寒暄跳过抽取门控 + 静前动后 Agent Loop + 工具结果折叠持久化 + 多合一 Zod 校验后处理。
import { invitesAnswer } from './questions.ts'
import { randomUUID } from 'node:crypto'
import { PartialTextDeliveryError } from '../../shared/errors.ts'
import { z } from 'zod'
import { EMOTION_KINDS } from '../../shared/ports.ts'
import type {
  AffectKind,
  ChatModel,
  Feel,
  ImagePart,
  ReasoningEffort,
  SoulStore,
  ToolArtifact,
  ToolLayer,
  ToolRegistry,
} from '../../shared/ports.ts'
import { dayPeriodZh, formatLocalClock, formatTimeSpan, nowLocal, systemClock } from '../../shared/time.ts'
import type { Clock } from '../../shared/time.ts'
import { pickRelevantWorldFacts, pickVoiceAnchors } from '../persona/pack.ts'
import type { PersonaPack } from '../persona/pack.ts'
import { detectIdentityBreak, fallbackInCharacterReply, isIdentityChallenge } from '../persona/identity-guard.ts'
import { BudgetDeferredError, type BudgetGuard } from '../governance/budget.ts'
import type { BodyEngine } from '../body/engine.ts'
import { intimacyTierOf, trigramJaccard } from '../memory/engine.ts'
import type { MemoryEngine } from '../memory/engine.ts'
import type { RelationEngine } from '../relation/engine.ts'
import { DesireEngine } from '../desire/engine.ts'
import { completePrompt, runAgentLoop } from '../agent/loop.ts'
import type { LoopStopReason, PriceTable } from '../agent/loop.ts'

// 极短无信息寒暄判据：命中白名单寒暄才跳过后处理 LLM 抽取，直接省掉 ~40% 辅助调用。
// P1-CONV-02：删除通用 `t.length <= 2` 跳过规则，确保“抱歉”“去死”“垃圾”等两字冒犯/道歉全部正常进入情绪与关系抽取！
const COLD_OR_HOSTILE_RE = /(滚|闭嘴|别吵|别烦|烦死|好烦|懒得|随便|呵呵|无语|走开|讨厌|烦不烦|真烦|傻逼|智障|废物|去死|垃圾|别发了|^哦+[。.~…\s]*$)/i
const PUSHBACK_RE = /(不对|错了|明明|大家都|难道不|你必须|听我的|肯定|就是这样|承认吧|别杠|你也同意|记错了|瞎说|装清高|凭什么)/
const EXPLICIT_CALL_RE = /(叫我|喊我|称呼我|我叫|名字是|改叫|可以叫)/
const TRIVIAL_RE = /^(嗯+|啊+|好+|行+|ok|好的|好呀|好哒|[你您]好[啊呀哇]?|嗨|哈[喽啰]|hello|hi|收到|谢谢|晚安|早安|在吗|在不在|哈哈+|嘿嘿+|笑死|确实|是的|没错|懂了|知道了|拜拜|再见|1|6+)[。！？!?~～…\s]*$/i
const ASKS_ACTIVITY_RE = /(?:在干[嘛吗啥]|干[嘛吗啥]呢|忙[吗嘛不]|在哪[儿里]?|最近(?:咋样|怎么样|忙啥|干嘛)|今天(?:干嘛|做了什么|过得))/
const GREETING_FULL_RE = /^(?:(?:[你您]好|哈[喽啰]|嗨+|嘿+|hello|hi|hey|yo|早上好|上午好|中午好|下午好|晚上好|早安|晚安|早[呀啊哇]?|在吗|在不在|在嘛|在么|在不|拜拜|再见)[呀啊哇呢哦啦嘛哈]*\s*)+$/i
const PARTICLE_STRIP_RE = /[\s，,。！？!?、；;：:"'「」『』（）()~～\-—…呀呢哦嗯啊啦嘛哈嘿]/g
const QUESTION_STRUCTURES: Array<{ tag: string; re: RegExp }> = [
  { tag: 'you_ne', re: /那?你呢[?？]*$/ },
  { tag: 'ni_where', re: /你(?:那边|那里|这里|现在)/ },
  { tag: 'ni_think', re: /你(?:觉得|认为|以为|喜欢|想)/ },
  { tag: 'ni_ma', re: /^你.+吗[?？]*$/ },
  { tag: 'polar_v', re: /(?:是不是|有没有|要不要|能不能|可不可以|会不会)/ },
  { tag: 'rhetorical', re: /(?:难道|岂不是|不是吗|对不对|对吧)/ },
  { tag: 'how_why', re: /(?:怎么|怎样|为什么|为啥|干嘛)/ },
]

export function isTrivialMessage(text: string): boolean {
  const t = text.trim()
  if (t.length === 0) return true
  if (COLD_OR_HOSTILE_RE.test(t)) return false
  return TRIVIAL_RE.test(t)
}

export function isBriefGreeting(text: string, botName = ''): boolean {
  const t = text.trim()
  if (!t || t.length > 12) return false
  if (COLD_OR_HOSTILE_RE.test(t) || PUSHBACK_RE.test(t) || EXPLICIT_CALL_RE.test(t)) return false
  const escapedBot = botName.trim()
    ? botName.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    : ''
  const withoutBot = escapedBot ? t.replace(new RegExp(escapedBot, 'gi'), ' ') : t
  const cleaned = withoutBot.replace(/[\s，,。！？!?~～…·、()（）「」]+/g, ' ').trim()
  if (!cleaned) return false
  return GREETING_FULL_RE.test(cleaned)
}

export function isCleanNickname(name?: string): boolean {
  const s = name?.trim() ?? ''
  if (!s || s.length > 8) return false
  if (!/^[\u4e00-\u9fa5A-Za-z0-9 ]+$/.test(s)) return false
  if (/[灬丶丿丨亅]/.test(s)) return false
  const letters = s.replace(/[^A-Za-z\u4e00-\u9fa5]/g, '')
  return letters.length >= 1 && letters.length <= 8
}

export function pickOpeningStyle(opts: {
  isFirstMeeting: boolean
  rawUserName?: string
  rng?: () => number
}): string {
  const styles: string[] = [
    '轻快应一声就好，简短自然不啰嗦',
    opts.isFirstMeeting
      ? '顺口好奇问一句对方是谁或找什么事'
      : '顺口问一句对方找什么事或最近怎么样',
    '顺着当下的时间点自然搭一句话',
  ]
  if (isCleanNickname(opts.rawUserName)) {
    styles.push('顺口接一下对方昵称自然搭话')
  }
  const roll = (opts.rng ?? Math.random)()
  const idx = Math.min(styles.length - 1, Math.max(0, Math.floor(roll * styles.length)))
  return styles[idx]!
}

function extractQuestionClause(text: string): string {
  const cleaned = text.replace(/「[^」]*」|“[^”]*”|‘[^’]*’|"[^"]*"/g, '').trim()
  const parts = cleaned.split(/[。！!\n]+/).map((s) => s.trim()).filter(Boolean)
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]!
    if (invitesAnswer(part)) return part
  }
  return cleaned
}

function areSameStructureQuestions(a: string, b: string): boolean {
  if (!invitesAnswer(a) || !invitesAnswer(b)) return false
  const qa = extractQuestionClause(a)
  const qb = extractQuestionClause(b)
  if (trigramJaccard(qa, qb) >= 0.4) return true
  for (const { re } of QUESTION_STRUCTURES) {
    if (re.test(qa) && re.test(qb)) return true
  }
  return false
}

export function detectSelfRepetition(recentAssistantReplies: readonly string[]): string | null {
  const window = recentAssistantReplies.slice(-3)
  if (window.length < 2) return null
  const prev = window[window.length - 2]!.trim()
  const last = window[window.length - 1]!.trim()
  const prevCore = prev.replace(PARTICLE_STRIP_RE, '')
  const lastCore = last.replace(PARTICLE_STRIP_RE, '')
  if (prevCore.length >= 5 && lastCore.length >= 5 && trigramJaccard(prev, last) > 0.6) {
    return '你刚才两句说法太像了，这轮换个说法和句式自然接话。'
  }
  if (areSameStructureQuestions(prev, last)) {
    return '你刚才连续两轮用了差不多结构的反问，这轮换个说法，不必沿用刚才的问法。'
  }
  return null
}

function hashString(text: string): number {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

const ExtractedFactSchema = z.object({
  kind: z.enum(['fact', 'preference', 'promise', 'milestone', 'address']).default('fact'),
  text: z.string().min(1).max(80),
  tier: z.enum(['fleeting', 'season', 'lasting', 'permanent']).default('season'),
  sensitivity: z.enum(['open', 'personal', 'private', 'critical']).default('personal'),
  disclosable: z.enum(['volunteer', 'when-asked', 'secretive']).default('when-asked'),
  call: z.string().max(16).optional(),
})

const UnifiedExtractSchema = z.object({
  // P0-5：首字段前置极简语用推理槽，先判字面情感与真实意图是否背离（防反讽/敷衍道歉误判为 repair）
  pragmaticNote: z.string().max(60).default(''),
  facts: z.array(ExtractedFactSchema).max(3).default([]),
  affect: z.object({
    kind: z.enum(EMOTION_KINDS).default('neutral'),
    intensity: z.number().min(0).max(1).default(0.35),
  }).default({ kind: 'neutral', intensity: 0.35 }),
  happened: z.string().max(80).default(''),
  relationFeel: z.enum(['better+', 'better++', 'worse+', 'worse++', 'repair', 'same', 'unclear']).default('same'),
  tensionNote: z.string().max(90).default(''),
  selfMistake: z.string().max(70).default(''),
  signalKind: z.string().max(32).default('chat'),
  desireHint: z.string().max(100).default(''),
})

export type UnifiedExtract = z.infer<typeof UnifiedExtractSchema>

// v2.1 & P1-CONV-01 隐藏独白扫描器：严格维护 <inner> 嵌套深度，任何未闭合（如截断产生）的 <inner> 内容直接丢弃，绝不外泄！
export function stripInnerMonologue(raw: string): { reply: string; inner: string; hadInner: boolean } {
  const tagRe = /<(\/?)inner>/gi
  const publicParts: string[] = []
  const innerParts: string[] = []
  let depth = 0
  let lastIdx = 0
  let hadInner = false

  for (const m of raw.matchAll(tagRe)) {
    const idx = m.index ?? 0
    const chunk = raw.slice(lastIdx, idx)
    if (chunk) {
      if (depth > 0) innerParts.push(chunk)
      else publicParts.push(chunk)
    }
    const isClose = m[1] === '/'
    if (!isClose) {
      depth += 1
      hadInner = true
    } else if (depth > 0) {
      depth -= 1
    }
    lastIdx = idx + m[0].length
  }

  const tail = raw.slice(lastIdx)
  if (tail) {
    if (depth > 0) innerParts.push(tail)
    else publicParts.push(tail)
  }

  return {
    reply: publicParts.join('').trim(),
    inner: innerParts.map((s) => s.trim()).filter(Boolean).join('\n'),
    hadInner,
  }
}

const UNIFIED_EXTRACT_SYSTEM = `你是角色自己的记忆与内心整理器，从刚结束的一轮对话里一次抽出以下字段，用她的第一人称视角，直接输出紧凑合法 JSON（不要解释、不要长篇思考、不要 Markdown 代码块）。

严格按以下 JSON 结构与精确字段名输出：
{
  "pragmaticNote": "≤25字语用判断，先判字面与真实意图是否背离（敷衍反讽绝不标 repair）",
  "facts": [
    {
      "kind": "fact | preference | promise | milestone | address",
      "text": "≤60字，关于对方的事实/偏好/约定/称呼（必填字段名为 text，不是 content）",
      "tier": "fleeting | season | lasting | permanent",
      "sensitivity": "open | personal | private | critical",
      "disclosable": "volunteer | when-asked | secretive",
      "call": "仅当对方明确要求改称呼时填新称呼，否则省略"
    }
  ],
  "affect": { "kind": "praised|affection|curiosity|humor|annoyed|hurt|rejected|conflict|sadness|uneasy|guilty|boredom|neutral", "intensity": 0.4 },
  "happened": "",
  "eventEvidence": null,
  "relationFeel": "better+ | better++ | worse+ | worse++ | repair | same | unclear",
  "tensionNote": "仅 worse+/worse++ 时记带原话摘录的起因，否则空串",
  "selfMistake": "仅她自己说错话/记错事/违约时记一句，否则空串",
  "signalKind": "chat",
  "desireHint": "勾起想查/想学/想做的新念头，没有留空串"
}

要点：
- facts 最多 2 条，只写对方实际说过的事实，不把一次提问推断成兴趣，也不把临时近况记成长期习惯；不记她自己说过的话。对方明确告知自己的名字或希望被怎样称呼时，写一条 kind="address"，call 原样填写对方本轮给出的称呼。
- 对方评价刚才的口气，或猜测你是谁，只说明这句话是他此刻的看法。对方明确提出今后的表达偏好时，按 preference 记录。同轮告知的姓名等其他事实照常保留。
- happened 默认空串，eventEvidence 默认 null。只有双方做成一件具体的事（shared_event）、定下约定（agreement）、对方分享重要里程碑（milestone），或发生决裂、和好等关系转折（relationship）时，才在 happened 用 ≤40 字记下事件，同时填 eventEvidence 为 {"kind":"上述对应的英文类别","quote":"从对方本轮话中原样摘录能证明该事件的片段"}。问候、自我介绍、催继续、点评措辞、讨论她的身份，都只留在聊天上下文。
- 如实反映负面感受，不替对方找借口；敷衍阴阳怪气严禁标 repair。`

const FACT_KINDS = new Set(['fact', 'preference', 'promise', 'milestone', 'address'])
const TIERS = new Set(['fleeting', 'season', 'lasting', 'permanent'])
const SENSITIVITIES = new Set(['open', 'personal', 'private', 'critical'])
const DISCLOSABLES = new Set(['volunteer', 'when-asked', 'secretive'])
const AFFECT_SET = new Set<string>(EMOTION_KINDS)
const FEEL_SET = new Set(['better+', 'better++', 'worse+', 'worse++', 'repair', 'same', 'unclear'])
const EVENT_KINDS = new Set(['shared_event', 'agreement', 'milestone', 'relationship'])

// 字段级容错归一：防止模型偶发把 text 写成 content、把 kind 写成 plan/other 或轻微超长导致整轮抽取被 Zod 全部丢弃
export function normalizeRawExtraction(raw: unknown, userText = ''): Record<string, unknown> {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '')

  const rawFacts = Array.isArray(obj.facts) ? obj.facts : []
  const facts: Array<Record<string, unknown>> = []
  for (const item of rawFacts.slice(0, 3)) {
    if (!item || typeof item !== 'object') continue
    const f = item as Record<string, unknown>
    const rawCall = str(f.call ?? f.callName ?? f.nickname ?? f.name, 16)
    const rawKind = str(f.kind ?? f.type, 24).toLowerCase()
    let kind = FACT_KINDS.has(rawKind) ? rawKind : 'fact'
    if (kind === 'fact') {
      if (rawCall || rawKind === 'name' || rawKind === 'nickname' || rawKind === 'call') kind = 'address'
      else if (rawKind === 'plan' || rawKind === 'schedule' || rawKind === 'appointment') kind = 'promise'
      else if (rawKind === 'like' || rawKind === 'hobby' || rawKind === 'habit') kind = 'preference'
    }
    const rawText = str(f.text ?? f.content ?? f.fact ?? f.summary ?? f.description ?? f.value, 80)
      || (rawCall ? `对方希望我喊他${rawCall}` : '')
    if (!rawText) continue
    const rawTier = str(f.tier, 16).toLowerCase()
    const rawSens = str(f.sensitivity, 16).toLowerCase()
    const rawDisc = str(f.disclosable, 16).toLowerCase()
    facts.push({
      kind,
      text: rawText,
      tier: TIERS.has(rawTier) ? rawTier : (kind === 'address' ? 'permanent' : 'season'),
      sensitivity: SENSITIVITIES.has(rawSens) ? rawSens : 'personal',
      disclosable: DISCLOSABLES.has(rawDisc) ? rawDisc : 'when-asked',
      ...(rawCall ? { call: rawCall } : {}),
    })
  }

  const rawAffect = obj.affect && typeof obj.affect === 'object' ? (obj.affect as Record<string, unknown>) : {}
  const affectKindRaw = str(rawAffect.kind, 24).toLowerCase()
  const intensityNum = Number(rawAffect.intensity)
  const affect = {
    kind: AFFECT_SET.has(affectKindRaw) ? affectKindRaw : 'neutral',
    intensity: Number.isFinite(intensityNum) ? Math.max(0, Math.min(1, intensityNum)) : 0.35,
  }

  const feelRaw = str(obj.relationFeel, 16)
  const event = obj.eventEvidence && typeof obj.eventEvidence === 'object' ? obj.eventEvidence as Record<string, unknown> : {}
  const quote = typeof event.quote === 'string' ? event.quote.trim() : ''
  const groundedEvent = EVENT_KINDS.has(str(event.kind, 16)) && /[\p{L}\p{N}]/u.test(quote) && userText.includes(quote)
  return {
    pragmaticNote: str(obj.pragmaticNote, 60),
    facts,
    affect,
    happened: groundedEvent ? str(obj.happened, 80) : '',
    relationFeel: FEEL_SET.has(feelRaw) ? feelRaw : 'same',
    tensionNote: str(obj.tensionNote, 90),
    selfMistake: str(obj.selfMistake, 70),
    signalKind: str(obj.signalKind, 32) || 'chat',
    desireHint: str(obj.desireHint, 100),
  }
}

export function isSelfNarration(text: string): boolean {
  const t = text.trim()
  if (!t) return true
  return /^我(叫|告诉|对他说|求|问|答|说|讲|把他记|记作|反问|提到|给|为|替)/.test(t)
}

export interface TurnInput {
  mode: 'chat' | 'solo'
  botId: string
  threadKey: string
  userId: string
  userName?: string
  groupId?: string | null
  messageId?: string
  text: string
  /** Ordered incoming utterances for the group model. text contains only the addressed person's words. */
  groupMessages?: ReadonlyArray<{ userId: string; userName?: string; text: string }>
  groupImageSources?: ReadonlyArray<{ userId?: string; userName?: string }>
  /** Delayed replies refer to an incoming message already in history. */
  inputRecorded?: boolean
  pendingReplyId?: number
  images?: ImagePart[]
  isGroup?: boolean
  toolLayers?: ToolLayer[]
  /** P1-CACHE-01：当轮实际允许执行的工具层（与冻结的 toolLayers 分离） */
  allowedLayers?: ToolLayer[]
  reasoningEffort?: ReasoningEffort
  maxSteps?: number
  ephemeral?: boolean
  notice?: string // 刚发生的客观事实（如管理员刚批准/拒绝了某项请求），注入末尾动态块
  maxHistoryMessages?: number
  compactDropCount?: number
  signal?: AbortSignal
  budgetGuard?: BudgetGuard
  onReply?: (reply: string) => Promise<void>
}

export interface TurnOutput {
  traceId: string
  reply: string
  toolSummaries: string[]
  artifacts: ToolArtifact[]
  steps: number
  stopReason: LoopStopReason
  toolsHash: string
  /** P1-STATE-02：明确反馈 onReply 投递是否成功，供待回复队列按 ACK 语义删除 */
  delivered: boolean
  extracted: UnifiedExtract | null
}

export interface ConversationDeps {
  persona: PersonaPack
  store: SoulStore
  body: BodyEngine
  memory: MemoryEngine
  relations: RelationEngine
  desires?: DesireEngine
  chatModel: ChatModel
  auxModel?: ChatModel | null
  tools: ToolRegistry
  clock?: Clock
  random?: () => number
  priceTable?: PriceTable
}

export async function runConversationTurn(deps: ConversationDeps, input: TurnInput): Promise<TurnOutput> {
  const clock = deps.clock ?? systemClock
  const now = clock.now()
  const traceId = `tr_${randomUUID().slice(0, 10)}`
  const isGroup = Boolean(input.isGroup)
  const who = deps.relations.nameOf(input.userId, input.userName)
  const rel = deps.relations.get(input.userId)

  // 1) 加载按块滑动的稳定对话窗口（保前缀缓存）
  const history = input.ephemeral
    ? []
    : deps.memory.loadStableWindow(input.threadKey, input.maxHistoryMessages ?? 30, input.compactDropCount ?? 10)

  // 2) 拼装紧凑动态尾注（放最后一条消息前，绝不污染静态 System）
  const lastContact = deps.store.lastUserContactAt(input.userId)
  const hoursSinceContact = lastContact
    ? Math.max(0, (now.getTime() - Date.parse(lastContact.replace(' ', 'T'))) / 3_600_000)
    : undefined

  const briefGreeting = input.mode === 'chat' && !input.images?.length && isBriefGreeting(input.text, deps.persona.name)
  const lastHistoryAt = history.at(-1)?.createdAt
  const lastHistoryMs = lastHistoryAt
    ? Date.parse(lastHistoryAt.includes('T') ? lastHistoryAt : lastHistoryAt.replace(' ', 'T'))
    : Number.NaN
  const gapFromLastMs = Number.isFinite(lastHistoryMs) ? Math.max(0, now.getTime() - lastHistoryMs) : 0
  const crossedPeriod = Number.isFinite(lastHistoryMs)
    && gapFromLastMs >= 2 * 3_600_000
    && dayPeriodZh(new Date(lastHistoryMs)) !== dayPeriodZh(now)
  const gapNote = gapFromLastMs >= 4 * 3_600_000 || crossedPeriod
    ? `距上一条消息已隔 ${formatTimeSpan(gapFromLastMs).replace(/前$/, '')}，现在已是${dayPeriodZh(now)}；`
    : ''
  const dynamicParts: string[] = []
  dynamicParts.push(`现在时间：${formatLocalClock(now)}（${gapNote}${isGroup ? '群聊，在场所有人都看得到' : input.mode === 'solo' ? '你一个人的独处时间' : `私聊，只有你和${who}两个人`}）。`)
  if (input.mode === 'chat' && input.threadKey.startsWith('qq:')) {
    dynamicParts.push(
      briefGreeting
        ? '你在 QQ 里回简短招呼，直接一条发完就好。'
        : '你在 QQ 里发消息：一句话能接住就一条发完；如果答完一件事又转个话头、顺口反问或补一句想法，就像真人敲回车那样中间空一行分开发。排诗句、歌词或清单时用单换行留在同一条里。',
    )
  }
  if (input.notice?.trim()) {
    dynamicParts.push(`刚刚发生的事：${input.notice.trim()}`)
  }
  const bodyFacts = input.mode === 'chat'
    ? deps.body.renderBodyFacts(now, hoursSinceContact, {
      includeSilenceDuration: false,
      includeActivityDetails: ASKS_ACTIVITY_RE.test(input.text),
    })
    : deps.body.renderBodyFacts(now, hoursSinceContact)
  dynamicParts.push(`你的状态：\n${bodyFacts}`)

  const isStrained = input.mode === 'chat' && deps.relations.isStrained(input.userId)
  const bodyState = deps.body.state(now)
  const rng = deps.random ?? Math.random

  if (input.mode === 'chat') {
    if (!briefGreeting) {
      const anchorSeed = (hashString(input.userId) + rel.turns * 31 + history.length * 17 + Math.floor(rng() * 100_000)) >>> 0
      const anchors = pickVoiceAnchors(deps.persona, anchorSeed, 2)
      if (anchors.length) {
        dynamicParts.push(`语感参考（只取轻盈自然的口吻与短句节奏，不要照抄内容）：${anchors.map((anchor) => `「${anchor}」`).join('、')}`)
      }
    }
    const tier = intimacyTierOf(rel.stage)
    const shared = deps.memory.sharedStories(input.userId, 3, {
      isStrained,
      isGroup,
      listener: input.userId,
      tier,
    })
    dynamicParts.push(deps.relations.renderRelationFacts({
      userId: input.userId,
      displayName: input.userName,
      now,
      sharedStories: shared,
      lastContactIso: lastContact,
    }))
    // 极简寒暄（你好/在吗/早安等）不把后台独处记忆灌进当轮，避免张口报独处行程
    if (!briefGreeting) {
      const recalled = deps.memory.recallForTurn({
        listener: input.userId,
        tier,
        isGroup,
        query: input.text,
        now,
        limit: 6,
        valence: rel.valence,
        isStrained,
        nameOf: (u) => deps.relations.nameOf(u),
      })
      if (recalled.text) {
        dynamicParts.push(`想起来的几件事：\n${recalled.text}`)
      }
    }
  }

  const worldHaystack = [input.text, ...history.slice(-4).map((m) => m.content)].join('\n')
  const worldSnippet = briefGreeting && history.length === 0
    ? ''
    : pickRelevantWorldFacts(deps.persona, worldHaystack, 500)
  if (worldSnippet) {
    dynamicParts.push(`相关世界记忆：\n${worldSnippet}`)
  }

  const recentAssistant = input.mode === 'chat'
    ? history.filter((m) => m.role === 'assistant').slice(-3)
    : []
  // HumanLM + Dialogue Act + SPINE 轻量隐状态对齐（0 训练、保 Prefix Cache）：
  // 私聊每轮及群聊关键回合启用 1 行紧凑 <inner> 锚定「对话行为 + 独立判断 + 口吻」；
  // 遇到观点施压/冲突时执行 SPINE 从零独立重审，剥离后不发给对方也不进历史。
  const recentTwo = recentAssistant.slice(-2)
  const lastAsked = recentTwo.length > 0 && invitesAnswer(recentTwo.at(-1)!.content)
  if (lastAsked) {
    dynamicParts.push(recentTwo.length === 2 && invitesAnswer(recentTwo[0]!.content)
      ? '你刚才连续问了对方两次。若他没有请你追问，可以接住他说的话，或说一点自己的想法。'
      : '你上一轮已经向对方提过一个问题。')
  }
  const selfRepetitionHint = detectSelfRepetition(recentAssistant.map((m) => m.content))
  if (selfRepetitionHint) {
    dynamicParts.push(selfRepetitionHint)
  }

  if (input.mode === 'chat' && (briefGreeting || rel.turns === 0)) {
    const openingStyle = pickOpeningStyle({
      isFirstMeeting: rel.turns === 0,
      rawUserName: input.userName,
      rng,
    })
    dynamicParts.push(`本轮开口方式（只取方向，用你自己的话自然说）：${openingStyle}。`)
  }
  if (input.mode === 'chat' && isGroup) {
    dynamicParts.push('群聊尽量简短，不对全群抛问题，默认不刻意 @ 人。')
  }

  const isPushback = input.mode === 'chat' && PUSHBACK_RE.test(input.text)
  const identityChallenge = input.mode === 'chat' && isIdentityChallenge(input.text)
  const useInnerMonologue = input.mode === 'chat'
    && (
      !isGroup
      || isStrained
      || isPushback
      || bodyState.pad.p < deps.body.baseline.p - 0.16
      || COLD_OR_HOSTILE_RE.test(input.text)
      || lastAsked
      || identityChallenge
    )
  if (useInnerMonologue) {
    const spineHint = (isPushback || isStrained || COLD_OR_HOSTILE_RE.test(input.text))
      ? '对方此刻带有观点施压或情绪摩擦，先在「独立判断」里抛开对方想听什么、从零按自己的见闻站稳立场，再用自己的口吻说出来。'
      : ''
    const identityHint = identityChallenge
      ? '如果对方嫌刚才那句拗口，就当场换句更自然的口语；如果是直球追问身份，就轻快说清你是角色本人，绝不跳出角色自称 AI、自称在扮演或解释程序实现。'
      : ''
    const greetingHint = briefGreeting
      ? '对方只是简短打招呼，随手短句接住就好，只接眼前这句话，不主动展开对方没问的背景。'
      : ''
    dynamicParts.push(
      `（开口前先写一行简短的 <inner>行为:接话/表达困惑/温和坚持/提问 | 独立判断:… | 口吻:…</inner>，紧接着换行写出要发给对方的自然口语回复。${spineHint}${identityHint}${greetingHint}只接对方眼前这句话，不主动展开对方没问的背景；不要为了撑场子连续多轮追问；回复长度跟着对方走，对方短你也短，对方认真讲一大段就多聊几句；不用破折号「——」和「我这边/所以」书面腔；<inner> 里的内容不会发给对方，也不会记进对话历史。）`,
    )
  }

  // 3) 跑灵魂原生轻量 Agent Loop（P0-3：默认固定一致的工具层顺序，保 Prefix Cache）
  const batch = isGroup && input.groupMessages?.length ? input.groupMessages : undefined
  const imageSources = input.groupImageSources ?? []
  const mixedAuthors = batch?.some((m) => m.userId !== input.userId) || imageSources.some((m) => m.userId !== input.userId)
  const persistChat = !input.ephemeral && input.mode === 'chat'
  let effectiveUserText = input.text || '（对方发来一张图片，没有配文字）'
  if (input.mode === 'chat' && isGroup) {
    effectiveUserText = `${who}: ${input.text || '（发来一张图片）'}`
    if (batch && mixedAuthors) {
      const numbers = new Map<string, number>()
      const label = (m: { userId?: string; userName?: string }) => {
        if (!m.userId) return '发送者未标记'
        if (!numbers.has(m.userId)) numbers.set(m.userId, numbers.size + 1)
        return `${deps.relations.nameOf(m.userId, m.userName)}（发言人${numbers.get(m.userId)}）`
      }
      const lines = batch.map((m) => `${label(m)}: ${m.text || '[图片]'}`)
      if (imageSources.length) lines.push(`附图发送者（按图片顺序）：${imageSources.map(label).join('、')}。`)
      effectiveUserText = `这一批群消息按发言顺序排列，本轮接${label(input)}的话。\n${lines.join('\n')}`
    }
  }
  // Capture the prompt's previous history first. The incoming message remains even if generation or delivery fails.
  if (persistChat && !input.inputRecorded) {
    for (const message of batch ?? [input]) {
      deps.store.appendMessage({
        threadKey: input.threadKey, role: 'user', userId: message.userId,
        userName: deps.relations.nameOf(message.userId, message.userName),
        content: message.text || '[图片]', toolSummary: null, mediaJson: null, createdAt: nowLocal(now),
      })
    }
  }

  const loopRes = await runAgentLoop(
    { model: deps.chatModel, tools: deps.tools, store: deps.store, priceTable: deps.priceTable },
    {
      traceId,
      scene: input.mode === 'solo' ? 'solo' : 'chat',
      staticSystemPrompt: deps.persona.staticSystemPrompt,
      history,
      dynamicFacts: dynamicParts.join('\n\n'),
      userText: effectiveUserText,
      images: input.images,
      isGroup,
      toolLayers: input.toolLayers ?? ['explore', 'express', 'create'],
      allowedLayers: input.allowedLayers,
      reasoningEffort: input.reasoningEffort ?? (input.mode === 'solo' ? 'high' : 'low'),
      temperature: input.mode === 'chat' ? (briefGreeting ? 0.95 : 0.8) : undefined,
      maxSteps: input.maxSteps ?? (input.mode === 'solo' ? 12 : 3),
      toolCtx: {
        botId: input.botId,
        threadKey: input.threadKey,
        userId: input.userId,
        userName: who,
        groupId: input.groupId ?? null,
        messageId: input.messageId,
        pendingReplyId: input.pendingReplyId,
        isGroup,
        solo: input.mode === 'solo',
        now,
        signal: input.signal,
      },
      signal: input.signal,
      budgetGuard: input.mode === 'solo' ? input.budgetGuard : undefined,
    },
  )

  const stripped = stripInnerMonologue(loopRes.reply)
  let reply = stripped.reply
  if (stripped.inner) {
    deps.store.logTrace({
      traceId,
      event: 'inner_monologue',
      level: 'info',
      data: { userId: input.userId, inner: stripped.inner.slice(0, 240) },
    })
  }
  // P1-CONV-01：若整条输出全被包在 <inner> 里（含截断未闭合）导致公开正文为空，做一次受限收尾，绝不恢复原始独白
  if (!reply && stripped.hadInner && input.mode === 'chat' && !input.signal?.aborted) {
    try {
      const wrap = await completePrompt(deps.chatModel, deps.store, {
        scene: 'chat',
        system: deps.persona.staticSystemPrompt,
        user: `${effectiveUserText}\n\n（请直接说出要回复给对方的话，不要使用 <inner> 标签。）`,
        temperature: 0.7,
        maxTokens: 160,
        signal: input.signal,
        priceTable: deps.priceTable,
      })
      const cleanedWrap = stripInnerMonologue(wrap).reply
      if (cleanedWrap) reply = cleanedWrap
    } catch {
      // 收尾失败保持静默，绝不泄露 inner
    }
  }
  const identityBreak = detectIdentityBreak(reply, deps.persona)
  if (identityBreak) {
    deps.store.logTrace({
      traceId, event: 'identity_break_rewritten', level: 'warn',
      data: { reason: identityBreak.reason },
    })
    const draft = reply
    reply = ''
    if (!input.signal?.aborted) {
      try {
        const rewrite = await completePrompt(deps.chatModel, deps.store, {
          scene: input.mode === 'solo' ? 'solo' : 'chat',
          system: deps.persona.staticSystemPrompt,
          user: `${effectiveUserText}\n\n（改写下面的原稿，只写一两句自然的公开答复。保留有依据的事实。嫌刚才的话拗口就当场换句口语；被直球追问身份时，用第一人称说清自己是谁。不要说自己是 AI、在扮演，或解释程序实现。）\n原稿：${JSON.stringify(draft)}`,
          temperature: 0.4,
          maxTokens: 160,
          signal: input.signal,
          priceTable: deps.priceTable,
          budgetGuard: input.mode === 'solo' ? input.budgetGuard : undefined,
        })
        reply = stripInnerMonologue(rewrite).reply
      } catch (error) {
        if (error instanceof BudgetDeferredError) loopRes.stopReason = 'budget_deferred'
      }
    }
    if (!reply || detectIdentityBreak(reply, deps.persona)) {
      reply = loopRes.stopReason === 'budget_deferred' ? '' : fallbackInCharacterReply(input.text, deps.persona)
    }
  }
  const foldedSummary = loopRes.toolSummaries.filter((text) => !detectIdentityBreak(text, deps.persona)).join('；') || null

  // 真实消耗一点精力（独处重活消耗更多）
  if (loopRes.steps > 0 || loopRes.stopReason !== 'budget_deferred') {
    deps.body.spendEnergy(input.mode === 'solo' ? 0.04 : 0.015, now)
  }

  let delivered = !input.onReply
  let confirmedReply = reply
  if (reply && input.onReply) {
    try {
      await input.onReply(reply)
      delivered = true
    } catch (e) {
      delivered = false
      confirmedReply = e instanceof PartialTextDeliveryError ? e.confirmedText : ''
      deps.store.logTrace({
        traceId,
        event: 'reply_deliver_error',
        level: 'error',
        data: { error: String(e instanceof Error ? e.message : e).slice(0, 200), confirmedChars: confirmedReply.length },
      })
    }
  }
  if (persistChat && confirmedReply && !detectIdentityBreak(confirmedReply, deps.persona)) {
    deps.store.appendMessage({
      threadKey: input.threadKey, role: 'assistant', userId: input.botId, userName: deps.persona.name,
      content: confirmedReply, toolSummary: foldedSummary, mediaJson: null, createdAt: nowLocal(now),
    })
  }
  if (persistChat && (confirmedReply || !input.onReply)) deps.relations.noteTurn(input.userId, { displayName: input.userName, now })

  // 5) 门控 + 多合一后处理抽取（跳过极短寒暄，省 token）
  let extracted: UnifiedExtract | null = null
  const aux = deps.auxModel ?? deps.chatModel
  if (persistChat && confirmedReply && !isTrivialMessage(input.text) && !briefGreeting) {
    const existingTensions = deps.relations.get(input.userId).tensions
      .filter((t) => t.source === 'user' && !detectIdentityBreak(t.text, deps.persona))
      .map((t) => t.text)
    const regime = deps.relations.sentimentRegime(input.userId, now)
    extracted = await runUnifiedExtract({
      model: aux,
      store: deps.store,
      traceId,
      who,
      userText: input.text,
      // A reply to the whole group may quote other speakers. Only the focal person's own words enter their extraction.
      reply: mixedAuthors ? '' : confirmedReply,
      existingTensions,
      regime,
      priceTable: deps.priceTable,
      signal: input.signal,
    })
    if (extracted) {
      applyExtraction(deps, {
        extracted,
        userId: input.userId,
        who,
        rawDisplayName: input.userName,
        threadKey: input.threadKey,
        isGroup,
        userText: input.text,
        now,
        traceId,
      })
    }
  }

  deps.store.logTrace({
    traceId,
    event: 'turn_complete',
    level: 'info',
    data: {
      mode: input.mode,
      steps: loopRes.steps,
      stopReason: loopRes.stopReason,
      toolsHash: loopRes.toolsHash,
      delivered,
      tools: loopRes.toolSummaries.length,
      inputTokens: loopRes.totalUsage.inputTokens,
      cachedTokens: loopRes.totalUsage.cachedTokens,
      outputTokens: loopRes.totalUsage.outputTokens,
      extracted: Boolean(extracted),
    },
  })

  return {
    traceId,
    reply,
    toolSummaries: loopRes.toolSummaries,
    artifacts: loopRes.artifacts,
    steps: loopRes.steps,
    stopReason: loopRes.stopReason,
    toolsHash: loopRes.toolsHash,
    delivered,
    extracted,
  }
}

async function runUnifiedExtract(opts: {
  model: ChatModel
  store: SoulStore
  traceId: string
  who: string
  userText: string
  reply: string
  existingTensions?: string[]
  regime?: 'PSO' | 'NEUTRAL' | 'NSO'
  priceTable?: PriceTable
  signal?: AbortSignal
}): Promise<UnifiedExtract | null> {
  try {
    const notes: string[] = []
    if (opts.existingTensions?.length) {
      notes.push(`她和 ${opts.who} 之间目前还有未解疙瘩：${opts.existingTensions.join('；')}`)
    }
    if (opts.regime === 'NSO') {
      notes.push('近期两人处于负向情感覆盖期（NSO），请格外警惕敷衍、反讽与伪道歉。')
    }
    const tensionHint = notes.length > 0 ? `（背景：${notes.join(' ')}）\n\n` : ''
    const content = await completePrompt(opts.model, opts.store, {
      scene: 'extract',
      system: UNIFIED_EXTRACT_SYSTEM,
      user: `${tensionHint}${opts.who}说：${opts.userText}\n\n${opts.reply ? `我回复：${opts.reply}` : '本批有多人发言，只整理以上这位群友亲口表达的内容。'}`,
      temperature: 0,
      signal: opts.signal,
      priceTable: opts.priceTable,
    })
    const match = content.match(/\{[\s\S]*\}/)
    if (!match) {
      opts.store.logTrace({ traceId: opts.traceId, event: 'extract_no_json', level: 'warn', data: { raw: content.slice(0, 120) } })
      return null
    }
    const normalized = normalizeRawExtraction(JSON.parse(match[0]), opts.userText)
    const parsed = UnifiedExtractSchema.safeParse(normalized)
    if (!parsed.success) {
      opts.store.logTrace({ traceId: opts.traceId, event: 'extract_schema_fail', level: 'warn', data: { issues: parsed.error.issues.slice(0, 3) } })
      return null
    }
    return parsed.data
  } catch (e) {
    opts.store.logTrace({
      traceId: opts.traceId,
      event: 'extract_error',
      level: 'warn',
      data: { error: (e as Error).message.slice(0, 180) },
    })
    return null
  }
}

function applyExtraction(
  deps: ConversationDeps,
  ctx: {
    extracted: UnifiedExtract
    userId: string
    who: string
    rawDisplayName?: string
    threadKey: string
    isGroup: boolean
    userText: string
    now: Date
    traceId: string
  },
): void {
  const { extracted, userId, who, rawDisplayName, threadKey, isGroup, userText, now, traceId } = ctx
  const safeText = (text: string): string => detectIdentityBreak(text, deps.persona) ? '' : text.trim()
  const happened = safeText(extracted.happened)
  const tensionNote = safeText(extracted.tensionNote)
  const selfMistake = safeText(extracted.selfMistake)
  const desireHint = safeText(extracted.desireHint)

  // 1) 写入事实记忆（L0_external 一手用户陈述）+ 联动改称呼与旧称呼记忆双时态失效
  const stamp = nowLocal(now)
  const facts = extracted.facts.filter((f) => safeText(f.text) && !isSelfNarration(f.text))
  for (const f of facts.slice(0, 2)) {
    const saved = deps.memory.remember({
      kind: 'fact',
      text: f.text,
      about: [userId],
      sensitivity: f.sensitivity,
      tier: f.tier,
      disclosable: f.disclosable,
      consented: false,
      source: isGroup ? 'group' : 'private',
      provenance: 'L0_external',
      threadKey,
      affect: extracted.affect.kind,
      createdAt: stamp,
    })
    const nextCall = safeText(f.call ?? '')
    if (nextCall) {
      const sameAsDefaultNick = Boolean(rawDisplayName?.trim()) && nextCall === rawDisplayName!.trim()
      const userExplicitlyNamed = EXPLICIT_CALL_RE.test(userText)
      // 防止仅仅看到默认 QQ 昵称就被锁死为 custom_call=1
      if (!sameAsDefaultNick || userExplicitlyNamed) {
        const prevRel = deps.relations.get(userId)
        const prevCall = prevRel.callName
        const changed = !prevRel.customCall || prevCall !== nextCall
        if (changed) {
          deps.relations.setCall(userId, nextCall)
          // 旧名字/称呼事实标记为已失效，防止旧昵称继续被高频召回引发认知分裂
          for (const old of deps.store.memoriesAbout(userId, 20)) {
            if (saved && old.id === saved.id) continue
            if (old.kind !== 'fact') continue
            if (old.text.includes(nextCall)) continue
            const mentionsOld = (prevCall && prevCall !== userId && old.text.includes(prevCall))
              || /(名字|昵称|叫他|叫她|称呼)/.test(old.text)
            if (mentionsOld) {
              deps.store.invalidateMemory(old.id, saved?.id ?? null, stamp)
            }
          }
          deps.store.logTrace({ traceId, event: 'call_changed', level: 'info', data: { userId, from: prevCall, call: nextCall } })
        }
      }
    }
  }

  // 2) 写入经历记忆（L1_shared 真实互动经历）
  if (happened) {
    deps.memory.remember({
      kind: 'experience',
      text: `${who}：${happened}`,
      about: [userId],
      sensitivity: 'personal',
      tier: extracted.affect.intensity >= 0.65 ? 'lasting' : 'season',
      disclosable: 'when-asked',
      consented: false,
      source: isGroup ? 'group' : 'private',
      provenance: 'L1_shared',
      threadKey,
      affect: extracted.affect.kind,
      createdAt: nowLocal(now),
    })
  }

  // 3) 更新身心情绪（含持久化原话来由）
  if (extracted.affect.kind !== 'neutral') {
    deps.body.appraise({
      source: 'chat',
      affectKind: extracted.affect.kind as AffectKind,
      intensity: extracted.affect.intensity,
      confidence: 0.8,
      text: userText,
      who: isGroup ? who : '',
      now,
    })
  }

  // 4) 更新三轴关系（含债务封顶修复、原话引证心结与反向愧疚心结）
  if (extracted.relationFeel !== 'same' && extracted.relationFeel !== 'unclear') {
    const quote = userText.trim().slice(0, 30)
    const note = tensionNote
      || (extracted.relationFeel === 'worse+' || extracted.relationFeel === 'worse++'
        ? (happened ? `${happened}（原话：「${quote}」）` : `${who}说了「${quote}」让我不太舒服`)
        : undefined)
    deps.relations.applyFeel(userId, extracted.relationFeel as Feel, extracted.signalKind, now, safeText(note ?? '') || undefined)
  }
  if (selfMistake) {
    deps.relations.addSelfTension(userId, selfMistake, 0.55, now)
    deps.body.appraise({
      source: 'chat',
      affectKind: 'guilty',
      intensity: 0.55,
      confidence: 0.85,
      text: selfMistake,
      who,
      now,
    })
  }

  // 5) P2-DES-01：对话中冒出的新念头统一经过 DesireEngine.seed（享受去重、容量上限与 3-gram 门禁）
  if (desireHint) {
    const desireEngine = deps.desires ?? new DesireEngine(deps.store)
    desireEngine.seed({
      source: 'chat',
      motive: 'curiosity',
      want: desireHint,
      why: `和${who}聊起「${userText.slice(0, 30)}」时冒出来的念头`,
      exitKind: 'experience',
      aboutUser: userId,
      strength: 0.45,
      persona: deps.persona,
      now,
    })
  }
}
