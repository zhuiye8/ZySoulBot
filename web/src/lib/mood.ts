import type { BadgeTone } from '../components/ui.tsx'

export function moodMeta(p: number, a: number): { text: string; tone: BadgeTone } {
  if (p >= 0.35 && a >= 0.2) return { text: '雀跃明朗', tone: 'ok' }
  if (p >= 0.2) return { text: '温柔平和', tone: 'accent' }
  if (p <= -0.25 && a >= 0.2) return { text: '有点紧绷', tone: 'danger' }
  if (p <= -0.2) return { text: '些许低落', tone: 'warn' }
  return { text: '安静惬意', tone: 'info' }
}
