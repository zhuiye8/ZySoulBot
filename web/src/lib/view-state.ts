import { useEffect, useState } from 'react'
import { toast } from 'sonner'

export interface TabViewProps<T extends string> {
  botId: string
  initialTab?: string
  onTabChange?: (tab: T) => void
}

export function useViewTab<T extends string>(initial: T, onChange?: (tab: T) => void) {
  const [tab, setTab] = useState(initial)
  useEffect(() => setTab(initial), [initial])
  function select(next: T) {
    setTab(next)
    onChange?.(next)
  }
  return [tab, select] as const
}

// Only a bot change resets the view. Manual retries keep its current selection.
export function useViewLoad(botId: string, load: () => Promise<void>, reset?: () => void) {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  async function reload() {
    setLoading(true)
    setError('')
    try {
      await load()
    } catch (err) {
      const message = (err as Error).message
      setError(message)
      toast.error(message)
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => {
    reset?.()
    void reload()
  }, [botId])
  return { loading, error, reload }
}

export function useAction<Args extends unknown[]>(action: (...args: Args) => Promise<void>) {
  const [busy, setBusy] = useState(false)
  async function run(...args: Args) {
    setBusy(true)
    try {
      await action(...args)
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return [busy, run] as const
}

export function useDeleteItem<T>(remove: (item: T) => Promise<void>, success: string) {
  const [target, select] = useState<T | null>(null)
  const [loading, confirm] = useAction(async () => {
    if (!target) return
    await remove(target)
    select(null)
    toast.success(success)
  })
  return {
    target, select,
    dialog: { open: target !== null, loading, onCancel: () => select(null), onConfirm: confirm },
  }
}
