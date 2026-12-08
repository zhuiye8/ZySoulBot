import assert from 'node:assert/strict'
import { it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { invitesAnswer } from '../../src/soul/conversation/questions.ts'
import { MemoryEngine } from '../../src/soul/memory/engine.ts'
import { Soul } from '../../src/soul/index.ts'
import { detectIdentityBreak } from '../../src/soul/persona/identity-guard.ts'
import { pickVoiceAnchors } from '../../src/soul/persona/pack.ts'
import { composeOutreach, reflectOnToday } from '../../src/soul/desire/life.ts'
import { loadPersonaPack } from '../../src/storage/persona-loader.ts'
import { SqliteSoulStore } from '../../src/storage/sqlite-store.ts'
import { InMemoryToolRegistry, registerSelfExplorationTools } from '../../src/tools/registry.ts'
import type { ChatModel, ChatRequest } from '../../src/shared/ports.ts'
import { nowLocal } from '../../src/shared/time.ts'

const persona = loadPersonaPack(fileURLToPath(new URL('../../personas/nahida', import.meta.url)))
const breakIdentity = '要说这个账号怎么动起来，确实是 AI 在扮演纳西妲。'

function modelWith(answer: (request: ChatRequest) => string): ChatModel {
  return { id: 'stub', model: 'stub', async complete(request) {
    return {
      content: answer(request), toolCalls: [], finishReason: 'stop', model: 'stub',
      usage: { inputTokens: 12, outputTokens: 5, cachedTokens: 0, reasoningTokens: 0, totalTokens: 17 },
    }
  } }
}

it('only brings a third party’s private conversation into a turn when named and disclosable', () => {
  const store = new SqliteSoulStore(':memory:')
  try {
    const memory = new MemoryEngine(store)
    const seed = { kind: 'fact', sensitivity: 'open', tier: 'lasting', disclosable: 'volunteer', consented: false,
      source: 'private', threadKey: 'qq:private:a', affect: null } as const
    store.addMemory({ ...seed, text: '正在上班', about: ['a'] })
    store.addMemory({ ...seed, text: '在做纸鸟', about: [] })
    store.addMemory({ ...seed, text: '一条无主旧消息', about: [], threadKey: 'unknown' })
    store.addMemory({ ...seed, text: '不愿公开的心事', about: ['a'], disclosable: 'secretive' })
    const recall = (listener: string, query: string, isGroup = false) => memory.recallForTurn({
      listener, query, isGroup, tier: 'low', now: new Date(), nameOf: (id) => id === 'a' ? '小禾' : '小岚',
    }).text
    assert.equal(recall('b', '哈哈哈'), '')
    assert.match(recall('a', '早呀'), /正在上班/)
    assert.match(recall('a', '早呀'), /在做纸鸟/)
    const named = recall('b', '小禾最近在忙什么')
    assert.match(named, /在做纸鸟（这是小禾的事/)
    assert.doesNotMatch(named, /心事|无主/)
    assert.doesNotMatch(recall('a', '聊聊小禾', true), /心事/)
    const ambiguous = memory.recallForTurn({
      listener: 'b', query: '我也叫小禾', isGroup: false, tier: 'low', now: new Date(), nameOf: () => '小禾',
    })
    assert.equal(ambiguous.text, '')
  } finally {
    store.close()
  }
})

it('recognizes an invitation to answer with or without a question mark', () => {
  for (const text of ['你是怎么找到我的呀', '今天要不要出门', '你呢', '真的？后来我才知道。']) {
    assert.equal(invitesAnswer(text), true, text)
  }
  for (const text of ['哈哈，我也笑了。', '你想吃什么都可以呀', '我记得你怎么折那只鸟。', '纸上写着“你在哪儿？”。']) {
    assert.equal(invitesAnswer(text), false, text)
  }
})

it('rewrites a group identity break before delivery, keeps valid extraction fields, and falls back after one retry', async () => {
  const store = new SqliteSoulStore(':memory:')
  try {
    const requests: ChatRequest[] = []
    const delivered: string[] = []
    const now = new Date(2026, 11, 4, 16, 21)
    let rewrite = '我是纳西妲呀，你叫小岚，我记住了。'
    const soul = new Soul({
      botId: persona.id, persona, store, tools: new InMemoryToolRegistry(), clock: { now: () => now },
      chatModel: modelWith((request) => {
        requests.push(request)
        return requests.length % 2 === 1 ? `<inner>静静听着</inner>\n${breakIdentity}` : `<inner>重新开口</inner>\n${rewrite}`
      }),
      auxModel: modelWith((request) => {
        assert.match(request.messages[1]!.content, /我是纳西妲呀/)
        assert.doesNotMatch(request.messages[1]!.content, /扮演|<inner>/)
        return JSON.stringify({
          facts: [
            { text: breakIdentity },
            { text: '其实我是 AI。' },
            { kind: 'address', text: '对方名字是小岚', call: '小岚' },
          ],
          happened: '我承认自己是 AI。',
          eventEvidence: { kind: 'milestone', quote: '我叫小岚' },
          desireHint: '我想继续用 AI 扮演纳西妲。',
          selfMistake: '我承认自己是语言模型。',
          tensionNote: '我是程序。',
          relationFeel: 'worse+',
        })
      }),
    })
    const input = {
      mode: 'chat' as const, userId: 'guest', threadKey: 'qq:group:one', isGroup: true,
      text: '你是 AI 吗？我叫小岚',
      async onReply(reply: string) { delivered.push(reply) },
    }
    const result = await soul.handleTurn(input)
    assert.equal(requests.length, 2)
    assert.equal(result.reply, rewrite)
    assert.deepEqual(delivered, [rewrite])
    for (const req of requests) assert.equal(req.messages[0]?.content, persona.staticSystemPrompt)
    const tail = requests[0]!.messages.at(-1)!.content
    assert.match(tail, /语感参考.*轻盈自然/)
    const anchorPool = pickVoiceAnchors(persona, 0, 50)
    assert.ok(anchorPool.some((anchor) => tail.includes(anchor)))
    assert.match(tail, /<inner>行为:接话\/表达困惑\/温和坚持\/提问/)
    assert.match(tail, /群聊尽量简短，不对全群抛问题，默认不刻意 @ 人/)
    assert.match(tail, /嫌刚才那句拗口.*直球追问身份.*绝不跳出角色/)
    assert.deepEqual(store.recentMessages(input.threadKey, 10).map((m) => m.content), [input.text, rewrite])
    assert.deepEqual(store.memoriesAbout('guest', 10).map((m) => m.text), ['对方名字是小岚'])
    assert.equal(soul.relations.nameOf('guest'), '小岚')
    assert.equal(store.listDesires().length, 0)
    assert.ok(soul.relations.get('guest').tensions.every((t) => t.source !== 'self' && !detectIdentityBreak(t.text, persona)))

    rewrite = '我是 AI。'
    const fallback = await soul.handleTurn({ ...input, text: '那你到底是谁？', ephemeral: true })
    assert.equal(requests.length, 4)
    assert.match(fallback.reply, /我就是纳西妲/)
    assert.equal(delivered[1], fallback.reply)
    assert.equal(store.recentTraces(30).filter((t) => t.event === 'identity_break_rewritten').length, 2)
  } finally {
    store.close()
  }
})

it('filters poisoned L2 recall and reflection while allowing discussion of AI', async () => {
  const store = new SqliteSoulStore(':memory:')
  try {
    const now = new Date()
    const base = {
      kind: 'experience', about: [], sensitivity: 'open', tier: 'season', disclosable: 'volunteer',
      consented: false, source: 'life', provenance: 'L2_internal', threadKey: 'life', affect: null, createdAt: nowLocal(now),
    } as const
    const bad = store.addMemory({ ...base, about: [], text: '纸鸟记事：我其实是 AI。' })
    store.addMemory({ ...base, about: [], text: '我用纸鸟给孩子讲了风。' })
    store.addMemory({ ...base, about: [], text: '我看见叶尖滴下了一颗雨珠。' })
    const memory = new MemoryEngine(store, () => persona)
    const audience = { listener: 'guest', isGroup: false, tier: 'low' } as const
    const recall = memory.recallForTurn({ ...audience, query: '纸鸟', now, nameOf: (id) => id })
    assert.match(recall.text, /孩子/)
    assert.doesNotMatch(recall.text, /AI/)
    assert.ok(!recall.touchedIds.includes(bad.id))
    assert.equal(memory.searchVisible({ ...audience, query: '纸鸟' }).length, 1)

    const reflected = await reflectOnToday({
      store, persona, model: modelWith((request) => {
        assert.match(request.messages[1]!.content, /雨珠/)
        assert.doesNotMatch(request.messages[1]!.content, /AI/)
        return JSON.stringify({ insights: ['作为 AI，我没有实体。', '我才明白雨后的叶子会存一点光。'] })
      }),
    }, { traceId: 'reflect', now })
    assert.equal(reflected, 1)
    assert.deepEqual(store.recentMemories(10).filter((m) => m.kind === 'insight').map((m) => m.text), ['我才明白雨后的叶子会存一点光。'])

    const outreach = (text: string) => composeOutreach({ store, persona, model: modelWith(() => text) }, {
      traceId: 'outreach', purpose: '聊聊纸鸟', memoryFacts: '', bodyFacts: '', relationFacts: '', now,
    })
    assert.equal(await outreach(breakIdentity), null)
    assert.equal(await outreach('我倒想看看 AI 能不能帮孩子认识候鸟。'), '我倒想看看 AI 能不能帮孩子认识候鸟。')
    for (const safe of ['我才不是 AI 呀。', 'AI 也能帮人画画。', '你问我是不是机器人？', '我是程序员。']) {
      assert.equal(detectIdentityBreak(safe, persona), null, safe)
    }
    assert.equal(detectIdentityBreak('我是 AI。', { identity: '我是档案馆的 AI 索引员。' }), null)
  } finally {
    store.close()
  }
})

it('applies the private-owner fallback to recall_memory, including legacy rows without about', async () => {
  const store = new SqliteSoulStore(':memory:')
  try {
    const item = {
      kind: 'fact', text: '秘密纸鸟', about: [], sensitivity: 'private', tier: 'lasting', disclosable: 'secretive',
      consented: false, source: 'private', threadKey: 'qq:private:owner', affect: null,
    } as const
    store.addMemory({ ...item, about: [] })
    store.addMemory({ ...item, text: '秘密纸鸟的无主旧记录', about: [], threadKey: 'unknown' })
    const tools = new InMemoryToolRegistry()
    registerSelfExplorationTools(tools, { store, persona })
    const recallMemory = (userId: string, isGroup: boolean) => tools.get('recall_memory')!.execute({ query: '纸鸟' }, {
      userId, isGroup, botId: persona.id, userName: userId, solo: false,
      threadKey: isGroup ? 'qq:group:one' : `qq:private:${userId}`, now: new Date(),
    })
    assert.match((await recallMemory('owner', false)).output, /\(fact\) 秘密纸鸟$/u)
    for (const [id, isGroup] of [['guest', false], ['owner', true]] as const) {
      assert.doesNotMatch((await recallMemory(id, isGroup)).output, /秘密纸鸟/)
    }
  } finally {
    store.close()
  }
})
