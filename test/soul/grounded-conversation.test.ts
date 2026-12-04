import assert from 'node:assert/strict'
import { it } from 'node:test'
import { invitesAnswer } from '../../src/soul/conversation/questions.ts'
import { MemoryEngine } from '../../src/soul/memory/engine.ts'
import { SqliteSoulStore } from '../../src/storage/sqlite-store.ts'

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
