// Heavy renderer entry — loaded dynamically by the thin content script
import throttle from 'lodash.throttle'
import { storage } from '@/shared/storage'
import {
  createMarkdownRenderer,
  highlightCode,
  mdRender,
  mermaidBlocks,
  resetMermaidBlocks,
} from './renderer'
import { bindJsonTxtInteractions, tryRenderJsonTxt } from './json-txt'
import {
  getByteLength,
  mountSessionView,
  parseJsonlSession,
  type Session,
  type SessionViewController,
} from './jsonl'
import { FONT_SIZE_MAP, LIGHT_THEMES, DARK_THEMES, PHONE_WIDTHS, getDefaultData } from '@/shared/types'
import type { FontSize, StorageData, ColorMode, LightTheme, DarkTheme, ContentWidthMode, DisplayMode, FileTreeSort, SessionTitleCacheEntry } from '@/shared/types'
import { getEventBus } from './plugins/event'
import { CHECKBOX_ICONS } from './plugins/custom-checkbox'
import blockCopyPlugin from './plugins/block-copy'
import imgViewerPlugin from './plugins/img-viewer'
import {
  formatDateGroupKey,
  formatDateSectionLabel,
  formatEntryTime,
  getEntryDisplayTimestampMs,
  getFileName,
  getParentDirectoryURL,
  isFileInDirectory,
  normalizeFileURL,
  parseDirectoryListing,
  shouldGroupFileTreeByDate,
  sortFileTreeEntries,
  type FileTreeEntry,
} from './file-tree'
import {
  findSessionFile,
  getCachedSessionTitle,
  hasSameFileVersion,
  normalizeFileTreeSort,
  resolveSessionTitle,
  sidebarStore,
  sortStarredFiles,
  type SessionFile,
  type SessionTitle,
} from './sidebar-store'
import { extractSessionTitleFromChunk, extractSessionTitleFromSession } from './session-title'
import { isLocalFileUrl, readLocalDirectoryHtml, readLocalHead, readLocalText } from './local-file'
import katexCss from 'katex/dist/katex.min.css?raw'
import './style.css'
import './jsonl/styles.css'
import './json-txt.css'

const PREFIX = 'md-reader__'

// DOM refs
const HTML = document.documentElement
const HEAD = document.head
const BODY = document.body

const HEADERS = 'h1, h2, h3, h4, h5, h6'
const ROOT_THEME_ATTR = 'data-mdr-theme'
const ROOT_DISPLAY_ATTR = 'data-mdr-display'
const SIDE_WIDTH_VAR = '--mdr-side-width'
const PHONE_WIDTH_VAR = '--mdr-phone-width'
const CONTENT_FONT_SIZE_VAR = '--mdr-content-font-size'
const SIDE_WIDTH_STORAGE_KEY = 'sideWidth'
const LEGACY_DEFAULT_SIDE_WIDTH = 260
const PREVIOUS_DEFAULT_SIDE_WIDTH = 300
const PREVIOUS_DEFAULT_SIDE_WIDTH_MAX = 308
const FILE_TREE_ROOT_STORAGE_KEY = 'fileTreeRootURL'
const CURRENT_FILE_QUERY_KEY = 'mdReaderFile'
const KATEX_STYLE_ID = 'md-reader-katex-style'
const LARGE_JSONL_BYTES = 512 * 1024
const SESSION_TITLE_FULL_READ_LIMIT = 256 * 1024
const SESSION_TITLE_SCAN_CONCURRENCY = 3
const darkMQL = window.matchMedia('(prefers-color-scheme: dark)')
type ResolvedTheme = 'light' | 'dark' | 'nordic' | 'claude' | 'catppuccin' | 'tokyo-night' | 'github-dark' | 'everforest' | 'catppuccin-latte' | 'github-light' | 'rose-pine-dawn' | 'everforest-light'

interface TocItem {
  head: HTMLElement
  text: string
  encoded: string
  level: number
  li: HTMLElement
  children: TocItem[]
}

const CN = {
  BODY: `${PREFIX}body`,
  SIDE: `${PREFIX}side`,
  SIDE_ACTIVE: `${PREFIX}side-li--active`,
  CONTENT: `${PREFIX}markdown-content`,
  BTN_WRAP: `${PREFIX}button-wrap`,
  BTN: `${PREFIX}btn`,
  BTN_CODE_TOGGLE: `${PREFIX}btn--code-toggle`,
  BTN_SIDE_EXPAND: `${PREFIX}btn--side-expand`,
  BTN_GO_TOP: `${PREFIX}btn--go-top`,
  SIDE_COLLAPSED: 'side-collapsed',
  SIDE_EXPANDED: 'side-expanded',
  HEAD_ANCHOR: `${PREFIX}head-anchor`,
  CENTERED: 'centered',
  RAW_CONTENT: `${PREFIX}raw-content`,
}

// --- Lucide icons ----------------------------------------------------------
import { createElement as lucideIcon } from 'lucide'
import {
  Code2, PanelLeft, ArrowUp, Sun, Moon, Monitor, Smartphone,
  AlignCenter, AlignLeft, Settings, Search, Download,
} from 'lucide'
import { exportMarkdownHtml, exportSessionHtml } from './export-html'

function iconSvg(iconDef: unknown): string {
  const attrs = `viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"`
  const inner = (iconDef as [string, Record<string, string>][])
    .map(([tag, a]) => `<${tag}${Object.entries(a).map(([k, v]) => ` ${k}="${v}"`).join('')}/>`)
    .join('')
  return `<svg ${attrs}>${inner}</svg>`
}

const ICONS = {
  code: iconSvg(Code2),
  side: iconSvg(PanelLeft),
  top: iconSvg(ArrowUp),
  sun: iconSvg(Sun),
  moon: iconSvg(Moon),
  // "A" 表示 Auto(跟随系统), 显示器图标让给桌面/手机显示模式切换;
  // 用实心字形与其他图标 (显示器/齿轮等实心风格) 保持视觉重量一致
  auto: iconSvg([
    [
      'path',
      {
        d: 'M12 2 2.5 21.5h4.8L9.3 16.6h5.4l2 4.9h4.8L12 2Zm0 5.6 2.2 5.5h-4.4L12 7.6Z',
        'fill-rule': 'evenodd',
        fill: 'currentColor',
        stroke: 'none',
      },
    ],
  ]),
  desktop: iconSvg(Monitor),
  phone: iconSvg(Smartphone),
  alignCenter: iconSvg(AlignCenter),
  alignLeft: iconSvg(AlignLeft),
  settings: iconSvg(Settings),
  search: iconSvg(Search),
  download: iconSvg(Download),
}
// ---------------------------------------------------------------------------

// Register plugins
blockCopyPlugin()
imgViewerPlugin()
const eventBus = getEventBus()

function updateSplashTheme(data: StorageData): void {
  window.__mdReaderSplash?.setTheme(toSplashTheme(resolveTheme(data)))
}

function createDocumentLoading(): HTMLElement {
  const loading = document.createElement('div')
  loading.className = 'md-reader__document-loading'
  loading.setAttribute('role', 'status')
  return loading
}

function waitForLoadingPaint(): Promise<void> {
  return new Promise((resolve) => {
    if (document.hidden) {
      window.setTimeout(resolve, 0)
      return
    }
    // 第一个帧回调发生在绘制之前，等到下一帧再开始同步解析。
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()))
  })
}

function injectKatexStyle(): void {
  if (document.getElementById(KATEX_STYLE_ID)) return

  const style = document.createElement('style')
  style.id = KATEX_STYLE_ID
  style.textContent = katexCss.replaceAll('url(fonts/', `url(${chrome.runtime.getURL('assets/katex/fonts/')}`)
  HEAD.appendChild(style)
}

function resolveTheme(data: StorageData): ResolvedTheme {
  const mode = data.colorMode ?? 'light'
  const isDark = mode === 'auto' ? darkMQL.matches : mode === 'dark'
  if (isDark) {
    const t = data.darkTheme ?? 'default'
    return t === 'default' ? 'dark' : t
  }
  const t = data.lightTheme ?? 'default'
  return t === 'default' ? 'light' : t
}

function toSplashTheme(theme: ResolvedTheme): 'light' | 'dark' {
  return theme === 'light' ? 'light' : 'dark'
}

function setTheme(data: StorageData): void {
  HTML.setAttribute(ROOT_THEME_ATTR, resolveTheme(data))
}

const DEFAULT_PHONE_WIDTH = 393
const MIN_PHONE_WIDTH = 320
const MAX_PHONE_WIDTH = 520

function isPhoneMode(data: StorageData): boolean {
  return (data.displayMode ?? 'desktop') === 'phone'
}

function getPhoneWidth(data: StorageData): number {
  const width = Math.round(Number(data.phoneWidth ?? DEFAULT_PHONE_WIDTH))
  if (!Number.isFinite(width)) return DEFAULT_PHONE_WIDTH
  return Math.min(MAX_PHONE_WIDTH, Math.max(MIN_PHONE_WIDTH, width))
}

function setDisplayMode(data: StorageData): void {
  HTML.setAttribute(ROOT_DISPLAY_ATTR, isPhoneMode(data) ? 'phone' : 'desktop')
  HTML.style.setProperty(PHONE_WIDTH_VAR, `${getPhoneWidth(data)}px`)
}

function isDotEntry(entry: FileTreeEntry): boolean {
  return entry.name.startsWith('.')
}

function buildTocTree(content: HTMLElement): TocItem[] {
  const idCache: Record<string, number> = Object.create(null)
  const roots: TocItem[] = []
  const stack: TocItem[] = []

  Array.from(content.querySelectorAll<HTMLElement>(HEADERS)).forEach((head) => {
    const text = (head.textContent || '').replace(/^#/, '').trim()
    const encoded = (function unique(key: string): string {
      if (key in idCache) return unique(`${key}-${idCache[key]++}`)
      idCache[key] = 1
      return key
    })(encodeURIComponent(text.toLowerCase().replace(/\s+/g, '-')))
    const level = Number(head.tagName.slice(1))

    head.querySelector(`.${CN.HEAD_ANCHOR}`)?.remove()
    head.setAttribute('id', encoded)
    const anchor = document.createElement('a')
    anchor.className = CN.HEAD_ANCHOR
    anchor.href = `#${encoded}`
    anchor.textContent = '#'
    head.insertBefore(anchor, head.firstChild)

    const item: TocItem = {
      head,
      text,
      encoded,
      level,
      li: document.createElement('li'),
      children: [],
    }
    item.li.className = `${CN.SIDE}-${head.tagName.toLowerCase()} md-reader__toc-item`
    item.li.dataset.level = String(level)

    while (stack.length && stack[stack.length - 1].level >= level) {
      stack.pop()
    }
    const parent = stack[stack.length - 1]
    if (parent) parent.children.push(item)
    else roots.push(item)
    stack.push(item)
  })

  roots.forEach(renderTocItem)
  return roots
}

function renderTocItem(item: TocItem): void {
  const row = document.createElement('div')
  row.className = 'md-reader__toc-row'

  const toggle = document.createElement('button')
  toggle.type = 'button'
  toggle.className = 'md-reader__toc-toggle'
  toggle.innerHTML = item.children.length ? '<span></span>' : ''
  toggle.disabled = !item.children.length

  const link = document.createElement('a')
  link.title = item.text
  link.href = `#${item.encoded}`
  link.textContent = item.text
  link.addEventListener('click', (e) => {
    e.preventDefault()
    item.head.scrollIntoView({ behavior: 'smooth', block: 'start' })
  })
  row.append(toggle, link)
  item.li.appendChild(row)

  if (!item.children.length) return

  item.li.classList.add('expanded')
  const childList = document.createElement('ul')
  childList.className = 'md-reader__toc-children'
  item.children.forEach((child) => {
    renderTocItem(child)
    childList.appendChild(child.li)
  })
  toggle.addEventListener('click', (event) => {
    event.preventDefault()
    event.stopPropagation()
    item.li.classList.toggle('expanded')
  })
  item.li.appendChild(childList)
}

function setSidebarWidth(value: number): void {
  const width = Math.min(520, Math.max(220, Math.round(value)))
  HTML.style.setProperty(SIDE_WIDTH_VAR, `${width}px`)
}

function setContentFontSize(fontSize?: FontSize): void {
  const value = fontSize && FONT_SIZE_MAP[fontSize]
    ? FONT_SIZE_MAP[fontSize]
    : FONT_SIZE_MAP['Small']
  HTML.style.setProperty(CONTENT_FONT_SIZE_VAR, `${value}px`)
}

const FONT_SIZE_ORDER = Object.keys(FONT_SIZE_MAP) as FontSize[]

/**
 * 手机模式默认小字号, 桌面模式默认大字号.
 * 切换显示模式时把超出该模式默认值的字号拉回默认值; 用户在模式内手动调整过的字号保持不变.
 */
function clampFontSizeForDisplayMode(fontSize: FontSize | undefined, mode: DisplayMode): FontSize {
  const smallIndex = FONT_SIZE_ORDER.indexOf('Small')
  const largeIndex = FONT_SIZE_ORDER.indexOf('Large')
  const found = FONT_SIZE_ORDER.indexOf(fontSize ?? 'Small')
  const current = found >= 0 ? found : smallIndex
  if (mode === 'phone' && current > smallIndex) return 'Small'
  if (mode === 'desktop' && current < largeIndex) return 'Large'
  return FONT_SIZE_ORDER[current]
}

function isJsonlFileURL(url: string): boolean {
  return /\.jsonl(?:[?#].*)?$/i.test(url)
}

function getFileTreeRootURL(data: StorageData): string | null {
  const fallbackRoot = getParentDirectoryURL(window.location.href)
  if (!fallbackRoot) return null

  if (data.fileTreeRootURL && isFileInDirectory(window.location.href, data.fileTreeRootURL)) {
    return data.fileTreeRootURL
  }

  void storage.set(FILE_TREE_ROOT_STORAGE_KEY, fallbackRoot)
  return fallbackRoot
}

function getQueryFileURL(fileTreeRootURL: string | null): string | null {
  if (!fileTreeRootURL) return null

  const url = new URL(window.location.href)
  const value = url.searchParams.get(CURRENT_FILE_QUERY_KEY)
  if (!value) return null

  const fileURL = normalizeFileURL(value)
  return isFileInDirectory(fileURL, fileTreeRootURL) ? fileURL : null
}

// --- Mermaid lazy loading --------------------------------------------------
let mermaidGen = 0
let mermaidRenderChain: Promise<void> = Promise.resolve()

function queueMermaidRender(container: HTMLElement, theme: ResolvedTheme): Promise<void> {
  mermaidRenderChain = mermaidRenderChain.then(() => renderMermaidDiagrams(container, theme))
  return mermaidRenderChain
}

async function renderMermaidDiagrams(container: HTMLElement, theme: ResolvedTheme): Promise<void> {
  const placeholders = container.querySelectorAll<HTMLElement>('.mermaid-placeholder')
  if (!placeholders.length) return

  const gen = ++mermaidGen
  const mermaid = (await import('mermaid')).default
  if (gen !== mermaidGen) return // a newer render superseded us

  mermaid.initialize({
    theme: theme === 'dark' || theme === 'nordic' ? 'dark' : 'default',
    themeVariables: undefined,
  })

  for (const el of Array.from(placeholders)) {
    if (gen !== mermaidGen) return
    if (!el.isConnected) continue
    const idx = Number(el.dataset.mermaidIdx ?? '-1')
    const raw = mermaidBlocks[idx]
    if (raw == null) continue
    try {
      const id = `mermaid-${gen}-${idx}`
      let svg = ''
      mermaid.mermaidAPI.render(id, raw, (sc: string) => { svg = sc })
      if (el.isConnected) {
        el.outerHTML = `<pre class="mermaid">${svg}</pre>`
      }
    } catch (err: any) {
      if (el.isConnected) {
        const msg = String(err?.message ?? err)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
        el.outerHTML = `<pre class="mermaid-error">${msg}</pre>`
      }
    }
  }
}
// ---------------------------------------------------------------------------

export default function initContentScript(): Promise<void> {
  return init()
}

// Also expose via global for dynamic import without export issues
;(window as any).__mdReaderInit = initContentScript

function registerReloadOnlyListener(): void {
  chrome.runtime.onMessage.addListener((msg: { action?: string }) => {
    if (msg?.action === 'reload') {
      window.location.reload()
    }
  })
}

async function init(): Promise<void> {
  const rawData = await storage.get()
  const data = getDefaultData(rawData)
  console.log('[md-reader] init — data:', JSON.stringify({ enable: data.enable, enableJsonlViewer: data.enableJsonlViewer, colorMode: data.colorMode, plugins: data.mdPlugins?.length }))
  updateSplashTheme(data)
  if (!data.enable) {
    registerReloadOnlyListener()
    window.__mdReaderSplash?.remove('immediate')
    return
  }

  const fileTreeRootURL = getFileTreeRootURL(data)
  const queryFileURL = getQueryFileURL(fileTreeRootURL)
  let currentFileURL = queryFileURL || normalizeFileURL(window.location.href)
  const isDirectJsonl = !queryFileURL && isJsonlFileURL(currentFileURL)
  if (isDirectJsonl && data.enableJsonlViewer === false) {
    registerReloadOnlyListener()
    window.__mdReaderSplash?.remove('immediate')
    return
  }

  const rawPre = BODY.querySelector('pre')
  let currentRaw = rawPre?.textContent ?? ''
  let initialSession: Session | null = null

  // 识别 Harness 后再接管页面，未知格式继续使用浏览器的原生视图。
  if (isDirectJsonl) {
    const filename = getFileName(currentFileURL)
    if (currentRaw.length > LARGE_JSONL_BYTES || getByteLength(currentRaw) > LARGE_JSONL_BYTES) {
      const splash = document.getElementById('md-reader-splash')
      if (splash) {
        const loading = createDocumentLoading()
        splash.setAttribute(ROOT_THEME_ATTR, resolveTheme(data))
        splash.replaceChildren(loading)
        loading.textContent = `Loading ${filename}…`
      }
      await waitForLoadingPaint()
    }
    initialSession = parseJsonlSession(currentRaw, { filename })
    if (!initialSession) {
      registerReloadOnlyListener()
      window.__mdReaderSplash?.remove('immediate')
      return
    }
  }

  injectKatexStyle()
  setTheme(data)
  setDisplayMode(data)
  setContentFontSize(data.fontSize)
  if (
    typeof data.sideWidth === 'number' &&
    data.sideWidth !== LEGACY_DEFAULT_SIDE_WIDTH &&
    data.sideWidth !== PREVIOUS_DEFAULT_SIDE_WIDTH &&
    data.sideWidth > PREVIOUS_DEFAULT_SIDE_WIDTH_MAX
  ) {
    setSidebarWidth(data.sideWidth)
  }
  BODY.classList.toggle(CN.SIDE_COLLAPSED, !!data.hiddenSide)

  let currentSession: Session | null = initialSession
  let sessionController: SessionViewController | null = null
  rawPre?.remove()

  // Content area
  const mdContent = document.createElement('article')
  mdContent.className = `${CN.CONTENT} ${data.centered ? CN.CENTERED : ''}`
  bindJsonTxtInteractions(mdContent)

  const rawContent = document.createElement('pre')
  rawContent.className = CN.RAW_CONTENT
  rawContent.hidden = true
  let rawDirty = true

  mdContent.addEventListener('click', (e) => {
    // Handle checkbox toggle before general click event
    const cbxTarget = (e.target as HTMLElement).closest('.mdr-cbx') as HTMLElement | null
    if (cbxTarget) {
      e.preventDefault()
      e.stopPropagation()
      handleCheckboxClick(cbxTarget)
      return
    }
    eventBus.emit('click', e.target, e)
  })

  // Toast container
  const toastWrap = document.createElement('div')
  toastWrap.className = 'mdr-toast-wrap'
  let toastTimer: ReturnType<typeof setTimeout> | null = null
  function showToast(msg: string, type: 'error' | 'info' = 'error'): void {
    toastWrap.textContent = msg
    toastWrap.className = `mdr-toast-wrap mdr-toast-wrap--${type} mdr-toast-wrap--visible`
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => {
      toastWrap.classList.remove('mdr-toast-wrap--visible')
    }, 4000)
  }

  // Main body
  const mdBody = document.createElement('main')
  mdBody.className = CN.BODY
  const documentLoading = createDocumentLoading()
  documentLoading.hidden = true
  mdBody.append(mdContent, rawContent, documentLoading)
  let openRequestId = 0

  const isPhoneView = (): boolean => isPhoneMode(data)

  // 记录上一次生效的显示模式, 用于区分 "切换模式" 与 "同一状态的重复同步"
  let lastDisplayMode: DisplayMode = isPhoneView() ? 'phone' : 'desktop'

  // 手机模拟 / 窄窗口都按抽屉式侧边栏处理
  const isCompactLayout = (): boolean => isPhoneView() || window.innerWidth <= 960

  function getNextSidebarHiddenValue(): boolean {
    return isCompactLayout()
      ? !BODY.classList.contains(CN.SIDE_EXPANDED)
      : !BODY.classList.contains(CN.SIDE_COLLAPSED)
  }

  function toggleSidebar(): void {
    if (isCompactLayout()) {
      const expanded = BODY.classList.toggle(CN.SIDE_EXPANDED)
      if (expanded) {
        const close = (e: Event) => {
          if (e.type === 'keydown' && (e as KeyboardEvent).code !== 'Escape') return
          BODY.classList.remove(CN.SIDE_EXPANDED)
          mdBody.removeEventListener('click', close, { capture: true })
          window.removeEventListener('resize', close)
          document.removeEventListener('keydown', close)
        }
        setTimeout(() => {
          mdBody.addEventListener('click', close, { capture: true, once: true })
          window.addEventListener('resize', close, { once: true })
          document.addEventListener('keydown', close, { once: true })
        }, 0)
      }
    } else {
      BODY.classList.toggle(CN.SIDE_COLLAPSED)
    }
    setTimeout(() => applyContentWidth(), 350)
  }

  function isEditableTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false
    return !!target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]')
  }

  // Sidebar
  const mdSide = document.createElement('aside')
  mdSide.className = CN.SIDE
  mdSide.setAttribute('aria-label', 'Reader navigation')
  const sideResizeHandle = document.createElement('div')
  sideResizeHandle.className = 'md-reader__side-resize-handle'
  const sideControls = document.createElement('div')
  sideControls.className = 'md-reader__side-controls'
  const sideScroll = document.createElement('div')
  sideScroll.className = 'md-reader__side-scroll'
  const sideSwitch = document.createElement('div')
  sideSwitch.className = 'md-reader__side-header'
  const searchWrap = document.createElement('div')
  searchWrap.className = 'md-reader__side-search-wrap'
  const searchInput = document.createElement('input')
  const fileTools = document.createElement('div')
  fileTools.className = 'md-reader__side-file-tools'
  const sortButton = document.createElement('button')
  sortButton.type = 'button'
  sortButton.className = 'md-reader__side-file-sort'
  const starredFilter = document.createElement('button')
  starredFilter.type = 'button'
  starredFilter.className = 'md-reader__side-star-filter'
  starredFilter.textContent = '★'
  starredFilter.title = 'Show only starred files'
  starredFilter.setAttribute('aria-label', starredFilter.title)
  starredFilter.setAttribute('aria-pressed', 'false')
  let starredOnly = false
  let fileTreeQuery = ''
  let starredFiles: NonNullable<StorageData['starredFiles']> = data.starredFiles ?? {}
  const pendingStarChanges = new Set<string>()
  let fileTreeSort = normalizeFileTreeSort(data.fileTreeSort)
  const directoryRows = new WeakMap<HTMLElement, Map<FileTreeEntry, HTMLElement>>()
  const directoryLoads = new WeakMap<HTMLElement, Promise<void>>()
  const directoryReads = new Map<string, Promise<FileTreeEntry[] | undefined>>()
  const listedFiles = new Map<string, FileTreeEntry>()
  const sessionTitleCache = data.sessionTitleCache ?? {}
  const failedTitleWrites = new WeakSet<SessionTitleCacheEntry>()
  const sessionRows = new Map<string, HTMLElement>()
  const starredSessionRows = new Map<string, HTMLElement>()
  const pendingTitleRows = new Set<HTMLElement>()
  const activeTitleScans = new Set<string>()
  let titleScanGeneration = 0
  let pageHidden = false
  updateSortButton()
  sortButton.addEventListener('click', async () => {
    const previous = fileTreeSort
    const next = previous === 'name' ? 'mtime' : 'name'
    applyFileTreeSort(next)
    try {
      await sidebarStore.setFileTreeSort(next)
    } catch {
      const saved = await sidebarStore.getFileTreeSort().catch(() => previous)
      if (fileTreeSort === next) applyFileTreeSort(saved)
      showToast('Unable to save file sort order', 'error')
    }
  })
  starredFilter.addEventListener('click', () => {
    starredOnly = !starredOnly
    starredFilter.setAttribute('aria-pressed', String(starredOnly))
    if (starredOnly) starredGroup.open = true
    sideScroll.scrollTop = 0
    void filterFileTree(searchInput.value.trim().toLowerCase())
  })
  fileTools.append(sortButton, starredFilter)
  const fileTree = document.createElement('div')
  fileTree.className = 'md-reader__side-file-tree'
  const starredGroup = document.createElement('details')
  starredGroup.className = 'md-reader__file-tree-starred'
  starredGroup.open = true
  const starredSummary = document.createElement('summary')
  starredSummary.innerHTML = '<span aria-hidden="true">★</span> Starred'
  const starredList = document.createElement('ul')
  starredList.className = 'md-reader__file-tree-list'
  starredGroup.append(starredSummary, starredList)
  const starredEmpty = document.createElement('p')
  starredEmpty.className = 'md-reader__file-tree-starred-empty'
  const rootFileTree = document.createElement('div')
  fileTree.append(starredGroup, starredEmpty, rootFileTree)

  function startTitleMarquee(row: HTMLElement): void {
    const viewport = row.querySelector<HTMLElement>('.md-reader__file-tree-title-viewport')
    const name = viewport?.querySelector<HTMLElement>('.md-reader__file-tree-name')
    if (!viewport || !name) return
    const overflow = name.scrollWidth - viewport.clientWidth
    if (overflow <= 4) {
      viewport.classList.remove('is-marquee')
      return
    }
    const distance = Math.ceil(overflow) + 12
    const duration = Math.max(2.6, Math.min(14, distance / 40))
    name.style.setProperty('--mdr-marquee-distance', `-${distance}px`)
    name.style.setProperty('--mdr-marquee-duration', `${duration.toFixed(2)}s`)
    viewport.classList.add('is-marquee')
  }

  function stopTitleMarquee(row: HTMLElement): void {
    const viewport = row.querySelector<HTMLElement>('.md-reader__file-tree-title-viewport')
    if (!viewport) return
    viewport.classList.remove('is-marquee')
  }

  fileTree.addEventListener('mouseover', (event) => {
    const row = (event.target as Element | null)?.closest<HTMLElement>('.md-reader__file-tree-row')
    if (!row) return
    if (event.relatedTarget instanceof Node && row.contains(event.relatedTarget)) return
    startTitleMarquee(row)
  })

  fileTree.addEventListener('mouseout', (event) => {
    const row = (event.target as Element | null)?.closest<HTMLElement>('.md-reader__file-tree-row')
    if (!row) return
    if (event.relatedTarget instanceof Node && row.contains(event.relatedTarget)) return
    stopTitleMarquee(row)
  })

  fileTree.addEventListener('focusin', (event) => {
    const row = (event.target as Element | null)?.closest<HTMLElement>('.md-reader__file-tree-row')
    if (row) startTitleMarquee(row)
  })

  fileTree.addEventListener('focusout', (event) => {
    const row = (event.target as Element | null)?.closest<HTMLElement>('.md-reader__file-tree-row')
    if (!row) return
    if (event.relatedTarget instanceof Node && row.contains(event.relatedTarget)) return
    stopTitleMarquee(row)
  })
  const tocTree = document.createElement('div')
  tocTree.className = 'md-reader__side-toc'
  const tocList = document.createElement('ul')
  tocList.className = 'md-reader__toc-list'
  tocTree.appendChild(tocList)
  let sideMode: 'files' | 'toc' = fileTreeRootURL ? 'files' : 'toc'
  // 视口与滚动区共同裁剪条目，也能覆盖侧边栏滑出窗口的布局。
  const titleObserver = fileTreeRootURL ? new IntersectionObserver((entries) => {
    for (const { target, isIntersecting, intersectionRatio } of entries) {
      const row = target as HTMLElement
      if (isIntersecting && intersectionRatio >= 0.01) pendingTitleRows.add(row)
      else pendingTitleRows.delete(row)
    }
    runTitleScans()
  }, { threshold: 0.01 }) : null
  renderSideSwitch()
  if (fileTreeRootURL) {
    renderFileTree(fileTreeRootURL)
    const sidebarVisibility = new MutationObserver(runTitleScans)
    sidebarVisibility.observe(BODY, { attributes: true, attributeFilter: ['class'] })
    sidebarVisibility.observe(HTML, { attributes: true, attributeFilter: [ROOT_DISPLAY_ATTR] })
    window.addEventListener('resize', runTitleScans)
    document.addEventListener('visibilitychange', runTitleScans)
    window.addEventListener('pagehide', () => {
      pageHidden = true
      cancelTitleScans()
    })
    window.addEventListener('pageshow', ({ persisted }) => {
      if (!persisted) return
      pageHidden = false
      for (const rows of [sessionRows, starredSessionRows]) {
        for (const [url, row] of rows) {
          if (isLocalFileUrl(url) && !cachedTitleForRow(sessionFile(url))) titleObserver?.observe(row)
        }
      }
    })
    chrome.storage.local.onChanged.addListener((changes) => {
      if (!changes.starredFiles) return
      starredFiles = changes.starredFiles.newValue ?? {}
      renderStarredFiles()
      rootFileTree.querySelectorAll<HTMLElement>('[data-file-url]').forEach((item) => {
        updateFileStar(item.querySelector('.md-reader__file-star')!, !!starredFiles[item.dataset.fileUrl!])
      })
    })
  }

  // Buttons
  const btnWrap = document.createElement('div')
  btnWrap.className = CN.BTN_WRAP

  const sideBtn = document.createElement('button')
  sideBtn.className = `${CN.BTN} ${CN.BTN_SIDE_EXPAND}`
  sideBtn.title = 'Toggle sidebar'
  sideBtn.innerHTML = ICONS.side
  sideBtn.addEventListener('click', () => {
    if (isPhoneView()) {
      toggleSidebar()
      return
    }
    saveConfig('hiddenSide', getNextSidebarHiddenValue())
  })

  const rawBtn = document.createElement('button')
  rawBtn.className = `${CN.BTN} ${CN.BTN_CODE_TOGGLE}`
  rawBtn.title = 'Toggle raw'
  rawBtn.innerHTML = ICONS.code
  rawBtn.setAttribute('aria-pressed', 'false')
  rawBtn.addEventListener('click', () => {
    if (documentLoading.hidden) setRawView(rawContent.hidden)
  })

  const themeBtn = document.createElement('button')
  themeBtn.className = `${CN.BTN} md-reader__btn--theme`
  themeBtn.title = 'Theme: auto'
  themeBtn.innerHTML = ICONS.auto
  themeBtn.addEventListener('click', () => {
    const modes: ColorMode[] = ['auto', 'light', 'dark']
    const current = data.colorMode ?? 'auto'
    const next = modes[(modes.indexOf(current) + 1) % modes.length]
    saveConfig('colorMode', next)
  })

  const alignBtn = document.createElement('button')
  alignBtn.className = `${CN.BTN} md-reader__btn--align`
  alignBtn.title = 'Toggle centered'
  alignBtn.innerHTML = ICONS.alignCenter
  alignBtn.addEventListener('click', () => {
    const centered = !data.centered
    data.centered = centered
    saveConfig('centered', centered)
    animateCenterToggle(centered)
    updateQuickButtons()
  })

  const displayBtn = document.createElement('button')
  displayBtn.className = `${CN.BTN} md-reader__btn--display`
  displayBtn.title = 'Display: desktop'
  displayBtn.innerHTML = ICONS.desktop
  displayBtn.setAttribute('aria-pressed', 'false')
  displayBtn.addEventListener('click', () => {
    const next: DisplayMode = isPhoneView() ? 'desktop' : 'phone'
    data.displayMode = next
    applyDisplayMode()
    saveConfig('displayMode', next)
  })

  function updateQuickButtons(): void {
    const mode = data.colorMode ?? 'auto'
    themeBtn.innerHTML = mode === 'dark' ? ICONS.moon : mode === 'light' ? ICONS.sun : ICONS.auto
    themeBtn.title = `Theme: ${mode}`
    // 手动宽度模式下不使用 centered 类, 统一以 data.centered 为准
    const centered = !!data.centered
    alignBtn.innerHTML = centered ? ICONS.alignCenter : ICONS.alignLeft
    alignBtn.title = centered ? 'Centered' : 'Left aligned'
    const phone = isPhoneView()
    displayBtn.innerHTML = phone ? ICONS.phone : ICONS.desktop
    displayBtn.title = phone ? 'Display: phone' : 'Display: desktop'
    displayBtn.setAttribute('aria-pressed', String(phone))
  }
  updateQuickButtons()

  const topBtn = document.createElement('button')
  topBtn.className = `${CN.BTN} ${CN.BTN_GO_TOP}`
  topBtn.title = 'Go to top'
  topBtn.innerHTML = ICONS.top
  topBtn.style.display = 'none'
  topBtn.addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }))

  const exportBtn = document.createElement('button')
  exportBtn.className = `${CN.BTN} md-reader__btn--export`
  exportBtn.title = 'Export HTML'
  exportBtn.innerHTML = ICONS.download
  exportBtn.addEventListener('click', async () => {
    if (!documentLoading.hidden) return
    exportBtn.disabled = true
    try {
      if (currentSession && sessionController) {
        const sessionState = sessionController.getState()
        await exportSessionHtml({
          session: sessionController.getSession(),
          data,
          filename: getFileName(currentFileURL) || 'session.jsonl',
          showThinking: sessionState.showThinking,
          showTools: sessionState.showTools,
          baseUrl: currentFileURL,
        })
      } else {
        const jsonTxtPanel = mdContent.querySelector('.mdr-json-txt > [data-json-txt-panel]:not([hidden])')
        let content = mdContent
        if (jsonTxtPanel) {
          content = document.createElement('article')
          content.appendChild(jsonTxtPanel.cloneNode(true))
        } else {
          await queueMermaidRender(mdContent, resolveTheme(data))
        }
        await exportMarkdownHtml({
          content,
          data,
          filename: getFileName(currentFileURL) || 'document.md',
          baseUrl: currentFileURL,
        })
      }
    } finally {
      exportBtn.disabled = false
    }
  })

  const optionsBtn = document.createElement('button')
  optionsBtn.className = `${CN.BTN} md-reader__btn--options`
  optionsBtn.title = 'Options'
  optionsBtn.innerHTML = ICONS.settings
  optionsBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    optionsMenu.classList.toggle('opened')
  })

  const optionsMenu = document.createElement('div')
  optionsMenu.className = 'md-reader__options-menu'
  optionsMenu.addEventListener('click', (e) => e.stopPropagation())
  renderOptionsMenu()
  document.addEventListener('click', () => optionsMenu.classList.remove('opened'))

  btnWrap.appendChild(sideBtn)
  btnWrap.appendChild(themeBtn)
  btnWrap.appendChild(alignBtn)
  btnWrap.appendChild(displayBtn)
  btnWrap.appendChild(exportBtn)
  btnWrap.appendChild(optionsBtn)
  btnWrap.appendChild(optionsMenu)
  btnWrap.appendChild(rawBtn)
  btnWrap.appendChild(topBtn)

  // Mount
  BODY.appendChild(btnWrap)
  BODY.appendChild(mdBody)
  BODY.appendChild(mdSide)
  BODY.appendChild(toastWrap)
  initSideResize()

  // Scroll handler
  let sideHover = false
  let headEls: HTMLElement[] = []
  let sideLis: HTMLElement[] = []
  let targetIdx: number | null = null
  let reloading = false
  if (!queryFileURL) {
    renderCurrentDocument(currentRaw, currentFileURL, { preParsedSession: initialSession })
  }
  renderSide()

  mdSide.addEventListener('mouseenter', () => { sideHover = true })
  mdSide.addEventListener('mouseleave', () => { sideHover = false })

  function syncActiveTocItem(force = false): void {
    const scrollTop = document.documentElement.scrollTop
    for (let i = 0; i < headEls.length; i++) {
      let sectionTop = -20
      const next = headEls[i + 1]
      if (next) sectionTop += next.offsetTop
      const hit = sectionTop <= 0 || sectionTop > scrollTop
      if (hit && (targetIdx !== i || reloading || force)) {
        if (targetIdx !== null && sideLis[targetIdx]) {
          sideLis[targetIdx].classList.remove(CN.SIDE_ACTIVE)
        }
        const target = sideLis[i]
        targetIdx = i
        if (target) {
          target.classList.add(CN.SIDE_ACTIVE)
          if (!sideHover && !force) target.scrollIntoView?.({ block: 'nearest' })
        }
      }
      if (hit) break
    }
  }

  document.addEventListener('scroll', throttle(() => {
    const scrollTop = document.documentElement.scrollTop
    topBtn.style.display = scrollTop >= 640 ? '' : 'none'
    syncActiveTocItem()
  }, 100))

  document.addEventListener('keydown', (event) => {
    if (isEditableTarget(event.target)) return
    if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'b') return

    event.preventDefault()
    event.stopPropagation()
    if (isPhoneView()) {
      toggleSidebar()
      return
    }
    saveConfig('hiddenSide', getNextSidebarHiddenValue())
  }, true)

  // Dark mode media query
  darkMQL.addEventListener('change', () => {
    if (data.colorMode === 'auto') {
      setTheme(data)
      updateSplashTheme(data)
      renderCurrentDocument(currentRaw, currentFileURL, { preserveSessionState: true })
      renderToc()
      updateOptionsMenuState()
    }
  })

  // Window resize — reapply manual content width
  window.addEventListener('resize', throttle(() => {
    if (data.contentWidthMode === 'manual') applyContentWidth()
  }, 100))

  // Auto refresh
  let pollTimer: number | undefined
  if (data.refresh) {
    const poll = async () => {
      const requestId = openRequestId
      const previousRaw = currentRaw
      const res = documentLoading.hidden ? await readLocalText(currentFileURL, 'fetch') : undefined
      if (!data.refresh) return
      if (res !== undefined && requestId === openRequestId && previousRaw === currentRaw && currentRaw !== res) {
        const prevScrollX = window.scrollX
        const prevScrollY = window.scrollY

        if (currentSession && sessionController && isJsonlFileURL(currentFileURL)) {
          const prevState = sessionController.getState()
          const branchId = prevState.followingDefaultBranch ? undefined : prevState.branchId
          const parsed = parseJsonlSession(res, {
            filename: getFileName(currentFileURL),
            branchId,
          })
          if (parsed) {
            updateRaw(res)
            currentSession = parsed
            void backfillSessionTitle(currentFileURL, parsed, { refresh: true })
            sessionController.update(parsed)
            fillVisibleRaw()
            renderToc()
            window.scrollTo({ left: prevScrollX, top: prevScrollY })
          }
        } else {
          updateRaw(res)
          renderCurrentDocument(res, currentFileURL, { preserveSessionState: true })
          fillVisibleRaw()
          renderToc()
          if (currentSession) {
            void backfillSessionTitle(currentFileURL, currentSession, { refresh: true })
            window.scrollTo({ left: prevScrollX, top: prevScrollY })
          }
        }
      }
      if (data.refresh) {
        pollTimer = window.setTimeout(poll, 500)
      }
    }
    void poll()
  }

  // Messages
  chrome.runtime.onMessage.addListener((msg: { action: string; data?: { key: string; value: unknown } }) => {
    const { action, data: msgData } = msg
    if (!msgData) return
    const key = msgData.key as keyof StorageData
    const value = msgData.value
    ;(data as Record<string, unknown>)[key] = value

    switch (action) {
      case 'reload': window.location.reload(); break
      case 'updateMdPlugins': reloading = true; renderCurrentDocument(currentRaw, currentFileURL, { preserveSessionState: true }); renderToc(); reloading = false; break
      case 'updatePageTheme':
      case 'updateColorMode':
      case 'updateLightTheme':
      case 'updateDarkTheme': {
        const prev = HTML.getAttribute(ROOT_THEME_ATTR)
        setTheme(data)
        const next = resolveTheme(data)
        if (data.mdPlugins?.includes('Mermaid') && prev !== next) {
          renderCurrentDocument(currentRaw, currentFileURL, { preserveSessionState: true })
          renderToc()
        }
        updateOptionsMenuState()
        updateQuickButtons()
        break
      }
      case 'updateFileTreeOptions': if (fileTreeRootURL) renderFileTree(fileTreeRootURL); updateOptionsMenuState(); break
      case 'updateClickableTodoList': updateOptionsMenuState(); applyClickableTodoClass(); break
      case 'updateCodeTheme': renderCurrentDocument(currentRaw, currentFileURL, { preserveSessionState: true }); renderToc(); break
      case 'updateFontSize':
        setContentFontSize(value as FontSize)
        updateOptionsMenuState()
        break
      case 'toggleRefresh': clearTimeout(pollTimer); if (value) window.location.reload(); break
      case 'toggleCentered': data.centered = !!value; animateCenterToggle(!!value); updateQuickButtons(); break
      case 'updateContentWidthMode':
      case 'updateContentWidthPercent': applyContentWidth(); updateOptionsMenuState(); break
      case 'updateDisplayMode': applyDisplayMode(); break
      case 'toggleSide': toggleSidebar(); break
    }
  })

  // Favicon + meta
  const meta = document.createElement('meta')
  meta.name = 'referrer'
  meta.content = 'no-referrer'
  HEAD.appendChild(meta)

  // Set tab favicon to the extension logo
  const existingIcon = HEAD.querySelector('link[rel~="icon"]')
  if (!existingIcon) {
    const icon = document.createElement('link')
    icon.rel = 'icon'
    icon.type = 'image/png'
    icon.href = chrome.runtime.getURL('assets/logo-stroke.png')
    HEAD.appendChild(icon)
  } else {
    existingIcon.setAttribute('href', chrome.runtime.getURL('assets/logo-stroke.png'))
  }
  BODY.classList.add('md-reader')
  applyDisplayMode()
  window.__mdReaderSplash?.remove()
  if (queryFileURL) {
    await openMarkdownFile(queryFileURL, { updateHistory: false })
  } else {
    // Direct file open — check authorization
    syncTodoAuthState()
  }

  function renderCurrentDocument(
    raw: string,
    fileUrl: string,
    opts?: { preserveSessionState?: boolean; preParsedSession?: Session | null },
  ): void {
    const prevState = opts?.preserveSessionState ? sessionController?.getState() : undefined
    sessionController?.destroy()
    sessionController = null
    if (!opts?.preserveSessionState) setRawView(false)

    if (isJsonlFileURL(fileUrl)) {
      if (data.enableJsonlViewer !== false) {
        const parsed =
          opts?.preParsedSession !== undefined
            ? opts.preParsedSession
            : parseJsonlSession(raw, {
                filename: getFileName(fileUrl),
                branchId: prevState?.followingDefaultBranch ? undefined : prevState?.branchId,
              })

        if (parsed) {
          currentSession = parsed
          if (!opts?.preserveSessionState) void backfillSessionTitle(fileUrl, parsed)
          resetMermaidBlocks()
          const sessionMdRender = createMarkdownRenderer({
            config: { html: false },
            plugins: data.mdPlugins,
            theme: resolveTheme(data),
          })
          sessionController = mountSessionView({
            container: mdContent,
            session: parsed,
            initialState: prevState,
            renderMarkdown: sessionMdRender,
            highlightCode,
            onBeforeRender: () => {
              resetMermaidBlocks()
            },
            onReparseBranch: (branchId) =>
              parseJsonlSession(currentRaw, {
                filename: getFileName(currentFileURL),
                branchId,
              }),
            onOpenSiblingFile: openSiblingFile,
            onTurnsRendered: () => {
              refreshSessionHeadEls()
              void queueMermaidRender(mdContent, resolveTheme(data))
            },
            onAfterRender: () => {
              currentSession = sessionController?.getSession() ?? currentSession
              renderToc()
              void queueMermaidRender(mdContent, resolveTheme(data))
            },
          })
          void queueMermaidRender(mdContent, resolveTheme(data))
          return
        }
      }

      // Sidebar switch to unrecognized .jsonl or when JSONL viewer is disabled: show raw cleanly
      currentSession = null
      mdContent.innerHTML = ''
      setRawView(true)
      showToast(
        data.enableJsonlViewer === false
          ? 'JSONL Session Viewer is disabled — displaying raw file'
          : 'Unrecognized JSONL format — displaying raw file',
        'info',
      )
      return
    }

    currentSession = null
    if (/\.txt$/i.test(getFileName(fileUrl))) {
      const jsonTxt = tryRenderJsonTxt(raw, { highlightCode })
      if (jsonTxt) {
        resetMermaidBlocks()
        mdContent.innerHTML = jsonTxt.html
        return
      }
    }
    mdContent.innerHTML = mdRender(raw, {
      theme: resolveTheme(data),
      plugins: data.mdPlugins,
    })
    void queueMermaidRender(mdContent, resolveTheme(data))
  }

  async function openSiblingFile(filename: string): Promise<void> {
    let siblingUrl: string
    try {
      siblingUrl = new URL(filename, currentFileURL).href
    } catch {
      showToast(`Invalid sibling file: ${filename}`, 'error')
      return
    }
    await openMarkdownFile(siblingUrl, { sibling: true })
  }

  // --- Checkbox toggle logic (DOM-direct, no re-render) ---
  const NEXT_STATE: Record<string, string> = {
    unchecked: 'checked',
    checked: 'important',
    important: 'deleted',
    deleted: 'unchecked',
  }
  const STATE_TO_MARKER: Record<string, string> = {
    unchecked: '[ ]',
    checked: '[x]',
    deleted: '[-]',
    important: '[!]',
  }
  const CBX_ICONS: Record<string, string> = CHECKBOX_ICONS

  function applyClickableTodoClass(): void {
    mdContent.classList.toggle('mdr-clickable-todo', !!data.clickableTodoList && !currentSession)
  }

  function syncTodoAuthState(): void {
    const isLocal = currentFileURL?.startsWith('file://') ?? false
    if (!isLocal) {
      data.clickableTodoList = false
    }
    // For file:// URLs, always respect the storage value.
    // Permission is checked lazily when the user actually clicks a checkbox.
    applyClickableTodoClass()
    updateOptionsMenuState()
  }

  function handleCheckboxClick(cbxEl: HTMLElement): void {
    if (!data.clickableTodoList || currentSession) return
    const cur = cbxEl.getAttribute('data-mdr-cbx')
    if (!cur) return
    const next = NEXT_STATE[cur] || 'checked'

    // 1. Update the checkbox icon DOM directly
    cbxEl.className = `mdr-cbx mdr-cbx--${next}`
    cbxEl.setAttribute('data-mdr-cbx', next)
    cbxEl.setAttribute('aria-checked', next === 'unchecked' ? 'false' : 'true')
    cbxEl.innerHTML = CBX_ICONS[next]

    // 2. Update the scope span
    const inlineParent = cbxEl.parentElement
    if (inlineParent) {
      const scopeSpan = inlineParent.querySelector(':scope > .mdr-cbx-scope')
      if (scopeSpan) {
        scopeSpan.className = `mdr-cbx-scope mdr-cbx-scope--${next}`
      }
    }

    // 3. Update currentRaw — find the nth checkbox marker
    const listItem = cbxEl.closest('li')
    if (!listItem) return
    const list = listItem.parentElement
    if (!list) return
    const siblings = Array.from(list.children).filter(c => c.tagName === 'LI')
    const itemIndex = siblings.indexOf(listItem)
    if (itemIndex < 0) return

    const taskItemRegex = /^(\s*(-|\*|\d+\.)\s*)\[([ xX\-!])](?=\s)/gm
    let match: RegExpExecArray | null
    let targetMatch: RegExpExecArray | null = null
    let count = 0
    while ((match = taskItemRegex.exec(currentRaw)) !== null) {
      if (count === itemIndex) { targetMatch = match; break }
      count++
    }
    if (!targetMatch) return

    const markerPos = targetMatch.index + targetMatch[1].length
    const nextMarker = STATE_TO_MARKER[next]
    updateRaw(currentRaw.substring(0, markerPos) + nextMarker + currentRaw.substring(markerPos + 3))

    // 4. Silent write-back
    void writeMarkdownFile(currentFileURL, currentRaw)
  }

  // --- Directory-level file write via File System Access API ---
  const IDB_NAME = 'md-reader'
  const IDB_VERSION = 1
  const IDB_STORE = 'handles'
  const IDB_DIR_KEY = 'lastDirectory'

  function openIDB(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE)
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
  }

  async function persistDirHandle(dir: FileSystemDirectoryHandle): Promise<void> {
    const db = await openIDB()
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite')
      tx.objectStore(IDB_STORE).put(dir, IDB_DIR_KEY)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  }

  async function loadDirHandle(): Promise<FileSystemDirectoryHandle | null> {
    const db = await openIDB()
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly')
      const r = tx.objectStore(IDB_STORE).get(IDB_DIR_KEY)
      r.onsuccess = () => resolve(r.result ?? null)
      r.onerror = () => reject(r.error)
    })
  }

  let cachedDirHandle: FileSystemDirectoryHandle | null = null

  async function checkFolderAuthorization(url: string): Promise<boolean> {
    if (!url.startsWith('file://')) return false
    try {
      let dir = cachedDirHandle ?? await loadDirHandle()
      if (!dir) return false
      const perm = await (dir as any).queryPermission({ mode: 'readwrite' })
      if (perm !== 'granted') return false
      // Verify the file exists under this directory
      const filePath = decodeURIComponent(new URL(url).pathname)
      const fh = await navigateToFile(dir, filePath)
      return !!fh
    } catch {
      return false
    }
  }

  async function authorizeTodoFolder(currentUrl: string): Promise<boolean> {
    if (!('showDirectoryPicker' in window)) {
      showToast('File System Access API not supported in this browser', 'error')
      return false
    }
    // First check if already authorized
    const already = await checkFolderAuthorization(currentUrl)
    if (already) return true
    // Not authorized — show picker
    try {
      const dir = await (window as any).showDirectoryPicker({ mode: 'readwrite' })
      cachedDirHandle = dir
      await persistDirHandle(dir)
      // Verify the current file is in this directory
      const filePath = decodeURIComponent(new URL(currentUrl).pathname)
      const fh = await navigateToFile(dir, filePath)
      if (!fh) {
        showToast('Current file not found in the selected folder. Please try again.', 'error')
        return false
      }
      showToast('Folder authorized successfully', 'info')
      return true
    } catch (err: any) {
      if (err?.name === 'AbortError') return false
      showToast(`Authorization failed: ${err?.message || err}`, 'error')
      return false
    }
  }

  async function navigateToFile(dir: FileSystemDirectoryHandle, absolutePath: string): Promise<FileSystemFileHandle | null> {
    const parts = absolutePath.split('/').filter(Boolean)
    const fileName = parts[parts.length - 1]
    // Try progressively shorter prefixes: the file may be nested or directly in dir
    for (let skip = 0; skip <= parts.length - 1; skip++) {
      try {
        let current: FileSystemDirectoryHandle = dir
        for (let i = skip; i < parts.length - 1; i++) {
          current = await current.getDirectoryHandle(parts[i])
        }
        return await current.getFileHandle(fileName)
      } catch {
        continue
      }
    }
    return null
  }

  async function resolveFileHandle(url: string): Promise<FileSystemFileHandle | null> {
    if (!('showDirectoryPicker' in window)) {
      showToast('Save failed: browser does not support File System Access API', 'error')
      return null
    }

    const filePath = decodeURIComponent(new URL(url).pathname)
    const fileName = filePath.split('/').pop()!

    // 1. Try cached / persisted directory handle
    let dir = cachedDirHandle ?? await loadDirHandle()
    if (dir) {
      try {
        const perm = await (dir as any).queryPermission({ mode: 'readwrite' })
        if (perm === 'granted') {
          const fh = await navigateToFile(dir, filePath)
          if (fh) { cachedDirHandle = dir; return fh }
        }
      } catch { /* expired or revoked */ }
    }

    // 2. Ask user to pick the containing folder
    try {
      dir = await (window as any).showDirectoryPicker({ mode: 'readwrite' })
    } catch (err: any) {
      if (err?.name === 'AbortError') return null
      showToast(`Save failed: ${err?.message || err}`, 'error')
      return null
    }

    const fh = await navigateToFile(dir!, filePath)
    if (!fh) {
      showToast(`File "${fileName}" not found in the selected folder. Please pick the folder that contains it.`, 'error')
      return null
    }

    cachedDirHandle = dir!
    await persistDirHandle(dir!)
    return fh
  }

  async function writeMarkdownFile(url: string, content: string): Promise<void> {
    if (!url.startsWith('file://')) {
      showToast('Save failed: remote files cannot be written back', 'error')
      return
    }
    try {
      const handle = await resolveFileHandle(url)
      if (!handle) return
      const writable = await handle.createWritable()
      await writable.write(content)
      await writable.close()
    } catch (err: any) {
      if (err?.name === 'AbortError') return
      const msg = err?.message || String(err)
      showToast(`Save failed: ${msg}. Try refreshing the page.`, 'error')
    }
  }

  function updateRaw(raw: string): void {
    currentRaw = raw
    rawDirty = true
    rawContent.replaceChildren()
  }

  function setRawView(showRaw: boolean): void {
    rawContent.hidden = !showRaw
    mdContent.hidden = showRaw
    rawBtn.setAttribute('aria-pressed', String(showRaw))
    if (showRaw) fillVisibleRaw()
  }

  function fillVisibleRaw(): void {
    if (rawContent.hidden || !rawDirty) return
    rawContent.textContent = currentRaw
    rawDirty = false
  }

  function renderSide(): void {
    renderToc()
    sideControls.append(sideSwitch, searchWrap, fileTools)
    if (fileTreeRootURL) sideScroll.appendChild(fileTree)
    sideScroll.appendChild(tocTree)
    mdSide.append(sideControls, sideScroll, sideResizeHandle)
    updateSideMode(sideMode)
  }

  function refreshSessionHeadEls(): void {
    sideLis.forEach((li) => li.classList.remove(CN.SIDE_ACTIVE))
    headEls = Array.from(mdContent.querySelectorAll<HTMLElement>('.mdr-jsonl-turn[data-turn-index]'))
    sideLis = Array.from(tocList.querySelectorAll<HTMLElement>('.md-reader__toc-item'))
    sideLis.forEach((li) => li.classList.remove(CN.SIDE_ACTIVE))
    targetIdx = null
    syncActiveTocItem(true)
  }

  function renderToc(): void {
    tocList.innerHTML = ''
    if (currentSession) {
      currentSession.turns.forEach((turn) => {
        const li = document.createElement('li')
        li.className = 'md-reader__toc-item md-reader__side-h2 md-reader__side-turn'
        li.dataset.turnIndex = String(turn.index)

        const row = document.createElement('div')
        row.className = 'md-reader__toc-row'

        const toggle = document.createElement('button')
        toggle.type = 'button'
        toggle.className = 'md-reader__toc-toggle'
        toggle.disabled = true

        const link = document.createElement('a')
        link.href = `#${turn.id}`
        link.title = `Turn ${turn.index}: ${turn.summary}`
        const numSpan = document.createElement('span')
        numSpan.className = 'mdr-toc-turn-num'
        numSpan.textContent = `#${turn.index}`
        link.append(numSpan, document.createTextNode(turn.summary))
        link.addEventListener('click', (e) => {
          e.preventDefault()
          const target = sessionController?.ensureTurnRendered(turn.index)
          refreshSessionHeadEls()
          if (target) {
            const idx = headEls.indexOf(target)
            if (idx >= 0 && sideLis[idx]) {
              if (targetIdx !== null && sideLis[targetIdx]) {
                sideLis[targetIdx].classList.remove(CN.SIDE_ACTIVE)
              }
              targetIdx = idx
              sideLis[idx].classList.add(CN.SIDE_ACTIVE)
            }
            target.scrollIntoView({ behavior: 'smooth', block: 'start' })
          }
        })

        row.append(toggle, link)
        li.appendChild(row)
        tocList.appendChild(li)
      })
      refreshSessionHeadEls()
      const activeTocQuery = searchInput.value.trim().toLowerCase()
      if (sideMode === 'toc' && activeTocQuery) {
        filterToc(activeTocQuery)
      }
      return
    }

    buildTocTree(mdContent).forEach((item) => tocList.appendChild(item.li))
    headEls = Array.from(mdContent.querySelectorAll<HTMLElement>(HEADERS))
    sideLis = Array.from(tocList.querySelectorAll<HTMLElement>('.md-reader__toc-item'))
    targetIdx = null
    if (sideMode === 'toc') filterToc(searchInput.value.trim().toLowerCase())
  }

  function initSideResize(): void {
    let startX = 0
    let startWidth = 0

    const onMove = (event: PointerEvent) => {
      setSidebarWidth(startWidth + event.clientX - startX)
    }
    const onEnd = () => {
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', onEnd)
      BODY.classList.remove('md-reader--resizing-side')
      const width = Math.round(mdSide.getBoundingClientRect().width)
      chrome.runtime.sendMessage({
        action: 'storage',
        data: { key: SIDE_WIDTH_STORAGE_KEY, value: width },
      })
    }

    sideResizeHandle.addEventListener('pointerdown', (event) => {
      if (window.innerWidth <= 960) return
      startX = event.clientX
      startWidth = mdSide.getBoundingClientRect().width
      BODY.classList.add('md-reader--resizing-side')
      document.addEventListener('pointermove', onMove)
      document.addEventListener('pointerup', onEnd, { once: true })
      event.preventDefault()
    })
  }

  function renderSideSwitch(): void {
    const switcher = document.createElement('div')
    switcher.className = 'md-reader__side-switch-control'
    switcher.append(
      createSideSwitchButton('files', 'Files'),
      createSideSwitchButton('toc', 'TOC'),
    )

    const searchBtn = document.createElement('button')
    searchBtn.type = 'button'
    searchBtn.className = 'md-reader__side-search-btn'
    searchBtn.title = 'Filter'
    searchBtn.setAttribute('aria-expanded', 'false')
    searchBtn.innerHTML = ICONS.search

    searchInput.type = 'text'
    searchInput.className = 'md-reader__side-search-input'
    searchInput.placeholder = 'Filter...'
    searchInput.setAttribute('aria-label', 'Filter sidebar')
    searchWrap.appendChild(searchInput)

    searchBtn.addEventListener('click', () => {
      const opening = !searchWrap.classList.contains('open')
      searchWrap.classList.toggle('open', opening)
      searchBtn.classList.toggle('active', opening)
      searchBtn.setAttribute('aria-expanded', String(opening))
      if (opening) {
        searchInput.focus()
      } else {
        searchInput.value = ''
        applyFilter('')
      }
    })

    searchInput.addEventListener('input', () => {
      applyFilter(searchInput.value.trim())
    })

    sideSwitch.append(switcher, searchBtn)
  }

  function applyFilter(query: string): void {
    const q = query.toLowerCase()
    if (sideMode === 'files') {
      filterFileTree(q)
    } else {
      filterToc(q)
    }
  }

  async function filterFileTree(q: string): Promise<void> {
    fileTreeQuery = q
    rootFileTree.hidden = starredOnly
    filterStarredFiles()
    if (starredOnly) return
    if (!q) {
      rootFileTree.querySelectorAll<HTMLElement>('.md-reader__file-tree-item').forEach((item) => item.hidden = false)
      rootFileTree.querySelectorAll<HTMLElement>('.md-reader__file-tree-list').forEach(syncDateSectionHeaders)
      return
    }
    const list = rootFileTree.querySelector<HTMLElement>(':scope > .md-reader__file-tree-list')
    if (!list) return
    await loadAllDirs(list)
    if (q !== fileTreeQuery || starredOnly || !rootFileTree.contains(list)) return
    list.querySelectorAll<HTMLElement>('.md-reader__file-tree-item').forEach((item) => filterFileTreeItem(item, q))
    rootFileTree.querySelectorAll<HTMLElement>('.md-reader__file-tree-list').forEach(syncDateSectionHeaders)
  }

  function filterFileTreeItem(item: HTMLElement, query: string): void {
    const matches = matchesFileTreeQuery(item, query)
    if (!item.dataset.dirUrl) {
      item.hidden = !matches
      return
    }
    const hasMatchingFile = Array.from(item.querySelectorAll<HTMLElement>('.md-reader__file-tree-item--file'))
      .some((child) => matchesFileTreeQuery(child, query))
    item.hidden = !matches && !hasMatchingFile
    if (hasMatchingFile) setDirectoryExpanded(item, true)
  }

  function matchesFileTreeQuery(item: HTMLElement, query: string): boolean {
    const label = item.querySelector(':scope > button .md-reader__file-tree-name, :scope > .md-reader__file-tree-row .md-reader__file-tree-name')
    return (label?.textContent ?? '').toLowerCase().includes(query)
      || (item.dataset.fileName ?? '').toLowerCase().includes(query)
  }

  async function loadAllDirs(list: HTMLElement): Promise<void> {
    await directoryLoads.get(list)
    const directories = list.querySelectorAll<HTMLElement>(':scope > [data-dir-url]')
    await Promise.all(Array.from(directories, async (item) => {
      const childList = item.querySelector<HTMLElement>(':scope > .md-reader__file-tree-list')
      if (!childList) return
      if (!directoryLoads.has(childList)) setDirectoryExpanded(item, true)
      await loadFileTreeDirectory(item.dataset.dirUrl!, childList)
      await loadAllDirs(childList)
    }))
  }

  function setDirectoryExpanded(item: HTMLElement, expanded: boolean): void {
    item.classList.toggle('expanded', expanded)
    item.querySelector('button')!.setAttribute('aria-expanded', String(expanded))
    item.querySelector('ul')!.hidden = !expanded
  }

  function filterToc(q: string): void {
    const items = tocList.querySelectorAll<HTMLElement>('.md-reader__toc-item')
    if (!q) {
      items.forEach((item) => item.style.display = '')
      return
    }
    items.forEach((item) => {
      const linkEl = item.querySelector<HTMLElement>(':scope > .md-reader__toc-row a')
      const text = linkEl?.textContent?.toLowerCase() ?? ''
      const hasMatchingChild = Array.from(item.querySelectorAll<HTMLElement>(':scope .md-reader__toc-item'))
        .some((child) => {
          const childLink = child.querySelector<HTMLElement>(':scope > .md-reader__toc-row a')
          return (childLink?.textContent?.toLowerCase() ?? '').includes(q)
        })
      item.style.display = (text.includes(q) || hasMatchingChild) ? '' : 'none'
      if (hasMatchingChild) {
        item.classList.add('expanded')
        const childList = item.querySelector<HTMLElement>(':scope > .md-reader__toc-children')
        if (childList) childList.style.display = ''
      }
    })
  }

  function createSideSwitchButton(mode: 'files' | 'toc', label: string): HTMLButtonElement {
    const button = document.createElement('button')
    button.type = 'button'
    button.dataset.mode = mode
    button.textContent = label
    button.disabled = mode === 'files' && !fileTreeRootURL
    button.addEventListener('click', () => updateSideMode(mode))
    return button
  }

  function updateSideMode(mode: 'files' | 'toc'): void {
    sideMode = mode === 'files' && !fileTreeRootURL ? 'toc' : mode
    fileTools.hidden = sideMode !== 'files'
    fileTree.classList.toggle('active', sideMode === 'files')
    tocTree.classList.toggle('active', sideMode === 'toc')
    sideSwitch.querySelectorAll<HTMLButtonElement>('button').forEach((button) => {
      if (!button.dataset.mode) return
      const active = button.dataset.mode === sideMode
      button.classList.toggle('active', active)
      button.setAttribute('aria-pressed', String(active))
    })
    applyFilter(searchInput.value.trim())
  }

  function updateSortButton(): void {
    sortButton.textContent = fileTreeSort === 'mtime' ? 'Newest first' : 'Name A–Z'
    sortButton.title = `Sort by ${fileTreeSort === 'mtime' ? 'name' : 'latest modification'}`
  }

  function syncDateSectionHeaders(list: HTMLElement): void {
    const visibleGroups = new Set<string>()
    list.querySelectorAll<HTMLElement>(':scope > .md-reader__file-tree-item--file[data-date-group]').forEach((item) => {
      if (!item.hidden && item.dataset.dateGroup) visibleGroups.add(item.dataset.dateGroup)
    })
    list.querySelectorAll<HTMLElement>(':scope > .md-reader__file-tree-date-header').forEach((header) => {
      header.hidden = !header.dataset.dateGroup || !visibleGroups.has(header.dataset.dateGroup)
    })
  }

  function updateFileRowTime(row: HTMLElement, entry: FileTreeEntry, mode: FileTreeSort = fileTreeSort): void {
    const timeEl = row.querySelector<HTMLElement>('.md-reader__file-tree-time')
    if (!timeEl) return
    const ts = getEntryDisplayTimestampMs(entry, mode)
    timeEl.textContent = ts !== undefined ? formatEntryTime(ts) : ''
  }

  function layoutDirectoryList(list: HTMLElement, rows: Map<FileTreeEntry, HTMLElement>, mode: FileTreeSort): void {
    const sorted = sortFileTreeEntries([...rows.keys()], mode)
    const groupByDate = shouldGroupFileTreeByDate(sorted, mode)
    const now = new Date()
    const fragment = document.createDocumentFragment()
    let currentGroupKey: string | undefined

    for (const entry of sorted) {
      const row = rows.get(entry)
      if (!row) continue
      if (entry.type === 'file') {
        updateFileRowTime(row, entry, mode)
        if (groupByDate) {
          const ts = getEntryDisplayTimestampMs(entry, mode)
          const groupKey = ts !== undefined ? formatDateGroupKey(ts) : 'undated'
          if (groupKey !== currentGroupKey) {
            currentGroupKey = groupKey
            const header = document.createElement('li')
            header.className = 'md-reader__file-tree-date-header'
            header.dataset.dateGroup = groupKey
            header.setAttribute('role', 'presentation')
            header.textContent = ts !== undefined ? formatDateSectionLabel(ts, now) : 'Other'
            fragment.append(header)
          }
          row.dataset.dateGroup = groupKey
        } else {
          delete row.dataset.dateGroup
        }
      }
      fragment.append(row)
    }

    list.replaceChildren(fragment)
    syncDateSectionHeaders(list)
  }

  function applyFileTreeSort(mode: FileTreeSort): void {
    fileTreeSort = mode
    updateSortButton()
    fileTree.querySelectorAll<HTMLElement>('.md-reader__file-tree-list').forEach((list) => {
      const rows = directoryRows.get(list)
      if (!rows) return
      layoutDirectoryList(list, rows, mode)
    })
    starredList.querySelectorAll<HTMLElement>('.md-reader__file-tree-item--file[data-file-url]').forEach((row) => {
      const url = row.dataset.fileUrl
      if (url) updateFileRowTime(row, sessionFile(url), mode)
    })
  }

  function renderFileTree(rootURL: string): void {
    cancelTitleScans()
    rootFileTree.replaceChildren()
    listedFiles.clear()
    sessionRows.clear()
    renderStarredFiles()
    const title = document.createElement('div')
    title.className = 'md-reader__file-tree-title md-reader__file-tree-title--clickable'
    title.textContent = getFileName(rootURL) || 'Files'
    title.title = 'Click to expand all / collapse to first layer'
    const list = document.createElement('ul')
    list.className = 'md-reader__file-tree-list'
    let allExpanded = false
    title.addEventListener('click', async () => {
      allExpanded = !allExpanded
      if (allExpanded) await loadAllDirs(list)
      list.querySelectorAll<HTMLElement>('[data-dir-url]').forEach((item) => setDirectoryExpanded(item, allExpanded))
    })

    rootFileTree.append(title, list)
    void (async () => {
      await loadFileTreeDirectory(rootURL, list)
      if (rootFileTree.contains(list) && fileTreeQuery) await filterFileTree(fileTreeQuery)
    })()
  }

  function loadFileTreeDirectory(directoryURL: string, list: HTMLElement): Promise<void> {
    let request = directoryLoads.get(list)
    if (!request) {
      request = populateFileTreeDirectory(directoryURL, list)
      directoryLoads.set(list, request)
    }
    return request
  }

  function readDirectoryEntries(directoryURL: string): Promise<FileTreeEntry[] | undefined> {
    const pending = directoryReads.get(directoryURL)
    if (pending) return pending
    const request = (async () => {
      try {
        const html = await readLocalDirectoryHtml(directoryURL)
        return html ? parseDirectoryListing(html, directoryURL) : undefined
      } finally {
        directoryReads.delete(directoryURL)
      }
    })()
    directoryReads.set(directoryURL, request)
    return request
  }

  async function readSessionDirectoryMetadata(directoryURL: string): Promise<FileTreeEntry[] | undefined> {
    const pending = directoryReads.get(directoryURL)
    if (pending) return await pending
    const html = await readLocalText(directoryURL, 'readFile', { skipSwFallback: true })
    return html ? parseDirectoryListing(html, directoryURL) : undefined
  }

  async function populateFileTreeDirectory(directoryURL: string, list: HTMLElement): Promise<void> {
    list.textContent = 'Loading...'
    const listing = await readDirectoryEntries(directoryURL)
    if (!rootFileTree.contains(list)) return
    if (!listing) {
      list.textContent = 'Unable to load files'
      directoryLoads.delete(list)
      return
    }

    const entries = listing.filter(
      (entry) => !data.hideDotFiles || !isDotEntry(entry),
    )
    list.innerHTML = ''
    if (!entries.length) {
      list.textContent = 'No markdown files'
      return
    }

    const rows = new Map<FileTreeEntry, HTMLElement>()
    const cachedFiles: FileTreeEntry[] = []
    for (const entry of sortFileTreeEntries(entries, fileTreeSort)) {
      const url = normalizeFileURL(entry.url)
      if (entry.type === 'file') listedFiles.set(url, entry)
      const row = renderFileTreeEntry(entry)
      rows.set(entry, row)
      if (entry.type === 'file') {
        if (isJsonlFileURL(url)) {
          if (getCachedSessionTitle(sessionTitleCache, entry)) cachedFiles.push(entry)
          if (starredSessionRows.has(url)) refreshSessionTitleRows(url)
        } else if (starredFiles[url]) {
          const pinnedRow = starredList.querySelector<HTMLElement>(`[data-file-url="${CSS.escape(url)}"]`)
          const pinnedLink = pinnedRow?.querySelector<HTMLAnchorElement>('a')
          if (pinnedLink) pinnedLink.title = fileTreeTooltip(entry, true)
          if (pinnedRow) updateFileRowTime(pinnedRow, entry)
        }
      }
    }
    directoryRows.set(list, rows)
    layoutDirectoryList(list, rows, fileTreeSort)
    if (cachedFiles.length) void sidebarStore.touchSessionTitles(cachedFiles).catch(() => {})
  }

  function renderFileTreeEntry(entry: FileTreeEntry): HTMLElement {
    if (entry.type === 'file') return renderFileTreeFile(entry)
    const item = document.createElement('li')
    item.className = 'md-reader__file-tree-item md-reader__file-tree-item--directory'
    item.dataset.dirUrl = entry.url
    const button = document.createElement('button')
    const childList = document.createElement('ul')
    childList.className = 'md-reader__file-tree-list'
    childList.hidden = true
    button.type = 'button'
    button.innerHTML = '<span class="md-reader__file-tree-caret">▸</span><span class="md-reader__file-tree-icon">□</span><span class="md-reader__file-tree-name"></span>'
    button.querySelector('.md-reader__file-tree-name')!.textContent = entry.name
    item.append(button, childList)
    const containsCurrentFile = isFileInDirectory(currentFileURL, entry.url)
    setDirectoryExpanded(item, containsCurrentFile)
    if (containsCurrentFile) void loadFileTreeDirectory(entry.url, childList)
    button.addEventListener('click', () => {
      const expanded = childList.hidden
      setDirectoryExpanded(item, expanded)
      if (expanded) void loadFileTreeDirectory(entry.url, childList)
    })
    return item
  }

  function fileTreeTooltip(entry: FileTreeEntry, showDirectory: boolean): string {
    return [entry.name, entry.sizeText, entry.mtimeText, showDirectory ? getParentDirectoryURL(entry.url) : undefined]
      .filter(Boolean)
      .join('\n')
  }

  function sessionFile(url: string): FileTreeEntry {
    return listedFiles.get(url) ?? { url, name: starredFiles[url]?.name ?? getFileName(url), type: 'file' }
  }

  function cachedTitleForRow(file: FileTreeEntry): SessionTitleCacheEntry | undefined {
    const url = normalizeFileURL(file.url)
    // 跨目录星标在目录尚未加载时只能沿用最近一次读取的版本。
    return listedFiles.has(url) ? getCachedSessionTitle(sessionTitleCache, file) : sessionTitleCache[url]
  }

  function renderSessionTitleRow(row: HTMLElement, file: FileTreeEntry, pinned: boolean): void {
    const cached = cachedTitleForRow(file)
    const title = cached?.title || (pinned ? starredFiles[normalizeFileURL(file.url)]?.title : undefined)
    const link = row.querySelector('a')!
    link.title = [title, fileTreeTooltip(file, pinned)].filter(Boolean).join('\n')
    link.querySelector('.md-reader__file-tree-name')!.textContent = title || file.name
    updateFileRowTime(row, file)
    unobserveTitleRow(row)
    if (!cached && !pageHidden && isLocalFileUrl(file.url)) titleObserver?.observe(row)
  }

  function refreshSessionTitleRows(url: string): void {
    const file = sessionFile(url)
    const row = sessionRows.get(url)
    const pinned = starredSessionRows.get(url)
    if (row) {
      renderSessionTitleRow(row, file, false)
      if (fileTreeQuery && !starredOnly) {
        const wasHidden = row.hidden
        filterFileTreeItem(row, fileTreeQuery)
        if (row.hidden !== wasHidden) {
          const parentList = row.parentElement
          if (parentList?.classList.contains('md-reader__file-tree-list')) syncDateSectionHeaders(parentList)
          for (let dir = row.parentElement?.closest<HTMLElement>('[data-dir-url]'); dir; dir = dir.parentElement?.closest<HTMLElement>('[data-dir-url]')) {
            filterFileTreeItem(dir, fileTreeQuery)
          }
        }
      }
    }
    if (pinned) {
      renderSessionTitleRow(pinned, file, true)
      if (fileTreeQuery && pinned.hidden === matchesFileTreeQuery(pinned, fileTreeQuery)) filterStarredFiles()
    }
  }

  function unobserveTitleRow(row: HTMLElement): void {
    titleObserver?.unobserve(row)
    pendingTitleRows.delete(row)
  }

  function cancelTitleScans(): void {
    titleScanGeneration++
    titleObserver?.disconnect()
    titleObserver?.takeRecords()
    pendingTitleRows.clear()
  }

  function runTitleScans(): void {
    if (pageHidden || document.hidden || sideMode !== 'files') return
    const sidebarOpen = isCompactLayout()
      ? BODY.classList.contains(CN.SIDE_EXPANDED)
      : !BODY.classList.contains(CN.SIDE_COLLAPSED)
    if (!sidebarOpen) return

    for (const row of pendingTitleRows) {
      if (activeTitleScans.size >= SESSION_TITLE_SCAN_CONCURRENCY) break
      const url = row.dataset.fileUrl!
      if (activeTitleScans.has(url)) continue
      pendingTitleRows.delete(row)
      if (!isLocalFileUrl(url) || !row.isConnected || row.closest('[hidden], details:not([open])')) continue
      const file = sessionFile(url)
      if (cachedTitleForRow(file)) continue
      const duplicate = row === sessionRows.get(url) ? starredSessionRows.get(url) : sessionRows.get(url)
      if (duplicate) pendingTitleRows.delete(duplicate)
      activeTitleScans.add(url)
      void scanSessionTitle(url, file, titleScanGeneration)
    }
  }

  async function scanSessionTitle(url: string, file: FileTreeEntry, generation: number): Promise<void> {
    try {
      const fullRead = file.sizeBytes !== undefined && file.sizeBytes <= SESSION_TITLE_FULL_READ_LIMIT
      const head = fullRead ? undefined : await readLocalHead(url)
      const text = fullRead
        ? await readLocalText(url, 'readFile', { skipSwFallback: true })
        : head?.text
      if (text === undefined || generation !== titleScanGeneration) return
      const latest = sessionFile(url)
      if (!hasSameFileVersion(file, latest) || cachedTitleForRow(latest)) return
      // 空标题标记已读取但未识别的版本。读取失败则保留再次探测的机会。
      const title = extractSessionTitleFromChunk(text, { isPartial: head?.truncated }) ?? { title: '', source: 'first-user' }
      void persistSessionTitle(url, file, title)
    } finally {
      activeTitleScans.delete(url)
      runTitleScans()
    }
  }

  async function persistSessionTitle(url: string, file: SessionFile, title: SessionTitle): Promise<void> {
    const value = resolveSessionTitle(sessionTitleCache, file, title)
    const star = starredFiles[url]
    if (sessionTitleCache[url] !== value) {
      sessionTitleCache[url] = value
      refreshSessionTitleRows(url)
    } else if (!failedTitleWrites.has(value) && !(star && value.title && star.title !== value.title)) {
      return
    }
    try {
      const saved = await sidebarStore.setSessionTitle(file, value)
      if (sessionTitleCache[url] !== value) return
      sessionTitleCache[url] = saved
      if (saved.title !== value.title) refreshSessionTitleRows(url)
    } catch {
      // 保留本页标题，下次回填时重试持久化。
      failedTitleWrites.add(value)
    }
  }

  async function backfillSessionTitle(url: string, session: Session, { refresh = false } = {}): Promise<void> {
    const title = extractSessionTitleFromSession(session)
    if (!title || !isLocalFileUrl(url)) return
    const raw = currentRaw
    const file = await findSessionFile(url, listedFiles, refresh ? undefined : readSessionDirectoryMetadata)
    if (currentFileURL !== url || currentRaw !== raw) return
    await persistSessionTitle(url, file, title)
  }

  function renderFileTreeFile(entry: FileTreeEntry, pinned = false): HTMLElement {
    const url = normalizeFileURL(entry.url)
    const isSession = isJsonlFileURL(url)
    const item = document.createElement('li')
    item.className = 'md-reader__file-tree-item md-reader__file-tree-item--file'
    item.dataset.fileUrl = url
    item.dataset.fileName = isSession ? getFileName(url) : entry.name
    const row = document.createElement('div')
    row.className = 'md-reader__file-tree-row'
    const link = document.createElement('a')
    link.href = url
    const fileIcon = isSession ? 'J' : 'M'
    link.innerHTML = `<span class="md-reader__file-tree-icon" aria-hidden="true">${fileIcon}</span><span class="md-reader__file-tree-title-viewport"><span class="md-reader__file-tree-name"></span></span><span class="md-reader__file-tree-time"></span>`
    setFileTreeItemActive(item, link, url === currentFileURL)
    link.addEventListener('click', (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      // 跨根目录交给浏览器导航，使重新加载时也能正确恢复目录。
      if (!fileTreeRootURL || !isFileInDirectory(url, fileTreeRootURL)) return
      event.preventDefault()
      void storage.set(FILE_TREE_ROOT_STORAGE_KEY, fileTreeRootURL)
      void openMarkdownFile(url)
    })

    const starButton = document.createElement('button')
    starButton.type = 'button'
    starButton.className = 'md-reader__file-star'
    starButton.setAttribute('aria-label', `Star ${entry.name}`)
    updateFileStar(starButton, !!starredFiles[url])
    starButton.addEventListener('click', async () => {
      if (pendingStarChanges.has(url)) return
      pendingStarChanges.add(url)
      try {
        if (starredFiles[url]) await sidebarStore.unstarFile(url)
        else {
          const file = sessionFile(url)
          const activeTitle = currentFileURL === url && currentSession ? extractSessionTitleFromSession(currentSession) : undefined
          const title = activeTitle ? resolveSessionTitle(sessionTitleCache, file, activeTitle).title : cachedTitleForRow(file)?.title
          await sidebarStore.starFile({ url, name: entry.name, mtime: file.mtime, sizeBytes: file.sizeBytes, title })
        }
      } catch {
        showToast('Unable to update starred files', 'error')
      } finally {
        pendingStarChanges.delete(url)
      }
    })
    row.append(link, starButton)
    item.append(row)
    if (isSession) {
      const sessionItems = pinned ? starredSessionRows : sessionRows
      sessionItems.set(url, item)
      renderSessionTitleRow(item, entry, pinned)
    } else {
      link.title = fileTreeTooltip(entry, pinned)
      link.querySelector('.md-reader__file-tree-name')!.textContent = entry.name
      updateFileRowTime(item, entry)
    }
    return item
  }

  function updateFileStar(button: HTMLButtonElement, starred: boolean): void {
    button.textContent = starred ? '★' : '☆'
    button.title = starred ? 'Remove star' : 'Star file'
    button.setAttribute('aria-pressed', String(starred))
  }

  function renderStarredFiles(): void {
    const hadFocus = starredList.contains(document.activeElement)
    for (const row of starredSessionRows.values()) unobserveTitleRow(row)
    starredSessionRows.clear()
    const files = sortStarredFiles(starredFiles)
    const fragment = document.createDocumentFragment()
    for (const file of files) {
      const entry = listedFiles.get(file.url) ?? { url: file.url, name: file.name, type: 'file' }
      fragment.append(renderFileTreeFile(entry, true))
    }
    starredList.replaceChildren(fragment)
    filterStarredFiles()
    if (hadFocus) (starredGroup.hidden ? starredFilter : starredSummary).focus()
  }

  function filterStarredFiles(): void {
    const rows = Array.from(starredList.querySelectorAll<HTMLElement>('.md-reader__file-tree-item'))
    for (const row of rows) row.hidden = !!fileTreeQuery && !matchesFileTreeQuery(row, fileTreeQuery)
    starredGroup.hidden = rows.every((row) => row.hidden)
    starredEmpty.hidden = !starredOnly || !starredGroup.hidden
    starredEmpty.textContent = rows.length ? 'No matching starred files' : 'No starred files'
  }

  function setFileTreeItemActive(item: HTMLElement, link: HTMLAnchorElement, active: boolean): void {
    item.classList.toggle('active', active)
    if (active) link.setAttribute('aria-current', 'page')
    else link.removeAttribute('aria-current')
  }

  function updateFileTreeActive(url: string): void {
    const targetURL = normalizeFileURL(url)
    fileTree.querySelectorAll<HTMLElement>('[data-file-url]').forEach((item) => {
      setFileTreeItemActive(item, item.querySelector('a')!, item.dataset.fileUrl === targetURL)
    })
  }

  function updateLocationForCurrentFile(url: string): void {
    try {
      history.pushState({ mdReaderFileURL: currentFileURL }, '', url)
      return
    } catch {
      // file:// pages can reject cross-path pushState; keep the current document URL.
    }

    const currentURL = new URL(window.location.href)
    currentURL.searchParams.set(CURRENT_FILE_QUERY_KEY, url)
    try {
      history.pushState({ mdReaderFileURL: currentFileURL }, '', currentURL.href)
    } catch {
      // URL updates are best-effort; content switching should still work.
    }
  }

  async function openMarkdownFile(
    url: string,
    options: { updateHistory?: boolean; sibling?: boolean } = {},
  ): Promise<void> {
    const requestId = ++openRequestId
    const filename = getFileName(url)
    documentLoading.hidden = false
    documentLoading.textContent = `Loading ${filename}…`
    mdBody.classList.add('md-reader__body--loading')
    try {
      const raw = await readLocalText(url, 'readFile', { skipSwFallback: options.sibling })
      if (requestId !== openRequestId) return
      if (raw === undefined) {
        showToast(`Unable to read ${filename}`)
        return
      }

      await waitForLoadingPaint()
      if (requestId !== openRequestId) return

      const fileURL = normalizeFileURL(url)
      let preParsedSession: Session | undefined
      if (options.sibling && isJsonlFileURL(fileURL)) {
        const parsed = parseJsonlSession(raw, { filename })
        if (!parsed) {
          showToast(`Unable to load session from ${filename}`)
          return
        }
        preParsedSession = parsed
      }

      currentFileURL = fileURL
      updateRaw(raw)
      renderCurrentDocument(raw, currentFileURL, { preParsedSession })
      renderToc()
      updateFileTreeActive(currentFileURL)
      if (options.updateHistory !== false) updateLocationForCurrentFile(url)
      window.scrollTo({ top: 0 })
      syncTodoAuthState()
    } catch (err) {
      if (requestId === openRequestId) {
        console.error('[md-reader] Failed to open file:', err)
        showToast(`Unable to open ${filename}`)
      }
    } finally {
      if (requestId === openRequestId) {
        documentLoading.hidden = true
        mdBody.classList.remove('md-reader__body--loading')
      }
    }
  }

  function renderOptionsMenu(): void {
    optionsMenu.innerHTML = `
      <div class="md-reader__options-title">Options</div>
      <label class="md-reader__options-row">
        <span>
          <strong>Click Todo List</strong>
          <small>ℹ️ Requires folder authorization.</small>
        </span>
        <input type="checkbox" data-option="clickableTodoList" />
      </label>
      <label class="md-reader__options-row">
        <span>
          <strong>Hide dotfiles</strong>
          <small>Hide hidden files and folders.</small>
        </span>
        <input type="checkbox" data-option="hideDotFiles" />
      </label>
      <div class="md-reader__options-group">
        <div class="md-reader__options-slider-head">
          <div class="md-reader__options-label">Font size</div>
          <output data-font-size-output></output>
        </div>
        <input
          class="md-reader__options-slider"
          type="range"
          min="0"
          max="${Object.keys(FONT_SIZE_MAP).length - 1}"
          step="1"
          data-option="fontSize"
        />
      </div>
      <div class="md-reader__options-group">
        <div class="md-reader__options-label">Alignment</div>
        <div class="md-reader__side-switch-control" data-align-switch>
          <button type="button" data-align="left">Left</button>
          <button type="button" data-align="center">Center</button>
        </div>
      </div>
      <div class="md-reader__options-group">
        <div class="md-reader__options-label">Appearance</div>
        <div class="md-reader__options-theme">
          <button type="button" data-color-mode="light">Light</button>
          <button type="button" data-color-mode="dark">Dark</button>
          <button type="button" data-color-mode="auto">Auto</button>
        </div>
        <div class="md-reader__options-theme-variants">
          <div class="md-reader__options-variant-row">
            <span>Light theme</span>
            <select data-theme-variant="light">
              ${LIGHT_THEMES.map(t => `<option value="${t.value}">${t.label}</option>`).join('')}
            </select>
          </div>
          <div class="md-reader__options-variant-row">
            <span>Dark theme</span>
            <select data-theme-variant="dark">
              ${DARK_THEMES.map(t => `<option value="${t.value}">${t.label}</option>`).join('')}
            </select>
          </div>
        </div>
      </div>
      <div class="md-reader__options-group">
        <div class="md-reader__options-label">Content width</div>
        <div class="md-reader__side-switch-control" data-width-mode-switch>
          <button type="button" data-width-mode="auto">Auto</button>
          <button type="button" data-width-mode="manual">Manual</button>
        </div>
        <div class="md-reader__options-slider-head" data-width-slider-head style="margin-top:10px">
          <div class="md-reader__options-label" style="margin-bottom:0">Width</div>
          <output data-width-output></output>
        </div>
        <input
          class="md-reader__options-slider"
          type="range"
          min="20"
          max="100"
          step="1"
          data-option="contentWidth"
        />
      </div>
      <div class="md-reader__options-group">
        <div class="md-reader__options-label">Display</div>
        <div class="md-reader__side-switch-control" data-display-mode-switch>
          <button type="button" data-display-mode="desktop">Desktop</button>
          <button type="button" data-display-mode="phone">Phone</button>
        </div>
        <div class="md-reader__options-variant-row" data-phone-width-row style="margin-top:10px">
          <span>Phone width</span>
          <select data-phone-width>
            ${PHONE_WIDTHS.map(w => `<option value="${w.value}">${w.label}</option>`).join('')}
          </select>
        </div>
      </div>
    `

    const hideDotFiles = optionsMenu.querySelector<HTMLInputElement>('[data-option="hideDotFiles"]')
    hideDotFiles?.addEventListener('change', () => {
      saveConfig('hideDotFiles', !!hideDotFiles.checked)
    })
    const clickableTodo = optionsMenu.querySelector<HTMLInputElement>('[data-option="clickableTodoList"]')
    clickableTodo?.addEventListener('change', async () => {
      if (clickableTodo.checked) {
        const ok = await authorizeTodoFolder(currentFileURL)
        if (!ok) {
          clickableTodo.checked = false
          return
        }
      }
      data.clickableTodoList = !!clickableTodo.checked
      saveConfig('clickableTodoList', !!clickableTodo.checked)
      applyClickableTodoClass()
    })
    optionsMenu.querySelectorAll<HTMLButtonElement>('[data-color-mode]').forEach((button) => {
      button.addEventListener('click', () => saveConfig('colorMode', button.dataset.colorMode as ColorMode))
    })
    optionsMenu.querySelectorAll<HTMLSelectElement>('[data-theme-variant]').forEach((select) => {
      select.addEventListener('change', () => {
        if (select.dataset.themeVariant === 'light') saveConfig('lightTheme', select.value as LightTheme)
        else saveConfig('darkTheme', select.value as DarkTheme)
      })
    })
    const fontSlider = optionsMenu.querySelector<HTMLInputElement>('[data-option="fontSize"]')
    fontSlider?.addEventListener('input', () => {
      const fontSize = getFontSizeAtIndex(Number(fontSlider.value))
      setContentFontSize(fontSize)
      data.fontSize = fontSize
      updateOptionsMenuState()
    })
    fontSlider?.addEventListener('change', () => {
      saveConfig('fontSize', getFontSizeAtIndex(Number(fontSlider.value)))
    })

    optionsMenu.querySelectorAll<HTMLButtonElement>('[data-align]').forEach((button) => {
      button.addEventListener('click', () => {
        const centered = button.dataset.align === 'center'
        data.centered = centered
        saveConfig('centered', centered)
        animateCenterToggle(centered)
        updateQuickButtons()
        updateOptionsMenuState()
      })
    })

    optionsMenu.querySelectorAll<HTMLButtonElement>('[data-width-mode]').forEach((button) => {
      button.addEventListener('click', () => {
        const mode = button.dataset.widthMode as ContentWidthMode
        data.contentWidthMode = mode
        saveConfig('contentWidthMode', mode)
        applyContentWidth()
        updateOptionsMenuState()
      })
    })

    const widthSlider = optionsMenu.querySelector<HTMLInputElement>('[data-option="contentWidth"]')
    widthSlider?.addEventListener('input', () => {
      const percent = Number(widthSlider.value)
      data.contentWidthPercent = percent
      applyContentWidth()
      updateOptionsMenuState()
    })
    widthSlider?.addEventListener('change', () => {
      saveConfig('contentWidthPercent', Number(widthSlider.value))
    })

    optionsMenu.querySelectorAll<HTMLButtonElement>('[data-display-mode]').forEach((button) => {
      button.addEventListener('click', () => {
        const mode = button.dataset.displayMode as DisplayMode
        if ((data.displayMode ?? 'desktop') === mode) return
        data.displayMode = mode
        applyDisplayMode()
        saveConfig('displayMode', mode)
      })
    })

    const phoneWidthSelect = optionsMenu.querySelector<HTMLSelectElement>('[data-phone-width]')
    phoneWidthSelect?.addEventListener('change', () => {
      const width = getPhoneWidth({ phoneWidth: Number(phoneWidthSelect.value) })
      data.phoneWidth = width
      setDisplayMode(data)
      applyContentWidth()
      updateOptionsMenuState()
      saveConfig('phoneWidth', width)
    })

    updateOptionsMenuState()
  }

  function updateOptionsMenuState(): void {
    const clickableTodo = optionsMenu.querySelector<HTMLInputElement>('[data-option="clickableTodoList"]')
    if (clickableTodo) {
      const isLocal = currentFileURL?.startsWith('file://') ?? window.location.protocol === 'file:'
      clickableTodo.checked = !!data.clickableTodoList
      clickableTodo.disabled = !isLocal
    }
    const hideDotFiles = optionsMenu.querySelector<HTMLInputElement>('[data-option="hideDotFiles"]')
    if (hideDotFiles) hideDotFiles.checked = !!data.hideDotFiles
    optionsMenu.querySelectorAll<HTMLButtonElement>('[data-color-mode]').forEach((button) => {
      button.classList.toggle('active', button.dataset.colorMode === (data.colorMode ?? 'light'))
    })
    const lightVariantRow = optionsMenu.querySelector<HTMLElement>('[data-theme-variant="light"]')?.closest<HTMLElement>('.md-reader__options-variant-row')
    const darkVariantRow = optionsMenu.querySelector<HTMLElement>('[data-theme-variant="dark"]')?.closest<HTMLElement>('.md-reader__options-variant-row')
    const lightSelect = optionsMenu.querySelector<HTMLSelectElement>('[data-theme-variant="light"]')
    if (lightSelect) lightSelect.value = data.lightTheme ?? 'default'
    const darkSelect = optionsMenu.querySelector<HTMLSelectElement>('[data-theme-variant="dark"]')
    if (darkSelect) darkSelect.value = data.darkTheme ?? 'default'
    const mode = data.colorMode ?? 'auto'
    if (lightVariantRow) lightVariantRow.style.display = (mode === 'light' || mode === 'auto') ? '' : 'none'
    if (darkVariantRow) darkVariantRow.style.display = (mode === 'dark' || mode === 'auto') ? '' : 'none'
    const fontSizes = Object.keys(FONT_SIZE_MAP) as FontSize[]
    const fontSize = data.fontSize || 'Small'
    const fontSlider = optionsMenu.querySelector<HTMLInputElement>('[data-option="fontSize"]')
    if (fontSlider) fontSlider.value = String(Math.max(0, fontSizes.indexOf(fontSize)))
    const fontSizeOutput = optionsMenu.querySelector<HTMLOutputElement>('[data-font-size-output]')
    if (fontSizeOutput) fontSizeOutput.value = fontSize

    const widthMode = data.contentWidthMode ?? 'auto'
    optionsMenu.querySelectorAll<HTMLButtonElement>('[data-align]').forEach((button) => {
      button.classList.toggle('active', button.dataset.align === (data.centered ? 'center' : 'left'))
    })
    optionsMenu.querySelectorAll<HTMLButtonElement>('[data-width-mode]').forEach((button) => {
      button.classList.toggle('active', button.dataset.widthMode === widthMode)
    })
    const widthSliderHead = optionsMenu.querySelector<HTMLElement>('[data-width-slider-head]')
    const widthSlider = optionsMenu.querySelector<HTMLInputElement>('[data-option="contentWidth"]')
    const widthOutput = optionsMenu.querySelector<HTMLOutputElement>('[data-width-output]')
    const isManual = widthMode === 'manual'
    if (widthSliderHead) widthSliderHead.style.display = isManual ? '' : 'none'
    if (widthSlider) { widthSlider.value = String(data.contentWidthPercent ?? 100); widthSlider.style.display = isManual ? '' : 'none' }
    if (widthOutput) widthOutput.value = `${data.contentWidthPercent ?? 100}%`

    const displayMode = data.displayMode ?? 'desktop'
    optionsMenu.querySelectorAll<HTMLButtonElement>('[data-display-mode]').forEach((button) => {
      button.classList.toggle('active', button.dataset.displayMode === displayMode)
    })
    const phoneWidthRow = optionsMenu.querySelector<HTMLElement>('[data-phone-width-row]')
    if (phoneWidthRow) phoneWidthRow.style.display = displayMode === 'phone' ? '' : 'none'
    const phoneWidthSelect = optionsMenu.querySelector<HTMLSelectElement>('[data-phone-width]')
    if (phoneWidthSelect) phoneWidthSelect.value = String(getPhoneWidth(data))
  }

  function getFontSizeAtIndex(index: number): FontSize {
    const fontSizes = Object.keys(FONT_SIZE_MAP) as FontSize[]
    return fontSizes[Math.min(fontSizes.length - 1, Math.max(0, index))] || 'Normal'
  }

  function applyContentWidth(): void {
    const mode = data.contentWidthMode ?? 'auto'
    if (mode === 'auto') {
      mdContent.style.removeProperty('max-width')
      mdContent.style.removeProperty('margin-left')
      mdContent.style.removeProperty('margin-right')
      mdContent.classList.toggle(CN.CENTERED, !!data.centered)
    } else {
      mdContent.classList.remove(CN.CENTERED)
      const pct = data.contentWidthPercent ?? 100
      // 以 auto 模式的自然最大宽度 (980/1120/1280px) 为基准缩放,
      // 这样 100% 与 auto 等价, 居中/靠左始终有可见位移 (撑满可用区域时无法区分).
      mdContent.style.maxWidth = `calc(var(--mdr-natural-max, 980px) * ${pct} / 100)`
      mdContent.style.marginLeft = data.centered ? 'auto' : '0'
      mdContent.style.marginRight = 'auto'
    }
  }

  /** 应用桌面/手机显示模式: 同步根节点标记、侧边栏状态与内容宽度. */
  function applyDisplayMode(): void {
    const nextMode: DisplayMode = isPhoneView() ? 'phone' : 'desktop'
    const modeChanged = lastDisplayMode !== nextMode
    lastDisplayMode = nextMode
    setDisplayMode(data)
    BODY.classList.remove(CN.SIDE_EXPANDED)
    if (isPhoneView()) {
      BODY.classList.remove(CN.SIDE_COLLAPSED)
    } else {
      BODY.classList.toggle(CN.SIDE_COLLAPSED, !!data.hiddenSide)
    }
    // 切换模式时把字号拉回该模式的默认值 (手机 Small / 桌面 Large)
    if (modeChanged) {
      const clamped = clampFontSizeForDisplayMode(data.fontSize, nextMode)
      if (clamped !== data.fontSize) {
        data.fontSize = clamped
        setContentFontSize(clamped)
        saveConfig('fontSize', clamped)
      }
    }
    applyContentWidth()
    updateQuickButtons()
    updateOptionsMenuState()
  }

  let centerAnim: Animation | undefined

  /** Animate position change when toggling center/left alignment. */
  function animateCenterToggle(targetCentered: boolean): void {
    centerAnim?.cancel()
    // 1. Record current visual position
    const beforeLeft = mdContent.getBoundingClientRect().left
    // 2. Apply the actual layout change
    applyContentWidth()
    // 3. Record new position
    const afterLeft = mdContent.getBoundingClientRect().left
    const delta = beforeLeft - afterLeft
    if (Math.abs(delta) < 1) return
    // 4. Shift back to old position via transform, then animate to 0
    mdContent.style.transform = `translateX(${delta}px)`
    // Force reflow so the starting transform is applied
    mdContent.getBoundingClientRect()
    mdContent.style.transition = 'transform 0.25s ease-out'
    mdContent.style.transform = 'translateX(0)'
    const cleanup = () => {
      mdContent.style.removeProperty('transform')
      mdContent.style.removeProperty('transition')
    }
    mdContent.addEventListener('transitionend', cleanup, { once: true })
    // Fallback in case transitionend doesn't fire
    setTimeout(cleanup, 300)
  }

  function saveConfig<K extends keyof StorageData>(key: K, value: StorageData[K]): void {
    chrome.runtime.sendMessage({ action: 'storage', data: { key, value } })
  }
}
