// QQ 投递保留结构化文本，对普通口语按完整句界分泡。
export interface SplitOptions {
  /** 普通口语的软上限，单个完整句子可以超过这个长度。 */
  maxChars?: number
  maxBubbles?: number
}

const LONG_TEXT = 600
const DEFAULT_MAX_CHARS = 80

export function stripMarkdown(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
}

const isListLine = (line: string): boolean => /^\s*(?:[-*+•]\s+|\d+[.)]\s+|\d+[、）]|[一二三四五六七八九十]+[、.])/.test(line)
const QUOTES = /["“”‘’「」『』《》]/
const INTRO_TAIL = /[：:]$/

function softenBubbleTail(text: string, maxChars: number): string {
  if (text.length > maxChars || text.includes('\n') || QUOTES.test(text)) return text
  return text.replace(/(?<!。)。$/u, '').replace(/(?<!。)。(?!。)\s*/gu, ' ')
}

function splitSpeech(text: string, maxChars: number): string[] {
  const sentences: string[] = []
  let start = 0
  for (const match of text.matchAll(/"[^"]*"|“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|《[^》]*》|([。！？!?][。！？!?…～~]*|\.(?=\s|$))/gu)) {
    if (!match[1]) continue
    const end = match.index + match[0].length
    sentences.push(text.slice(start, end))
    start = end
  }
  if (text.slice(start).trim()) sentences.push(text.slice(start))
  const last = sentences.at(-1) ?? ''
  const tailQuestion = sentences.length > 1 && /[？?][！!？?]*$/u.test(last)
    ? sentences.pop()!.trim()
    : ''
  const bubbles: string[] = []
  let current = ''
  for (const sentence of sentences) {
    if (current && (current + sentence).trim().length > maxChars) {
      bubbles.push(current.trim())
      current = ''
    }
    current += sentence
  }
  if (current.trim()) bubbles.push(current.trim())
  if (tailQuestion) bubbles.push(tailQuestion)
  return bubbles
}

export function splitReply(text: string, opts: SplitOptions = {}): string[] {
  const maxChars = Math.max(1, Math.floor(opts.maxChars ?? DEFAULT_MAX_CHARS))
  const maxBubbles = Math.min(4, Math.max(1, Math.floor(opts.maxBubbles ?? 4)))
  const code: string[] = []
  let marker = '\uE000'
  while (text.includes(marker)) marker += '\uE000'
  const fenced = text.replace(/```([^\r\n`]*\r?\n)?([\s\S]*?)(?:```|$)/gu, (_, header: string | undefined, body: string) => {
    const index = code.push(header ? body.replace(/\r?\n[ \t]*$/u, '') : body) - 1
    return `${marker}${index}${marker}`
  })
  const restore = (value: string): string =>
    value.replace(new RegExp(`${marker}(\\d+)${marker}`, 'g'), (_, index: string) => code[Number(index)]!)
  const clean = stripMarkdown(fenced).replace(/\r\n/g, '\n').trim()
  if (!clean) return []
  if (text.length > LONG_TEXT) return [restore(clean)]

  const blocks: Array<{ text: string; structured: boolean; code: boolean; intro: boolean }> = []
  for (const paragraph of clean.split(/\n(?:[ \t]*\n)+/)) {
    const hasCode = paragraph.includes(marker)
    const structured = hasCode || paragraph.includes('\n') || isListLine(paragraph)
    const intro = !hasCode && INTRO_TAIL.test(paragraph.trimEnd())
    const previous = blocks.at(-1)
    if (previous && (previous.intro || (previous.structured && structured && !previous.code && !hasCode))) {
      previous.text += '\n\n' + paragraph
      previous.structured = true
      previous.code ||= hasCode
      previous.intro = intro
    } else {
      blocks.push({ text: paragraph, structured, code: hasCode, intro })
    }
  }

  const bubbles = blocks.flatMap((block) => block.structured || block.intro
    ? [{ text: restore(block.text), soften: false }]
    : splitSpeech(block.text, maxChars).map((part) => ({ text: part, soften: true })))

  if (bubbles.length > maxBubbles) {
    const tail = bubbles.splice(maxBubbles - 1).map((bubble) => bubble.text).join('\n\n')
    bubbles.push({ text: tail, soften: false })
  }
  return bubbles.map((bubble) => bubble.soften ? softenBubbleTail(bubble.text, maxChars) : bubble.text).filter(Boolean)
}
