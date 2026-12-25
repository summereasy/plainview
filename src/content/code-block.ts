const DEFAULT_WRAP_LANGS = new Set(['text', 'plaintext', 'txt'])

export function escapeCodeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function sanitizeCodeClassToken(str: string): string {
  return str.replace(/[^a-zA-Z0-9_-]/g, '')
}

/**
 * Keep legitimate language labels (e.g. `text`, `typescript`, `c++`, `c#`, `vb.net`)
 * while dropping malformed or HTML-like fence info strings.
 */
export function sanitizeLanguageLabel(language?: string): string {
  if (!language) return ''
  const trimmed = language.trim()
  if (!trimmed || /[<>"'=/\\]/.test(trimmed)) return ''
  return trimmed
}

export function isDefaultWrapLanguage(language?: string): boolean {
  const safe = sanitizeLanguageLabel(language)
  if (!safe) return false
  return DEFAULT_WRAP_LANGS.has(safe.toLowerCase())
}

export const COPY_SVG = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`
export const SUCCESS_SVG = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>`
export const WRAP_SVG = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="3" y1="6" x2="21" y2="6"/><path d="M3 12h15a3 3 0 1 1 0 6h-4"/><polyline points="16 16 14 18 16 20"/><line x1="3" y1="18" x2="10" y2="18"/></svg>`

export function renderWrapButtonHtml(wrapped: boolean): string {
  const title = wrapped ? 'Unwrap lines' : 'Wrap lines'
  return `<button type="button" class="md-reader__code-btn md-reader__btn--wrap" title="${title}" aria-label="Toggle line wrap" aria-pressed="${wrapped ? 'true' : 'false'}">${WRAP_SVG}</button>`
}

export const COPY_BTN_HTML = `<button type="button" class="md-reader__code-btn md-reader__btn--copy" title="Copy" aria-label="Copy"><span class="md-reader__copy-icon">${COPY_SVG}</span><span class="md-reader__copy-success">${SUCCESS_SVG}</span></button>`

export interface RenderCodeBlockOptions {
  innerHtml: string
  language?: string
  codeClass?: string
  wrapperClass?: string
  preClass?: string
  interactive?: boolean
  omitEmptyHeader?: boolean
  defaultWrapped?: boolean
}

export function renderCodeBlockHtml(options: RenderCodeBlockOptions): string {
  const {
    innerHtml,
    language,
    codeClass = 'hljs',
    wrapperClass,
    preClass,
    interactive = true,
    omitEmptyHeader = false,
  } = options

  const safeLabel = sanitizeLanguageLabel(language)
  const escapedLabel = safeLabel ? escapeCodeHtml(safeLabel) : ''
  const wrapped = options.defaultWrapped ?? isDefaultWrapLanguage(safeLabel)

  const wrapperClasses = ['md-reader__code-block']
  if (wrapperClass) wrapperClasses.push(wrapperClass)
  if (wrapped) wrapperClasses.push('is-wrapped')

  const preClasses = ['hljs-pre']
  if (preClass) preClasses.push(preClass)

  const langAttr = escapedLabel ? ` lang="${escapedLabel}"` : ''
  const actionsHtml = interactive
    ? `<div class="md-reader__code-actions">${renderWrapButtonHtml(wrapped)}${COPY_BTN_HTML}</div>`
    : ''

  const shouldRenderHeader = interactive || Boolean(escapedLabel) || !omitEmptyHeader
  const headerHtml = shouldRenderHeader
    ? `<div class="md-reader__code-header"><span class="md-reader__code-lang">${escapedLabel}</span>${actionsHtml}</div>`
    : ''

  return `<div class="${wrapperClasses.join(' ')}" data-code-wrap="${wrapped ? 'true' : 'false'}">${headerHtml}<pre class="${preClasses.join(' ')}"><code class="${codeClass}"${langAttr}>${innerHtml}</code></pre></div>`
}
