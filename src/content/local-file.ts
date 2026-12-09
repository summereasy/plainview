// 本地文件读取通道 (内容脚本侧)。
//
// 内容脚本本身没有 file:// 读取权限; MV3 Service Worker 冷启动时首次 file:// 请求也会被
// Chrome 拒绝 (Not allowed to load local resource), 只能靠重试恢复。这里用一个扩展 origin
// 的隐藏 iframe (file-fetch-frame.html) 代劳, 失败时回退到 background 的原有逻辑。

import { DEFAULT_HEAD_BYTES } from './sidebar-store'

const CHANNEL = 'md-reader:local-file'
const FRAME_FILE = 'file-fetch-frame.html'
const FRAME_TIMEOUT_MS = 10_000

type BufferedMode = 'text' | 'dataUrl'
type RequestMode = BufferedMode | 'head'

export interface LocalFileHead {
  text: string
  /** 达到字节上限时停止读取，此时无法确认是否正好读到文件末尾。 */
  truncated: boolean
}

type FrameValue = string | LocalFileHead

export interface FrameRequest {
  channel: string
  type: 'request'
  id: number
  url: string
  mode: RequestMode
  maxBytes?: number
}

export interface FrameResponse {
  channel: string
  type: 'response' | 'ready'
  id?: number
  ok?: boolean
  value?: FrameValue
  error?: string
}

interface Waiter {
  mode: RequestMode
  resolve: (value: FrameValue) => void
  reject: (error: Error) => void
  timer: number
}

let frame: HTMLIFrameElement | null = null
let frameReady: Promise<void> | null = null
let readyResolver: (() => void) | null = null
let requestSeq = 0
const waiters = new Map<number, Waiter>()
let listening = false

function ensureListener(): void {
  if (listening) return
  listening = true
  window.addEventListener('message', (event: MessageEvent<unknown>) => {
    if (!frame || event.source !== frame.contentWindow) return
    const data = event.data as FrameResponse | null
    if (!data || data.channel !== CHANNEL) return
    if (data.type === 'ready') {
      readyResolver?.()
      return
    }
    if (data.type !== 'response' || typeof data.id !== 'number') return
    const waiter = waiters.get(data.id)
    if (!waiter) return
    waiters.delete(data.id)
    window.clearTimeout(waiter.timer)
    if (data.ok && isExpectedResponse(data.value, waiter.mode)) waiter.resolve(data.value)
    else waiter.reject(new Error(data.error ?? 'local file read failed'))
  })
}

function isExpectedResponse(value: FrameValue | undefined, mode: RequestMode): value is FrameValue {
  if (mode !== 'head') return typeof value === 'string'
  return !!value && typeof value === 'object' && typeof value.text === 'string' && typeof value.truncated === 'boolean'
}

function ensureFrame(): Promise<void> {
  if (frameReady) return frameReady
  ensureListener()
  frameReady = new Promise<void>((resolve, reject) => {
    const iframe = document.createElement('iframe')
    iframe.src = chrome.runtime.getURL(FRAME_FILE)
    iframe.hidden = true
    iframe.setAttribute('aria-hidden', 'true')
    frame = iframe
    const timer = window.setTimeout(() => {
      frame = null
      frameReady = null
      readyResolver = null
      iframe.remove()
      reject(new Error('local file bridge readiness timeout'))
    }, FRAME_TIMEOUT_MS)
    readyResolver = () => {
      window.clearTimeout(timer)
      readyResolver = null
      resolve()
    }
    ;(document.body ?? document.documentElement).appendChild(iframe)
  })
  return frameReady
}

export function isLocalFileUrl(url: string): boolean {
  return url.startsWith('file:')
}

function readInFrame(url: string, mode: BufferedMode): Promise<string>
function readInFrame(url: string, mode: 'head', maxBytes?: number): Promise<LocalFileHead>
async function readInFrame(url: string, mode: RequestMode, maxBytes?: number): Promise<FrameValue> {
  await ensureFrame()
  return await new Promise<FrameValue>((resolve, reject) => {
    const target = frame?.contentWindow
    if (!target) {
      reject(new Error('local file bridge unavailable'))
      return
    }
    const id = ++requestSeq
    const timer = window.setTimeout(() => {
      waiters.delete(id)
      reject(new Error('local file bridge timeout'))
    }, FRAME_TIMEOUT_MS)
    waiters.set(id, { mode, resolve, reject, timer })
    const message: FrameRequest = { channel: CHANNEL, type: 'request', id, url, mode, maxBytes }
    target.postMessage(message, '*')
  })
}

function sendToBackground(action: string, url: string): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ action, data: { url } }, (res: string | undefined) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message))
      else resolve(res)
    })
  })
}

export interface ReadLocalOptions {
  /** file:// iframe 读取失败时不回退到 background Service Worker (例如探测可选兄弟文件是否存在) */
  skipSwFallback?: boolean
}

// file:// 优先在扩展 iframe 上下文里读, 失败再回退到 background (可能留下一条
// Not allowed 日志, 但保证功能可用)
async function readLocal(
  url: string,
  mode: BufferedMode,
  fallbackAction: string,
  options?: ReadLocalOptions,
): Promise<string | undefined> {
  if (isLocalFileUrl(url)) {
    try {
      return await readInFrame(url, mode)
    } catch {
      if (options?.skipSwFallback) return undefined
      // 回退到 background
    }
  }
  try {
    return await sendToBackground(fallbackAction, url)
  } catch {
    return undefined
  }
}

/** 读取文本: file:// 走扩展 iframe, 其他协议仍走 background */
export function readLocalText(
  url: string,
  fallbackAction: 'fetch' | 'readFile',
  options?: ReadLocalOptions,
): Promise<string | undefined> {
  return readLocal(url, 'text', fallbackAction, options)
}

/** 读取本地文件前缀，仅走扩展源 iframe。 */
export async function readLocalHead(url: string, maxBytes = DEFAULT_HEAD_BYTES): Promise<LocalFileHead | undefined> {
  if (!isLocalFileUrl(url)) return undefined
  try {
    return await readInFrame(url, 'head', maxBytes)
  } catch {
    return undefined
  }
}

/** 读取二进制并转 data URI (本地图片内联导出用) */
export function readLocalDataUrl(url: string): Promise<string | undefined> {
  return readLocal(url, 'dataUrl', 'fetchDataUrl')
}

/** 读取 file:// 目录列表 HTML */
export function readLocalDirectoryHtml(url: string): Promise<string | undefined> {
  return readLocal(url, 'text', 'directory')
}
