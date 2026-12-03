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
}): boolean => {
  const { memoryStatus, diskStatus, isDrm, isAlreadyQueued } = params
  return (
    memoryStatus === 'downloading' ||
    memoryStatus === 'success' ||
    memoryStatus === 'drm' ||
    diskStatus === 'success' ||
    Boolean(isDrm) ||
    isAlreadyQueued
  )
}

const NON_DOWNLOADABLE_CLASSES = new Set(['quiz', 'practice', 'role-play'])

export const isDownloadableCurriculumItem = (itemClass: string): boolean => {
  return itemClass !== 'chapter' && !NON_DOWNLOADABLE_CLASSES.has(itemClass)
}
