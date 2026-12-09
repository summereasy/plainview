import type {
  HarnessAdapter,
  MediaAttachment,
  ParseInput,
  ParsedLine,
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

const STS_ROLES = new Set(['system', 'developer', 'user', 'assistant', 'tool'])

function extractStsSessionTitle(header?: ParsedLine['obj']): string | undefined {
  return asString(header?.title)?.trim() || asString(header?.name)?.trim() || undefined
}

function extractStsContent(content: unknown): {
  text: string
  thinkingTexts: string[]
  media: MediaAttachment[]
} {
  if (typeof content === 'string') {
    return { text: content, thinkingTexts: [], media: [] }
  }
  if (!Array.isArray(content)) {
    if (content === undefined || content === null) {
      return { text: '', thinkingTexts: [], media: [] }
    }
    try {
      return { text: JSON.stringify(content, null, 2), thinkingTexts: [], media: [] }
    } catch {
      return { text: String(content), thinkingTexts: [], media: [] }
    }
  }
  const texts: string[] = []
  const thinkingTexts: string[] = []
  const media: MediaAttachment[] = []

  for (const part of content) {
    if (typeof part === 'string') {
      texts.push(part)
      continue
    }
    if (!isRecord(part)) continue
    const pType = asString(part.type)
    if (pType === 'text' && typeof part.text === 'string') {
      texts.push(part.text)
    } else if (pType === 'thinking' || pType === 'reasoning') {
      const t = asString(part.thinking) ?? asString(part.reasoning) ?? asString(part.text)
      if (t && t.trim()) thinkingTexts.push(t)
    } else if (pType === 'image_url') {
      const url =
        typeof part.image_url === 'string'
          ? part.image_url
          : isRecord(part.image_url)
            ? asString(part.image_url.url)
            : undefined
      if (url) {
        media.push({
          kind: 'image',
          src: normalizeMediaUri(url),
          label: 'image',
        })
      }
    } else if (pType === 'image') {
      const mimeType = asString(part.mimeType) || asString(part.mime_type) || 'image/png'
      const data = asString(part.data)
      const url = asString(part.url) || asString(part.uri)
      const src = data
        ? `data:${mimeType};base64,${data}`
        : url
          ? normalizeMediaUri(url, mimeType)
          : ''
      media.push({
        kind: 'image',
        src,
        mimeType,
        label: mimeType,
      })
    }
  }

  return { text: texts.join('\n'), thinkingTexts, media }
}

function extractStsUsage(usage: unknown): TokenStats | undefined {
  if (!isRecord(usage)) return undefined
  const input = asNumber(usage.prompt_tokens) ?? asNumber(usage.input_tokens) ?? asNumber(usage.input)
  const output =
    asNumber(usage.completion_tokens) ?? asNumber(usage.output_tokens) ?? asNumber(usage.output)
  const cacheRead =
    asNumber(usage.cached_tokens) ??
    asNumber(usage.cache_read_input_tokens) ??
    asNumber(usage.cacheRead)
  const cacheWrite = asNumber(usage.cache_creation_input_tokens) ?? asNumber(usage.cacheWrite)
  const explicitTotal = asNumber(usage.total_tokens) ?? asNumber(usage.totalTokens) ?? asNumber(usage.total)
  const costUsd = asNumber(usage.cost_usd) ?? asNumber(usage.costUsd)

  if (
    input === undefined &&
    output === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined &&
    explicitTotal === undefined &&
    costUsd === undefined
  ) {
    return undefined
  }

  const total =
    explicitTotal ??
    (input !== undefined || output !== undefined || cacheRead !== undefined || cacheWrite !== undefined
      ? (input ?? 0) + (output ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
      : undefined)

  return { input, output, cacheRead, cacheWrite, total, costUsd }
}

export const stsAdapter: HarnessAdapter = {
  id: 'sts',
  label: 'HF STS',

  detect(sampleRecords: ParsedLine[]): boolean {
    const first = sampleRecords[0]?.obj
    if (!first || first.type !== 'session') return false
    if (typeof first.harness === 'string' && first.harness.trim().length > 0) {
      return true
    }
    // Reject Pi v3 headers (numeric version without harness)
    if (typeof first.version === 'number') return false
    // Simplified non-Pi header: require at least one STS message with top-level role
    return sampleRecords.slice(1).some(({ obj }) => {
      return (
        obj.type === 'message' &&
        typeof obj.role === 'string' &&
        STS_ROLES.has(obj.role) &&
        !isRecord(obj.message)
      )
    })
  },

  sniffTitle(records) {
    for (const { obj } of records) {
      if (obj.type === 'session') {
        const title = extractStsSessionTitle(obj)
        if (title) return { title, source: 'explicit' }
      }
      if (obj.type === 'message' && obj.role === 'user') {
        const title = extractFirstLineSummary(extractStsContent(obj.content).text)
        if (title) return { title, source: 'first-user' }
      }
    }
    return null
  },

  parse(input: ParseInput): Session {
    const { rawLines, records, skippedMalformedLines } = input

    const header = records.find((r) => r.obj.type === 'session')
    const sessionId = header
      ? asString(header.obj.id) || asString(header.obj.session_id)
      : undefined
    const title = extractStsSessionTitle(header?.obj)
    let model = header ? asString(header.obj.model) : undefined
    const cwd = header ? asString(header.obj.cwd) : undefined
    let startedAt = header
      ? asString(header.obj.timestamp) || asString(header.obj.created_at)
      : undefined
    let endedAt: string | undefined
    let totalTokens: TokenStats | undefined
    let totalDurationMs = 0
    let hasExplicitDuration = false
    let filteredProtocolCount = 0

    const turns: Turn[] = []
    const pendingToolsById = new Map<string, ToolTraceItem>()
    const unpairedTools: ToolTraceItem[] = []
    let itemCounter = 0
    const nextItemId = (prefix: string) => `${prefix}-${++itemCounter}`

    const ensureTurn = (timestamp?: string, fallbackSummary = 'Session'): Turn => {
      if (turns.length === 0) {
        turns.push({
          index: 1,
          id: 'turn-1',
          summary: fallbackSummary,
          timestamp,
          items: [],
        })
      }
      return turns[turns.length - 1]
    }

    for (const rec of records) {
      if (rec === header) continue
      const { obj, lineNumber } = rec
      const recType = asString(obj.type)
      const ts = asString(obj.timestamp) || asString(obj.created_at)
      if (ts) {
        if (!startedAt) startedAt = ts
        endedAt = ts
      }

      if (recType !== 'message') {
        filteredProtocolCount++
        continue
      }

      const role = asString(obj.role)
      if (!role) continue

      if (role === 'system' || role === 'developer') {
        filteredProtocolCount++
        continue
      }

      if (role === 'user') {
        const { text, media } = extractStsContent(obj.content)
        const index = turns.length + 1
        const summary =
          extractFirstLineSummary(text) ||
          (media.length
            ? `[Image attachment${media.length > 1 ? ` x${media.length}` : ''}]`
            : `Turn ${index}`)
        turns.push({
          index,
          id: `turn-${index}`,
          summary,
          timestamp: ts,
          items: [
            {
              kind: 'user',
              id: nextItemId('user'),
              text,
              media: media.length ? media : undefined,
              timestamp: ts,
              sourceLines: [lineNumber],
            },
          ],
        })
        continue
      }

      if (role === 'assistant') {
        const turn = ensureTurn(ts)
        const msgModel = asString(obj.model)
        if (msgModel) model = msgModel
        const msgDuration = asNumber(obj.durationMs) ?? asNumber(obj.duration_ms)
        if (msgDuration !== undefined) {
          totalDurationMs += msgDuration
          hasExplicitDuration = true
        }
        const msgUsage = extractStsUsage(obj.usage)
        if (msgUsage) {
          totalTokens = addTokenStats(totalTokens, msgUsage)
        }

        const topThinking = asString(obj.thinking) ?? asString(obj.reasoning_content)
        if (topThinking && topThinking.trim()) {
          turn.items.push({
            kind: 'thinking',
            id: nextItemId('think'),
            text: topThinking,
            timestamp: ts,
            sourceLines: [lineNumber],
          })
        }

        const { text, thinkingTexts } = extractStsContent(obj.content)
        for (const t of thinkingTexts) {
          turn.items.push({
            kind: 'thinking',
            id: nextItemId('think'),
            text: t,
            timestamp: ts,
            sourceLines: [lineNumber],
          })
        }

        if (text.trim()) {
          const item: TraceItem = {
            kind: 'assistant',
            id: nextItemId('asst'),
            text,
            model: msgModel ?? model,
            durationMs: msgDuration,
            tokens: msgUsage,
            timestamp: ts,
            sourceLines: [lineNumber],
          }
          turn.items.push(item)
        }

        if (Array.isArray(obj.tool_calls)) {
          for (const rawCall of obj.tool_calls) {
            if (!isRecord(rawCall)) continue
            const fn = isRecord(rawCall.function) ? rawCall.function : undefined
            const callId = asString(rawCall.id)
            const toolName = asString(fn?.name) || asString(rawCall.name) || 'tool'
            const rawArgs = fn ? fn.arguments : rawCall.arguments
            const { text: argsText, lang: argsLang } = stringifyToolArgs(rawArgs, toolName)
            const toolItem: ToolTraceItem = {
              kind: 'tool',
              id: nextItemId('tool'),
              toolName,
              callId,
              summary: summarizeTool(toolName, rawArgs),
              argsText,
              argsLang,
              timestamp: ts,
              sourceLines: [lineNumber],
            }
            turn.items.push(toolItem)
            unpairedTools.push(toolItem)
            if (callId) {
              pendingToolsById.set(callId, toolItem)
            }
          }
        }
        continue
      }

      if (role === 'tool') {
        const toolCallId = asString(obj.tool_call_id) || asString(obj.toolCallId)
        const toolName = asString(obj.name) || asString(obj.tool_name) || 'tool'
        const isError = Boolean(obj.is_error || obj.isError)
        const durationMs = asNumber(obj.durationMs) ?? asNumber(obj.duration_ms)
        const { text: outputText, media } = extractStsContent(obj.content)
        const outputBytes = outputText ? getByteLength(outputText) : undefined

        let matched: ToolTraceItem | undefined
        if (toolCallId) {
          matched = pendingToolsById.get(toolCallId)
          if (matched) {
            const idx = unpairedTools.indexOf(matched)
            if (idx !== -1) unpairedTools.splice(idx, 1)
          }
        } else if (unpairedTools.length > 0) {
          // Fallback when tool_call_id is omitted: pair with the last unpaired tool call
          matched = unpairedTools.pop()
        }

        if (matched) {
          matched.sourceLines = mergeSourceLines(matched.sourceLines, [lineNumber])
          matched.outputText = outputText
          matched.outputBytes = outputBytes
          if (durationMs !== undefined) matched.durationMs = durationMs
          if (isError) {
            matched.isError = true
            if (outputText) matched.errorMessage = extractFirstLineSummary(outputText, 120)
          }
          if (media.length) {
            matched.media = [...(matched.media ?? []), ...media]
          }
        } else {
          const turn = ensureTurn(ts)
          turn.items.push({
            kind: 'tool',
            id: nextItemId('tool'),
            toolName,
            callId: toolCallId,
            summary: summarizeTool(toolName),
            outputText,
            outputBytes,
            durationMs,
            isError: isError || undefined,
            errorMessage: isError && outputText ? extractFirstLineSummary(outputText, 120) : undefined,
            media: media.length ? media : undefined,
            timestamp: ts,
            sourceLines: [lineNumber],
          })
        }
      }
    }

    let durationMs: number | undefined
    if (hasExplicitDuration) {
      durationMs = totalDurationMs
    } else if (startedAt && endedAt) {
      const startMs = Date.parse(startedAt)
      const endMs = Date.parse(endedAt)
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
        durationMs = endMs - startMs
      }
    }

    return {
      meta: {
        harness: 'sts',
        harnessLabel: 'HF STS',
        sessionId,
        title,
        model,
        cwd,
        startedAt,
        endedAt,
        durationMs,
        tokens: totalTokens,
        turnCount: turns.length,
        totalLines: rawLines.length,
        filteredProtocolCount,
        skippedMalformedCount: skippedMalformedLines.length,
        skippedMalformedLines: skippedMalformedLines.length ? skippedMalformedLines : undefined,
      },
      turns,
      rawLines,
    }
  },
}
