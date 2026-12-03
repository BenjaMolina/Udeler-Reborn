import { describe, expect, it } from 'vitest'
import { compareNaturalNames, resolveChapterIndex } from './curriculum-order'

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
})
