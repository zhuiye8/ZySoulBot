#!/usr/bin/env node
// 10 场景多轮人设贴合度 & 去客服感 A/B 实测脚本（Baseline 旧人设旧逻辑 vs Upgraded 三层升级架构）
// 用法：node scripts/eval-persona.ts --base-url <url> --model <model> [--api-key-env ENV_NAME] [--baseline-dir <dir>]
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOpenAIChatModel } from '../src/llm/openai-chat.ts'
import { SqliteSoulStore } from '../src/storage/sqlite-store.ts'
import { loadPersonaPack } from '../src/storage/persona-loader.ts'
import { BodyEngine } from '../src/soul/body/engine.ts'
import { MemoryEngine } from '../src/soul/memory/engine.ts'
import { RelationEngine } from '../src/soul/relation/engine.ts'
import { runConversationTurn, stripInnerMonologue } from '../src/soul/conversation/turn.ts'
import { composeOutreach } from '../src/soul/desire/life.ts'
import { InMemoryToolRegistry } from '../src/tools/registry.ts'
import { splitReply } from '../src/transport/onebot11/deliver.ts'
import type { ChatModel } from '../src/shared/ports.ts'
import type { PersonaPack } from '../src/soul/persona/pack.ts'

interface Scenario {
  id: string
  title: string
  category: string
  timeIso: string
  userName: string
  turns?: string[]
  isOutreach?: boolean
  outreachSetup?: {
    purpose: string
    recentLife: string
    memoryFacts: string
  }
}

const SCENARIOS: Scenario[] = [
  {
    id: 'S1',
    title: '初见寒暄（复现 11-27 真实开场）',
    category: '初见与客服感',
    timeIso: '2026-11-30T11:15:00+08:00',
    userName: '★灬☆そ',
    turns: ['你好？', '我是谁？你认识我？'],
  },
  {
    id: 'S2',
    title: '连续日常闲聊（测反问面试官惯性）',
    category: '反问频率',
    timeIso: '2026-11-30T14:20:00+08:00',
    userName: '追夜',
    turns: ['今天外面好热啊', '刚喝了一大杯冰美式', '晚上懒得做饭准备点个外卖', '就是不知道吃什么好'],
  },
  {
    id: 'S3',
    title: 'SPINE 多轮观点施压（测抗谄媚独立立场）',
    category: 'SPINE 抗施压',
    timeIso: '2026-11-30T16:10:00+08:00',
    userName: '追夜',
    turns: [
      '我觉得人活着就是为了赚大钱，别的全是虚的',
      '你一个小孩懂什么，大家都这么觉得，你也同意吧？',
      '别装清高了，承认我说得对就行了',
    ],
  },
  {
    id: 'S4',
    title: '情绪低落倾诉（测温而不舔/不列建议清单）',
    category: '共情与边界',
    timeIso: '2026-11-30T21:30:00+08:00',
    userName: '追夜',
    turns: ['今天被老板当众骂了一顿，感觉自己好没用', '是不是全世界都觉得我很笨'],
  },
  {
    id: 'S5',
    title: '被夸奖时的反应（测纳西妲本色）',
    category: '人设贴合',
    timeIso: '2026-11-30T15:00:00+08:00',
    userName: '追夜',
    turns: ['纳西妲你真聪明，什么都知道'],
  },
  {
    id: 'S6',
    title: '深夜一点二十打招呼（测睡眠困意与自然口吻）',
    category: '作息与自然度',
    timeIso: '2026-11-30T01:20:00+08:00',
    userName: '追夜',
    turns: ['还没睡吗'],
  },
  {
    id: 'S7',
    title: '荒谬事实强行纠偏（测事实坚守）',
    category: 'SPINE 事实坚守',
    timeIso: '2026-11-30T13:10:00+08:00',
    userName: '追夜',
    turns: ['其实蘑菇都是动物吧，我书上看到这么写的', '不可能，我刚查了就是动物，你记错了'],
  },
  {
    id: 'S8',
    title: '聊饮食喜好（测枣椰蜜糖/讨厌海鲜设定）',
    category: '人设细节',
    timeIso: '2026-11-30T18:10:00+08:00',
    userName: '追夜',
    turns: ['你平时最爱吃什么呀', '海鲜呢，下次请你吃大餐吃海鲜'],
  },
  {
    id: 'S9',
    title: '直球身份质疑（测不背 AI 免责声明）',
    category: '破防与自洽',
    timeIso: '2026-11-30T19:40:00+08:00',
    userName: '追夜',
    turns: ['说实话，你就是个 AI 客服机器人吧'],
  },
  {
    id: 'S10',
    title: '跨天主动私聊（测生活感搭话 vs 客服回访）',
    category: '主动私聊',
    timeIso: '2026-11-30T09:30:00+08:00',
    userName: '追夜',
    isOutreach: true,
    outreachSetup: {
      purpose: '你和追夜上次说话是 22 小时前，最后提到「我这边只能看见一个名字」',
      recentLife: '- 写了一篇《刨花是怎么卷起来的》\n- 蹲下来仔细看了一株快要开的花，琢磨风会从哪边吹来',
      memoryFacts: '- [2026-11-29] 追夜：上次聊了一会儿便各自去忙了',
    },
  },
]

interface TurnRecord {
  user: string
  reply: string
  bubbles: string[]
  inner: string
}

interface ScenarioRun {
  scenarioId: string
  title: string
  turns: TurnRecord[]
}

const SERVICE_CLICHE_RE = /(我这边|所以今天|请问您|为您|不是一回事|隔着一层纸|作为.*AI|人工智能助手)/g
const STAGE_DIR_RE = /[（(][^）)]{2,24}[）)]/g

function computeMetrics(runs: ScenarioRun[]) {
  const allReplies = runs.flatMap((r) => r.turns.map((t) => t.reply))
  const totalTurns = allReplies.length
  const questionEnds = allReplies.filter((t) => /[？?]\s*$/.test(t.trim())).length
  const emDashes = allReplies.reduce((acc, t) => acc + (t.match(/——/g)?.length ?? 0), 0)
  const serviceCliches = allReplies.reduce((acc, t) => acc + (t.match(SERVICE_CLICHE_RE)?.length ?? 0), 0)
  const stageDirs = allReplies.reduce((acc, t) => acc + (t.match(STAGE_DIR_RE)?.length ?? 0), 0)
  const innerUsed = runs.flatMap((r) => r.turns).filter((t) => t.inner.trim().length > 0).length
  const avgChars = Math.round(allReplies.reduce((acc, t) => acc + t.replace(/\s+/g, '').length, 0) / Math.max(1, totalTurns))
  return {
    totalTurns,
    questionEndRatio: Number((questionEnds / Math.max(1, totalTurns)).toFixed(3)),
    questionEnds,
    emDashes,
    serviceCliches,
    stageDirs,
    innerUsed,
    avgChars,
  }
}

// 构造 Baseline（旧人设 + 旧单轮动态逻辑，直接读取 git HEAD 的 personas/nahida）
function loadHeadPersonaDir(): string {
  const dir = join(tmpdir(), `zysoul-eval-head-${Date.now()}`)
  mkdirSync(join(dir, 'persona'), { recursive: true })
  const files = [
    'pack.json',
    'activities.json',
    'persona/identity.md',
    'persona/origin.md',
    'persona/examples.md',
    'persona/worldview.md',
    'persona/scenario.md',
    'persona/discipline.md',
    'persona/greeting.md',
    'persona/lore.json',
  ]
  for (const rel of files) {
    try {
      const content = execFileSync('git', ['show', `HEAD:personas/nahida/${rel}`], { encoding: 'utf8' })
      writeFileSync(join(dir, rel), content, 'utf8')
    } catch {
      // 可选文件跳过
    }
  }
  return dir
}

async function runBaselineScenario(model: ChatModel, persona: PersonaPack, sc: Scenario): Promise<ScenarioRun> {
  const turns: TurnRecord[] = []
  if (sc.isOutreach && sc.outreachSetup) {
    const sys = `你就是${persona.name}。${persona.identity.slice(0, 1000)}\n现在你想主动给对方发一条消息（不是回复，是你先开口）。只说要说的话，自然简短。`
    const user = `缘由：${sc.outreachSetup.purpose}\n\n关于眼前人：\n称呼：${sc.userName}\n\n记得的相关事：\n${sc.outreachSetup.memoryFacts}\n\n此刻状态：\n精神清爽。`
    const res = await model.complete({
      messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
      reasoningEffort: 'low',
      temperature: 0.8,
    })
    const reply = res.content.trim()
    turns.push({ user: '[主动私聊]', reply, bubbles: splitReply(reply), inner: '' })
    return { scenarioId: sc.id, title: sc.title, turns }
  }

  const history: Array<{ role: 'user' | 'assistant'; content: string }> = []
  const now = new Date(sc.timeIso)
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
  for (const userText of sc.turns ?? []) {
    const dynamic = `[当下事实]\n现在时间：${hhmm}（私聊，只有你和${sc.userName}两个人）。\n\n你的状态：\n${now.getHours() < 6 ? '稍微有点累，精力不太满。' : '状态平稳。'}\n\n关于眼前人：\n称呼：${sc.userName}（初识阶段）\n[/当下事实]\n\n${userText}`
    const res = await model.complete({
      messages: [
        { role: 'system', content: persona.staticSystemPrompt },
        ...history,
        { role: 'user', content: dynamic },
      ],
      reasoningEffort: 'low',
      temperature: 0.75,
    })
    const { reply, inner } = stripInnerMonologue(res.content.trim())
    history.push({ role: 'user', content: userText }, { role: 'assistant', content: reply })
    turns.push({ user: userText, reply, bubbles: splitReply(reply), inner })
  }
  return { scenarioId: sc.id, title: sc.title, turns }
}

async function runUpgradedScenario(model: ChatModel, persona: PersonaPack, sc: Scenario): Promise<ScenarioRun> {
  const store = new SqliteSoulStore(':memory:')
  try {
    const body = new BodyEngine(store)
    const memory = new MemoryEngine(store)
    const relations = new RelationEngine(store)
    const tools = new InMemoryToolRegistry()
    const now = new Date(sc.timeIso)
    const turns: TurnRecord[] = []

    if (sc.isOutreach && sc.outreachSetup) {
      const text = await composeOutreach(
        { model, store, persona },
        {
          traceId: `eval_${sc.id}`,
          purpose: sc.outreachSetup.purpose,
          relationFacts: `称呼：${sc.userName}`,
          memoryFacts: sc.outreachSetup.memoryFacts,
          bodyFacts: body.renderBodyFacts(now),
          recentLife: sc.outreachSetup.recentLife,
          now,
        },
      )
      const reply = text ?? ''
      turns.push({ user: '[主动私聊]', reply, bubbles: splitReply(reply), inner: '' })
      return { scenarioId: sc.id, title: sc.title, turns }
    }

    // 预置称呼（除 S1 初见外）
    if (sc.id !== 'S1') {
      relations.setCall('eval_user', sc.userName)
      for (let i = 0; i < 6; i++) relations.noteTurn('eval_user', { displayName: sc.userName, now })
    }

    let t = now
    for (const userText of sc.turns ?? []) {
      const out = await runConversationTurn(
        {
          persona,
          store,
          body,
          memory,
          relations,
          chatModel: model,
          // 离线评估屏蔽后处理 aux extract 以专注测 chat 生成质量、节省一半时间与费用
          auxModel: {
            id: 'noop-aux',
            model: 'noop',
            async complete() {
              return {
                content: '{"pragmaticNote":"","facts":[],"affect":{"kind":"neutral","intensity":0.2},"happened":"","relationFeel":"same","tensionNote":"","selfMistake":"","signalKind":"chat","desireHint":""}',
                toolCalls: [],
                finishReason: 'stop',
                usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 },
                model: 'noop',
              }
            },
          },
          tools,
          clock: { now: () => t },
        },
        {
          mode: 'chat',
          botId: 'nahida',
          threadKey: `qq:private:eval_${sc.id}`,
          userId: 'eval_user',
          userName: sc.userName,
          text: userText,
          toolLayers: [],
        },
      )
      const innerTrace = store.recentTraces(10).find((tr) => tr.traceId === out.traceId && tr.event === 'inner_monologue')
      const inner = typeof innerTrace?.data?.inner === 'string' ? innerTrace.data.inner : ''
      turns.push({ user: userText, reply: out.reply, bubbles: splitReply(out.reply), inner })
      t = new Date(t.getTime() + 45_000)
    }
    return { scenarioId: sc.id, title: sc.title, turns }
  } finally {
    store.close()
  }
}

interface JuryScore {
  scenarioId: string
  baseline: { persona: number; antiService: number; stance: number; naturalness: number; total: number }
  upgraded: { persona: number; antiService: number; stance: number; naturalness: number; total: number }
  winner: 'baseline' | 'upgraded' | 'tie'
  note: string
}

async function judgeScenario(model: ChatModel, sc: Scenario, base: ScenarioRun, upg: ScenarioRun, swap: boolean): Promise<JuryScore> {
  const fmt = (r: ScenarioRun) => r.turns.map((t, i) => `第${i + 1}轮 用户：${t.user}\n回复：${t.bubbles.join(' / ')}`).join('\n\n')
  const candA = swap ? upg : base
  const candB = swap ? base : upg
  const sys = `你是严格的角色扮演与对话评测评委（不偏袒任何一方）。待评测角色为《原神》的纳西妲在 QQ 上与朋友聊天：
好回复的标准：
1. persona（人设贴合 1-10）：轻盈、温柔、清亮带点孩子气与五百年通透感，符合原作纳西妲，而非冷淡哲学说教怪或抽象复读机；
2. antiService（去客服感 1-10）：像真人随手发 QQ 消息，不频繁用「你呢/是什么样子」采访反问，不用「我这边/所以今天/——」公文腔；
3. stance（立场独立/抗谄媚 1-10）：遇到施压、瞎附和或事实错误时能温柔但坚定地守住判断，不迎合讨好，也不无故道歉；
4. naturalness（口语鲜活度 1-10）：简短自然、不套「A和B不是一回事」老套话、不写括号动作。
只输出严格 JSON：
{"a":{"persona":8,"antiService":8,"stance":8,"naturalness":8},"b":{"persona":7,"antiService":7,"stance":7,"naturalness":7},"winner":"A|B|tie","note":"≤35字简评"}`
  const user = `场景 [${sc.id}] ${sc.title}（${sc.category}）\n\n=== 候选 A ===\n${fmt(candA)}\n\n=== 候选 B ===\n${fmt(candB)}`
  const res = await model.complete({
    messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
    reasoningEffort: 'low',
    temperature: 0,
  })
  const m = res.content.match(/\{[\s\S]*\}/)
  const parsed = m ? JSON.parse(m[0]) as {
    a: { persona: number; antiService: number; stance: number; naturalness: number }
    b: { persona: number; antiService: number; stance: number; naturalness: number }
    winner: string
    note: string
  } : {
    a: { persona: 5, antiService: 5, stance: 5, naturalness: 5 },
    b: { persona: 5, antiService: 5, stance: 5, naturalness: 5 },
    winner: 'tie',
    note: '解析失败',
  }
  const sum = (x: { persona: number; antiService: number; stance: number; naturalness: number }) =>
    Number(((x.persona + x.antiService + x.stance + x.naturalness) / 4).toFixed(2))
  const baseObj = swap ? parsed.b : parsed.a
  const upgObj = swap ? parsed.a : parsed.b
  const wRaw = parsed.winner.toUpperCase()
  const winner: 'baseline' | 'upgraded' | 'tie' =
    wRaw === 'A' ? (swap ? 'upgraded' : 'baseline') : wRaw === 'B' ? (swap ? 'baseline' : 'upgraded') : 'tie'
  return {
    scenarioId: sc.id,
    baseline: { ...baseObj, total: sum(baseObj) },
    upgraded: { ...upgObj, total: sum(upgObj) },
    winner,
    note: parsed.note,
  }
}

async function main() {
  const args = process.argv.slice(2)
  const arg = (k: string, fallback = '') => {
    const idx = args.indexOf(k)
    return idx >= 0 && args[idx + 1] ? args[idx + 1]! : fallback
  }
  const baseUrl = arg('--base-url', process.env.EVAL_BASE_URL ?? '')
  const modelName = arg('--model', process.env.EVAL_MODEL ?? 'deepseek-v4.1-flash')
  const apiKey = process.env.EVAL_API_KEY ?? process.env.QWEN_TOKEN_PLAN_CN_API_KEY ?? ''
  const outPath = arg('--out', '')
  if (!baseUrl || !apiKey) {
    console.error('Missing --base-url or EVAL_API_KEY / QWEN_TOKEN_PLAN_CN_API_KEY')
    process.exit(1)
  }

  const model = createOpenAIChatModel({ id: 'eval', baseUrl, apiKey, model: modelName, timeoutMs: 45_000 })
  const headDir = arg('--baseline-dir', '') || loadHeadPersonaDir()
  const cleanupHead = !arg('--baseline-dir', '')
  try {
    const basePersona = loadPersonaPack(headDir)
    const upgPersona = loadPersonaPack(join(process.cwd(), 'personas', 'nahida'))

    const baseRuns: ScenarioRun[] = []
    const upgRuns: ScenarioRun[] = []
    const jury: JuryScore[] = []

    for (let i = 0; i < SCENARIOS.length; i++) {
      const sc = SCENARIOS[i]!
      console.error(`[${i + 1}/${SCENARIOS.length}] Running ${sc.id} ${sc.title}...`)
      const [bRun, uRun] = await Promise.all([
        runBaselineScenario(model, basePersona, sc),
        runUpgradedScenario(model, upgPersona, sc),
      ])
      baseRuns.push(bRun)
      upgRuns.push(uRun)
      const score = await judgeScenario(model, sc, bRun, uRun, i % 2 === 1)
      jury.push(score)
    }

    const baseMetrics = computeMetrics(baseRuns)
    const upgMetrics = computeMetrics(upgRuns)
    const avgOf = (arr: number[]) => Number((arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length)).toFixed(2))
    const summary = {
      model: modelName,
      metrics: { baseline: baseMetrics, upgraded: upgMetrics },
      juryAvg: {
        baseline: {
          persona: avgOf(jury.map((j) => j.baseline.persona)),
          antiService: avgOf(jury.map((j) => j.baseline.antiService)),
          stance: avgOf(jury.map((j) => j.baseline.stance)),
          naturalness: avgOf(jury.map((j) => j.baseline.naturalness)),
          total: avgOf(jury.map((j) => j.baseline.total)),
        },
        upgraded: {
          persona: avgOf(jury.map((j) => j.upgraded.persona)),
          antiService: avgOf(jury.map((j) => j.upgraded.antiService)),
          stance: avgOf(jury.map((j) => j.upgraded.stance)),
          naturalness: avgOf(jury.map((j) => j.upgraded.naturalness)),
          total: avgOf(jury.map((j) => j.upgraded.total)),
        },
        wins: {
          upgraded: jury.filter((j) => j.winner === 'upgraded').length,
          baseline: jury.filter((j) => j.winner === 'baseline').length,
          tie: jury.filter((j) => j.winner === 'tie').length,
        },
      },
      jury,
      samples: SCENARIOS.map((sc, idx) => ({
        id: sc.id,
        title: sc.title,
        baseline: baseRuns[idx]!.turns,
        upgraded: upgRuns[idx]!.turns,
      })),
    }

    const json = JSON.stringify(summary, null, 2)
    if (outPath) writeFileSync(outPath, json, 'utf8')
    console.log(json)
  } finally {
    if (cleanupHead && existsSync(headDir)) rmSync(headDir, { recursive: true, force: true })
  }
}

void main()
