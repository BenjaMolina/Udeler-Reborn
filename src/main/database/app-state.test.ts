import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppStateStore, isHeavyStateKey } from './app-state'

const tempDirs: string[] = []
const openStores: AppStateStore[] = []

function makeStore(): AppStateStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'udeler-app-state-test-'))
  tempDirs.push(dir)
  const store = new AppStateStore(path.join(dir, 'app-state.db'))
  openStores.push(store)
  return store
}

afterEach(() => {
  while (openStores.length > 0) {
    openStores.pop()?.close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

describe('isHeavyStateKey', () => {
  it('routes high-churn and large cache keys to SQLite', () => {
    expect(isHeavyStateKey('cached_downloads')).toBe(true)
    expect(isHeavyStateKey('cached_courses')).toBe(true)
    expect(isHeavyStateKey('saved_queue')).toBe(true)
    expect(isHeavyStateKey('saved_failed_tasks')).toBe(true)
    expect(isHeavyStateKey('drm_course_summaries')).toBe(true)
    expect(isHeavyStateKey('watch_progress')).toBe(true)
    expect(isHeavyStateKey('watch_progress.12345')).toBe(true)
    expect(isHeavyStateKey('drm_6196311')).toBe(true)
    expect(isHeavyStateKey('drm_6196311.57717697')).toBe(true)
    expect(isHeavyStateKey('known_lectures_6196311')).toBe(true)
  })

  it('keeps lightweight config keys in config.json', () => {
    expect(isHeavyStateKey('app_settings')).toBe(false)
    expect(isHeavyStateKey('drm_sidecar')).toBe(false)
    expect(isHeavyStateKey('udemy_token')).toBe(false)
    expect(isHeavyStateKey('theme')).toBe(false)
    expect(isHeavyStateKey('last_seen_version')).toBe(false)
  })
})

describe('AppStateStore', () => {
  it('stores, reads, and deletes top-level and dot-notation keys', () => {
    const kv = makeStore()
    kv.set('saved_queue', [{ id: 1 }, { id: 2 }])
    expect(kv.get('saved_queue')).toEqual([{ id: 1 }, { id: 2 }])

    kv.set('watch_progress.9001', 120)
    kv.set('watch_progress.9002', 45)
    expect(kv.get('watch_progress.9001')).toBe(120)
    expect(kv.get('watch_progress')).toEqual({ '9001': 120, '9002': 45 })

    kv.delete('watch_progress.9001')
    expect(kv.get('watch_progress.9001')).toBeUndefined()
    expect(kv.get('watch_progress.9002')).toBe(45)

    kv.delete('saved_queue')
    expect(kv.get('saved_queue')).toBeUndefined()
  })

  it('migrates heavy keys from a legacy store without touching small config keys', () => {
    const kv = makeStore()
    let legacyData: Record<string, unknown> = {
      app_settings: { maxKbps: 0 },
      drm_sidecar: { enabled: true, launcher: 'bundled' },
      cached_downloads: [{ file: 'a.mp4' }],
      saved_queue: [{ id: 10 }],
      drm_42: { '99': true },
      known_lectures_42: [99]
    }
    let writeCount = 0
    const legacy = {
      get store() {
        return { ...legacyData }
      },
      set store(next: Record<string, unknown>) {
        writeCount++
        legacyData = { ...next }
      }
    }

    const migratedCount = kv.migrateFromLegacy(legacy)
    expect(migratedCount).toBe(4)
    expect(writeCount).toBe(1)
    expect(kv.get('cached_downloads')).toEqual([{ file: 'a.mp4' }])
    expect(kv.get('saved_queue')).toEqual([{ id: 10 }])
    expect(kv.get('drm_42.99')).toBe(true)
    expect(kv.get('known_lectures_42')).toEqual([99])

    // Heavy keys removed from legacy store; small config keys preserved
    expect(Object.keys(legacyData).sort()).toEqual(['app_settings', 'drm_sidecar'])

    // Idempotent on second call (zero writes)
    expect(kv.migrateFromLegacy(legacy)).toBe(0)
    expect(writeCount).toBe(1)
  })
})
