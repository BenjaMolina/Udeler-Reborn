import type { FailedDownloadTask } from '../../../preload/types/ipc-types'

const IPC_PREFIX_REGEX = /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i

export const formatDownloadErrorMessage = (error: unknown): string => {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const cleaned = raw.replace(IPC_PREFIX_REGEX, '').trim()
  return cleaned || 'Unknown download error'
}

export const upsertFailedTask = (
  list: FailedDownloadTask[],
  entry: FailedDownloadTask
): FailedDownloadTask[] => {
  const existingIndex = list.findIndex((task) => task.item.id === entry.item.id)
  if (existingIndex === -1) {
    return [...list, entry]
  }
  const next = [...list]
  next[existingIndex] = entry
  return next
}

export const removeFailedTaskById = (
  list: FailedDownloadTask[],
  lectureId: number
): FailedDownloadTask[] => {
  if (!list.some((task) => task.item.id === lectureId)) {
    return list
  }
  return list.filter((task) => task.item.id !== lectureId)
}
