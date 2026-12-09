import { ADAPTERS } from './jsonl'
import type { HarnessId, ParsedLine, SniffedTitle } from './jsonl/types'
import { safeJsonParse } from './jsonl/utils'

export interface ExtractedSessionTitle extends SniffedTitle {
  harness: HarnessId
}

function* readRecords(text: string, isPartial: boolean): Generator<ParsedLine> {
  let lineNumber = 0
  for (const [, raw, lineEnding] of text.matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/g)) {
    lineNumber++
    if (!raw || (isPartial && !lineEnding)) continue
    const obj = safeJsonParse(raw)
    if (obj) yield { lineNumber, raw, obj }
  }
}

function* replaySample(sample: ParsedLine[], remaining: Generator<ParsedLine>): Generator<ParsedLine> {
  yield* sample
  yield* remaining
}

export function extractSessionTitleFromChunk(
  text: string,
  { isPartial = false }: { isPartial?: boolean } = {},
): ExtractedSessionTitle | null {
  const remaining = readRecords(text, isPartial)
  const sample: ParsedLine[] = []
  while (sample.length < 10) {
    const next = remaining.next()
    if (next.done) break
    sample.push(next.value)
  }

  const adapter = ADAPTERS.find((candidate) => candidate.detect(sample))
  if (!adapter) return null
  const title = adapter.sniffTitle(replaySample(sample, remaining))
  return title ? { ...title, harness: adapter.id } : null
}
