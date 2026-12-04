import type { SQLInputValue } from 'node:sqlite'
import type {
  ApprovalRecord,
  BodyState,
  CapabilityRecord,
  DesireRecord,
  EmotionCause,
  MemoryItem,
  PendingReply,
  RelationRecord,
  ScheduleRecord,
  StoredMessage,
  TokenLedgerEntry,
  TraceEntry,
  WorkRecord,
} from '../shared/ports.ts'

interface Cell {
  sql: string
  read: (value: unknown) => unknown
  bind?: (value: unknown) => SQLInputValue
  json?: boolean
}

function safeParseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

const text: Cell = { sql: 'TEXT NOT NULL', read: String }
const primaryText = { ...text, sql: 'TEXT PRIMARY KEY' }
const real: Cell = { sql: 'REAL NOT NULL', read: Number }
const integer: Cell = { sql: 'INTEGER NOT NULL', read: Number }
const generatedId = { ...integer, sql: 'INTEGER PRIMARY KEY AUTOINCREMENT' }
const nullableText: Cell = { sql: 'TEXT', read: (v) => v ? String(v) : null }
const bindOptional = (v: unknown) => (v ?? null) as SQLInputValue
const optionalText: Cell = { sql: 'TEXT', read: (v) => v ? String(v) : undefined, bind: bindOptional }
const optionalNumber: Cell = { sql: 'INTEGER', read: (v) => typeof v === 'number' ? v : undefined, bind: bindOptional }
const zero: Cell = { sql: 'REAL NOT NULL DEFAULT 0', read: (v) => Number(v ?? 0), bind: (v) => (v ?? 0) as SQLInputValue }
const flag: Cell = { sql: 'INTEGER NOT NULL DEFAULT 0', read: (v) => Number(v) === 1, bind: (v) => v ? 1 : 0 }

function json(fallback: () => unknown, bind: Cell['bind'] = JSON.stringify): Cell {
  return { sql: 'TEXT NOT NULL', json: true, read: (v) => safeParseJson(v, fallback()), bind }
}

const list = json(() => [])
const jsonListDefault = { ...json(() => [], (v) => JSON.stringify(v ?? [])), sql: "TEXT NOT NULL DEFAULT '[]'" }
const object = json(() => ({}))
const optionalJson = { ...json(() => null, (v) => v ? JSON.stringify(v) : null), sql: 'TEXT' }
const defaultPad = json(() => ({ p: 0.2, a: -0.1, d: 0.1 }))

// 领域字段对齐 SQLite 蛇形列名；嵌套对象使用 _json 列。读写始终共享同一份字段清单。
function rowCodec<T extends object>(table: string, schema: { [K in keyof T]-?: Cell }, before: Partial<Record<keyof T, string>> = {}) {
  const fields = (Object.keys(schema) as Array<Extract<keyof T, string>>).map((key) => {
    const cell = schema[key]
    const name = key.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase()) + (cell.json ? '_json' : '')
    return { key, name, cell }
  })
  function bind(record: Partial<T>, generatedId: boolean): Record<string, SQLInputValue> {
    const row: Record<string, SQLInputValue> = {}
    for (const { key, name, cell } of fields) {
      if (generatedId && key === 'id') continue
      const value = record[key]
      row[name] = cell.bind ? cell.bind(value) : value as SQLInputValue
    }
    return row
  }
  const columns = fields.flatMap(({ key, name, cell }) => {
    const definition = name + ' ' + cell.sql
    const extra = before[key]
    return extra ? [extra, definition] : [definition]
  })
  return {
    createTable: `CREATE TABLE IF NOT EXISTS ${table} (\n  ${columns.join(',\n  ')}\n);`,
    additions(...keys: Array<Extract<keyof T, string>>): Array<[string, string]> {
      return keys.map((key) => {
        const field = fields.find((field) => field.key === key)!
        return [field.name, field.cell.sql]
      })
    },
    read(row: Record<string, unknown>): T {
      const record: Record<string, unknown> = {}
      for (const { key, name, cell } of fields) record[key] = cell.read(row[name])
      return record as T
    },
    write(record: T) {
      return bind(record, false)
    },
    writeNew(record: Omit<T, 'id'>) {
      return bind(record as Partial<T>, true)
    },
  }
}

export const messageRow = rowCodec<StoredMessage>('messages', {
  id: generatedId,
  threadKey: text,
  role: text,
  userId: text,
  userName: text,
  content: text,
  toolSummary: nullableText,
  mediaJson: nullableText,
  createdAt: text,
})

export const memoryRow = rowCodec<MemoryItem>('memories', {
  id: { ...text, sql: 'TEXT NOT NULL UNIQUE' },
  kind: text,
  text: text,
  about: list,
  sensitivity: text,
  tier: text,
  disclosable: text,
  consented: flag,
  source: text,
  provenance: { ...text, sql: "TEXT NOT NULL DEFAULT 'L1_shared'" },
  validFrom: { ...text, sql: 'TEXT' },
  validUntil: nullableText,
  supersededBy: nullableText,
  threadKey: text,
  affect: nullableText,
  recallCount: { ...zero, sql: 'INTEGER NOT NULL DEFAULT 0' },
  lastRecalledAt: nullableText,
  createdAt: text,
}, { id: 'rowid INTEGER PRIMARY KEY AUTOINCREMENT', createdAt: 'embedding_blob BLOB' })

export const approvalRow = rowCodec<ApprovalRecord>('approvals', {
  id: primaryText,
  kind: text,
  targetId: text,
  what: text,
  payload: optionalJson,
  status: text,
  askedAt: text,
  expiresAt: text,
  resolvedAt: nullableText,
})

export const workRow = rowCodec<WorkRecord>('works', {
  id: primaryText,
  kind: text,
  title: text,
  content: text,
  mediaPath: nullableText,
  status: text,
  externalTaskId: nullableText,
  forUser: nullableText,
  moodNote: nullableText,
  createdAt: text,
  deliveryThreadKey: optionalText,
})

export const relationRow = rowCodec<RelationRecord>('relations', {
  userId: primaryText,
  callName: nullableText,
  customCall: flag,
  type: text,
  stage: text,
  trust: real,
  closeness: real,
  valence: real,
  disengagement: zero,
  turns: { ...integer, sql: 'INTEGER NOT NULL DEFAULT 0' },
  firstSeen: nullableText,
  lastSeen: nullableText,
  feels: list,
  streaks: object,
  windows: object,
  tensions: jsonListDefault,
})

export const bodyRow = rowCodec<BodyState>('body_state', {
  pad: defaultPad,
  mood: defaultPad,
  drives: json(() => ({ companionship: 0.5, curiosity: 0.78, creative: 0.72 })),
  energy: real,
  sleepDebt: real,
  activity: optionalJson,
  l2MoodDay: optionalText,
  l2MoodDelta: zero,
  lastTickAt: text,
  updatedAt: text,
}, { pad: 'singleton INTEGER PRIMARY KEY CHECK (singleton = 1)' })

export const desireRow = rowCodec<DesireRecord>('desires', {
  id: primaryText,
  source: text,
  motive: text,
  want: text,
  why: text,
  exitKind: text,
  stage: text,
  spec: optionalJson,
  blocker: optionalJson,
  strength: real,
  thoughtCount: { ...integer, sql: 'INTEGER NOT NULL DEFAULT 1' },
  progressNote: nullableText,
  deferredArtifacts: optionalJson,
  aboutUser: nullableText,
  parentId: nullableText,
  lastProgressAt: optionalText,
  approvedPlanVersion: optionalNumber,
  rejectedUntil: optionalText,
  createdAt: text,
  updatedAt: text,
})

export const scheduleRow = rowCodec<ScheduleRecord>('schedule', {
  id: primaryText,
  kind: text,
  userId: text,
  threadKey: text,
  text: text,
  dueAt: text,
  status: text,
  createdAt: text,
})

export const capabilityRow = rowCodec<CapabilityRecord>('capabilities', {
  name: primaryText,
  kind: text,
  summary: text,
  skillDir: text,
  status: text,
  createdAt: text,
})

export const causeRow = rowCodec<EmotionCause>('emotion_causes', {
  id: generatedId,
  source: text,
  who: text,
  text: text,
  affectKind: text,
  delta: object,
  createdAt: text,
})

export const pendingReplyRow = rowCodec<PendingReply>('pending_replies', {
  id: generatedId,
  userId: text,
  userName: text,
  threadKey: text,
  text: text,
  createdAt: text,
})

export const traceRow = rowCodec<TraceEntry>('traces', {
  id: generatedId,
  traceId: text,
  event: text,
  level: text,
  data: object,
  createdAt: text,
})

export const ledgerRow = rowCodec<TokenLedgerEntry>('token_ledger', {
  id: generatedId,
  scene: text,
  model: text,
  inputTokens: integer,
  cachedTokens: integer,
  outputTokens: integer,
  reasoningTokens: integer,
  estCostCny: real,
  createdAt: text,
})
