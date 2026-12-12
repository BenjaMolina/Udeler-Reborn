import { app } from 'electron'
import Store from 'electron-store'
import * as path from 'path'
import { SafeStore } from '../../preload/types/ipc-types'
import { AppStateStore, isHeavyStateKey } from './app-state'

interface ElectronStoreLike extends SafeStore {
  store: Record<string, unknown>
}

const StoreClass = (Store as unknown as { default: new () => unknown }).default || Store

let _legacyStore: ElectronStoreLike | null = null
let _appStateStore: AppStateStore | null = null
let _migrationDone = false

function getLegacyStore(): ElectronStoreLike {
  if (!_legacyStore) {
    _legacyStore = new (StoreClass as new () => ElectronStoreLike)()
  }
  return _legacyStore
}

function getAppStateStore(): AppStateStore | null {
  if (_appStateStore) return _appStateStore
  let candidate: AppStateStore | null = null
  try {
    const userDataDir = app?.getPath?.('userData')
    if (!userDataDir) return null
    candidate = new AppStateStore(path.join(userDataDir, 'app-state.db'))
    if (!_migrationDone) {
      const migrated = candidate.migrateFromLegacy(getLegacyStore())
      _migrationDone = true
      if (migrated > 0) {
        console.log(`Migrated ${migrated} heavy state key(s) from config.json to app-state.db`)
      }
    }
    _appStateStore = candidate
    return _appStateStore
  } catch (err) {
    candidate?.close()
    console.error('Failed to initialize app-state.db, falling back to electron-store:', err)
    return null
  }
}

export function initAppStateStore(): void {
  getAppStateStore()
}

export function closeAppStateStore(): void {
  if (_appStateStore) {
    _appStateStore.close()
    _appStateStore = null
  }
}

export const store: SafeStore = {
  get(key: string): unknown {
    if (isHeavyStateKey(key)) {
      const appState = getAppStateStore()
      if (appState) return appState.get(key)
    }
    return getLegacyStore().get(key)
  },

  set(key: string, value: unknown): void {
    if (isHeavyStateKey(key)) {
      const appState = getAppStateStore()
      if (appState) {
        appState.set(key, value)
        return
      }
    }
    getLegacyStore().set(key, value)
  },

  delete(key: string): void {
    if (isHeavyStateKey(key)) {
      const appState = getAppStateStore()
      if (appState) {
        appState.delete(key)
        return
      }
    }
    getLegacyStore().delete(key)
  }
}
