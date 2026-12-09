import type { ParsedLine, TokenStats } from './types'

const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null

export function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

export function asString(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

export function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

/** Split raw JSONL text into lines, dropping a single trailing empty line caused by final newline. */
export function splitLines(rawText: string): string[] {
  if (!rawText) return []
  const lines = rawText.split(/\r\n|\n|\r/)
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }
  return lines
}

/** Parse a JSON line and return it only if it is a non-null plain object. */
export function safeJsonParse(line: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(line)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return null
  } catch {
    return null
  }
}

export interface ParsedJsonlResult {
  rawLines: string[]
  records: ParsedLine[]
  skippedMalformedLines: number[]
}

/** Parse raw JSONL text line-by-line with fault tolerance and 1-based line tracking. */
export function parseJsonlRecords(rawText: string): ParsedJsonlResult {
  const rawLines = splitLines(rawText)
  const records: ParsedLine[] = []
  const skippedMalformedLines: number[] = []

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]
    if (!raw.trim()) continue
    const obj = safeJsonParse(raw)
    if (obj) {
      records.push({ lineNumber: i + 1, raw, obj })
    } else {
      skippedMalformedLines.push(i + 1)
    }
  }

  return { rawLines, records, skippedMalformedLines }
}

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function getByteLength(str: string): number {
  if (!str) return 0
  if (textEncoder) return textEncoder.encode(str).length
  return str.length
}

export function formatBytes(bytes?: number): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function formatCount(n: number): string {
  if (!Number.isFinite(n)) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`
  if (n >= 1_000) return `${(n / 1_000).toFixed(2)}k`
  return String(Math.round(n))
}

export function formatTokens(tokens?: TokenStats): string {
  if (!tokens) return ''
  const total =
    tokens.total ??
    ((tokens.input ?? 0) + (tokens.output ?? 0) + (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0))
  const parts: string[] = []
  if (total > 0) {
    parts.push(`${formatCount(total)} tok`)
  }
  const detail: string[] = []
  if (tokens.input != null && tokens.input > 0) detail.push(`in ${formatCount(tokens.input)}`)
  if (tokens.output != null && tokens.output > 0) detail.push(`out ${formatCount(tokens.output)}`)
  if (tokens.cacheRead != null && tokens.cacheRead > 0) detail.push(`cache ${formatCount(tokens.cacheRead)}`)
  if (detail.length && parts.length) {
    parts[0] += ` (${detail.join(' / ')})`
  }
  if (tokens.costUsd != null && tokens.costUsd > 0) {
    parts.push(`$${tokens.costUsd < 0.01 ? tokens.costUsd.toFixed(4) : tokens.costUsd.toFixed(2)}`)
  }
  return parts.join(' · ')
}

export function formatDuration(ms?: number): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  const secs = ms / 1000
  if (secs < 60) return `${secs.toFixed(secs < 10 ? 1 : 0)}s`
  const mins = Math.floor(secs / 60)
  const remSecs = Math.round(secs % 60)
  if (mins < 60) return remSecs > 0 ? `${mins}m ${remSecs}s` : `${mins}m`
  const hrs = Math.floor(mins / 60)
  const remMins = mins % 60
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`
}

export function addTokenStats(acc: TokenStats | undefined, next: TokenStats | undefined): TokenStats | undefined {
  if (!next) return acc
  const base: TokenStats = acc ? { ...acc } : {}
  let changed = false
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'total', 'costUsd'] as const) {
    const val = next[key]
    if (typeof val === 'number' && Number.isFinite(val)) {
      base[key] = (base[key] ?? 0) + val
      changed = true
    }
  }
  return changed ? base : acc
}

export function mergeSourceLines(a: number[], b: number[]): number[] {
  const set = new Set<number>([...a, ...b])
  return Array.from(set).sort((x, y) => x - y)
}

export function extractFirstLineSummary(text: string, maxLen = 88): string {
  if (!text) return ''
  const firstLine = text
    .split(/\r\n|\n|\r/)
    .map((line) => line.replace(/^#+\s*/, '').trim())
    .find((line) => line.length > 0)
  if (!firstLine) return ''
  if (firstLine.length <= maxLen) return firstLine
  return `${firstLine.slice(0, maxLen - 1).trimEnd()}…`
}

export function truncateTextByBytes(
  text: string,
  maxBytes: number,
): { preview: string; truncated: boolean; totalBytes: number } {
  const totalBytes = getByteLength(text)
  if (totalBytes <= maxBytes) {
    return { preview: text, truncated: false, totalBytes }
  }
  // Approximate char slice then refine by UTF-8 byte length
  let end = Math.min(text.length, maxBytes)
  while (end > 0 && getByteLength(text.slice(0, end)) > maxBytes) {
    end = Math.floor(end * 0.9)
  }
  return { preview: text.slice(0, end), truncated: true, totalBytes }
}

export function normalizeMediaUri(uri: string, mimeType?: string): string {
  const trimmed = uri.trim()
  if (!trimmed) return ''
  if (/^(data:|file:|https?:|blob:)/i.test(trimmed)) return trimmed
  if (trimmed.startsWith('/')) return `file://${encodeURI(trimmed)}`
  if (mimeType && /^[A-Za-z0-9+/=\s]+$/.test(trimmed) && trimmed.length > 32) {
    return `data:${mimeType};base64,${trimmed.replace(/\s+/g, '')}`
  }
  return trimmed
}

function pickFirstString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const v = obj[key]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return undefined
}

export function summarizeTool(toolName: string, args?: unknown): string {
  if (typeof args === 'string') {
    const trimmed = args.trim()
    if (!trimmed) return toolName
    // Try JSON parse if it looks like an object
    if (trimmed.startsWith('{')) {
      const parsed = safeJsonParse(trimmed)
      if (parsed) return summarizeTool(toolName, parsed)
    }
    return extractFirstLineSummary(trimmed, 96)
  }

  if (args && typeof args === 'object' && !Array.isArray(args)) {
    const record = args as Record<string, unknown>

    // Command execution tools
    const cmd = record.command ?? record.cmd ?? record.CommandLine
    if (typeof cmd === 'string' && cmd.trim()) {
      return extractFirstLineSummary(cmd, 96)
    }
    if (Array.isArray(cmd) && cmd.every((x) => typeof x === 'string')) {
      return extractFirstLineSummary(cmd.join(' '), 96)
    }

    // File path tools
    const path = pickFirstString(record, [
      'path',
      'file_path',
      'filePath',
      'Path',
      'AbsolutePath',
      'TargetFile',
      'file',
      'filename',
      'dir',
      'directory',
    ])
    if (path) {
      const offset = typeof record.offset === 'number' ? record.offset : record.StartLine
      const limit = typeof record.limit === 'number' ? record.limit : record.EndLine
      if (typeof offset === 'number' && typeof limit === 'number') {
        return `${path} (${offset}..${limit})`
      }
      return path
    }

    // Search / URL / query tools
    const query = pickFirstString(record, [
      'pattern',
      'query',
      'Query',
      'url',
      'Url',
      'uri',
      'prompt',
      'Prompt',
      'description',
      'toolSummary',
    ])
    if (query) {
      return extractFirstLineSummary(query, 96)
    }

    // Fallback: first short string field or keys list
    for (const [k, v] of Object.entries(record)) {
      if (typeof v === 'string' && v.trim()) {
        return `${k}: ${extractFirstLineSummary(v, 80)}`
      }
    }
    const keys = Object.keys(record)
    if (keys.length) return keys.slice(0, 4).join(', ')
  }

  return toolName
}

export function stringifyToolArgs(args: unknown, toolName?: string): { text?: string; lang?: string } {
  if (args === undefined || args === null) return {}
  if (typeof args === 'string') {
    const trimmed = args.trim()
    if (!trimmed) return {}
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return { text: JSON.stringify(JSON.parse(trimmed), null, 2), lang: 'json' }
      } catch {
        // fall through
      }
    }
    return { text: trimmed, lang: toolName && /bash|sh|shell|exec/i.test(toolName) ? 'bash' : undefined }
  }
  if (typeof args === 'object' && !Array.isArray(args)) {
    const rec = args as Record<string, unknown>
    const keys = Object.keys(rec)
    if (keys.length === 1 && (keys[0] === 'command' || keys[0] === 'cmd') && typeof rec[keys[0]] === 'string') {
      return { text: rec[keys[0]] as string, lang: 'bash' }
    }
  }
  try {
    return { text: JSON.stringify(args, null, 2), lang: 'json' }
  } catch {
    return { text: String(args) }
  }
}

export function formatSourceLinesLabel(sourceLines: number[]): string {
  if (!sourceLines.length) return ''
  const sorted = Array.from(new Set(sourceLines)).sort((a, b) => a - b)
  const ranges: string[] = []
  let start = sorted[0]
  let end = sorted[0]
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === end + 1) {
      end = sorted[i]
    } else {
      ranges.push(start === end ? `L${start}` : `L${start}-${end}`)
      start = end = sorted[i]
    }
  }
  ranges.push(start === end ? `L${start}` : `L${start}-${end}`)
  return ranges.join(', ')
}

export function sliceRawJsonForLines(rawLines: string[], sourceLines: number[]): string {
  const unique = Array.from(new Set(sourceLines))
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= rawLines.length)
    .sort((a, b) => a - b)

  const blocks = unique.map((lineNo) => {
    const raw = rawLines[lineNo - 1] ?? ''
    let formatted = raw
    try {
      formatted = JSON.stringify(JSON.parse(raw), null, 2)
    } catch {
      // keep raw text for malformed lines
    }
    return unique.length > 1 ? `// Line ${lineNo}\n${formatted}` : formatted
  })

  return blocks.join('\n\n')
}
