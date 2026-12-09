import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { extractImages, extractRich, extractText, isAtMe, threadKeyOf } from '../../src/transport/onebot11/routing.ts'
import { splitReply } from '../../src/transport/onebot11/deliver.ts'
import { ZysoulConfigSchema } from '../../src/shared/config.ts'
import { createApp } from '../../src/app.ts'
import { computeBubbleDelayMs, createOneBot11Transport } from '../../src/transport/onebot11/adapter.ts'
import type { WsLike } from '../../src/transport/onebot11/adapter.ts'
import type { ChatModel, ChatRequest, ChatResponse } from '../../src/shared/ports.ts'

class FakeWs extends EventEmitter implements WsLike {
  readyState: number = WebSocket.OPEN
  failAt = -1
  sent: Array<{ action: string; params: Record<string, unknown>; echo?: string }> = []

  send(data: string): void {
    const parsed = JSON.parse(data) as { action: string; params: Record<string, unknown>; echo?: string }
    this.sent.push(parsed)
    const status = this.sent.length === this.failAt ? 'failed' : 'ok'
    if (parsed.echo) {
      queueMicrotask(() => {
        this.emit('message', JSON.stringify({ status, data: { message_id: 1 }, echo: parsed.echo }))
      })
    }
  }

  close(): void {
    this.readyState = WebSocket.CLOSED
    this.emit('close')
  }

  triggerOpen(): void {
    this.emit('open')
  }

  pushEvent(ev: Record<string, unknown>): void {
    this.emit('message', JSON.stringify(ev))
  }
}

describe('OneBot11 routing & bubble splitting', () => {
  it('parses segments, images, rich cards, and @me accurately', () => {
    const ev = {
      post_type: 'message',
      message_type: 'group' as const,
      group_id: 888,
      user_id: 123,
      sender: { card: '追夜' },
      message: [
        { type: 'at', data: { qq: '3164305169' } },
        { type: 'text', data: { text: ' 看看这张图 ' } },
        { type: 'image', data: { url: 'https://img.example.com/a.png' } },
        { type: 'share', data: { title: '须弥攻略', url: 'https://example.com' } },
      ],
    }
    assert.equal(threadKeyOf(ev), 'qq:group:888')
    assert.equal(isAtMe(ev, '3164305169'), true)
    assert.equal(extractText(ev.message), '看看这张图')
    assert.deepEqual(extractImages(ev.message), ['https://img.example.com/a.png'])
    const rich = extractRich(ev.message, '3164305169')
    assert.equal(rich.attachments[0]?.kind, 'share')
    assert.match(rich.textExtra, /须弥攻略/)
  })

  it('respects paragraph breaks, clears Markdown and keeps list items together', () => {
    const bubbles = splitReply('**今天**风不大。\n\n- 逛市集\n- 看花\n\n你要一起去吗？')
    assert.equal(bubbles.length, 3)
    assert.equal(bubbles[0], '今天风不大')
    assert.equal(bubbles[1], '- 逛市集\n- 看花')
    assert.equal(bubbles[2], '你要一起去吗？')
  })

  it('separates a trailing question and keeps verses, lists and long text intact', () => {
    const question = '我不记得见过你。要说以前透过虚空也看过许多人的日子，可那算不上认识。你是怎么称呼的呀？'
    const verse = '风吹过树梢，\n窗边的灯亮了。\n\n光落在手心，\n是你留的小星星。'
    const longThought = '还有一件事得慢慢讲。'.repeat(70)
    assert.deepEqual(splitReply(question), [
      '我不记得见过你 要说以前透过虚空也看过许多人的日子，可那算不上认识', '你是怎么称呼的呀？',
    ])
    assert.deepEqual(splitReply('唔……你是怎么称呼的呀？'), ['唔……你是怎么称呼的呀？'])
    for (const reply of [verse, longThought, '- 择一片叶子\n\n- 挑一朵花', '我想起两件事：\n\n1. 看花。\n2. 找叶子。']) {
      assert.deepEqual(splitReply(reply), [reply])
    }
  })

  it('soft splits at sentence boundaries and caps notifications at four', () => {
    const paragraphs = '第一件事。\n\n第二件事。\n\n第三件事。'
    assert.deepEqual(splitReply(paragraphs, { maxBubbles: 2 }), ['第一件事', '第二件事。\n\n第三件事。'])
    assert.deepEqual(splitReply('落叶。花开啦！', { maxChars: 4 }), ['落叶', '花开啦！'])
    assert.deepEqual(splitReply('这句很长也应该完整。花开啦！', { maxChars: 4 }), ['这句很长也应该完整。', '花开啦！'])
    const sentence = `${'还要慢慢说'.repeat(10)}。`
    assert.deepEqual(splitReply(sentence + sentence), [sentence.slice(0, -1), sentence.slice(0, -1)])
    assert.equal(splitReply(paragraphs.repeat(3), { maxBubbles: 8 }).length, 4)
  })

  it('protects raw fenced code before Markdown cleanup and softens only short unquoted speech', () => {
    const code = "    __name__ = 'seed'\r\n    # 注释。\r\n\r\n    print(__name__)"
    const fenced = '```python\r\n' + code + '\r\n```'
    assert.deepEqual(splitReply('**看这里**。\n\n' + fenced + '\n\n好啦。再等等……'), [
      '看这里', code, '好啦 再等等……',
    ])
    assert.deepEqual(splitReply('代码如下：\n\n' + fenced), ['代码如下：\n\n' + code])
    assert.deepEqual(splitReply('写着「别着急。再等等。」。\n\n好啊！慢慢来～'), [
      '写着「别着急。再等等。」。', '好啊！慢慢来～',
    ])
  })

  it('splits colloquial trailing questions and 45+ char multi-sentence prose without breaking short statements', () => {
    // 截图复现：模型没空行且反问没打问号（带句号或空格分隔）都能轻兜底拆开
    assert.deepEqual(
      splitReply('我是纳西妲，须弥的草神，人们也叫我小吉祥草王。你呢，怎么称呼你才好呀，这名字我念不太出来'),
      ['我是纳西妲，须弥的草神，人们也叫我小吉祥草王', '你呢，怎么称呼你才好呀，这名字我念不太出来'],
    )
    assert.deepEqual(
      splitReply('我是纳西妲，须弥的草神，人们也叫我小吉祥草王 你呢，怎么称呼你才好呀，这名字我念不太出来'),
      ['我是纳西妲，须弥的草神，人们也叫我小吉祥草王', '你呢，怎么称呼你才好呀，这名字我念不太出来'],
    )
    assert.deepEqual(
      splitReply('这歌调子挺轻快的。你平时也爱听这种吗'),
      ['这歌调子挺轻快的', '你平时也爱听这种吗'],
    )
    assert.deepEqual(
      splitReply('辛苦啦，这个点才下班。手边有甜的东西吗，吃点再睡会舒服些'),
      ['辛苦啦，这个点才下班', '手边有甜的东西吗，吃点再睡会舒服些'],
    )
    assert.deepEqual(
      splitReply('我是纳西妲，须弥的草神。不过你这么晚来问这个，是对神明感兴趣，还是单纯睡不着呀'),
      ['我是纳西妲，须弥的草神', '不过你这么晚来问这个，是对神明感兴趣，还是单纯睡不着呀'],
    )
    // 超过 45 字的两句陈述也会在句界自然轻拆
    assert.deepEqual(
      splitReply('今天下午风挺轻的，我刚在窗边听了一会儿雨声。等会儿打算去泡杯热茶，顺便把昨晚没看完的书翻完。'),
      ['今天下午风挺轻的，我刚在窗边听了一会儿雨声', '等会儿打算去泡杯热茶，顺便把昨晚没看完的书翻完'],
    )
    // 非问句的否定/不定代词短语、极短空格前缀、以及简短两句不被误拆
    assert.deepEqual(
      splitReply('风挺轻的。今天没什么事，随便逛逛。'),
      ['风挺轻的 今天没什么事，随便逛逛'],
    )
    assert.deepEqual(
      splitReply('你 吃了吗'),
      ['你 吃了吗'],
    )
  })

  it('computes dynamic bubble delay clamped to [600, 2500] with natural jitter', async () => {
    // 极短气泡不低于 600ms
    assert.equal(computeBubbleDelayMs('嗯', () => 0), 600)
    assert.equal(computeBubbleDelayMs('', () => 0), 600)
    assert.ok(computeBubbleDelayMs('嗯', () => 1) >= 600)

    // 长气泡封顶 2500ms
    const longText = '这句话特别长用来测试气泡打字延迟上限会不会超过两千五百毫秒'.repeat(3)
    assert.equal(computeBubbleDelayMs(longText, () => 0), 2500)
    assert.equal(computeBubbleDelayMs(longText, () => 1), 2500)

    // 中等长度气泡随字数增长且不同随机种子产生自然抖动
    const shortMid = computeBubbleDelayMs('你好呀今天吃了吗', () => 0.5)
    const longerMid = computeBubbleDelayMs('今天下午风不大，刚路过街角顺手买了点甜点', () => 0.5)
    assert.ok(shortMid >= 600 && shortMid <= 2500)
    assert.ok(longerMid > shortMid && longerMid <= 2500)

    const lowJitter = computeBubbleDelayMs('今天晚上想吃点什么', () => 0.1)
    const highJitter = computeBubbleDelayMs('今天晚上想吃点什么', () => 0.9)
    assert.ok(highJitter > lowJitter)

    // 显式传 bubbleDelayMs: 0 可快速跳过延迟，避免拖慢单测
    const fakeWs = new FakeWs()
    const transport = createOneBot11Transport({
      botId: 'test',
      url: 'ws://127.0.0.1:3003',
      bubbleDelayMs: 0,
      onMessage: () => {},
      wsFactory: () => {
        queueMicrotask(() => fakeWs.triggerOpen())
        return fakeWs
      },
    })
    try {
      await transport.start()
      const t0 = Date.now()
      await transport.send(
        { messageType: 'private', userId: '10001' },
        { type: 'text', text: '第一句。\n\n第二句。' },
      )
      assert.equal(fakeWs.sent.length, 2)
      assert.ok(Date.now() - t0 < 500)
    } finally {
      await transport.dispose()
    }
  })

  it('uses relaxed private batching defaults to avoid cutting off multi-message users', () => {
    const cfg = ZysoulConfigSchema.parse({
      chatLlm: { baseUrl: 'https://example.com/v1', apiKey: 'test', model: 'fake' },
      bots: [{ id: 'nahida', dataDir: '/tmp/nahida' }],
    })
    assert.equal(cfg.bots[0]!.batch.privateQuietMs, 3000)
    assert.equal(cfg.bots[0]!.batch.privateMaxWaitMs, 9000)
  })
})

describe('createApp full offline integration (OneBot11 -> Soul -> Tool -> Reply + Attention)', () => {
  it('handles private message through WS, invokes reply, and respects busy later decision', async () => {
    let wsInstance: FakeWs | null = null
    let chatTurnCount = 0

    const fakeChat: ChatModel = {
      id: 'fake-chat',
      model: 'fake',
      async complete(_req: ChatRequest): Promise<ChatResponse> {
        chatTurnCount += 1
        return {
          content: '风挺轻的，今天适合出门走走。',
          toolCalls: [],
          finishReason: 'stop',
          usage: { inputTokens: 1000, cachedTokens: 800, outputTokens: 20, reasoningTokens: 0, totalTokens: 1020 },
          model: 'fake',
        }
      },
    }

    const fakeAux: ChatModel = {
      id: 'fake-aux',
      model: 'fake-aux',
      async complete(req: ChatRequest): Promise<ChatResponse> {
        const sys = req.messages[0]?.content ?? ''
        if (sys.includes('now|later|ignore')) {
          return {
            content: '{"decision":"later","reason":"正在削木锁"}',
            toolCalls: [],
            finishReason: 'stop',
            usage: { inputTokens: 120, cachedTokens: 0, outputTokens: 15, reasoningTokens: 0, totalTokens: 135 },
            model: 'fake-aux',
          }
        }
        return {
          content: '{"facts":[],"affect":{"kind":"neutral","intensity":0.2},"happened":"","relationFeel":"same","signalKind":"chat","desireHint":""}',
          toolCalls: [],
          finishReason: 'stop',
          usage: { inputTokens: 150, cachedTokens: 0, outputTokens: 30, reasoningTokens: 0, totalTokens: 180 },
          model: 'fake-aux',
        }
      },
    }

    const tempDataDir = mkdtempSync(join(tmpdir(), 'zysoul-app-'))
    const cfg = ZysoulConfigSchema.parse({
      chatLlm: { baseUrl: 'https://example.com/v1', apiKey: 'test', model: 'fake' },
      bots: [{
        id: 'nahida',
        dataDir: tempDataDir,
        personaDir: fileURLToPath(new URL('../../personas/nahida', import.meta.url)),
        selfId: '3164305169',
        napcatWs: 'ws://127.0.0.1:3003',
        access: { users: ['1563359387'], groups: [], admins: ['1563359387'] },
        batch: { privateQuietMs: 0, privateMaxWaitMs: 50, groupQuietMs: 0, groupMaxWaitMs: 50, groupExtendMs: 10, groupMaxExtensions: 0 },
      }],
    })

    const app = createApp(cfg, {
      inMemoryDb: true,
      chatModelOverride: fakeChat,
      auxModelOverride: fakeAux,
      wsFactory: () => {
        wsInstance = new FakeWs()
        queueMicrotask(() => wsInstance?.triggerOpen())
        return wsInstance
      },
    })

    try {
      await app.start()
      assert.ok(wsInstance)
      const ws = wsInstance as FakeWs

      // 1) 未授权用户被直接拦截，不落库也不调用模型
      ws.pushEvent({
        post_type: 'message',
        message_type: 'private',
        user_id: 999999,
        sender: { nickname: '陌生人' },
        message: [{ type: 'text', data: { text: '你好' } }],
      })
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(chatTurnCount, 0)

      // 2) 授权用户发私聊 → 正常走 Soul 并经 WS 回发
      ws.pushEvent({
        post_type: 'message',
        message_type: 'private',
        user_id: 1563359387,
        sender: { nickname: '追夜' },
        message: [{ type: 'text', data: { text: '今天外面天气舒服吗？' } }],
      })
      await new Promise((r) => setTimeout(r, 60))
      assert.equal(chatTurnCount, 1)
      const sentPrivate = ws.sent.filter((s) => s.action === 'send_private_msg')
      assert.equal(sentPrivate.length, 1)

      // 3) 她正忙着做活动 → 注意力决策判 later → 不立即回，持久存进 soul.db pending_replies
      const bot = app.bots[0]!
      bot.soul.body.startActivity(bot.soul.persona.activities[2]!, '第三面槽偏了', 40)
      ws.pushEvent({
        post_type: 'message',
        message_type: 'private',
        user_id: 1563359387,
        sender: { nickname: '追夜' },
        message: [{ type: 'text', data: { text: '在干嘛呢' } }],
      })
      await new Promise((r) => setTimeout(r, 60))
      assert.equal(chatTurnCount, 1, 'later decision must not trigger immediate reply')
      const pendings = bot.store.listPendingReplies()
      assert.equal(pendings.length, 1)
      assert.equal(pendings[0]!.text, '在干嘛呢')
    } finally {
      await app.dispose()
      rmSync(tempDataDir, { recursive: true, force: true })
    }
  })
})

it('keeps group authors separate and remembers only acknowledged text when QQ refuses delivery', async () => {
  const turns: string[] = []
  const attachedImages: string[][] = []
  const extractions: string[] = []
  const usage = { inputTokens: 1, cachedTokens: 0, outputTokens: 1, reasoningTokens: 0, totalTokens: 2 }
  const answer = (content: string): ChatResponse => ({ content, toolCalls: [], finishReason: 'stop', model: 'offline', usage })
  let reply = '我听见了。'
  const chat: ChatModel = {
    id: 'chat', model: 'offline',
    async complete(req) {
      const incoming = req.messages.at(-1)!
      if (incoming.role === 'user') {
        turns.push(incoming.content)
        attachedImages.push((incoming.images ?? []).map((image) => image.data))
        if (incoming.content.includes('请记心事')) {
          return { ...answer(''), finishReason: 'tool_calls', toolCalls: [{
            id: 'thought', name: 'note_thought', arguments: JSON.stringify({ want: '想弄明白折纸', why: '有人问到纸鹤' }),
          }] }
        }
      }
      return answer(reply)
    },
  }
  const aux: ChatModel = {
    id: 'aux', model: 'offline',
    async complete(req) {
      extractions.push(req.messages.at(-1)!.content)
      return answer(JSON.stringify({ facts: [{ kind: 'preference', text: '对方爱喝桂花茶' }] }))
    },
  }
  const dir = mkdtempSync(join(tmpdir(), 'zysoul-batch-ack-'))
  const ws = new FakeWs()
  const app = createApp(ZysoulConfigSchema.parse({
    chatLlm: { baseUrl: 'https://example.test', apiKey: 'offline', model: 'offline' },
    bots: [{
      id: 'test', selfId: '9', napcatWs: 'ws://127.0.0.1:3003', dataDir: dir,
      asr: { provider: 'openai', baseUrl: 'https://asr.test', apiKey: 'offline' },
      personaDir: fileURLToPath(new URL('../../personas/nahida', import.meta.url)),
      batch: { groupQuietMs: 8, groupMaxWaitMs: 40, groupMaxExtensions: 0, privateQuietMs: 0 },
    }],
  }), {
    inMemoryDb: true, listenAdmin: false, chatModelOverride: chat, auxModelOverride: aux,
    async fetchImpl(url) {
      const path = String(url)
      if (path.endsWith('/audio/transcriptions')) return Response.json({ text: '我还练羽毛球' })
      if (path.endsWith('/voice')) return new Response(new Uint8Array([7]))
      if (path.endsWith('/unavailable')) return new Response(null, { status: 404 })
      const pixels = Buffer.from(path.endsWith('/tea') ? 'tea' : 'sport')
      return new Response(pixels, { headers: { 'content-type': 'image/png' } })
    },
    wsFactory() { queueMicrotask(() => ws.triggerOpen()); return ws },
  })
  const send = (user: number, text: string, group: boolean, atMe = false, extras: Array<{ type: string; data: { url: string } }> = []) => ws.pushEvent({
    post_type: 'message', message_type: group ? 'group' : 'private', user_id: user,
    ...(group ? { group_id: 88 } : {}), sender: { nickname: '同名' },
    message: [...(atMe ? [{ type: 'at', data: { qq: '9' } }] : []), { type: 'text', data: { text } }, ...extras],
  })
  const drain = () => app.queue.enqueue('test', async () => {})
  try {
    await app.start()
    const store = app.bots[0]!.store
    send(1, '我爱喝茶', true, true, [{ type: 'image', data: { url: 'https://media.test/unavailable' } }])
    send(2, '我打网球', true, false, [
      { type: 'image', data: { url: 'https://media.test/sport' } },
      { type: 'record', data: { url: 'https://media.test/voice' } },
    ])
    send(1, '尤其爱桂花茶', true, false, [{ type: 'image', data: { url: 'https://media.test/tea' } }])
    send(2, '我也打篮球', true)
    await new Promise((resolve) => setTimeout(resolve, 50))
    await drain()
    assert.equal(turns.length, 1)
    assert.match(turns[0]!, /本轮接同名（发言人1）的话/)
    assert.match(turns[0]!, /同名（发言人1）: 我爱喝茶\n同名（发言人2）: 我打网球 我还练羽毛球\n同名（发言人1）: 尤其爱桂花茶\n同名（发言人2）: 我也打篮球/)
    assert.match(turns[0]!, /附图发送者（按图片顺序）：同名（发言人2）、同名（发言人1）/)
    assert.deepEqual(attachedImages[0]!.map((data) => Buffer.from(data, 'base64').toString()), ['sport', 'tea'])
    assert.deepEqual(store.recentMessages('qq:group:88', 10).filter((m) => m.role === 'user').map((m) => [m.userId, m.content]), [
      ['1', '我爱喝茶'], ['2', '我打网球 我还练羽毛球'], ['1', '尤其爱桂花茶'], ['2', '我也打篮球'],
    ])
    assert.equal(extractions.length, 1)
    assert.match(extractions[0]!, /我爱喝茶\n尤其爱桂花茶/)
    assert.doesNotMatch(extractions[0]!, /网球|篮球|羽毛球/)
    assert.ok(store.memoriesAbout('1', 10).some((m) => m.text.includes('桂花茶')))
    assert.equal(store.memoriesAbout('2', 10).length, 0)

    reply = '这段未送达的文本。'
    ws.failAt = ws.sent.length + 1
    send(1, '请记心事', false)
    await drain()
    assert.deepEqual(store.recentMessages('qq:private:1', 10).map((m) => m.role), ['user'])
    assert.equal(extractions.length, 1)
    assert.ok(store.listDesires().some((d) => d.want === '想弄明白折纸'))

    reply = '这一段确实送到了。\n\n后一段在投递途中失败了。'
    ws.failAt = ws.sent.length + 2
    send(1, '这一回请分段说', false)
    await drain()
    const sent = store.recentMessages('qq:private:1', 10).filter((m) => m.role === 'assistant')
    assert.deepEqual(sent.map((m) => m.content), [splitReply(reply)[0]])
    assert.doesNotMatch(extractions.at(-1)!, /后一段/)

    reply = '我看看。'
    const flushGroup = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
      await drain()
    }
    send(3, '', true, false, [{ type: 'image', data: { url: 'https://media.test/sport' } }])
    await flushGroup()
    send(1, '刚才是谁发的图', true, true)
    await flushGroup()
    assert.match(turns.at(-1)!, /本轮接同名（发言人1）的话/)
    assert.match(turns.at(-1)!, /附图发送者（按图片顺序）：同名（发言人2）/)
    send(1, '我的茶泡好了', true, true)
    send(1, '现在可以喝啦', true)
    await flushGroup()
    assert.match(turns.at(-1)!, /同名: 我的茶泡好了\n现在可以喝啦$/)
    assert.doesNotMatch(turns.at(-1)!, /附图发送者|这一批群消息/)
    assert.match(extractions.at(-1)!, /我回复：我看看/)
  } finally {
    await app.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('observes shadow groups silently with zero LLM calls, zero replies, and accurate trigger snapshots', async () => {
  let chatCalls = 0
  let auxCalls = 0
  const fakeChat: ChatModel = {
    id: 'shadow-chat',
    model: 'fake',
    async complete(): Promise<ChatResponse> {
      chatCalls += 1
      return {
        content: '不应触发',
        toolCalls: [],
        finishReason: 'stop',
        usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1, reasoningTokens: 0, totalTokens: 2 },
        model: 'fake',
      }
    },
  }
  const fakeAux: ChatModel = {
    id: 'shadow-aux',
    model: 'fake',
    async complete(): Promise<ChatResponse> {
      auxCalls += 1
      return {
        content: '{}',
        toolCalls: [],
        finishReason: 'stop',
        usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1, reasoningTokens: 0, totalTokens: 2 },
        model: 'fake',
      }
    },
  }
  const dir = mkdtempSync(join(tmpdir(), 'zysoul-shadow-'))
  const ws = new FakeWs()
  let nowMs = Date.parse('2026-12-09T11:15:00+08:00')
  const app = createApp(ZysoulConfigSchema.parse({
    chatLlm: { baseUrl: 'https://example.test', apiKey: 'offline', model: 'offline' },
    bots: [{
      id: 'nahida',
      selfId: '3164305169',
      napcatWs: 'ws://127.0.0.1:3003',
      dataDir: dir,
      personaDir: fileURLToPath(new URL('../../personas/nahida', import.meta.url)),
      access: { users: [], groups: ['1129310455'], admins: [] },
      group: { observeOnlyGroups: ['278784834'], ignoreUserIds: ['999000'] },
      batch: { groupQuietMs: 5, groupMaxWaitMs: 20, groupMaxExtensions: 0, privateQuietMs: 0 },
    }],
  }), {
    inMemoryDb: true,
    listenAdmin: false,
    chatModelOverride: fakeChat,
    auxModelOverride: fakeAux,
    clock: { now: () => new Date(nowMs) },
    wsFactory() {
      queueMicrotask(() => ws.triggerOpen())
      return ws
    },
  })

  const pushGroup = (userId: number, nickname: string, text: string, atMe = false) => {
    ws.pushEvent({
      post_type: 'message',
      message_type: 'group',
      group_id: 278784834,
      user_id: userId,
      sender: { nickname },
      message: [...(atMe ? [{ type: 'at', data: { qq: '3164305169' } }] : []), { type: 'text', data: { text } }],
    })
  }

  try {
    await app.start()
    const store = app.bots[0]!.store

    pushGroup(1001, '路人甲', '今天中午吃什么呀？')
    nowMs += 25_000
    pushGroup(1002, '路人乙', '好累啊不想上班')
    nowMs += 25_000
    pushGroup(1003, '路人丙', '群里纳西妲在不在')
    nowMs += 25_000
    pushGroup(1004, '路人丁', '帮我总结下刚才聊了啥', true)
    nowMs += 25_000
    pushGroup(999000, '元宝Bot', '纳西妲今日总结如下')

    await new Promise((resolve) => setTimeout(resolve, 50))
    await app.queue.enqueue('nahida', async () => {})

    assert.equal(chatCalls, 0)
    assert.equal(auxCalls, 0)
    assert.equal(ws.sent.length, 0)
    assert.equal(store.recentMessages('qq:group:278784834', 20).length, 0)

    const logs = store.recentGroupLogs('278784834', 20)
    assert.equal(logs.length, 5)
    assert.equal(logs[0]!.triggers.looksLikeQuestion, true)
    assert.equal(logs[0]!.triggers.wouldOldCheapGate, true)
    assert.equal(logs[0]!.triggers.wouldConservativeTrigger, false)

    assert.equal(logs[1]!.triggers.looksLikeEmotion, true)
    assert.equal(logs[1]!.triggers.wouldConservativeTrigger, false)

    assert.equal(logs[2]!.triggers.nameHit, true)
    assert.equal(logs[2]!.triggers.wouldConservativeTrigger, true)

    assert.equal(logs[3]!.atMe, true)
    assert.equal(logs[3]!.triggers.wouldConservativeTrigger, true)

    assert.equal(logs[4]!.triggers.ignoredUser, true)
    assert.equal(logs[4]!.triggers.wouldConservativeTrigger, false)
  } finally {
    await app.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
