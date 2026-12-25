import type {
  AssistantTraceItem,
  MediaAttachment,
  MilestoneTraceItem,
  PlaceholderTraceItem,
  RenderItemDetailOptions,
  RenderSessionOptions,
  Session,
  ThinkingTraceItem,
  ToolTraceItem,
  TraceItem,
  Turn,
  UserTraceItem,
} from './types'
import {
  COPY_BTN_HTML,
  COPY_SVG,
  SUCCESS_SVG,
  renderCodeBlockHtml,
  renderWrapButtonHtml,
  sanitizeCodeClassToken,
} from '../code-block'
import { preparePrettyJson } from '../json-format'
import {
  escapeHtml,
  extractFirstLineSummary,
  formatBytes,
  formatDuration,
  formatSourceLinesLabel,
  formatTokens,
  getByteLength,
  stringifyToolArgs,
  truncateTextByBytes,
} from './utils'

export const DEFAULT_EXPAND_THRESHOLD_BYTES = 50 * 1024
const DEFAULT_MESSAGE_PREVIEW_BYTES = 64 * 1024
export const PAGINATION_TRIGGER_TURNS = 80
export const DEFAULT_PAGE_SIZE = 50
const FIRST_PAGE_MAX_ITEMS = 300
const FIRST_PAGE_MAX_TEXT_BYTES = 200 * 1024
const THINKING_PREVIEW_LENGTH = 96

type TraceItemFilters = Pick<RenderSessionOptions, 'showThinking' | 'showTools'>

export { COPY_SVG, SUCCESS_SVG, COPY_BTN_HTML }

function renderCodeBlock(
  code: string,
  lang: string | undefined,
  mode: 'view' | 'export',
  highlight?: (code: string, lang?: string) => string,
): string {
  const safeLangClass = lang ? sanitizeCodeClassToken(lang) : ''
  const inner = highlight ? highlight(code, lang) : escapeHtml(code)
  let prettyHtml: string | undefined
  let defaultPretty = false
  if (lang?.toLowerCase() === 'json' && getByteLength(code) <= DEFAULT_EXPAND_THRESHOLD_BYTES) {
    const prepared = preparePrettyJson(code)
    if (prepared) {
      prettyHtml = highlight ? highlight(prepared.pretty, 'json') : escapeHtml(prepared.pretty)
      defaultPretty = prepared.defaultPretty
    }
  }
  const codeClass = safeLangClass ? `hljs language-${safeLangClass}` : 'hljs'
  return renderCodeBlockHtml({
    innerHtml: inner,
    prettyHtml,
    defaultPretty,
    language: lang,
    codeClass,
    wrapperClass: 'mdr-jsonl-code-block',
    preClass: 'mdr-jsonl-code',
    interactive: mode === 'view',
    omitEmptyHeader: mode === 'export',
  })
}

function renderMediaList(media: MediaAttachment[] | undefined): string {
  if (!media || media.length === 0) return ''
  const parts = media.map((m) => {
    const label = escapeHtml(m.label || m.alt || m.mimeType || 'Image')
    if (!m.src) {
      return `<div class="mdr-jsonl-media-missing">Image attachment (${label})</div>`
    }
    const safeSrc = escapeHtml(m.src)
    const safeAlt = escapeHtml(m.alt || m.label || 'Image attachment')
    return `<figure class="mdr-jsonl-media-item"><img class="mdr-jsonl-media-img" src="${safeSrc}" alt="${safeAlt}" loading="lazy" /><figcaption class="mdr-jsonl-media-cap">${label}</figcaption></figure>`
  })
  return `<div class="mdr-jsonl-media">${parts.join('')}</div>`
}

export function renderRawSourceButton(
  sourceLines: number[],
  itemId: string,
  mode: 'view' | 'export',
): string {
  if (mode === 'export' || sourceLines.length === 0) return ''
  const label = formatSourceLinesLabel(sourceLines)
  const rawLinesAttr = sourceLines.join(',')
  return `<button type="button" class="mdr-jsonl-raw-btn" data-raw-lines="${escapeHtml(rawLinesAttr)}" data-item-id="${escapeHtml(itemId)}" title="Inspect raw JSON (${escapeHtml(label)})">&lt;/&gt; <span class="mdr-jsonl-raw-lines">${escapeHtml(label)}</span></button>`
}

export function renderRawDrawerHtml(
  rawSlice: string,
  label: string,
  highlight?: (code: string, lang?: string) => string,
  thresholdBytes = DEFAULT_EXPAND_THRESHOLD_BYTES,
): string {
  const shouldHighlight = Boolean(highlight) && getByteLength(rawSlice) <= thresholdBytes
  const body = shouldHighlight && highlight ? highlight(rawSlice, 'json') : escapeHtml(rawSlice)
  return `<div class="md-reader__code-block mdr-jsonl-raw-block" data-code-wrap="false"><div class="mdr-jsonl-raw-drawer-head"><span>Raw JSON (${escapeHtml(label)})</span><div class="md-reader__code-actions">${renderWrapButtonHtml(false)}${COPY_BTN_HTML}<button type="button" class="mdr-jsonl-raw-close" aria-label="Close raw JSON">×</button></div></div><pre class="hljs-pre mdr-jsonl-raw-pre"><code class="hljs language-json" lang="json">${body}</code></pre></div>`
}

function renderPreviewControl(
  itemId: string,
  label: string,
  threshold: number,
  totalBytes: number,
  mode: RenderSessionOptions['mode'],
): string {
  const button = mode === 'view'
    ? `<button type="button" class="mdr-jsonl-expand-output" data-item-id="${escapeHtml(itemId)}">Show full content</button>`
    : ''
  return `<div class="mdr-jsonl-truncate-bar" data-truncated="true"><span>${label} truncated at ${escapeHtml(formatBytes(threshold))} (total ${escapeHtml(formatBytes(totalBytes))})</span>${button}</div>`
}

export function renderItemDetailHtml(item: TraceItem, options: RenderItemDetailOptions): string {
  const threshold = options.expandThresholdBytes ?? DEFAULT_EXPAND_THRESHOLD_BYTES

  if (item.kind === 'thinking') {
    if (item.encrypted && !item.text.trim()) {
      return `<div class="mdr-jsonl-encrypted-note">Encrypted reasoning — plaintext is not stored in this session log.</div>`
    }
    return `<pre class="mdr-jsonl-thinking-body">${escapeHtml(item.text)}</pre>`
  }

  if (item.kind === 'tool') {
    const sections: string[] = []

    const { text: argsText, lang: argsLang } = item.argsText !== undefined
      ? { text: item.argsText, lang: item.argsLang }
      : stringifyToolArgs(item.rawArgs, item.toolName)
    if (argsText) {
      const shouldHighlightArgs = Boolean(argsLang) && getByteLength(argsText) <= threshold
      sections.push(
        `<div class="mdr-jsonl-tool-section"><div class="mdr-jsonl-tool-section-label">Input</div>${renderCodeBlock(
          argsText,
          argsLang,
          options.mode,
          shouldHighlightArgs ? options.highlightCode : undefined,
        )}</div>`,
      )
    }

    if (item.outputText !== undefined && item.outputText !== '') {
      const check = options.fullOutput
        ? { preview: item.outputText, truncated: false, totalBytes: item.outputBytes ?? getByteLength(item.outputText) }
        : truncateTextByBytes(item.outputText, threshold)

      // Skip expensive syntax highlighting for huge or plain tool output; highlight short structured output
      const shouldHighlight = !check.truncated && Boolean(item.outputLang) && check.totalBytes <= threshold
      const codeHtml = renderCodeBlock(
        check.preview,
        item.outputLang,
        options.mode,
        shouldHighlight ? options.highlightCode : undefined,
      )

      const sizeTag = check.totalBytes ? ` <span class="mdr-jsonl-dim">(${escapeHtml(formatBytes(check.totalBytes))})</span>` : ''
      const expandBar = check.truncated
        ? renderPreviewControl(item.id, 'Output', threshold, check.totalBytes, options.mode)
        : ''

      sections.push(
        `<div class="mdr-jsonl-tool-section"><div class="mdr-jsonl-tool-section-label">Output${sizeTag}</div>${codeHtml}${expandBar}</div>`,
      )
    }

    if (
      item.errorMessage &&
      (!item.outputText || !item.outputText.trimStart().startsWith(item.errorMessage.replace(/…$/, '')))
    ) {
      sections.push(
        `<div class="mdr-jsonl-tool-section mdr-jsonl-tool-section--error"><div class="mdr-jsonl-tool-section-label">Error</div><pre class="mdr-jsonl-error-body">${escapeHtml(item.errorMessage)}</pre></div>`,
      )
    }

    if (item.media?.length) {
      sections.push(`<div class="mdr-jsonl-tool-section">${renderMediaList(item.media)}</div>`)
    }

    if (!sections.length) {
      return `<div class="mdr-jsonl-dim">No input or output recorded.</div>`
    }
    return sections.join('')
  }

  return ''
}

function formatTimestampShort(ts?: string): string {
  if (!ts) return ''
  const parsed = Date.parse(ts)
  if (!Number.isFinite(parsed)) return ts
  try {
    return new Date(parsed).toLocaleString(undefined, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    })
  } catch {
    return ts
  }
}

function renderHeader(session: Session, options: RenderSessionOptions): string {
  const { meta } = session
  const pills: string[] = []

  if (meta.model) {
    pills.push(`<span class="mdr-jsonl-meta-pill" title="Model"><strong>Model</strong> ${escapeHtml(meta.model)}</span>`)
  }
  if (meta.cwd) {
    pills.push(`<span class="mdr-jsonl-meta-pill mdr-jsonl-meta-pill--mono" title="Working directory">${escapeHtml(meta.cwd)}</span>`)
  }
  pills.push(`<span class="mdr-jsonl-meta-pill"><strong>Turns</strong> ${meta.turnCount}</span>`)
  if (meta.branches && meta.branches.length > 1) {
    pills.push(`<span class="mdr-jsonl-meta-pill mdr-jsonl-meta-pill--branch"><strong>Branches</strong> ${meta.branches.length}</span>`)
  }

  const tokText = formatTokens(meta.tokens)
  if (tokText) {
    pills.push(`<span class="mdr-jsonl-meta-pill" title="Token usage">${escapeHtml(tokText)}</span>`)
  }

  const durText = formatDuration(meta.durationMs)
  if (durText) {
    pills.push(`<span class="mdr-jsonl-meta-pill" title="Duration">${escapeHtml(durText)}</span>`)
  }

  if (meta.startedAt) {
    pills.push(`<span class="mdr-jsonl-meta-pill mdr-jsonl-meta-pill--muted" title="${escapeHtml(meta.startedAt)}">${escapeHtml(formatTimestampShort(meta.startedAt))}</span>`)
  }

  if (meta.filteredProtocolCount > 0) {
    pills.push(
      `<span class="mdr-jsonl-meta-pill mdr-jsonl-meta-pill--muted">Filtered ${meta.filteredProtocolCount} protocol record${meta.filteredProtocolCount === 1 ? '' : 's'}</span>`,
    )
  }

  if (meta.skippedMalformedCount > 0) {
    const linesLabel = meta.skippedMalformedLines?.length
      ? formatSourceLinesLabel(meta.skippedMalformedLines)
      : ''
    const inlineLines =
      linesLabel && (meta.skippedMalformedLines?.length ?? 0) <= 3 ? ` (${escapeHtml(linesLabel)})` : ''
    const titleAttr = linesLabel ? ` title="Malformed JSON lines: ${escapeHtml(linesLabel)}"` : ''
    pills.push(
      `<span class="mdr-jsonl-meta-pill mdr-jsonl-meta-pill--warn" data-malformed-count="${meta.skippedMalformedCount}"${titleAttr}>Skipped ${meta.skippedMalformedCount} malformed line${meta.skippedMalformedCount === 1 ? '' : 's'}${inlineLines}</span>`,
    )
  }

  const titleText = meta.title || (meta.sessionId ? `Session ${meta.sessionId}` : `${meta.harnessLabel} Session`)
  const loadFullBtn =
    options.mode === 'view' && options.fullSessionFile
      ? `<button type="button" class="mdr-jsonl-action-btn mdr-jsonl-load-full-btn" data-action="load-full-transcript">Load ${escapeHtml(options.fullSessionFile)}</button>`
      : ''

  return `<header class="mdr-jsonl-header">
  <div class="mdr-jsonl-header-top">
    <span class="mdr-jsonl-badge mdr-jsonl-badge--harness">${escapeHtml(meta.harnessLabel)}</span>
    <span class="mdr-jsonl-title">${escapeHtml(titleText)}</span>
    ${loadFullBtn}
  </div>
  <div class="mdr-jsonl-meta-row">${pills.join('')}</div>
</header>`
}

function countFilterableItems(session: Session): { thinking: number; tools: number } {
  let thinking = 0
  let tools = 0
  for (const turn of session.turns) {
    for (const item of turn.items) {
      if (item.kind === 'thinking' || (item.kind === 'placeholder' && item.reason === 'encrypted_thinking')) {
        thinking++
      } else if (item.kind === 'tool') {
        tools++
      }
    }
  }
  return { thinking, tools }
}

function renderToolbar(session: Session, options: RenderSessionOptions): string {
  if (options.mode === 'export') return ''
  const showThinking = options.showThinking !== false
  const showTools = options.showTools !== false
  const counts = countFilterableItems(session)
  const thinkingBadge = counts.thinking > 0 ? ` <span class="mdr-jsonl-chip-count">${counts.thinking}</span>` : ''
  const toolsBadge = counts.tools > 0 ? ` <span class="mdr-jsonl-chip-count">${counts.tools}</span>` : ''
  const branches = session.meta.branches

  let branchControl = ''
  if (branches && branches.length > 1) {
    const active =
      session.meta.activeBranchId ?? branches.find((b) => b.isDefault)?.id ?? branches[0]?.id
    const branchOptions = branches
      .map(
        (b) =>
          `<option value="${escapeHtml(b.id)}"${active === b.id ? ' selected' : ''}>${escapeHtml(b.label)} (${b.entryCount})${b.isDefault ? ' ★' : ''}</option>`,
      )
      .join('')
    const allOption = `<option value="all"${active === 'all' ? ' selected' : ''}>All entries (linear)</option>`
    branchControl = `<label class="mdr-jsonl-branch-wrap"><span>Branch</span><select class="mdr-jsonl-branch-select" data-action="select-branch">${branchOptions}${allOption}</select></label>`
  }

  return `<div class="mdr-jsonl-toolbar">
  <div class="mdr-jsonl-toolbar-group">
    <button type="button" class="mdr-jsonl-chip${showThinking ? ' is-active' : ''}" data-filter="thinking" aria-pressed="${showThinking}">Thinking${thinkingBadge}</button>
    <button type="button" class="mdr-jsonl-chip${showTools ? ' is-active' : ''}" data-filter="tools" aria-pressed="${showTools}">Tools${toolsBadge}</button>
  </div>
  <div class="mdr-jsonl-toolbar-group">
    <button type="button" class="mdr-jsonl-chip" data-action="expand-all">Expand all</button>
    <button type="button" class="mdr-jsonl-chip" data-action="collapse-all">Collapse all</button>
    ${branchControl}
  </div>
</div>`
}

function renderTruncatedControl(truncated: boolean | undefined, options: RenderSessionOptions): string {
  if (!truncated) return ''
  const badge = `<span class="mdr-jsonl-pill mdr-jsonl-pill--warn">Truncated</span>`
  if (options.mode === 'view' && options.fullSessionFile) {
    return `${badge}<button type="button" class="mdr-jsonl-inline-action" data-action="load-full-transcript">Load full</button>`
  }
  return badge
}

export function renderMessageBodyHtml(
  item: UserTraceItem | AssistantTraceItem,
  options: Pick<RenderSessionOptions, 'mode' | 'expandedItemIds' | 'renderMarkdown'>,
): string {
  if (options.mode === 'export' || options.expandedItemIds?.has(item.id)) {
    return item.text.trim() ? options.renderMarkdown(item.text) : ''
  }

  const { preview, truncated, totalBytes } = truncateTextByBytes(item.text, DEFAULT_MESSAGE_PREVIEW_BYTES)
  const body = preview.trim() ? options.renderMarkdown(preview) : ''
  const control = truncated
    ? renderPreviewControl(item.id, 'Message', DEFAULT_MESSAGE_PREVIEW_BYTES, totalBytes, options.mode)
    : ''
  return body + control
}

function renderUserItem(item: UserTraceItem, options: RenderSessionOptions): string {
  const bodyHtml = renderMessageBodyHtml(item, options)
  const rawBtn = renderRawSourceButton(item.sourceLines, item.id, options.mode)
  const truncatedBadge = renderTruncatedControl(item.truncated, options)
  return `<div class="mdr-jsonl-item mdr-jsonl-item--user" data-item-id="${escapeHtml(item.id)}" data-item-kind="user">
  <div class="mdr-jsonl-item-head">
    <span class="mdr-jsonl-role mdr-jsonl-role--user">User</span>
    ${truncatedBadge}
    <span class="mdr-jsonl-head-spacer"></span>
    ${rawBtn}
  </div>
  ${bodyHtml ? `<div class="mdr-jsonl-markdown">${bodyHtml}</div>` : ''}
  ${renderMediaList(item.media)}
</div>`
}

function renderAssistantItem(item: AssistantTraceItem, options: RenderSessionOptions): string {
  const bodyHtml = renderMessageBodyHtml(item, options)
  const rawBtn = renderRawSourceButton(item.sourceLines, item.id, options.mode)
  const chips: string[] = []
  if (item.model) chips.push(`<span class="mdr-jsonl-pill">${escapeHtml(item.model)}</span>`)
  if (item.durationMs != null) chips.push(`<span class="mdr-jsonl-pill">${escapeHtml(formatDuration(item.durationMs))}</span>`)
  const tok = formatTokens(item.tokens)
  if (tok) chips.push(`<span class="mdr-jsonl-pill">${escapeHtml(tok)}</span>`)
  if (item.truncated) chips.push(renderTruncatedControl(item.truncated, options))

  return `<div class="mdr-jsonl-item mdr-jsonl-item--assistant" data-item-id="${escapeHtml(item.id)}" data-item-kind="assistant">
  <div class="mdr-jsonl-item-head">
    <span class="mdr-jsonl-role mdr-jsonl-role--assistant">Assistant</span>
    ${chips.join('')}
    <span class="mdr-jsonl-head-spacer"></span>
    ${rawBtn}
  </div>
  ${bodyHtml ? `<div class="mdr-jsonl-markdown">${bodyHtml}</div>` : ''}
</div>`
}

function renderThinkingItem(item: ThinkingTraceItem, options: RenderSessionOptions, lazy: boolean): string {
  const rawBtn = renderRawSourceButton(item.sourceLines, item.id, options.mode)
  const preview = item.encrypted && !item.text.trim()
    ? 'Encrypted reasoning'
    : extractFirstLineSummary(item.text, THINKING_PREVIEW_LENGTH) || 'Thinking'
  const durPill = item.durationMs != null ? `<span class="mdr-jsonl-pill">${escapeHtml(formatDuration(item.durationMs))}</span>` : ''
  const truncatedCtrl = renderTruncatedControl(item.truncated, options)
  const body = lazy
    ? ''
    : renderItemDetailHtml(item, {
        mode: options.mode,
        expandThresholdBytes: options.expandThresholdBytes,
        highlightCode: options.highlightCode,
      })

  return `<details class="mdr-jsonl-item mdr-jsonl-item--thinking mdr-jsonl-card${item.encrypted ? ' is-encrypted' : ''}" data-item-id="${escapeHtml(item.id)}" data-item-kind="thinking" data-lazy="${lazy ? 'true' : 'false'}">
  <summary class="mdr-jsonl-card-summary">
    <span class="mdr-jsonl-card-caret" aria-hidden="true">▸</span>
    <span class="mdr-jsonl-card-tag mdr-jsonl-card-tag--thinking">${item.encrypted ? 'Encrypted' : 'Thinking'}</span>
    <span class="mdr-jsonl-card-preview">${escapeHtml(preview)}</span>
    ${durPill}
    ${truncatedCtrl}
    ${rawBtn}
  </summary>
  <div class="mdr-jsonl-card-body">${body}</div>
</details>`
}

function renderToolItem(item: ToolTraceItem, options: RenderSessionOptions, lazy: boolean): string {
  const rawBtn = renderRawSourceButton(item.sourceLines, item.id, options.mode)
  const statusClass = item.isError ? 'is-error' : 'is-ok'
  const statusBadge = item.isError
    ? `<span class="mdr-jsonl-status mdr-jsonl-status--error" title="Error">ERR</span>`
    : `<span class="mdr-jsonl-status mdr-jsonl-status--ok" title="OK">OK</span>`

  const metaPills: string[] = []
  if (item.exitCode != null && item.exitCode !== 0) {
    metaPills.push(`<span class="mdr-jsonl-pill mdr-jsonl-pill--danger">exit ${item.exitCode}</span>`)
  }
  if (item.outputBytes != null && item.outputBytes > 0) {
    metaPills.push(`<span class="mdr-jsonl-pill">${escapeHtml(formatBytes(item.outputBytes))}</span>`)
  }
  if (item.durationMs != null) {
    metaPills.push(`<span class="mdr-jsonl-pill">${escapeHtml(formatDuration(item.durationMs))}</span>`)
  }
  if (item.media?.length) {
    metaPills.push(`<span class="mdr-jsonl-pill">img ×${item.media.length}</span>`)
  }
  if (item.truncated) {
    metaPills.push(renderTruncatedControl(item.truncated, options))
  }

  const body = lazy
    ? ''
    : renderItemDetailHtml(item, {
        mode: options.mode,
        expandThresholdBytes: options.expandThresholdBytes,
        highlightCode: options.highlightCode,
      })

  return `<details class="mdr-jsonl-item mdr-jsonl-item--tool mdr-jsonl-card ${statusClass}" data-item-id="${escapeHtml(item.id)}" data-item-kind="tool" data-lazy="${lazy ? 'true' : 'false'}">
  <summary class="mdr-jsonl-card-summary">
    <span class="mdr-jsonl-card-caret" aria-hidden="true">▸</span>
    ${statusBadge}
    <span class="mdr-jsonl-tool-name">${escapeHtml(item.toolName)}</span>
    <span class="mdr-jsonl-card-preview">${escapeHtml(item.summary)}</span>
    ${metaPills.join('')}
    ${rawBtn}
  </summary>
  <div class="mdr-jsonl-card-body">${body}</div>
</details>`
}

function renderMilestoneItem(item: MilestoneTraceItem, options: RenderSessionOptions): string {
  const rawBtn = renderRawSourceButton(item.sourceLines, item.id, options.mode)
  const truncatedCtrl = renderTruncatedControl(item.truncated, options)
  const detail = item.detail ? `<div class="mdr-jsonl-milestone-detail">${escapeHtml(item.detail)}</div>` : ''
  return `<div class="mdr-jsonl-item mdr-jsonl-item--milestone mdr-jsonl-milestone--${escapeHtml(item.variant)}" data-item-id="${escapeHtml(item.id)}" data-item-kind="milestone">
  <div class="mdr-jsonl-milestone-head">
    <span class="mdr-jsonl-milestone-badge">${escapeHtml(item.variant)}</span>
    <span class="mdr-jsonl-milestone-title">${escapeHtml(item.title)}</span>
    ${truncatedCtrl}
    <span class="mdr-jsonl-head-spacer"></span>
    ${rawBtn}
  </div>
  ${detail}
</div>`
}

function renderPlaceholderItem(item: PlaceholderTraceItem, options: RenderSessionOptions): string {
  const rawBtn = renderRawSourceButton(item.sourceLines, item.id, options.mode)
  const detail = item.detail ? `<span class="mdr-jsonl-placeholder-detail">${escapeHtml(item.detail)}</span>` : ''
  const loadFullBtn =
    options.mode === 'view' && item.reason === 'truncated' && options.fullSessionFile
      ? `<button type="button" class="mdr-jsonl-inline-action" data-action="load-full-transcript">Load full</button>`
      : ''

  return `<div class="mdr-jsonl-item mdr-jsonl-item--placeholder mdr-jsonl-placeholder--${escapeHtml(item.reason)}" data-item-id="${escapeHtml(item.id)}" data-item-kind="placeholder">
  <span class="mdr-jsonl-placeholder-label">${escapeHtml(item.label)}</span>
  ${detail}
  ${loadFullBtn}
  <span class="mdr-jsonl-head-spacer"></span>
  ${rawBtn}
</div>`
}

function isTraceItemVisible(
  item: TraceItem,
  filters: TraceItemFilters,
  mode: RenderSessionOptions['mode'] = 'view',
): boolean {
  if (item.kind === 'tool') return filters.showTools !== false
  if (item.kind === 'thinking') return filters.showThinking !== false
  if (item.kind === 'placeholder') {
    if (item.reason === 'encrypted_thinking') return filters.showThinking !== false
    if (item.reason === 'system_injected') return mode === 'view'
  }
  return true
}

function countTextBytes(text = '', limit = FIRST_PAGE_MAX_TEXT_BYTES + 1): number {
  return text.length >= limit ? limit : Math.min(getByteLength(text), limit)
}

function getPreviewTextBytes(item: TraceItem): number {
  switch (item.kind) {
    case 'user':
    case 'assistant':
      return countTextBytes(item.text, DEFAULT_MESSAGE_PREVIEW_BYTES)
    case 'thinking':
      return getByteLength(extractFirstLineSummary(item.text, THINKING_PREVIEW_LENGTH))
    case 'tool':
      return countTextBytes(item.toolName) + countTextBytes(item.summary)
    case 'milestone':
      return countTextBytes(item.title) + countTextBytes(item.detail)
    case 'placeholder':
      return countTextBytes(item.label) + countTextBytes(item.detail)
  }
}

export function getInitialTurnCount(turns: Turn[], filters: TraceItemFilters = {}): number {
  const maxTurns = turns.length > PAGINATION_TRIGGER_TURNS ? DEFAULT_PAGE_SIZE : turns.length
  let itemCount = 0
  let textBytes = 0
  for (let index = 0; index < maxTurns; index++) {
    for (const item of turns[index].items) {
      if (!isTraceItemVisible(item, filters)) continue
      itemCount++
      textBytes += getPreviewTextBytes(item)
      if (itemCount > FIRST_PAGE_MAX_ITEMS || textBytes > FIRST_PAGE_MAX_TEXT_BYTES) {
        // 不拆分 Turn，首屏至少显示第一个 Turn。
        return Math.max(1, index)
      }
    }
    if (itemCount === FIRST_PAGE_MAX_ITEMS || textBytes === FIRST_PAGE_MAX_TEXT_BYTES) {
      return index + 1
    }
  }
  return maxTurns
}

function renderTurn(turn: Turn, options: RenderSessionOptions, lazy: boolean): string {
  const renderedItems: string[] = []

  for (const item of turn.items) {
    if (!isTraceItemVisible(item, options, options.mode)) continue
    switch (item.kind) {
      case 'user':
        renderedItems.push(renderUserItem(item, options))
        break
      case 'assistant':
        renderedItems.push(renderAssistantItem(item, options))
        break
      case 'thinking':
        renderedItems.push(renderThinkingItem(item, options, lazy))
        break
      case 'tool':
        renderedItems.push(renderToolItem(item, options, lazy))
        break
      case 'milestone':
        renderedItems.push(renderMilestoneItem(item, options))
        break
      case 'placeholder':
        renderedItems.push(renderPlaceholderItem(item, options))
        break
    }
  }

  const ts = turn.timestamp ? `<time class="mdr-jsonl-turn-time" datetime="${escapeHtml(turn.timestamp)}">${escapeHtml(formatTimestampShort(turn.timestamp))}</time>` : ''
  return `<section class="mdr-jsonl-turn" id="${escapeHtml(turn.id)}" data-turn-index="${turn.index}">
  <div class="mdr-jsonl-turn-head">
    <span class="mdr-jsonl-turn-num">Turn ${turn.index}</span>
    ${ts}
  </div>
  <div class="mdr-jsonl-turn-items">${renderedItems.join('')}</div>
</section>`
}

export function renderTurnsHtml(turns: Turn[], options: RenderSessionOptions): string {
  const lazy = options.mode === 'export' ? false : (options.lazyDetails ?? true)
  return turns.map((t) => renderTurn(t, options, lazy)).join('')
}

export function renderPaginationHtml(renderedCount: number, totalCount: number, mode: 'view' | 'export'): string {
  const remaining = totalCount - renderedCount
  if (mode !== 'view' || remaining <= 0) return ''
  return `<div class="mdr-jsonl-pagination">
  <span class="mdr-jsonl-pagination-info">Showing ${renderedCount} of ${totalCount} turns</span>
  <div class="mdr-jsonl-pagination-actions">
    <button type="button" class="mdr-jsonl-action-btn" data-action="load-more">Load more (+${Math.min(DEFAULT_PAGE_SIZE, remaining)})</button>
    <button type="button" class="mdr-jsonl-action-btn" data-action="load-all">Load all (${totalCount})</button>
  </div>
</div>`
}

export function renderSessionHtml(session: Session, options: RenderSessionOptions): string {
  const mode = options.mode
  const resolvedFullSessionFile =
    mode !== 'view' || options.canLoadFullTranscript === false
      ? undefined
      : 'fullSessionFile' in options
        ? options.fullSessionFile
        : session.meta.fullSessionFile
  const effectiveOptions: RenderSessionOptions = {
    ...options,
    fullSessionFile: resolvedFullSessionFile,
  }

  const visibleTurns = mode === 'export'
    ? session.turns
    : session.turns.slice(0, Math.max(0, options.maxTurns ?? getInitialTurnCount(session.turns, options)))

  const bodyHtml =
    session.turns.length === 0
      ? `<div class="mdr-jsonl-empty">No turns found in this session.</div>`
      : `<div class="mdr-jsonl-turns">${renderTurnsHtml(visibleTurns, effectiveOptions)}</div>`

  const paginationHtml = renderPaginationHtml(visibleTurns.length, session.turns.length, mode)

  return `<div class="mdr-jsonl-session" data-harness="${escapeHtml(session.meta.harness)}" data-mode="${mode}">
${renderHeader(session, effectiveOptions)}
${renderToolbar(session, effectiveOptions)}
${bodyHtml}
${paginationHtml}
</div>`
}
