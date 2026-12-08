// 自主节律编排器（非 soul 内部定时，由组合根装配）：
// - 粗 tick（默认 5 分钟，纯代码零 token；命中条件才调模型）：身心演化 → 活动收尾与回过神回复 → 凭证唤醒 → 欲望演化与成型 → 确定性授权/凭证提醒 → 日记/反思/自发联想 → 统一生活决策与推进念头
// - 细 tick（默认 1 分钟）：精确提醒履约
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readBoundedBytes } from './transport/http.ts'
import type { BotConfig } from './shared/config.ts'
import type { ChatModel, DesireRecord, MemoryItem, SendTarget, SingingPort, StoredMessage, TransportPort, WorkRecord } from './shared/ports.ts'
import type { SerialQueue } from './shared/serial-queue.ts'
import { nowLocal, systemClock, todayLocal } from './shared/time.ts'
import type { Clock } from './shared/time.ts'
import type { DiaryBook } from './storage/diary.ts'
import type { Soul } from './soul/index.ts'
import type { CredentialStore } from './soul/governance/credentials.ts'
import { BudgetDeferredError, checkAutonomousBudget, inQuietHours, type BudgetGuard } from './soul/governance/budget.ts'
import { checkBuildScope } from './soul/desire/engine.ts'
import { detectIdentityBreak } from './soul/persona/identity-guard.ts'
import {
  activitiesForSlot,
  canContactProactively,
  collectSocialMotives,
  composeActivityThinking,
  composeOutreach,
  decideLifeAction,
  lifeRoll,
  pickActivityDuration,
  reflectOnToday,
  shouldConsiderDiary,
} from './soul/desire/life.ts'
import type { PriceTable } from './soul/agent/loop.ts'

export interface RhythmBot {
  config: BotConfig
  soul: Soul
  diary: DiaryBook
  credentials: CredentialStore
  transport: TransportPort | null
  singing?: SingingPort | null
  songsDir?: string
  fetchImpl?: typeof fetch
  adminPublicUrl?: string
  /** 捕获独处回合里新登记的凭证名（由 workspace 工具回调写入） */
  takeRequestedCredential(): string | null
}

export interface RhythmOptions {
  bots: RhythmBot[]
  queue: SerialQueue
  priceTable?: PriceTable
  tickMs?: number
  reminderTickMs?: number
  startupGraceMs?: number
  wanderProbability?: number
  clock?: Clock
  random?: () => number
  onError?: (botId: string, phase: string, err: unknown) => void
}

const MAX_SONG_BYTES = 25 * 1024 * 1024
const DESIRE_SOLO_COOLDOWN_MS = 60 * 60_000
const DESIRE_SOLO_STARTED = 'desire_solo_started'

function isDesireSoloCoolingDown(soul: Soul, now: Date): boolean {
  const last = soul.store.recentTraces(1, DESIRE_SOLO_STARTED)[0]?.createdAt
  return last !== undefined && now.getTime() - Date.parse(last) < DESIRE_SOLO_COOLDOWN_MS
}

function proactiveAdminOf(config: BotConfig): string {
  const { admins } = config.access
  const { allowlist } = config.proactivity
  return admins.length ? (admins.find((id) => canContactProactively(id, allowlist)) ?? '') : (allowlist[0] ?? '')
}

function songThread(work: WorkRecord): string | undefined {
  if (!work.forUser) return undefined
  const privateThread = `qq:private:${work.forUser}`
  // 旧记录的群号写在 moodNote；没有心情的私聊用收件人还原。只有自定义心情却查不到原会话时，保留作品。
  if (!work.deliveryThreadKey && work.moodNote !== null) {
    return /^qq:group:\d+$/u.test(work.moodNote) ? work.moodNote : undefined
  }
  const key = work.deliveryThreadKey ?? privateThread
  return key === privateThread || /^qq:group:[^:\s]+$/u.test(key) ? key : undefined
}

// P1-SEC-04：流式下载字节预算，避免大响应先 arrayBuffer() 撑爆内存
async function downloadBytesBounded(res: Response, maxBytes: number): Promise<Uint8Array> {
  const cl = Number(res.headers.get('content-length') ?? '')
  if (Number.isFinite(cl) && cl > maxBytes) {
    throw new Error(`song content-length ${cl} exceeds ${maxBytes}`)
  }
  if (!res.body) {
    const bytes = new Uint8Array(await res.arrayBuffer())
    if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) {
      throw new Error(`invalid song size ${bytes.byteLength}`)
    }
    return bytes
  }
  const { bytes, received } = await readBoundedBytes(res.body, maxBytes)
  if (received > maxBytes) throw new Error(`song stream exceeded ${maxBytes} bytes`)
  if (received === 0) throw new Error('empty song response')
  return bytes
}

export interface RhythmHandle {
  start(): void
  stop(): void
  tickOnce(): Promise<void>
  reminderTick(): Promise<void>
  songTick(): Promise<void>
}

export function createRhythm(opts: RhythmOptions): RhythmHandle {
  const clock = opts.clock ?? systemClock
  const random = opts.random ?? Math.random
  const tickMs = opts.tickMs ?? 300_000
  const reminderTickMs = opts.reminderTickMs ?? 60_000
  const startupGraceMs = opts.startupGraceMs ?? 180_000
  const wanderProb = opts.wanderProbability ?? 0.08

  let timer: ReturnType<typeof setInterval> | null = null
  let reminderTimer: ReturnType<typeof setInterval> | null = null
  let startedAt = 0
  const lastActMs = new Map<string, number>()
  const reflectedOnDay = new Map<string, string>()
  const inFlightDesires = new Set<string>()
  const desireCooldownUntil = new Map<string, number>()
  const desireExhaustedCount = new Map<string, number>()

  const guardFor = (bot: RhythmBot, traceId: string): BudgetGuard => () => {
    const budget = checkAutonomousBudget(bot.soul.store, bot.config.budget.dailyAutonomousTokens, clock.now())
    if (!budget.allowed) bot.soul.store.logTrace({ traceId, event: 'autonomous_budget_reached', level: 'info', data: budget })
    return budget
  }

  const reportError = (bot: RhythmBot | null, phase: string, err: unknown): void => {
    const msg = err instanceof Error ? err.message : String(err)
    if (bot) {
      try {
        bot.soul.store.logTrace({
          traceId: `${phase}_${randomUUID().slice(0, 6)}`,
          event: `${phase}_error`,
          level: 'error',
          data: { error: msg.slice(0, 200) },
        })
      } catch {
        // 避免日志异常二次抛错
      }
    }
    opts.onError?.(bot?.config.id ?? 'rhythm', phase, err)
  }

  const targetOf = (threadKey: string, userId: string): SendTarget => {
    if (threadKey.startsWith('qq:group:')) {
      return { messageType: 'group', groupId: threadKey.slice('qq:group:'.length) }
    }
    return { messageType: 'private', userId }
  }

  const sendPrivate = async (bot: RhythmBot, userId: string, text: string): Promise<boolean> => {
    if (!bot.transport || !text.trim() || !canContactProactively(userId, bot.config.proactivity.allowlist)) return false
    await bot.transport.send({ messageType: 'private', userId }, { type: 'text', text })
    return true
  }

  const rememberExperience = (soul: Soul, now: Date, experience: Pick<MemoryItem, 'text' | 'affect'> &
    Partial<Pick<MemoryItem, 'about' | 'tier' | 'provenance'>>): void => {
    if (detectIdentityBreak(experience.text, soul.persona)) return
    soul.memory.remember({
      kind: 'experience',
      about: [],
      sensitivity: 'open',
      tier: 'season',
      disclosable: 'volunteer',
      consented: false,
      source: 'life',
      threadKey: 'life',
      createdAt: nowLocal(now),
      ...experience,
    })
  }

  const recordReply = (
    bot: RhythmBot, threadKey: string, content: string, now: Date,
    details?: Pick<StoredMessage, 'toolSummary' | 'mediaJson'>,
  ): void => {
    bot.soul.store.appendMessage({
      threadKey,
      role: 'assistant',
      userId: bot.config.id,
      userName: bot.soul.persona.name,
      content,
      toolSummary: details?.toolSummary ?? null,
      mediaJson: details?.mediaJson ?? null,
      createdAt: nowLocal(now),
    })
  }

  const formatRecentChat = (soul: Soul, threadKey: string, userId: string): string =>
    soul.store.recentMessages(threadKey, 6)
      .filter((m) => m.role !== 'summary')
      .map((m) => `${m.role === 'assistant' ? '你' : (m.userName || soul.relations.nameOf(userId))}：${m.content.slice(0, 120)}`)
      .join('\n')

  const recentOutreachesFor = (soul: Soul, userId: string): string[] =>
    soul.store.recentTraces(20, 'life_spoke')
      .filter((t) => t.data.userId === userId && typeof t.data.text === 'string' && t.data.text.trim().length > 0)
      .slice(0, 2)
      .reverse()
      .map((t) => String(t.data.text).trim())

  const composeNotice = (
    bot: RhythmBot, model: ChatModel, traceId: string, now: Date, userId: string, purpose: string,
    budgetGuard: BudgetGuard, groupId?: string,
  ) => {
    const { soul } = bot
    const threadKey = groupId ? `qq:group:${groupId}` : `qq:private:${userId}`
    return composeOutreach(
      { model, store: soul.store, persona: soul.persona, priceTable: opts.priceTable, budgetGuard },
      {
        traceId, purpose, now,
        relationFacts: soul.relations.renderRelationFacts({
          userId, now, sharedStories: soul.memory.sharedStories(userId, 2, { isGroup: Boolean(groupId) }),
        }),
        memoryFacts: '',
        bodyFacts: soul.body.renderBodyFacts(now),
        recentChat: formatRecentChat(soul, threadKey, userId),
      },
    )
  }

  const credentialFooter = (bot: RhythmBot, label: string): string => {
    const base = (bot.adminPublicUrl ?? '').replace(/\/+$/, '')
    const link = base ? `${base}/#/b/${encodeURIComponent(bot.config.id)}/credentials` : ''
    return link
      ? `\n\n（系统提示：后台填「${label}」的凭证 ${link} ，填好她就能接着做）`
      : `\n\n（系统提示：后台「凭证」页填「${label}」，填好她就能接着做）`
  }

  const pursueDesire = async (bot: RhythmBot, desire: DesireRecord, now: Date, traceId: string, budgetGuard: BudgetGuard): Promise<void> => {
    const { soul, config } = bot
    const admin = proactiveAdminOf(config)
    const building = desire.exitKind === 'build_skill'

    // 若是造技能：先过代码硬安全门（注意：缺凭证允许进入；已获单次人工批准则放行；拒绝冷却期直接跳过）
    let needsCredentialHint = false
    if (building) {
      const scope = checkBuildScope(desire, { autonomyEnabled: config.proactivity.autonomyBuildEnabled, now })
      if (!scope.allowed) {
        if (scope.hardBlocked) {
          desire.stage = 'abandoned'
          desire.progressNote = `触碰硬边界（${scope.reason}），放弃自己动手`
          soul.desires.saveProgress(desire, nowLocal(now))
          soul.store.logTrace({ traceId, event: 'desire_hard_blocked', level: 'info', data: { desireId: desire.id, reason: scope.reason } })
        } else if (scope.needsApproval) {
          desire.stage = 'waiting_approval'
          desire.blocker = { kind: 'approval', what: `我想自己动手做「${desire.want}」，需要你点个头允许` }
          soul.desires.saveProgress(desire, nowLocal(now))
          soul.store.logTrace({ traceId, event: 'desire_needs_approval', level: 'info', data: { desireId: desire.id, reason: scope.reason } })
        }
        return
      }
      needsCredentialHint = scope.requiresCredential
    }

    if (!budgetGuard().allowed) return
    soul.store.logTrace({ traceId, event: DESIRE_SOLO_STARTED, level: 'info', data: { desireId: desire.id }, createdAt: now.toISOString() })
    const prevLastProgressAt = desire.lastProgressAt
    desire.stage = 'in_progress'
    desire.updatedAt = nowLocal(now)
    soul.store.upsertDesire(desire)
    inFlightDesires.add(desire.id)
    bot.takeRequestedCredential() // 清空旧标记

    const specNote = desire.spec
      ? `\n工程参考：${JSON.stringify(desire.spec)}`
      : ''
    const prevNote = desire.progressNote && !detectIdentityBreak(desire.progressNote, soul.persona)
      ? `\n上次推进进度：${desire.progressNote}\n请直接基于已有进度续做或收尾，不要从头重复读取已经看过的文件。`
      : ''
    const credNote = needsCredentialHint
      ? '\n这件事需要外部服务密钥：先调研该服务所需字段，调用 request_credential 登记，登记完就暂停等他填好，不要硬猜密钥。'
      : ''
    const actionHint = building
      ? '查资料、写脚本并用 register_skill 自检登记。'
      : '用查资料、save_work 存作品或 write_diary 记感想直接收尾（本轮不是写代码造技能，不要调用 workspace_* 或 register_skill 工具）。'
    const deferredNote = desire.deferredArtifacts?.length
      ? '\n上次已经登记了部分产物，先说清结果和剩下的事，避免重复提交。'
      : ''
    const prompt = `（这是你自己心里冒出来想做的事，没人要求你）
你想做：${desire.want}
起因：${desire.why}${specNote}${prevNote}${credNote}${deferredNote}
请直接用你的工具推进这件事：${actionHint}做完用你自己的话简短总结结果；如果卡在缺凭证或没做成，如实说清楚。`

    try {
      const out = await soul.handleTurn({
        mode: 'solo',
        threadKey: `solo:desire:${desire.id}`,
        userId: admin || bot.config.id,
        userName: admin ? soul.relations.nameOf(admin) : soul.persona.name,
        text: prompt,
        toolLayers: ['explore', 'express', 'create'],
        allowedLayers: building ? ['explore', 'express', 'create'] : ['explore', 'express'],
        reasoningEffort: building ? 'high' : 'low',
        maxSteps: building ? 8 : desire.exitKind === 'create_work' ? 5 : 3,
        budgetGuard,
      })

      // P1-STATE-04：跨 await 回写前重新读取最新状态，若期间已被管理员放弃/变更则绝不覆盖为 fulfilled
      const latest = soul.store.getDesire(desire.id)
      if (!latest || latest.stage !== 'in_progress') {
        soul.store.logTrace({ traceId, event: 'desire_cancelled_in_flight', level: 'info', data: { desireId: desire.id, stage: latest?.stage ?? 'missing' } })
        return
      }

      const requestedCred = bot.takeRequestedCredential()
      if (requestedCred && !bot.credentials.isReady(requestedCred)) {
        latest.stage = 'waiting_credential'
        latest.blocker = { kind: 'credential', what: `等后台填写凭证「${requestedCred}」`, payload: { credName: requestedCred } }
        latest.progressNote = `已登记需要「${requestedCred}」凭证，等填好再继续`
        soul.desires.saveProgress(latest, nowLocal(now))
        soul.store.logTrace({ traceId, event: 'desire_waiting_credential', level: 'info', data: { desireId: latest.id, credName: requestedCred } })
        return
      }

      const artifacts = [...(latest.deferredArtifacts ?? []), ...out.artifacts]
      if (out.stopReason === 'budget_deferred') {
        if (artifacts.length) latest.deferredArtifacts = [...new Map(artifacts.map((a) => [`${a.kind}:${a.id}`, a])).values()]
        latest.stage = 'active'
        latest.updatedAt = nowLocal(now)
        soul.desires.save(latest)
        return
      }
      const producedArtifact = building
        ? artifacts.some((a) => a.kind === 'capability' && soul.store.listCapabilities().some((cap) => cap.name === a.id && cap.status === 'active'))
        : desire.exitKind !== 'create_work' || artifacts.some((a) => {
          if (a.kind !== 'work') return false
          const status = soul.store.getWork(a.id)?.status
          return status === 'ready' || status === 'ready_undelivered' || status === 'generating'
        })
      const incomplete = out.stopReason !== 'completed' ? out.stopReason : producedArtifact ? null : 'missing_artifact'

      // P1-LOOP-01：步数耗尽/失败/取消绝不误判 fulfilled；不刷新 lastProgressAt，加入 4h 冷却，连续 3 次未收口则自然淡去防烧预算
      if (incomplete) {
        const exhausted = (desireExhaustedCount.get(latest.id) ?? 0) + 1
        desireCooldownUntil.set(latest.id, now.getTime() + 4 * 3_600_000)
        if (exhausted >= 3) {
          latest.stage = 'faded'
          latest.deferredArtifacts = undefined
          latest.progressNote = `连续 ${exhausted} 轮未完全收口，先放一放：${(out.reply || out.toolSummaries.join('；') || '稍后再说').slice(0, 120)}`
          desireExhaustedCount.delete(latest.id)
        } else {
          latest.stage = 'active'
          latest.progressNote = `本轮未完全收口（${incomplete}，第 ${exhausted} 次）：${(out.reply || out.toolSummaries.join('；') || '稍后继续').slice(0, 140)}`
          desireExhaustedCount.set(latest.id, exhausted)
        }
        latest.lastProgressAt = prevLastProgressAt
        latest.updatedAt = nowLocal(now)
        soul.store.upsertDesire(latest)
        soul.store.logTrace({ traceId, event: 'desire_incomplete', level: 'warn', data: { desireId: latest.id, stopReason: incomplete, steps: out.steps, exhausted } })
        return
      }

      desireExhaustedCount.delete(latest.id)
      desireCooldownUntil.delete(latest.id)
      latest.stage = 'fulfilled'
      latest.deferredArtifacts = undefined
      latest.approvedPlanVersion = undefined
      latest.progressNote = (out.reply || out.toolSummaries.join('；') || '完成了').slice(0, 180)
      soul.desires.saveProgress(latest, nowLocal(now))

      // 真实情绪与记忆闭环：做完心里惦记的事会雀跃，也会进记忆
      soul.body.appraise({
        source: 'desire',
        affectKind: 'praised',
        intensity: 0.45,
        confidence: 0.85,
        text: `把心里想做的事推进完了：${latest.want}`,
        now,
      })
      rememberExperience(soul, now, {
        text: `我自己推进了「${latest.want}」：${latest.progressNote}`,
        affect: 'praised',
      })

      // 造出新东西时，若配置了管理员且回复不为空，轻声告诉他一声
      if (latest.exitKind === 'build_skill' && admin && out.reply) {
        try {
          await sendPrivate(bot, admin, out.reply)
        } catch (sendErr) {
          reportError(bot, 'desire_notify', sendErr)
        }
      }
      soul.store.logTrace({ traceId, event: 'desire_pursued_done', level: 'info', data: { desireId: latest.id, exitKind: latest.exitKind, steps: out.steps } })
    } catch (e) {
      // 真实受挫：同样检查期间是否已被管理员放弃
      const latest = soul.store.getDesire(desire.id)
      if (latest?.stage === 'in_progress') {
        latest.stage = 'active'
        latest.progressNote = `刚才试了一下没顺：${(e as Error).message.slice(0, 120)}`
        soul.desires.saveProgress(latest, nowLocal(now))
      }
      soul.body.appraise({
        source: 'desire',
        affectKind: 'sadness',
        intensity: 0.25,
        confidence: 0.7,
        text: `想做「${desire.want}」但这次没弄成`,
        now,
      })
      soul.store.logTrace({ traceId, event: 'desire_pursue_error', level: 'warn', data: { desireId: desire.id, error: (e as Error).message.slice(0, 180) } })
    } finally {
      inFlightDesires.delete(desire.id)
    }
  }

  const runBotMaintenance = async (bot: RhythmBot, now: Date): Promise<void> => {
    const { soul, config, diary, credentials } = bot
    const traceId = `tick_${randomUUID().slice(0, 8)}`
    const model = soul.auxModel ?? soul.chatModel
    const priceTable = opts.priceTable
    const budgetGuard = guardFor(bot, traceId)
    const lifeDeps = { model, store: soul.store, persona: soul.persona, priceTable, budgetGuard }

    // 1) 身心墙钟演化（0 token）
    soul.body.tick(now)

    // 2) 活动到点收尾：真实应用精力/PAD/驱力反馈 + 记见闻
    const finished = soul.body.completeActivityIfDue(now)
    if (finished) {
      if (finished.yields === 'sight' && finished.thinking) {
        rememberExperience(soul, now, {
          text: `${finished.label}时想到：${finished.thinking}`,
          affect: 'curiosity',
        })
      }
      soul.store.logTrace({ traceId, event: 'activity_finished', level: 'info', data: { id: finished.id, label: finished.label } })
    }

    // 2.5) P1-STATE-02：只要当前空闲（包括刚忙完或进程重启后无活动），逐条消费 pending_replies，仅在投递成功后 ACK 删除
    const replyTransport = bot.transport
    if (replyTransport && !soul.body.state(now).activity) {
      const pendingList = soul.store.listPendingReplies()
      for (const p of pendingList) {
        try {
          const target = targetOf(p.threadKey, p.userId)
          const notice = finished
            ? '刚忙完手上的事，回过神看到了他之前发来的话。'
            : '你现在空下来了，回过神看到了他之前发来的话。'
          const out = await soul.handleTurn({
            mode: 'chat',
            threadKey: p.threadKey,
            userId: p.userId,
            userName: p.userName,
            text: p.text,
            inputRecorded: true,
            pendingReplyId: p.id,
            isGroup: p.threadKey.startsWith('qq:group:'),
            notice,
            onReply: (reply) => replyTransport.send(target, { type: 'text', text: reply }),
          })
          if (out.delivered && out.reply) {
            soul.store.removePendingReply(p.id)
            soul.store.logTrace({ traceId, event: 'pending_reply_answered', level: 'info', data: { userId: p.userId, pendingId: p.id } })
          } else {
            soul.store.logTrace({ traceId, event: 'pending_reply_deferred', level: 'warn', data: { userId: p.userId, pendingId: p.id, delivered: out.delivered } })
          }
        } catch (e) {
          soul.store.logTrace({ traceId, event: 'pending_reply_error', level: 'warn', data: { userId: p.userId, pendingId: p.id, error: (e as Error).message.slice(0, 140) } })
        }
      }
    }

    // 3) P1-STATE-01：恢复上次崩溃遗留的 in_progress 任务 + 凭证填好自动唤醒 waiting_credential（0 token）
    const recovered = soul.desires.recoverInterrupted(now, inFlightDesires)
    if (recovered.length > 0) {
      soul.store.logTrace({ traceId, event: 'desires_recovered', level: 'info', data: { ids: recovered.map((d) => d.id) } })
    }
    const resumed = soul.desires.resumeReadyCredentials((name) => credentials.isReady(name), now)
    if (resumed.length > 0) {
      soul.store.logTrace({ traceId, event: 'desires_resumed_by_credential', level: 'info', data: { ids: resumed.map((d) => d.id) } })
    }

    // 4) 欲望双向演化（0 token）
    soul.desires.tick(now)

    // 5) 自主开关 / 重启保护期 / 安静时段 / 每日自主 Token 预算守卫
    if (!config.proactivity.enabled) return
    if (startedAt > 0 && now.getTime() - startedAt < startupGraceMs) return
    if (inQuietHours(now, config.proactivity.quietHours)) return

    if (!budgetGuard().allowed) return

    // 6) 把新萌芽的 seed 欲望单步成型（合并了旧版 transmute + capability-plan）
    await soul.desires.shapeSeeds(
      { model, readyCredentials: credentials.readyLabels(), priceTable, persona: soul.persona },
      { traceId, now, budgetGuard },
    )

    const allowlist = config.proactivity.allowlist
    const admin = proactiveAdminOf(config)

    // P0-RUN-01：先发通知再更新凭证或审批状态，发送异常留给下次 tick 重试。
    const askAdmin = async (request: {
      kind: 'credential' | 'approval'
      purpose: string
      footer?: () => string
      data: Record<string, string>
      onSent: () => void
    }): Promise<boolean> => {
      if (!bot.transport || !canContactProactively(admin, allowlist)) return false
      const text = await composeNotice(bot, model, traceId, now, admin, request.purpose, budgetGuard)
      if (!text) return false
      const content = text + (request.footer?.() ?? '')
      try {
        if (!await sendPrivate(bot, admin, content)) return false
      } catch (error) {
        reportError(bot, `${request.kind}_ask_send`, error)
        return true
      }
      request.onSent()
      recordReply(bot, `qq:private:${admin}`, content, now)
      soul.store.logTrace({ traceId, event: `${request.kind}_asked`, level: 'info', data: request.data })
      return true
    }

    // 7) 登记过但未填的凭证优先提醒；填好后再推进，不额外开审批。
    const dueCred = admin ? credentials.dueAsk(now.getTime()) : null
    if (dueCred && await askAdmin({
      kind: 'credential',
      purpose: `你需要他帮你配一样外部服务的密钥：${dueCred.providerName ? `${dueCred.providerName}的` : ''}${dueCred.label}${dueCred.why ? `（因为：${dueCred.why}）` : ''}。`,
      footer: () => credentialFooter(bot, dueCred.label),
      data: { name: dueCred.name, admin },
      onSent: () => credentials.markAsked(dueCred.name, now),
    })) return

    // 8) 同时最多只悬一条等管理员回复的请求。
    if (admin && !soul.approvals.pending(now)) {
      const blocked = soul.store.listDesires(['waiting_approval']).find((d) => d.blocker && d.blocker.kind !== 'credential')
      const blocker = blocked?.blocker
      if (blocked && blocker && (blocker.kind === 'approval' || blocker.kind === 'allow-person')) {
        const { kind, what, payload } = blocker
        if (await askAdmin({
          kind: 'approval',
          purpose: `你想做这件事：${blocked.want}。挡着你的是：${what}，只有他点头才能办。`,
          data: { desireId: blocked.id, admin },
          onSent: () => soul.approvals.open({ kind, targetId: blocked.id, what, payload: payload ?? null, now }),
        })) return
      }
    }

    // 9) 概率日记与每日晚间反思
    const today = todayLocal(now)
    if (!diary.has(today) && shouldConsiderDiary(now, random)) {
      const todaysMemories = soul.store.recentMemories(30)
        .filter((m) => m.createdAt.startsWith(today) && !detectIdentityBreak(m.text, soul.persona))
      const material = todaysMemories.length
        ? todaysMemories.map((m) => `- ${m.text}`).join('\n')
        : '（今天很安静，没什么特别记下的事）'
      const out = await soul.handleTurn({
        mode: 'solo',
        threadKey: `solo:diary:${today}`,
        userId: config.id,
        userName: soul.persona.name,
        text: `（今天快过去了。下面是今天记下的一些事：\n${material}\n\n你手边有 write_diary 工具，想写就用自己的口吻写几句今天；今天不想写也没关系。）`,
        toolLayers: ['explore', 'express', 'create'],
        allowedLayers: ['explore'],
        reasoningEffort: 'low',
        maxSteps: 3,
        budgetGuard,
      })
      if (out.stopReason === 'budget_deferred') return
      soul.store.logTrace({ traceId, event: 'diary_considered', level: 'info', data: { today, wrote: diary.has(today) } })
    }

    if (now.getHours() >= 21 && reflectedOnDay.get(config.id) !== today) {
      await reflectOnToday(lifeDeps, { traceId, now })
      reflectedOnDay.set(config.id, today)
    }

    // 10) 空闲自发联想（Mind Wandering）：无活动且有精力时低概率触发，让旧记忆自然浮现
    const bodyState = soul.body.state(now)
    if (!bodyState.activity && bodyState.energy >= 0.35 && random() < wanderProb) {
      await soul.desires.mindWander(
        { model, persona: soul.persona, body: soul.body, priceTable, random },
        { traceId, now, budgetGuard },
      )
    }

    // 11) 唯一生活决策点：收集动机 → 状态连续骰子 → 一次抉择（什么都不做 / 活动 / 说话 / 推进念头）
    const activeDesires = soul.store.listDesires(['active'])
      .filter((d) => !detectIdentityBreak(d.want, soul.persona) && !detectIdentityBreak(d.why, soul.persona))
    const socialDesires = activeDesires.filter((d) => d.exitKind === 'social')
    const readyDesires = activeDesires.filter(
      (d) => d.exitKind !== 'social' && (desireCooldownUntil.get(d.id) ?? 0) <= now.getTime(),
    )
    const actionableDesires = readyDesires.length && isDesireSoloCoolingDown(soul, now) ? [] : readyDesires

    const people = allowlist.map((uid) => {
      const lastIso = soul.store.lastUserContactAt(uid)
      const recentMsgs = soul.store.recentMessages(`qq:private:${uid}`, 4)
      const latestMsg = recentMsgs[recentMsgs.length - 1]
      let unansweredCount = 0
      for (let i = recentMsgs.length - 1; i >= 0; i--) {
        if (recentMsgs[i]!.role === 'assistant') unansweredCount += 1
        else break
      }
      const lastMsgMs = latestMsg?.createdAt ? Date.parse(latestMsg.createdAt.replace(' ', 'T')) : undefined
      const lastAtMs = lastIso ? Date.parse(lastIso.replace(' ', 'T')) : undefined
      const rel = soul.relations.get(uid)
      return {
        userId: uid,
        name: soul.relations.nameOf(uid),
        lastAtMs: lastAtMs && Number.isFinite(lastAtMs) ? lastAtMs : undefined,
        lastText: latestMsg?.content,
        lastRole: latestMsg?.role,
        unansweredCount,
        lastMsgAtMs: lastMsgMs && Number.isFinite(lastMsgMs) ? lastMsgMs : undefined,
        stage: rel.stage,
        turns: rel.turns,
        disengagement: rel.disengagement,
        tensions: rel.tensions,
      }
    })
    const duePromises = soul.store.dueSchedules(now.toISOString(), 'promise')
    const motives = collectSocialMotives({ now, promises: duePromises, people, socialDesires, allowlist })

    const roll = lifeRoll({
      state: bodyState,
      motives,
      actionableDesireCount: actionableDesires.length,
      now,
      lastActMs: lastActMs.get(config.id),
      random,
    })
    soul.store.logTrace({ traceId, event: 'life_roll', level: 'info', data: { p: roll.p, hit: roll.hit, factors: roll.factors, motives: motives.length, desires: actionableDesires.length } })
    if (!roll.hit) return

    const candidateActivities = activitiesForSlot(soul.persona.activities, now).map((def) => ({
      id: def.id,
      label: def.label,
      place: def.place,
      minutes: pickActivityDuration(def, bodyState, random),
    }))
    const choice = await decideLifeAction(
      lifeDeps,
      {
        traceId,
        now,
        bodyFacts: soul.body.renderBodyFacts(now),
        currentActivity: bodyState.activity,
        candidateActivities,
        motives,
        actionableDesires,
      },
    )
    soul.store.logTrace({ traceId, event: 'life_choice', level: 'info', data: { choice } })
    if (choice.kind === 'nothing' || choice.kind === 'stay') return

    const startAction = () => {
      if (bodyState.activity) soul.body.completeActivityIfDue(now, true)
      lastActMs.set(config.id, now.getTime())
    }

    if (choice.kind === 'activity') {
      const def = soul.persona.activities.find((a) => a.id === choice.activityId)
      if (!def) return
      const minutes = pickActivityDuration(def, bodyState, random)
      const thinking = await composeActivityThinking(
        lifeDeps,
        { def, bodyFacts: soul.body.renderBodyFacts(now) },
      )
      startAction()
      soul.body.startActivity(def, thinking, minutes, now)
      soul.store.logTrace({ traceId, event: 'activity_started', level: 'info', data: { id: def.id, minutes } })
      return
    }

    if (choice.kind === 'pursue_desire') {
      const d = soul.store.getDesire(choice.desireId)
      if (d?.stage !== 'active' || !budgetGuard().allowed) return
      startAction()
      await pursueDesire(bot, d, now, traceId, budgetGuard)
      return
    }

    if (choice.kind === 'speak') {
      const uid = choice.userId
      if (!bot.transport || !canContactProactively(uid, allowlist)) return
      const recalled = soul.memory.recallForTurn({
        listener: uid,
        tier: 'mid',
        isGroup: false,
        query: choice.motive.fact,
        now,
        limit: 4,
        isBackground: true,
        nameOf: (u) => soul.relations.nameOf(u),
      })
      const recentWorks = soul.store.listWorks(undefined, 2)
        .filter((w) => !detectIdentityBreak(w.title, soul.persona)).map((w) => `写了一篇《${w.title}》`)
      const recentLifeMems = soul.store.recentMemories(12)
        .filter((m) => m.provenance === 'L2_internal' && m.kind === 'experience' && !detectIdentityBreak(m.text, soul.persona))
        .slice(0, 2)
        .map((m) => m.text.slice(0, 60))
      const recentLife = [...recentWorks, ...recentLifeMems].slice(0, 3).map((x) => `- ${x}`).join('\n')

      const recentChat = formatRecentChat(soul, `qq:private:${uid}`, uid)
      const recentOutreaches = recentOutreachesFor(soul, uid)

      const text = await composeOutreach(
        lifeDeps,
        {
          traceId,
          purpose: choice.motive.fact,
          relationFacts: soul.relations.renderRelationFacts({
            userId: uid,
            now,
            sharedStories: soul.memory.sharedStories(uid, 3),
            lastContactIso: soul.store.lastUserContactAt(uid),
          }),
          memoryFacts: recalled.text,
          bodyFacts: soul.body.renderBodyFacts(now),
          recentLife,
          recentChat,
          recentOutreaches,
          now,
        },
      )
      if (!text || !await sendPrivate(bot, uid, text)) return
      startAction()
      recordReply(bot, `qq:private:${uid}`, text, now)
      if (choice.motive.kind === 'promise' && choice.motive.ref) {
        soul.store.updateScheduleStatus(choice.motive.ref, 'done')
      }
      if (choice.motive.kind === 'social_desire' && choice.motive.ref) {
        const d = soul.store.getDesire(choice.motive.ref)
        if (d) {
          d.stage = 'fulfilled'
          d.progressNote = '已经找对方聊起这件事了'
          d.updatedAt = nowLocal(now)
          soul.store.upsertDesire(d)
        }
      }
      if (choice.motive.kind === 'clear_air' && choice.motive.ref) {
        soul.relations.markClearAirAsked(uid, choice.motive.ref)
      }
      if (choice.motive.kind === 'make_amends' && choice.motive.ref) {
        soul.relations.resolveSelfTension(uid, choice.motive.ref)
      }
      soul.store.logTrace({ traceId, event: 'life_spoke', level: 'info', data: { userId: uid, kind: choice.motive.kind, text: text.slice(0, 120) } })
    }
  }

  // P0-RUN-01：每个 Bot 的节律共用同一队列，单个 Bot 的失败独立记录。
  const runTick = async (phase: string, run: (bot: RhythmBot, now: Date) => Promise<void>): Promise<void> => {
    const now = clock.now()
    await Promise.all(opts.bots.map((bot) => opts.queue.enqueue(bot.config.id, async () => {
      try {
        await run(bot, now)
      } catch (err) {
        if (err instanceof BudgetDeferredError) return
        reportError(bot, phase, err)
      }
    })))
  }

  const tickOnce = () => runTick('maintenance_tick', runBotMaintenance)

  // 先持久化生成结果，再向原会话投递。投递重试不重新录制，也不会反复记入情绪和经历。
  const finishSong = async (bot: RhythmBot, work: WorkRecord, threadKey: string | undefined, traceId: string, now: Date) => {
    if (!bot.singing || !work.externalTaskId) return null
    const result = await bot.singing.pollSong(work.externalTaskId)
    if (result.status === 'pending' || result.status === 'processing') return null

    if (result.status === 'failed' || !result.audioUrl) {
      const failed: WorkRecord = {
        ...work, deliveryThreadKey: threadKey,
        status: threadKey ? 'failed_undelivered' : 'failed',
        moodNote: [work.moodNote, `失败：${result.error ?? '未返回音频'}`].filter(Boolean).join(' | ').slice(0, 180),
      }
      bot.soul.store.upsertWork(failed)
      bot.soul.body.appraise({
        source: 'life', affectKind: work.forUser ? 'guilty' : 'sadness', intensity: 0.35, confidence: 0.75,
        text: `《${work.title}》没录成功`, now,
      })
      if (work.forUser) bot.soul.relations.addSelfTension(work.forUser, `答应唱的《${work.title}》录制失败没交上`, 0.45, now)
      bot.soul.store.logTrace({ traceId, event: 'song_failed', level: 'warn', data: { workId: work.id, error: result.error } })
      return { work: failed }
    }

    const fetchImpl = bot.fetchImpl ?? globalThis.fetch
    const audio = await fetchImpl(result.audioUrl, { signal: AbortSignal.timeout(60_000) })
    if (!audio.ok) throw new Error(`download HTTP ${audio.status}`)
    const bytes = await downloadBytesBounded(audio, MAX_SONG_BYTES)
    const dir = bot.songsDir ?? join(bot.config.dataDir, 'media', 'songs')
    mkdirSync(dir, { recursive: true })
    const mediaPath = join(dir, `${work.id}.mp3`)
    writeFileSync(mediaPath, bytes)
    const saved: WorkRecord = { ...work, mediaPath, deliveryThreadKey: threadKey, status: threadKey ? 'ready_undelivered' : 'ready' }
    bot.soul.store.upsertWork(saved)
    bot.soul.body.appraise({
      source: 'life', affectKind: 'praised', intensity: 0.45, confidence: 0.85, text: `唱完了《${work.title}》`, now,
    })
    rememberExperience(bot.soul, now, {
      text: `我自己填词唱了一首歌《${work.title}》`, affect: 'praised',
      about: work.forUser ? [work.forUser] : [], tier: 'lasting', provenance: 'L0_external',
    })
    bot.soul.store.logTrace({ traceId, event: 'song_ready', level: 'info', data: { workId: work.id, title: work.title, bytes: bytes.byteLength } })
    return { work: saved, bytes }
  }

  const pollBotSongs = async (bot: RhythmBot, now: Date): Promise<void> => {
    const statuses: WorkRecord['status'][] = ['ready_undelivered', 'failed_undelivered']
    if (bot.singing) statuses.push('generating')
    const pending = bot.soul.store.listWorksByStatus(statuses, 20)
    const traceId = `song_${randomUUID().slice(0, 8)}`
    for (let work of pending) {
      if (work.kind !== 'song') continue
      try {
        const threadKey = songThread(work)
        let bytes: Uint8Array | undefined
        if (work.status === 'generating') {
          const finished = await finishSong(bot, work, threadKey, traceId, now)
          if (!finished) continue
          work = finished.work
          bytes = finished.bytes
        }

        if (!threadKey || !work.forUser) {
          // 旧库中无法核对会话的作品也结束轮询，保留下载文件供后台查看。
          if (work.status === 'ready_undelivered') bot.soul.store.upsertWork({ ...work, status: 'ready' })
          if (work.status === 'failed_undelivered') bot.soul.store.upsertWork({ ...work, status: 'failed' })
          if (work.forUser) bot.soul.store.logTrace({ traceId, event: 'song_route_unknown', level: 'warn', data: { workId: work.id } })
          continue
        }
        if (!bot.transport) continue
        const target = targetOf(threadKey, work.forUser)
        if (work.status === 'failed_undelivered') {
          const note = `《${work.title}》这次没录成。`
          await bot.transport.send(target, { type: 'text', text: note, instant: true })
          bot.soul.store.upsertWork({ ...work, status: 'failed' })
          recordReply(bot, threadKey, note, now)
          continue
        }

        const { mediaPath } = work
        if (!mediaPath) throw new Error('saved song path missing')
        if (!bytes) {
          const { size } = statSync(mediaPath)
          if (size === 0 || size > MAX_SONG_BYTES) throw new Error(`invalid saved song size ${size}`)
          bytes = readFileSync(mediaPath)
        }
        await bot.transport.send(target, { type: 'record', url: `base64://${Buffer.from(bytes).toString('base64')}` })
        // 回执到达即结束投递；之后保存历史失败也不能再次发出同一段录音。
        bot.soul.store.upsertWork({ ...work, status: 'ready' })
        recordReply(bot, threadKey, `[唱了一首歌《${work.title}》]`, now, {
          toolSummary: `完成唱歌《${work.title}》`, mediaJson: JSON.stringify({ workId: work.id, mediaPath }),
        })
      } catch (e) {
        bot.soul.store.logTrace({ traceId, event: 'song_poll_error', level: 'warn', data: { workId: work.id, error: (e as Error).message.slice(0, 160) } })
      }
    }
  }

  const songTick = () => runTick('song_tick', pollBotSongs)

  const reminderTick = () => runTick('reminder_tick', async (bot, now) => {
    await pollBotSongs(bot, now)
    const due = bot.soul.store.dueSchedules(now.toISOString(), 'reminder')
    if (due.length === 0) return
    const model = bot.soul.auxModel ?? bot.soul.chatModel
    const traceId = `rem_${randomUUID().slice(0, 8)}`
    const budgetGuard = guardFor(bot, traceId)
    for (const item of due) {
      try {
        const transport = bot.transport
        if (!transport) return
        const target = targetOf(item.threadKey, item.userId)
        if (target.messageType === 'private' && !canContactProactively(item.userId, bot.config.proactivity.allowlist)) continue
        const text = await composeNotice(
          bot, model, traceId, now, item.userId,
          `他之前托你到点喊他：「${item.text}」。现在时间到了，用你自己的方式自然喊他一声。`,
          budgetGuard, target.groupId,
        )
        if (text) {
          await transport.send(target, { type: 'text', text })
          recordReply(bot, item.threadKey, text, now)
          bot.soul.store.updateScheduleStatus(item.id, 'done')
          bot.soul.store.logTrace({ traceId, event: 'reminder_sent', level: 'info', data: { id: item.id, userId: item.userId } })
        }
      } catch (e) {
        if (e instanceof BudgetDeferredError) return
        bot.soul.store.logTrace({ traceId, event: 'reminder_error', level: 'warn', data: { id: item.id, error: (e as Error).message.slice(0, 140) } })
      }
    }
  })

  return {
    start() {
      startedAt = clock.now().getTime()
      timer = setInterval(() => {
        void tickOnce().catch((err) => reportError(null, 'timer_tick', err))
      }, tickMs)
      timer.unref?.()
      reminderTimer = setInterval(() => {
        void reminderTick().catch((err) => reportError(null, 'timer_reminder', err))
      }, reminderTickMs)
      reminderTimer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = null
      if (reminderTimer) clearInterval(reminderTimer)
      reminderTimer = null
    },
    tickOnce,
    reminderTick,
    songTick,
  }
}
