import type {
  HarnessAdapter,
  MediaAttachment,
  ParseInput,
  ParsedLine,
  PlaceholderTraceItem,
  Session,
  TokenStats,
  ToolTraceItem,
  TraceItem,
  Turn,
} from '../types'
import {
  addTokenStats,
  asNumber,
  asString,
  extractFirstLineSummary,
  getByteLength,
  isRecord,
  mergeSourceLines,
  normalizeMediaUri,
  stringifyToolArgs,
  summarizeTool,
} from '../utils'

function extractAgyText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function extractAgyError(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value
  if (isRecord(value)) {
    const msg = asString(value.message) || asString(value.error)
    if (msg && msg.trim()) return msg
    try {
      return JSON.stringify(value, null, 2)
    } catch {
      return String(value)
    }
  }
  return undefined
}

function extractWrapperTagNames(wrapperText: string): string[] {
  if (!wrapperText) return []
  const seen = new Set<string>()
  const re = /<([a-zA-Z][\w-]*)\b[^>]*>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(wrapperText)) !== null) {
    const tag = m[1]
    if (tag.toLowerCase() === 'user_request') continue
    if (!seen.has(tag)) {
      seen.add(tag)
      if (seen.size >= 4) break
    }
  }
  return Array.from(seen)
}

function extractUserRequest(rawContent: string): {
  text: string
  wrapperDetail?: string
} {
  if (!rawContent) return { text: '' }

  const closedRe = /<\s*user_request\s*>((?:(?!<\s*user_request\s*>)[\s\S])*?)<\/\s*user_request\s*>/gi
  let closedMatch: RegExpExecArray | null = null
  let nextClosed: RegExpExecArray | null
  while ((nextClosed = closedRe.exec(rawContent)) !== null) {
    closedMatch = nextClosed
  }
  if (closedMatch && closedMatch.index !== undefined) {
    const inner = closedMatch[1].trim()
    const before = rawContent.slice(0, closedMatch.index).trim()
    const after = rawContent.slice(closedMatch.index + closedMatch[0].length).trim()
    const wrapper = [before, after].filter(Boolean).join('\n')
    if (!wrapper) return { text: inner }
    const tags = extractWrapperTagNames(wrapper)
    const wrapperDetail = tags.length
      ? `Stripped wrapper: ${tags.map((t) => `<${t}>`).join(', ')}`
      : extractFirstLineSummary(wrapper, 80)
    return { text: inner, wrapperDetail }
  }

  // Fallback for compact truncation cutting off closing </user_request>
  const openRe = /<\s*user_request\s*>/gi
  let lastOpen: RegExpExecArray | null = null
  let m: RegExpExecArray | null
  while ((m = openRe.exec(rawContent)) !== null) {
    lastOpen = m
  }
  if (lastOpen && lastOpen.index !== undefined) {
    const inner = rawContent.slice(lastOpen.index + lastOpen[0].length).trim()
    const before = rawContent.slice(0, lastOpen.index).trim()
    if (!before) return { text: inner }
    const tags = extractWrapperTagNames(before)
    const wrapperDetail = tags.length
      ? `Stripped wrapper: ${tags.map((t) => `<${t}>`).join(', ')}`
      : extractFirstLineSummary(before, 80)
    return { text: inner, wrapperDetail }
  }

  return { text: rawContent }
}

function getTruncatedFields(obj: Record<string, unknown>): string[] {
  if (!Array.isArray(obj.truncated_fields)) return []
  return obj.truncated_fields.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
}

function extractMediaLabel(rawUri: string, fallback?: string): string {
  if (rawUri && !rawUri.startsWith('data:')) {
    const cleaned = rawUri.split(/[?#]/)[0].replace(/\/+$/, '')
    const base = cleaned.slice(cleaned.lastIndexOf('/') + 1)
    if (base) {
      try {
        return decodeURIComponent(base)
      } catch {
        return base
      }
    }
  }
  return fallback || 'image'
}

function extractAgyMedia(rawMedia: unknown): MediaAttachment[] {
  if (!Array.isArray(rawMedia)) return []
  const result: MediaAttachment[] = []
  for (const entry of rawMedia) {
    if (!isRecord(entry)) continue
    const mimeType = asString(entry.mime_type) || asString(entry.mimeType)
    const rawUri = asString(entry.uri) || asString(entry.url) || ''
    const data = asString(entry.data)
    const isNonImage = Boolean(mimeType && !mimeType.toLowerCase().startsWith('image/'))

    let src = ''
    if (!isNonImage) {
      if (data) {
        src = `data:${mimeType || 'image/png'};base64,${data}`
      } else if (rawUri) {
        src = normalizeMediaUri(rawUri, mimeType)
      }
    }

    const explicitLabel = asString(entry.label) || asString(entry.name)
    const baseLabel = explicitLabel || extractMediaLabel(rawUri, mimeType)
    const label = isNonImage && mimeType && !baseLabel.includes(mimeType) ? `${baseLabel} (${mimeType})` : baseLabel

    result.push({
      kind: 'image',
      src,
      mimeType,
      label,
      alt: baseLabel,
    })
  }
  return result
}

function extractAgyTokens(obj: Record<string, unknown>): TokenStats | undefined {
  const stats: TokenStats = {
    input: asNumber(obj.input_tokens),
    cacheRead: asNumber(obj.cache_read_tokens),
    cacheWrite: asNumber(obj.cache_write_tokens),
    output: asNumber(obj.output_tokens),
    total: asNumber(obj.total_tokens),
  }
  const hasAny = Object.values(stats).some((v) => v !== undefined)
  return hasAny ? stats : undefined
}

export const agyAdapter: HarnessAdapter = {
  id: 'agy',
  label: 'Agy',

  detect(sampleRecords: ParsedLine[]): boolean {
    return sampleRecords.some(
      ({ obj }) =>
        typeof obj.step_index === 'number' &&
        typeof obj.source === 'string' &&
        typeof obj.created_at === 'string',
    )
  },

  sniffTitle(records) {
    for (const { obj } of records) {
      if (obj.type !== 'USER_INPUT') continue
      const { text } = extractUserRequest(asString(obj.content) ?? '')
      const title = extractFirstLineSummary(text)
      if (title) return { title, source: 'first-user' }
    }
    return null
  },

  parse(input: ParseInput): Session {
    const { rawLines, records, skippedMalformedLines } = input

    let startedAt: string | undefined
    let endedAt: string | undefined
    let model: string | undefined
    let totalTokens: TokenStats | undefined
    let hasTruncatedFields = false
    const turns: Turn[] = []
    const pendingLeadingItems: TraceItem[] = []
    const pendingToolQueue: ToolTraceItem[] = []
    let itemCounter = 0
    const nextItemId = (prefix: string) => `${prefix}-${++itemCounter}`

    const flushLeadingItems = (target: Turn) => {
      if (pendingLeadingItems.length > 0) {
        target.items.unshift(...pendingLeadingItems)
        pendingLeadingItems.length = 0
      }
    }

    const ensureTurn = (timestamp?: string, fallbackSummary = 'Session'): Turn => {
      if (turns.length === 0) {
        const turn: Turn = {
          index: 1,
          id: 'turn-1',
          summary: fallbackSummary,
          timestamp,
          items: [],
        }
        flushLeadingItems(turn)
        turns.push(turn)
      }
      return turns[turns.length - 1]
    }

    for (const rec of records) {
      const { obj, lineNumber } = rec
      const recType = asString(obj.type)
      const recSource = asString(obj.source)
      const recStatus = asString(obj.status)
      const createdAt = asString(obj.created_at)
      if (createdAt) {
        if (!startedAt) startedAt = createdAt
        endedAt = createdAt
      }
      const truncatedFields = getTruncatedFields(obj)
      const isTruncated = truncatedFields.length > 0
      if (isTruncated) {
        hasTruncatedFields = true
      }

      if (recType === 'SYSTEM_MESSAGE') {
        const sysText = extractAgyText(obj.content)
        const placeholder: PlaceholderTraceItem = {
          kind: 'placeholder',
          id: nextItemId('ph'),
          reason: 'system_injected',
          label: recSource ? `System message (${recSource})` : 'System message',
          detail: sysText ? extractFirstLineSummary(sysText, 80) : undefined,
          timestamp: createdAt,
          sourceLines: [lineNumber],
          truncated: isTruncated || undefined,
        }
        if (turns.length === 0) {
          pendingLeadingItems.push(placeholder)
        } else {
          turns[turns.length - 1].items.push(placeholder)
        }
        continue
      }

      if (recType === 'USER_INPUT') {
        pendingToolQueue.length = 0
        const rawText = asString(obj.content) ?? ''
        const { text, wrapperDetail } = extractUserRequest(rawText)
        const media = extractAgyMedia(obj.media)
        const index = turns.length + 1
        const items: TraceItem[] = []
        if (wrapperDetail) {
          items.push({
            kind: 'placeholder',
            id: nextItemId('ph'),
            reason: 'system_injected',
            label: 'System instructions stripped from user input',
            detail: wrapperDetail,
            timestamp: createdAt,
            sourceLines: [lineNumber],
          })
        }
        items.push({
          kind: 'user',
          id: nextItemId('user'),
          text,
          media: media.length ? media : undefined,
          timestamp: createdAt,
          sourceLines: [lineNumber],
          truncated: isTruncated || undefined,
        })
        const summary =
          extractFirstLineSummary(text) ||
          (media.length ? `[Image attachment${media.length > 1 ? ` x${media.length}` : ''}]` : `Turn ${index}`)
        const turn: Turn = {
          index,
          id: `turn-${index}`,
          summary,
          timestamp: createdAt,
          items,
        }
        if (turns.length === 0) {
          flushLeadingItems(turn)
        }
        turns.push(turn)
        continue
      }

      if (recType === 'PLANNER_RESPONSE') {
        pendingToolQueue.length = 0
        const turn = ensureTurn(createdAt)
        const recModel = asString(obj.model)
        if (recModel) model = recModel
        const stepTokens = extractAgyTokens(obj)
        if (stepTokens) {
          totalTokens = addTokenStats(totalTokens, stepTokens)
        }

        const thinkingTruncated = truncatedFields.some((f) => f === 'thinking' || f.startsWith('thinking.'))
        const contentTruncated = truncatedFields.some((f) => f === 'content' || f.startsWith('content.'))
        const toolCallsTruncated = truncatedFields.some((f) => f === 'tool_calls' || f.startsWith('tool_calls'))
        const emittedItems: TraceItem[] = []

        const thinkingText = asString(obj.thinking)
        if (thinkingText && thinkingText.trim()) {
          const item: TraceItem = {
            kind: 'thinking',
            id: nextItemId('think'),
            text: thinkingText,
            timestamp: createdAt,
            sourceLines: [lineNumber],
            truncated: thinkingTruncated || undefined,
          }
          turn.items.push(item)
          emittedItems.push(item)
        }

        const contentText = asString(obj.content)
        if (contentText && contentText.trim()) {
          const item: TraceItem = {
            kind: 'assistant',
            id: nextItemId('asst'),
            text: contentText,
            model: recModel,
            tokens: stepTokens,
            timestamp: createdAt,
            sourceLines: [lineNumber],
            truncated: contentTruncated || undefined,
          }
          turn.items.push(item)
          emittedItems.push(item)
        }

        if (Array.isArray(obj.tool_calls)) {
          obj.tool_calls.forEach((rawCall, callIdx) => {
            if (!isRecord(rawCall)) return
            const toolName = asString(rawCall.name) || 'tool'
            const callId = asString(rawCall.id)
            const args = rawCall.args ?? rawCall.arguments
            const { text: argsText, lang: argsLang } = stringifyToolArgs(args, toolName)
            const isThisCallTruncated =
              truncatedFields.includes('tool_calls') ||
              truncatedFields.some((f) => f.startsWith(`tool_calls[${callIdx}]`) || f.startsWith(`tool_calls.${callIdx}`))
            const toolItem: ToolTraceItem = {
              kind: 'tool',
              id: nextItemId('tool'),
              toolName,
              callId,
              summary: summarizeTool(toolName, args),
              argsText,
              argsLang,
              timestamp: createdAt,
              sourceLines: [lineNumber],
              truncated: isThisCallTruncated || undefined,
            }
            turn.items.push(toolItem)
            pendingToolQueue.push(toolItem)
            emittedItems.push(toolItem)
          })
        }

        // Fallback: if truncated_fields named an unrecognized field, still flag emitted items
        if (isTruncated && !thinkingTruncated && !contentTruncated && !toolCallsTruncated) {
          for (const item of emittedItems) {
            item.truncated = true
          }
        }

        const plannerError = extractAgyError(obj.error)
        if (recStatus === 'ERROR' || plannerError) {
          turn.items.push({
            kind: 'milestone',
            id: nextItemId('ms'),
            variant: 'error',
            title: 'Planner error',
            detail: plannerError || recStatus,
            timestamp: createdAt,
            sourceLines: [lineNumber],
            truncated: isTruncated || undefined,
          })
        }
        continue
      }

      if (recType === 'GENERIC') {
        const outputText = extractAgyText(obj.content)
        const outputBytes = outputText ? getByteLength(outputText) : undefined
        const errorText = extractAgyError(obj.error)
        const isError = recStatus === 'ERROR' || Boolean(errorText)
        const media = extractAgyMedia(obj.media)

        if ((!recSource || recSource === 'MODEL') && pendingToolQueue.length > 0) {
          const toolItem = pendingToolQueue.shift()!
          toolItem.sourceLines = mergeSourceLines(toolItem.sourceLines, [lineNumber])
          if (outputText) {
            toolItem.outputText = outputText
            toolItem.outputBytes = outputBytes
          }
          if (isError) {
            toolItem.isError = true
            toolItem.errorMessage =
              errorText || (outputText ? extractFirstLineSummary(outputText, 160) : 'Tool execution error')
          }
          if (media.length) {
            toolItem.media = [...(toolItem.media ?? []), ...media]
          }
          if (isTruncated) {
            toolItem.truncated = true
          }
        } else {
          const turn = ensureTurn(createdAt)
          const toolName = asString(obj.tool_name) || asString(obj.name) || 'step'
          turn.items.push({
            kind: 'tool',
            id: nextItemId('tool'),
            toolName,
            summary:
              (outputText && extractFirstLineSummary(outputText, 96)) ||
              (errorText && extractFirstLineSummary(errorText, 96)) ||
              (media.length ? `[Image attachment${media.length > 1 ? ` x${media.length}` : ''}]` : toolName),
            outputText: outputText || undefined,
            outputBytes,
            isError: isError || undefined,
            errorMessage: isError
              ? errorText || (outputText ? extractFirstLineSummary(outputText, 160) : 'Step error')
              : undefined,
            media: media.length ? media : undefined,
            timestamp: createdAt,
            sourceLines: [lineNumber],
            truncated: isTruncated || undefined,
          })
        }
        continue
      }

      if (recType === 'ERROR_MESSAGE') {
        const turn = ensureTurn(createdAt)
        const errorDetail =
          extractAgyError(obj.error) || asString(obj.message) || extractAgyText(obj.content) || undefined
        turn.items.push({
          kind: 'milestone',
          id: nextItemId('ms'),
          variant: 'error',
          title: asString(obj.title) || 'Error',
          detail: errorDetail,
          timestamp: createdAt,
          sourceLines: [lineNumber],
          truncated: isTruncated || undefined,
        })
        continue
      }

      if (recType === 'CHECKPOINT') {
        const turn = ensureTurn(createdAt)
        const rawText = asString(obj.title) || asString(obj.summary) || extractAgyText(obj.content)
        const firstLine = rawText ? extractFirstLineSummary(rawText, 80) : ''
        const title = firstLine ? `Checkpoint: ${firstLine}` : 'Checkpoint'
        const detail = rawText && rawText.trim() !== firstLine ? rawText.trim() : undefined
        turn.items.push({
          kind: 'milestone',
          id: nextItemId('ms'),
          variant: 'checkpoint',
          title,
          detail,
          timestamp: createdAt,
          sourceLines: [lineNumber],
          truncated: isTruncated || undefined,
        })
        continue
      }
    }

    if (turns.length === 0 && pendingLeadingItems.length > 0) {
      ensureTurn(startedAt, 'System')
    }

    let durationMs: number | undefined
    if (startedAt && endedAt) {
      const startMs = Date.parse(startedAt)
      const endMs = Date.parse(endedAt)
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
        durationMs = endMs - startMs
      }
    }

    const filename = input.options.filename ?? ''
    const basename = filename.split(/[/\\]/).pop() ?? ''
    const fullSessionFile =
      hasTruncatedFields && /^transcript\.jsonl$/i.test(basename)
        ? 'transcript_full.jsonl'
        : undefined

    return {
      meta: {
        harness: 'agy',
        harnessLabel: 'Agy',
        model,
        startedAt,
        endedAt,
        durationMs,
        tokens: totalTokens,
        turnCount: turns.length,
        totalLines: rawLines.length,
        filteredProtocolCount: 0,
        skippedMalformedCount: skippedMalformedLines.length,
        skippedMalformedLines: skippedMalformedLines.length ? skippedMalformedLines : undefined,
        hasTruncatedFields,
        fullSessionFile,
      },
      turns,
      rawLines,
    }
  },
}
