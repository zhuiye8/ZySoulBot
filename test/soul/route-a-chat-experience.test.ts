import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SqliteSoulStore } from '../../src/storage/sqlite-store.ts'
import { DiaryBook } from '../../src/storage/diary.ts'
import { CredentialStore } from '../../src/storage/credentials-store.ts'
import { loadPersonaPack } from '../../src/storage/persona-loader.ts'
import { BodyEngine } from '../../src/soul/body/engine.ts'
import { MemoryEngine } from '../../src/soul/memory/engine.ts'
import { RelationEngine } from '../../src/soul/relation/engine.ts'
import { buildHistoryMessages, formatHistoryTimeGap } from '../../src/soul/agent/loop.ts'
import {
  detectSelfRepetition,
  isBriefGreeting,
  isCleanNickname,
  isTrivialMessage,
  pickOpeningStyle,
  runConversationTurn,
} from '../../src/soul/conversation/turn.ts'
import { collectSocialMotives, composeOutreach } from '../../src/soul/desire/life.ts'
import { Soul } from '../../src/soul/index.ts'
import { InMemoryToolRegistry } from '../../src/tools/registry.ts'
import { createRhythm } from '../../src/rhythm.ts'
import { SerialQueue } from '../../src/shared/serial-queue.ts'
import { dayPeriodZh, formatLocalClock } from '../../src/shared/time.ts'
import { ZysoulConfigSchema } from '../../src/shared/config.ts'
import type { ChatModel, ChatRequest, ChatResponse, StoredMessage, TransportPort } from '../../src/shared/ports.ts'

const NAHIDA_PACK_DIR = fileURLToPath(new URL('../../personas/nahida', import.meta.url))

function okResponse(content: string): ChatResponse {
  return {
    content,
    toolCalls: [],
    finishReason: 'stop',
    usage: { inputTokens: 80, cachedTokens: 40, outputTokens: 20, reasoningTokens: 0, totalTokens: 100 },
    model: 'fake',
  }
}

describe('Route A core chat experience', () => {
  it('isolates activity details and silence duration in BodyEngine.renderBodyFacts while keeping defaults backward-compatible', () => {
    const store = new SqliteSoulStore(':memory:')
    try {
      const body = new BodyEngine(store)
      const t0 = new Date('2026-12-08T14:00:00+08:00')
      body.startActivity(
        {
          id: 'woodcraft',
          label: '拿木料做小木鸟',
          place: '净善宫',
          times: ['afternoon'],
          durationMin: [20, 30],
          yields: 'sight',
        },
        '翅膀的榫头有点紧',
        30,
        t0,
      )
      body.appraise({
        source: 'life',
        affectKind: 'curiosity',
        intensity: 0.4,
        text: '刚才去巴扎逛了一圈',
        now: t0,
      })

      // 默认（life/solo 兼容）：包含活动名、地点、内心念头与刚做过的事
      const full = body.renderBodyFacts(t0)
      assert.match(full, /净善宫/)
      assert.match(full, /拿木料做小木鸟/)
      assert.match(full, /翅膀的榫头有点紧/)
      assert.match(full, /刚才自己做了件事：刚才去巴扎逛了一圈/)

      // 隔离模式：去掉活动细节与独处来由，仅保留无内容的忙碌体感信号
      const isolated = body.renderBodyFacts(t0, 72, {
        includeActivityDetails: false,
        includeSilenceDuration: false,
      })
      assert.match(isolated, /手上正忙，回短点/)
      assert.doesNotMatch(isolated, /净善宫|小木鸟|榫头|刚才自己做了件事|巴扎/)
      assert.doesNotMatch(isolated, /没人来找你说话/)

      // 清除最近情绪来由后验证 includeSilenceDuration 开关
      const store2 = new SqliteSoulStore(':memory:')
      try {
        const body2 = new BodyEngine(store2)
        const withSilence = body2.renderBodyFacts(t0, 72)
        assert.match(withSilence, /已经 3 天没人来找你说话了/)
        const withoutSilence = body2.renderBodyFacts(t0, 72, { includeSilenceDuration: false })
        assert.doesNotMatch(withoutSilence, /没人来找你说话|很安静/)
      } finally {
        store2.close()
      }
    } finally {
      store.close()
    }
  })

  it('gates brief greetings accurately without misclassifying cold, hostile, or substantive messages', () => {
    for (const text of ['你好', '你好呀', '你好纳西妲', '纳西妲你好呀！', '嗨嗨', 'hello~', 'hi 纳西妲', '早安', '晚安', '在吗？', '在不在', '晚上好', '下午好', '早上好']) {
      assert.equal(isBriefGreeting(text, '纳西妲'), true, `expected greeting: ${text}`)
    }
    for (const text of [
      '滚',
      '闭嘴',
      '哦',
      '抱歉',
      '去死',
      '垃圾',
      '你好烦',
      '你好，在干嘛',
      '你好，你是AI吗',
      '在吗，帮我查天气',
      '嗨，我叫小明',
      '纳西妲',
      '你好呀呀呀呀呀呀呀呀呀呀呀',
    ]) {
      assert.equal(isBriefGreeting(text, '纳西妲'), false, `expected non-greeting: ${text}`)
    }
    // 保持 isTrivialMessage 原有安全语义
    assert.equal(isTrivialMessage('抱歉'), false)
    assert.equal(isTrivialMessage('去死'), false)
    assert.equal(isTrivialMessage('哦'), false)
    assert.equal(isTrivialMessage('嗯'), true)
  })

  it('applies greeting gating, state isolation, temperature=0.95/0.8, opening styles, and concise <inner> in turns', async () => {
    const store = new SqliteSoulStore(':memory:')
    try {
      const persona = loadPersonaPack(NAHIDA_PACK_DIR)
      const body = new BodyEngine(store)
      const memory = new MemoryEngine(store)
      const relations = new RelationEngine(store)
      const t0 = new Date('2026-12-08T15:00:00+08:00')

      // 预置正在进行的独处活动与一条 L2 记忆
      body.startActivity(
        { id: 'woodcraft', label: '在窗边拼木锁', place: '净善宫', times: ['afternoon'], durationMin: [20, 30], yields: 'sight' },
        '第三块木片磨得差不多了',
        30,
        t0,
      )
      memory.remember({
        kind: 'experience',
        text: '刚在巴扎听见一阵风铃声',
        about: [],
        sensitivity: 'open',
        tier: 'season',
        disclosable: 'volunteer',
        consented: false,
        source: 'life',
        provenance: 'L2_internal',
        threadKey: 'life',
        affect: 'curiosity',
        createdAt: '2026-12-08 14:30:00',
      })

      const requests: ChatRequest[] = []
      const chatModel: ChatModel = {
        id: 'fake',
        model: 'fake',
        async complete(req) {
          requests.push(req)
          return okResponse('<inner>行为:接话 | 独立判断:自然回招呼 | 口吻:轻快</inner>\n你好呀')
        },
      }
      const auxModel: ChatModel = {
        id: 'aux',
        model: 'fake',
        async complete() {
          return okResponse(JSON.stringify({ facts: [], affect: { kind: 'neutral', intensity: 0.3 }, happened: '', relationFeel: 'same' }))
        },
      }

      // 1) 群聊初见寒暄「你好纳西妲」：跳过语感锚点/记忆召回/首轮世界观，temperature=0.95，不泄漏活动细节，含群聊提示与抽象开口方式
      await runConversationTurn(
        { persona, store, body, memory, relations, chatModel, auxModel, tools: new InMemoryToolRegistry(), clock: { now: () => t0 }, random: () => 0.99 },
        { mode: 'chat', botId: 'nahida', threadKey: 'qq:group:g1', userId: 'u_clean', userName: '追夜', isGroup: true, text: '你好纳西妲' },
      )
      assert.equal(requests[0]!.temperature, 0.95)
      const tail1 = requests[0]!.messages.at(-1)!.content
      assert.doesNotMatch(tail1, /语感参考/)
      assert.doesNotMatch(tail1, /想起来的几件事/)
      assert.doesNotMatch(tail1, /相关世界记忆/)
      assert.doesNotMatch(tail1, /在窗边拼木锁|第三块木片|净善宫|巴扎/)
      assert.match(tail1, /手上正忙，回短点/)
      assert.match(tail1, /本轮开口方式.*顺口接一下对方昵称/)
      assert.match(tail1, /群聊尽量简短，不对全群抛问题，默认不刻意 @ 人/)

      // 2) 私聊寒暄：验证 <inner> 尾注已移除旧项与粉红大象清单，改为正向引导与跟随长度
      await runConversationTurn(
        { persona, store, body, memory, relations, chatModel, auxModel, tools: new InMemoryToolRegistry(), clock: { now: () => t0 }, random: () => 0.1 },
        { mode: 'chat', botId: 'nahida', threadKey: 'qq:private:u_sym', userId: 'u_sym', userName: '★灬☆そ', text: '嗨嗨' },
      )
      assert.equal(requests[1]!.temperature, 0.95)
      const tail2 = requests[1]!.messages.at(-1)!.content
      assert.doesNotMatch(tail2, /分享当下见闻|静静陪着|20–45 字|巴扎|净善宫|木头|你好呀，你是？/)
      assert.match(tail2, /回简短招呼，直接一条发完就好/)
      assert.match(tail2, /回复长度跟着对方走/)
      assert.match(tail2, /只接对方眼前这句话，不主动展开对方没问的背景/)

      // 3) 常规私聊明确询问「你在干嘛」：temperature=0.8，开启 includeActivityDetails=true，注入具体活动细节
      await runConversationTurn(
        { persona, store, body, memory, relations, chatModel, auxModel, tools: new InMemoryToolRegistry(), clock: { now: () => t0 }, random: () => 0.4 },
        { mode: 'chat', botId: 'nahida', threadKey: 'qq:private:u_sym', userId: 'u_sym', userName: '★灬☆そ', text: '你在干嘛呢' },
      )
      assert.equal(requests[2]!.temperature, 0.8)
      const tail3 = requests[2]!.messages.at(-1)!.content
      assert.match(tail3, /像真人敲回车那样中间空一行分开发/)
      assert.match(tail3, /在窗边拼木锁/)
      assert.match(tail3, /语感参考/)
    } finally {
      store.close()
    }
  })

  it('gates nickname opening style strictly to clean 1-8 char Chinese/English names and avoids example sentences', () => {
    assert.equal(isCleanNickname('追夜'), true)
    assert.equal(isCleanNickname('Alice'), true)
    assert.equal(isCleanNickname('★灬☆そ'), false)
    assert.equal(isCleanNickname('123456'), false)
    assert.equal(isCleanNickname('一个超过八个字符的昵称'), false)

    // 符号乱码昵称只有 3 种候选，roll=0.99 不会落到昵称分支
    const styleMessy = pickOpeningStyle({ isFirstMeeting: true, rawUserName: '★灬☆そ', rng: () => 0.99 })
    assert.doesNotMatch(styleMessy, /昵称/)
    assert.doesNotMatch(styleMessy, /你好呀|你是？/)

    // 干净中英文昵称开放第 4 种分支
    const styleClean = pickOpeningStyle({ isFirstMeeting: true, rawUserName: '小岚', rng: () => 0.95 })
    assert.match(styleClean, /昵称/)
  })

  it('detects high-similarity replies and consecutive same-structure questions without flagging natural particles', () => {
    // 自然口癖与短应答绝不拦截
    assert.equal(detectSelfRepetition(['嗯', '嗯']), null)
    assert.equal(detectSelfRepetition(['好呀', '好呀']), null)
    assert.equal(detectSelfRepetition(['今天风真轻呀', '刚才看到一只小猫呀']), null)
    assert.equal(detectSelfRepetition(['对了，你吃晚饭了吗？', '这部电影好看吗？']), null)

    // 最新两句整句高度相似（trigramJaccard > 0.6）触发提醒
    const simHint = detectSelfRepetition([
      '上午阳光挺不错的',
      '今天外面的风吹得树叶沙沙作响呀',
      '今天外面的风吹得树叶沙沙作响呢',
    ])
    assert.ok(simHint && simHint.includes('换个说法'))

    // 连续 2 轮同结构反问触发提醒
    const qHint = detectSelfRepetition([
      '刚泡了杯茶，你呢？',
      '刚看了会儿窗外，你呢？',
    ])
    assert.ok(qHint && qHint.includes('换个说法'))
  })

  it('inserts deterministic time-gap markers (>= 6h) in buildHistoryMessages without breaking Prefix Cache', () => {
    assert.equal(formatHistoryTimeGap(5.9 * 3_600_000), null)
    assert.equal(formatHistoryTimeGap(8 * 3_600_000), '[隔了8小时]')
    assert.equal(formatHistoryTimeGap(50 * 3_600_000), '[隔了2天]')

    const mk = (id: number, role: StoredMessage['role'], content: string, createdAt: string): StoredMessage => ({
      id,
      threadKey: 'qq:private:u1',
      role,
      userId: role === 'user' ? 'u1' : 'nahida',
      userName: role === 'user' ? '追夜' : '纳西妲',
      content,
      toolSummary: null,
      mediaJson: null,
      createdAt,
    })

    const history: StoredMessage[] = [
      mk(1, 'summary', '之前聊过天气', '2026-12-01 08:00:00'),
      mk(2, 'user', '晚上好', '2026-12-05 22:00:00'),
      mk(3, 'assistant', '晚上好呀', '2026-12-05 22:01:00'),
      mk(4, 'user', '早安', '2026-12-06 06:30:00'),
      mk(5, 'assistant', '早呀', '2026-12-06 06:31:00'),
      mk(6, 'user', '我回来啦', '2026-12-08 09:00:00'),
    ]

    const first = buildHistoryMessages(history, false)
    const second = buildHistoryMessages(history, false)
    // 严格确定性，保护 Prefix Cache
    assert.deepEqual(first, second)
    assert.deepEqual(first.map((m) => m.content), [
      '[早先对话梗概] 之前聊过天气',
      '晚上好',
      '晚上好呀',
      '[隔了8小时]',
      '早安',
      '早呀',
      '[隔了2天]',
      '我回来啦',
    ])
  })

  it('enforces 6-hour per-user cooldown on L2_internal recall using injected now clock', () => {
    const store = new SqliteSoulStore(':memory:')
    try {
      const memory = new MemoryEngine(store)
      const t0 = new Date('2026-12-08T10:00:00+08:00')
      memory.remember({
        kind: 'insight',
        text: '雨后的树叶尖上总会留着一颗亮晶晶的水珠',
        about: [],
        sensitivity: 'open',
        tier: 'season',
        disclosable: 'volunteer',
        consented: false,
        source: 'life',
        provenance: 'L2_internal',
        threadKey: 'life',
        affect: 'curiosity',
        createdAt: '2026-12-08 09:30:00',
      })
      memory.remember({
        kind: 'fact',
        text: '追夜最喜欢喝雨后新泡的绿茶',
        about: ['u1'],
        sensitivity: 'personal',
        tier: 'lasting',
        disclosable: 'when-asked',
        consented: false,
        source: 'private',
        provenance: 'L0_external',
        threadKey: 'qq:private:u1',
        affect: 'neutral',
        createdAt: '2026-12-08 09:00:00',
      })

      const recall = (listener: string, now: Date) => memory.recallForTurn({
        listener,
        tier: 'mid',
        isGroup: false,
        query: '雨后树叶水珠和绿茶',
        now,
        limit: 6,
        nameOf: (id) => (id === 'u1' ? '追夜' : '小岚'),
      })

      // t0：u1 首次命中该 L2 随想
      const r1 = recall('u1', t0)
      assert.match(r1.text, /水珠/)
      assert.match(r1.text, /绿茶/)

      // 2 小时后：u1 在 6h 冷却内不再重复召回同一条 L2，但 L0 外部记忆照常召回
      const t2h = new Date(t0.getTime() + 2 * 3_600_000)
      const r2 = recall('u1', t2h)
      assert.doesNotMatch(r2.text, /水珠/)
      assert.match(r2.text, /绿茶/)

      // 同一时间对另一位用户 u2 不受 u1 冷却影响
      const rOther = recall('u2', t2h)
      assert.match(rOther.text, /水珠/)

      // 6 小时后：u1 冷却解除，可再次召回
      const t6h = new Date(t0.getTime() + 6 * 3_600_000 + 60_000)
      const r3 = recall('u1', t6h)
      assert.match(r3.text, /水珠/)
    } finally {
      store.close()
    }
  })

  it('requires >= 18h for missing motive, injects recentChat/recentOutreaches without greeting anchor, and keeps delayed reply notice concise', async () => {
    const now = new Date('2026-12-08T18:00:00+08:00')
    // 17 小时未聊不触发 missing；18 小时及以上才触发
    const m17 = collectSocialMotives({
      now,
      promises: [],
      socialDesires: [],
      people: [{ userId: 'u1', name: '追夜', lastAtMs: now.getTime() - 17 * 3_600_000, stage: 'familiar' }],
    })
    assert.equal(m17.some((m) => m.kind === 'missing'), false)

    const m18 = collectSocialMotives({
      now,
      promises: [],
      socialDesires: [],
      people: [{ userId: 'u1', name: '追夜', lastAtMs: now.getTime() - 18.5 * 3_600_000, stage: 'familiar' }],
    })
    assert.equal(m18.some((m) => m.kind === 'missing' && m.userId === 'u1'), true)

    // composeOutreach：不注入 greeting.md 固定锚点与旧公式，注入 recentChat 和上 2 次主动记录
    const store = new SqliteSoulStore(':memory:')
    const dir = mkdtempSync(join(tmpdir(), 'zysoul-route-a-'))
    try {
      const persona = loadPersonaPack(NAHIDA_PACK_DIR)
      const outreachRequests: ChatRequest[] = []
      const fakeModel: ChatModel = {
        id: 'fake',
        model: 'fake',
        async complete(req) {
          outreachRequests.push(req)
          return okResponse('上次你说的面试准备得怎么样啦？')
        },
      }
      const res = await composeOutreach(
        { model: fakeModel, store, persona },
        {
          traceId: 'o_test',
          purpose: '好久没聊，想起上次提过的面试',
          relationFacts: '追夜（熟悉）',
          memoryFacts: '- 追夜这周有技术面试',
          bodyFacts: '和平常一样',
          recentChat: '追夜：这周四要面试，有点紧张\n你：准备挺充分的，放轻松点',
          recentOutreaches: ['上次在窗边吹风突然想到你', '前几天翻到一本有趣的小册子', '昨晚雨停后空气很清爽'],
          now,
        },
      )
      assert.ok(res)
      const sys = outreachRequests[0]!.messages[0]!.content
      const usr = outreachRequests[0]!.messages[1]!.content
      assert.doesNotMatch(sys, /优先顺手分享一件你最近刚做过的小事/)
      assert.doesNotMatch(usr, /平时开口的语气参考/)
      for (const g of persona.greeting.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean)) {
        assert.ok(!usr.includes(g), 'greeting.md anchor must not be injected into outreach prompt')
      }
      assert.match(usr, /你们最近聊过的几句[\s\S]*这周四要面试/)
      assert.match(usr, /你前两次主动发给对方的话[\s\S]*前几天翻到一本有趣的小册子[\s\S]*昨晚雨停后空气很清爽/)
      assert.doesNotMatch(usr, /上次在窗边吹风突然想到你/)

      // rhythm 忙完后延迟回复的 notice 改为简短的「刚忙完手上的事」，不再拼入活动名
      const pendingPrompts: string[] = []
      const chatModel: ChatModel = {
        id: 'chat',
        model: 'fake',
        async complete(req) {
          pendingPrompts.push(req.messages.at(-1)!.content)
          return okResponse('刚忙完，怎么啦')
        },
      }
      const soul = new Soul({
        botId: 'nahida',
        persona,
        store,
        chatModel,
        auxModel: fakeModel,
        tools: new InMemoryToolRegistry(),
        clock: { now: () => now },
      })
      soul.body.startActivity(
        { id: 'woodcraft', label: '拿木料和小刻刀做立体拼合锁', place: '净善宫', times: ['evening'], durationMin: [10, 15], yields: 'none' },
        '快拼好了',
        10,
        new Date(now.getTime() - 20 * 60_000),
      )
      store.addPendingReply({
        userId: 'u1',
        userName: '追夜',
        threadKey: 'qq:private:u1',
        text: '在吗',
        createdAt: '2026-12-08 17:50:00',
      })
      const transport: TransportPort = {
        id: 'fake',
        async start() {},
        async dispose() {},
        async send() {},
      }
      const cfg = ZysoulConfigSchema.parse({
        chatLlm: { baseUrl: 'https://example.com/v1', apiKey: 'k', model: 'm' },
        bots: [{
          id: 'nahida',
          dataDir: dir,
          access: { users: ['u1'], groups: [], admins: ['u1'] },
          proactivity: { enabled: false, allowlist: ['u1'] },
        }],
      }).bots[0]!
      const rhythm = createRhythm({
        bots: [{
          config: cfg,
          soul,
          diary: new DiaryBook(dir),
          credentials: new CredentialStore(join(dir, 'creds.json')),
          transport,
          takeRequestedCredential: () => null,
        }],
        queue: new SerialQueue(),
        clock: { now: () => now },
        startupGraceMs: 0,
      })
      await rhythm.tickOnce()
      assert.equal(pendingPrompts.length, 1)
      assert.match(pendingPrompts[0]!, /刚忙完手上的事/)
      assert.doesNotMatch(pendingPrompts[0]!, /立体拼合锁/)

      // rhythm life_spoke 自动带入最近 6 条对话与上 2 次主动记录
      store.appendMessage({
        threadKey: 'qq:private:u1',
        role: 'user',
        userId: 'u1',
        userName: '追夜',
        content: '下周要交毕业论文初稿啦',
        toolSummary: null,
        mediaJson: null,
        createdAt: '2026-12-07 10:00:00',
      })
      store.logTrace({ traceId: 'old1', event: 'life_spoke', level: 'info', data: { userId: 'u1', kind: 'missing', text: '第一次旧开场' } })
      store.logTrace({ traceId: 'old2', event: 'life_spoke', level: 'info', data: { userId: 'u1', kind: 'missing', text: '第二次旧开场' } })
      store.logTrace({ traceId: 'old3', event: 'life_spoke', level: 'info', data: { userId: 'u1', kind: 'missing', text: '第三次最近开场' } })

      const spokePrompts: string[] = []
      const speakAux: ChatModel = {
        id: 'speak-aux',
        model: 'fake',
        async complete(req) {
          const usr = req.messages[1]?.content ?? ''
          if (usr.includes('"do":"speak"')) {
            return okResponse(JSON.stringify({ do: 'speak', userId: 'u1' }))
          }
          spokePrompts.push(usr)
          return okResponse('初稿写得顺不顺呀？')
        },
      }
      const speakSoul = new Soul({
        botId: 'nahida',
        persona,
        store,
        chatModel,
        auxModel: speakAux,
        tools: new InMemoryToolRegistry(),
        clock: { now: () => now },
      })
      const speakCfg = ZysoulConfigSchema.parse({
        chatLlm: { baseUrl: 'https://example.com/v1', apiKey: 'k', model: 'm' },
        bots: [{
          id: 'nahida',
          dataDir: dir,
          access: { users: ['u1'], groups: [], admins: ['u1'] },
          proactivity: { enabled: true, allowlist: ['u1'] },
        }],
      }).bots[0]!
      const speakRhythm = createRhythm({
        bots: [{
          config: speakCfg,
          soul: speakSoul,
          diary: new DiaryBook(dir),
          credentials: new CredentialStore(join(dir, 'creds.json')),
          transport,
          takeRequestedCredential: () => null,
        }],
        queue: new SerialQueue(),
        clock: { now: () => now },
        random: () => 0.01,
        wanderProbability: 0,
        startupGraceMs: 0,
      })
      await speakRhythm.tickOnce()
      assert.equal(spokePrompts.length, 1)
      assert.match(spokePrompts[0]!, /毕业论文初稿/)
      assert.match(spokePrompts[0]!, /第二次旧开场[\s\S]*第三次最近开场/)
      assert.doesNotMatch(spokePrompts[0]!, /第一次旧开场/)
      const latestTrace = store.recentTraces(1, 'life_spoke')[0]
      assert.equal(latestTrace?.data.text, '初稿写得顺不顺呀？')
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('formats explicit Chinese day periods and injects a cross-period gap cue after overnight silence', async () => {
    assert.equal(dayPeriodZh(new Date('2026-12-09T00:05:00+08:00')), '凌晨')
    assert.equal(dayPeriodZh(new Date('2026-12-09T06:30:00+08:00')), '清晨')
    assert.equal(dayPeriodZh(new Date('2026-12-09T10:45:00+08:00')), '上午')
    assert.equal(dayPeriodZh(new Date('2026-12-09T12:15:00+08:00')), '中午')
    assert.equal(dayPeriodZh(new Date('2026-12-09T15:30:00+08:00')), '下午')
    assert.equal(dayPeriodZh(new Date('2026-12-09T18:20:00+08:00')), '傍晚')
    assert.equal(dayPeriodZh(new Date('2026-12-09T21:00:00+08:00')), '晚上')
    assert.equal(dayPeriodZh(new Date('2026-12-09T23:30:00+08:00')), '深夜')
    assert.equal(formatLocalClock(new Date('2026-12-09T10:45:31+08:00')), '2026-12-09 周三 上午 10:45')

    const store = new SqliteSoulStore(':memory:')
    try {
      const persona = loadPersonaPack(NAHIDA_PACK_DIR)
      const body = new BodyEngine(store)
      const memory = new MemoryEngine(store)
      const relations = new RelationEngine(store)
      const requests: ChatRequest[] = []
      const chatModel: ChatModel = {
        id: 'fake',
        model: 'fake',
        async complete(req) {
          requests.push(req)
          return okResponse('上午好呀')
        },
      }
      store.appendMessage({
        threadKey: 'qq:private:u_night',
        role: 'user',
        userId: 'u_night',
        userName: '★灬☆そ',
        content: '你好',
        toolSummary: null,
        mediaJson: null,
        createdAt: '2026-12-09 00:05:51',
      })
      store.appendMessage({
        threadKey: 'qq:private:u_night',
        role: 'assistant',
        userId: 'nahida',
        userName: '纳西妲',
        content: '你好呀，这么晚了还不睡',
        toolSummary: null,
        mediaJson: null,
        createdAt: '2026-12-09 00:05:51',
      })

      // 1) 隔夜 10:45 重连：带上「上午 10:45」与「距上一条消息已隔 11 小时，现在已是上午」
      const morning = new Date('2026-12-09T10:45:31+08:00')
      await runConversationTurn(
        { persona, store, body, memory, relations, chatModel, auxModel: null, tools: new InMemoryToolRegistry(), clock: { now: () => morning }, random: () => 0.7 },
        { mode: 'chat', botId: 'nahida', threadKey: 'qq:private:u_night', userId: 'u_night', userName: '★灬☆そ', text: '你好' },
      )
      const tailMorning = requests[0]!.messages.at(-1)!.content
      assert.match(tailMorning, /现在时间：2026-12-09 周三 上午 10:45（距上一条消息已隔 11 小时，现在已是上午；私聊/)

      // 2) 11 秒后连续追问：不再显示跨时段间隔提示，但仍明确标出「上午 10:45」
      const followUp = new Date('2026-12-09T10:45:42+08:00')
      await runConversationTurn(
        { persona, store, body, memory, relations, chatModel, auxModel: null, tools: new InMemoryToolRegistry(), clock: { now: () => followUp }, random: () => 0.7 },
        { mode: 'chat', botId: 'nahida', threadKey: 'qq:private:u_night', userId: 'u_night', userName: '★灬☆そ', text: '现在几点了？' },
      )
      const tailFollow = requests[1]!.messages.at(-1)!.content
      assert.match(tailFollow, /现在时间：2026-12-09 周三 上午 10:45（私聊/)
      assert.doesNotMatch(tailFollow, /距上一条消息已隔/)
    } finally {
      store.close()
    }
  })
})
