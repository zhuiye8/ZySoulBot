import { ChevronLeft, ChevronRight, Search } from 'lucide-react'
import type { ComponentProps, Dispatch, SetStateAction } from 'react'
import { Button, FilterChip } from './ui.tsx'

export function paginate<T>(items: T[], requestedPage: number, pageSize: number) {
  const totalPages = Math.max(1, Math.ceil(items.length / pageSize))
  const page = Math.min(requestedPage, totalPages)
  const start = (page - 1) * pageSize
  const end = Math.min(page * pageSize, items.length)
  return { page, totalPages, start, end, total: items.length, items: items.slice(start, end) }
}

export function Pagination({ result, setPage }: {
  result: ReturnType<typeof paginate>
  setPage: Dispatch<SetStateAction<number>>
}) {
  const { page, totalPages, start, end, total } = result
  if (totalPages <= 1) return null
  return (
    <div className="flex items-center justify-between pt-3 border-t text-[12px] text-muted">
      <span className="font-mono-num">显示 {start + 1}–{end} / 共 {total}&nbsp;条</span>
      <div className="flex items-center gap-1.5">
        <Button size="sm" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
          <ChevronLeft className="w-3.5 h-3.5" aria-hidden="true" />
          上一页
        </Button>
        <span className="font-mono-num px-2">{page} / {totalPages}</span>
        <Button size="sm" disabled={page >= totalPages} onClick={() => setPage((p) => Math.min(totalPages, p + 1))}>
          下一页
          <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
        </Button>
      </div>
    </div>
  )
}

export function SearchField({ id, label, placeholder, value, onChange, width = '', mono, largeIcon }: {
  id: string
  label: string
  placeholder: string
  value: string
  onChange: (value: string) => void
  width?: string
  mono?: boolean
  largeIcon?: boolean
}) {
  return (
    <div className={`ui-input-group ${width}`}>
      <Search className={`${largeIcon ? 'w-4 h-4' : 'w-3.5 h-3.5'} shrink-0`} style={{ color: 'var(--gray-10)' }} aria-hidden="true" />
      <label htmlFor={id} className="sr-only">{label}</label>
      <input id={id} type="search" value={value} placeholder={placeholder}
        className={`ui-input-bare${mono ? ' font-mono-num' : ''}`}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  )
}

export function FilterGroup<T extends string>({ label, options, value, onChange, className = 'flex flex-wrap gap-1.5' }: {
  label: string
  options: ReadonlyArray<{ id: T; label: string; count?: number }>
  value: T
  onChange: (id: T) => void
  className?: string
}) {
  return (
    <div role="group" aria-label={label} className={className}>
      {options.map((item) => (
        <FilterChip key={item.id} pressed={value === item.id} onClick={() => onChange(item.id)}>
          {item.count == null ? item.label : (
            <>
              <span>{item.label}</span>
              <span className="font-mono-num opacity-80">{item.count}</span>
            </>
          )}
        </FilterChip>
      ))}
    </div>
  )
}

export function LabeledInput({ id, label, layout = 'space-y-1', className = '', onChange, ...input }: {
  id: string
  label: string
  layout?: string
  onChange: (value: string) => void
} & Omit<ComponentProps<'input'>, 'onChange'>) {
  return (
    <div className={layout}>
      <label htmlFor={id} className="form-label text-ink">{label}</label>
      <input {...input} id={id} className={`ui-input ${className}`} onChange={(e) => onChange(e.target.value)} />
    </div>
  )
}
