import { expect, mock, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import {
  formatDateGroupKey,
  formatDateSectionLabel,
  formatEntryTime,
  getEntryDisplayTimestampMs,
  parseDirectoryListing,
  parseFilenameTimestampMs,
  shouldGroupFileTreeByDate,
  sortFileTreeEntries,
} from '../src/content/file-tree'
import { DEFAULT_HEAD_BYTES, findSessionFile, getCachedSessionTitle, SidebarStore } from '../src/content/sidebar-store'
import type { FileTreeEntry } from '../src/content/file-tree'
import type { StorageData } from '../src/shared/types'

const directory = 'file:///workspace/'

function memoryStorage(initial: StorageData = {}) {
  const data = structuredClone(initial)
  return {
    async get(key: keyof StorageData): Promise<StorageData> {
      return structuredClone({ [key]: data[key] })
    },
    set: mock(async (values: Partial<StorageData>): Promise<void> => {
      Object.assign(data, structuredClone(values))
    }),
  }
}

async function bundleContentScript(filename: string): Promise<string> {
  const path = fileURLToPath(new URL(`../src/content/${filename}`, import.meta.url))
  const { outputs } = await Bun.build({ entrypoints: [path] })
  return (await outputs[0].text()).replace(/^export \{[^}]*\};?$/m, '')
}

test('从 Chromium 目录行读取文件大小和修改时间', () => {
  const html = [
    String.raw`<script>addRow("a\"b.jsonl","a%22b.jsonl",0,1024,"1.0 kB",1743000000,"2025\u002F03\u002F26");</script>`,
    '<script>addRow("empty.txt","empty.txt",0,0,"0 B",0,"");</script>',
    '<script>addRow("sessions","sessions",1,-1,"",1740000000,"2025/02/19");</script>',
    '<script>addRow("image.png","image.png",0,100,"100 B",0,"");</script>',
  ].join('\n')

  expect(parseDirectoryListing(html, directory)).toEqual([
    { name: 'sessions', url: directory + 'sessions/', type: 'directory', mtime: 1740000000, mtimeText: '2025/02/19' },
    {
      name: 'a"b.jsonl', url: directory + 'a%22b.jsonl', type: 'file',
      sizeBytes: 1024, sizeText: '1.0 kB', mtime: 1743000000, mtimeText: '2025/03/26',
    },
    { name: 'empty.txt', url: directory + 'empty.txt', type: 'file', sizeBytes: 0, sizeText: '0 B' },
  ])
})

test('兼容没有元信息的三参数目录行', () => {
  const html = '<script>addRow("a.md","a.md",0);addRow("logs/","logs",1);</script>'
  expect(parseDirectoryListing(html, directory)).toEqual([
    { name: 'logs', url: directory + 'logs/', type: 'directory' },
    { name: 'a.md', url: directory + 'a.md', type: 'file' },
  ])
})

test('目录始终优先，修改时间相同或缺失时按名称排列', () => {
  const entries = parseDirectoryListing([
    'addRow("a.txt","a.txt",0);',
    'addRow("b.txt","b.txt",0,120,"120 B",7,"older");',
    'addRow("c.txt","c.txt",0,120,"120 B",9,"newer");',
    'addRow("d.txt","d.txt",0,120,"120 B",9,"newer");',
    'addRow("e.txt","e.txt",0);',
    'addRow("z-dir","z-dir",1,-1,"",2,"older");',
    'addRow("zz-dir","zz-dir",1,-1,"",3,"newer");',
  ].join('\n'), directory)

  expect(sortFileTreeEntries(entries, 'mtime').map(({ name }) => name)).toEqual([
    'zz-dir', 'z-dir', 'c.txt', 'd.txt', 'b.txt', 'a.txt', 'e.txt',
  ])
  expect(sortFileTreeEntries(entries, 'name').map(({ name }) => name)).toEqual([
    'z-dir', 'zz-dir', 'a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt',
  ])
  expect(entries[0]?.name).toBe('z-dir')
})

test('按修改时间排序或日期前缀会话目录启用日期分组并格式化 HH:mm 时间', () => {
  const piFiles: FileTreeEntry[] = [
    { name: '2026-06-09T03-24-25-332Z_abc.jsonl', url: directory + '2026-06-09T03-24-25-332Z_abc.jsonl', type: 'file', mtime: 1781000000 },
    { name: '2026-06-10T01-09-40-107Z_def.jsonl', url: directory + '2026-06-10T01-09-40-107Z_def.jsonl', type: 'file', mtime: 1781100000 },
  ]
  const docsFiles: FileTreeEntry[] = [
    { name: 'AGENTS.md', url: directory + 'AGENTS.md', type: 'file', mtime: 1781000000 },
    { name: 'README.md', url: directory + 'README.md', type: 'file', mtime: 1781100000 },
  ]

  expect(shouldGroupFileTreeByDate(piFiles, 'name')).toBe(true)
  expect(shouldGroupFileTreeByDate(piFiles, 'mtime')).toBe(true)
  expect(shouldGroupFileTreeByDate(docsFiles, 'name')).toBe(false)
  expect(shouldGroupFileTreeByDate(docsFiles, 'mtime')).toBe(true)

  const parsedPiTs = parseFilenameTimestampMs(piFiles[0]!.name)
  expect(parsedPiTs).toBe(Date.parse('2026-06-09T03:24:25.332Z'))
  expect(getEntryDisplayTimestampMs(piFiles[0]!, 'name')).toBe(parsedPiTs)
  expect(getEntryDisplayTimestampMs(piFiles[0]!, 'mtime')).toBe(1781000000 * 1000)

  const localSample = new Date(2026, 5, 9, 11, 7, 0)
  const now = new Date(2026, 5, 10, 9, 0, 0)
  expect(formatDateGroupKey(localSample.getTime())).toBe('2026-06-09')
  expect(formatEntryTime(localSample.getTime())).toBe('11:07')
  expect(formatDateSectionLabel(now.getTime(), now)).toBe('Today · 2026-06-10')
  expect(formatDateSectionLabel(localSample.getTime(), now)).toBe('Yesterday · 2026-06-09')
  expect(formatDateSectionLabel(new Date(2026, 5, 8, 8, 0, 0).getTime(), now)).toBe('2026-06-08')
})

test('按 URL、修改时间与大小命中标题缓存，保留同一版本的正式标题', async () => {
  const store = new SidebarStore(memoryStorage())
  const file = { url: directory + 'session.jsonl', mtime: 10, sizeBytes: 16 }
  await store.setSessionTitle(file, { title: 'First user', source: 'first-user' })
  await store.setSessionTitle(file, { title: 'Explicit', source: 'explicit', harness: 'claude' })
  await store.setSessionTitle(file, { title: 'Late preview', source: 'first-user' })

  const cache = await store.getSessionTitleCache()
  expect(getCachedSessionTitle(cache, { ...file, url: file.url + '#turn-2' })).toMatchObject({
    title: 'Explicit', source: 'explicit', harness: 'claude',
  })
  expect(getCachedSessionTitle(cache, { ...file, mtime: 11 })).toBeUndefined()
  expect(getCachedSessionTitle(cache, { ...file, sizeBytes: 20 })).toBeUndefined()

  const changed = { ...file, sizeBytes: 20 }
  await store.setSessionTitle(changed, { title: 'New first user', source: 'first-user' })
  expect(getCachedSessionTitle(await store.getSessionTitleCache(), changed)?.title).toBe('New first user')
})

test('标题回填复用已加载的目录元信息，自动刷新可直接跳过目录读取', async () => {
  const file: FileTreeEntry = { type: 'file', name: 'session.jsonl', url: directory + 'session.jsonl', mtime: 12, sizeBytes: 34 }
  const listedFiles = new Map([[file.url, file]])
  const readDirectory = mock(async () => [file])

  expect(await findSessionFile(`${file.url}#turn-2`, listedFiles, readDirectory)).toEqual(file)
  expect(readDirectory).not.toHaveBeenCalled()

  listedFiles.clear()
  expect(await findSessionFile(file.url, listedFiles)).toEqual({ url: file.url })
  expect(await findSessionFile(file.url, listedFiles, readDirectory)).toEqual(file)
  expect(readDirectory).toHaveBeenCalledTimes(1)
  expect(await findSessionFile(file.url, listedFiles)).toEqual(file)
})

test('缓存上限为 500 条，优先淘汰最久未用的标题', async () => {
  const sessionTitleCache = Object.fromEntries(Array.from({ length: 500 }, (_, index) => [
    directory + index + '.jsonl',
    { title: String(index), source: 'first-user' as const, updatedAt: index },
  ]))
  const store = new SidebarStore(memoryStorage({ sessionTitleCache }))
  const recent = { url: directory + '0.jsonl' }
  const oldest = { url: directory + '1.jsonl' }
  const added = { url: directory + 'new.jsonl' }

  await store.touchSessionTitles([recent])
  await store.setSessionTitle(added, { title: 'New', source: 'first-user' })

  const cache = await store.getSessionTitleCache()
  expect(Object.keys(cache)).toHaveLength(500)
  expect(getCachedSessionTitle(cache, recent)?.title).toBe('0')
  expect(getCachedSessionTitle(cache, oldest)).toBeUndefined()
  expect(getCachedSessionTitle(cache, added)?.title).toBe('New')
})

test('文件版本与标题字段相同的回填复用缓存，不写入存储', async () => {
  const storage = memoryStorage()
  const store = new SidebarStore(storage)
  const file = { url: directory + 'session.jsonl', mtime: 12, sizeBytes: 34 }
  const title = { title: 'A session', source: 'explicit' as const, harness: 'claude' as const }
  const saved = await store.setSessionTitle(file, title)

  expect(await store.setSessionTitle({ ...file, url: `${file.url}#turn-2` }, { ...title })).toEqual(saved)
  expect(await store.setSessionTitle(file, { title: 'Older preview', source: 'first-user' })).toEqual(saved)
  expect(storage.set).toHaveBeenCalledTimes(1)

  await store.setSessionTitle(file, { ...title, harness: 'pi' })
  await store.setSessionTitle({ ...file, sizeBytes: 35 }, { ...title, harness: 'pi' })
  expect(storage.set).toHaveBeenCalledTimes(3)
})

test('收藏取得缓存标题，完整会话回填后持久更新标题并保留收藏时间', async () => {
  const storage = memoryStorage()
  const store = new SidebarStore(storage)
  const file = { url: directory + 'session.jsonl', name: 'session.jsonl', mtime: 12, sizeBytes: 34 }
  await store.setSessionTitle(file, { title: 'First question', source: 'first-user', harness: 'claude' })
  const star = await store.starFile(file)
  expect(star).toEqual({ url: file.url, name: file.name, title: 'First question', starredAt: expect.any(Number) })

  const explicit = { title: 'Renamed session', source: 'explicit' as const, harness: 'claude' as const }
  await store.setSessionTitle(file, explicit)
  await store.setSessionTitle(file, { title: 'Late preview', source: 'first-user' })
  await store.setSessionTitle(file, explicit)
  expect(storage.set).toHaveBeenCalledTimes(3)
  expect(await new SidebarStore(storage).listStarredFiles()).toEqual([{ ...star, title: 'Renamed session' }])
})

test('排序和跨目录星标可持久化，并发收藏不会互相覆盖', async () => {
  const persisted = memoryStorage()
  const store = new SidebarStore(persisted)
  expect(await store.getFileTreeSort()).toBe('name')
  await store.setFileTreeSort('mtime')

  const readme = { url: directory + 'README.md', name: 'README.md' }
  const session = { url: 'file:///elsewhere/session.jsonl', name: 'session.jsonl', title: 'Saved session' }
  await Promise.all([store.starFile(readme), store.starFile(session)])

  const reloaded = new SidebarStore(persisted)
  expect(await reloaded.getFileTreeSort()).toBe('mtime')
  expect(await reloaded.listStarredFiles()).toEqual(expect.arrayContaining([
    expect.objectContaining(readme),
    expect.objectContaining(session),
  ]))
  await reloaded.unstarFile(readme.url + '#intro')
  expect(await reloaded.listStarredFiles()).toEqual([expect.objectContaining(session)])
})

test('iframe 读头在字节上限取消流并正确解码跨块的 UTF-8', async () => {
  const script = await bundleContentScript('file-fetch-frame.ts')
  const replies: unknown[] = []
  const parent = { postMessage: (message: unknown) => replies.push(message) }
  const frame = new EventTarget()
  Object.assign(frame, { parent })
  const bytes = new TextEncoder().encode('中日文')
  let canceled = false
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, 2))
      controller.enqueue(bytes.subarray(2))
    },
    cancel() { canceled = true },
  })
  runInNewContext(script, {
    window: frame, TextDecoder, TextEncoder, fetch: async () => new Response(body),
  })

  const channel = 'md-reader:local-file'
  const event = Object.assign(new Event('message'), {
    source: parent,
    data: { channel, type: 'request', id: 1, mode: 'head', url: directory + 'test.jsonl', maxBytes: 4 },
  })
  frame.dispatchEvent(event)
  await Bun.sleep(0)

  expect(replies.at(-1)).toEqual({
    channel, type: 'response', id: 1, ok: true, value: { text: '中', truncated: true },
  })
  expect(canceled).toBe(true)
})

test('内容脚本读头失败时不请求 Service Worker，普通文本仍保留回退', async () => {
  const script = await bundleContentScript('local-file.ts')
  const page = new EventTarget()
  Object.assign(page, { setTimeout, clearTimeout })
  const requests: Array<{ channel: string; id: number; mode: string; maxBytes?: number }> = []
  let backgroundReads = 0
  const contentWindow = {
    postMessage(request: typeof requests[number]) {
      requests.push(request)
      send({ channel: request.channel, type: 'response', id: request.id, ok: false })
    },
  }
  function send(data: object) {
    page.dispatchEvent(Object.assign(new Event('message'), { source: contentWindow, data }))
  }
  const api = runInNewContext(script + '\n({ readLocalHead, readLocalText })', {
    window: page,
    document: {
      createElement: () => ({ contentWindow, setAttribute() {} }),
      body: {
        appendChild: () => queueMicrotask(() => send({ channel: 'md-reader:local-file', type: 'ready' })),
      },
    },
    chrome: {
      runtime: {
        getURL: (path: string) => 'chrome-extension://plainview/' + path,
        sendMessage(_: unknown, respond: (text: string) => void) {
          backgroundReads++
          respond('Background fallback')
        },
      },
    },
  }) as Pick<typeof import('../src/content/local-file'), 'readLocalHead' | 'readLocalText'>

  const url = directory + 'test.jsonl'
  expect(await api.readLocalHead(url, 123)).toBeUndefined()
  expect(await api.readLocalHead(url)).toBeUndefined()
  expect(backgroundReads).toBe(0)
  expect(await api.readLocalText(url, 'readFile')).toBe('Background fallback')
  expect(requests.map(({ mode, maxBytes }) => ({ mode, maxBytes }))).toEqual([
    { mode: 'head', maxBytes: 123 }, { mode: 'head', maxBytes: DEFAULT_HEAD_BYTES }, { mode: 'text' },
  ])
})
