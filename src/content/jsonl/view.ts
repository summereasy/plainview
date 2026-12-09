import type { RenderSessionOptions, Session, TraceItem } from './types'
import {
  DEFAULT_PAGE_SIZE,
  getInitialTurnCount,
  renderItemDetailHtml,
  renderMessageBodyHtml,
  renderPaginationHtml,
  renderRawDrawerHtml,
  renderSessionHtml,
  renderTurnsHtml,
} from './render'
import { formatSourceLinesLabel, sliceRawJsonForLines } from './utils'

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
  update(session: Session): void
  destroy(): void
}

function resolveRenderedTurns(
  session: Session,
  prev?: Partial<SessionViewState>,
): { renderedTurns: number; showingAll: boolean } {
  const totalTurns = session.turns.length
  if (prev?.showingAll) {
    return { renderedTurns: totalTurns, showingAll: true }
  }
  const firstPage = getInitialTurnCount(session.turns, prev)
  const renderedTurns = Math.min(totalTurns, Math.max(firstPage, prev?.renderedTurns ?? 0))
  return { renderedTurns, showingAll: renderedTurns >= totalTurns }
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

  const initialPagination = resolveRenderedTurns(currentSession, options.initialState)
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

  function getFullSessionFile(): string | undefined {
    if (!options.onOpenSiblingFile) return undefined
    return currentSession.meta.fullSessionFile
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

  function turnRenderOptions(): RenderSessionOptions {
    return {
      mode: 'view',
      showThinking: state.showThinking,
      showTools: state.showTools,
      lazyDetails: true,
      fullOutputItemIds,
      renderMarkdown: options.renderMarkdown,
      highlightCode: options.highlightCode,
      fullSessionFile: getFullSessionFile(),
    }
  }

  function render(notifyAfter = true): void {
    options.onBeforeRender?.()

    container.innerHTML = renderSessionHtml(currentSession, {
      ...turnRenderOptions(),
      maxTurns: state.renderedTurns,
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
      const html = renderTurnsHtml(slice, turnRenderOptions())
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
    const label = formatSourceLinesLabel(lineNumbers)

    const drawer = document.createElement('div')
    drawer.className = 'mdr-jsonl-raw-drawer'
    drawer.dataset.forItem = itemId
    drawer.innerHTML = renderRawDrawerHtml(rawSlice, label, options.highlightCode)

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
      if (item?.kind === 'user' || item?.kind === 'assistant') {
        const message = expandOutputBtn.closest<HTMLElement>('.mdr-jsonl-markdown')
        if (message) {
          fullOutputItemIds.add(item.id)
          message.innerHTML = renderMessageBodyHtml(item, turnRenderOptions())
          message.tabIndex = -1
          message.focus({ preventScroll: true })
          options.onTurnsRendered?.()
        }
        return
      }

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
        const fullFile = getFullSessionFile()
        if (fullFile) {
          void options.onOpenSiblingFile?.(fullFile)
        }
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
    const { showThinking, showTools } = state
    const nextPagination = resolveRenderedTurns(currentSession, { showThinking, showTools })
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
    update(nextSession: Session) {
      currentSession = nextSession
      itemMap = buildItemIndex(currentSession)
      const nextPagination = resolveRenderedTurns(currentSession, state)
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
