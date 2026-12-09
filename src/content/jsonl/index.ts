import type { HarnessAdapter, ParseOptions, Session } from './types'
import { parseJsonlRecords } from './utils'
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

  return adapter.parse({
    rawLines,
    records,
    skippedMalformedLines,
    options,
  })
}

export * from './types'
export * from './utils'
export * from './render'
export * from './view'
