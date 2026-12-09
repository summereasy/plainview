import type { HarnessAdapter, ParseOptions, PlaceholderTraceItem, Session, TraceItem } from './types'
import { formatSourceLinesLabel, parseJsonlRecords } from './utils'
import { piAdapter } from './adapters/pi'
import { stsAdapter } from './adapters/sts'
import { codexAdapter } from './adapters/codex'
import { agyAdapter } from './adapters/agy'
import { claudeAdapter } from './adapters/claude'

/**
 * Ordered registry of Harness adapters.
 * Priority matters to disambiguate formats sharing similar top-level keys (e.g. Pi vs HF STS).
 */
export const ADAPTERS: readonly HarnessAdapter[] = [
  piAdapter,
  stsAdapter,
  codexAdapter,
  agyAdapter,
  claudeAdapter,
]

function minSourceLine(item: TraceItem): number {
  if (!item.sourceLines.length) return Infinity
  let min = item.sourceLines[0]
  for (let i = 1; i < item.sourceLines.length; i++) {
    if (item.sourceLines[i] < min) min = item.sourceLines[i]
  }
  return min
}

function attachMalformedLinePlaceholders(session: Session): void {
  const malformedLines = session.meta.skippedMalformedLines
  if (!malformedLines?.length || session.turns.length === 0) return

  const turnStarts = session.turns.map((turn) => {
    let min = Infinity
    for (const item of turn.items) {
      const m = minSourceLine(item)
      if (m < min) min = m
    }
    return min
  })

  // Group malformed lines that belong to the same (turnIdx, itemSlot) insertion point
  const grouped = new Map<number, Map<number, number[]>>()
  const sortedLines = [...malformedLines].sort((a, b) => a - b)

  for (const lineNo of sortedLines) {
    let targetTurnIdx = 0
    for (let i = 0; i < turnStarts.length; i++) {
      if (turnStarts[i] <= lineNo) {
        targetTurnIdx = i
      }
    }

    const items = session.turns[targetTurnIdx].items
    let slot = items.length
    for (let k = 0; k < items.length; k++) {
      if (minSourceLine(items[k]) > lineNo) {
        slot = k
        break
      }
    }

    let slotsForTurn = grouped.get(targetTurnIdx)
    if (!slotsForTurn) {
      slotsForTurn = new Map<number, number[]>()
      grouped.set(targetTurnIdx, slotsForTurn)
    }
    const existing = slotsForTurn.get(slot)
    if (existing) existing.push(lineNo)
    else slotsForTurn.set(slot, [lineNo])
  }

  let seq = 0
  for (const [turnIdx, slotsForTurn] of Array.from(grouped.entries()).sort((a, b) => a[0] - b[0])) {
    const entries = Array.from(slotsForTurn.entries()).sort((a, b) => a[0] - b[0])
    const placeholders: Array<{ slot: number; item: PlaceholderTraceItem }> = entries.map(([slot, lines]) => ({
      slot,
      item: {
        kind: 'placeholder',
        id: `ph-malformed-${++seq}`,
        reason: 'malformed_line',
        label:
          lines.length === 1
            ? 'Skipped malformed JSON line'
            : `Skipped ${lines.length} malformed JSON lines`,
        detail: formatSourceLinesLabel(lines),
        sourceLines: lines,
      },
    }))

    // Splice in descending slot order so earlier indices remain valid
    const items = session.turns[turnIdx].items
    for (let i = placeholders.length - 1; i >= 0; i--) {
      items.splice(placeholders[i].slot, 0, placeholders[i].item)
    }
  }
}

/**
 * Detect the Harness format from the first ~10 valid JSON object lines and normalize
 * the full JSONL document into a standard Session IR. Returns null if unrecognized.
 */
export function parseJsonlSession(rawText: string, options: ParseOptions = {}): Session | null {
  const { rawLines, records, skippedMalformedLines } = parseJsonlRecords(rawText)
  if (records.length === 0) return null

  const sampleRecords = records.slice(0, 10)
  const adapter = ADAPTERS.find((candidate) => candidate.detect(sampleRecords))
  if (!adapter) return null

  const session = adapter.parse({
    rawLines,
    records,
    skippedMalformedLines,
    options,
  })
  attachMalformedLinePlaceholders(session)
  return session
}

export * from './types'
export * from './utils'
export * from './render'
export * from './view'
