import { Radio } from 'lucide-react'
import type { BotSummary } from '../lib/api.ts'
import { Meter } from './ui.tsx'

export function BotAvatar({ bot, large }: { bot: Pick<BotSummary, 'id' | 'name'>; large?: boolean }) {
  const size = large ? 'w-14 h-14 rounded-[12px] text-[22px]' : 'w-11 h-11 rounded-[10px] text-[18px]'
  return (
    <div className={`border shrink-0 flex items-center justify-center font-voice font-semibold ${size}`}
      style={{ backgroundColor: 'var(--accent-2)', borderColor: 'var(--accent-6)', color: 'var(--accent-11)' }}>
      {(bot.name || bot.id).slice(0, 1)}
    </div>
  )
}

export function TransportStatus({ online, label = '在线' }: { online: boolean; label?: string }) {
  return (
    <>
      <Radio className="w-3.5 h-3.5" style={{ color: online ? 'var(--ok-solid)' : 'var(--gray-9)' }} aria-hidden="true" />
      {online ? label : '离线'}
    </>
  )
}

export function EnergyMeter({ value, threshold }: { value: number; threshold: number }) {
  const percent = Math.round(value * 100)
  return <Meter label="此刻精力" value={value} displayValue={`${percent}%`} tone={percent > threshold ? 'ok' : percent > 20 ? 'warn' : 'danger'} />
}
