#!/usr/bin/env node
// 群聊静默观测（Shadow Mode）流量与触发统计脚本。
// 用法：node scripts/group-shadow-report.ts [--config ./zysoul.config.json] [--db <soul.db>] [--group 278784834] [--hours 24]
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

interface CliArgs {
  configPath: string
  dbPath?: string
  groupId?: string
  hours: number
}

function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = { configPath: './zysoul.config.json', hours: 24 }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--config' && argv[i + 1]) out.configPath = argv[++i]!
    else if (a === '--db' && argv[i + 1]) out.dbPath = argv[++i]!
    else if (a === '--group' && argv[i + 1]) out.groupId = argv[++i]!
    else if (a === '--hours' && argv[i + 1]) out.hours = Math.max(1, Number(argv[++i]) || 24)
  }
  return out
}

interface LogRow {
  id: number
  group_id: string
  user_id: string
  user_name: string
  content: string
  has_image: number
  at_me: number
  mode: string
  triggers_json: string
  created_at: string
}

interface TriggerObj {
  atMe?: boolean
  nameHit?: boolean
  looksLikeQuestion?: boolean
  looksLikeEmotion?: boolean
  wouldOldCheapGate?: boolean
  wouldConservativeTrigger?: boolean
  ignoredUser?: boolean
}

function parseTriggers(raw: string): TriggerObj {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as TriggerObj
  } catch {
    // ignore malformed json
  }
  return {}
}

function resolveDbPath(args: CliArgs): string {
  if (args.dbPath) return resolve(args.dbPath)
  const cfgPath = resolve(args.configPath)
  const raw = JSON.parse(readFileSync(cfgPath, 'utf8')) as { bots?: Array<{ dataDir?: string }> }
  const dataDir = raw.bots?.[0]?.dataDir
  if (!dataDir) throw new Error(`未在 ${cfgPath} 找到 bots[0].dataDir，请使用 --db 显式指定 soul.db 路径`)
  return join(resolve(cfgPath, '..', dataDir), 'soul.db')
}

const args = parseArgs(process.argv.slice(2))
const dbPath = resolveDbPath(args)
const db = new DatabaseSync(dbPath, { readOnly: true })

try {
  const groups = args.groupId
    ? [args.groupId]
    : (db.prepare('SELECT DISTINCT group_id FROM group_log ORDER BY group_id').all() as Array<{ group_id: string }>).map((r) => r.group_id)

  if (groups.length === 0) {
    console.log(`group_log 暂无观测记录（db: ${dbPath}）。`)
    process.exit(0)
  }

  const cutoffMs = Date.now() - args.hours * 3_600_000

  for (const groupId of groups) {
    const allRows = db.prepare(
      'SELECT * FROM group_log WHERE group_id = ? ORDER BY id ASC',
    ).all(groupId) as unknown as LogRow[]

    const rows = allRows.filter((r) => {
      const ts = Date.parse(r.created_at.replace(' ', 'T'))
      return !Number.isFinite(ts) || ts >= cutoffMs
    })

    console.log(`\n==================== 群 ${groupId}（近 ${args.hours} 小时观测报告）====================`)
    if (rows.length === 0) {
      console.log('该时间窗口内暂无消息。')
      continue
    }

    const firstAt = rows[0]!.created_at
    const lastAt = rows[rows.length - 1]!.created_at
    const spanHours = Math.max(
      1 / 60,
      (Date.parse(lastAt.replace(' ', 'T')) - Date.parse(firstAt.replace(' ', 'T'))) / 3_600_000,
    )

    const byHour = new Map<string, number>()
    const byUser = new Map<string, { name: string; count: number }>()
    let imgCount = 0
    let totalChars = 0
    let atMeCount = 0
    let nameHitCount = 0
    let oldGateCount = 0
    let oldGateQuestionCount = 0
    let oldGateEmotionCount = 0
    let conservativeCount = 0
    let ignoredCount = 0
    const conservativeHits: Array<{ at: string; user: string; reason: string; content: string }> = []

    // 粗略估算旧策略 groupBatcher 批次数（相邻消息间隔 > 2s 算新一批）
    let estimatedOldBatches = 0
    let prevTs = Number.NaN

    for (const r of rows) {
      const hourKey = r.created_at.slice(0, 13)
      byHour.set(hourKey, (byHour.get(hourKey) ?? 0) + 1)

      const curU = byUser.get(r.user_id) ?? { name: r.user_name, count: 0 }
      curU.name = r.user_name || curU.name
      curU.count += 1
      byUser.set(r.user_id, curU)

      if (r.has_image) imgCount += 1
      totalChars += r.content.length

      const ts = Date.parse(r.created_at.replace(' ', 'T'))
      if (!Number.isFinite(prevTs) || (Number.isFinite(ts) && ts - prevTs > 2000)) {
        estimatedOldBatches += 1
      }
      if (Number.isFinite(ts)) prevTs = ts

      const t = parseTriggers(r.triggers_json)
      if (t.ignoredUser) ignoredCount += 1
      if (t.atMe) atMeCount += 1
      if (t.nameHit) nameHitCount += 1
      if (t.wouldOldCheapGate) {
        oldGateCount += 1
        if (t.looksLikeQuestion) oldGateQuestionCount += 1
        if (t.looksLikeEmotion) oldGateEmotionCount += 1
      }
      if (t.wouldConservativeTrigger) {
        conservativeCount += 1
        conservativeHits.push({
          at: r.created_at,
          user: `${r.user_name}(${r.user_id})`,
          reason: [t.atMe ? '@我' : '', t.nameHit ? '提名字' : ''].filter(Boolean).join('+'),
          content: r.content.slice(0, 100),
        })
      }
    }

    const peakHour = [...byHour.entries()].sort((a, b) => b[1] - a[1])[0]
    const topSpeakers = [...byUser.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 10)

    console.log(`观测跨度：${firstAt} ~ ${lastAt}（约 ${spanHours.toFixed(1)} 小时）`)
    console.log(`消息总量：${rows.length} 条（均速 ${(rows.length / spanHours).toFixed(1)} 条/小时，峰值 ${peakHour?.[0] ?? '-'} 时段 ${peakHour?.[1] ?? 0} 条）`)
    console.log(`去重发言人：${byUser.size} 人 | 含图消息：${imgCount} 条 (${((imgCount / rows.length) * 100).toFixed(1)}%) | 平均字数：${(totalChars / rows.length).toFixed(1)} 字`)
    if (ignoredCount > 0) console.log(`已忽略 Bot/名单消息：${ignoredCount} 条`)

    console.log('\n[触发模拟对比]')
    console.log(`- 旧策略估算 shouldWait 调用：约 ${estimatedOldBatches} 次（旁观期纯空烧）`)
    console.log(`- 旧策略 cheapGate 放行判插话：${oldGateCount} 次（其中疑似疑问 ${oldGateQuestionCount} 次、情绪吐槽 ${oldGateEmotionCount} 次）`)
    console.log(`- 新克制策略（仅 @我 或 提名字）：${conservativeCount} 次（@我 ${atMeCount} 次 / 提名字 ${nameHitCount} 次）`)

    console.log('\n[最活跃发言人 Top 10（排查其他机器人 / 复读机）]')
    for (const [uid, info] of topSpeakers) {
      console.log(`- ${info.name} (${uid}): ${info.count} 条`)
    }

    if (conservativeHits.length > 0) {
      console.log('\n[新克制策略命中原话（最多列前 20 条）]')
      for (const hit of conservativeHits.slice(0, 20)) {
        console.log(`- [${hit.at}] (${hit.reason}) ${hit.user}: ${hit.content}`)
      }
    }
  }
} finally {
  db.close()
}
