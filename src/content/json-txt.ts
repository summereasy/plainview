import { escapeHtml, formatBytes, getByteLength, isRecord } from './jsonl/utils'

const JSON_TXT_MAX_BYTES = 2 * 1024 * 1024
const JSON_TXT_HIGHLIGHT_MAX_BYTES = 200 * 1024
const JSON_TXT_INDENT_MAX_DEPTH = 16
const JSON_TOKENS = /"(?:[^"\\]*\\.)*[^"\\]*"|[{}\[\],:]|[^ \t\r\n{}\[\],:"]+/g
const copyStatusTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>()

export interface JsonTxtRenderResult {
  html: string
}

/** 仅调整已验证 JSON 的空白，避免重序列化改写大整数、转义和键顺序。 */
function formatJson(raw: string): string {
  let depth = 0
  let previous = ''
  let pretty = ''

  for (const [token] of raw.matchAll(JSON_TOKENS)) {
    const closes = token === '}' || token === ']'
    const previousOpens = previous === '{' || previous === '['
    if (closes) depth -= 1

    // 深层结构保持紧凑，避免缩进按嵌套深度产生大量额外文本。
    if (depth <= JSON_TXT_INDENT_MAX_DEPTH) {
      if (closes ? !previousOpens : previousOpens || previous === ',') {
        pretty += `\n${'  '.repeat(depth)}`
      } else if (previous === ':') {
        pretty += ' '
      }
    }

    pretty += token
    if (token === '{' || token === '[') depth += 1
    previous = token
  }

  return pretty
}

function extractToolResultText(blocks: unknown[]): { text: string; multiline: boolean } | null {
  const parts: string[] = []
  let textBlocks = 0
  let multiline = false

  for (const block of blocks) {
    if (!isRecord(block)) return null
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
      textBlocks += 1
      multiline ||= /[\r\n]/.test(block.text)
    } else if (block.type === 'image') {
      parts.push('[Image]')
    } else {
      return null
    }
  }

  return textBlocks ? { text: parts.join('\n\n'), multiline: multiline || textBlocks > 1 } : null
}

/** 由调用方在确认当前文件为 .txt 后调用。 */
export function tryRenderJsonTxt(
  raw: string,
  { highlightCode }: { highlightCode: (code: string, lang?: string) => string },
): JsonTxtRenderResult | null {
  if (raw.length > JSON_TXT_MAX_BYTES) return null
  const first = raw.trimStart()[0]
  if (first !== '{' && first !== '[') return null
  const rawBytes = getByteLength(raw)
  if (rawBytes > JSON_TXT_MAX_BYTES) return null

  let value: Record<string, unknown> | unknown[]
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }

  const array = Array.isArray(value) ? value : null
  const count = array?.length ?? Object.keys(value).length
  const unit = array ? 'item' : 'key'
  const summary = `${array ? 'Array' : 'Object'} · ${count} ${unit}${count === 1 ? '' : 's'}`
  const pretty = formatJson(raw)
  const jsonHtml = getByteLength(pretty) <= JSON_TXT_HIGHLIGHT_MAX_BYTES
    ? highlightCode(pretty, 'json')
    : escapeHtml(pretty)
  const toolResult = array ? extractToolResultText(array) : null
  const showText = toolResult?.multiline ?? false
  const viewButtons = toolResult ? `<div class="mdr-json-txt-views" role="group" aria-label="Content view">
      <button type="button" data-json-txt-view="text" aria-pressed="${showText}">Text Content</button>
      <button type="button" data-json-txt-view="json" aria-pressed="${!showText}">Formatted JSON</button>
    </div>` : ''
  const textPanel = toolResult
    ? `<pre class="mdr-json-txt-panel" data-json-txt-panel="text"${showText ? '' : ' hidden'}><code>${escapeHtml(toolResult.text).replace(/\r/g, '&#13;')}</code></pre>`
    : ''

  return {
    html: `<div class="mdr-json-txt">
  <div class="mdr-json-txt-toolbar">
    <span class="mdr-json-txt-meta">${summary} · ${formatBytes(rawBytes)}</span>
    <div class="mdr-json-txt-actions">
      ${viewButtons}
      <span class="mdr-json-txt-copy">
        <button type="button" data-json-txt-copy>Copy</button>
        <span class="mdr-json-txt-copy-status" role="status"></span>
      </span>
    </div>
  </div>
  <pre class="mdr-json-txt-panel" data-json-txt-panel="json"${showText ? ' hidden' : ''}><code class="hljs language-json">${jsonHtml}</code></pre>
  ${textPanel}
</div>`,
  }
}

async function copyText(text: string, button: HTMLButtonElement): Promise<boolean> {
  const doc = button.ownerDocument
  const clipboard = doc.defaultView?.navigator.clipboard
  try {
    if (clipboard) {
      await clipboard.writeText(text)
      return true
    }

    // 普通 HTTP 页面可能没有 Clipboard API，沿用扩展的同步复制方式。
    const field = doc.createElement('textarea')
    field.className = 'mdr-json-txt-copy-field'
    field.readOnly = true
    field.value = text
    doc.body.append(field)
    field.select()
    try {
      return doc.execCommand('copy')
    } finally {
      field.remove()
      button.focus({ preventScroll: true })
    }
  } catch {
    return false
  }
}

async function handleJsonTxtClick(event: MouseEvent): Promise<void> {
  if (!(event.target instanceof Element)) return
  const button = event.target.closest<HTMLButtonElement>('button[data-json-txt-view], button[data-json-txt-copy]')
  const viewer = button?.closest('.mdr-json-txt')
  if (!button || !viewer) return

  const view = button.dataset.jsonTxtView
  if (view) {
    for (const panel of viewer.querySelectorAll<HTMLElement>('[data-json-txt-panel]')) {
      panel.hidden = panel.dataset.jsonTxtPanel !== view
    }
    for (const toggle of viewer.querySelectorAll<HTMLButtonElement>('[data-json-txt-view]')) {
      toggle.setAttribute('aria-pressed', String(toggle === button))
    }
    return
  }

  const content = viewer.querySelector('[data-json-txt-panel]:not([hidden]) > code')
  const status = viewer.querySelector<HTMLElement>('.mdr-json-txt-copy-status')
  if (!content || !status) return

  const copied = await copyText(content.textContent ?? '', button)
  clearTimeout(copyStatusTimers.get(status))
  status.textContent = copied ? 'Copied' : 'Copy failed'
  copyStatusTimers.set(status, setTimeout(() => { status.textContent = '' }, 1500))
}

export function bindJsonTxtInteractions(container: HTMLElement): void {
  container.addEventListener('click', handleJsonTxtClick)
}
