import type { FileTreeSort, SessionTitleCacheEntry, StarredFileEntry, StorageData } from '../shared/types'
import { getParentDirectoryURL, normalizeFileURL } from './file-tree'
import type { FileTreeEntry } from './file-tree'

const SESSION_TITLE_CACHE_LIMIT = 500
export const DEFAULT_HEAD_BYTES = 65_536

type SessionTitleCache = NonNullable<StorageData['sessionTitleCache']>
export type SessionFile = Pick<FileTreeEntry, 'url' | 'mtime' | 'sizeBytes'>
export type SessionTitle = Pick<SessionTitleCacheEntry, 'title' | 'source' | 'harness'>

interface SidebarStorage {
  get(key: keyof StorageData): Promise<StorageData>
  set(values: Partial<StorageData>): Promise<void>
}

const SYNTHETIC_FALLBACK_TITLES = new Set(['Session setup'])

/** 从已加载的快照同步查找指定文件版本的标题。 */
export function getCachedSessionTitle(cache: SessionTitleCache, file: SessionFile): SessionTitleCacheEntry | undefined {
  const entry = cache[normalizeFileURL(file.url)]
  if (!entry || !hasSameFileVersion(entry, file)) return undefined
  if (entry.source === 'first-user' && SYNTHETIC_FALLBACK_TITLES.has(entry.title)) return undefined
  return entry
}

export function hasSameFileVersion(a: Pick<SessionFile, 'mtime' | 'sizeBytes'>, b: SessionFile): boolean {
  return a.mtime === b.mtime && a.sizeBytes === b.sizeBytes
}

export function resolveSessionTitle(
  cache: SessionTitleCache,
  file: SessionFile,
  { title, source, harness }: SessionTitle,
): SessionTitleCacheEntry {
  const existing = getCachedSessionTitle(cache, file)
  if (existing) {
    if (existing.source === 'explicit' && source === 'first-user') return existing
    if (existing.title === title && existing.source === source && existing.harness === harness) return existing
  }
  return { title, source, harness, mtime: file.mtime, sizeBytes: file.sizeBytes, updatedAt: Date.now() }
}

export function normalizeFileTreeSort(sort: unknown): FileTreeSort {
  return sort === 'mtime' ? 'mtime' : 'name'
}

export function sortStarredFiles(files: NonNullable<StorageData['starredFiles']>): StarredFileEntry[] {
  return Object.values(files).sort((a, b) => b.starredAt - a.starredAt)
}

/** 优先复用文件树已读到的元信息，首次打开时可用目录读取补齐。 */
export async function findSessionFile(
  url: string,
  listedFiles: Map<string, FileTreeEntry>,
  readDirectory?: (url: string) => Promise<readonly FileTreeEntry[] | undefined>,
): Promise<SessionFile> {
  const key = normalizeFileURL(url)
  const listed = listedFiles.get(key)
  if (listed) return listed
  const parent = getParentDirectoryURL(key)
  if (!parent || !readDirectory) return { url: key }
  const entries = await readDirectory(parent)
  const file = listedFiles.get(key) ?? entries?.find((entry) => entry.type === 'file' && normalizeFileURL(entry.url) === key)
  if (!file) return { url: key }
  listedFiles.set(key, file)
  return file
}

function setRecentlyUsed(cache: SessionTitleCache, url: string, entry: SessionTitleCacheEntry): void {
  // 时间相同时，保留插入顺序作为 LRU 的次级排序键。
  delete cache[url]
  cache[url] = entry
}

export class SidebarStore {
  private pendingWrite: Promise<unknown> = Promise.resolve()

  constructor(private readonly area?: SidebarStorage) {}

  private get local(): SidebarStorage {
    return this.area ?? chrome.storage.local
  }

  private async write<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.pendingWrite
    const next = (async () => {
      try {
        await previous
      } catch {
        // 上一次写入失败时，仍可重读存储并执行当前操作。
      }
      return await operation()
    })()
    this.pendingWrite = next
    return await next
  }

  async getSessionTitleCache(): Promise<SessionTitleCache> {
    return (await this.local.get('sessionTitleCache')).sessionTitleCache ?? {}
  }

  async getFileTreeSort(): Promise<FileTreeSort> {
    const { fileTreeSort } = await this.local.get('fileTreeSort')
    return normalizeFileTreeSort(fileTreeSort)
  }

  async setFileTreeSort(fileTreeSort: FileTreeSort): Promise<void> {
    await this.write(() => this.local.set({ fileTreeSort }))
  }

  async listStarredFiles(): Promise<StarredFileEntry[]> {
    const { starredFiles } = await this.local.get('starredFiles')
    return sortStarredFiles(starredFiles ?? {})
  }

  async starFile(file: SessionFile & Omit<StarredFileEntry, 'starredAt'>): Promise<StarredFileEntry> {
    return await this.write(async () => {
      const { starredFiles = {} } = await this.local.get('starredFiles')
      const url = normalizeFileURL(file.url)
      const cached = getCachedSessionTitle(await this.getSessionTitleCache(), file)?.title
      const title = cached || file.title || starredFiles[url]?.title
      const value = { url, name: file.name, ...(title ? { title } : {}), starredAt: starredFiles[url]?.starredAt ?? Date.now() }
      starredFiles[url] = value
      await this.local.set({ starredFiles })
      return value
    })
  }

  async unstarFile(url: string): Promise<void> {
    await this.write(async () => {
      const { starredFiles = {} } = await this.local.get('starredFiles')
      const key = normalizeFileURL(url)
      if (!Object.hasOwn(starredFiles, key)) return
      delete starredFiles[key]
      await this.local.set({ starredFiles })
    })
  }

  /** 批量更新已展示标题的最近使用时间，无需逐行访问存储。 */
  async touchSessionTitles(files: readonly SessionFile[]): Promise<void> {
    if (!files.length) return
    await this.write(async () => {
      const cache = await this.getSessionTitleCache()
      const updatedAt = Date.now()
      let changed = false
      for (const file of files) {
        const entry = getCachedSessionTitle(cache, file)
        if (!entry) continue
        setRecentlyUsed(cache, normalizeFileURL(file.url), { ...entry, updatedAt })
        changed = true
      }
      if (changed) await this.local.set({ sessionTitleCache: cache })
    })
  }

  async setSessionTitle(file: SessionFile, title: SessionTitle): Promise<SessionTitleCacheEntry> {
    return await this.write(async () => {
      const cache = await this.getSessionTitleCache()
      const url = normalizeFileURL(file.url)
      const value = resolveSessionTitle(cache, file, title)
      const changes: Partial<StorageData> = {}
      if (cache[url] !== value) {
        setRecentlyUsed(cache, url, value)
        const entries = Object.entries(cache)
        const surplus = entries.length - SESSION_TITLE_CACHE_LIMIT
        if (surplus > 0) {
          entries.sort(([, a], [, b]) => a.updatedAt - b.updatedAt)
          for (const [url] of entries.slice(0, surplus)) delete cache[url]
        }
        changes.sessionTitleCache = cache
      }
      if (value.title) {
        const { starredFiles } = await this.local.get('starredFiles')
        const starred = starredFiles?.[url]
        if (starredFiles && starred && starred.title !== value.title) {
          starredFiles[url] = { ...starred, title: value.title }
          changes.starredFiles = starredFiles
        }
      }
      if (changes.sessionTitleCache || changes.starredFiles) await this.local.set(changes)
      return value
    })
  }
}

export const sidebarStore = new SidebarStore()
