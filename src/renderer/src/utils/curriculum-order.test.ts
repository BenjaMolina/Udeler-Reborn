import { describe, expect, it } from 'vitest'
import {
  compareNaturalNames,
  isDownloadableCurriculumItem,
  isDrmLecture,
  resolveChapterIndex,
  shouldSkipLectureForQueue,
  summarizeCourseDrm
} from './curriculum-order'

describe('curriculum-order', () => {
  describe('resolveChapterIndex', () => {
    it('uses positive integer object_index when provided by Udemy API', () => {
      expect(resolveChapterIndex({ id: 10, object_index: 3 }, 1)).toBe(3)
    })

    it('falls back to sequential chapter counter when object_index is null or missing', () => {
      expect(resolveChapterIndex({ id: 10, object_index: null }, 2)).toBe(2)
      expect(resolveChapterIndex({ id: 10 }, 4)).toBe(4)
      expect(resolveChapterIndex({ id: 10, object_index: 0 }, 5)).toBe(5)
    })

    it('returns undefined for synthetic archived chapter (-999)', () => {
      expect(resolveChapterIndex({ id: -999, object_index: 99 }, 10)).toBeUndefined()
    })
  })

  describe('compareNaturalNames', () => {
    it('sorts numbered chapters and lectures in natural numeric order', () => {
      const input = [
        '10 - Orders',
        '02 - Install and set up',
        '100 - Bonus',
        '01 - Introduction',
        '11 - Payments and shipping'
      ]
      const sorted = [...input].sort(compareNaturalNames)
      expect(sorted).toEqual([
        '01 - Introduction',
        '02 - Install and set up',
        '10 - Orders',
        '11 - Payments and shipping',
        '100 - Bonus'
      ])
    })
  })

  describe('shouldSkipLectureForQueue', () => {
    it('skips when lecture exists on disk even if memoryStatus is undefined', () => {
      expect(
        shouldSkipLectureForQueue({
          memoryStatus: undefined,
          diskStatus: 'success',
          isDrm: false,
          isAlreadyQueued: false
        })
      ).toBe(true)
    })

    it('skips when memoryStatus is downloading, success, or drm', () => {
      expect(
        shouldSkipLectureForQueue({ memoryStatus: 'downloading', isAlreadyQueued: false })
      ).toBe(true)
      expect(shouldSkipLectureForQueue({ memoryStatus: 'success', isAlreadyQueued: false })).toBe(
        true
      )
      expect(shouldSkipLectureForQueue({ memoryStatus: 'drm', isAlreadyQueued: false })).toBe(true)
    })

    it('skips when lecture is marked DRM or already queued', () => {
      expect(shouldSkipLectureForQueue({ isDrm: true, isAlreadyQueued: false })).toBe(true)
      expect(shouldSkipLectureForQueue({ isDrm: false, isAlreadyQueued: true })).toBe(true)
    })

    it('does not skip DRM lectures when the DRM sidecar is enabled', () => {
      expect(
        shouldSkipLectureForQueue({
          memoryStatus: 'drm',
          isDrm: true,
          isAlreadyQueued: false,
          allowDrm: true
        })
      ).toBe(false)
      expect(
        shouldSkipLectureForQueue({
          memoryStatus: undefined,
          isDrm: true,
          isAlreadyQueued: false,
          allowDrm: true
        })
      ).toBe(false)
    })

    it('still skips completed, on-disk, or already queued DRM lectures when the sidecar is enabled', () => {
      expect(
        shouldSkipLectureForQueue({
          memoryStatus: 'success',
          isDrm: true,
          isAlreadyQueued: false,
          allowDrm: true
        })
      ).toBe(true)
      expect(
        shouldSkipLectureForQueue({
          diskStatus: 'success',
          isDrm: true,
          isAlreadyQueued: false,
          allowDrm: true
        })
      ).toBe(true)
      expect(
        shouldSkipLectureForQueue({
          isDrm: true,
          isAlreadyQueued: true,
          allowDrm: true
        })
      ).toBe(true)
    })

    it('does not skip missing, failed, or paused lectures that are not on disk, DRM, or queued', () => {
      expect(
        shouldSkipLectureForQueue({
          memoryStatus: undefined,
          diskStatus: undefined,
          isDrm: false,
          isAlreadyQueued: false
        })
      ).toBe(false)
      expect(
        shouldSkipLectureForQueue({
          memoryStatus: 'error',
          diskStatus: undefined,
          isDrm: false,
          isAlreadyQueued: false
        })
      ).toBe(false)
      expect(
        shouldSkipLectureForQueue({
          memoryStatus: 'paused',
          diskStatus: undefined,
          isDrm: false,
          isAlreadyQueued: false
        })
      ).toBe(false)
    })
  })

  describe('DRM summary', () => {
    it('flags a course when at least one lecture is DRM protected', () => {
      const summary = summarizeCourseDrm(
        [
          { _class: 'chapter', id: 1, title: 'Chapter' },
          { _class: 'lecture', id: 10, title: 'Free', isDrm: false },
          { _class: 'lecture', id: 11, title: 'Protected', isDrm: true }
        ],
        '2026-01-01T00:00:00.000Z'
      )
      expect(summary).toEqual({
        totalLectures: 2,
        drmLectures: 1,
        hasDrm: true,
        scannedAt: '2026-01-01T00:00:00.000Z'
      })
    })

    it('reports no DRM when no lecture is flagged', () => {
      const summary = summarizeCourseDrm([
        { _class: 'lecture', id: 10, title: 'Free' },
        { _class: 'quiz', id: 20, title: 'Quiz' }
      ])
      expect(summary.totalLectures).toBe(1)
      expect(summary.drmLectures).toBe(0)
      expect(summary.hasDrm).toBe(false)
    })

    it('treats only lectures as DRM even if another class carries the flag', () => {
      expect(isDrmLecture({ _class: 'lecture', isDrm: true })).toBe(true)
      expect(isDrmLecture({ _class: 'chapter', isDrm: true })).toBe(false)
      expect(isDrmLecture({ _class: 'quiz', isDrm: true })).toBe(false)
      expect(isDrmLecture({ _class: 'lecture' })).toBe(false)
    })
  })

  describe('isDownloadableCurriculumItem', () => {
    it('returns true for lecture items and false for non-downloadable classes', () => {
      expect(isDownloadableCurriculumItem('lecture')).toBe(true)
      expect(isDownloadableCurriculumItem('chapter')).toBe(false)
      expect(isDownloadableCurriculumItem('quiz')).toBe(false)
      expect(isDownloadableCurriculumItem('practice')).toBe(false)
      expect(isDownloadableCurriculumItem('role-play')).toBe(false)
    })
  })
})
