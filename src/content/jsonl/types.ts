import type { HarnessId } from '../../shared/types'

export type { HarnessId } from '../../shared/types'

export interface MediaAttachment {
  kind: 'image'
  src: string // data: URI or file:// URI or https:// URI
  mimeType?: string
  label?: string // filename or fallback text
  alt?: string
}

export interface TokenStats {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  total?: number
  costUsd?: number
}

export interface SessionBranch {
  id: string // leaf entry id
  label: string // human-readable label (e.g. prompt snippet / timestamp)
  entryCount: number
  isDefault: boolean
}

export interface SessionMeta {
  harness: HarnessId
  harnessLabel: string // 'Pi' | 'Codex' | 'Agy' | 'Claude Code' | 'HF STS'
  sessionId?: string
  title?: string
  model?: string
  cwd?: string
  startedAt?: string
  endedAt?: string
  durationMs?: number
  tokens?: TokenStats
  turnCount: number
  totalLines: number
  filteredProtocolCount: number
  skippedMalformedCount: number
  skippedMalformedLines?: number[] // 1-based line numbers
  branches?: SessionBranch[] // Pi branching
  activeBranchId?: string // branch id or 'all'
  hasTruncatedFields?: boolean // Session contains truncated fields
  fullSessionFile?: string // Sibling file with untruncated full session
}

export interface BaseTraceItem {
  id: string
  sourceLines: number[] // 1-based indices into session.rawLines
  timestamp?: string
  truncated?: boolean // e.g. Agy truncated_fields
}

export interface UserTraceItem extends BaseTraceItem {
  kind: 'user'
  text: string
  media?: MediaAttachment[]
}

export interface AssistantTraceItem extends BaseTraceItem {
  kind: 'assistant'
  text: string
  model?: string
  durationMs?: number
  tokens?: TokenStats
}

export interface ThinkingTraceItem extends BaseTraceItem {
  kind: 'thinking'
  text: string
  encrypted?: boolean // Codex encrypted reasoning without plaintext summary
  durationMs?: number
}

export interface ToolTraceItem extends BaseTraceItem {
  kind: 'tool'
  toolName: string
  callId?: string
  summary: string // Compact 1-line human-readable summary
  argsText?: string // Pretty-printed args or command string
  argsLang?: string // 'json' | 'bash' | 'diff' | ...
  rawArgs?: unknown // Formatted only when rendering tool details
  outputText?: string
  outputLang?: string
  outputBytes?: number // Byte size for >50KB truncation & badge
  exitCode?: number
  durationMs?: number
  isError?: boolean
  errorMessage?: string
  media?: MediaAttachment[]
}

export interface MilestoneTraceItem extends BaseTraceItem {
  kind: 'milestone'
  variant: 'error' | 'compaction' | 'model' | 'checkpoint' | 'branch' | 'info'
  title: string
  detail?: string
}

export interface PlaceholderTraceItem extends BaseTraceItem {
  kind: 'placeholder'
  reason:
    | 'system_injected'
    | 'encrypted_thinking'
    | 'malformed_line'
    | 'truncated'
    | 'media_unavailable'
    | 'omitted'
  label: string
  detail?: string
}

export type TraceItem =
  | UserTraceItem
  | AssistantTraceItem
  | ThinkingTraceItem
  | ToolTraceItem
  | MilestoneTraceItem
  | PlaceholderTraceItem

export interface Turn {
  index: number // 1-based turn number
  id: string // e.g. 'turn-1'
  summary: string // First line of user prompt (or fallback) for TOC
  timestamp?: string
  items: TraceItem[]
}

export interface Session {
  meta: SessionMeta
  turns: Turn[]
  rawLines: string[] // Shared 0-indexed array (sourceLines are 1-based: rawLines[n - 1])
}

export interface ParseOptions {
  branchId?: string // Pi branch selector ('all' or leaf id)
  filename?: string // Optional hint (e.g. 'transcript.jsonl')
}

export interface ParsedLine {
  lineNumber: number // 1-based
  raw: string
  obj: Record<string, unknown>
}

export interface ParseInput {
  rawLines: string[]
  records: ParsedLine[]
  skippedMalformedLines: number[]
  options: ParseOptions
}

export interface SniffedTitle {
  title: string
  source: 'explicit' | 'first-user'
}

export interface HarnessAdapter {
  readonly id: HarnessId
  readonly label: string
  detect(sampleRecords: ParsedLine[]): boolean
  sniffTitle(records: Iterable<ParsedLine>): SniffedTitle | null
  parse(input: ParseInput): Session
}

export interface RenderItemDetailOptions {
  mode: 'view' | 'export'
  expandThresholdBytes?: number // default 50 * 1024 (50 KB)
  fullOutput?: boolean
  highlightCode?: (code: string, lang?: string) => string
}

export interface RenderSessionOptions {
  mode: 'view' | 'export'
  showThinking?: boolean // default true (collapsed in view)
  showTools?: boolean // default true (collapsed in view)
  maxTurns?: number // pagination slice (e.g. 50 for >80 turns in view; undefined in export)
  lazyDetails?: boolean // true in view mode; false in export mode
  expandThresholdBytes?: number // default 50 * 1024 (50 KB)
  expandedItemIds?: ReadonlySet<string>
  renderMarkdown: (md: string) => string
  highlightCode?: (code: string, lang?: string) => string
  fullSessionFile?: string // Optional override for sibling full-session filename (defaults to session.meta.fullSessionFile)
  canLoadFullTranscript?: boolean // Backwards-compatible toggle (false suppresses sibling full-session actions)
}
