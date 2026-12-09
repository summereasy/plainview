import type {
  HarnessAdapter,
  MediaAttachment,
  ParseInput,
  ParsedLine,
  Session,
  TokenStats,
  ToolTraceItem,
  Turn,
} from '../types'
import {
  addTokenStats,
  asNumber,
  asString,
  extractFirstLineSummary,
  formatDuration,
  getByteLength,
  isRecord,
  mergeSourceLines,
  normalizeMediaUri,
  safeJsonParse,
  stringifyToolArgs,
  summarizeTool,
} from '../utils'

const TOP_LEVEL_NOISE_TYPES = new Set([
  'world_state',
  'inter_agent_communication_metadata',
  'history_mutation',
])

const EVENT_MSG_NOISE_TYPES = new Set([
  'token_count',
  'agent_reasoning',
  'user_message',
  'agent_message',
  'task_started',
  'task_complete',
  'thread_settings_applied',
])

const RESPONSE_ITEM_NOISE_TYPES = new Set([
  'additional_tools',
  'ghost_snapshot',
  'configuration_update',
])

function basenameOf(path: string): string {
  const parts = path.split(/[/\\]/)
  return parts[parts.length - 1] || path
}

function parseRustDurationMs(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) {
    return Math.round(v)
  }
  if (isRecord(v)) {
    const secs = asNumber(v.secs) ?? 0
    const nanos = asNumber(v.nanos) ?? 0
    if (v.secs !== undefined || v.nanos !== undefined) {
      return secs * 1000 + Math.round(nanos / 1_000_000)
    }
  }
  return undefined
}

function unwrapShellCommand(command: unknown): string {
  if (typeof command === 'string') return command.trim()
  if (Array.isArray(command)) {
    const parts = command.filter((x): x is string => typeof x === 'string')
    if (
      parts.length === 3 &&
      /(?:^|\/)(?:ba|z|da|a)?sh$/i.test(parts[0]) &&
      /^-[a-z]*c$/i.test(parts[1])
    ) {
      return parts[2].trim()
    }
    return parts.join(' ').trim()
  }
  return ''
}

function buildCommandSummary(cmdText: string, exitCode?: number, durationMs?: number): string {
  const parts: string[] = [extractFirstLineSummary(cmdText, 76) || 'shell']
  if (exitCode !== undefined) {
    parts.push(`exit ${exitCode}`)
  }
  const dur = formatDuration(durationMs)
  if (dur) {
    parts.push(dur)
  }
  return parts.join(' · ')
}

function isNewEnvelopeRecord(obj: Record<string, unknown>): boolean {
  if (!isRecord(obj.payload)) return false
  const type = asString(obj.type)
  if (type === 'session_meta' || type === 'turn_context' || type === 'token_usage_record') {
    return true
  }
  return typeof obj.ordinal === 'number' && (type === 'event_msg' || type === 'response_item')
}

function isNewCodexEnvelope(records: ParsedLine[]): boolean {
  return records.some((r) => isNewEnvelopeRecord(r.obj))
}

function isLegacyFlatCodex(records: ParsedLine[]): boolean {
  const first = records[0]?.obj
  if (!first) return false
  if ('type' in first) return false
  if (typeof first.instructions !== 'string') return false
  if ('git' in first) return true
  return records.slice(1).some((r) => {
    const o = r.obj
    return o.record_type === 'state' || o.type === 'function_call' || o.type === 'reasoning'
  })
}

function extractCodexTokenStats(obj: unknown): TokenStats | undefined {
  if (!isRecord(obj)) return undefined
  const stats: TokenStats = {
    input: asNumber(obj.input_tokens),
    output: asNumber(obj.output_tokens),
    cacheRead: asNumber(obj.cached_input_tokens) ?? asNumber(obj.cache_read_input_tokens),
    cacheWrite: asNumber(obj.cache_write_input_tokens),
    total: asNumber(obj.total_tokens),
  }
  const hasAny = Object.values(stats).some((v) => v !== undefined)
  if (!hasAny) return undefined
  const clean: TokenStats = {}
  if (stats.input !== undefined) clean.input = stats.input
  if (stats.output !== undefined) clean.output = stats.output
  if (stats.cacheRead !== undefined) clean.cacheRead = stats.cacheRead
  if (stats.cacheWrite !== undefined) clean.cacheWrite = stats.cacheWrite
  if (stats.total !== undefined) clean.total = stats.total
  return clean
}

function extractContentParts(content: unknown): { text: string; media: MediaAttachment[] } {
  if (typeof content === 'string') {
    return { text: content, media: [] }
  }
  if (!Array.isArray(content)) {
    return { text: '', media: [] }
  }
  const texts: string[] = []
  const media: MediaAttachment[] = []
  for (const part of content) {
    if (typeof part === 'string') {
      texts.push(part)
      continue
    }
    if (!isRecord(part)) continue
    const pType = (asString(part.type) ?? '').toLowerCase()
    if (pType === 'text' || pType === 'input_text' || pType === 'output_text' || pType === 'summary_text') {
      const t = asString(part.text)
      if (t) texts.push(t)
    } else if (pType === 'local_image') {
      const path = asString(part.path)
      if (path) {
        const label = basenameOf(path)
        media.push({
          kind: 'image',
          src: normalizeMediaUri(path),
          label,
          alt: label,
        })
      }
    } else if (pType === 'image' || pType === 'input_image') {
      const rawUrl = asString(part.image_url) ?? asString(part.url) ?? asString(part.uri)
      if (rawUrl) {
        media.push({
          kind: 'image',
          src: normalizeMediaUri(rawUrl),
          label: basenameOf(rawUrl),
        })
      }
    }
  }
  return { text: texts.join('\n'), media }
}

function getCodexUserContent(obj: ParsedLine['obj']): unknown {
  const payload = isRecord(obj.payload) ? obj.payload : undefined
  if (obj.type === 'event_msg' && payload?.type === 'item_completed') {
    const item = payload.item
    if (isRecord(item) && item.type === 'UserMessage') return item.content
  }
  const message = obj.type === 'response_item' ? payload : obj
  if (message?.type === 'message' && message.role === 'user') return message.content
}

function extractTextArray(value: unknown): string[] {
  if (typeof value === 'string') {
    return value.trim() ? [value] : []
  }
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry === 'string') {
      if (entry.trim()) out.push(entry)
    } else if (isRecord(entry)) {
      const t = asString(entry.text)
      if (t?.trim()) out.push(t)
    }
  }
  return out
}

function extractReasoningPlaintext(item: Record<string, unknown>): string {
  // Never read encrypted_content; extract only human-readable summary / plaintext fields
  const parts = [
    ...extractTextArray(item.summary_text),
    ...extractTextArray(item.summary),
    ...extractTextArray(item.raw_content),
    ...extractTextArray(item.content),
  ]
  return parts.join('\n\n').trim()
}

function extractMcpResult(result: unknown): { text?: string; isError?: boolean } {
  if (typeof result === 'string') {
    return { text: result }
  }
  if (!isRecord(result)) return {}
  if ('Err' in result) {
    const errVal = result.Err
    const text = typeof errVal === 'string' ? errVal : JSON.stringify(errVal, null, 2)
    return { text, isError: true }
  }
  const inner = isRecord(result.Ok) ? result.Ok : result
  const isError = inner.isError === true
  if (Array.isArray(inner.content)) {
    const { text } = extractContentParts(inner.content)
    if (text) return { text, isError: isError || undefined }
  }
  if (inner.structuredContent !== undefined) {
    return { text: JSON.stringify(inner.structuredContent, null, 2), isError: isError || undefined }
  }
  return { text: JSON.stringify(inner, null, 2), isError: isError || undefined }
}

function extractToolOutput(rawOutput: unknown): {
  text?: string
  media: MediaAttachment[]
  exitCode?: number
  durationMs?: number
  isError?: boolean
} {
  if (typeof rawOutput === 'string') {
    // Legacy Codex shell output is often JSON: { output, metadata: { exit_code, duration_seconds } }
    if (rawOutput.trimStart().startsWith('{')) {
      const parsed = safeJsonParse(rawOutput)
      if (parsed && typeof parsed.output === 'string' && isRecord(parsed.metadata)) {
        const exitCode = asNumber(parsed.metadata.exit_code)
        const durSecs = asNumber(parsed.metadata.duration_seconds)
        const durationMs = durSecs !== undefined ? Math.round(durSecs * 1000) : undefined
        const isError = exitCode !== undefined && exitCode !== 0
        return {
          text: parsed.output,
          media: [],
          exitCode,
          durationMs,
          isError: isError || undefined,
        }
      }
    }
    return { text: rawOutput, media: [] }
  }
  if (Array.isArray(rawOutput)) {
    const { text, media } = extractContentParts(rawOutput)
    return { text: text || undefined, media }
  }
  if (isRecord(rawOutput)) {
    return { text: JSON.stringify(rawOutput, null, 2), media: [] }
  }
  return { media: [] }
}

function computeDurationMs(startedAt?: string, endedAt?: string): number | undefined {
  if (!startedAt || !endedAt) return undefined
  const startMs = Date.parse(startedAt)
  const endMs = Date.parse(endedAt)
  if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
    return endMs - startMs
  }
  return undefined
}

export const codexAdapter: HarnessAdapter = {
  id: 'codex',
  label: 'Codex',

  detect(sampleRecords: ParsedLine[]): boolean {
    if (sampleRecords.length === 0) return false
    return isNewCodexEnvelope(sampleRecords) || isLegacyFlatCodex(sampleRecords)
  },

  sniffTitle(records) {
    for (const { obj } of records) {
      const content = getCodexUserContent(obj)
      if (content === undefined) continue
      const { text } = extractContentParts(content)
      const prompt = text.replace(/<environment_context\b[^>]*>[\s\S]*?(?:<\/environment_context\s*>|$)/gi, '')
      const title = extractFirstLineSummary(prompt)
      if (title) return { title, source: 'first-user' }
    }
    return null
  },

  parse(input: ParseInput): Session {
    const { rawLines, records, skippedMalformedLines } = input
    const isNew = isNewCodexEnvelope(records.slice(0, 10))

    let sessionId: string | undefined
    let cwd: string | undefined
    let model: string | undefined
    let startedAt: string | undefined
    let endedAt: string | undefined
    let latestThreadTokens: TokenStats | undefined
    let summedUsageTokens: TokenStats | undefined
    let fallbackTokenCountTokens: TokenStats | undefined
    let filteredProtocolCount = 0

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

    const pushUserTurn = (text: string, media: MediaAttachment[], lineNumber: number, timestamp?: string) => {
      const index = turns.length + 1
      const summary =
        extractFirstLineSummary(text) ||
        (media.length ? `[Image attachment${media.length > 1 ? ` x${media.length}` : ''}]` : `Turn ${index}`)
      turns.push({
        index,
        id: `turn-${index}`,
        summary,
        timestamp,
        items: [
          {
            kind: 'user',
            id: nextItemId('user'),
            text,
            media: media.length ? media : undefined,
            timestamp,
            sourceLines: [lineNumber],
          },
        ],
      })
    }

    const pushReasoningItem = (item: Record<string, unknown>, lineNumber: number, ts?: string) => {
      const plaintext = extractReasoningPlaintext(item)
      const turn = ensureTurn(ts)
      if (plaintext) {
        turn.items.push({
          kind: 'thinking',
          id: nextItemId('think'),
          text: plaintext,
          timestamp: ts,
          sourceLines: [lineNumber],
        })
      } else {
        turn.items.push({
          kind: 'thinking',
          id: nextItemId('think'),
          text: '',
          encrypted: true,
          timestamp: ts,
          sourceLines: [lineNumber],
        })
      }
    }

    const pushCallItem = (
      toolName: string,
      callId: string | undefined,
      rawArgs: unknown,
      lineNumber: number,
      ts?: string,
    ) => {
      const turn = ensureTurn(ts)
      let parsedArgs: unknown = rawArgs
      if (typeof rawArgs === 'string' && rawArgs.trimStart().startsWith('{')) {
        const parsed = safeJsonParse(rawArgs)
        if (parsed) parsedArgs = parsed
      }

      let argsText: string | undefined
      let argsLang: string | undefined
      let summary: string

      if (toolName === 'shell' && isRecord(parsedArgs) && parsedArgs.command !== undefined) {
        const cmd = unwrapShellCommand(parsedArgs.command)
        argsText = cmd || undefined
        argsLang = cmd ? 'bash' : undefined
        summary = extractFirstLineSummary(cmd, 88) || 'shell'
      } else {
        const formatted = stringifyToolArgs(parsedArgs, toolName)
        argsText = formatted.text
        argsLang = formatted.lang
        summary = summarizeTool(toolName, parsedArgs)
      }

      const toolItem: ToolTraceItem = {
        kind: 'tool',
        id: nextItemId('tool'),
        toolName,
        callId,
        summary,
        argsText,
        argsLang,
        timestamp: ts,
        sourceLines: [lineNumber],
      }
      turn.items.push(toolItem)
      if (callId) {
        pendingToolsById.set(callId, toolItem)
      }
    }

    const pairCallOutput = (
      callId: string | undefined,
      rawOutput: unknown,
      lineNumber: number,
      ts?: string,
      fallbackToolName = 'tool',
    ) => {
      const extracted = extractToolOutput(rawOutput)
      const outputText = extracted.text
      const outputBytes = outputText ? getByteLength(outputText) : undefined

      const matched = callId ? pendingToolsById.get(callId) : undefined
      if (matched) {
        matched.sourceLines = mergeSourceLines(matched.sourceLines, [lineNumber])
        if (outputText !== undefined) {
          matched.outputText = outputText
          matched.outputBytes = outputBytes
        }
        if (extracted.exitCode !== undefined) matched.exitCode = extracted.exitCode
        if (extracted.durationMs !== undefined) matched.durationMs = extracted.durationMs
        if (extracted.isError) {
          matched.isError = true
          if (outputText) matched.errorMessage = extractFirstLineSummary(outputText, 120)
        }
        if (extracted.media.length) {
          matched.media = [...(matched.media ?? []), ...extracted.media]
        }
        if (
          matched.toolName === 'shell' &&
          (extracted.exitCode !== undefined || extracted.durationMs !== undefined)
        ) {
          matched.summary = buildCommandSummary(
            matched.argsText || matched.summary,
            matched.exitCode,
            matched.durationMs,
          )
        }
      } else {
        const turn = ensureTurn(ts)
        turn.items.push({
          kind: 'tool',
          id: nextItemId('tool'),
          toolName: fallbackToolName,
          callId,
          summary: summarizeTool(fallbackToolName),
          outputText,
          outputBytes,
          exitCode: extracted.exitCode,
          durationMs: extracted.durationMs,
          isError: extracted.isError,
          errorMessage:
            extracted.isError && outputText ? extractFirstLineSummary(outputText, 120) : undefined,
          media: extracted.media.length ? extracted.media : undefined,
          timestamp: ts,
          sourceLines: [lineNumber],
        })
      }
    }

    const handleCommandExecution = (item: Record<string, unknown>, lineNumber: number, ts?: string) => {
      const turn = ensureTurn(ts)
      const exitCode = asNumber(item.exit_code)
      const status = asString(item.status)
      const isError = status === 'failed' || (exitCode !== undefined && exitCode !== 0)
      const durationMs = parseRustDurationMs(item.duration)
      const outputText = asString(item.aggregated_output)
      const outputBytes = outputText ? getByteLength(outputText) : undefined
      const callId = asString(item.id)

      const subCommands: string[] = []
      if (Array.isArray(item.commands) && item.commands.length > 1) {
        for (const entry of item.commands) {
          const cmd = unwrapShellCommand(entry)
          if (cmd) subCommands.push(cmd)
        }
      } else if (Array.isArray(item.parsed_cmd) && item.parsed_cmd.length > 1) {
        for (const entry of item.parsed_cmd) {
          if (isRecord(entry)) {
            const cmd = asString(entry.cmd)
            if (cmd?.trim()) subCommands.push(cmd.trim())
          }
        }
      }

      if (subCommands.length > 1) {
        for (const cmdText of subCommands) {
          turn.items.push({
            kind: 'tool',
            id: nextItemId('tool'),
            toolName: 'shell',
            callId,
            summary: buildCommandSummary(cmdText, exitCode, durationMs),
            argsText: cmdText,
            argsLang: 'bash',
            outputText,
            outputBytes,
            exitCode,
            durationMs,
            isError: isError || undefined,
            timestamp: ts,
            sourceLines: [lineNumber],
          })
        }
        return
      }

      const cmdText =
        unwrapShellCommand(item.command) ||
        (Array.isArray(item.parsed_cmd) && isRecord(item.parsed_cmd[0]) ? asString(item.parsed_cmd[0].cmd) : '') ||
        'shell'

      turn.items.push({
        kind: 'tool',
        id: nextItemId('tool'),
        toolName: 'shell',
        callId,
        summary: buildCommandSummary(cmdText, exitCode, durationMs),
        argsText: cmdText,
        argsLang: 'bash',
        outputText,
        outputBytes,
        exitCode,
        durationMs,
        isError: isError || undefined,
        timestamp: ts,
        sourceLines: [lineNumber],
      })
    }

    const handleFileChange = (item: Record<string, unknown>, lineNumber: number, ts?: string) => {
      const turn = ensureTurn(ts)
      const changes = isRecord(item.changes) ? item.changes : {}
      const paths = Object.keys(changes)
      const diffSections: string[] = []

      for (const path of paths) {
        const entry = changes[path]
        if (!isRecord(entry)) continue
        const changeType = asString(entry.type) ?? 'update'
        const movePath = asString(entry.move_path)
        const header = movePath ? `--- ${path} (${changeType} -> ${movePath})` : `--- ${path} (${changeType})`
        const body = asString(entry.unified_diff) ?? asString(entry.content) ?? ''
        diffSections.push(body ? `${header}\n${body}` : header)
      }

      const summary =
        paths.length === 0
          ? 'file_change'
          : paths.length === 1
            ? `${asString((changes[paths[0]] as Record<string, unknown> | undefined)?.type) ?? 'update'} ${paths[0]}`
            : `${paths.length} files: ${paths.slice(0, 3).join(', ')}${paths.length > 3 ? '…' : ''}`

      const stdout = asString(item.stdout)
      const stderr = asString(item.stderr)
      const outputText = [stdout, stderr].filter((s): s is string => Boolean(s && s.trim())).join('\n') || undefined
      const isError = asString(item.status) === 'failed'

      turn.items.push({
        kind: 'tool',
        id: nextItemId('tool'),
        toolName: 'file_change',
        callId: asString(item.id),
        summary,
        argsText: diffSections.join('\n\n') || undefined,
        argsLang: diffSections.length ? 'diff' : undefined,
        outputText,
        outputBytes: outputText ? getByteLength(outputText) : undefined,
        isError: isError || undefined,
        errorMessage: isError && stderr ? extractFirstLineSummary(stderr, 120) : undefined,
        timestamp: ts,
        sourceLines: [lineNumber],
      })
    }

    const handleMcpToolCall = (item: Record<string, unknown>, lineNumber: number, ts?: string) => {
      const turn = ensureTurn(ts)
      const server = asString(item.server)
      const tool = asString(item.tool)
      const toolName = server && tool ? `${server}.${tool}` : tool || server || 'mcp'
      const { text: argsText, lang: argsLang } = stringifyToolArgs(item.arguments, toolName)
      const durationMs = parseRustDurationMs(item.duration)
      const res = extractMcpResult(item.result)
      const isError = asString(item.status) === 'failed' || res.isError === true

      turn.items.push({
        kind: 'tool',
        id: nextItemId('tool'),
        toolName,
        callId: asString(item.id),
        summary: summarizeTool(toolName, item.arguments),
        argsText,
        argsLang,
        outputText: res.text,
        outputBytes: res.text ? getByteLength(res.text) : undefined,
        durationMs,
        isError: isError || undefined,
        errorMessage: isError && res.text ? extractFirstLineSummary(res.text, 120) : undefined,
        timestamp: ts,
        sourceLines: [lineNumber],
      })
    }

    const handleImageView = (item: Record<string, unknown>, lineNumber: number, ts?: string) => {
      const turn = ensureTurn(ts)
      const path = asString(item.path) ?? ''
      const label = path ? basenameOf(path) : 'image'
      const media: MediaAttachment[] = path
        ? [{ kind: 'image', src: normalizeMediaUri(path), label, alt: label }]
        : []

      turn.items.push({
        kind: 'tool',
        id: nextItemId('tool'),
        toolName: 'image_view',
        callId: asString(item.id),
        summary: path ? label : 'image_view',
        argsText: path || undefined,
        media: media.length ? media : undefined,
        timestamp: ts,
        sourceLines: [lineNumber],
      })
    }

    const handleSubAgentActivity = (item: Record<string, unknown>, lineNumber: number, ts?: string) => {
      const turn = ensureTurn(ts)
      const kind = asString(item.kind) ?? 'activity'
      const agentPath = asString(item.agent_path)
      const subModel = asString(item.model)
      const summaryParts = [kind]
      if (agentPath) summaryParts.push(agentPath)
      if (subModel) summaryParts.push(`(${subModel})`)

      const metaObj: Record<string, unknown> = {}
      if (kind) metaObj.kind = kind
      if (agentPath) metaObj.agent_path = agentPath
      if (subModel) metaObj.model = subModel
      if (item.reasoning_effort !== undefined) metaObj.reasoning_effort = item.reasoning_effort
      if (item.agent_thread_id !== undefined) metaObj.agent_thread_id = item.agent_thread_id

      turn.items.push({
        kind: 'tool',
        id: nextItemId('tool'),
        toolName: 'subagent',
        callId: asString(item.id),
        summary: summaryParts.join(' '),
        argsText: JSON.stringify(metaObj, null, 2),
        argsLang: 'json',
        timestamp: ts,
        sourceLines: [lineNumber],
      })
    }

    const handleCollabAgentToolCall = (item: Record<string, unknown>, lineNumber: number, ts?: string) => {
      const turn = ensureTurn(ts)
      const tool = asString(item.tool)
      const toolName = tool ? `collab.${tool}` : 'collab'
      const status = asString(item.status)
      const isError = status === 'failed'

      const receiverNames: string[] = []
      if (Array.isArray(item.receiver_agents)) {
        for (const r of item.receiver_agents) {
          if (isRecord(r)) {
            const name = asString(r.nickname) ?? asString(r.agent_path) ?? asString(r.agent_id)
            if (name) receiverNames.push(name)
          }
        }
      }
      const summary = receiverNames.length
        ? `${tool ?? 'collab'} ${receiverNames.join(', ')}`
        : status
          ? `${tool ?? 'collab'} (${status})`
          : toolName

      const argsObj: Record<string, unknown> = {}
      if (item.sender_thread_id !== undefined) argsObj.sender_thread_id = item.sender_thread_id
      if (item.receiver_thread_ids !== undefined) argsObj.receiver_thread_ids = item.receiver_thread_ids
      if (item.receiver_agents !== undefined) argsObj.receiver_agents = item.receiver_agents

      const outputText =
        item.agents_states !== undefined ? JSON.stringify(item.agents_states, null, 2) : undefined

      turn.items.push({
        kind: 'tool',
        id: nextItemId('tool'),
        toolName,
        callId: asString(item.id),
        summary,
        argsText: Object.keys(argsObj).length ? JSON.stringify(argsObj, null, 2) : undefined,
        argsLang: Object.keys(argsObj).length ? 'json' : undefined,
        outputText,
        outputLang: outputText ? 'json' : undefined,
        outputBytes: outputText ? getByteLength(outputText) : undefined,
        isError: isError || undefined,
        timestamp: ts,
        sourceLines: [lineNumber],
      })
    }

    const handleExtension = (item: Record<string, unknown>, lineNumber: number, ts?: string) => {
      const turn = ensureTurn(ts)
      const kind = asString(item.kind) ?? 'extension'
      const query = asString(item.query)
      const action = asString(item.action)
      const durationMs = asNumber(item.durationMs) ?? parseRustDurationMs(item.duration)

      const summary = query
        ? extractFirstLineSummary(query, 88)
        : action
          ? `${kind}: ${action}`
          : kind

      const argsObj: Record<string, unknown> = {}
      if (query !== undefined) argsObj.query = query
      if (action !== undefined) argsObj.action = action
      const outputText =
        item.results !== undefined ? JSON.stringify(item.results, null, 2) : undefined

      turn.items.push({
        kind: 'tool',
        id: nextItemId('tool'),
        toolName: kind,
        callId: asString(item.id),
        summary,
        argsText: Object.keys(argsObj).length ? JSON.stringify(argsObj, null, 2) : undefined,
        argsLang: Object.keys(argsObj).length ? 'json' : undefined,
        outputText,
        outputLang: outputText ? 'json' : undefined,
        outputBytes: outputText ? getByteLength(outputText) : undefined,
        durationMs,
        timestamp: ts,
        sourceLines: [lineNumber],
      })
    }

    const handleResponseItem = (payload: Record<string, unknown>, lineNumber: number, ts?: string) => {
      const rType = asString(payload.type)
      if (!rType) return

      if (RESPONSE_ITEM_NOISE_TYPES.has(rType)) {
        filteredProtocolCount++
        return
      }

      if (rType === 'message') {
        const role = asString(payload.role)
        if (role === 'developer' || role === 'system') {
          filteredProtocolCount++
          return
        }
        const { text, media } = extractContentParts(payload.content)
        if (role === 'user') {
          pushUserTurn(text, media, lineNumber, ts)
        } else if (role === 'assistant') {
          if (text.trim()) {
            const turn = ensureTurn(ts)
            turn.items.push({
              kind: 'assistant',
              id: nextItemId('asst'),
              text,
              model,
              timestamp: ts,
              sourceLines: [lineNumber],
            })
          }
        }
        return
      }

      if (rType === 'agent_message') {
        const { text } = extractContentParts(payload.content)
        if (text.trim()) {
          const turn = ensureTurn(ts)
          turn.items.push({
            kind: 'assistant',
            id: nextItemId('asst'),
            text,
            model,
            timestamp: ts,
            sourceLines: [lineNumber],
          })
        }
        return
      }

      if (rType === 'reasoning') {
        pushReasoningItem(payload, lineNumber, ts)
        return
      }

      if (rType === 'function_call') {
        const name = asString(payload.name) || 'tool'
        const callId = asString(payload.call_id) ?? asString(payload.id)
        pushCallItem(name, callId, payload.arguments, lineNumber, ts)
        return
      }

      if (rType === 'function_call_output') {
        const callId = asString(payload.call_id)
        const name = asString(payload.name) || 'tool'
        pairCallOutput(callId, payload.output, lineNumber, ts, name)
        return
      }

      if (rType === 'custom_tool_call') {
        const name = asString(payload.name) || 'custom_tool'
        const callId = asString(payload.call_id) ?? asString(payload.id)
        pushCallItem(name, callId, payload.input, lineNumber, ts)
        return
      }

      if (rType === 'custom_tool_call_output') {
        const callId = asString(payload.call_id)
        pairCallOutput(callId, payload.output, lineNumber, ts, 'custom_tool')
      }
    }

    if (isNew) {
      const hasItemCompleted = records.some(
        (r) =>
          r.obj.type === 'event_msg' &&
          isRecord(r.obj.payload) &&
          r.obj.payload.type === 'item_completed' &&
          isRecord(r.obj.payload.item),
      )

      const hasItemCompletedReasoning =
        hasItemCompleted &&
        records.some(
          (r) =>
            r.obj.type === 'event_msg' &&
            isRecord(r.obj.payload) &&
            r.obj.payload.type === 'item_completed' &&
            isRecord(r.obj.payload.item) &&
            r.obj.payload.item.type === 'Reasoning',
        )

      for (const rec of records) {
        const { obj, lineNumber } = rec
        const recType = asString(obj.type)
        const ts = asString(obj.timestamp)
        if (ts) {
          if (!startedAt) startedAt = ts
          endedAt = ts
        }

        if (!recType) continue

        if (TOP_LEVEL_NOISE_TYPES.has(recType)) {
          filteredProtocolCount++
          continue
        }

        const payload = isRecord(obj.payload) ? obj.payload : undefined
        if (!payload) continue

        if (recType === 'session_meta') {
          sessionId ??= asString(payload.id) ?? asString(payload.session_id)
          cwd ??= asString(payload.cwd)
          const metaTs = asString(payload.timestamp)
          if (metaTs && !startedAt) startedAt = metaTs
          continue
        }

        if (recType === 'turn_context') {
          const ctxModel = asString(payload.model)
          if (ctxModel) model = ctxModel
          const ctxCwd = asString(payload.cwd)
          if (ctxCwd) cwd = ctxCwd
          continue
        }

        if (recType === 'token_usage_record') {
          const recModel = asString(payload.model)
          if (recModel && !model) model = recModel
          const threadStats = extractCodexTokenStats(payload.thread_token_usage)
          if (threadStats) {
            latestThreadTokens = threadStats
          } else {
            const usageStats = extractCodexTokenStats(payload.usage)
            if (usageStats) {
              summedUsageTokens = addTokenStats(summedUsageTokens, usageStats)
            }
          }
          continue
        }

        if (recType === 'compacted') {
          const turn = ensureTurn(ts)
          turn.items.push({
            kind: 'milestone',
            id: nextItemId('ms'),
            variant: 'compaction',
            title: 'Context compacted',
            detail: asString(payload.message),
            timestamp: ts,
            sourceLines: [lineNumber],
          })
          continue
        }

        if (recType === 'event_msg') {
          const evType = asString(payload.type)
          if (!evType) continue

          if (evType === 'token_count') {
            filteredProtocolCount++
            if (isRecord(payload.info)) {
              const tcStats = extractCodexTokenStats(payload.info.total_token_usage)
              if (tcStats) fallbackTokenCountTokens = tcStats
            }
            continue
          }

          if (EVENT_MSG_NOISE_TYPES.has(evType)) {
            filteredProtocolCount++
            continue
          }

          if (evType === 'turn_aborted') {
            const turn = ensureTurn(ts)
            turn.items.push({
              kind: 'milestone',
              id: nextItemId('ms'),
              variant: 'error',
              title: 'Turn aborted',
              detail: asString(payload.reason),
              timestamp: ts,
              sourceLines: [lineNumber],
            })
            continue
          }

          if (evType === 'item_completed' && isRecord(payload.item)) {
            const item = payload.item
            const itemType = asString(item.type)
            if (itemType === 'UserMessage') {
              const { text, media } = extractContentParts(item.content)
              pushUserTurn(text, media, lineNumber, ts)
            } else if (itemType === 'AgentMessage') {
              const { text } = extractContentParts(item.content)
              if (text.trim()) {
                const turn = ensureTurn(ts)
                turn.items.push({
                  kind: 'assistant',
                  id: nextItemId('asst'),
                  text,
                  model,
                  timestamp: ts,
                  sourceLines: [lineNumber],
                })
              }
            } else if (itemType === 'Reasoning') {
              pushReasoningItem(item, lineNumber, ts)
            } else if (itemType === 'CommandExecution') {
              handleCommandExecution(item, lineNumber, ts)
            } else if (itemType === 'FileChange') {
              handleFileChange(item, lineNumber, ts)
            } else if (itemType === 'McpToolCall') {
              handleMcpToolCall(item, lineNumber, ts)
            } else if (itemType === 'ImageView') {
              handleImageView(item, lineNumber, ts)
            } else if (itemType === 'SubAgentActivity') {
              handleSubAgentActivity(item, lineNumber, ts)
            } else if (itemType === 'CollabAgentToolCall') {
              handleCollabAgentToolCall(item, lineNumber, ts)
            } else if (itemType === 'Extension') {
              handleExtension(item, lineNumber, ts)
            } else if (itemType === 'ContextCompaction') {
              const turn = ensureTurn(ts)
              turn.items.push({
                kind: 'milestone',
                id: nextItemId('ms'),
                variant: 'compaction',
                title: 'Context compacted',
                timestamp: ts,
                sourceLines: [lineNumber],
              })
            }
          }
          continue
        }

        if (recType === 'response_item') {
          if (hasItemCompleted) {
            if (!hasItemCompletedReasoning && payload.type === 'reasoning') {
              pushReasoningItem(payload, lineNumber, ts)
            } else {
              filteredProtocolCount++
            }
            continue
          }
          handleResponseItem(payload, lineNumber, ts)
        }
      }
    } else {
      for (const rec of records) {
        const { obj, lineNumber } = rec
        const ts = asString(obj.timestamp)
        if (ts) {
          if (!startedAt) startedAt = ts
          endedAt = ts
        }

        if (!('type' in obj) && !('record_type' in obj) && typeof obj.instructions === 'string') {
          sessionId ??= asString(obj.id)
          cwd ??= asString(obj.cwd)
          continue
        }

        if (obj.record_type === 'state') {
          filteredProtocolCount++
          continue
        }

        handleResponseItem(obj, lineNumber, ts)
      }
    }

    const tokens = latestThreadTokens ?? summedUsageTokens ?? fallbackTokenCountTokens
    const durationMs = computeDurationMs(startedAt, endedAt)

    return {
      meta: {
        harness: 'codex',
        harnessLabel: 'Codex',
        sessionId,
        model,
        cwd,
        startedAt,
        endedAt,
        durationMs,
        tokens,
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
