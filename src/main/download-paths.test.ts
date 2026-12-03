import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  computeLectureRetryDelayMs,
  formatChapterFolderName,
  getMaxLectureFetchAttempts,
  isRateLimitOrForbiddenError,
  resolveChapterDir,
  sanitizeName
} from './download-paths'

describe('download-paths', () => {
  const tempDirs: string[] = []

  const makeTempDir = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'udeler-chapter-test-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  describe('sanitizeName', () => {
    it('replaces invalid filesystem characters and trims whitespace', () => {
      expect(sanitizeName('  Intro: Setup/Config? *  ')).toBe('Intro- Setup-Config- -')
    })
  })

  describe('formatChapterFolderName', () => {
    it('prefixes single-digit chapter indexes with zero-padded numbers', () => {
      expect(formatChapterFolderName('Introduction', 1)).toBe('01 - Introduction')
      expect(formatChapterFolderName('Install and set up', 2)).toBe('02 - Install and set up')
    })

    it('keeps two-digit and larger chapter indexes without truncating', () => {
      expect(formatChapterFolderName('Payments and shipping', 11)).toBe(
        '11 - Payments and shipping'
      )
      expect(formatChapterFolderName('Capstone', 105)).toBe('105 - Capstone')
    })

    it('sanitizes invalid characters in chapter title', () => {
      expect(formatChapterFolderName('Part 1: Setup/Install?', 3)).toBe(
        '03 - Part 1- Setup-Install-'
      )
    })

    it('does not double-prefix when chapterTitle already starts with the same numeric prefix', () => {
      expect(formatChapterFolderName('01 - Introduction', 1)).toBe('01 - Introduction')
    })

    it('returns sanitized chapter title without prefix when chapterIndex is missing or invalid', () => {
      expect(formatChapterFolderName('Introduction')).toBe('Introduction')
      expect(formatChapterFolderName('Introduction', 0)).toBe('Introduction')
      expect(formatChapterFolderName('Introduction', -1)).toBe('Introduction')
      expect(formatChapterFolderName('   ', 1)).toBe('01 - Uncategorized')
      expect(formatChapterFolderName('   ')).toBe('Uncategorized')
    })
  })

  describe('resolveChapterDir', () => {
    it('returns a numbered chapter directory when no existing directory is on disk', () => {
      const courseDir = makeTempDir()
      expect(resolveChapterDir(courseDir, 'Introduction', 1)).toBe(
        path.join(courseDir, '01 - Introduction')
      )
    })

    it('reuses an existing legacy unnumbered chapter directory to avoid duplicating folders', () => {
      const courseDir = makeTempDir()
      const legacyDir = path.join(courseDir, 'Introduction')
      fs.mkdirSync(legacyDir, { recursive: true })

      expect(resolveChapterDir(courseDir, 'Introduction', 1)).toBe(legacyDir)
    })

    it('prefers an existing numbered directory even if a legacy directory also exists', () => {
      const courseDir = makeTempDir()
      const legacyDir = path.join(courseDir, 'Introduction')
      const numberedDir = path.join(courseDir, '01 - Introduction')
      fs.mkdirSync(legacyDir, { recursive: true })
      fs.mkdirSync(numberedDir, { recursive: true })

      expect(resolveChapterDir(courseDir, 'Introduction', 1)).toBe(numberedDir)
    })

    it('keeps chapterTitle unchanged when chapterIndex is omitted (e.g. repair flow)', () => {
      const courseDir = makeTempDir()
      expect(resolveChapterDir(courseDir, '04 - Magento UX')).toBe(
        path.join(courseDir, '04 - Magento UX')
      )
    })
  })

  describe('retry and rate-limit helpers', () => {
    it('detects 403 and 429 HTTP errors', () => {
      expect(isRateLimitOrForbiddenError('HTTP status: 403')).toBe(true)
      expect(isRateLimitOrForbiddenError('HTTP status: 429')).toBe(true)
      expect(
        isRateLimitOrForbiddenError(
          'Failed to fetch lecture details after 1 attempts: HTTP status: 403'
        )
      ).toBe(true)
      expect(isRateLimitOrForbiddenError('HTTP status: 404')).toBe(false)
      expect(isRateLimitOrForbiddenError('HTTP status: 500')).toBe(false)
      expect(isRateLimitOrForbiddenError('Request timed out')).toBe(false)
    })

    it('computes exponential backoff for 403/429 and linear delay for other errors', () => {
      expect(computeLectureRetryDelayMs(1, 'HTTP status: 403')).toBe(3000)
      expect(computeLectureRetryDelayMs(2, 'HTTP status: 403')).toBe(6000)
      expect(computeLectureRetryDelayMs(3, 'HTTP status: 429')).toBe(12000)
      expect(computeLectureRetryDelayMs(4, 'HTTP status: 403')).toBe(24000)
      expect(computeLectureRetryDelayMs(5, 'HTTP status: 403')).toBe(30000)

      expect(computeLectureRetryDelayMs(1, 'HTTP status: 500')).toBe(2000)
      expect(computeLectureRetryDelayMs(2, 'Request timed out')).toBe(4000)
    })

    it('determines max attempts based on autoRetry and 403/429 error status', () => {
      expect(getMaxLectureFetchAttempts(true, 'HTTP status: 500')).toBe(5)
      expect(getMaxLectureFetchAttempts(true, 'HTTP status: 403')).toBe(5)
      expect(getMaxLectureFetchAttempts(false, 'HTTP status: 403')).toBe(3)
      expect(getMaxLectureFetchAttempts(false, 'HTTP status: 429')).toBe(3)
      expect(getMaxLectureFetchAttempts(false, 'HTTP status: 500')).toBe(1)
    })
  })
})
