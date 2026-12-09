import { ADAPTERS } from './jsonl'
import type { HarnessId, ParsedLine } from './jsonl/types'
import { asString, extractFirstLineSummary, isRecord, safeJsonParse } from './jsonl/utils'

export interface ExtractedSessionTitle {
  title: string
  source: 'explicit' | 'first-user'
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

function claudeTitle(obj: ParsedLine['obj']): string | undefined {
  if (obj.type === 'custom-title') return asString(obj.customTitle)?.trim() || asString(obj.title)?.trim()
  if (obj.type === 'ai-title') return asString(obj.aiTitle)?.trim() || asString(obj.title)?.trim()
}

function textContent(content: unknown, textTypes = ['text'], includeStrings = false): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''

  const parts: string[] = []
  for (const part of content) {
    if (includeStrings && typeof part === 'string') parts.push(part)
    if (isRecord(part) && textTypes.includes(asString(part.type)?.toLowerCase() ?? '') && typeof part.text === 'string') {
      parts.push(part.text)
    }
  }
  return parts.join('\n')
}

function codexPrompt(obj: ParsedLine['obj']): string {
  let content: unknown
  if (obj.type === 'event_msg' && isRecord(obj.payload) && obj.payload.type === 'item_completed') {
    const item = obj.payload.item
    if (isRecord(item) && item.type === 'UserMessage') content = item.content
  } else {
    const message = obj.type === 'response_item' ? obj.payload : obj
    if (isRecord(message) && message.type === 'message' && message.role === 'user') content = message.content
  }

  return textContent(content, ['text', 'input_text', 'output_text', 'summary_text'], true)
    .replace(/<environment_context\b[^>]*>[\s\S]*?(?:<\/environment_context\s*>|$)/gi, '')
}

function unwrapAgyPrompt(content: string): string {
  let start: number | undefined
  let lastClosed: string | undefined
  for (const match of content.matchAll(/<\s*(\/?)\s*user_request\s*>/gi)) {
    const [tag, closing] = match
    if (!closing) {
      start = match.index + tag.length
    } else if (start !== undefined) {
      lastClosed = content.slice(start, match.index)
      start = undefined
    }
  }
  if (lastClosed !== undefined) return lastClosed
  return start === undefined ? content : content.slice(start)
}

function firstUserText(harness: HarnessId, obj: ParsedLine['obj']): string {
  if (harness === 'codex') return codexPrompt(obj)
  if (harness === 'agy' && obj.type === 'USER_INPUT') return unwrapAgyPrompt(asString(obj.content) ?? '')
  if (harness === 'claude' && obj.type === 'user' && obj.isMeta !== true && isRecord(obj.message)) {
    return textContent(obj.message.content)
  }
  if (harness === 'pi' && obj.type === 'message' && isRecord(obj.message) && obj.message.role === 'user') {
    return textContent(obj.message.content)
  }
  if (harness === 'sts' && obj.type === 'message' && obj.role === 'user') {
    return textContent(obj.content, ['text'], true)
  }
  return ''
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

  const harness = ADAPTERS.find((adapter) => adapter.detect(sample))?.id ??
    (sample.some(({ obj }) => typeof obj.sessionId === 'string' && claudeTitle(obj)) ? 'claude' : undefined)
  if (!harness) return null

  if (harness === 'sts') {
    const header = sample[0]?.obj
    const title = asString(header?.title)?.trim() || asString(header?.name)?.trim()
    if (title) return { title, source: 'explicit', harness }
  }

  let explicit: string | undefined
  let custom: string | undefined
  let firstUser = ''
  for (const { obj } of replaySample(sample, remaining)) {
    if (harness === 'claude') {
      const title = claudeTitle(obj)
      if (title) {
        if (obj.type === 'custom-title') custom = title
        else explicit = title
      }
    }
    if (harness === 'pi' && obj.type === 'session_info') {
      explicit = asString(obj.name)?.trim() || explicit
    }
    firstUser ||= extractFirstLineSummary(firstUserText(harness, obj))
    if (firstUser && (harness === 'codex' || harness === 'agy' || harness === 'sts')) break
  }

  const title = custom ?? explicit
  if (title) return { title, source: 'explicit', harness }
  return firstUser ? { title: firstUser, source: 'first-user', harness } : null
}
