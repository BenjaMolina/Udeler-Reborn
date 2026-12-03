import * as fs from 'fs'
import * as path from 'path'

export const sanitizeName = (name: string): string => {
  return name.replace(/[<>:"/\\|?*]+/g, '-').trim()
}

export const formatChapterFolderName = (chapterTitle: string, chapterIndex?: number): string => {
  const cleanChapter = sanitizeName(chapterTitle) || 'Uncategorized'

  if (typeof chapterIndex === 'number' && Number.isInteger(chapterIndex) && chapterIndex > 0) {
    const prefix = String(chapterIndex).padStart(2, '0')
    if (cleanChapter.startsWith(`${prefix} - `)) {
      return cleanChapter
    }
    return `${prefix} - ${cleanChapter}`
  }

  return cleanChapter
}

export const resolveChapterDir = (
  courseDir: string,
  chapterTitle: string,
  chapterIndex?: number
): string => {
  const legacyChapter = sanitizeName(chapterTitle) || 'Uncategorized'
  const numberedChapter = formatChapterFolderName(chapterTitle, chapterIndex)

  const numberedPath = path.join(courseDir, numberedChapter)
  if (numberedChapter === legacyChapter) {
    return numberedPath
  }

  if (fs.existsSync(numberedPath)) {
    return numberedPath
  }

  const legacyPath = path.join(courseDir, legacyChapter)
  if (fs.existsSync(legacyPath)) {
    return legacyPath
  }

  return numberedPath
}

export const isRateLimitOrForbiddenError = (errorMessage: string): boolean => {
  return /HTTP status:\s*(403|429)\b/i.test(errorMessage)
}

export const computeLectureRetryDelayMs = (attempt: number, errorMessage: string): number => {
  if (isRateLimitOrForbiddenError(errorMessage)) {
    return Math.min(30_000, 3_000 * Math.pow(2, Math.max(0, attempt - 1)))
  }
  return Math.max(1, attempt) * 2_000
}

export const getMaxLectureFetchAttempts = (autoRetry: boolean, errorMessage: string): number => {
  if (autoRetry) return 5
  if (isRateLimitOrForbiddenError(errorMessage)) return 3
  return 1
}
