import { describe, expect, it } from 'vitest'
import {
  CurriculumItemSchema,
  isDrmAsset,
  mapCurriculumItem,
  sanitizeToken,
  UdemyCourseSchema
} from './udemy'

describe('Udemy API Schemas & Helpers', () => {
  it('parses valid course objects', () => {
    const rawCourse = {
      id: 999123,
      title: 'React Native Masterclass',
      url: '/course/react-native/',
      image_480x270: 'https://img.udemy.com/course.jpg',
      ignored_extra_field: true
    }
    const parsed = UdemyCourseSchema.parse(rawCourse)
    expect(parsed.id).toBe(999123)
    expect(parsed.title).toBe('React Native Masterclass')
    expect(parsed.url).toBe('/course/react-native/')
    expect(parsed.image_480x270).toBe('https://img.udemy.com/course.jpg')
  })

  it('parses subscription course enrollments with nested course object', () => {
    const rawEnrollment = {
      id: 54321,
      course: {
        id: 777,
        title: 'Subscription Masterclass',
        url: '/course/subscription-masterclass/',
        image_240x135: 'https://img.udemy.com/thumb.jpg'
      }
    }
    const parsed = UdemyCourseSchema.parse(rawEnrollment)
    expect(parsed.id).toBe(777)
    expect(parsed.title).toBe('Subscription Masterclass')
    expect(parsed.url).toBe('/course/subscription-masterclass/')
    expect(parsed.image_480x270).toBe('https://img.udemy.com/thumb.jpg')
  })

  it('falls back to published_title and constructs course URL if missing', () => {
    const rawCourse = {
      id: 12345,
      published_title: 'fallback-slug',
      title: null
    }
    const parsed = UdemyCourseSchema.parse(rawCourse)
    expect(parsed.id).toBe(12345)
    expect(parsed.title).toBe('fallback-slug')
    expect(parsed.url).toBe('/course/12345/')
  })

  it('parses valid curriculum items with optional assets', () => {
    const rawLecture = {
      _class: 'lecture',
      id: 555,
      title: 'Introduction',
      sort_order: 1,
      asset: {
        asset_type: 'Video',
        time_estimation: 300
      }
    }
    const parsed = CurriculumItemSchema.parse(rawLecture)
    expect(parsed.asset?.asset_type).toBe('Video')
  })

  it('parses DRM signals from curriculum assets', () => {
    const parsed = CurriculumItemSchema.parse({
      _class: 'lecture',
      id: 53851893,
      title: 'Protected lecture',
      sort_order: 1,
      asset: {
        asset_type: 'Video',
        course_is_drmed: true,
        media_sources: [{ type: 'application/dash+xml', src: 'https://example.test/manifest.mpd' }]
      }
    })
    expect(parsed.asset?.course_is_drmed).toBe(true)
    expect(parsed.asset?.media_sources?.[0]?.type).toBe('application/dash+xml')
    expect(isDrmAsset(parsed.asset)).toBe(true)
  })

  it('throws on missing required curriculum fields', () => {
    expect(() => CurriculumItemSchema.parse({ _class: 'chapter', id: 1 })).toThrowError()
  })

  describe('mapCurriculumItem', () => {
    it('forwards the DRM flag and keeps the asset summary', () => {
      const parsed = CurriculumItemSchema.parse({
        _class: 'lecture',
        id: 53851893,
        title: 'Protected lecture',
        sort_order: 1,
        asset: {
          asset_type: 'Video',
          time_estimation: 300,
          course_is_drmed: true
        }
      })

      const mapped = mapCurriculumItem(parsed)

      expect(mapped).toEqual({
        id: 53851893,
        title: 'Protected lecture',
        _class: 'lecture',
        isDrm: true,
        asset: { asset_type: 'Video', time_estimation: 300 }
      })
    })

    it('does not flag non-video assets as DRM', () => {
      const parsed = CurriculumItemSchema.parse({
        _class: 'lecture',
        id: 11,
        title: 'Article',
        sort_order: 3,
        asset: { asset_type: 'Article', course_is_drmed: true }
      })

      expect(mapCurriculumItem(parsed).isDrm).toBeUndefined()
    })

    it('does not flag a regular lecture as DRM', () => {
      const parsed = CurriculumItemSchema.parse({
        _class: 'lecture',
        id: 10,
        title: 'Free lecture',
        sort_order: 2,
        asset: { asset_type: 'Video', time_estimation: 120, course_is_drmed: false }
      })

      const mapped = mapCurriculumItem(parsed)

      expect(mapped.isDrm).toBeUndefined()
    })
  })

  describe('isDrmAsset', () => {
    it('detects DRM from course_is_drmed', () => {
      expect(isDrmAsset({ course_is_drmed: true })).toBe(true)
      expect(isDrmAsset({ course_is_drmed: false })).toBe(false)
    })

    it('detects DRM from a DASH media source case-insensitively', () => {
      expect(isDrmAsset({ media_sources: [{ type: 'application/dash+xml' }] })).toBe(true)
      expect(isDrmAsset({ media_sources: [{ type: 'Application/DASH+XML' }] })).toBe(true)
      expect(isDrmAsset({ media_sources: [{ type: 'video/mp4' }] })).toBe(false)
      expect(isDrmAsset({ media_sources: [] })).toBe(false)
    })

    it('returns false for missing assets', () => {
      expect(isDrmAsset(undefined)).toBe(false)
      expect(isDrmAsset(null)).toBe(false)
    })
  })

  describe('sanitizeToken', () => {
    it('strips Bearer prefix, quotes, and whitespace', () => {
      expect(sanitizeToken('  Bearer mySecretToken123  ')).toBe('mySecretToken123')
      expect(sanitizeToken('"mySecretToken123"')).toBe('mySecretToken123')
      expect(sanitizeToken("'Bearer mySecretToken123'")).toBe('mySecretToken123')
    })

    it('strips access_token= prefix and cookies trailing parts', () => {
      expect(sanitizeToken('access_token=mySecretToken123; client_id=abc')).toBe('mySecretToken123')
    })

    it('removes non-ASCII characters that cause ByteString conversion crashes', () => {
      // 0xFFFD is character code 65533
      const badToken = `token\uFFFDwith\u2013special\u0000chars`
      const cleaned = sanitizeToken(badToken)
      expect(cleaned).toBe('tokenwithspecialchars')
      for (let i = 0; i < cleaned.length; i++) {
        expect(cleaned.charCodeAt(i)).toBeLessThanOrEqual(127)
      }
    })
  })
})
