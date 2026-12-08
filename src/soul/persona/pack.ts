// 人设包纯领域模型与静态 System Prompt 拼装器（零文件系统 I/O，I/O 加载见 src/storage/persona-loader.ts）。
// 关键原则：渲染静态 System Prompt 时字节级锁定（严禁混入日期/轮数/剩余分钟等动态字段），保证 Prefix Cache 高命中。
import { z } from 'zod'
import type { ActivityDef } from '../../shared/ports.ts'

export const PackManifestSchema = z.object({
  pack_version: z.string().default('1.0'),
  id: z.string().min(1),
  name: z.string().min(1),
  summary: z.string().default(''),
  content_dir: z.string().default('persona'),
  content: z.object({
    identity: z.string().default('identity.md'),
    origin: z.string().optional(),
    examples: z.string().optional(),
    worldview: z.string().optional(),
    scenario: z.string().optional(),
    discipline: z.string().optional(),
    greeting: z.string().optional(),
  }),
})

export const LoreEntrySchema = z.object({
  id: z.string(),
  keys: z.array(z.string()),
  content: z.string(),
  priority: z.number().default(5),
})

export const ActivityDefSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  place: z.string().min(1),
  times: z.array(z.enum(['morning', 'noon', 'afternoon', 'evening', 'night'])).default([]),
  durationMin: z.tuple([z.number().positive(), z.number().positive()]),
  yields: z.enum(['sight', 'none']).default('none'),
  effects: z.object({
    energy: z.number().optional(),
    pad: z.object({ p: z.number().optional(), a: z.number().optional(), d: z.number().optional() }).optional(),
    drives: z.record(z.number()).optional(),
  }).optional(),
  requiresCapability: z.string().optional(),
  source: z.string().optional(),
})

export interface LoreEntry {
  id: string
  keys: string[]
  content: string
  priority: number
}

export interface WorldSection {
  title: string
  keywords: string[]
  body: string
}

type ContentFiles = z.infer<typeof PackManifestSchema>['content']
type PersonaText = Required<ContentFiles>
type OptionalChapter = Exclude<keyof ContentFiles, 'identity'>

export function readPersonaChapters(read: (chapter: OptionalChapter) => string): Record<OptionalChapter, string> {
  return {
    origin: read('origin'),
    examples: read('examples'),
    worldview: read('worldview'),
    scenario: read('scenario'),
    discipline: read('discipline'),
    greeting: read('greeting'),
  }
}

export interface PersonaPack extends PersonaText {
  id: string
  name: string
  summary: string
  lore: LoreEntry[]
  activities: ActivityDef[]
  worldSections: WorldSection[]
  staticSystemPrompt: string
}

export interface RawPersonaPackFiles extends ContentFiles {
  manifestJson: string
  loreJson?: string | null
  activitiesJson?: string | null
}

function parseWorldSections(raw: string): WorldSection[] {
  if (!raw.trim()) return []
  const parts = raw.split(/^(?=##\s+)/m).map((s) => s.trim()).filter(Boolean)
  return parts.map((part) => {
    const firstLine = part.split('\n')[0] ?? ''
    const title = firstLine.replace(/^#+\s*/, '').trim()
    const clean = title.replace(/[（(].*?[)）]/g, '').trim()
    const keywords = clean
      .split(/[与和、,，\s/·]+/)
      .map((k) => k.trim())
      .filter((k) => k.length >= 2)
    return { title, keywords, body: part }
  })
}

export function personaIdentity(persona: { name?: string; identity: string }): string {
  const aiSelf = /(我是|身为|本就是).{0,6}(?:AI|人工智能|机器人|程序)/i.test(persona.identity)
  const immersionRule = aiSelf
    ? '从自己的经历、关系和此刻的感受出发说话。聊天记录和回忆保留当时说过的话。涉及你自己的身份和来历，以这里的自述为准。'
    : '从自己的经历、关系和此刻的感受出发说话。聊天记录和回忆保留当时说过的话。涉及你自己的身份和来历，始终以这里的自述为准——你就是你本人，绝不跳出角色自称 AI、程序或「在扮演角色」。'
  return `# 你是谁\n${persona.name ? `你是${persona.name}。\n` : ''}${persona.identity}\n\n${immersionRule}`
}

export function buildStaticSystemPrompt(p: Pick<PersonaText, 'identity' | 'origin' | 'examples' | 'scenario' | 'discipline'> & { name?: string }): string {
  const blocks: string[] = []
  if (p.identity) {
    blocks.push(`${personaIdentity(p)}${p.origin ? `\n\n## 你的来历\n${p.origin}` : ''}`)
  }
  if (p.examples) blocks.push(`# 语气锚点\n${p.examples}`)
  if (p.scenario) blocks.push(`# 你的日常处境\n${p.scenario}`)
  if (p.discipline) blocks.push(`# 你就是这样的人\n${p.discipline}`)
  return blocks.join('\n\n')
}

export function parsePersonaPack(files: RawPersonaPackFiles): PersonaPack {
  const parsed = PackManifestSchema.parse(JSON.parse(files.manifestJson))
  const identity = files.identity.trim()
  if (!identity) {
    throw new Error(`人设包 "${parsed.id}" 的核心身份（identity）为空，拒绝空灵魂启动`)
  }
  const sections = { identity, ...readPersonaChapters((chapter) => (files[chapter] ?? '').trim()) }

  let lore: LoreEntry[] = []
  if (files.loreJson) {
    const rawLore: unknown = JSON.parse(files.loreJson)
    const arr = Array.isArray(rawLore) ? rawLore : (rawLore as { entries?: unknown[] })?.entries ?? []
    lore = z.array(LoreEntrySchema).parse(arr)
  }

  let activities: ActivityDef[] = []
  if (files.activitiesJson) {
    const rawActs: unknown = JSON.parse(files.activitiesJson)
    activities = z.array(ActivityDefSchema).parse(rawActs)
  }

  return {
    id: parsed.id,
    name: parsed.name,
    summary: parsed.summary,
    ...sections,
    lore,
    activities,
    worldSections: parseWorldSections(sections.worldview),
    staticSystemPrompt: buildStaticSystemPrompt({ ...sections, name: parsed.name }),
  }
}

// 按需匹配世界观片段与世界书（只放进末尾动态块，绝不污染静态 System）。
export function pickRelevantWorldFacts(pack: PersonaPack, haystack: string, maxChars = 600): string {
  const text = haystack.trim()
  if (!text) return ''
  const snippets: string[] = []
  let used = 0

  for (const sec of pack.worldSections) {
    if (!sec.keywords.some((k) => text.includes(k))) continue
    const slice = sec.body.slice(0, 320)
    if (used + slice.length > maxChars) break
    snippets.push(slice)
    used += slice.length
  }

  const matchedLore = pack.lore
    .filter((e) => e.keys.some((k) => k && text.includes(k)))
    .sort((a, b) => b.priority - a.priority)
  for (const e of matchedLore) {
    const slice = e.content.slice(0, 260)
    if (used + slice.length > maxChars) break
    snippets.push(slice)
    used += slice.length
  }

  return snippets.join('\n\n')
}

const CANON_VOICE_HEADER_RE = /^##\s*原作角色原声/u
const PURE_GREETING_ANCHOR_RE = /^(?:早安|早上好|午安|中午好|下午好|晚上好|晚安|[你您]们?好[啊呀哇呢]?|哈[喽啰]|嗨|hi|hello)(?:[…，,。！？!?~～\s]|$)/iu

// ContextEcho 单轮正样本口语锚点抽取器（纯函数，仅从 examples.md 的「## 原作角色原声」段抽取非问候短原声放入末尾动态块，不污染静态 Prefix Cache）
export function pickVoiceAnchors(pack: PersonaPack, seed: number, count = 2): string[] {
  if (!pack.examples.trim() || count <= 0) return []
  const rawLines = pack.examples.split(/\r?\n/).map((l) => l.trim())
  const startIdx = rawLines.findIndex((l) => CANON_VOICE_HEADER_RE.test(l))
  if (startIdx < 0) return []

  const sectionLines: string[] = []
  for (let i = startIdx + 1; i < rawLines.length; i++) {
    const line = rawLines[i]!
    if (/^##\s+/.test(line)) break
    if (!line || line.startsWith('#') || line.startsWith('>') || line.startsWith('-') || line.startsWith('对方') || line.includes('❌')) {
      continue
    }
    sectionLines.push(line)
  }

  const pool: string[] = []
  const selfPrefix = new RegExp(`^${pack.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[：:]\\s*`)
  for (const line of sectionLines) {
    const cleaned = line.replace(selfPrefix, '').trim()
    if (cleaned.length >= 4 && cleaned.length <= 48 && !PURE_GREETING_ANCHOR_RE.test(cleaned) && !pool.includes(cleaned)) {
      pool.push(cleaned)
    }
  }
  if (pool.length === 0) return []
  const out: string[] = []
  const start = Number.isFinite(seed) ? Math.abs(Math.floor(seed)) % pool.length : 0
  const step = pool.length % 3 === 0 ? 1 : 3
  for (let i = 0; i < Math.min(count, pool.length); i++) {
    out.push(pool[(start + i * step) % pool.length]!)
  }
  return out
}
