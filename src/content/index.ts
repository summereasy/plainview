// Thin content script entry — dynamically loads the heavy renderer
const SPLASH_ID = 'md-reader-splash'
const SPLASH_STYLE_ID = 'md-reader-splash-style'
const SPLASH_FADE_MS = 140
const RAW_MARKDOWN_CONTENT_TYPES = ['text/plain', 'text/markdown', 'text/x-markdown']
const RAW_JSONL_CONTENT_TYPES = [
  'text/plain',
  'application/jsonl',
  'application/x-ndjson',
  'application/ndjson',
  'application/jsonlines',
  'application/json',
]

type SplashController = NonNullable<Window['__mdReaderSplash']>

function isMarkdownLikePath(): boolean {
  return /\.(md|mdx|mdc|mkd|txt|markdown)$/i.test(location.pathname)
}

function isJsonlPath(): boolean {
  return /\.jsonl$/i.test(location.pathname)
}

function isFileURL(): boolean {
  return location.protocol === 'file:'
}

function isRawTextDocument(): boolean {
  return RAW_MARKDOWN_CONTENT_TYPES.includes(document.contentType.toLowerCase())
}

function isRawJsonlDocument(): boolean {
  return RAW_JSONL_CONTENT_TYPES.includes(document.contentType.toLowerCase())
}

function isRenderableTextPage(): boolean {
  return isFileURL()
    ? isMarkdownLikePath()
    : isMarkdownLikePath() && isRawTextDocument()
}

function isRenderableJsonlPage(): boolean {
  return isFileURL()
    ? isJsonlPath()
    : isJsonlPath() && isRawJsonlDocument()
}

function isRenderablePage(): boolean {
  return isRenderableTextPage() || isRenderableJsonlPage()
}

function getPreferredSplashTheme(): 'light' | 'dark' {
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

function createSplash(): SplashController | undefined {
  if (!isRenderablePage()) return undefined

  const existing = document.getElementById(SPLASH_ID)
  if (existing && window.__mdReaderSplash) return window.__mdReaderSplash

  const style = document.createElement('style')
  style.id = SPLASH_STYLE_ID
  style.textContent = `
    body > pre {
      display: none;
    }
    #${SPLASH_ID} {
      position: fixed;
      inset: 0;
      z-index: 2147483647;
      display: grid;
      place-items: center;
      background: #ffffff;
      transition: opacity ${SPLASH_FADE_MS}ms ease;
    }
    #${SPLASH_ID}.is-leaving {
      opacity: 0;
      pointer-events: none;
    }
    #${SPLASH_ID}[data-theme="dark"] {
      background: #0d1117;
    }
    #${SPLASH_ID}[data-mdr-theme] {
      background: var(--mdr-bg);
    }
    #${SPLASH_ID} .md-reader-splash__mark {
      width: 104px;
      height: 104px;
      background: center / contain no-repeat;
      opacity: 0.92;
      filter: drop-shadow(0 18px 42px rgba(15, 23, 42, 0.12));
    }
    #${SPLASH_ID}[data-theme="dark"] .md-reader-splash__mark {
      opacity: 0.86;
      filter: drop-shadow(0 18px 42px rgba(0, 0, 0, 0.34));
    }
  `

  const splash = document.createElement('div')
  splash.id = SPLASH_ID
  splash.dataset.theme = getPreferredSplashTheme()

  const mark = document.createElement('div')
  mark.className = 'md-reader-splash__mark'
  mark.style.backgroundImage = `url("${chrome.runtime.getURL('assets/logo-stroke.png')}")`
  splash.appendChild(mark)

  document.documentElement.append(style, splash)

  let removalTimer: number | undefined
  function dispose(): void {
    if (removalTimer !== undefined) window.clearTimeout(removalTimer)
    splash.removeEventListener('transitionend', onFadeEnd)
    splash.remove()
    style.remove()
    if (window.__mdReaderSplash === controller) delete window.__mdReaderSplash
  }

  function onFadeEnd(event: TransitionEvent): void {
    if (event.target === splash && event.propertyName === 'opacity') dispose()
  }

  const controller: SplashController = {
    setTheme(theme) {
      splash.dataset.theme = theme
    },
    remove(mode = 'fade') {
      if (mode === 'immediate' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        dispose()
        return
      }
      if (removalTimer !== undefined) return
      splash.classList.add('is-leaving')
      splash.addEventListener('transitionend', onFadeEnd)
      removalTimer = window.setTimeout(dispose, SPLASH_FADE_MS + 20)
    },
  }
  window.__mdReaderSplash = controller
  return controller
}

const splash = createSplash()

async function init(): Promise<void> {
  if (document.readyState === 'loading') {
    await new Promise<void>((resolve) => {
      document.addEventListener('DOMContentLoaded', () => resolve(), { once: true })
    })
  }

  if (!isRenderablePage()) {
    splash?.remove('immediate')
    return
  }

  const rendererUrl = chrome.runtime.getURL('assets/md-renderer.js')
  try {
    await import(rendererUrl)
    if (typeof window.__mdReaderInit === 'function') {
      await window.__mdReaderInit()
      return
    }
    console.error('[md-reader] renderer loaded but __mdReaderInit not found')
  } catch (err) {
    console.error('[md-reader] Failed to load renderer:', err)
  }
  splash?.remove('immediate')
}

void init()
