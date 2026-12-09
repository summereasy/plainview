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
  summarizeTool,
} from '../utils'

const PROTOCOL_NOISE_TYPES = new Set([
  'attachment',
  'api-request',
  'api-request-blob',
  'api-request-shape',
  'atis-latch',
  'last-prompt',
  'queue-operation',
  'file-history-snapshot',
  'file-history-delta',
  'mode',
  'permission-mode',
  'tools-used',
])

const CLAUDE_DISTINCT_TYPES = new Set([
  ...PROTOCOL_NOISE_TYPES,
  'cost-state',
  'ai-title',
  'custom-title',
])

const CLAUDE_CONVERSATION_TYPES = new Set(['user', 'assistant', 'system'])

interface ClaudeTitles {
  custom?: string
  ai?: string
}

function collectClaudeTitle(obj: ParsedLine['obj'], titles: ClaudeTitles): boolean {
  if (obj.type === 'custom-title') {
    titles.custom = asString(obj.customTitle)?.trim() || asString(obj.title)?.trim() || titles.custom
    return true
  }
  if (obj.type === 'ai-title') {
    titles.ai = asString(obj.aiTitle)?.trim() || asString(obj.title)?.trim() || titles.ai
    return true
  }
  return false
}

function extractClaudeUserText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const texts: string[] = []
  for (const part of content) {
    if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') texts.push(part.text)
  }
  return texts.join('\n')
}

function extractImageBlock(block: Record<string, unknown>): MediaAttachment | null {
  if (block.type !== 'image') return null
  if (isRecord(block.source)) {
    const srcObj = block.source
    const mimeType = asString(srcObj.media_type) || asString(srcObj.mimeType) || 'image/png'
    const data = asString(srcObj.data)
    const url = asString(srcObj.url) || asString(srcObj.uri)
    const src = data
      ? `data:${mimeType};base64,${data}`
      : url
        ? normalizeMediaUri(url, mimeType)
        : ''
    return {
      kind: 'image',
      src,
      mimeType,
      label: mimeType,
    }
  }
  const mimeType = asString(block.mimeType) || asString(block.mime_type) || 'image/png'
  const data = asString(block.data)
  const url = asString(block.url) || asString(block.uri)
  const src = data
    ? `data:${mimeType};base64,${data}`
    : url
      ? normalizeMediaUri(url, mimeType)
      : ''
  return {
    kind: 'image',
    src,
    mimeType,
    label: mimeType,
  }
}

function extractToolResultContent(content: unknown): { text: string; media: MediaAttachment[] } {
  if (typeof content === 'string') {
    return { text: content, media: [] }
  }
  if (!Array.isArray(content)) {
    if (content === undefined || content === null) return { text: '', media: [] }
    try {
      return { text: JSON.stringify(content, null, 2), media: [] }
    } catch {
      return { text: String(content), media: [] }
    }
  }
  const texts: string[] = []
  const media: MediaAttachment[] = []
  for (const part of content) {
    if (typeof part === 'string') {
      texts.push(part)
      continue
    }
    if (!isRecord(part)) continue
    if (part.type === 'text' && typeof part.text === 'string') {
      texts.push(part.text)
    } else if (part.type === 'image') {
      const img = extractImageBlock(part)
      if (img) media.push(img)
    }
  }
  return { text: texts.join('\n'), media }
}

function extractClaudeUsage(usage: unknown): TokenStats | undefined {
  if (!isRecord(usage)) return undefined
  const input = asNumber(usage.input_tokens)
  const output = asNumber(usage.output_tokens)
  const cacheRead = asNumber(usage.cache_read_input_tokens)
  const cacheWrite = asNumber(usage.cache_creation_input_tokens)
  if (
    input === undefined &&
    output === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined
  ) {
    return undefined
  }
  const total = (input ?? 0) + (output ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total,
  }
}

function extractModelUsageTokens(modelUsage: unknown): { tokens?: TokenStats; firstModel?: string } {
  if (!isRecord(modelUsage)) return {}
  let acc: TokenStats | undefined
  let firstModel: string | undefined
  for (const [modelName, entry] of Object.entries(modelUsage)) {
    if (!firstModel) firstModel = modelName
    if (!isRecord(entry)) continue
    const input = asNumber(entry.inputTokens) ?? asNumber(entry.input_tokens)
    const output = asNumber(entry.outputTokens) ?? asNumber(entry.output_tokens)
    const cacheRead = asNumber(entry.cacheReadInputTokens) ?? asNumber(entry.cache_read_input_tokens)
    const cacheWrite =
      asNumber(entry.cacheCreationInputTokens) ?? asNumber(entry.cache_creation_input_tokens)
    const costUsd = asNumber(entry.costUSD) ?? asNumber(entry.costUsd)
    if (
      input !== undefined ||
      output !== undefined ||
      cacheRead !== undefined ||
      cacheWrite !== undefined ||
      costUsd !== undefined
    ) {
      const total =
        input !== undefined || output !== undefined || cacheRead !== undefined || cacheWrite !== undefined
          ? (input ?? 0) + (output ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
          : undefined
      acc = addTokenStats(acc, { input, output, cacheRead, cacheWrite, total, costUsd })
    }
  }
  return { tokens: acc, firstModel }
}

function extractSystemErrorDetail(obj: Record<string, unknown>): string | undefined {
  const parts: string[] = []
  if (Array.isArray(obj.hookErrors)) {
    for (const err of obj.hookErrors) {
      if (typeof err === 'string' && err.trim()) parts.push(err.trim())
      else if (isRecord(err)) parts.push(JSON.stringify(err))
    }
  }
  const errField = obj.error
  if (typeof errField === 'string' && errField.trim()) parts.push(errField.trim())
  else if (isRecord(errField)) parts.push(JSON.stringify(errField))

  const content = asString(obj.content) || asString(obj.message)
  if (content && content.trim() && !parts.includes(content.trim())) {
    parts.push(content.trim())
  }
  return parts.length ? parts.join('\n') : undefined
}

export const claudeAdapter: HarnessAdapter = {
  id: 'claude',
  label: 'Claude Code',

  detect(sampleRecords: ParsedLine[]): boolean {
    return sampleRecords.some(({ obj }) => {
      const recType = asString(obj.type)
      const hasSessionId = typeof obj.sessionId === 'string' && obj.sessionId.length > 0
      const hasParentUuid = 'parentUuid' in obj
      const hasIsSidechain = 'isSidechain' in obj

      if (hasParentUuid && hasIsSidechain) return true
      if (hasSessionId && (hasParentUuid || hasIsSidechain)) return true
      if (hasSessionId && recType && CLAUDE_DISTINCT_TYPES.has(recType)) return true
      if (
        hasSessionId &&
        recType &&
        CLAUDE_CONVERSATION_TYPES.has(recType) &&
        typeof obj.uuid === 'string' &&
        (isRecord(obj.message) || recType === 'system')
      ) {
        return true
      }
      return false
    })
  },

  sniffTitle(records) {
    const titles: ClaudeTitles = {}
    let firstUser = ''
    for (const { obj } of records) {
      if (collectClaudeTitle(obj, titles)) continue
      if (!firstUser && obj.type === 'user' && obj.isMeta !== true && isRecord(obj.message)) {
        firstUser = extractFirstLineSummary(extractClaudeUserText(obj.message.content))
      }
    }
    const title = titles.custom ?? titles.ai
    if (title) return { title, source: 'explicit' }
    return firstUser ? { title: firstUser, source: 'first-user' } : null
  },

  parse(input: ParseInput): Session {
    const { rawLines, records, skippedMalformedLines } = input

    let sessionId: string | undefined
    const titles: ClaudeTitles = {}
    let model: string | undefined
    let cwd: string | undefined
    let startedAt: string | undefined
    let endedAt: string | undefined
    let filteredProtocolCount = 0

    let costStateCostUsd: number | undefined
    let costStateDurationMs: number | undefined
    let costStateModelTokens: TokenStats | undefined

    const usageByMessageId = new Map<string, TokenStats>()
    const anonymousUsages: TokenStats[] = []

    const turns: Turn[] = []
    const pendingToolsById = new Map<string, ToolTraceItem>()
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
      const { obj, lineNumber } = rec
      const recType = asString(obj.type)
      const ts = asString(obj.timestamp)

      if (!sessionId) sessionId = asString(obj.sessionId)
      if (!cwd) cwd = asString(obj.cwd)
      if (ts) {
        if (!startedAt) startedAt = ts
        endedAt = ts
      }

      if (!recType) continue

      if (PROTOCOL_NOISE_TYPES.has(recType)) {
        filteredProtocolCount++
        continue
      }

      if (collectClaudeTitle(obj, titles)) continue

      if (recType === 'cost-state') {
        const usd = asNumber(obj.totalCostUSD) ?? asNumber(obj.totalCostUsd)
        if (usd !== undefined) costStateCostUsd = usd
        const dur = asNumber(obj.totalDuration) ?? asNumber(obj.totalDurationMs)
        if (dur !== undefined) costStateDurationMs = dur
        const { tokens, firstModel } = extractModelUsageTokens(obj.modelUsage)
        if (tokens) costStateModelTokens = tokens
        if (!model && firstModel) model = firstModel
        continue
      }

      if (recType === 'system') {
        const hasHookErrors = Array.isArray(obj.hookErrors) && obj.hookErrors.length > 0
        const isSystemError =
          obj.level === 'error' ||
          hasHookErrors ||
          obj.preventedContinuation === true ||
          obj.isError === true ||
          Boolean(obj.error)

        if (!isSystemError) {
          filteredProtocolCount++
          continue
        }

        const subtype = asString(obj.subtype)
        const turn = ensureTurn(ts, 'Session setup')
        turn.items.push({
          kind: 'milestone',
          id: nextItemId('ms'),
          variant: 'error',
          title: subtype ? `System error (${subtype})` : 'System error',
          detail: extractSystemErrorDetail(obj),
          timestamp: ts,
          sourceLines: [lineNumber],
        })
        continue
      }

      if (recType === 'user' && isRecord(obj.message)) {
        const content = obj.message.content

        if (obj.isMeta === true) {
          const turn = ensureTurn(ts, 'Session setup')
          const rawMetaText =
            typeof content === 'string'
              ? content
              : Array.isArray(content)
                ? content
                    .filter(isRecord)
                    .map((b) => asString(b.text) ?? '')
                    .filter(Boolean)
                    .join('\n')
                : ''
          turn.items.push({
            kind: 'placeholder',
            id: nextItemId('ph'),
            reason: 'system_injected',
            label: 'System-injected meta message',
            detail: extractFirstLineSummary(rawMetaText, 120) || undefined,
            timestamp: ts,
            sourceLines: [lineNumber],
          })
          continue
        }

        if (typeof content === 'string') {
          const index = turns.length + 1
          turns.push({
            index,
            id: `turn-${index}`,
            summary: extractFirstLineSummary(content) || `Turn ${index}`,
            timestamp: ts,
            items: [
              {
                kind: 'user',
                id: nextItemId('user'),
                text: content,
                timestamp: ts,
                sourceLines: [lineNumber],
              },
            ],
          })
          continue
        }

        if (Array.isArray(content)) {
          const userMedia: MediaAttachment[] = []

          for (const part of content) {
            if (!isRecord(part)) continue
            if (part.type === 'tool_result') {
              const toolUseId = asString(part.tool_use_id)
              const isError = Boolean(part.is_error)
              const { text: outputText, media } = extractToolResultContent(part.content)
              const outputBytes = outputText ? getByteLength(outputText) : undefined

              const matched = toolUseId ? pendingToolsById.get(toolUseId) : undefined
              if (matched) {
                matched.sourceLines = mergeSourceLines(matched.sourceLines, [lineNumber])
                matched.outputText = outputText
                matched.outputBytes = outputBytes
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
                  toolName: 'tool_result',
                  callId: toolUseId,
                  summary: toolUseId ? `tool_result (${toolUseId})` : 'tool_result',
                  outputText,
                  outputBytes,
                  isError: isError || undefined,
                  errorMessage: isError && outputText ? extractFirstLineSummary(outputText, 120) : undefined,
                  media: media.length ? media : undefined,
                  timestamp: ts,
                  sourceLines: [lineNumber],
                })
              }
            } else if (part.type === 'image') {
              const img = extractImageBlock(part)
              if (img) userMedia.push(img)
            }
          }

          const joinedText = extractClaudeUserText(content)
          if (joinedText.trim() || userMedia.length > 0) {
            const index = turns.length + 1
            const summary =
              extractFirstLineSummary(joinedText) ||
              (userMedia.length
                ? `[Image attachment${userMedia.length > 1 ? ` x${userMedia.length}` : ''}]`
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
                  text: joinedText,
                  media: userMedia.length ? userMedia : undefined,
                  timestamp: ts,
                  sourceLines: [lineNumber],
                },
              ],
            })
          }
        }
        continue
      }

      if (recType === 'assistant' && isRecord(obj.message)) {
        const msg = obj.message
        const msgModel = asString(msg.model)
        if (msgModel) model = msgModel

        const msgId = asString(msg.id)
        const msgUsage = extractClaudeUsage(msg.usage)
        if (msgUsage) {
          if (msgId) {
            usageByMessageId.set(msgId, msgUsage)
          } else {
            anonymousUsages.push(msgUsage)
          }
        }

        const thinkingDurationMs = asNumber(obj.thinkingDurationMs)
        const msgDurationMs = asNumber(obj.durationMs)
        const turn = ensureTurn(ts)
        const rawContent = msg.content
        const blocks: Record<string, unknown>[] =
          typeof rawContent === 'string'
            ? [{ type: 'text', text: rawContent }]
            : Array.isArray(rawContent)
              ? rawContent.filter(isRecord)
              : []

        let attachedStats = false
        for (const block of blocks) {
          const bType = asString(block.type)
          if (bType === 'thinking') {
            // Drop opaque signature; retain human-readable thinking text
            const thinkingText = asString(block.thinking) ?? asString(block.text) ?? ''
            if (thinkingText.trim()) {
              turn.items.push({
                kind: 'thinking',
                id: nextItemId('think'),
                text: thinkingText,
                durationMs: thinkingDurationMs,
                timestamp: ts,
                sourceLines: [lineNumber],
              })
            }
          } else if (bType === 'redacted_thinking') {
            turn.items.push({
              kind: 'thinking',
              id: nextItemId('think'),
              text: '',
              encrypted: true,
              durationMs: thinkingDurationMs,
              timestamp: ts,
              sourceLines: [lineNumber],
            })
          } else if (bType === 'text') {
            const text = asString(block.text) ?? ''
            if (text.trim()) {
              const item: TraceItem = {
                kind: 'assistant',
                id: nextItemId('asst'),
                text,
                model: msgModel,
                durationMs: !attachedStats ? msgDurationMs : undefined,
                tokens: !attachedStats ? msgUsage : undefined,
                timestamp: ts,
                sourceLines: [lineNumber],
              }
              attachedStats = true
              turn.items.push(item)
            }
          } else if (bType === 'tool_use') {
            const callId = asString(block.id)
            const toolName = asString(block.name) || 'tool'
            const toolInput = block.input
            const toolItem: ToolTraceItem = {
              kind: 'tool',
              id: nextItemId('tool'),
              toolName,
              callId,
              summary: summarizeTool(toolName, toolInput),
              rawArgs: toolInput,
              timestamp: ts,
              sourceLines: [lineNumber],
            }
            turn.items.push(toolItem)
            if (callId) {
              pendingToolsById.set(callId, toolItem)
            }
          }
        }

        if (obj.isApiErrorMessage === true || obj.error) {
          const errDetail =
            typeof obj.error === 'string'
              ? obj.error
              : isRecord(obj.error)
                ? JSON.stringify(obj.error)
                : 'API error'
          turn.items.push({
            kind: 'milestone',
            id: nextItemId('ms'),
            variant: 'error',
            title: 'Assistant error',
            detail: errDetail,
            timestamp: ts,
            sourceLines: [lineNumber],
          })
        }
      }
    }

    // Aggregate usage from deduplicated assistant messages (fallback to cost-state.modelUsage)
    let totalTokens: TokenStats | undefined
    for (const u of usageByMessageId.values()) {
      totalTokens = addTokenStats(totalTokens, u)
    }
    for (const u of anonymousUsages) {
      totalTokens = addTokenStats(totalTokens, u)
    }
    if (!totalTokens && costStateModelTokens) {
      totalTokens = { ...costStateModelTokens }
    }
    if (costStateCostUsd !== undefined) {
      totalTokens = { ...(totalTokens ?? {}), costUsd: costStateCostUsd }
    }

    let durationMs: number | undefined
    if (costStateDurationMs !== undefined) {
      durationMs = costStateDurationMs
    } else if (startedAt && endedAt) {
      const startMs = Date.parse(startedAt)
      const endMs = Date.parse(endedAt)
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
        durationMs = endMs - startMs
      }
    }

    return {
      meta: {
        harness: 'claude',
        harnessLabel: 'Claude Code',
        sessionId,
        title: titles.custom ?? titles.ai,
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
