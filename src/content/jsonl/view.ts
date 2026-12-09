import type { Session, TraceItem } from './types'
import {
  DEFAULT_PAGE_SIZE,
  PAGINATION_TRIGGER_TURNS,
  renderItemDetailHtml,
  renderPaginationHtml,
  renderSessionHtml,
  renderTurnsHtml,
} from './render'
import { formatSourceLinesLabel, sliceRawJsonForLines } from './utils'

const COPY_SVG = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg>`
const SUCCESS_SVG = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>`
const COPY_BTN_HTML = `<button type="button" class="md-reader__btn md-reader__btn--copy" title="Copy"><span class="md-reader__copy-icon">${COPY_SVG}</span><span class="md-reader__copy-success">${SUCCESS_SVG}</span></button>`

export interface SessionViewState {
  showThinking: boolean
  showTools: boolean
  renderedTurns: number
  showingAll: boolean
  branchId?: string
  followingDefaultBranch: boolean
  openItemIds: string[]
  fullOutputItemIds: string[]
}

export interface MountSessionViewOptions {
  container: HTMLElement
  session: Session
  rawText: string
  filename?: string
  initialState?: Partial<SessionViewState>
  renderMarkdown: (md: string) => string
  highlightCode: (code: string, lang?: string) => string
  onBeforeRender?: () => void
  onReparseBranch?: (branchId: string) => Session | null
  onOpenSiblingFile?: (filename: string) => Promise<void>
  onTurnsRendered?: () => void
  onAfterRender?: () => void
}

export interface SessionViewController {
  getSession(): Session
  getState(): SessionViewState
  ensureTurnRendered(turnIndex: number): HTMLElement | null
  update(session: Session, rawText: string): void
  destroy(): void
}

function resolveRenderedTurns(
  totalTurns: number,
  prev?: { renderedTurns?: number; showingAll?: boolean },
): { renderedTurns: number; showingAll: boolean } {
  if (totalTurns <= PAGINATION_TRIGGER_TURNS) {
    return { renderedTurns: totalTurns, showingAll: true }
  }
  if (prev?.showingAll) {
    return { renderedTurns: totalTurns, showingAll: true }
  }
  if (typeof prev?.renderedTurns === 'number' && prev.renderedTurns > 0) {
    const clamped = Math.min(totalTurns, Math.max(DEFAULT_PAGE_SIZE, prev.renderedTurns))
    return { renderedTurns: clamped, showingAll: clamped >= totalTurns }
  }
  return { renderedTurns: DEFAULT_PAGE_SIZE, showingAll: false }
}

function isDefaultBranchId(session: Session, branchId?: string): boolean {
  const branches = session.meta.branches
  if (!branches || branches.length <= 1) return true
  if (!branchId) return true
  if (branchId === 'all') return false
  return Boolean(branches.find((b) => b.id === branchId)?.isDefault)
}

function buildItemIndex(session: Session): Map<string, TraceItem> {
  const map = new Map<string, TraceItem>()
  for (const turn of session.turns) {
    for (const item of turn.items) {
      map.set(item.id, item)
    }
  }
  return map
}

export function mountSessionView(options: MountSessionViewOptions): SessionViewController {
  const { container } = options
  let currentSession = options.session
  let itemMap = buildItemIndex(currentSession)

  const initialPagination = resolveRenderedTurns(currentSession.turns.length, options.initialState)
  const initialBranchId = options.initialState?.branchId ?? currentSession.meta.activeBranchId
  const openItemIds = new Set<string>(options.initialState?.openItemIds ?? [])
  const fullOutputItemIds = new Set<string>(options.initialState?.fullOutputItemIds ?? [])

  const state = {
    showThinking: options.initialState?.showThinking ?? true,
    showTools: options.initialState?.showTools ?? true,
    renderedTurns: initialPagination.renderedTurns,
    showingAll: initialPagination.showingAll,
    branchId: initialBranchId,
    followingDefaultBranch:
      options.initialState?.followingDefaultBranch ?? isDefaultBranchId(currentSession, initialBranchId),
  }

  function canLoadFullTranscript(): boolean {
    if (currentSession.meta.harness !== 'agy') return false
    if (!currentSession.meta.hasTruncatedFields) return false
    if (!options.onOpenSiblingFile) return false
    return /^transcript\.jsonl$/i.test(options.filename ?? '')
  }

  function hydrateDetails(detailsEl: HTMLDetailsElement, forceFullOutput = false): void {
    if (!forceFullOutput && detailsEl.dataset.lazy !== 'true') return
    const itemId = detailsEl.dataset.itemId
    if (!itemId) return
    const item = itemMap.get(itemId)
    if (!item) return
    const bodyEl = detailsEl.querySelector<HTMLElement>(':scope > .mdr-jsonl-card-body')
    if (!bodyEl) return
    bodyEl.innerHTML = renderItemDetailHtml(item, {
      mode: 'view',
      fullOutput: forceFullOutput || fullOutputItemIds.has(itemId),
      highlightCode: options.highlightCode,
    })
    detailsEl.dataset.lazy = 'false'
  }

  function restoreOpenCards(root: ParentNode = container): void {
    if (openItemIds.size === 0) return
    root.querySelectorAll<HTMLDetailsElement>('.mdr-jsonl-card').forEach((details) => {
      const itemId = details.dataset.itemId
      if (itemId && openItemIds.has(itemId)) {
        hydrateDetails(details)
        details.open = true
      }
    })
  }

  function render(notifyAfter = true): void {
    options.onBeforeRender?.()
    const maxTurns =
      currentSession.turns.length > state.renderedTurns ? state.renderedTurns : undefined

    container.innerHTML = renderSessionHtml(currentSession, {
      mode: 'view',
      showThinking: state.showThinking,
      showTools: state.showTools,
      maxTurns,
      lazyDetails: true,
      renderMarkdown: options.renderMarkdown,
      highlightCode: options.highlightCode,
      canLoadFullTranscript: canLoadFullTranscript(),
    })

    restoreOpenCards()

    if (notifyAfter) {
      options.onAfterRender?.()
    }
  }

  function appendTurns(fromCount: number, toCount: number): void {
    const turnsEl = container.querySelector<HTMLElement>('.mdr-jsonl-turns')
    const sessionEl = container.querySelector<HTMLElement>('.mdr-jsonl-session')
    if (!turnsEl || !sessionEl) {
      render(false)
      options.onTurnsRendered?.()
      return
    }

    const slice = currentSession.turns.slice(fromCount, toCount)
    if (slice.length > 0) {
      const html = renderTurnsHtml(slice, {
        mode: 'view',
        showThinking: state.showThinking,
        showTools: state.showTools,
        lazyDetails: true,
        renderMarkdown: options.renderMarkdown,
        highlightCode: options.highlightCode,
        canLoadFullTranscript: canLoadFullTranscript(),
      })
      turnsEl.insertAdjacentHTML('beforeend', html)
      if (openItemIds.size > 0) {
        restoreOpenCards(turnsEl)
      }
    }

    const existingPagination = sessionEl.querySelector<HTMLElement>(':scope > .mdr-jsonl-pagination')
    const nextPaginationHtml = renderPaginationHtml(toCount, currentSession.turns.length, 'view')
    if (nextPaginationHtml) {
      if (existingPagination) {
        existingPagination.outerHTML = nextPaginationHtml
      } else {
        sessionEl.insertAdjacentHTML('beforeend', nextPaginationHtml)
      }
    } else {
      existingPagination?.remove()
    }

    options.onTurnsRendered?.()
  }

  function toggleRawDrawer(btn: HTMLButtonElement): void {
    const itemEl = btn.closest<HTMLElement>('.mdr-jsonl-item')
    if (!itemEl) return

    const itemId = btn.dataset.itemId || itemEl.dataset.itemId || ''
    const nextEl = itemEl.nextElementSibling as HTMLElement | null
    if (nextEl && nextEl.classList.contains('mdr-jsonl-raw-drawer') && nextEl.dataset.forItem === itemId) {
      const willOpen = nextEl.hidden
      nextEl.hidden = !willOpen
      btn.classList.toggle('is-open', willOpen)
      btn.setAttribute('aria-pressed', String(willOpen))
      return
    }

    const lineNumbers = (btn.dataset.rawLines || '')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0)

    const rawSlice = sliceRawJsonForLines(currentSession.rawLines, lineNumbers)
    const highlighted = options.highlightCode(rawSlice, 'json')
    const label = formatSourceLinesLabel(lineNumbers)

    const drawer = document.createElement('div')
    drawer.className = 'mdr-jsonl-raw-drawer'
    drawer.dataset.forItem = itemId
    drawer.innerHTML = `<div class="mdr-jsonl-raw-drawer-head"><span>Raw JSON (${label})</span><button type="button" class="mdr-jsonl-raw-close" aria-label="Close raw JSON">×</button></div><pre class="hljs-pre mdr-jsonl-raw-pre"><code class="hljs language-json" lang="json">${highlighted}</code>${COPY_BTN_HTML}</pre>`

    itemEl.insertAdjacentElement('afterend', drawer)
    btn.classList.add('is-open')
    btn.setAttribute('aria-pressed', 'true')
  }

  const handleToggle = (event: Event) => {
    const target = event.target
    if (target instanceof HTMLDetailsElement && target.classList.contains('mdr-jsonl-card')) {
      const itemId = target.dataset.itemId
      if (target.open) {
        if (itemId) openItemIds.add(itemId)
        hydrateDetails(target)
      } else {
        if (itemId) openItemIds.delete(itemId)
      }
    }
  }

  const handleClick = (event: MouseEvent) => {
    const target = event.target as HTMLElement | null
    if (!target) return

    const rawBtn = target.closest<HTMLButtonElement>('.mdr-jsonl-raw-btn')
    if (rawBtn && container.contains(rawBtn)) {
      event.preventDefault()
      event.stopPropagation()
      toggleRawDrawer(rawBtn)
      return
    }

    const rawCloseBtn = target.closest<HTMLButtonElement>('.mdr-jsonl-raw-close')
    if (rawCloseBtn && container.contains(rawCloseBtn)) {
      event.preventDefault()
      event.stopPropagation()
      const drawer = rawCloseBtn.closest<HTMLElement>('.mdr-jsonl-raw-drawer')
      if (drawer) {
        drawer.hidden = true
        const itemId = drawer.dataset.forItem
        if (itemId) {
          const btn = container.querySelector<HTMLButtonElement>(`.mdr-jsonl-raw-btn[data-item-id="${CSS.escape(itemId)}"]`)
          btn?.classList.remove('is-open')
          btn?.setAttribute('aria-pressed', 'false')
        }
      }
      return
    }

    const expandOutputBtn = target.closest<HTMLButtonElement>('.mdr-jsonl-expand-output')
    if (expandOutputBtn && container.contains(expandOutputBtn)) {
      event.preventDefault()
      event.stopPropagation()
      const itemId = expandOutputBtn.dataset.itemId
      const item = itemId ? itemMap.get(itemId) : undefined
      const bodyEl = expandOutputBtn.closest<HTMLElement>('.mdr-jsonl-card-body')
      if (item && bodyEl) {
        fullOutputItemIds.add(item.id)
        bodyEl.innerHTML = renderItemDetailHtml(item, {
          mode: 'view',
          fullOutput: true,
          highlightCode: options.highlightCode,
        })
      }
      return
    }

    const filterBtn = target.closest<HTMLButtonElement>('[data-filter]')
    if (filterBtn && container.contains(filterBtn)) {
      const kind = filterBtn.dataset.filter
      if (kind === 'thinking') {
        state.showThinking = !state.showThinking
        render(false)
        options.onTurnsRendered?.()
      } else if (kind === 'tools') {
        state.showTools = !state.showTools
        render(false)
        options.onTurnsRendered?.()
      }
      return
    }

    const actionBtn = target.closest<HTMLButtonElement>('[data-action]')
    if (actionBtn && container.contains(actionBtn)) {
      const action = actionBtn.dataset.action
      if (action === 'expand-all') {
        container.querySelectorAll<HTMLDetailsElement>('.mdr-jsonl-card').forEach((details) => {
          const itemId = details.dataset.itemId
          if (itemId) openItemIds.add(itemId)
          hydrateDetails(details)
          details.open = true
        })
      } else if (action === 'collapse-all') {
        openItemIds.clear()
        container.querySelectorAll<HTMLDetailsElement>('.mdr-jsonl-card').forEach((details) => {
          details.open = false
        })
      } else if (action === 'load-more') {
        const prevCount = state.renderedTurns
        state.renderedTurns = Math.min(currentSession.turns.length, state.renderedTurns + DEFAULT_PAGE_SIZE)
        state.showingAll = state.renderedTurns >= currentSession.turns.length
        appendTurns(prevCount, state.renderedTurns)
      } else if (action === 'load-all') {
        const prevCount = state.renderedTurns
        state.renderedTurns = currentSession.turns.length
        state.showingAll = true
        appendTurns(prevCount, state.renderedTurns)
      } else if (action === 'load-full-transcript') {
        event.preventDefault()
        event.stopPropagation()
        void options.onOpenSiblingFile?.('transcript_full.jsonl')
      }
    }
  }

  const handleChange = (event: Event) => {
    const target = event.target as HTMLElement | null
    if (!(target instanceof HTMLSelectElement)) return
    if (target.dataset.action !== 'select-branch') return
    const nextBranchId = target.value
    const reparsed = options.onReparseBranch?.(nextBranchId)
    if (!reparsed) return
    currentSession = reparsed
    itemMap = buildItemIndex(currentSession)
    state.branchId = nextBranchId
    state.followingDefaultBranch = isDefaultBranchId(currentSession, nextBranchId)
    openItemIds.clear()
    fullOutputItemIds.clear()
    const nextPagination = resolveRenderedTurns(currentSession.turns.length)
    state.renderedTurns = nextPagination.renderedTurns
    state.showingAll = nextPagination.showingAll
    render(true)
  }

  const handleMediaError = (event: Event) => {
    const target = event.target
    if (!(target instanceof HTMLImageElement) || !target.classList.contains('mdr-jsonl-media-img')) return
    const figure = target.closest('.mdr-jsonl-media-item')
    const label = target.getAttribute('alt') || target.getAttribute('src') || 'Image'
    const fallback = document.createElement('div')
    fallback.className = 'mdr-jsonl-media-missing'
    fallback.textContent = `Image unavailable (${label})`
    if (figure) {
      figure.replaceWith(fallback)
    } else {
      target.replaceWith(fallback)
    }
  }

  container.addEventListener('toggle', handleToggle, true)
  container.addEventListener('click', handleClick)
  container.addEventListener('change', handleChange)
  container.addEventListener('error', handleMediaError, true)

  render(false)

  return {
    getSession() {
      return currentSession
    },
    getState(): SessionViewState {
      return {
        ...state,
        openItemIds: Array.from(openItemIds),
        fullOutputItemIds: Array.from(fullOutputItemIds),
      }
    },
    ensureTurnRendered(turnIndex: number) {
      const pos = currentSession.turns.findIndex((t) => t.index === turnIndex)
      const neededCount = pos >= 0 ? pos + 1 : turnIndex
      if (neededCount > state.renderedTurns) {
        const prevCount = state.renderedTurns
        state.renderedTurns = Math.min(
          currentSession.turns.length,
          Math.max(neededCount, state.renderedTurns + DEFAULT_PAGE_SIZE),
        )
        state.showingAll = state.renderedTurns >= currentSession.turns.length
        appendTurns(prevCount, state.renderedTurns)
      }
      return container.querySelector<HTMLElement>(`.mdr-jsonl-turn[data-turn-index="${turnIndex}"]`)
    },
    update(nextSession: Session, _nextRawText: string) {
      currentSession = nextSession
      itemMap = buildItemIndex(currentSession)
      const nextPagination = resolveRenderedTurns(currentSession.turns.length, state)
      state.renderedTurns = nextPagination.renderedTurns
      state.showingAll = nextPagination.showingAll
      state.branchId = nextSession.meta.activeBranchId ?? state.branchId
      render(false)
      options.onTurnsRendered?.()
    },
    destroy() {
      container.removeEventListener('toggle', handleToggle, true)
      container.removeEventListener('click', handleClick)
      container.removeEventListener('change', handleChange)
      container.removeEventListener('error', handleMediaError, true)
    },
  }
}
