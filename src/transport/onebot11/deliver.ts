// QQ 投递默认尊重作者的分段和标点，只有空行可能产生另一条消息。
export interface SplitOptions {
  /** 可选的单段文字分条长度；常规聊天不会按字数切开。 */
  maxChars?: number
  maxBubbles?: number
}

const LONG_TEXT = 600

export function stripMarkdown(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/```\w*\n?/g, '').replace(/```/g, ''))
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
}

const isListLine = (line: string): boolean => /^\s*(?:[-*•]|\d+[.、)]|[一二三四五六七八九十]+[、.])\s+/.test(line)

function splitLong(unit: string, maxChars: number): string[] {
  const sentences = unit.split(/(?<=[。！？!?~…])/u)
  const out: string[] = []
  let cur = ''
  for (const s of sentences) {
    if (cur && cur.length + s.length > maxChars) {
      out.push(cur)
      cur = ''
    }
    for (const character of s) {
      if (cur && cur.length + character.length > maxChars) {
        out.push(cur)
        cur = ''
      }
      cur += character
    }
  }
  if (cur) out.push(cur)
  return out
}

export function splitReply(text: string, opts: SplitOptions = {}): string[] {
  const maxChars = Math.max(1, Math.floor(opts.maxChars ?? Infinity))
  const maxBubbles = Math.max(1, Math.floor(opts.maxBubbles ?? 4))
  const clean = stripMarkdown(text).replace(/\r\n/g, '\n').trim()
  if (!clean) return []
  if (clean.length > LONG_TEXT || text.includes('```')) return [clean]

  const bubbles: string[] = []
  let previousWasStructured = false
  for (const paragraph of clean.split(/\n(?:[ \t]*\n)+/)) {
    // 多行诗节、歌词和列表的空行保留在同一条消息中。
    const structured = paragraph.includes('\n') || isListLine(paragraph)
    const previous = bubbles.at(-1)
    if (previous && (/[：，,]$/.test(previous.trimEnd()) || (previousWasStructured && structured))) {
      bubbles[bubbles.length - 1] += '\n\n' + paragraph
    } else if (!structured && paragraph.length > maxChars) {
      bubbles.push(...splitLong(paragraph, maxChars))
    } else {
      bubbles.push(paragraph)
    }
    previousWasStructured = structured
  }

  if (bubbles.length > maxBubbles) {
    const tail = bubbles.splice(maxBubbles - 1).join('\n\n')
    bubbles.push(tail)
  }
  return bubbles
}
