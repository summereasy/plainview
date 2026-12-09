import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseJsonlSession, sliceRawJsonForLines } from '@/content/jsonl'
import { renderItemDetailHtml, renderSessionHtml } from '@/content/jsonl/render'
import { createMarkdownRenderer, highlightCode, resetMermaidBlocks } from '@/content/renderer'
import type {
  AssistantTraceItem,
  MilestoneTraceItem,
  PlaceholderTraceItem,
  ThinkingTraceItem,
  ToolTraceItem,
  UserTraceItem,
} from '@/content/jsonl'

const FIXTURES = resolve(import.meta.dir, 'fixtures')
const readFixture = (name: string) => readFileSync(resolve(FIXTURES, name), 'utf-8')

describe('parseJsonlSession — Agy adapter', () => {
  test('detects Agy transcript (step_index + source + created_at), extracts turns, thinking, assistant, model, and accumulates tokens', () => {
    const session = parseJsonlSession(readFixture('agy-full.jsonl'), {
      filename: 'transcript_full.jsonl',
    })

    expect(session).not.toBeNull()
    expect(session!.meta.harness).toBe('agy')
    expect(session!.meta.harnessLabel).toBe('Agy')
    expect(session!.meta.model).toBe('gemini-3.1-pro')
    expect(session!.meta.turnCount).toBe(1)
    expect(session!.meta.totalLines).toBe(5)
    expect(session!.meta.hasTruncatedFields).toBe(false)
    expect(session!.meta.startedAt).toBe('2026-04-02T10:00:00.000Z')
    expect(session!.meta.endedAt).toBe('2026-04-02T10:00:06.000Z')
    expect(session!.meta.durationMs).toBe(6000)

    // Tokens accumulated across step 1 (1200/400/180) + step 3 (1500/900/220)
    expect(session!.meta.tokens?.input).toBe(2700)
    expect(session!.meta.tokens?.cacheRead).toBe(1300)
    expect(session!.meta.tokens?.output).toBe(400)

    const turn = session!.turns[0]
    expect(turn.summary).toBe('Inspect src/app.ts and explain the startup flow.')

    const thinking = turn.items.filter((i): i is ThinkingTraceItem => i.kind === 'thinking')
    expect(thinking).toHaveLength(1)
    expect(thinking[0].text).toBe('Let me read src/app.ts first.')
    expect(thinking[0].sourceLines).toEqual([2])

    const assistant = turn.items.filter((i): i is AssistantTraceItem => i.kind === 'assistant')
    expect(assistant).toHaveLength(1)
    expect(assistant[0].text).toBe("`start()` logs `'ready'` immediately when invoked.")
    expect(assistant[0].model).toBe('gemini-3.1-pro')
    expect(assistant[0].sourceLines).toEqual([4])
  })

  test('pairs PLANNER_RESPONSE.tool_calls FIFO 1:1 with subsequent MODEL GENERIC steps, handles ERROR status, orphan GENERIC, and ERROR_MESSAGE/CHECKPOINT milestones', () => {
    const session = parseJsonlSession(readFixture('agy-compact.jsonl'), {
      filename: 'transcript.jsonl',
    })!

    const turn1 = session.turns[0]
    const tools = turn1.items.filter((i): i is ToolTraceItem => i.kind === 'tool')
    expect(tools).toHaveLength(2)

    // Tool 1: read_file paired with line 4 GENERIC (DONE)
    expect(tools[0].toolName).toBe('read_file')
    expect(tools[0].summary).toBe('/workspace/demo/src/parser.ts (1..80)')
    expect(tools[0].sourceLines).toEqual([3, 4])
    expect(tools[0].outputText).toContain('export function parse')
    expect(tools[0].outputBytes).toBeGreaterThan(0)
    expect(tools[0].isError).toBeFalsy()

    // Tool 2: run_command paired with line 5 GENERIC (ERROR)
    expect(tools[1].toolName).toBe('run_command')
    expect(tools[1].summary).toBe('bun test')
    expect(tools[1].sourceLines).toEqual([3, 5])
    expect(tools[1].outputText).toBe('1 failing test in parser.test.ts')
    expect(tools[1].isError).toBe(true)
    expect(tools[1].errorMessage).toBe('Command exited with status 1')

    // Raw JSON slicing reflects both paired lines
    const rawSlice = sliceRawJsonForLines(session.rawLines, tools[1].sourceLines)
    expect(rawSlice).toContain('// Line 3')
    expect(rawSlice).toContain('// Line 5')
    expect(rawSlice).toContain('"Command exited with status 1"')

    // ERROR_MESSAGE and CHECKPOINT normalized to milestones
    const milestones = turn1.items.filter((i): i is MilestoneTraceItem => i.kind === 'milestone')
    expect(milestones).toHaveLength(2)
    expect(milestones[0].variant).toBe('error')
    expect(milestones[0].detail).toBe('Upstream model temporarily unavailable (503)')
    expect(milestones[0].sourceLines).toEqual([7])
    expect(milestones[1].variant).toBe('checkpoint')
    expect(milestones[1].title).toContain('Checkpoint before retry')
    expect(milestones[1].sourceLines).toEqual([8])

    // Orphan GENERIC step (no pending tool_calls) does not crash and emits standalone tool item
    const orphanRaw = [
      '{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-04-02T12:00:00.000Z","content":"Hi"}',
      '{"step_index":1,"source":"MODEL","type":"GENERIC","status":"DONE","created_at":"2026-04-02T12:00:01.000Z","content":"standalone output"}',
    ].join('\n')
    const orphanSession = parseJsonlSession(orphanRaw)!
    const orphanTools = orphanSession.turns[0].items.filter((i): i is ToolTraceItem => i.kind === 'tool')
    expect(orphanTools).toHaveLength(1)
    expect(orphanTools[0].outputText).toBe('standalone output')
    expect(orphanTools[0].sourceLines).toEqual([2])
  })

  test('strips <USER_REQUEST>/<user_request> wrappers into in-place system_injected placeholders and folds standalone SYSTEM_MESSAGE without polluting dialogue', () => {
    const session = parseJsonlSession(readFixture('agy-compact.jsonl'), {
      filename: 'transcript.jsonl',
    })!

    // Leading SYSTEM_MESSAGE should NOT create an extra synthetic Turn ahead of Turn 1
    expect(session.turns).toHaveLength(2)
    expect(session.meta.turnCount).toBe(2)

    // Turn 1: uppercase <USER_REQUEST> extracted cleanly even though <t3_code_instructions> mentions <USER_REQUEST>
    const turn1 = session.turns[0]
    expect(turn1.summary).toBe('Fix the broken parser and verify with tests.')
    const user1 = turn1.items.find((i): i is UserTraceItem => i.kind === 'user')!
    expect(user1.text).toBe('Fix the broken parser and verify with tests.')
    expect(user1.text).not.toContain('<t3_code_instructions>')
    expect(user1.text).not.toContain('<runtime_info>')
    expect(user1.sourceLines).toEqual([2])

    // Turn 1 placeholders: leading SYSTEM_MESSAGE (L1), stripped USER_INPUT wrapper (L2), mid-turn SYSTEM_MESSAGE (L6)
    const placeholders1 = turn1.items.filter((i): i is PlaceholderTraceItem => i.kind === 'placeholder')
    expect(placeholders1.map((p) => ({ reason: p.reason, lines: p.sourceLines }))).toEqual([
      { reason: 'system_injected', lines: [1] },
      { reason: 'system_injected', lines: [2] },
      { reason: 'system_injected', lines: [6] },
    ])
    expect(placeholders1[1].detail).toContain('t3_code_instructions')
    expect(placeholders1[1].detail).toContain('runtime_info')

    // Standalone SYSTEM_MESSAGE never becomes a user or assistant message
    const allDialogueText = session.turns
      .flatMap((t) => t.items)
      .filter((i): i is UserTraceItem | AssistantTraceItem => i.kind === 'user' || i.kind === 'assistant')
      .map((i) => i.text)
      .join('\n')
    expect(allDialogueText).not.toContain('Workspace initialized for demo-repo')
    expect(allDialogueText).not.toContain('Agent process restarted after tool timeout')

    // Turn 2: lowercase <user_request> extracted cleanly with wrapper placeholder on L10
    const turn2 = session.turns[1]
    expect(turn2.summary).toBe('Summarize what changed.')
    const user2 = turn2.items.find((i): i is UserTraceItem => i.kind === 'user')!
    expect(user2.text).toBe('Summarize what changed.')
    const placeholders2 = turn2.items.filter((i): i is PlaceholderTraceItem => i.kind === 'placeholder')
    expect(placeholders2).toHaveLength(1)
    expect(placeholders2[0].reason).toBe('system_injected')
    expect(placeholders2[0].sourceLines).toEqual([10])

    // Truncated USER_INPUT where closing </USER_REQUEST> was cut off still extracts the request body cleanly
    const unclosedRaw =
      '{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-04-02T12:00:00.000Z","content":"<t3_code_instructions>Wrapper</t3_code_instructions>\\n<USER_REQUEST>\\nPartial prompt before truncation","truncated_fields":["content"]}'
    const unclosedSession = parseJsonlSession(unclosedRaw)!
    const unclosedUser = unclosedSession.turns[0].items.find((i): i is UserTraceItem => i.kind === 'user')!
    expect(unclosedUser.text).toBe('Partial prompt before truncation')
    const unclosedPh = unclosedSession.turns[0].items.find((i): i is PlaceholderTraceItem => i.kind === 'placeholder')!
    expect(unclosedPh.reason).toBe('system_injected')
    expect(unclosedPh.sourceLines).toEqual([1])
  })

  test('extracts snake_case media attachments in USER_INPUT and GENERIC, and marks truncated_fields on session meta and affected items', () => {
    const compact = parseJsonlSession(readFixture('agy-compact.jsonl'), {
      filename: 'transcript.jsonl',
    })!

    expect(compact.meta.hasTruncatedFields).toBe(true)
    // Token accumulation across lines 3 (2000/800/150), 9 (2400/1600/95), 11 (600/2200/80)
    expect(compact.meta.tokens?.input).toBe(5000)
    expect(compact.meta.tokens?.cacheRead).toBe(4600)
    expect(compact.meta.tokens?.output).toBe(325)

    // USER_INPUT media + truncated flag
    const user1 = compact.turns[0].items.find((i): i is UserTraceItem => i.kind === 'user')!
    expect(user1.truncated).toBe(true)
    expect(user1.media).toHaveLength(1)
    expect(user1.media![0].src).toBe('file:///workspace/demo/ui-bug.png')
    expect(user1.media![0].mimeType).toBe('image/png')
    expect(user1.media![0].label).toBe('ui-bug.png')

    // GENERIC media (loadable file:// + empty URI fallback) + truncated flag propagated to paired tool
    const tools = compact.turns[0].items.filter((i): i is ToolTraceItem => i.kind === 'tool')
    expect(tools[0].truncated).toBe(true)
    expect(tools[0].media).toHaveLength(2)
    expect(tools[0].media![0].src).toBe('file:///workspace/demo/preview.jpg')
    expect(tools[0].media![0].mimeType).toBe('image/jpeg')
    expect(tools[0].media![0].label).toBe('preview.jpg')
    expect(tools[0].media![1].src).toBe('')
    expect(tools[0].media![1].mimeType).toBe('image/png')
    expect(tools[1].truncated).toBeFalsy()

    // PLANNER_RESPONSE truncated_fields targets thinking/content/tool_calls accurately
    const plannerTruncRaw = [
      '{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-04-02T12:00:00.000Z","content":"Analyze"}',
      '{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-04-02T12:00:01.000Z","model":"gemini-3.1-pro","thinking":"Long thought...","content":"Partial reply...","tool_calls":[{"name":"read_file","args":{"Path":"/a.ts"}}],"truncated_fields":["thinking","content","tool_calls"]}',
    ].join('\n')
    const plannerTrunc = parseJsonlSession(plannerTruncRaw)!
    expect(plannerTrunc.meta.hasTruncatedFields).toBe(true)
    const tItems = plannerTrunc.turns[0].items
    expect(tItems.find((i) => i.kind === 'thinking')?.truncated).toBe(true)
    expect(tItems.find((i) => i.kind === 'assistant')?.truncated).toBe(true)
    expect(tItems.find((i) => i.kind === 'tool')?.truncated).toBe(true)

    // Full transcript has no truncated_fields and preserves USER_INPUT media
    const full = parseJsonlSession(readFixture('agy-full.jsonl'), {
      filename: 'transcript_full.jsonl',
    })!
    expect(full.meta.hasTruncatedFields).toBe(false)
    const fullUser = full.turns[0].items.find((i): i is UserTraceItem => i.kind === 'user')!
    expect(fullUser.truncated).toBeFalsy()
    expect(fullUser.media).toHaveLength(1)
    expect(fullUser.media![0].src).toBe('file:///workspace/demo/screenshots/startup.png')
    expect(fullUser.media![0].label).toBe('startup.png')
  })

  test('clears stale pendingToolQueue on new PLANNER_RESPONSE to avoid off-by-one mispairing', () => {
    const raw = [
      '{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-04-02T12:00:00.000Z","content":"Run checks"}',
      // Planner 1 queues 2 tool calls, but only 1 GENERIC result arrives before Planner 2 starts
      '{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-04-02T12:00:01.000Z","tool_calls":[{"name":"tool_a","args":{"k":"a"}},{"name":"tool_b_dropped","args":{"k":"b"}}]}',
      '{"step_index":2,"source":"MODEL","type":"GENERIC","status":"DONE","created_at":"2026-04-02T12:00:02.000Z","content":"output_for_a"}',
      // Planner 2 queues 1 tool call, followed by its GENERIC result
      '{"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-04-02T12:00:03.000Z","tool_calls":[{"name":"tool_c","args":{"k":"c"}}]}',
      '{"step_index":4,"source":"MODEL","type":"GENERIC","status":"DONE","created_at":"2026-04-02T12:00:04.000Z","content":"output_for_c"}',
    ].join('\n')

    const session = parseJsonlSession(raw)!
    const tools = session.turns[0].items.filter((i): i is ToolTraceItem => i.kind === 'tool')
    expect(tools).toHaveLength(3)
    expect(tools[0].toolName).toBe('tool_a')
    expect(tools[0].outputText).toBe('output_for_a')
    expect(tools[0].sourceLines).toEqual([2, 3])

    expect(tools[1].toolName).toBe('tool_b_dropped')
    expect(tools[1].outputText).toBeUndefined()
    expect(tools[1].sourceLines).toEqual([2])

    expect(tools[2].toolName).toBe('tool_c')
    expect(tools[2].outputText).toBe('output_for_c')
    expect(tools[2].sourceLines).toEqual([4, 5])
  })

  test('extracts the last closed <user_request> pair when outer instructions quote an example pair', () => {
    const raw = JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-04-02T12:00:00.000Z',
      content:
        '<t3_code_instructions>Format example: <USER_REQUEST>Example prompt</USER_REQUEST></t3_code_instructions>\n<USER_REQUEST>\nActual user question\n</USER_REQUEST>',
    })

    const session = parseJsonlSession(raw)!
    const userItem = session.turns[0].items.find((i): i is UserTraceItem => i.kind === 'user')!
    expect(userItem.text).toBe('Actual user question')
    expect(session.turns[0].summary).toBe('Actual user question')
    const ph = session.turns[0].items.find((i): i is PlaceholderTraceItem => i.kind === 'placeholder')!
    expect(ph.reason).toBe('system_injected')
    expect(ph.detail).toContain('t3_code_instructions')
  })
})

describe('renderSessionHtml — Agy full-transcript switch, media & error details', () => {
  const makeMd = () => {
    resetMermaidBlocks()
    return createMarkdownRenderer({ config: { html: false } })
  }

  test('renders load-full-transcript button in both top header and truncated cards for compact Agy transcript, and omits it on full transcript or export mode', () => {
    const compact = parseJsonlSession(readFixture('agy-compact.jsonl'), {
      filename: 'transcript.jsonl',
    })!
    const compactHtml = renderSessionHtml(compact, {
      mode: 'view',
      renderMarkdown: makeMd(),
      highlightCode,
      canLoadFullTranscript: true,
    })

    // Top header button + truncated user card button + truncated tool card button = 3 buttons
    const loadFullMatches = compactHtml.match(/data-action="load-full-transcript"/g) ?? []
    expect(loadFullMatches.length).toBe(3)
    expect(compactHtml).toContain('mdr-jsonl-load-full-btn')
    expect(compactHtml).toContain('mdr-jsonl-inline-action')

    // User image thumbnail rendered
    expect(compactHtml).toContain('src="file:///workspace/demo/ui-bug.png"')
    // System placeholders present in view mode with raw JSON buttons
    expect(compactHtml).toContain('data-raw-lines="1"')
    expect(compactHtml).toContain('data-raw-lines="6"')

    // Full transcript has no load-full-transcript button
    const full = parseJsonlSession(readFixture('agy-full.jsonl'), {
      filename: 'transcript_full.jsonl',
    })!
    const fullHtml = renderSessionHtml(full, {
      mode: 'view',
      renderMarkdown: makeMd(),
      highlightCode,
      canLoadFullTranscript: true,
    })
    expect(fullHtml).not.toContain('data-action="load-full-transcript"')

    // Export mode omits load-full-transcript buttons and system_injected placeholders
    const exportHtml = renderSessionHtml(compact, {
      mode: 'export',
      renderMarkdown: makeMd(),
      highlightCode,
      canLoadFullTranscript: true,
    })
    expect(exportHtml).not.toContain('data-action="load-full-transcript"')
    expect(exportHtml).not.toContain('System instructions stripped from user input')
    expect(exportHtml).not.toContain('System message (SYSTEM_SDK)')
    // Export mode eagerly renders GENERIC media thumbnail & missing-media placeholder
    expect(exportHtml).toContain('src="file:///workspace/demo/preview.jpg"')
    expect(exportHtml).toContain('mdr-jsonl-media-missing')
  })

  test('renders both outputText and distinct errorMessage for failed Agy tool step', () => {
    const compact = parseJsonlSession(readFixture('agy-compact.jsonl'), {
      filename: 'transcript.jsonl',
    })!
    const failedTool = compact.turns[0].items.find(
      (i): i is ToolTraceItem => i.kind === 'tool' && i.toolName === 'run_command',
    )!
    const detailHtml = renderItemDetailHtml(failedTool, {
      mode: 'view',
      highlightCode,
    })

    expect(detailHtml).toContain('1 failing test in parser.test.ts')
    expect(detailHtml).toContain('Command exited with status 1')
    expect(detailHtml).toContain('mdr-jsonl-error-body')
  })

  test('sets meta.fullSessionFile in Agy adapter and renders load-full button generically from meta.fullSessionFile without harness-specific UI logic', () => {
    const compact = parseJsonlSession(readFixture('agy-compact.jsonl'), {
      filename: '/logs/run-1/transcript.jsonl',
    })!
    expect(compact.meta.fullSessionFile).toBe('transcript_full.jsonl')

    const full = parseJsonlSession(readFixture('agy-full.jsonl'), {
      filename: 'transcript_full.jsonl',
    })!
    expect(full.meta.fullSessionFile).toBeUndefined()

    // Generic Session (non-Agy) with custom fullSessionFile renders generic Load button
    const genericTruncated = {
      ...compact,
      meta: {
        ...compact.meta,
        harness: 'codex' as const,
        harnessLabel: 'Codex',
        fullSessionFile: 'session_full.jsonl',
      },
    }
    const html = renderSessionHtml(genericTruncated, {
      mode: 'view',
      renderMarkdown: makeMd(),
      highlightCode,
    })
    expect(html).toContain('Load session_full.jsonl')
    expect(html).not.toContain('Load transcript_full.jsonl')
  })
})
