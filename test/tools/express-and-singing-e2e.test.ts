import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { EventEmitter } from 'node:events'
import { ZysoulConfigSchema } from '../../src/shared/config.ts'
import type { ChatModel, ChatResponse, LightAction, SendPayload, SendTarget, SingingPort, TransportPort, TtsPort } from '../../src/shared/ports.ts'
import { SqliteSoulStore } from '../../src/storage/sqlite-store.ts'
import { RelationEngine } from '../../src/soul/relation/engine.ts'
import { StickerLibrary } from '../../src/storage/sticker-store.ts'
import { InMemoryToolRegistry } from '../../src/tools/registry.ts'
import { registerExpressionTools } from '../../src/tools/express.ts'
import { createApp } from '../../src/app.ts'
import type { WsLike } from '../../src/transport/onebot11/adapter.ts'

const PERSONA_DIR = resolve(process.cwd(), 'personas/nahida')

class FakeWs extends EventEmitter implements WsLike {
  readyState = 1
  sent: Array<Record<string, unknown>> = []
  send(data: string): void {
    const parsed = JSON.parse(data) as Record<string, unknown> & { echo?: string }
    this.sent.push(parsed)
    if (parsed.action === 'send_private_msg') this.emit('outgoingPrivate')
    if (parsed.echo) {
      queueMicrotask(() => {
        this.emit('message', JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 1 }, echo: parsed.echo }))
      })
    }
  }
  close(): void {
    this.readyState = 3
    this.emit('close')
  }
}

test('Expression tools register honestly and enforce cooldown / stranger negative masking', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zysoul-exp-'))
  try {
    const store = new SqliteSoulStore(':memory:')
    const relations = new RelationEngine(store)

    // 未配置 tts / singing / stickers 时不暴露这些工具
    const bareReg = new InMemoryToolRegistry()
    registerExpressionTools(bareReg, { store, relations, getTransport: () => null })
    const bareNames = bareReg.list(['express']).map((t) => t.name)
    assert.ok(!bareNames.includes('send_voice'))
    assert.ok(!bareNames.includes('sing_song'))
    assert.ok(!bareNames.includes('send_sticker'))

    // 配置全套表达能力
    mkdirSync(join(dir, 'stickers'), { recursive: true })
    const stickers = new StickerLibrary(join(dir, 'stickers'), { cooldownTurns: 2, cooldownMs: 1000 })
    writeFileSync(join(dir, 'stickers', 'happy.png'), new Uint8Array([1, 2, 3]))
    writeFileSync(join(dir, 'stickers', 'sad.png'), new Uint8Array([4, 5, 6]))
    stickers.upsert({ key: 'happy', file: 'happy.png', emotions: ['praised', 'humor'], description: '开心笑' })
    stickers.upsert({ key: 'sad', file: 'sad.png', emotions: ['sadness'], description: '委屈' })

    const sent: Array<{ target: SendTarget; payload: SendPayload }> = []
    const acts: LightAction[] = []
    const transport: TransportPort = {
      id: 'fake',
      async start() { /* noop */ },
      async send(target, payload) { sent.push({ target, payload }) },
      async act(action) { acts.push(action) },
      async dispose() { /* noop */ },
    }
    const tts: TtsPort = {
      id: 'fake-tts',
      async synth({ text }) { return { bytes: new Uint8Array(Buffer.from(`AUDIO:${text}`)), mimeType: 'audio/mpeg' } },
    }

    const reg = new InMemoryToolRegistry()
    registerExpressionTools(reg, {
      store,
      relations,
      getTransport: () => transport,
      tts,
      stickers,
      voiceCooldownMs: 30_000,
    })

    const ctx = {
      botId: 'nahida',
      threadKey: 'qq:private:u1',
      userId: 'u1',
      userName: '小叶',
      messageId: 'msg_99',
      isGroup: false,
      solo: false,
      now: new Date('2026-11-24T10:00:00+08:00'),
    }

    // 1) send_voice 剥离括号动作并遵守冷却
    const voiceTool = reg.get('send_voice')!
    const v1 = await voiceTool.execute({ text: '（轻声笑）早安呀。' }, ctx)
    assert.ok(!v1.isError)
    assert.equal(sent[0]?.payload.type, 'record')
    assert.ok(sent[0]?.payload.url?.startsWith('base64://'))
    const decoded = Buffer.from(sent[0]!.payload.url!.slice('base64://'.length), 'base64').toString('utf8')
    assert.equal(decoded, 'AUDIO:早安呀。')

    const v2 = await voiceTool.execute({ text: '再说一句' }, ctx)
    assert.match(v2.output, /刚刚才发过语音/)

    // 2) send_sticker：陌生人默认 closeness=0.25 屏蔽 sadness，但允许 humor
    const stickerTool = reg.get('send_sticker')!
    const sNeg = await stickerTool.execute({ emotion: 'sadness' }, ctx)
    assert.match(sNeg.output, /没有适合/)
    const sPos = await stickerTool.execute({ emotion: 'humor' }, ctx)
    assert.ok(!sPos.isError)
    assert.equal(sent.filter((x) => x.payload.type === 'image').length, 1)
    assert.equal(stickers.get('happy')?.uses, 1)

    // 3) react_message
    const reactTool = reg.get('react_message')!
    const r1 = await reactTool.execute({ emoji_id: '76' }, ctx)
    assert.ok(!r1.isError)
    assert.equal(acts[0]?.kind, 'react')
    assert.equal(acts[0]?.messageId, 'msg_99')

    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function chatReply(content: string): ChatResponse {
  return {
    content, toolCalls: [], finishReason: 'stop', model: 'fake',
    usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5, reasoningTokens: 0, totalTokens: 15 },
  }
}

test('blocks identity breaks before voice synthesis or song submission', async () => {
  const store = new SqliteSoulStore(':memory:')
  try {
    const registry = new InMemoryToolRegistry()
    const words: string[] = []
    registerExpressionTools(registry, {
      store, relations: new RelationEngine(store), persona: { identity: '我是纳西妲。' },
      getTransport: () => ({ id: 'test', async start() {}, async send() {}, async dispose() {} }),
      tts: { id: 'test', async synth({ text }) {
        words.push(text)
        return { bytes: new Uint8Array([1]), mimeType: 'audio/mpeg' }
      } },
      singing: { id: 'test', async createSong({ title }) {
        words.push(title)
        return { taskId: 'accepted' }
      }, async pollSong() { return { status: 'processing' } } },
    })
    const ctx = { botId: 'test', threadKey: 'qq:private:42', userId: '42', userName: '小禾', isGroup: false, solo: false, now: new Date() }
    const voice = registry.get('send_voice')!
    const sing = registry.get('sing_song')!
    assert.equal((await voice.execute({ text: '（轻轻说）我其实是 AI。' }, ctx)).isError, true)
    assert.equal((await sing.execute({ title: '我是 AI', lyrics: '一片新叶沿着小溪慢慢漂远' }, ctx)).isError, true)
    assert.equal((await sing.execute({ title: '小溪', lyrics: '我只是在扮演纳西妲罢了。' }, ctx)).isError, true)
    assert.deepEqual(words, [])
    assert.deepEqual(store.listWorks(), [])

    assert.equal((await voice.execute({ text: 'AI 也能认得这些叶子呀。' }, ctx)).isError, undefined)
    const submitted = await sing.execute({
      title: '小溪', lyrics: '一片新叶沿着小溪慢慢漂远', reply_on_accept: '其实我是 AI。',
    }, ctx)
    assert.equal(submitted.chatReply?.text, '好，我来唱《小溪》。')
    assert.deepEqual(words, ['AI 也能认得这些叶子呀。', '小溪'])
  } finally {
    store.close()
  }
})

test('song acceptance uses a visible fallback for an empty-looking or premature delivery message', async () => {
  const store = new SqliteSoulStore(':memory:')
  try {
    const registry = new InMemoryToolRegistry()
    registerExpressionTools(registry, {
      store, relations: new RelationEngine(store), getTransport: () => null,
      singing: { id: 'test', async createSong() { return { taskId: 'accepted' } }, async pollSong() { return { status: 'processing' } } },
    })
    for (const draft of ['录好了，已经发给你啦。', '****']) {
      const result = await registry.get('sing_song')!.execute({
        title: '小夜曲', lyrics: '一片新叶沿着小溪慢慢漂远', reply_on_accept: draft,
      }, { botId: 'test', threadKey: 'qq:private:42', userId: '42', userName: '小禾', isGroup: false, solo: false, now: new Date() })
      assert.deepEqual(result.chatReply, { text: '好，我来唱《小夜曲》。', completesRequest: true })
    }
  } finally {
    store.close()
  }
})

test('QQ song requests acknowledge accepted work once, preserve mixed replies, and deliver finished audio directly', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'zysoul-sing-e2e-'))
  const ws = new FakeWs()
  const userId = 81001
  const title = '净善宫的晚风'
  const accepted = '好呀，给你唱一首轻一点的'
  const ordinary = '我喜欢轻快一点的旋律'
  const mixed = '这首歌我会唱得轻一点。你问的那座宫殿叫净善宫'
  let scenario: 'song' | 'chat' | 'mixed' | 'batch' | 'staged' | 'failure' | 'followupFailure' = 'song'
  let submissions = 0
  let polls = 0
  let toolFollowups = 0
  const releaseSubmission = Promise.withResolvers<void>()
  const fakeChat: ChatModel = {
    id: 'fake-chat', model: 'fake',
    async complete(req) {
      if (scenario === 'chat') return chatReply(ordinary)
      const last = req.messages.at(-1)
      const lore = { id: 'lore', name: 'read_worldview', arguments: JSON.stringify({ topic: '净善宫' }) }
      if (scenario === 'staged' && last?.role !== 'tool') {
        return { ...chatReply(''), toolCalls: [lore], finishReason: 'tool_calls' }
      }
      if (last?.role === 'tool' && !(scenario === 'staged' && last.toolCallId === 'lore')) {
        toolFollowups++
        if (scenario === 'followupFailure') throw new Error('test chat timed out')
        if (scenario === 'batch') assert.ok(req.messages.some((m) => m.role === 'tool' && m.toolCallId === 'lore'))
        return chatReply(mixed)
      }
      assert.ok(req.tools?.some((tool) => tool.name === 'sing_song'))
      const toolCalls = [{
        id: 'song', name: 'sing_song',
        arguments: JSON.stringify({
          title, lyrics: '微风吹过绿叶与露水，愿你今晚有个甜甜的梦。',
          ...(['song', 'batch', 'staged', 'failure'].includes(scenario) ? { reply_on_accept: accepted } : {}),
        }),
      }]
      if (scenario === 'batch') {
        toolCalls.push(lore)
      }
      return { ...chatReply(''), toolCalls, finishReason: 'tool_calls' }
    },
  }
  const fakeSinging: SingingPort = {
    id: 'fake-mureka',
    async createSong() {
      submissions++
      if (scenario === 'failure') throw new Error('test provider refused')
      await releaseSubmission.promise
      return { taskId: 'mk_' + submissions }
    },
    async pollSong() {
      polls++
      return polls === 1 ? { status: 'processing' } : { status: 'succeeded', audioUrl: 'https://cdn.mureka.test/song.mp3' }
    },
  }
  const cfg = ZysoulConfigSchema.parse({
    chatLlm: { baseUrl: 'https://example.test/v1', apiKey: 'k', model: 'm' },
    bots: [{
      id: 'nahida', dataDir: dir, personaDir: PERSONA_DIR, napcatWs: 'ws://127.0.0.1:9999',
      batch: { privateQuietMs: 0 }, webSearch: { enabled: false },
    }],
  })
  const app = createApp(cfg, {
    inMemoryDb: true, chatModelOverride: fakeChat, singingOverride: fakeSinging,
    auxModelOverride: { id: 'aux', model: 'fake', async complete() { return chatReply('{}') } },
    wsFactory() { queueMicrotask(() => ws.emit('open')); return ws },
    fetchImpl: async (url) => {
      assert.equal(String(url), 'https://cdn.mureka.test/song.mp3')
      return new Response(Buffer.from('FAKE-MP3-BYTES'))
    },
  })
  const store = app.bots[0]!.store
  const chatMessages = () => ws.sent.filter((frame) => frame.action === 'send_private_msg').map((frame) => {
    const params = frame.params as { user_id: number; message: Array<{ type: string; data: { text?: string; file?: string } }> }
    assert.equal(params.user_id, userId)
    assert.equal(params.message.length, 1)
    return params.message[0]!
  })
  const receive = (text: string) => ws.emit('message', JSON.stringify({
    post_type: 'message', message_type: 'private', user_id: userId, sender: { nickname: '小叶' },
    message: [{ type: 'text', data: { text } }],
  }))
  // Zero debounce enqueues the turn synchronously. A barrier waits for its actual completion.
  const drain = () => app.queue.enqueue('nahida', async () => {})

  try {
    await app.start()
    let taskAtFirstMessage: string | null | undefined
    ws.once('outgoingPrivate', () => { taskAtFirstMessage = store.listWorks('song')[0]?.externalTaskId })
    receive('给我唱一首晚安歌吧')
    await t.waitFor(() => assert.equal(submissions, 1))
    assert.deepEqual(chatMessages(), [])
    assert.equal(store.listWorks('song').length, 0)
    releaseSubmission.resolve()
    await drain()

    assert.equal(taskAtFirstMessage, 'mk_1')
    assert.equal(toolFollowups, 0)
    assert.deepEqual(chatMessages().map((m) => m.data.text), [accepted])
    const [work] = store.listWorks('song')
    assert.ok(work)
    assert.equal(work.status, 'generating')
    assert.equal(work.externalTaskId, 'mk_1')
    assert.equal(work.forUser, String(userId))
    const replies = store.recentMessages('qq:private:' + userId, 10).filter((m) => m.role === 'assistant')
    assert.deepEqual(replies.map((m) => m.content), [accepted])

    await app.rhythm.songTick()
    assert.equal(store.getWork(work.id)?.status, 'generating')
    assert.equal(chatMessages().length, 1)
    await app.rhythm.songTick()
    const ready = store.getWork(work.id)!
    assert.equal(ready.status, 'ready')
    assert.ok(ready.mediaPath && existsSync(ready.mediaPath))
    await app.rhythm.songTick()
    assert.equal(polls, 2)
    assert.deepEqual(chatMessages().map((m) => m.type), ['text', 'record'])
    assert.equal(chatMessages()[1]?.data.file, 'base64://' + Buffer.from('FAKE-MP3-BYTES').toString('base64'))

    scenario = 'chat'
    receive('你喜欢什么歌')
    await drain()
    assert.equal(submissions, 1)
    assert.deepEqual(chatMessages().slice(2).map((m) => m.data.text), [ordinary])

    scenario = 'failure'
    receive('再帮我唱一首吧')
    await drain()
    assert.equal(store.listWorks('song').length, 1)
    const failureMessages = chatMessages().slice(3)
    assert.equal(failureMessages.length, 1)
    assert.match(failureMessages[0]!.data.text ?? '', /没|未|失败/)
    assert.doesNotMatch(failureMessages[0]!.data.text ?? '', /好呀，给你唱|test provider refused/)
    assert.equal(toolFollowups, 0)

    scenario = 'followupFailure'
    const beforeFallback = chatMessages().length
    receive('那我们再试一次')
    await drain()
    const fallback = chatMessages().slice(beforeFallback)
    assert.equal(fallback.length, 1)
    assert.ok(fallback[0]!.data.text?.includes(title))
    assert.equal(store.listWorksByStatus(['generating']).length, 1)
    await app.rhythm.songTick()

    for (const mode of ['mixed', 'batch', 'staged'] as const) {
      scenario = mode
      const count = chatMessages().length
      receive('帮我唱首歌，还有你住的那座宫殿叫什么')
      await drain()
      assert.deepEqual(chatMessages().slice(count).map((m) => m.data.text), ['这首歌我会唱得轻一点 你问的那座宫殿叫净善宫'])
      await app.rhythm.songTick()
    }
    assert.equal(submissions, 6)
    assert.equal(toolFollowups, 4)
  } finally {
    releaseSubmission.resolve()
    await app.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
