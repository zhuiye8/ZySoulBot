// 三道门记忆系统（存 + 认知溯源防火墙 + 3-gram 新颖度门禁 / 召回 + 遗忘复习 + 有界情绪一致加权 / 分级模糊披露）+ 按块滑动对话窗口。
import type {
  MemoryItem,
  MemoryProvenance,
  RetentionTier,
  SoulStore,
  StoredMessage,
} from '../../shared/ports.ts'
import { nowLocal } from '../../shared/time.ts'
import { NEGATIVE_AFFECT_KINDS } from '../body/engine.ts'
import { detectIdentityBreak, type IdentitySubject } from '../persona/identity-guard.ts'

export const TIER_HALFLIFE_H: Record<RetentionTier, number> = {
  fleeting: 6,
  season: 240,
  lasting: 2160,
  permanent: Number.POSITIVE_INFINITY,
}

export type IntimacyTier = 'high' | 'mid' | 'low'

export function intimacyTierOf(stage: string): IntimacyTier {
  if (stage === 'trusted' || stage === 'bonded') return 'high'
  if (stage === 'familiar') return 'mid'
  return 'low'
}

export function similarText(a: string, b: string): boolean {
  const norm = (s: string): string =>
    s.replace(/[\s，。！？、,.!?；;：:"'「」（）()~～]/g, '').replace(/^(他|她|我|你)/, '')
  const x = norm(a)
  const y = norm(b)
  if (!x || !y) return false
  if (x.includes(y) || y.includes(x)) return true
  const sx = new Set(x)
  const sy = new Set(y)
  const hit = sharedGramCount(sx, sy)
  return Math.max(hit / Math.max(1, sy.size), hit / Math.max(1, sx.size)) >= 0.58
}

// 记忆检索与念头去重共用相同的 UTF-16 切片边界。
export function characterGrams(text: string, width: number): Set<string> {
  const grams = new Set<string>()
  for (let i = 0; i <= text.length - width; i++) grams.add(text.slice(i, i + width))
  return grams
}

export function sharedGramCount(a: Set<string>, b: Set<string>): number {
  let count = 0
  for (const gram of b) if (a.has(gram)) count++
  return count
}

// v2.1 新颖度去重度量：3-gram Jaccard 相似度（用于拦截自产 L2 日记/随想/念头的模板化复读）
export function trigramJaccard(a: string, b: string): number {
  const grams = (s: string): Set<string> => {
    const clean = s.replace(/[\s，。！？、,.!?；;：:"'「」（）()~～\-—]/g, '')
    return clean.length > 0 && clean.length < 3 ? new Set([clean]) : characterGrams(clean, 3)
  }
  const g1 = grams(a)
  const g2 = grams(b)
  if (g1.size === 0 || g2.size === 0) return 0
  const inter = sharedGramCount(g1, g2)
  return inter / (g1.size + g2.size - inter)
}

export function vagueOf(text: string, names: string[] = []): string {
  let t = text.trim()
  if (!t) return ''
  t = t.replace(/^\s*[^：:\s]{1,20}[：:]\s*/, '')
  for (const n of names) {
    const nm = n.trim()
    if (nm.length >= 1) t = t.split(nm).join('有人')
  }
  t = t.replace(/\d{6,}/g, '…')
  t = t.replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, '一个地址')
  t = t.replace(/(他|她)(说|问|答应|提到|想|要|让)/g, '有人$2')
  return t.trim()
}

export function visibilityOf(
  item: MemoryItem,
  ctx: Audience,
): 'full' | 'vague' | 'no' {
  // P0-PRIV-01：群聊隐私边界必须先于 aboutSelf 快捷分支！私聊里的未授权私密/绝密内容绝不带进群聊
  if (
    ctx.isGroup
    && item.source === 'private'
    && !item.consented
    && (item.sensitivity === 'private' || item.sensitivity === 'critical' || item.disclosable === 'secretive')
  ) {
    return 'no'
  }
  const aboutSelf = item.about.length === 0 || item.about.includes(ctx.listener)
  if (aboutSelf) return 'full'
  if (item.consented) return 'full'
  if (item.disclosable === 'secretive') return 'no'
  if (item.sensitivity === 'open') return 'full'
  if (ctx.isGroup) {
    if (item.sensitivity === 'personal') return item.source === 'group' ? 'full' : 'vague'
    if (item.sensitivity === 'private') return 'vague'
    return 'no'
  }
  if (item.sensitivity === 'personal') return 'full'
  if (item.sensitivity === 'critical') return ctx.tier === 'high' ? 'full' : 'no'
  if (ctx.tier === 'high') return 'full'
  if (ctx.tier === 'mid') return 'vague'
  return 'no'
}

// 记忆强度（0..1）：半衰期衰减 + 复习效应（被反复想起的记忆衰减变慢）
export function memoryStrength(item: MemoryItem, nowMs: number): number {
  const half = TIER_HALFLIFE_H[item.tier] ?? TIER_HALFLIFE_H.season
  if (!Number.isFinite(half)) return 1
  const anchor = item.lastRecalledAt ?? item.createdAt
  const at = Date.parse(anchor.replace(' ', 'T'))
  const hours = Number.isFinite(at) ? Math.max(0, (nowMs - at) / 3_600_000) : 0
  const reviewBoost = 1 + Math.min(3, item.recallCount) * 0.45
  return Math.pow(0.5, hours / (half * reviewBoost))
}

function bigramOverlap(text: string, query: string): number {
  const grams = (s: string): Set<string> => {
    const clean = s.replace(/[\s，。！？、,.!?；;：:"'「」（）()~～]/g, '')
    return characterGrams(clean, 2)
  }
  const g1 = grams(text)
  const g2 = grams(query)
  if (g1.size === 0 || g2.size === 0) return 0
  return sharedGramCount(g1, g2) / g2.size
}

interface Audience {
  listener: string
  tier: IntimacyTier
  isGroup: boolean
}

interface VisibleMemory {
  item: MemoryItem
  text: string
  visibility: 'full' | 'vague'
}

function withPrivateOwner(item: MemoryItem): MemoryItem | null {
  if (item.source !== 'private' || item.about.length) return item
  const owner = item.threadKey?.match(/^qq:private:(.+)$/)?.[1]
  return owner ? { ...item, about: [owner] } : null
}

function selectVisible(
  items: MemoryItem[],
  audience: Audience,
  limit: number,
  nameOf: (userId: string) => string,
  solo = false,
): VisibleMemory[] {
  const out: VisibleMemory[] = []
  let hasInternal = false
  for (const item of items) {
    if (hasInternal && item.provenance === 'L2_internal') continue
    const visibility = solo && !audience.isGroup ? 'full' : visibilityOf(item, audience)
    if (visibility === 'no') continue
    const text = visibility === 'full' ? item.text : vagueOf(item.text, item.about.flatMap((u) => [u, nameOf(u)]))
    if (!text) continue
    out.push({ item, text, visibility })
    if (item.provenance === 'L2_internal') hasInternal = true
    if (out.length >= limit) break
  }
  return out
}

const FACTUAL_QUERY_RE = /(几号|几点|哪天|地址|电话|密码|链接|网址|多少|怎么写|是什么|叫什么)/
const L2_RECALL_COOLDOWN_MS = 6 * 3_600_000

export class MemoryEngine {
  private store: SoulStore
  private readonly getPersona?: () => IdentitySubject
  private readonly l2CooldownByUser = new Map<string, number>()

  constructor(store: SoulStore, getPersona?: () => IdentitySubject) {
    this.store = store
    this.getPersona = getPersona
  }

  private isL2CoolingDown(listener: string, memoryId: string, nowMs: number): boolean {
    const key = `${listener}:${memoryId}`
    const lastMs = this.l2CooldownByUser.get(key)
    if (lastMs === undefined) return false
    const elapsed = nowMs - lastMs
    if (elapsed >= L2_RECALL_COOLDOWN_MS) {
      this.l2CooldownByUser.delete(key)
      return false
    }
    return elapsed >= 0
  }

  private recordL2Recall(listener: string, memoryId: string, nowMs: number): void {
    for (const [k, ts] of this.l2CooldownByUser) {
      if (nowMs - ts >= L2_RECALL_COOLDOWN_MS) this.l2CooldownByUser.delete(k)
    }
    this.l2CooldownByUser.set(`${listener}:${memoryId}`, nowMs)
  }

  private readable(item: MemoryItem, persona: IdentitySubject | undefined): MemoryItem | null {
    if (item.provenance === 'L2_internal' && detectIdentityBreak(item.text, persona)) return null
    return withPrivateOwner(item)
  }

  remember(
    item: Omit<MemoryItem, 'id' | 'recallCount' | 'lastRecalledAt' | 'createdAt' | 'provenance' | 'validFrom' | 'validUntil' | 'supersededBy'> & {
      createdAt?: string
      provenance?: MemoryProvenance
    },
  ): MemoryItem | null {
    const text = item.text.trim()
    if (!text) return null
    const provenance: MemoryProvenance = item.provenance ?? (item.source === 'life' ? 'L2_internal' : 'L1_shared')

    // P0-2 认知溯源防火墙：自产内部随想/日记/反思最高封顶 season(10d)，绝不自动升格 permanent/lasting
    const tier: RetentionTier = provenance === 'L2_internal' && (item.tier === 'lasting' || item.tier === 'permanent')
      ? 'season'
      : item.tier

    const recent = this.store.recentMemories(40)
    if (recent.some((r) => similarText(r.text, text))) return null
    // v2.1 新颖度去重门禁：拦截与近 10 条同类自产 L2 相似度 > 0.65 的复读机内容
    if (provenance === 'L2_internal') {
      const recentL2 = recent.filter((r) => r.provenance === 'L2_internal').slice(0, 10)
      if (recentL2.some((r) => trigramJaccard(r.text, text) > 0.65)) return null
    }
    return this.store.addMemory({ ...item, text, tier, provenance })
  }

  // 精准、紧凑地捞取本轮相关记忆：
  // - P0-2 防火墙：对话召回 L2_internal 槽位硬封顶 ≤ 1 条；后台自主任务读取 L2 不累加 recallCount
  // - v2.1 反谄媚：负向心境/带心结时对负性相关记忆给予有界情绪一致加权（≤1.3×，纯事实询问豁免）
  recallForTurn(ctx: Audience & {
    query: string
    now: Date
    limit?: number
    valence?: number
    isStrained?: boolean
    isBackground?: boolean
    nameOf: (userId: string) => string
  }): { text: string; touchedIds: string[] } {
    const limit = ctx.limit ?? 6
    const nowMs = ctx.now.getTime()
    const isFactual = FACTUAL_QUERY_RE.test(ctx.query)
    const negativeMood = !isFactual && (Boolean(ctx.isStrained) || (ctx.valence !== undefined && ctx.valence < -0.15))

    const pool = new Map<string, MemoryItem>()
    const persona = this.getPersona?.()
    for (const candidate of [
      ...this.store.searchMemories(ctx.query, 16),
      ...this.store.memoriesAbout(ctx.listener, 12),
      ...this.store.recentMemories(20),
    ]) {
      const item = this.readable(candidate, persona)
      if (item) pool.set(item.id, item)
    }

    // 同名不能用来确认第三人的身份。QQ 的 @账号 可直接定位，否则只认候选中唯一的称呼。
    const names = new Map<string, string | null>()
    const people = new Set([ctx.listener, ...[...pool.values()].flatMap((item) => item.about)])
    for (const id of people) {
      const name = ctx.nameOf(id).trim()
      if (name) names.set(name, names.has(name) ? null : id)
    }
    const mentioned = new Set(ctx.query.match(/@[^\s，。？！、,!?]+/g)?.map((match) => match.slice(1)) ?? [])
    const relevantPeople = new Set([ctx.listener])
    for (const [name, id] of names) {
      if (id && (mentioned.has(name) || (name !== id && name.length > 1 && ctx.query.includes(name)))) relevantPeople.add(id)
    }
    for (const id of people) if (mentioned.has(id)) relevantPeople.add(id)

    const ranked = [...pool.values()]
      .filter((item) => {
        if (item.source === 'private' && !item.about.some((id) => relevantPeople.has(id))) return false
        if (!ctx.isBackground && item.provenance === 'L2_internal' && this.isL2CoolingDown(ctx.listener, item.id, nowMs)) return false
        return true
      })
      .map((item) => {
        const strength = memoryStrength(item, nowMs)
        const rel = bigramOverlap(item.text, ctx.query)
        let score = strength * (0.45 + 1.1 * rel)
        // 有界情绪一致召回（上限 1.3×，防止负面螺旋；纯事实询问豁免）
        if (negativeMood && item.affect && NEGATIVE_AFFECT_KINDS.has(item.affect)) {
          score *= 1.25
        }
        // 轻微降低纯内部 L2 基础权重，保证一手外部/共享经历优先
        if (item.provenance === 'L2_internal') score *= 0.82
        return { item, score }
      })
      .sort((a, b) => b.score - a.score)

    const lines: string[] = []
    const touchedIds: string[] = []
    const visible = selectVisible(ranked.map(({ item }) => item), ctx, limit, ctx.nameOf)
    for (const { item, text: body, visibility: vis } of visible) {
      const strength = memoryStrength(item, nowMs)
      const aboutSelf = item.about.length === 0 || item.about.includes(ctx.listener)
      const day = item.createdAt.slice(0, 10)
      const provTag = item.provenance === 'L2_internal' ? '[随想] ' : ''
      const fuzzyTag = item.kind === 'experience' && strength < 0.35 ? '（过去有阵子了，细节记得有点模糊）' : ''
      const secretTag = item.disclosable === 'secretive' ? '（这件事你一直压在心里，还没跟谁提过）' : ''
      const ownerTag = !aboutSelf
        ? (vis === 'full'
          ? `（这是${item.about.map((u) => ctx.nameOf(u)).join('、')}的事，不是眼前这位）`
          : '（听人说起过，不涉及眼前这位）')
        : ''

      lines.push(`- [${day}] ${provTag}${body}${fuzzyTag}${secretTag}${ownerTag}`)
      if (!ctx.isBackground && item.provenance === 'L2_internal') {
        this.recordL2Recall(ctx.listener, item.id, nowMs)
      }
      // P0-2：后台任务读取 L2_internal 绝不累加 recallCount（切断自循环保活）
      if (!(ctx.isBackground && item.provenance === 'L2_internal')) {
        touchedIds.push(item.id)
      }
    }

    if (touchedIds.length > 0) {
      this.store.touchMemories(touchedIds, nowLocal(ctx.now))
    }

    return { text: lines.join('\n'), touchedIds }
  }

  // P0-PRIV-01 统一披露检索入口（供 recall_memory 工具调用）：严格走与 recallForTurn 相同的 visibilityOf 边界
  searchVisible(ctx: Audience & {
    query: string
    solo?: boolean
    limit?: number
    nameOf?: (userId: string) => string
  }): VisibleMemory[] {
    const limit = ctx.limit ?? 8
    const persona = this.getPersona?.()
    const rawHits = this.store.searchMemories(ctx.query, Math.max(limit * 3, 18))
    const hits = rawHits.map((item) => this.readable(item, persona)).filter((item) => item !== null)
    return selectVisible(hits, ctx, limit, ctx.nameOf ?? ((userId) => userId), ctx.solo)
  }

  // 捞取与某人的共同故事（关系紧绷期暂时压低温情共同故事数量，且经过统一隐私披露过滤）
  sharedStories(
    userId: string,
    limit = 3,
    opts: { isStrained?: boolean; isGroup?: boolean; listener?: string; tier?: IntimacyTier } = {},
  ): MemoryItem[] {
    const cap = opts.isStrained ? Math.min(1, limit) : limit
    const listener = opts.listener ?? userId
    const isGroup = opts.isGroup ?? false
    const tier = opts.tier ?? 'low'
    return this.store.memoriesAbout(userId, 24)
      .filter((m) => {
        if (m.provenance === 'L2_internal') return false
        if (!(m.kind === 'experience' || m.tier === 'lasting' || m.tier === 'permanent')) return false
        return visibilityOf(m, { listener, tier, isGroup }) === 'full'
      })
      .slice(0, cap)
  }

  // 按块裁剪对话窗口（满 maxMessages 时一次性折叠最老 dropCount 条，保护 Prefix Cache 前缀稳定）
  loadStableWindow(threadKey: string, maxMessages = 30, dropCount = 10): StoredMessage[] {
    const total = this.store.countMessages(threadKey)
    if (total > maxMessages) {
      const oldest = this.store.recentMessages(threadKey, total).slice(0, dropCount)
      const brief = oldest
        .filter((m) => m.role !== 'summary')
        .slice(-4)
        .map((m) => `${m.userName}: ${m.content.slice(0, 36)}`)
        .join('；')
      this.store.compactOldMessages(threadKey, dropCount, brief ? `早些时候聊过：${brief}` : '')
    }
    return this.store.recentMessages(threadKey, maxMessages)
  }
}
