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
