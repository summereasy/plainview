import type { FileTreeSort, SessionTitleCacheEntry, StarredFileEntry, StorageData } from '../shared/types'
import { normalizeFileURL } from './file-tree'
import type { FileTreeEntry } from './file-tree'

const SESSION_TITLE_CACHE_LIMIT = 500

type SessionTitleCache = NonNullable<StorageData['sessionTitleCache']>
type SessionFile = Pick<FileTreeEntry, 'url' | 'mtime' | 'sizeBytes'>
type SessionTitle = Pick<SessionTitleCacheEntry, 'title' | 'source' | 'harness'>

interface SidebarStorage {
  get(key: keyof StorageData): Promise<StorageData>
  set(values: Partial<StorageData>): Promise<void>
}

/** 从已加载的快照同步查找指定文件版本的标题。 */
export function getCachedSessionTitle(cache: SessionTitleCache, file: SessionFile): SessionTitleCacheEntry | undefined {
  const entry = cache[normalizeFileURL(file.url)]
  if (entry?.mtime === file.mtime && entry?.sizeBytes === file.sizeBytes) return entry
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
    return fileTreeSort === 'mtime' ? 'mtime' : 'name'
  }

  async setFileTreeSort(fileTreeSort: FileTreeSort): Promise<void> {
    await this.write(() => this.local.set({ fileTreeSort }))
  }

  async listStarredFiles(): Promise<StarredFileEntry[]> {
    const { starredFiles } = await this.local.get('starredFiles')
    return Object.values(starredFiles ?? {}).sort((a, b) => b.starredAt - a.starredAt)
  }

  async starFile(file: Omit<StarredFileEntry, 'starredAt'>): Promise<StarredFileEntry> {
    return await this.write(async () => {
      const { starredFiles = {} } = await this.local.get('starredFiles')
      const url = normalizeFileURL(file.url)
      const value = { ...file, url, starredAt: starredFiles[url]?.starredAt ?? Date.now() }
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
      const existing = getCachedSessionTitle(cache, file)
      const preferred = existing?.source === 'explicit' && title.source === 'first-user' ? existing : title
      const value = { ...preferred, mtime: file.mtime, sizeBytes: file.sizeBytes, updatedAt: Date.now() }
      setRecentlyUsed(cache, normalizeFileURL(file.url), value)
      const entries = Object.entries(cache)
      const surplus = entries.length - SESSION_TITLE_CACHE_LIMIT
      if (surplus > 0) {
        entries.sort(([, a], [, b]) => a.updatedAt - b.updatedAt)
        for (const [url] of entries.slice(0, surplus)) delete cache[url]
      }
      await this.local.set({ sessionTitleCache: cache })
      return value
    })
  }
}

export const sidebarStore = new SidebarStore()
