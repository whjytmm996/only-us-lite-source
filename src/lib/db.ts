import type { Film, FilmSource, SourceKind } from './library'
import { inferSourceKind, sourcesOf } from './library'
import { isCmsApi, parseHttpUrl, titleFromUrl } from './sources'

const DB_NAME = 'onlyus.lite.v2'
const DB_VERSION = 1
const LEGACY_SOURCES_KEY = 'onlyus.sources.v1'
const MIGRATION_KEY = 'migration.v2'
const MAX_DIAGNOSTICS = 500

export type PlaybackProgress = {
  filmId: string
  sourceId?: string
  time: number
  duration: number
  updatedAt: number
  completed?: boolean
}

/** 来源：播放器解码链、前端运行时异常、请求失败、房间连接。旧记录没有 scope，按播放器算。 */
export type DiagnosticScope = 'player' | 'app' | 'network' | 'room'

export type DiagnosticStage =
  | 'probe'
  | 'manifest'
  | 'playlist'
  | 'fragment'
  | 'key'
  | 'decode'
  | 'native'
  | 'network'
  | 'runtime'
  | 'request'
  | 'socket'

export type DiagnosticRecord = {
  id: string
  at: number
  scope?: DiagnosticScope
  filmId?: string
  filmTitle?: string
  sourceId?: string
  sourceName?: string
  stage: DiagnosticStage
  reason: string
  httpStatus?: number
  /** 出错瞬间的播放位置与总长（秒），用来判断是"起播就挂"还是"看到一半挂" */
  position?: number
  duration?: number
  roomCode?: string
  version?: string
  ua?: string
  /** 短附加信息：HLS 事件类型、请求地址前 120 字等，限长避免撑爆库 */
  detail?: string
}


export type LibraryExport = {
  version: 1
  exportedAt: number
  films: Film[]
  progress: PlaybackProgress[]
  diagnostics: DiagnosticRecord[]
  settings: Record<string, unknown>
}

let dbPromise: Promise<IDBDatabase> | null = null

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
  })
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
  })
}

function isDbClosingError(err: unknown): boolean {
  const message = err instanceof Error ? `${err.name} ${err.message}` : String(err ?? '')
  return /InvalidStateError|closing|closed|VersionChange|数据库连接正在关闭|连接已关闭/i.test(message)
}

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  if (!('indexedDB' in globalThis)) {
    return Promise.reject(new Error('当前浏览器不支持 IndexedDB'))
  }

  const next = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains('films')) {
        db.createObjectStore('films', { keyPath: 'id' })
      }
      if (!db.objectStoreNames.contains('sources')) {
        const store = db.createObjectStore('sources', { keyPath: 'id' })
        store.createIndex('filmId', 'filmId', { unique: false })
      }
      if (!db.objectStoreNames.contains('progress')) {
        db.createObjectStore('progress', { keyPath: 'filmId' })
      }
      if (!db.objectStoreNames.contains('diagnostics')) {
        db.createObjectStore('diagnostics', { keyPath: 'id' })
      }
      if (!db.objectStoreNames.contains('settings')) {
        db.createObjectStore('settings', { keyPath: 'key' })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('无法打开本地数据库'))
  })
  dbPromise = next
  void next.then(db => {
    const drop = () => {
      if (dbPromise === next) dbPromise = null
    }
    db.onclose = drop
    db.onversionchange = () => {
      db.close()
      drop()
    }
  }, () => {
    if (dbPromise === next) dbPromise = null
  })
  return next
}

/** 连接被浏览器回收/关闭时自动重开一次；只重试连接类错误，业务/配额错误原样抛出。 */
async function withDbRetry<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (err) {
    if (!isDbClosingError(err)) throw err
    dbPromise = null
    return operation()
  }
}

function retryable<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return (...args: A) => withDbRetry(() => fn(...args))
}

function makeId(prefix: string): string {
  if (typeof crypto.randomUUID === 'function') return `${prefix}-${crypto.randomUUID()}`
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

function normalizeFilm(input: Film): Film {
  const now = Date.now()
  const list = (input.sources?.length ? input.sources : sourcesOf(input)).map((source, index) => ({
    ...source,
    filmId: input.id,
    priority: index,
    createdAt: source.createdAt || now,
    updatedAt: source.updatedAt || now,
  }))
  if (!list.length) throw new Error('影片至少需要一个片源')
  const defaultId = list.find(source => source.id === input.defaultSourceId)?.id ?? list[0].id
  const selected = list.find(source => source.id === defaultId) ?? list[0]
  return {
    ...input,
    sources: list,
    defaultSourceId: defaultId,
    url: selected.url,
    createdAt: input.createdAt || now,
    updatedAt: now,
  }
}

async function writeFilms(films: Film[]): Promise<void> {
  if (!films.length) return
  const db = await openDb()
  const tx = db.transaction(['films', 'sources'], 'readwrite')
  const filmStore = tx.objectStore('films')
  const sourceStore = tx.objectStore('sources')
  const sourceIndex = sourceStore.index('filmId')

  for (const input of films) {
    const film = normalizeFilm(input)
    const { sources = [], ...row } = film
    filmStore.put(row)
    const oldKeys = await requestToPromise(sourceIndex.getAllKeys(film.id))
    const keep = new Set(sources.map(source => source.id))
    for (const key of oldKeys) {
      if (!keep.has(String(key))) sourceStore.delete(key)
    }
    for (const source of sources) sourceStore.put(source)
  }

  await txDone(tx)
}

async function listFilmsInner(): Promise<Film[]> {
  const db = await openDb()
  const tx = db.transaction(['films', 'sources'], 'readonly')
  const filmRows = await requestToPromise(tx.objectStore('films').getAll())
  const sources = await requestToPromise(tx.objectStore('sources').getAll())
  await txDone(tx)

  const byFilm = new Map<string, FilmSource[]>()
  for (const source of sources as FilmSource[]) {
    const list = byFilm.get(source.filmId) ?? []
    list.push(source)
    byFilm.set(source.filmId, list)
  }

  return (filmRows as Array<Omit<Film, 'sources'>>).map(row => ({
    ...row,
    sources: (byFilm.get(row.id) ?? []).sort((a, b) => a.priority - b.priority),
  }))
}

async function saveFilmInner(input: Film): Promise<Film> {
  const film = normalizeFilm(input)
  await writeFilms([film])
  return film
}

async function deleteFilmInner(filmId: string): Promise<void> {
  const db = await openDb()
  const tx = db.transaction(['films', 'sources', 'progress'], 'readwrite')
  tx.objectStore('films').delete(filmId)
  const sourceIndex = tx.objectStore('sources').index('filmId')
  const keys = await requestToPromise(sourceIndex.getAllKeys(filmId))
  for (const key of keys) tx.objectStore('sources').delete(key)
  tx.objectStore('progress').delete(filmId)
  await txDone(tx)
}

/**
 * 只给“从云端恢复”使用：用云端快照替换本机片库。
 * 先清空再写入，避免旧影片和旧进度残留。
 */
async function replaceLibraryInner(films: Film[], progress: PlaybackProgress[]): Promise<void> {
  const db = await openDb()
  const tx = db.transaction(['films', 'sources', 'progress'], 'readwrite')
  tx.objectStore('films').clear()
  tx.objectStore('sources').clear()
  tx.objectStore('progress').clear()
  await txDone(tx)

  await writeFilms(films)
  if (progress.length) {
    const progressTx = db.transaction('progress', 'readwrite')
    for (const item of progress) progressTx.objectStore('progress').put(item)
    await txDone(progressTx)
  }
}

async function saveProgressInner(progress: PlaybackProgress): Promise<void> {
  const db = await openDb()
  const tx = db.transaction('progress', 'readwrite')
  tx.objectStore('progress').put(progress)
  await txDone(tx)
}

async function getProgressInner(filmId: string): Promise<PlaybackProgress | undefined> {
  const db = await openDb()
  const tx = db.transaction('progress', 'readonly')
  const result = await requestToPromise(tx.objectStore('progress').get(filmId))
  await txDone(tx)
  return result as PlaybackProgress | undefined
}

async function listProgressInner(): Promise<PlaybackProgress[]> {
  const db = await openDb()
  const tx = db.transaction('progress', 'readonly')
  const rows = await requestToPromise(tx.objectStore('progress').getAll())
  await txDone(tx)
  return (rows as PlaybackProgress[]).sort((a, b) => b.updatedAt - a.updatedAt)
}

async function addDiagnosticInner(record: Omit<DiagnosticRecord, 'id' | 'at'> & { at?: number }): Promise<void> {
  const db = await openDb()
  const tx = db.transaction('diagnostics', 'readwrite')
  const store = tx.objectStore('diagnostics')
  store.put({
    ...record,
    id: makeId('diag'),
    at: record.at ?? Date.now(),
  })
  // 只有确实超过上限时才把整张表读出来裁剪；正常播放过程中不会反复读 500 条。
  const count = await requestToPromise(store.count())
  if (count > MAX_DIAGNOSTICS) {
    const rows = (await requestToPromise(store.getAll())) as DiagnosticRecord[]
    const oldest = rows.sort((a, b) => a.at - b.at).slice(0, count - MAX_DIAGNOSTICS)
    for (const row of oldest) store.delete(row.id)
  }
  await txDone(tx)
}

async function listDiagnosticsInner(limit = 100): Promise<DiagnosticRecord[]> {
  const db = await openDb()
  const tx = db.transaction('diagnostics', 'readonly')
  const rows = await requestToPromise(tx.objectStore('diagnostics').getAll())
  await txDone(tx)
  return (rows as DiagnosticRecord[]).sort((a, b) => b.at - a.at).slice(0, limit)
}

async function clearDiagnosticsInner(): Promise<void> {
  const db = await openDb()
  const tx = db.transaction('diagnostics', 'readwrite')
  tx.objectStore('diagnostics').clear()
  await txDone(tx)
}

async function getSettingInner<T = unknown>(key: string): Promise<T | undefined> {
  const db = await openDb()
  const tx = db.transaction('settings', 'readonly')
  const row = await requestToPromise(tx.objectStore('settings').get(key))
  await txDone(tx)
  return (row as { key: string; value: T } | undefined)?.value
}

async function saveSettingInner(key: string, value: unknown): Promise<void> {
  const db = await openDb()
  const tx = db.transaction('settings', 'readwrite')
  tx.objectStore('settings').put({ key, value })
  await txDone(tx)
}

async function exportLibraryInner(): Promise<LibraryExport> {
  const films = await listFilms()
  const db = await openDb()
  const tx = db.transaction(['progress', 'diagnostics', 'settings'], 'readonly')
  const progress = (await requestToPromise(tx.objectStore('progress').getAll())) as PlaybackProgress[]
  const diagnostics = (await requestToPromise(tx.objectStore('diagnostics').getAll())) as DiagnosticRecord[]
  const settingsRows = (await requestToPromise(tx.objectStore('settings').getAll())) as Array<{ key: string; value: unknown }>
  await txDone(tx)
  return {
    version: 1,
    exportedAt: Date.now(),
    films,
    progress,
    diagnostics,
    settings: Object.fromEntries(settingsRows.map(row => [row.key, row.value])),
  }
}

function parseSourceType(value: unknown): SourceKind {
  return value === 'mp4' || value === 'hls' || value === 'auto' ? value : 'auto'
}

function filmFromLegacy(item: Record<string, unknown>, index: number): Film | null {
  const rawUrl = typeof item.url === 'string' ? item.url : typeof item.src === 'string' ? item.src : ''
  const url = parseHttpUrl(rawUrl)
  if (!url || isCmsApi(url)) return null
  const normalized = url.toString()
  const title = (typeof item.title === 'string' ? item.title : typeof item.name === 'string' ? item.name : '').trim()
  const now = Date.now()
  const filmId = makeId('film')
  const source: FilmSource = {
    id: makeId('source'),
    filmId,
    name: title || `片源 ${index + 1}`,
    url: normalized,
    type: inferSourceKind(normalized),
    priority: 0,
    favorite: false,
    createdAt: now,
    updatedAt: now,
    lastCheckStatus: 'unknown',
  }
  return {
    id: filmId,
    title: title || titleFromUrl(url),
    subtitle: '从旧版本片源迁移',
    url: normalized,
    license: '我的片源',
    note: '本机保存',
    tone: ['var(--accent-violet)', 'var(--info)'],
    sources: [source],
    defaultSourceId: source.id,
    createdAt: now,
    updatedAt: now,
  }
}

async function migrateLegacySourcesInner(): Promise<number> {
  const db = await openDb()
  const tx = db.transaction(['films', 'sources', 'settings'], 'readonly')
  const existingFilms = await requestToPromise(tx.objectStore('films').count())
  const done = await requestToPromise(tx.objectStore('settings').get(MIGRATION_KEY))
  await txDone(tx)

  if (done || existingFilms > 0) return 0

  const raw = localStorage.getItem(LEGACY_SOURCES_KEY)
  if (!raw) {
    await saveSetting(MIGRATION_KEY, { at: Date.now(), migrated: 0 })
    return 0
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('旧版片源 JSON 已损坏，无法迁移')
  }

  const list = Array.isArray(parsed) ? parsed : [parsed]
   const films = list
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map((item, index) => filmFromLegacy(item, index))
    .filter((film): film is Film => Boolean(film))

  if (!films.length) {
    await saveSetting(MIGRATION_KEY, { at: Date.now(), migrated: 0 })
    return 0
  }

  await writeFilms(films)
  await saveSetting(MIGRATION_KEY, { at: Date.now(), migrated: films.length })
  return films.length
}

async function importLibraryInner(input: string): Promise<{ films: number; progress: number }> {
  let parsed: unknown
  try {
    parsed = JSON.parse(input)
  } catch {
    throw new Error('导入 JSON 解析失败')
  }

  let films: Film[] = []
  let progress: PlaybackProgress[] = []

  if (Array.isArray(parsed)) {
    films = parsed
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      .map((item, index) => filmFromLegacy(item, index))
      .filter((film): film is Film => Boolean(film))
  } else if (parsed && typeof parsed === 'object') {
    const record = parsed as Partial<LibraryExport> & { films?: unknown }
    if (!Array.isArray(record.films)) throw new Error('导入文件缺少 films 数组')
    films = (record.films as Film[])
      .filter(film => Boolean(film) && typeof film.id === 'string' && typeof film.title === 'string' && Array.isArray(film.sources))
      .map(film => ({
        ...film,
        sources: film.sources!.map(source => ({
          ...source,
          filmId: film.id,
          type: parseSourceType(source.type),
          priority: Number(source.priority) || 0,
          createdAt: Number(source.createdAt) || Date.now(),
          updatedAt: Number(source.updatedAt) || Date.now(),
        })),
      }))
    progress = Array.isArray(record.progress)
      ? (record.progress as PlaybackProgress[]).filter(item => item && typeof item.filmId === 'string')
      : []
  } else {
    throw new Error('导入文件格式不支持')
  }

  if (!films.length) throw new Error('没有可导入的影片')
  await writeFilms(films)
  if (progress.length) {
    const db = await openDb()
    const tx = db.transaction('progress', 'readwrite')
    for (const item of progress) tx.objectStore('progress').put(item)
    await txDone(tx)
  }
  return { films: films.length, progress: progress.length }
}

export const listFilms = retryable(listFilmsInner)
export const saveFilm = retryable(saveFilmInner)
export const deleteFilm = retryable(deleteFilmInner)
export const replaceLibrary = retryable(replaceLibraryInner)
export const saveProgress = retryable(saveProgressInner)
export const getProgress = retryable(getProgressInner)
export const listProgress = retryable(listProgressInner)
export const addDiagnostic = retryable(addDiagnosticInner)
export const listDiagnostics = retryable(listDiagnosticsInner)
export const clearDiagnostics = retryable(clearDiagnosticsInner)
export const saveSetting = retryable(saveSettingInner)
export const exportLibrary = retryable(exportLibraryInner)
export const migrateLegacySources = retryable(migrateLegacySourcesInner)
export const importLibrary = retryable(importLibraryInner)
export function getSetting<T = unknown>(key: string): Promise<T | undefined> {
  return withDbRetry(() => getSettingInner<T>(key))
}
