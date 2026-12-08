#!/usr/bin/env node
// 离线 QQ 回复语感与去 AI 味抽检 CLI（支持 soul.db 或评测 JSON）。
// 用法：
//   node scripts/audit-ai-tone.ts --db <path/to/soul.db> [--json-only] [--out <report.json>]
//   node scripts/audit-ai-tone.ts --json <path/to/eval.json> [--side upgraded|baseline] [--json-only] [--out <report.json>]
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { invitesAnswer } from '../src/soul/conversation/questions.ts'

export interface AuditSample {
  sessionKey: string
  text: string
  isOpening: boolean
  userText?: string
  createdAt?: string
}

export interface RepeatedOpeningGroup {
  normalized: string
  example: string
  count: number
}

export interface AuditReport {
  source: string
  totalReplies: number
  totalChars: number
  dash: {
    count: number
    per1kChars: number
  }
  contrastiveReversal: {
    count: number
    per1kChars: number
  }
  conclusionColon: {
    count: number
    per1kChars: number
  }
  questionStats: {
    trailingQuestionCount: number
    trailingQuestionRate: number
    heuristicQuestionCount: number
    heuristicQuestionRate: number
  }
  openingRepetition: {
    openingCount: number
    uniqueExactCount: number
    totalPairs: number
    exactDuplicatePairs: number
    exactDuplicateRate: number
    highSimilarityPairs: number
    highSimilarityRate: number
    similarityThreshold: number
    topRepeated: RepeatedOpeningGroup[]
  }
  lengthStats: {
    meanChars: number
    stdDevChars: number
    cv: number
    minChars: number
    maxChars: number
  }
}

const DASH_RE = /——/g
const CONTRASTIVE_PATTERNS = [
  /(?:不是|并非|不只是|与其说)[^，。！？!?\n]{1,24}[，,]?\s*(?:而是|不如说)/g,
  /(?:表面上?|看似)[^，。！？!?\n]{1,18}[，,]?\s*(?:实际上?|实则|其实)/g,
]
const CONCLUSION_COLON_RE = /(?:核心是|关键在于|结论是|原因(?:有|如下|在于|是)|一句话总结|说白了|问题在于|真相是|本质上?是|总结一下|也就是说)\s*[：:]/g
const TRAILING_QUESTION_RE = /[?？][」”’"'）)\s]*$/
const HIGH_SIMILARITY_THRESHOLD = 0.6

function round(value: number, digits = 4): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function countNonSpaceChars(text: string): number {
  return text.replace(/\s+/g, '').length
}

function countMatches(text: string, re: RegExp): number {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`
  const clone = new RegExp(re.source, flags)
  let total = 0
  while (clone.exec(text) !== null) total += 1
  return total
}

export function normalizeOpening(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s~～…·.,，。！？!?：:;；、"'“”‘’「」『』（）()[\]【】—\-]+/g, '')
}

function charBigrams(text: string): Set<string> {
  const set = new Set<string>()
  if (text.length < 2) {
    if (text.length === 1) set.add(text)
    return set
  }
  for (let i = 0; i < text.length - 1; i++) {
    set.add(text.slice(i, i + 2))
  }
  return set
}

export function bigramJaccard(a: string, b: string): number {
  if (!a && !b) return 1
  if (!a || !b) return 0
  if (a === b) return 1
  const setA = charBigrams(a)
  const setB = charBigrams(b)
  let intersection = 0
  for (const gram of setA) {
    if (setB.has(gram)) intersection += 1
  }
  const union = setA.size + setB.size - intersection
  return union > 0 ? intersection / union : 0
}

export function auditSamples(samples: ReadonlyArray<AuditSample>, source = 'inline'): AuditReport {
  const cleaned = samples
    .map((s) => ({ ...s, text: s.text.trim() }))
    .filter((s) => s.text.length > 0)

  const lengths: number[] = []
  let totalChars = 0
  let dashCount = 0
  let contrastiveCount = 0
  let conclusionColonCount = 0
  let trailingQuestionCount = 0
  let heuristicQuestionCount = 0

  for (const item of cleaned) {
    const len = countNonSpaceChars(item.text)
    lengths.push(len)
    totalChars += len
    dashCount += countMatches(item.text, DASH_RE)
    for (const pat of CONTRASTIVE_PATTERNS) {
      contrastiveCount += countMatches(item.text, pat)
    }
    conclusionColonCount += countMatches(item.text, CONCLUSION_COLON_RE)
    if (TRAILING_QUESTION_RE.test(item.text)) trailingQuestionCount += 1
    if (invitesAnswer(item.text)) heuristicQuestionCount += 1
  }

  const totalReplies = cleaned.length
  const per1k = (n: number) => (totalChars > 0 ? round((n / totalChars) * 1000, 3) : 0)
  const rate = (n: number, denom: number) => (denom > 0 ? round(n / denom, 4) : 0)

  const openings = cleaned.filter((s) => s.isOpening)
  const normOpenings = openings.map((o) => ({
    raw: o.text,
    norm: normalizeOpening(o.text),
  }))

  const groupMap = new Map<string, { example: string; count: number }>()
  for (const item of normOpenings) {
    const existing = groupMap.get(item.norm)
    if (existing) existing.count += 1
    else groupMap.set(item.norm, { example: item.raw, count: 1 })
  }

  let totalPairs = 0
  let exactDuplicatePairs = 0
  let highSimilarityPairs = 0
  for (let i = 0; i < normOpenings.length; i++) {
    for (let j = i + 1; j < normOpenings.length; j++) {
      totalPairs += 1
      const a = normOpenings[i]!.norm
      const b = normOpenings[j]!.norm
      if (a === b) {
        exactDuplicatePairs += 1
        highSimilarityPairs += 1
      } else if (bigramJaccard(a, b) >= HIGH_SIMILARITY_THRESHOLD) {
        highSimilarityPairs += 1
      }
    }
  }

  const topRepeated: RepeatedOpeningGroup[] = [...groupMap.entries()]
    .filter(([, g]) => g.count > 1)
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 5)
    .map(([normalized, g]) => ({ normalized, example: g.example, count: g.count }))

  const meanChars = totalReplies > 0 ? lengths.reduce((sum, v) => sum + v, 0) / totalReplies : 0
  const variance = totalReplies > 0
    ? lengths.reduce((sum, v) => sum + (v - meanChars) ** 2, 0) / totalReplies
    : 0
  const stdDevChars = Math.sqrt(variance)

  return {
    source,
    totalReplies,
    totalChars,
    dash: {
      count: dashCount,
      per1kChars: per1k(dashCount),
    },
    contrastiveReversal: {
      count: contrastiveCount,
      per1kChars: per1k(contrastiveCount),
    },
    conclusionColon: {
      count: conclusionColonCount,
      per1kChars: per1k(conclusionColonCount),
    },
    questionStats: {
      trailingQuestionCount,
      trailingQuestionRate: rate(trailingQuestionCount, totalReplies),
      heuristicQuestionCount,
      heuristicQuestionRate: rate(heuristicQuestionCount, totalReplies),
    },
    openingRepetition: {
      openingCount: openings.length,
      uniqueExactCount: groupMap.size,
      totalPairs,
      exactDuplicatePairs,
      exactDuplicateRate: rate(exactDuplicatePairs, totalPairs),
      highSimilarityPairs,
      highSimilarityRate: rate(highSimilarityPairs, totalPairs),
      similarityThreshold: HIGH_SIMILARITY_THRESHOLD,
      topRepeated,
    },
    lengthStats: {
      meanChars: round(meanChars, 2),
      stdDevChars: round(stdDevChars, 2),
      cv: meanChars > 0 ? round(stdDevChars / meanChars, 4) : 0,
      minChars: lengths.length > 0 ? Math.min(...lengths) : 0,
      maxChars: lengths.length > 0 ? Math.max(...lengths) : 0,
    },
  }
}

export function loadSamplesFromDb(dbPath: string): AuditSample[] {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rows = db.prepare(
      'SELECT id, thread_key, role, content, created_at FROM messages ORDER BY thread_key ASC, id ASC',
    ).all() as Array<{
      id: number
      thread_key: string
      role: string
      content: string
      created_at: string
    }>

    const seenOpening = new Set<string>()
    const lastUserByThread = new Map<string, string>()
    const samples: AuditSample[] = []

    for (const row of rows) {
      const text = String(row.content ?? '').trim()
      if (!text) continue
      if (row.role === 'user') {
        lastUserByThread.set(row.thread_key, text)
        continue
      }
      if (row.role !== 'assistant') continue
      const isOpening = !seenOpening.has(row.thread_key)
      if (isOpening) seenOpening.add(row.thread_key)
      samples.push({
        sessionKey: row.thread_key,
        text,
        isOpening,
        userText: lastUserByThread.get(row.thread_key),
        createdAt: row.created_at,
      })
    }
    return samples
  } finally {
    db.close()
  }
}

interface JsonTurnLike {
  user?: string
  reply?: string
  text?: string
  content?: string
  role?: string
  sessionId?: string
  threadKey?: string
  userId?: string
  isOpening?: boolean
}

export function loadSamplesFromJson(jsonPath: string, side: 'upgraded' | 'baseline' = 'upgraded'): AuditSample[] {
  const raw: unknown = JSON.parse(readFileSync(jsonPath, 'utf8').replace(/^\uFEFF/, ''))

  // 1) 字符串数组：每条视为一个独立会话开场回复
  if (Array.isArray(raw) && raw.every((item) => typeof item === 'string')) {
    return raw.map((text, idx) => ({
      sessionKey: `item_${idx}`,
      text,
      isOpening: true,
    }))
  }

  // 2) eval-persona.ts 输出格式：{ samples: [{ id, upgraded: [...], baseline: [...] }] }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>
    if (Array.isArray(obj.samples)) {
      const out: AuditSample[] = []
      for (let i = 0; i < obj.samples.length; i++) {
        const entry = obj.samples[i]
        if (!entry || typeof entry !== 'object') continue
        const rec = entry as Record<string, unknown>
        const sessionKey = typeof rec.id === 'string' && rec.id ? rec.id : `sample_${i}`
        const turnsRaw = rec[side] ?? rec.turns ?? rec.replies
        if (!Array.isArray(turnsRaw)) continue
        let openingSeen = false
        for (const t of turnsRaw) {
          if (typeof t === 'string') {
            out.push({ sessionKey, text: t, isOpening: !openingSeen })
            openingSeen = true
            continue
          }
          if (!t || typeof t !== 'object') continue
          const turn = t as JsonTurnLike
          const text = (turn.reply ?? turn.text ?? turn.content ?? '').trim()
          if (!text) continue
          out.push({
            sessionKey,
            text,
            isOpening: turn.isOpening ?? !openingSeen,
            userText: turn.user,
          })
          openingSeen = true
        }
      }
      return out
    }
    if (Array.isArray(obj.messages)) {
      return extractFromRecordList(obj.messages)
    }
    if (Array.isArray(obj.replies)) {
      return extractFromRecordList(obj.replies)
    }
  }

  // 3) 通用对象数组：[{ threadKey/sessionId/userId, role?, reply/text/content, isOpening? }]
  if (Array.isArray(raw)) {
    return extractFromRecordList(raw)
  }

  throw new Error(`Unsupported JSON structure in ${jsonPath}`)
}

function extractFromRecordList(list: unknown[]): AuditSample[] {
  const seenSession = new Set<string>()
  const out: AuditSample[] = []
  for (let i = 0; i < list.length; i++) {
    const item = list[i]
    if (typeof item === 'string') {
      out.push({ sessionKey: `item_${i}`, text: item, isOpening: true })
      continue
    }
    if (!item || typeof item !== 'object') continue
    const rec = item as JsonTurnLike
    if (rec.role && rec.role !== 'assistant') continue
    const text = (rec.reply ?? rec.text ?? rec.content ?? '').trim()
    if (!text) continue
    const sessionKey = rec.sessionId ?? rec.threadKey ?? rec.userId ?? `item_${i}`
    const isOpening = rec.isOpening ?? !seenSession.has(sessionKey)
    seenSession.add(sessionKey)
    out.push({
      sessionKey,
      text,
      isOpening,
      userText: rec.user,
    })
  }
  return out
}

function pct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`
}

export function formatAuditSummary(report: AuditReport): string {
  const lines = [
    `=== AI 语感离线抽检报告（${report.source}） ===`,
    `样本量：${report.totalReplies} 条回复 / ${report.totalChars} 字`,
    `破折号「——」：${report.dash.count} 次（${report.dash.per1kChars} / 千字）`,
    `「不是…而是…」翻案腔：${report.contrastiveReversal.count} 次（${report.contrastiveReversal.per1kChars} / 千字）`,
    `结论提示冒号：${report.conclusionColon.count} 次（${report.conclusionColon.per1kChars} / 千字）`,
    `问句统计：句尾问号 ${report.questionStats.trailingQuestionCount}/${report.totalReplies}（${pct(report.questionStats.trailingQuestionRate)}），启发式反问 ${report.questionStats.heuristicQuestionCount}/${report.totalReplies}（${pct(report.questionStats.heuristicQuestionRate)}）`,
    `跨会话开场重复（${report.openingRepetition.openingCount} 个会话，${report.openingRepetition.uniqueExactCount} 个不重复开场）：精确重复率 ${pct(report.openingRepetition.exactDuplicateRate)}（${report.openingRepetition.exactDuplicatePairs}/${report.openingRepetition.totalPairs} 对），高相似重复率(≥${report.openingRepetition.similarityThreshold}) ${pct(report.openingRepetition.highSimilarityRate)}（${report.openingRepetition.highSimilarityPairs}/${report.openingRepetition.totalPairs} 对）`,
    `回复长度分布：均值 ${report.lengthStats.meanChars} 字，标准差 ${report.lengthStats.stdDevChars} 字（CV=${report.lengthStats.cv}，范围 ${report.lengthStats.minChars}–${report.lengthStats.maxChars} 字）`,
  ]
  if (report.openingRepetition.topRepeated.length > 0) {
    lines.push('高频重复开场：')
    for (const g of report.openingRepetition.topRepeated) {
      lines.push(`  - [${g.count}次] ${g.example}`)
    }
  }
  return lines.join('\n')
}

function parseCliArgs(argv: string[]): {
  dbPath: string
  jsonPath: string
  side: 'upgraded' | 'baseline'
  outPath: string
  jsonOnly: boolean
} {
  const get = (flag: string): string => {
    const idx = argv.indexOf(flag)
    return idx >= 0 && argv[idx + 1] ? argv[idx + 1]! : ''
  }
  const sideRaw = get('--side')
  const side: 'upgraded' | 'baseline' = sideRaw === 'baseline' ? 'baseline' : 'upgraded'
  return {
    dbPath: get('--db'),
    jsonPath: get('--json'),
    side,
    outPath: get('--out'),
    jsonOnly: argv.includes('--json-only'),
  }
}

function main(): void {
  const opts = parseCliArgs(process.argv.slice(2))
  if ((!opts.dbPath && !opts.jsonPath) || (opts.dbPath && opts.jsonPath)) {
    console.error('用法：node scripts/audit-ai-tone.ts (--db <soul.db> | --json <eval.json>) [--side upgraded|baseline] [--json-only] [--out <file>]')
    process.exit(1)
  }

  const samples = opts.dbPath
    ? loadSamplesFromDb(resolve(opts.dbPath))
    : loadSamplesFromJson(resolve(opts.jsonPath), opts.side)
  const source = opts.dbPath ? `db:${opts.dbPath}` : `json:${opts.jsonPath} (${opts.side})`
  const report = auditSamples(samples, source)
  const jsonText = JSON.stringify(report, null, 2)

  if (opts.outPath) {
    writeFileSync(resolve(opts.outPath), jsonText, 'utf8')
  }
  if (opts.jsonOnly) {
    console.log(jsonText)
  } else {
    console.log(formatAuditSummary(report))
    console.log('')
    console.log(jsonText)
  }
}

const isEntrypoint = process.argv[1]
  ? import.meta.url === pathToFileURL(resolve(process.argv[1])).href
  : false

if (isEntrypoint) {
  main()
}
