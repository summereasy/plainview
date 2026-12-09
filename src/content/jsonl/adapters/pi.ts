import type {
  HarnessAdapter,
  MediaAttachment,
  ParseInput,
  ParsedLine,
  Session,
  SessionBranch,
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
  formatTokens,
  getByteLength,
  isRecord,
  mergeSourceLines,
  normalizeMediaUri,
  stringifyToolArgs,
  summarizeTool,
} from '../utils'

const PROTOCOL_NOISE_TYPES = new Set([
  'custom',
  'thinking_level_change',
  'context_edit',
  'label',
])

const PI_DISTINCT_ENTRY_TYPES = new Set([
  ...PROTOCOL_NOISE_TYPES,
  'session_info',
  'model_change',
  'compaction',
  'branch_summary',
  'custom_message',
])

function extractPiSessionName(obj: ParsedLine['obj']): string | undefined {
  return asString(obj.name)?.trim() || undefined
}

function extractPiContent(content: unknown): { text: string; media: MediaAttachment[] } {
  if (typeof content === 'string') {
    return { text: content, media: [] }
  }
  if (!Array.isArray(content)) {
    return { text: '', media: [] }
  }
  const texts: string[] = []
  const media: MediaAttachment[] = []
  for (const part of content) {
    if (!isRecord(part)) continue
    if (part.type === 'text' && typeof part.text === 'string') {
      texts.push(part.text)
    } else if (part.type === 'image') {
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
        label: asString(part.name) || mimeType,
      })
    }
  }
  return { text: texts.join('\n'), media }
}

function extractPiUsage(usage: unknown): TokenStats | undefined {
  if (!isRecord(usage)) return undefined
  const cost = isRecord(usage.cost) ? asNumber(usage.cost.total) : undefined
  const stats: TokenStats = {
    input: asNumber(usage.input),
    output: asNumber(usage.output),
    cacheRead: asNumber(usage.cacheRead),
    cacheWrite: asNumber(usage.cacheWrite),
    total: asNumber(usage.totalTokens),
    costUsd: cost,
  }
  const hasAny = Object.values(stats).some((v) => v !== undefined)
  return hasAny ? stats : undefined
}

function walkPathToRoot(leafId: string, entryMap: Map<string, ParsedLine>): ParsedLine[] {
  const path: ParsedLine[] = []
  const visited = new Set<string>()
  let curId: string | undefined = leafId
  while (curId && !visited.has(curId)) {
    visited.add(curId)
    const entry = entryMap.get(curId)
    if (!entry) break
    path.push(entry)
    const parentId = asString(entry.obj.parentId)
    curId = parentId || undefined
  }
  path.reverse()
  return path
}

function buildBranchLabel(path: ParsedLine[], leafId: string, index: number): string {
  // Prefer the last user message on this branch for a clear human-readable label
  for (let i = path.length - 1; i >= 0; i--) {
    const obj = path[i].obj
    if (obj.type === 'message' && isRecord(obj.message) && obj.message.role === 'user') {
      const { text } = extractPiContent(obj.message.content)
      const summary = extractFirstLineSummary(text, 48)
      if (summary) return `Branch ${index + 1}: ${summary}`
    }
  }
  return `Branch ${index + 1} (${leafId.slice(0, 8)})`
}

export const piAdapter: HarnessAdapter = {
  id: 'pi',
  label: 'Pi',

  detect(sampleRecords: ParsedLine[]): boolean {
    const first = sampleRecords[0]?.obj
    if (!first || first.type !== 'session') return false
    if ('harness' in first) return false

    const rest = sampleRecords.slice(1)
    // Never claim files whose message records carry a top-level string role (HF STS style)
    if (
      rest.some(
        ({ obj }) =>
          obj.type === 'message' && typeof obj.role === 'string' && !isRecord(obj.message),
      )
    ) {
      return false
    }

    if (typeof first.version === 'number') return true

    return rest.some(({ obj }) => {
      if (obj.type === 'message' && isRecord(obj.message)) return true
      if ('parentId' in obj) return true
      const recType = asString(obj.type)
      return Boolean(recType && PI_DISTINCT_ENTRY_TYPES.has(recType))
    })
  },

  sniffTitle(records) {
    let title: string | undefined
    let firstUser = ''
    for (const { obj } of records) {
      if (obj.type === 'session_info') title = extractPiSessionName(obj) ?? title
      if (!firstUser && obj.type === 'message' && isRecord(obj.message) && obj.message.role === 'user') {
        firstUser = extractFirstLineSummary(extractPiContent(obj.message.content).text)
      }
    }
    if (title) return { title, source: 'explicit' }
    return firstUser ? { title: firstUser, source: 'first-user' } : null
  },

  parse(input: ParseInput): Session {
    const { rawLines, records, skippedMalformedLines, options } = input
    const header = records.find((r) => r.obj.type === 'session')
    const sessionId = header ? asString(header.obj.id) : undefined
    const cwd = header ? asString(header.obj.cwd) : undefined
    let startedAt = header ? asString(header.obj.timestamp) : undefined
    let endedAt: string | undefined
    let title: string | undefined
    let model: string | undefined
    let totalTokens: TokenStats | undefined
    let totalDurationMs = 0
    let hasExplicitDuration = false
    let filteredProtocolCount = 0

    // Separate non-header records and build tree index
    const nonHeaderRecords = records.filter((r) => r !== header)
    const entryMap = new Map<string, ParsedLine>()
    const childrenMap = new Map<string, string[]>()

    for (const rec of nonHeaderRecords) {
      const id = asString(rec.obj.id)
      if (!id) continue
      entryMap.set(id, rec)
      const parentId = asString(rec.obj.parentId)
      if (parentId) {
        const list = childrenMap.get(parentId)
        if (list) list.push(id)
        else childrenMap.set(parentId, [id])
      }
    }

    // Detect leaf entries in file order
    const leaves: ParsedLine[] = []
    for (const rec of nonHeaderRecords) {
      const id = asString(rec.obj.id)
      if (!id) continue
      const children = childrenMap.get(id)
      if (!children || children.length === 0) {
        leaves.push(rec)
      }
    }

    let branches: SessionBranch[] | undefined
    let activeBranchId: string | undefined
    let activeRecords: ParsedLine[]

    if (leaves.length > 1) {
      const defaultLeafId = asString(leaves[leaves.length - 1].obj.id)!
      branches = leaves.map((leaf, idx) => {
        const leafId = asString(leaf.obj.id)!
        const path = walkPathToRoot(leafId, entryMap)
        return {
          id: leafId,
          label: buildBranchLabel(path, leafId, idx),
          entryCount: path.length,
          isDefault: leafId === defaultLeafId,
        }
      })

      if (options.branchId === 'all') {
        activeBranchId = 'all'
        activeRecords = nonHeaderRecords
      } else if (options.branchId && entryMap.has(options.branchId)) {
        activeBranchId = options.branchId
        activeRecords = walkPathToRoot(options.branchId, entryMap)
      } else {
        activeBranchId = defaultLeafId
        activeRecords = walkPathToRoot(defaultLeafId, entryMap)
      }
    } else {
      activeRecords = nonHeaderRecords
    }

    // Walk activeRecords to build Turns & TraceItems
    const turns: Turn[] = []
    const pendingToolsById = new Map<string, ToolTraceItem>()
    let itemCounter = 0
    const nextItemId = (prefix: string) => `${prefix}-${++itemCounter}`

    const ensureTurn = (timestamp?: string, fallbackSummary = 'Session'): Turn => {
      if (turns.length === 0) {
        const turn: Turn = {
          index: 1,
          id: 'turn-1',
          summary: fallbackSummary,
          timestamp,
          items: [],
        }
        turns.push(turn)
      }
      return turns[turns.length - 1]
    }

    for (const rec of activeRecords) {
      const { obj, lineNumber } = rec
      const recType = asString(obj.type)
      const recTimestamp = asString(obj.timestamp)
      if (recTimestamp) {
        if (!startedAt) startedAt = recTimestamp
        endedAt = recTimestamp
      }

      if (!recType) continue

      if (recType === 'session_info') {
        title = extractPiSessionName(obj) ?? title
        continue
      }

      if (PROTOCOL_NOISE_TYPES.has(recType)) {
        filteredProtocolCount++
        continue
      }

      if (recType === 'model_change') {
        const provider = asString(obj.provider)
        const modelId = asString(obj.modelId)
        if (modelId) model = modelId
        const displayModel = provider && modelId ? `${provider}/${modelId}` : modelId || provider || 'unknown'
        const turn = ensureTurn(recTimestamp, 'Session setup')
        turn.items.push({
          kind: 'milestone',
          id: nextItemId('ms'),
          variant: 'model',
          title: `Model switched to ${displayModel}`,
          timestamp: recTimestamp,
          sourceLines: [lineNumber],
        })
        continue
      }

      if (recType === 'compaction') {
        const summary = asString(obj.summary)
        const tokensBefore = asNumber(obj.tokensBefore)
        const titleText = tokensBefore
          ? `Context compacted (${formatTokens({ total: tokensBefore })} before)`
          : 'Context compacted'
        const turn = ensureTurn(recTimestamp)
        turn.items.push({
          kind: 'milestone',
          id: nextItemId('ms'),
          variant: 'compaction',
          title: titleText,
          detail: summary,
          timestamp: recTimestamp,
          sourceLines: [lineNumber],
        })
        continue
      }

      if (recType === 'branch_summary') {
        const summary = asString(obj.summary)
        const turn = ensureTurn(recTimestamp)
        turn.items.push({
          kind: 'milestone',
          id: nextItemId('ms'),
          variant: 'branch',
          title: 'Branch summary',
          detail: summary,
          timestamp: recTimestamp,
          sourceLines: [lineNumber],
        })
        continue
      }

      if (recType === 'custom_message') {
        if (obj.display === false) {
          filteredProtocolCount++
          continue
        }
        const customType = asString(obj.customType) || 'Notice'
        const detail =
          typeof obj.content === 'string'
            ? obj.content
            : obj.content !== undefined
              ? JSON.stringify(obj.content, null, 2)
              : undefined
        const turn = ensureTurn(recTimestamp)
        turn.items.push({
          kind: 'milestone',
          id: nextItemId('ms'),
          variant: 'info',
          title: customType,
          detail,
          timestamp: recTimestamp,
          sourceLines: [lineNumber],
        })
        continue
      }

      if (recType === 'message' && isRecord(obj.message)) {
        const msg = obj.message
        const role = asString(msg.role)
        const msgTs = asString(msg.timestamp) || recTimestamp

        if (role === 'system') {
          filteredProtocolCount++
          continue
        }

        if (role === 'user') {
          const { text, media } = extractPiContent(msg.content)
          const index = turns.length + 1
          const summary =
            extractFirstLineSummary(text) ||
            (media.length ? `[Image attachment${media.length > 1 ? ` x${media.length}` : ''}]` : `Turn ${index}`)
          const turn: Turn = {
            index,
            id: `turn-${index}`,
            summary,
            timestamp: msgTs,
            items: [
              {
                kind: 'user',
                id: nextItemId('user'),
                text,
                media: media.length ? media : undefined,
                timestamp: msgTs,
                sourceLines: [lineNumber],
              },
            ],
          }
          turns.push(turn)
          continue
        }

        if (role === 'assistant') {
          const turn = ensureTurn(msgTs)
          const msgModel = asString(msg.model)
          if (msgModel) model = msgModel
          const msgDuration = asNumber(msg.durationMs)
          if (msgDuration !== undefined) {
            totalDurationMs += msgDuration
            hasExplicitDuration = true
          }
          const msgTokens = extractPiUsage(msg.usage)
          if (msgTokens) {
            totalTokens = addTokenStats(totalTokens, msgTokens)
          }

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
              // Explicitly drop thinkingSignature; keep human-readable thinking text
              const thinkingText = asString(block.thinking) ?? asString(block.text) ?? ''
              if (thinkingText.trim()) {
                turn.items.push({
                  kind: 'thinking',
                  id: nextItemId('think'),
                  text: thinkingText,
                  timestamp: msgTs,
                  sourceLines: [lineNumber],
                })
              }
            } else if (bType === 'text') {
              const text = asString(block.text) ?? ''
              if (text.trim()) {
                const item: TraceItem = {
                  kind: 'assistant',
                  id: nextItemId('asst'),
                  text,
                  model: msgModel,
                  durationMs: !attachedStats ? msgDuration : undefined,
                  tokens: !attachedStats ? msgTokens : undefined,
                  timestamp: msgTs,
                  sourceLines: [lineNumber],
                }
                attachedStats = true
                turn.items.push(item)
              }
            } else if (bType === 'toolCall') {
              const callId = asString(block.id)
              const toolName = asString(block.name) || 'tool'
              const args = block.arguments
              const { text: argsText, lang: argsLang } = stringifyToolArgs(args, toolName)
              const toolItem: ToolTraceItem = {
                kind: 'tool',
                id: nextItemId('tool'),
                toolName,
                callId,
                summary: summarizeTool(toolName, args),
                argsText,
                argsLang,
                timestamp: msgTs,
                sourceLines: [lineNumber],
              }
              turn.items.push(toolItem)
              if (callId) {
                pendingToolsById.set(callId, toolItem)
              }
            }
          }

          const stopReason = asString(msg.stopReason)
          const errorMessage = asString(msg.errorMessage)
          if (stopReason === 'error' || errorMessage) {
            turn.items.push({
              kind: 'milestone',
              id: nextItemId('ms'),
              variant: 'error',
              title: 'Assistant error',
              detail: errorMessage || stopReason,
              timestamp: msgTs,
              sourceLines: [lineNumber],
            })
          }
          continue
        }

        if (role === 'toolResult') {
          const toolCallId = asString(msg.toolCallId)
          const toolName = asString(msg.toolName) || 'tool'
          const isError = Boolean(msg.isError)
          const durationMs = asNumber(msg.durationMs)
          const { text: outputText, media } = extractPiContent(msg.content)
          const outputBytes = outputText ? getByteLength(outputText) : undefined

          const matched = toolCallId ? pendingToolsById.get(toolCallId) : undefined
          if (matched) {
            matched.sourceLines = mergeSourceLines(matched.sourceLines, [lineNumber])
            matched.outputText = outputText
            matched.outputBytes = outputBytes
            if (isError) {
              matched.isError = true
              if (outputText) matched.errorMessage = extractFirstLineSummary(outputText, 120)
            }
            if (durationMs !== undefined) matched.durationMs = durationMs
            if (media.length) {
              matched.media = [...(matched.media ?? []), ...media]
            }
          } else {
            const turn = ensureTurn(msgTs)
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
              timestamp: msgTs,
              sourceLines: [lineNumber],
            })
          }
          continue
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
        harness: 'pi',
        harnessLabel: 'Pi',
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
        branches,
        activeBranchId,
      },
      turns,
      rawLines,
    }
  },
}
