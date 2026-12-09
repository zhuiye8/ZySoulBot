// 每 bot 单库 soul.db（Node 24 内置 node:sqlite，WAL + FTS5）。
// 唯一权威结构化事实源：对话历史、记忆、关系、身心、欲望、审批、日程、能力、作品、Token 账本、Trace。
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { nowLocal } from '../shared/time.ts'
import {
  approvalRow,
  bodyRow,
  capabilityRow,
  causeRow,
  desireRow,
  ledgerRow,
  memoryRow,
  messageRow,
  pendingReplyRow,
  relationRow,
  scheduleRow,
  traceRow,
  workRow,
} from './row-codecs.ts'
import type {
  ApprovalRecord,
  BodyState,
  CapabilityRecord,
  DesireRecord,
  DesireStage,
  EmotionCause,
  GroupLogEntry,
  MemoryItem,
  NewEntry,
  NewMemory,
  PendingReply,
  RelationRecord,
  ScheduleRecord,
  SoulStore,
  StoredMessage,
  TokenLedgerEntry,
  TraceEntry,
  WorkRecord,
} from '../shared/ports.ts'

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

${messageRow.createTable}
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_key, id);
CREATE INDEX IF NOT EXISTS idx_messages_user ON messages(user_id, created_at);

${memoryRow.createTable}
CREATE INDEX IF NOT EXISTS idx_memories_created ON memories(created_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  text,
  content='memories',
  content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE OF text ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  INSERT INTO memories_fts(rowid, text) VALUES (new.rowid, new.text);
END;

${relationRow.createTable}

${bodyRow.createTable}

${causeRow.createTable}

${desireRow.createTable}

${approvalRow.createTable}

${scheduleRow.createTable}
CREATE INDEX IF NOT EXISTS idx_schedule_due ON schedule(status, due_at);

${pendingReplyRow.createTable}

${capabilityRow.createTable}

${workRow.createTable}

${ledgerRow.createTable}
CREATE INDEX IF NOT EXISTS idx_tokens_created ON token_ledger(created_at);

${traceRow.createTable}
CREATE INDEX IF NOT EXISTS idx_traces_created ON traces(id DESC);
CREATE INDEX IF NOT EXISTS idx_traces_event ON traces(event, id DESC);

CREATE TABLE IF NOT EXISTS group_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  user_name TEXT NOT NULL,
  content TEXT NOT NULL,
  has_image INTEGER NOT NULL DEFAULT 0,
  at_me INTEGER NOT NULL DEFAULT 0,
  mode TEXT NOT NULL DEFAULT 'shadow',
  triggers_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_group_log_group ON group_log(group_id, id DESC);
`

function rowToMemory(row: Record<string, unknown>): MemoryItem {
  const item = memoryRow.read(row)
  if (!['L0_external', 'L1_shared', 'L2_internal'].includes(item.provenance)) {
    item.provenance = item.source === 'life' ? 'L2_internal' : 'L1_shared'
  }
  if (!row.valid_from) item.validFrom = item.createdAt
  return item
}

export class SqliteSoulStore implements SoulStore {
  private db: DatabaseSync
  readonly dbPath: string

  constructor(dbPath: string) {
    this.dbPath = dbPath
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    this.db = new DatabaseSync(dbPath)
    this.db.exec(SCHEMA_SQL)
    // 平滑迁移已存在的旧版 soul.db（幂等补列，零数据丢失）
    const additions = {
      relations: relationRow.additions('tensions', 'disengagement'),
      memories: memoryRow.additions('provenance', 'validFrom', 'validUntil', 'supersededBy'),
      body_state: bodyRow.additions('l2MoodDay', 'l2MoodDelta'),
      desires: desireRow.additions('lastProgressAt', 'approvedPlanVersion', 'rejectedUntil', 'deferredArtifacts'),
      works: workRow.additions('deliveryThreadKey'),
    }
    for (const [table, columns] of Object.entries(additions)) {
      const existing = new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map((col) => col.name))
      for (const [column, definition] of columns) {
        if (!existing.has(column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
      }
    }

    // P1-MEM-01 版本化一次性迁移：旧版 source='life' 的随想/反思记忆回填为 L2_internal（不改动显式 L0_external 作品）
    const uvRow = this.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
    const userVersion = Number(uvRow?.user_version ?? 0)
    if (userVersion < 2) {
      this.transaction(() => {
        this.db.prepare(
          `UPDATE memories SET provenance = 'L2_internal'
           WHERE source = 'life' AND provenance = 'L1_shared'`,
        ).run()
        this.db.exec('PRAGMA user_version = 2')
      })
    }
    if (userVersion < 3) {
      this.transaction(() => {
        // 旧群点唱若同时填写心情，会覆盖群号。用同一回合的点歌者、时间及工具记录核对原会话。
        this.db.exec(`
          UPDATE works AS w SET delivery_thread_key = (
            SELECT CASE WHEN count(DISTINCT m.thread_key) = 1 THEN min(m.thread_key) END
            FROM messages m
            WHERE m.role = 'assistant' AND m.created_at = w.created_at
              AND instr('；' || m.tool_summary || '；', '；开始唱歌《' || w.title || '》；') > 0
              AND EXISTS (
                SELECT 1 FROM messages u WHERE u.role = 'user' AND u.user_id = w.for_user
                AND u.thread_key = m.thread_key AND u.created_at = m.created_at AND u.id < m.id
              )
          ) WHERE w.kind = 'song' AND w.status IN ('generating', 'ready_undelivered')
            AND w.for_user IS NOT NULL AND w.mood_note IS NOT NULL AND w.delivery_thread_key IS NULL;
          PRAGMA user_version = 3;
        `)
      })
    }
  }

  // 表名与列名由存储方法固定，运行数据只作为绑定参数传入。
  private insert(table: string, row: Record<string, SQLInputValue>, conflict = '') {
    const columns = Object.keys(row)
    const placeholders = columns.map(() => '?').join(', ')
    return this.db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders}) ${conflict}`)
      .run(...Object.values(row))
  }

  private upsert(table: string, primaryKey: string, row: Record<string, SQLInputValue>, insertOnly: string[] = []): void {
    const updates = Object.keys(row)
      .filter((column) => column !== primaryKey && !insertOnly.includes(column))
      .map((column) => `${column}=excluded.${column}`)
    this.insert(table, row, `ON CONFLICT(${primaryKey}) DO UPDATE SET ${updates.join(', ')}`)
  }

  private transaction(action: () => void): void {
    this.db.exec('BEGIN')
    try {
      action()
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  // ── 对话消息 ────────────────────────────────────────────────────────
  appendMessage(msg: NewEntry<StoredMessage>): StoredMessage {
    const createdAt = msg.createdAt ?? nowLocal()
    const info = this.insert('messages', messageRow.writeNew({ ...msg, createdAt }))
    return {
      id: Number(info.lastInsertRowid),
      threadKey: msg.threadKey,
      role: msg.role,
      userId: msg.userId,
      userName: msg.userName,
      content: msg.content,
      toolSummary: msg.toolSummary,
      mediaJson: msg.mediaJson,
      createdAt,
    }
  }

  recentMessages(threadKey: string, limit: number): StoredMessage[] {
    const rows = this.db.prepare(
      `SELECT * FROM (
         SELECT * FROM messages WHERE thread_key = ? ORDER BY id DESC LIMIT ?
       ) ORDER BY id ASC`,
    ).all(threadKey, limit)
    return rows.map(messageRow.read)
  }

  listThreads(limit = 50): Array<{ threadKey: string; messageCount: number; lastAt: string; lastContent: string }> {
    const rows = this.db.prepare(
      `SELECT m.thread_key, stats.cnt, m.created_at, m.content
       FROM messages m
       JOIN (
         SELECT thread_key, COUNT(*) AS cnt, MAX(id) AS max_id
         FROM messages
         GROUP BY thread_key
       ) stats ON m.id = stats.max_id
       ORDER BY m.id DESC
       LIMIT ?`,
    ).all(limit)
    return rows.map((r) => ({
      threadKey: String(r.thread_key),
      messageCount: Number(r.cnt ?? 0),
      lastAt: String(r.created_at),
      lastContent: String(r.content),
    }))
  }

  countMessages(threadKey: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE thread_key = ?').get(threadKey) as { cnt?: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  // 按块裁剪最老的 dropCount 条消息，并插入 1 条 summary 锚点，确保对话窗口前缀缓存稳定。
  compactOldMessages(threadKey: string, dropCount: number, summaryText: string): void {
    const oldest = this.db.prepare(
      'SELECT id, created_at FROM messages WHERE thread_key = ? ORDER BY id ASC LIMIT ?',
    ).all(threadKey, dropCount) as Array<{ id: number; created_at: string }>
    if (oldest.length === 0) return
    const maxId = oldest[oldest.length - 1]!.id
    const anchorTime = oldest[oldest.length - 1]!.created_at
    this.transaction(() => {
      this.db.prepare('DELETE FROM messages WHERE thread_key = ? AND id <= ?').run(threadKey, maxId)
      if (summaryText.trim()) {
        // 用原 maxId 回插 summary，保证时间顺序仍排在较新消息之前
        this.db.prepare(
          `INSERT INTO messages (id, thread_key, role, user_id, user_name, content, tool_summary, media_json, created_at)
           VALUES (?, ?, 'summary', 'system', '梗概', ?, NULL, NULL, ?)`,
        ).run(maxId, threadKey, summaryText.trim(), anchorTime)
      }
    })
  }

  lastUserContactAt(userId: string): string | null {
    const row = this.db.prepare(
      'SELECT created_at FROM messages WHERE role = \'user\' AND user_id = ? ORDER BY id DESC LIMIT 1',
    ).get(userId) as { created_at?: string } | undefined
    return row?.created_at ?? null
  }

  // ── 记忆池 + FTS5 检索（支持双时态 valid_until + 认知溯源 + 2 字中文并行补查）───
  addMemory(item: NewMemory): MemoryItem {
    const id = item.id ?? `m_${randomUUID().slice(0, 12)}`
    const createdAt = item.createdAt ?? nowLocal()
    const provenance: MemoryItem['provenance'] = item.provenance ?? (item.source === 'life' ? 'L2_internal' : 'L1_shared')
    const validFrom = item.validFrom ?? createdAt
    const validUntil = item.validUntil ?? null
    const supersededBy = item.supersededBy ?? null
    const memory = {
      ...item,
      id,
      provenance,
      validFrom,
      validUntil,
      supersededBy,
      recallCount: 0,
      lastRecalledAt: null,
      createdAt,
    }
    this.insert('memories', memoryRow.write(memory))
    return memory
  }

  searchMemories(query: string, limit: number): MemoryItem[] {
    const clean = query.replace(/["'()*^:[\]{}，。！？、,.!?；;：:（）()]/g, ' ').trim()
    if (!clean) return this.recentMemories(limit)

    const rawTokens = clean.split(/\s+/).filter(Boolean)
    const ftsTokens = rawTokens.filter((t) => t.length >= 3).slice(0, 6)
    const twoCharTokens = rawTokens.filter((t) => t.length === 2).slice(0, 6)

    const ftsHits: MemoryItem[] = []
    if (ftsTokens.length > 0) {
      const ftsQuery = ftsTokens.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ')
      try {
        const rows = this.db.prepare(
          `SELECT m.* FROM memories m
           JOIN memories_fts f ON m.rowid = f.rowid
           WHERE memories_fts MATCH ? AND m.valid_until IS NULL
           ORDER BY bm25(memories_fts) ASC
           LIMIT ?`,
        ).all(ftsQuery, limit)
        for (const r of rows) ftsHits.push(rowToMemory(r))
      } catch {
        // FTS5 语法异常时由下方 LIKE 兜底，不中断查询
      }
    }

    // P0-4：只要查询包含 2 字核心词（如“咖啡”“熬夜”“考研”），无论 FTS5 是否满额都并行补查并交错融合，
    // 绝不因 3 字弱命中把 2 字核心实词挤掉！
    const escapeLike = (s: string): string => s.replace(/[\\%_]/g, '\\$&')
    const likeHits: MemoryItem[] = []
    const likeTokens = twoCharTokens.length > 0
      ? twoCharTokens
      : (ftsHits.length < limit ? rawTokens.filter((t) => t.length >= 2).slice(0, 4) : [])
    for (const tok of likeTokens) {
      const rows = this.db.prepare(
        "SELECT * FROM memories WHERE valid_until IS NULL AND text LIKE ? ESCAPE '\\' ORDER BY created_at DESC LIMIT ?",
      ).all(`%${escapeLike(tok)}%`, Math.max(4, Math.ceil(limit / 2)))
      for (const r of rows) likeHits.push(rowToMemory(r))
    }

    // 交错去重合并（2 字直接命中与 FTS5 命中轮流入选）
    const merged = new Map<string, MemoryItem>()
    const maxLen = Math.max(ftsHits.length, likeHits.length)
    for (let i = 0; i < maxLen && merged.size < limit; i++) {
      const a = likeHits[i]
      if (a && !merged.has(a.id)) merged.set(a.id, a)
      if (merged.size >= limit) break
      const b = ftsHits[i]
      if (b && !merged.has(b.id)) merged.set(b.id, b)
    }

    return [...merged.values()].slice(0, limit)
  }

  recentMemories(limit: number): MemoryItem[] {
    const rows = this.db.prepare(
      'SELECT * FROM memories WHERE valid_until IS NULL ORDER BY created_at DESC, rowid DESC LIMIT ?',
    ).all(limit)
    return rows.map(rowToMemory)
  }

  memoriesAbout(userId: string, limit: number): MemoryItem[] {
    // about_json 为 JSON 数组，精确匹配引号内 userId 避免子串误中
    const rows = this.db.prepare(
      'SELECT * FROM memories WHERE valid_until IS NULL AND about_json LIKE ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
    ).all(`%"${userId}"%`, limit)
    return rows.map(rowToMemory)
  }

  invalidateMemory(id: string, supersededBy: string | null, at: string): boolean {
    const info = this.db.prepare(
      'UPDATE memories SET valid_until = ?, superseded_by = ? WHERE id = ? AND valid_until IS NULL',
    ).run(at, supersededBy, id)
    return Number(info.changes) > 0
  }

  touchMemories(ids: string[], at: string): void {
    if (ids.length === 0) return
    const stmt = this.db.prepare(
      'UPDATE memories SET recall_count = recall_count + 1, last_recalled_at = ? WHERE id = ?',
    )
    this.transaction(() => {
      for (const id of ids) stmt.run(at, id)
    })
  }

  removeMemory(id: string): boolean {
    const info = this.db.prepare('DELETE FROM memories WHERE id = ?').run(id)
    return Number(info.changes) > 0
  }

  // ── 关系 ────────────────────────────────────────────────────────────
  getRelation(userId: string): RelationRecord | null {
    const r = this.db.prepare('SELECT * FROM relations WHERE user_id = ?').get(userId)
    return r ? relationRow.read(r) : null
  }

  saveRelation(rec: RelationRecord): void {
    this.upsert('relations', 'user_id', relationRow.write(rec))
  }

  listRelations(): RelationRecord[] {
    return this.db.prepare('SELECT * FROM relations ORDER BY turns DESC').all().map(relationRow.read)
  }

  // ── 身心状态与情绪来由 ──────────────────────────────────────────────
  getBodyState(): BodyState | null {
    const row = this.db.prepare('SELECT * FROM body_state WHERE singleton = 1').get()
    return row ? bodyRow.read(row) : null
  }

  saveBodyState(state: BodyState): void {
    this.upsert('body_state', 'singleton', { singleton: 1, ...bodyRow.write(state) })
  }

  addEmotionCause(cause: NewEntry<EmotionCause>): EmotionCause {
    const createdAt = cause.createdAt ?? nowLocal()
    const info = this.insert('emotion_causes', causeRow.writeNew({ ...cause, createdAt }))
    // 只保留最近 50 条来由，避免表无限增长
    this.db.prepare('DELETE FROM emotion_causes WHERE id NOT IN (SELECT id FROM emotion_causes ORDER BY id DESC LIMIT 50)').run()
    return {
      id: Number(info.lastInsertRowid),
      source: cause.source,
      who: cause.who,
      text: cause.text,
      affectKind: cause.affectKind,
      delta: cause.delta,
      createdAt,
    }
  }

  recentEmotionCauses(limit: number): EmotionCause[] {
    const rows = this.db.prepare(
      'SELECT * FROM (SELECT * FROM emotion_causes ORDER BY id DESC LIMIT ?) ORDER BY id ASC',
    ).all(limit)
    return rows.map(causeRow.read)
  }

  // ── 欲望与唯一审批 ──────────────────────────────────────────────────
  upsertDesire(d: DesireRecord): void {
    this.upsert('desires', 'id', desireRow.write(d), ['source', 'created_at'])
  }

  getDesire(id: string): DesireRecord | null {
    const r = this.db.prepare('SELECT * FROM desires WHERE id = ?').get(id)
    return r ? desireRow.read(r) : null
  }

  listDesires(stages?: DesireStage[]): DesireRecord[] {
    if (!stages || stages.length === 0) {
      const rows = this.db.prepare('SELECT * FROM desires ORDER BY updated_at DESC').all()
      return rows.map(desireRow.read)
    }
    const placeholders = stages.map(() => '?').join(',')
    const rows = this.db.prepare(`SELECT * FROM desires WHERE stage IN (${placeholders}) ORDER BY strength DESC`).all(...stages)
    return rows.map(desireRow.read)
  }

  pendingApproval(nowIso: string): ApprovalRecord | null {
    this.db.prepare('UPDATE approvals SET status = \'expired\' WHERE status = \'pending\' AND expires_at <= ?').run(nowIso)
    const r = this.db.prepare('SELECT * FROM approvals WHERE status = \'pending\' ORDER BY asked_at ASC LIMIT 1').get()
    return r ? approvalRow.read(r) : null
  }

  saveApproval(a: ApprovalRecord): void {
    this.upsert('approvals', 'id', approvalRow.write(a), ['kind', 'target_id', 'what', 'payload_json', 'asked_at'])
  }

  listApprovals(limit = 30): ApprovalRecord[] {
    const rows = this.db.prepare('SELECT * FROM approvals ORDER BY asked_at DESC LIMIT ?').all(limit)
    return rows.map(approvalRow.read)
  }

  // ── 日程与忙时待回 ──────────────────────────────────────────────────
  addSchedule(item: ScheduleRecord): void {
    this.insert('schedule', scheduleRow.write(item))
  }

  dueSchedules(nowIso: string, kind?: 'reminder' | 'promise'): ScheduleRecord[] {
    const sql = kind
      ? 'SELECT * FROM schedule WHERE status = \'pending\' AND kind = ? AND due_at <= ? ORDER BY due_at ASC'
      : 'SELECT * FROM schedule WHERE status = \'pending\' AND due_at <= ? ORDER BY due_at ASC'
    const rows = (kind ? this.db.prepare(sql).all(kind, nowIso) : this.db.prepare(sql).all(nowIso))
    return rows.map(scheduleRow.read)
  }

  updateScheduleStatus(id: string, status: ScheduleRecord['status']): void {
    this.db.prepare('UPDATE schedule SET status = ? WHERE id = ?').run(status, id)
  }

  addPendingReply(item: NewEntry<PendingReply>): void {
    const createdAt = item.createdAt ?? nowLocal()
    const existing = this.db.prepare(
      'SELECT id, text FROM pending_replies WHERE user_id = ? AND thread_key = ? ORDER BY id DESC LIMIT 1',
    ).get(item.userId, item.threadKey) as { id: number; text: string } | undefined
    if (existing) {
      const merged = `${existing.text} / ${item.text}`.slice(0, 400)
      this.db.prepare('UPDATE pending_replies SET text = ?, created_at = ? WHERE id = ?').run(merged, createdAt, existing.id)
    } else {
      this.insert('pending_replies', pendingReplyRow.writeNew({ ...item, createdAt }))
    }
  }

  listPendingReplies(): PendingReply[] {
    const rows = this.db.prepare('SELECT * FROM pending_replies ORDER BY id ASC').all()
    return rows.map(pendingReplyRow.read)
  }

  takePendingReplies(): PendingReply[] {
    const list = this.listPendingReplies()
    if (list.length > 0) this.db.prepare('DELETE FROM pending_replies').run()
    return list
  }

  removePendingReply(id: number): boolean {
    const info = this.db.prepare('DELETE FROM pending_replies WHERE id = ?').run(id)
    return Number(info.changes) > 0
  }

  // ── 能力与作品 ──────────────────────────────────────────────────────
  upsertCapability(cap: CapabilityRecord): void {
    this.upsert('capabilities', 'name', capabilityRow.write(cap), ['kind', 'created_at'])
  }

  listCapabilities(): CapabilityRecord[] {
    const rows = this.db.prepare('SELECT * FROM capabilities ORDER BY created_at DESC').all()
    return rows.map(capabilityRow.read)
  }

  upsertWork(w: WorkRecord): void {
    const insertOnly = ['kind', 'for_user', 'created_at']
    if (w.deliveryThreadKey === undefined) insertOnly.push('delivery_thread_key')
    this.upsert('works', 'id', workRow.write(w), insertOnly)
  }

  getWork(id: string): WorkRecord | null {
    const r = this.db.prepare('SELECT * FROM works WHERE id = ?').get(id)
    return r ? workRow.read(r) : null
  }

  listWorks(kind?: WorkRecord['kind'], limit = 50): WorkRecord[] {
    const sql = kind
      ? 'SELECT * FROM works WHERE kind = ? ORDER BY created_at DESC LIMIT ?'
      : 'SELECT * FROM works ORDER BY created_at DESC LIMIT ?'
    const rows = (kind ? this.db.prepare(sql).all(kind, limit) : this.db.prepare(sql).all(limit))
    return rows.map(workRow.read)
  }

  listWorksByStatus(statuses: WorkRecord['status'][], limit = 20): WorkRecord[] {
    if (statuses.length === 0) return []
    const placeholders = statuses.map(() => '?').join(',')
    const rows = this.db.prepare(
      `SELECT * FROM works WHERE status IN (${placeholders}) ORDER BY created_at ASC LIMIT ?`,
    ).all(...statuses, limit)
    return rows.map(workRow.read)
  }

  // ── Token 账本与 Trace ──────────────────────────────────────────────
  recordTokens(entry: TokenLedgerEntry): void {
    this.insert('token_ledger', ledgerRow.writeNew({ ...entry, createdAt: entry.createdAt ?? new Date().toISOString() }))
  }

  tokenStatsSince(sinceIso: string): ReturnType<SoulStore['tokenStatsSince']> {
    const rows = this.db.prepare(
      `SELECT scene, COUNT(*) AS calls, SUM(input_tokens) AS inp, SUM(cached_tokens) AS cac,
              SUM(output_tokens) AS outp, SUM(reasoning_tokens) AS reas, SUM(est_cost_cny) AS cost
       FROM token_ledger WHERE created_at >= ? GROUP BY scene`,
    ).all(sinceIso)
    let totalInput = 0
    let totalCached = 0
    let totalOutput = 0
    let totalReasoning = 0
    let totalCostCny = 0
    const byScene: Record<string, { calls: number; input: number; cached: number; output: number }> = {}
    for (const r of rows) {
      const scene = String(r.scene)
      const inp = Number(r.inp ?? 0)
      const cac = Number(r.cac ?? 0)
      const outp = Number(r.outp ?? 0)
      const reas = Number(r.reas ?? 0)
      const cost = Number(r.cost ?? 0)
      totalInput += inp
      totalCached += cac
      totalOutput += outp
      totalReasoning += reas
      totalCostCny += cost
      byScene[scene] = { calls: Number(r.calls ?? 0), input: inp, cached: cac, output: outp }
    }
    return { totalInput, totalCached, totalOutput, totalReasoning, totalCostCny, byScene }
  }

  tokenDailySeries(days = 7): Array<{ day: string; calls: number; input: number; cached: number; output: number; costCny: number }> {
    const since = new Date(Date.now() - Math.max(1, days) * 86_400_000).toISOString()
    const rows = this.db.prepare(
      `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS calls,
              SUM(input_tokens) AS inp, SUM(cached_tokens) AS cac,
              SUM(output_tokens) AS outp, SUM(est_cost_cny) AS cost
       FROM token_ledger
       WHERE created_at >= ?
       GROUP BY substr(created_at, 1, 10)
       ORDER BY day ASC`,
    ).all(since)
    return rows.map((r) => ({
      day: String(r.day),
      calls: Number(r.calls ?? 0),
      input: Number(r.inp ?? 0),
      cached: Number(r.cac ?? 0),
      output: Number(r.outp ?? 0),
      costCny: Number(r.cost ?? 0),
    }))
  }

  logTrace(entry: TraceEntry): void {
    this.insert('traces', traceRow.writeNew({ ...entry, createdAt: entry.createdAt ?? new Date().toISOString() }))
  }

  recentTraces(limit: number, event?: string): TraceEntry[] {
    const rows = event === undefined
      ? this.db.prepare('SELECT * FROM traces ORDER BY id DESC LIMIT ?').all(limit)
      : this.db.prepare('SELECT * FROM traces WHERE event = ? ORDER BY id DESC LIMIT ?').all(event, limit)
    return rows.map(traceRow.read)
  }

  // ── 群聊滚动日志（静默流量观测 / 爬楼底表，按群自动限量清理）───────────
  appendGroupLog(entry: NewEntry<GroupLogEntry>, maxRowsPerGroup = 2000): GroupLogEntry {
    const createdAt = entry.createdAt ?? nowLocal()
    const info = this.db.prepare(
      `INSERT INTO group_log (group_id, user_id, user_name, content, has_image, at_me, mode, triggers_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      entry.groupId,
      entry.userId,
      entry.userName,
      entry.content,
      entry.hasImage ? 1 : 0,
      entry.atMe ? 1 : 0,
      entry.mode,
      JSON.stringify(entry.triggers ?? {}),
      createdAt,
    )
    const cap = Math.max(50, Math.floor(maxRowsPerGroup))
    const cntRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM group_log WHERE group_id = ?').get(entry.groupId) as { cnt?: number } | undefined
    if (Number(cntRow?.cnt ?? 0) > cap + 200) {
      this.db.prepare(
        `DELETE FROM group_log
         WHERE group_id = ?
           AND id NOT IN (SELECT id FROM group_log WHERE group_id = ? ORDER BY id DESC LIMIT ?)`,
      ).run(entry.groupId, entry.groupId, cap)
    }
    return {
      id: Number(info.lastInsertRowid),
      groupId: entry.groupId,
      userId: entry.userId,
      userName: entry.userName,
      content: entry.content,
      hasImage: entry.hasImage,
      atMe: entry.atMe,
      mode: entry.mode,
      triggers: entry.triggers ?? {},
      createdAt,
    }
  }

  recentGroupLogs(groupId: string, limit = 100): GroupLogEntry[] {
    const rows = this.db.prepare(
      'SELECT * FROM group_log WHERE group_id = ? ORDER BY id DESC LIMIT ?',
    ).all(groupId, limit) as Array<Record<string, unknown>>
    return rows.reverse().map((r) => {
      let triggers: Record<string, unknown> = {}
      try {
        const parsed = JSON.parse(String(r.triggers_json ?? '{}')) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          triggers = parsed as Record<string, unknown>
        }
      } catch {
        triggers = {}
      }
      return {
        id: Number(r.id),
        groupId: String(r.group_id),
        userId: String(r.user_id),
        userName: String(r.user_name),
        content: String(r.content),
        hasImage: Boolean(r.has_image),
        atMe: Boolean(r.at_me),
        mode: r.mode === 'active' ? 'active' : 'shadow',
        triggers,
        createdAt: String(r.created_at),
      }
    })
  }

  // 一键原子清空该 bot 的全部运行记忆（人设与技能文件保留）
  wipeRuntimeData(): void {
    this.db.exec(`
      BEGIN;
      DELETE FROM messages;
      DELETE FROM memories;
      DELETE FROM relations;
      DELETE FROM body_state;
      DELETE FROM emotion_causes;
      DELETE FROM desires;
      DELETE FROM approvals;
      DELETE FROM schedule;
      DELETE FROM pending_replies;
      DELETE FROM works;
      DELETE FROM token_ledger;
      DELETE FROM traces;
      DELETE FROM group_log;
      COMMIT;
    `)
  }

  close(): void {
    this.db.close()
  }
}
