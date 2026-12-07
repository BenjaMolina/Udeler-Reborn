import type { CurriculumItem } from '../../../preload/types/ipc-types'

const ARCHIVED_CHAPTER_ID = -999

export const resolveChapterIndex = (
  item: Pick<CurriculumItem, 'id' | 'object_index'>,
  fallbackIndex: number
): number | undefined => {
  if (item.id === ARCHIVED_CHAPTER_ID) {
    return undefined
  }

  if (
    typeof item.object_index === 'number' &&
    Number.isInteger(item.object_index) &&
    item.object_index > 0
  ) {
    return item.object_index
  }

  return fallbackIndex
}

export const compareNaturalNames = (a: string, b: string): number => {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
}

export const shouldSkipLectureForQueue = (params: {
  memoryStatus?: string
  diskStatus?: string
  isDrm?: boolean
  isAlreadyQueued: boolean
  allowDrm?: boolean
}): boolean => {
  const { memoryStatus, diskStatus, isDrm, isAlreadyQueued, allowDrm } = params
  // When the DRM sidecar is enabled, DRM lectures are downloadable, so the
  // DRM marker must no longer block them. Completed downloads and lectures
  // already in the queue are still skipped.
  const drmBlocked = !allowDrm && (memoryStatus === 'drm' || Boolean(isDrm))
  return (
    memoryStatus === 'downloading' ||
    memoryStatus === 'success' ||
    diskStatus === 'success' ||
    drmBlocked ||
    isAlreadyQueued
  )
}

const NON_DOWNLOADABLE_CLASSES = new Set(['quiz', 'practice', 'role-play'])

export const isDownloadableCurriculumItem = (itemClass: string): boolean => {
  return itemClass !== 'chapter' && !NON_DOWNLOADABLE_CLASSES.has(itemClass)
}
