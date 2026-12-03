import { describe, expect, it } from 'vitest'
import type { FailedDownloadTask } from '../../../preload/types/ipc-types'
import {
  formatDownloadErrorMessage,
  removeFailedTaskById,
  upsertFailedTask
} from './failed-downloads'

const makeFailedTask = (id: number, error = 'HTTP status: 500'): FailedDownloadTask => ({
  course: {
    id: 1,
    title: 'Sample Course',
    url: '/course/sample/',
    image_480x270: ''
  },
  item: {
    _class: 'lecture',
    id,
    title: `Lecture ${id}`
  },
  chapterTitle: 'Introduction',
  chapterIndex: 1,
  index: id,
  error,
  failedAt: '2026-12-03T08:00:00.000Z'
})

describe('failed-downloads helpers', () => {
  describe('formatDownloadErrorMessage', () => {
    it('strips Electron IPC remote method error prefixes', () => {
      const err = new Error(
        "Error invoking remote method 'start-download': Error: Failed to fetch lecture details after 5 attempts: HTTP status: 403"
      )
      expect(formatDownloadErrorMessage(err)).toBe(
        'Failed to fetch lecture details after 5 attempts: HTTP status: 403'
      )
    })

    it('preserves plain Error messages and string errors', () => {
      expect(formatDownloadErrorMessage(new Error('Target drive is currently offline'))).toBe(
        'Target drive is currently offline'
      )
      expect(formatDownloadErrorMessage('Network timeout')).toBe('Network timeout')
    })

    it('falls back to a default message for blank errors', () => {
      expect(formatDownloadErrorMessage('')).toBe('Unknown download error')
      expect(formatDownloadErrorMessage(new Error('   '))).toBe('Unknown download error')
    })
  })

  describe('upsertFailedTask', () => {
    it('appends new failed tasks while preserving existing entries', () => {
      const first = makeFailedTask(101, 'HTTP status: 502')
      const second = makeFailedTask(102, 'ECONNRESET')

      const result = upsertFailedTask([first], second)
      expect(result).toHaveLength(2)
      expect(result.map((t) => t.item.id)).toEqual([101, 102])
    })

    it('replaces an existing failed task for the same lecture ID without duplicating', () => {
      const first = makeFailedTask(101, 'HTTP status: 502')
      const updated = makeFailedTask(101, 'HTTP status: 403')

      const result = upsertFailedTask([first], updated)
      expect(result).toHaveLength(1)
      expect(result[0].error).toBe('HTTP status: 403')
    })
  })

  describe('removeFailedTaskById', () => {
    it('removes only the matching lecture ID', () => {
      const list = [makeFailedTask(101), makeFailedTask(102)]
      const result = removeFailedTaskById(list, 101)
      expect(result).toHaveLength(1)
      expect(result[0].item.id).toBe(102)
    })
  })
})
