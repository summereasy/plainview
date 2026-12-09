import { ADAPTERS } from './jsonl'
import type { HarnessId, ParsedLine, Session, SniffedTitle } from './jsonl/types'
import { extractFirstLineSummary, safeJsonParse } from './jsonl/utils'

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

/** 从完整解析后的 Session 提取展示标题：显式标题优先，否则取首条真实用户输入（跳过 Session setup 等合成轮次）。 */
export function extractSessionTitleFromSession(session: Session): ExtractedSessionTitle | null {
  const explicit = session.meta.title?.trim()
  if (explicit) {
    return { title: explicit, source: 'explicit', harness: session.meta.harness }
  }

  let fallbackSummary: string | undefined
  for (const turn of session.turns) {
    const userItem = turn.items.find((item) => item.kind === 'user')
    if (!userItem) continue
    const summary = extractFirstLineSummary(userItem.text)
    if (summary) {
      return { title: summary, source: 'first-user', harness: session.meta.harness }
    }
    if (!fallbackSummary) {
      const turnSummary = turn.summary.trim()
      if (turnSummary) fallbackSummary = turnSummary
    }
  }

  return fallbackSummary ? { title: fallbackSummary, source: 'first-user', harness: session.meta.harness } : null
}
