import type { WorkItem } from './api.ts'

export const workStatusLabels: Record<WorkItem['status'], string> = {
  draft: '草稿',
  generating: '制作中',
  ready_undelivered: '已完成，待送达',
  ready: '已完成',
  failed_undelivered: '失败，待告知',
  failed: '失败',
}
