// IndexedDB 字幕缓存（BRIEF §2.6）：key = tweetId/mediaId，LRU 上限 200 条。
// 跑在 background service worker 里。

import type { Cue } from './subtitle'

export interface CacheEntry {
  source: 'cc' | 'asr'
  cues: Cue[]
  createdAt: number
  /** true = 实时转写中途落袋的残缺结果，命中时不能当完整字幕用（缺字段的旧条目视为完整） */
  partial?: boolean
}

interface StoredEntry extends CacheEntry {
  key: string
  lastUsed: number
}

const DB_NAME = 'xsub'
const STORE = 'subtitles'
export const MAX_ENTRIES = 200

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'key' })
        store.createIndex('lastUsed', 'lastUsed')
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function tx<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(STORE, mode)
        const req = fn(t.objectStore(STORE))
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      }),
  )
}

export async function cacheGet(key: string): Promise<CacheEntry | null> {
  const hit = (await tx('readonly', (s) => s.get(key))) as StoredEntry | undefined
  if (!hit) return null
  // 刷新 LRU 时间戳，失败不影响读取
  void tx('readwrite', (s) => s.put({ ...hit, lastUsed: Date.now() })).catch(() => {})
  return { source: hit.source, cues: hit.cues, createdAt: hit.createdAt, partial: hit.partial }
}

export async function cachePut(key: string, entry: CacheEntry): Promise<void> {
  await tx('readwrite', (s) => s.put({ ...entry, key, lastUsed: Date.now() } as StoredEntry))
  const count = await tx('readonly', (s) => s.count())
  if (count <= MAX_ENTRIES) return
  // 超限:按 lastUsed 淘汰最旧的
  const db = await openDb()
  await new Promise<void>((resolve, reject) => {
    const t = db.transaction(STORE, 'readwrite')
    const idx = t.objectStore(STORE).index('lastUsed')
    let toDelete = count - MAX_ENTRIES
    const cursorReq = idx.openCursor()
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result
      if (cursor && toDelete > 0) {
        cursor.delete()
        toDelete--
        cursor.continue()
      } else {
        resolve()
      }
    }
    cursorReq.onerror = () => reject(cursorReq.error)
  })
}
