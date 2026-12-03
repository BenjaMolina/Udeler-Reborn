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
