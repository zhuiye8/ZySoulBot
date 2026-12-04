import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createApp } from '../../src/app.ts'
import { createRhythm, type RhythmBot } from '../../src/rhythm.ts'
import { ZysoulConfigSchema } from '../../src/shared/config.ts'
import type { ChatModel, ChatResponse, SendPayload, SendTarget, SingingPort, TransportPort, WorkRecord } from '../../src/shared/ports.ts'
import { SqliteSoulStore } from '../../src/storage/sqlite-store.ts'

const stamp = '2026-12-02 09:00:00'
function request(id: string, fields: Partial<WorkRecord> = {}): WorkRecord {
  return {
    id, kind: 'song', title: id, content: '原创歌词', moodNote: '轻快',
    forUser: '12', deliveryThreadKey: 'qq:group:34', createdAt: stamp,
    mediaPath: null, externalTaskId: id, status: 'generating', ...fields,
  }
}

test('song results survive unavailable delivery and acknowledge audio or one failure in the request thread', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'song-delivery-'))
  const cfg = ZysoulConfigSchema.parse({
    chatLlm: { baseUrl: 'https://example.test', apiKey: 'test', model: 'test' },
    bots: [{ id: 'test', dataDir: dir, personaDir: resolve('personas/nahida') }],
  })
  const app = createApp(cfg, { inMemoryDb: true })
  try {
    const runtime = app.bots[0]!
    const { store } = runtime
    store.upsertWork(request('enjoy'))
    store.upsertWork(request('failure'))
    store.upsertWork(request('solo', { forUser: null, deliveryThreadKey: undefined }))
    store.upsertWork(request('unroutable', { deliveryThreadKey: undefined }))
    let polls = 0
    const bot: RhythmBot = {
      ...runtime, takeRequestedCredential: () => null,
      singing: {
        id: 'fake', async createSong() { throw Error('unexpected submission') },
        async pollSong(id) {
          polls++
          return id === 'failure' ? { status: 'failed', error: 'private provider detail' }
            : { status: 'succeeded', audioUrl: 'https://example.test/song.mp3' }
        },
      },
      fetchImpl: async () => new Response('audio'),
    }
    const rhythm = createRhythm({ bots: [bot], queue: app.queue })
    await rhythm.songTick()
    assert.equal(store.getWork('enjoy')?.status, 'ready_undelivered')
    assert.equal(store.getWork('failure')?.status, 'failed_undelivered')
    assert.equal(readFileSync(store.getWork('enjoy')!.mediaPath!, 'utf8'), 'audio')
    assert.equal(store.getWork('solo')?.status, 'ready')
    assert.equal(store.getWork('unroutable')?.status, 'ready')

    const sent: Array<{ target: SendTarget; payload: SendPayload }> = []
    let reject = true
    bot.singing = null // 已有结果的投递不再需要唱歌供应商
    bot.transport = {
      id: 'stub', async start() {}, async dispose() {},
      async send(target, payload) {
        if (reject) throw Error('delivery refused')
        sent.push({ target, payload })
      },
    }
    await rhythm.songTick()
    assert.equal(store.countMessages('qq:group:34'), 0)
    assert.equal(store.getWork('failure')?.status, 'failed_undelivered')
    reject = false
    await Promise.all([rhythm.songTick(), rhythm.songTick()])
    assert.equal(polls, 4)
    assert.deepEqual(sent.map((s) => s.target), Array(2).fill({ messageType: 'group', groupId: '34' }))
    assert.deepEqual(sent.map((s) => s.payload.type).sort(), ['record', 'text'])
    const failure = sent.find((s) => s.payload.type === 'text')!.payload.text!
    assert.match(failure, /failure.*没录成/)
    assert.ok(!failure.includes('private provider detail'))
    assert.equal(store.getWork('failure')?.status, 'failed')
    assert.equal(store.getWork('enjoy')?.status, 'ready')
    assert.equal(store.countMessages('qq:private:12'), 0)
    const history = store.recentMessages('qq:group:34', 10)
    assert.deepEqual(history.map((m) => m.content).sort(), [failure, '[唱了一首歌《enjoy》]'].sort())
    assert.equal(JSON.parse(history.find((m) => m.mediaJson)!.mediaJson!).workId, 'enjoy')

    // 旧群标记和旧私聊仍可投递；ACK 后历史写入失败也不应导致下一个 tick 重发。
    const mediaPath = store.getWork('enjoy')!.mediaPath
    for (const [id, moodNote] of [['legacy-private', null], ['legacy-group', 'qq:group:78']] as const) {
      store.upsertWork(request(id, { status: 'ready_undelivered', mediaPath, deliveryThreadKey: undefined, moodNote }))
    }
    store.appendMessage = () => { throw Error('history unavailable after delivery') }
    await rhythm.songTick()
    await rhythm.songTick()
    assert.equal(sent.length, 4)
    assert.deepEqual(sent.slice(2).map((s) => s.target), [
      { messageType: 'private', userId: '12' }, { messageType: 'group', groupId: '78' },
    ])
    assert.equal(store.getWork('legacy-private')?.status, 'ready')
    assert.equal(store.getWork('legacy-group')?.status, 'ready')
  } finally {
    await app.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v2 pending songs with a mood note recover only a uniquely evidenced conversation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-song-route-'))
  const path = join(dir, 'soul.db')
  let store = new SqliteSoulStore(path)
  try {
    for (const title of ['found', 'ambiguous', 'unproven']) store.upsertWork(request(title, { deliveryThreadKey: undefined }))
    for (const [threadKey, userId, titles] of [
      ['qq:group:34', '12', ['found', 'ambiguous']],
      ['qq:group:56', '12', ['ambiguous']],
      ['qq:private:13', '13', ['found', 'unproven']],
    ] as const) {
      const msg = { threadKey, userId, userName: userId, createdAt: stamp, content: '点歌', mediaJson: null, toolSummary: null }
      store.appendMessage({ ...msg, role: 'user' })
      store.appendMessage({ ...msg, role: 'assistant', userId: 'bot', toolSummary: titles.map((t) => `开始唱歌《${t}》`).join('；') })
    }
    store.close()
    const legacy = new DatabaseSync(path)
    legacy.exec('ALTER TABLE works DROP COLUMN delivery_thread_key; PRAGMA user_version = 2')
    legacy.close()
    store = new SqliteSoulStore(path)
    assert.equal(store.getWork('found')?.deliveryThreadKey, 'qq:group:34')
    assert.equal(store.getWork('ambiguous')?.deliveryThreadKey, undefined)
    assert.equal(store.getWork('unproven')?.deliveryThreadKey, undefined)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('retrying a delayed QQ reply reuses each accepted song across restart; a new request can ask for the same title', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pending-song-retry-'))
  const cfg = ZysoulConfigSchema.parse({
    chatLlm: { baseUrl: 'https://example.test', apiKey: 'test', model: 'test' },
    bots: [{ id: 'test', dataDir: dir, personaDir: resolve('personas/nahida') }],
  })
  let title = '晚风'
  let count = 2
  let submitted = 0
  const response = (content: string): ChatResponse => ({
    model: 'fake', content, toolCalls: [], finishReason: 'stop',
    usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1, reasoningTokens: 0, totalTokens: 2 },
  })
  const chat: ChatModel = {
    id: 'fake', model: 'fake', async complete(req) {
      if (req.messages.at(-1)?.role === 'tool') return response(req.messages.filter((m) => m.role === 'tool').map((m) => m.content).join('\n'))
      return { ...response(''), finishReason: 'tool_calls', toolCalls: Array.from({ length: count }, (_, i) => ({
        name: 'sing_song', id: 'call-' + i,
        arguments: JSON.stringify({ title, lyrics: '我在风里唱一段晚安的小调', reply_on_accept: '好，我来唱。' }),
      })) }
    },
  }
  const singing: SingingPort = {
    id: 'fake', async createSong() { return { taskId: 'song-' + ++submitted } },
    async pollSong(id) {
      return id === 'song-1' ? { status: 'succeeded', audioUrl: 'https://example.test/audio' } : { status: 'failed' }
    },
  }
  const open = () => createApp(cfg, {
    chatModelOverride: chat, auxModelOverride: { ...chat, async complete() { return response('{}') } }, singingOverride: singing,
  })
  let app = open()
  let online = false
  const texts: string[] = []
  const transport: TransportPort = {
    id: 'qq', async start() {}, async dispose() {},
    async send(_target, payload) {
      if (!online) throw Error('reply refused')
      if (payload.text) texts.push(payload.text)
    },
  }
  const connect = () => createRhythm({
    queue: app.queue,
    bots: [{ ...app.bots[0]!, transport, fetchImpl: async () => new Response('audio'), takeRequestedCredential: () => null }],
  })
  const message = { userId: '12', userName: '小禾', threadKey: 'qq:private:12', text: '请唱晚风', createdAt: stamp }
  try {
    app.bots[0]!.store.addPendingReply(message)
    await connect().tickOnce()
    assert.equal(submitted, 2)
    assert.equal(app.bots[0]!.store.listWorks('song').length, 2)
    assert.equal(app.bots[0]!.store.listPendingReplies().length, 1)
    await app.dispose()
    app = open()
    const { store, soul } = app.bots[0]!
    const rhythm = connect()
    await rhythm.songTick()
    online = true
    title = '重试时模型另起的歌名'
    await rhythm.tickOnce()
    assert.equal(submitted, 2)
    assert.equal(store.listPendingReplies().length, 0)
    assert.match(texts[0]!, /《晚风》录好了/)
    assert.match(texts[0]!, /《晚风》这次没录成/)
    assert.doesNotMatch(texts[0]!, /重试时/)
    await rhythm.songTick()

    title = '晚风'
    count = 1
    store.addPendingReply(message)
    await rhythm.tickOnce()
    assert.equal(submitted, 3)
    const input = { ...message, mode: 'chat' as const, messageId: '2' }
    await soul.handleTurn(input)
    await soul.handleTurn(input)
    assert.equal(submitted, 4, 'QQ message ids are distinct from pending ids and stable on replay')
  } finally {
    await app.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
