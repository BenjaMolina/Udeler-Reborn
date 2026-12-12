import Database from 'better-sqlite3'
import * as fs from 'fs'
import * as path from 'path'
import type { SafeStore } from '../../preload/types/ipc-types'

const HEAVY_EXACT_KEYS = new Set([
  'saved_queue',
  'saved_failed_tasks',
  'cached_courses',
  'cached_downloads',
  'drm_course_summaries',
  'watch_progress'
])

/**
 * Returns true when a store key (or its root segment in dot-notation) belongs in
 * the WAL-mode SQLite app-state DB rather than `config.json`.
 * Small configuration keys (`app_settings`, `drm_sidecar`, auth/theme keys) remain
 * in `config.json`.
 */
export function isHeavyStateKey(key: string): boolean {
  const root = key.split('.')[0]
  if (HEAVY_EXACT_KEYS.has(root)) return true
  if (root.startsWith('known_lectures_')) return true
  if (/^drm_\d+$/.test(root)) return true
  return false
}

function getNestedValue(obj: unknown, segments: string[]): unknown {
  let current: unknown = obj
  for (const segment of segments) {
    if (current === null || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

function setNestedValue(obj: unknown, segments: string[], value: unknown): Record<string, unknown> {
  const root: Record<string, unknown> =
    obj !== null && typeof obj === 'object' && !Array.isArray(obj)
      ? { ...(obj as Record<string, unknown>) }
      : {}
  let current = root
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]
    const next = current[seg]
    current[seg] =
      next !== null && typeof next === 'object' && !Array.isArray(next)
        ? { ...(next as Record<string, unknown>) }
        : {}
    current = current[seg] as Record<string, unknown>
  }
  current[segments[segments.length - 1]] = value
  return root
}

function deleteNestedValue(obj: unknown, segments: string[]): Record<string, unknown> | undefined {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return undefined
  const root: Record<string, unknown> = { ...(obj as Record<string, unknown>) }
  let current = root
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]
    const next = current[seg]
    if (next === null || typeof next !== 'object' || Array.isArray(next)) return root
    current[seg] = { ...(next as Record<string, unknown>) }
    current = current[seg] as Record<string, unknown>
  }
  delete current[segments[segments.length - 1]]
  return root
}

export class AppStateStore implements SafeStore {
  private db: Database.Database
  private getStmt: Database.Statement
  private setStmt: Database.Statement
  private deleteStmt: Database.Statement

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true })
    this.db = new Database(dbPath)
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('synchronous = NORMAL')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `)
    this.getStmt = this.db.prepare('SELECT value FROM kv WHERE key = ?')
    this.setStmt = this.db.prepare(
      'INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    )
    this.deleteStmt = this.db.prepare('DELETE FROM kv WHERE key = ?')
  }

  private getRoot(rootKey: string): unknown {
    const row = this.getStmt.get(rootKey) as { value: string } | undefined
    if (!row) return undefined
    try {
      return JSON.parse(row.value)
    } catch {
      return undefined
    }
  }

  private setRoot(rootKey: string, value: unknown): void {
    if (value === undefined) {
      this.deleteStmt.run(rootKey)
      return
    }
    this.setStmt.run(rootKey, JSON.stringify(value))
  }

  get(key: string): unknown {
    const dotIdx = key.indexOf('.')
    if (dotIdx === -1) return this.getRoot(key)
    const rootKey = key.slice(0, dotIdx)
    const rest = key.slice(dotIdx + 1).split('.')
    return getNestedValue(this.getRoot(rootKey), rest)
  }

  set(key: string, value: unknown): void {
    const dotIdx = key.indexOf('.')
    if (dotIdx === -1) {
      this.setRoot(key, value)
      return
    }
    const rootKey = key.slice(0, dotIdx)
    const rest = key.slice(dotIdx + 1).split('.')
    const updated = setNestedValue(this.getRoot(rootKey), rest, value)
    this.setRoot(rootKey, updated)
  }

  delete(key: string): void {
    const dotIdx = key.indexOf('.')
    if (dotIdx === -1) {
      this.deleteStmt.run(key)
      return
    }
    const rootKey = key.slice(0, dotIdx)
    const rest = key.slice(dotIdx + 1).split('.')
    const updated = deleteNestedValue(this.getRoot(rootKey), rest)
    if (updated !== undefined) {
      this.setRoot(rootKey, updated)
    }
  }

  /**
   * One-time migration of heavy keys from a legacy electron-store object into SQLite.
   * Only writes keys not already present in SQLite, then deletes migrated keys from the
   * legacy store so `config.json` immediately shrinks to lightweight config only.
   */
  migrateFromLegacy(legacy: { store: Record<string, unknown> }): number {
    const snapshot = legacy.store
    if (!snapshot || typeof snapshot !== 'object') return 0
    const heavyKeys = Object.keys(snapshot).filter((k) => isHeavyStateKey(k))
    if (heavyKeys.length === 0) return 0

    const tx = this.db.transaction((keys: string[]) => {
      for (const k of keys) {
        if (this.getStmt.get(k) === undefined && snapshot[k] !== undefined) {
          this.setStmt.run(k, JSON.stringify(snapshot[k]))
        }
      }
    })
    tx(heavyKeys)

    // Write back only lightweight keys in one single atomic save instead of N rewrites.
    const remaining: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(snapshot)) {
      if (!isHeavyStateKey(k)) remaining[k] = v
    }
    legacy.store = remaining
    return heavyKeys.length
  }

  close(): void {
    try {
      this.db.pragma('wal_checkpoint(TRUNCATE)')
    } catch {
      // Ignore checkpoint errors on shutdown
    }
    try {
      this.db.close()
    } catch {
      // Ignore close errors on shutdown
    }
  }
}
