import styleCss from './style.css?raw'
import jsonlStyleCss from './jsonl/styles.css?raw'
import { DARK_THEMES, FONT_SIZE_MAP } from '@/shared/types'
import type { StorageData, FontSize } from '@/shared/types'
import {
  buildHtmlDocument,
  escapeHtml,
  getExportCss,
  getSessionExportCss,
  sanitizeFilename,
  themeFromDark,
  themeFromLight,
} from '@/shared/export-template'
import type { ExportTheme } from '@/shared/export-template'
import { optimizeImageDataUrl } from '@/shared/export-image'
import { readLocalDataUrl } from './local-file'
import { createMarkdownRenderer, highlightCode } from './renderer'
import { renderSessionHtml } from './jsonl/render'
import type { Session } from './jsonl/types'

const DARK_EXPORT_THEMES = new Set<ExportTheme>(
  DARK_THEMES.map((t) => themeFromDark(t.value)),
)

let exportMermaidSeq = 0

function resolveCurrentTheme(data: StorageData): ExportTheme {
  const mode = data.colorMode ?? 'light'
  const isDark = mode === 'auto'
    ? window.matchMedia('(prefers-color-scheme: dark)').matches
    : mode === 'dark'
  return isDark ? themeFromDark(data.darkTheme ?? 'default') : themeFromLight(data.lightTheme ?? 'default')
}

function cleanContent(root: HTMLElement): void {
  root.className = 'md-content'
  root.removeAttribute('hidden')
  root
    .querySelectorAll(
      '.md-reader__code-actions, .md-reader__btn--copy, .md-reader__btn--wrap, .md-reader__btn--pretty',
    )
    .forEach((el) => el.remove())
  root.querySelectorAll('pre[data-code-view][hidden]').forEach((el) => el.remove())
  root.querySelectorAll('.md-reader__code-header').forEach((header) => {
    if (!header.textContent?.trim()) header.remove()
  })
  root.querySelectorAll('.md-reader__head-anchor').forEach((el) => el.remove())
}

function downloadBlob(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/html;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

function fetchImageDataUrl(url: string): Promise<string | undefined> {
  return readLocalDataUrl(url).then((res) =>
    typeof res === 'string' && res.startsWith('data:') ? res : undefined,
  )
}

/**
 * 将 file: 协议的本地图片内联为 base64 data URI，
 * 否则导出的 HTML 换个目录后相对路径全部失效。
 * 读取失败时保留原 src，data: 内嵌图片与远程 (http/https) 图片保持原样。
 */
async function inlineLocalImages(root: HTMLElement, baseUrl: string = location.href): Promise<void> {
  const imgs = Array.from(root.querySelectorAll<HTMLImageElement>('img[src]'))
  const cache = new Map<string, string | undefined>()

  await Promise.all(
    imgs.map(async (img) => {
      const raw = img.getAttribute('src')
      if (!raw) return

      let abs: string
      try {
        abs = new URL(raw, baseUrl).href
      } catch {
        return
      }
      if (!abs.startsWith('file:')) return

      if (!cache.has(abs)) {
        const dataUrl = await fetchImageDataUrl(abs)
        cache.set(abs, dataUrl ? await optimizeImageDataUrl(dataUrl) : undefined)
      }
      const dataUrl = cache.get(abs)
      if (dataUrl) img.setAttribute('src', dataUrl)
    }),
  )
}

/**
 * 在离屏容器中独立渲染导出用 Mermaid 图表，避免读写或覆盖实时视图的全局 mermaidBlocks 状态。
 */
async function renderExportMermaidDiagrams(
  container: HTMLElement,
  blocks: string[],
  theme: ExportTheme,
): Promise<void> {
  const placeholders = container.querySelectorAll<HTMLElement>('.mermaid-placeholder')
  if (!placeholders.length || !blocks.length) return

  const mermaid = (await import('mermaid')).default
  const seq = ++exportMermaidSeq

  // 临时挂载到视口外以保证 Mermaid SVG 测量尺寸准确
  container.setAttribute('aria-hidden', 'true')
  container.style.cssText =
    'position:fixed;left:-99999px;top:0;width:980px;visibility:hidden;pointer-events:none;'
  document.body.appendChild(container)

  try {
    mermaid.initialize({
      theme: DARK_EXPORT_THEMES.has(theme) ? 'dark' : 'default',
      themeVariables: undefined,
    })

    for (const el of Array.from(placeholders)) {
      const idx = Number(el.dataset.mermaidIdx ?? '-1')
      const raw = blocks[idx]
      if (raw == null) continue
      try {
        const id = `mermaid-export-${seq}-${idx}`
        let svg = ''
        mermaid.mermaidAPI.render(id, raw, (sc: string) => {
          svg = sc
        })
        el.outerHTML = `<pre class="mermaid">${svg}</pre>`
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        el.outerHTML = `<pre class="mermaid-error">${escapeHtml(msg)}</pre>`
      }
    }
  } finally {
    container.remove()
    container.removeAttribute('aria-hidden')
    container.removeAttribute('style')
  }
}

export async function exportMarkdownHtml(options: {
  content: HTMLElement
  data: StorageData
  filename: string
  baseUrl?: string
}): Promise<void> {
  const lightTheme = themeFromLight(options.data.lightTheme ?? 'default')
  const darkTheme = themeFromDark(options.data.darkTheme ?? 'default')
  const initialTheme = resolveCurrentTheme(options.data)
  const fontSize = FONT_SIZE_MAP[(options.data.fontSize ?? 'Medium') as FontSize]

  const clone = options.content.cloneNode(true) as HTMLElement
  cleanContent(clone)
  await inlineLocalImages(clone, options.baseUrl)

  const title = sanitizeFilename(options.filename)
  const html = buildHtmlDocument({
    bodyHtml: clone.innerHTML,
    title,
    lightTheme,
    darkTheme,
    initialTheme,
    css: getExportCss(styleCss, fontSize),
  })

  downloadBlob(`${title}.html`, html)
}

export async function exportSessionHtml(options: {
  session: Session
  data: StorageData
  filename: string
  showThinking?: boolean
  showTools?: boolean
  baseUrl?: string
}): Promise<void> {
  const lightTheme = themeFromLight(options.data.lightTheme ?? 'default')
  const darkTheme = themeFromDark(options.data.darkTheme ?? 'default')
  const initialTheme = resolveCurrentTheme(options.data)
  const fontSize = FONT_SIZE_MAP[(options.data.fontSize ?? 'Medium') as FontSize]

  const exportMermaidBlocks: string[] = []
  const renderMarkdown = createMarkdownRenderer({
    config: { html: false },
    plugins: options.data.mdPlugins,
    theme: initialTheme,
    mermaidTarget: exportMermaidBlocks,
  })

  const sessionBodyHtml = renderSessionHtml(options.session, {
    mode: 'export',
    showThinking: options.showThinking,
    showTools: options.showTools,
    lazyDetails: false,
    renderMarkdown,
    highlightCode,
  })

  const offscreen = document.createElement('div')
  offscreen.innerHTML = sessionBodyHtml

  if (exportMermaidBlocks.length > 0) {
    await renderExportMermaidDiagrams(offscreen, exportMermaidBlocks, initialTheme)
  }

  cleanContent(offscreen)
  await inlineLocalImages(offscreen, options.baseUrl)

  const title = sanitizeFilename(options.filename)
  const html = buildHtmlDocument({
    bodyHtml: offscreen.innerHTML,
    title,
    lightTheme,
    darkTheme,
    initialTheme,
    css: getSessionExportCss(styleCss, jsonlStyleCss, fontSize),
  })

  downloadBlob(`${title}.html`, html)
}
