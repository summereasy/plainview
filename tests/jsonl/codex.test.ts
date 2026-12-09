import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseJsonlSession, sliceRawJsonForLines } from '@/content/jsonl'
import type {
  AssistantTraceItem,
  MilestoneTraceItem,
  ThinkingTraceItem,
  ToolTraceItem,
  UserTraceItem,
} from '@/content/jsonl'

const FIXTURES = resolve(import.meta.dir, 'fixtures')
const readFixture = (name: string) => readFileSync(resolve(FIXTURES, name), 'utf-8')

describe('parseJsonlSession — Codex adapter', () => {
  test('detects new-envelope Codex and legacy 2025 flat Codex without colliding with Pi, STS, or unknown JSONL', () => {
    const codexNewMinimal = [
      '{"timestamp":"2026-04-10T08:00:00.000Z","ordinal":0,"type":"session_meta","payload":{"id":"codex-new-001","cwd":"/workspace/project","timestamp":"2026-04-10T08:00:00.000Z","cli_version":"0.1.0"}}',
      '{"timestamp":"2026-04-10T08:00:01.000Z","ordinal":1,"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","id":"u1","content":[{"type":"text","text":"Hello Codex"}]}}}',
    ].join('\n')

    const codexLegacyMinimal = [
      '{"id":"codex-legacy-001","timestamp":"2025-07-01T10:00:00.000Z","instructions":"You are Codex.","git":{"branch":"main"}}',
      '{"record_type":"state"}',
      '{"type":"message","role":"user","content":[{"type":"input_text","text":"List files"}]}',
    ].join('\n')

    const newSession = parseJsonlSession(codexNewMinimal)
    expect(newSession).not.toBeNull()
    expect(newSession!.meta.harness).toBe('codex')
    expect(newSession!.meta.harnessLabel).toBe('Codex')
    expect(newSession!.meta.sessionId).toBe('codex-new-001')
    expect(newSession!.meta.cwd).toBe('/workspace/project')

    const legacySession = parseJsonlSession(codexLegacyMinimal)
    expect(legacySession).not.toBeNull()
    expect(legacySession!.meta.harness).toBe('codex')
    expect(legacySession!.meta.harnessLabel).toBe('Codex')
    expect(legacySession!.meta.sessionId).toBe('codex-legacy-001')

    // Must not collide with Pi, HF STS, or generic JSONL
    const piSample = '{"type":"session","version":3,"id":"pi-1","cwd":"/tmp"}\n{"type":"message","id":"m1","parentId":null,"message":{"role":"user","content":"hi"}}'
    expect(parseJsonlSession(piSample)?.meta.harness).toBe('pi')

    const stsSample = '{"type":"session","harness":"codex","id":"sts-1"}\n{"type":"message","role":"user","content":"hi"}'
    expect(parseJsonlSession(stsSample)?.meta.harness).toBe('sts')

    const genericSample = '{"id":1,"instructions":"bake at 180C"}\n{"id":2,"name":"cake"}'
    expect(parseJsonlSession(genericSample)).toBeNull()
  })

  test('new envelope with item_completed deduplicates response_item, extracts metadata/tokens, and filters protocol noise', () => {
    const session = parseJsonlSession(readFixture('codex-new.jsonl'))!
    expect(session.meta.harness).toBe('codex')
    expect(session.meta.sessionId).toBe('codex-sess-001')
    expect(session.meta.model).toBe('gpt-5.4-codex')
    expect(session.meta.cwd).toBe('/workspace/demo-repo')
    expect(session.meta.durationMs).toBe(10000)
    expect(session.meta.tokens).toEqual({
      input: 2000,
      cacheRead: 600,
      cacheWrite: 100,
      output: 450,
      total: 3150,
    })

    // Protocol noise: world_state(2), response_item x7 (3,4,7,10,13,14,24), task_started(6), token_count(9), task_complete(28) = 11
    expect(session.meta.filteredProtocolCount).toBe(11)

    // Exactly 1 turn, 1 user message, 1 assistant message (no duplicates from response_item!)
    expect(session.turns).toHaveLength(1)
    expect(session.meta.turnCount).toBe(1)

    const users = session.turns[0].items.filter((i): i is UserTraceItem => i.kind === 'user')
    expect(users).toHaveLength(1)
    expect(users[0].text).toBe('Audit the demo repo and fix TODOs.')
    expect(users[0].sourceLines).toEqual([8])
    expect(users[0].media).toHaveLength(1)
    expect(users[0].media![0].src).toBe('file:///workspace/demo-repo/mock.png')

    const assistants = session.turns[0].items.filter((i): i is AssistantTraceItem => i.kind === 'assistant')
    expect(assistants).toHaveLength(1)
    expect(assistants[0].text).toBe('All checks are complete.')
    expect(assistants[0].model).toBe('gpt-5.4-codex')
    expect(assistants[0].sourceLines).toEqual([25])
  })

  test('normalizes CommandExecution (including batch split & Rust Duration), FileChange, McpToolCall, ImageView, SubAgentActivity, CollabAgentToolCall, Extension, and ContextCompaction', () => {
    const session = parseJsonlSession(readFixture('codex-new.jsonl'))!
    const items = session.turns[0].items
    const tools = items.filter((i): i is ToolTraceItem => i.kind === 'tool')
    const milestones = items.filter((i): i is MilestoneTraceItem => i.kind === 'milestone')

    // 1 single cmd + 2 split batch cmds + FileChange + McpToolCall + ImageView + SubAgentActivity + CollabAgentToolCall + Extension = 9 tool cards
    expect(tools).toHaveLength(9)

    // Single CommandExecution (line 15)
    const cmd1 = tools[0]
    expect(cmd1.toolName).toBe('shell')
    expect(cmd1.argsText).toBe('ls -la src')
    expect(cmd1.argsLang).toBe('bash')
    expect(cmd1.exitCode).toBe(0)
    expect(cmd1.durationMs).toBe(1250)
    expect(cmd1.isError).toBeFalsy()
    expect(cmd1.summary).toContain('ls -la src')
    expect(cmd1.summary).toContain('exit 0')
    expect(cmd1.summary).toContain('1.3s')
    expect(cmd1.outputText).toBe('index.ts\nutils.ts\n')
    expect(cmd1.sourceLines).toEqual([15])

    // Batch CommandExecution split into 2 separate cards (line 16)
    const batch1 = tools[1]
    const batch2 = tools[2]
    expect(batch1.toolName).toBe('shell')
    expect(batch1.argsText).toBe('ls src')
    expect(batch1.exitCode).toBe(1)
    expect(batch1.isError).toBe(true)
    expect(batch1.durationMs).toBe(85)
    expect(batch1.summary).toContain('ls src')
    expect(batch1.summary).toContain('exit 1')
    expect(batch1.summary).toContain('85ms')
    expect(batch1.sourceLines).toEqual([16])

    expect(batch2.toolName).toBe('shell')
    expect(batch2.argsText).toBe('rg TODO src')
    expect(batch2.exitCode).toBe(1)
    expect(batch2.isError).toBe(true)
    expect(batch2.durationMs).toBe(85)
    expect(batch2.summary).toContain('rg TODO src')
    expect(batch2.summary).toContain('exit 1')
    expect(batch2.summary).toContain('85ms')
    expect(batch2.sourceLines).toEqual([16])

    // FileChange (line 17)
    const fileChange = tools[3]
    expect(fileChange.toolName).toBe('file_change')
    expect(fileChange.summary).toContain('src/index.ts')
    expect(fileChange.argsLang).toBe('diff')
    expect(fileChange.argsText).toContain('-old')
    expect(fileChange.argsText).toContain('+new')
    expect(fileChange.outputText).toBe('Applied 2 file changes')
    expect(fileChange.sourceLines).toEqual([17])

    // McpToolCall (line 18)
    const mcp = tools[4]
    expect(mcp.toolName).toBe('docs.search')
    expect(mcp.durationMs).toBe(320)
    expect(mcp.isError).toBeFalsy()
    expect(mcp.summary).toContain('codex schema')
    expect(mcp.outputText).toContain('Found 2 docs')
    expect(mcp.sourceLines).toEqual([18])

    // ImageView (line 19)
    const imgView = tools[5]
    expect(imgView.toolName).toBe('image_view')
    expect(imgView.summary).toContain('screen.png')
    expect(imgView.media).toHaveLength(1)
    expect(imgView.media![0].src).toBe('file:///workspace/demo-repo/screen.png')
    expect(imgView.sourceLines).toEqual([19])

    // SubAgentActivity (line 20)
    const subAgent = tools[6]
    expect(subAgent.toolName).toBe('subagent')
    expect(subAgent.summary).toContain('started')
    expect(subAgent.summary).toContain('reviewer')
    expect(subAgent.sourceLines).toEqual([20])

    // CollabAgentToolCall (line 21)
    const collab = tools[7]
    expect(collab.toolName).toBe('collab.wait')
    expect(collab.summary).toContain('reviewer')
    expect(collab.outputText).toContain('completed')
    expect(collab.sourceLines).toEqual([21])

    // Extension (line 22)
    const ext = tools[8]
    expect(ext.toolName).toBe('web.search')
    expect(ext.durationMs).toBe(410)
    expect(ext.summary).toContain('codex jsonl schema')
    expect(ext.sourceLines).toEqual([22])

    // ContextCompaction (line 23)
    expect(milestones).toHaveLength(1)
    expect(milestones[0].variant).toBe('compaction')
    expect(milestones[0].sourceLines).toEqual([23])
  })

  test('handles encrypted reasoning cleanly (drops ciphertext, emits encrypted placeholder when no summary, shows plaintext when present)', () => {
    const session = parseJsonlSession(readFixture('codex-new.jsonl'))!
    const thinking = session.turns[0].items.filter((i): i is ThinkingTraceItem => i.kind === 'thinking')

    expect(thinking).toHaveLength(2)
    expect(thinking[0].encrypted).toBe(true)
    expect(thinking[0].text).toBe('')
    expect(thinking[0].sourceLines).toEqual([11])

    expect(thinking[1].encrypted).toBeFalsy()
    expect(thinking[1].text).toBe('Inspecting repository files first.')
    expect(thinking[1].sourceLines).toEqual([12])

    // Ciphertext and dropped instruction walls must never leak into turns
    const turnsJson = JSON.stringify(session.turns)
    expect(turnsJson).not.toContain('gAAAAAB_ENCRYPTED_SECRET_CIPHERTEXT_123456')
    expect(turnsJson).not.toContain('Huge system prompt wall')
    expect(turnsJson).not.toContain('Internal developer instructions wall')
  })

  test('falls back to response_item when new-envelope Codex file has no item_completed', () => {
    const session = parseJsonlSession(readFixture('codex-new-no-item-completed.jsonl'))!
    expect(session.meta.harness).toBe('codex')
    expect(session.meta.sessionId).toBe('codex-resp-only-001')
    expect(session.meta.model).toBe('gpt-5.3-codex')
    expect(session.meta.cwd).toBe('/workspace/fallback-app')
    expect(session.meta.tokens).toEqual({
      input: 900,
      cacheRead: 300,
      output: 120,
      total: 1020,
    })
    // Protocol noise: additional_tools(3), developer message(4), configuration_update(5), token_count(14) = 4
    expect(session.meta.filteredProtocolCount).toBe(4)

    expect(session.turns).toHaveLength(1)
    const items = session.turns[0].items
    const users = items.filter((i): i is UserTraceItem => i.kind === 'user')
    const assistants = items.filter((i): i is AssistantTraceItem => i.kind === 'assistant')
    const thinking = items.filter((i): i is ThinkingTraceItem => i.kind === 'thinking')
    const tools = items.filter((i): i is ToolTraceItem => i.kind === 'tool')

    expect(users).toHaveLength(1)
    expect(users[0].text).toBe('Check git status and search notes.')
    expect(users[0].sourceLines).toEqual([6])

    expect(thinking).toHaveLength(2)
    expect(thinking[0].encrypted).toBe(true)
    expect(thinking[0].text).toBe('')
    expect(thinking[0].sourceLines).toEqual([7])
    expect(thinking[1].encrypted).toBeFalsy()
    expect(thinking[1].text).toBe('Running git status via custom exec tool.')
    expect(thinking[1].sourceLines).toEqual([8])
    expect(JSON.stringify(session.turns)).not.toContain('ENCRYPTED_BLOB_')

    expect(tools).toHaveLength(2)
    expect(tools[0].toolName).toBe('exec')
    expect(tools[0].callId).toBe('call-custom-1')
    expect(tools[0].argsText).toBe('git status -s')
    expect(tools[0].outputText).toBe(' M src/app.ts\n')
    expect(tools[0].sourceLines).toEqual([9, 10])

    expect(tools[1].toolName).toBe('spawn_agent')
    expect(tools[1].callId).toBe('call-fn-1')
    expect(tools[1].outputText).toContain('"found":2')
    expect(tools[1].sourceLines).toEqual([11, 12])

    expect(assistants).toHaveLength(1)
    expect(assistants[0].text).toBe('Working tree has 1 modified file and 2 notes found.')
    expect(assistants[0].sourceLines).toEqual([13])
  })

  test('parses legacy 2025 flat Codex format with user/assistant turns, call_id tool pairing, encrypted reasoning, and accurate sourceLines', () => {
    const session = parseJsonlSession(readFixture('codex-legacy.jsonl'))!
    expect(session.meta.harness).toBe('codex')
    expect(session.meta.harnessLabel).toBe('Codex')
    expect(session.meta.sessionId).toBe('legacy-2025-001')
    expect(session.meta.startedAt).toBe('2025-07-01T10:00:00.000Z')
    expect(session.meta.turnCount).toBe(2)
    // Two record_type: 'state' entries (lines 2 and 11)
    expect(session.meta.filteredProtocolCount).toBe(2)

    expect(session.turns).toHaveLength(2)
    const turn1 = session.turns[0]
    expect(turn1.summary).toBe('Run tests and update plan.')

    const users1 = turn1.items.filter((i): i is UserTraceItem => i.kind === 'user')
    const thinking1 = turn1.items.filter((i): i is ThinkingTraceItem => i.kind === 'thinking')
    const tools1 = turn1.items.filter((i): i is ToolTraceItem => i.kind === 'tool')
    const assistants1 = turn1.items.filter((i): i is AssistantTraceItem => i.kind === 'assistant')

    expect(users1).toHaveLength(1)
    expect(users1[0].sourceLines).toEqual([3])

    expect(thinking1).toHaveLength(2)
    expect(thinking1[0].encrypted).toBe(true)
    expect(thinking1[0].text).toBe('')
    expect(thinking1[0].sourceLines).toEqual([4])
    expect(thinking1[1].encrypted).toBeFalsy()
    expect(thinking1[1].text).toBe('Checking project test runner first.')
    expect(thinking1[1].sourceLines).toEqual([5])

    expect(tools1).toHaveLength(2)
    expect(tools1[0].toolName).toBe('shell')
    expect(tools1[0].callId).toBe('call-legacy-1')
    expect(tools1[0].argsText).toBe('npm test')
    expect(tools1[0].argsLang).toBe('bash')
    expect(tools1[0].outputText).toBe('2 passed\n')
    expect(tools1[0].exitCode).toBe(0)
    expect(tools1[0].durationMs).toBe(420)
    expect(tools1[0].summary).toContain('npm test')
    expect(tools1[0].summary).toContain('exit 0')
    expect(tools1[0].summary).toContain('420ms')
    expect(tools1[0].sourceLines).toEqual([6, 7])

    const rawSlice = sliceRawJsonForLines(session.rawLines, tools1[0].sourceLines)
    expect(rawSlice).toContain('// Line 6')
    expect(rawSlice).toContain('// Line 7')
    expect(rawSlice).toContain('"call_id": "call-legacy-1"')

    expect(tools1[1].toolName).toBe('update_plan')
    expect(tools1[1].callId).toBe('call-legacy-2')
    expect(tools1[1].outputText).toBe('Plan updated')
    expect(tools1[1].sourceLines).toEqual([8, 9])

    expect(assistants1).toHaveLength(1)
    expect(assistants1[0].text).toBe('All 2 tests passed and the plan is updated.')
    expect(assistants1[0].sourceLines).toEqual([10])

    // Turn 2
    const turn2 = session.turns[1]
    expect(turn2.summary).toBe('Thanks!')
    expect(turn2.items.map((i) => i.sourceLines)).toEqual([[12], [13]])

    // Neither encrypted ciphertext nor legacy instructions wall leaks into turns
    const turnsJson = JSON.stringify(session.turns)
    expect(turnsJson).not.toContain('LEGACY_ENCRYPTED_BLOB_')
    expect(turnsJson).not.toContain('Legacy system prompt wall')
  })

  test('handles malformed trailing lines and turn_aborted / compacted milestones cleanly', () => {
    const raw = [
      '{"timestamp":"2026-04-10T09:00:00.000Z","ordinal":0,"type":"session_meta","payload":{"id":"codex-edge-1","cwd":"/tmp/edge"}}',
      '{"timestamp":"2026-04-10T09:00:01.000Z","ordinal":1,"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","id":"u1","content":[{"type":"text","text":"Do long work"}]}}}',
      '{"timestamp":"2026-04-10T09:00:02.000Z","ordinal":2,"type":"compacted","payload":{"message":"Compacted history"}}',
      '{"timestamp":"2026-04-10T09:00:03.000Z","ordinal":3,"type":"event_msg","payload":{"type":"turn_aborted","reason":"User cancelled"}}',
      '{"timestamp":"2026-04-10T09:00:04.000Z","ordinal":4,"type":"event_msg","payload":{"truncated',
    ].join('\n')

    const session = parseJsonlSession(raw)!
    expect(session.meta.harness).toBe('codex')
    expect(session.meta.skippedMalformedCount).toBe(1)
    expect(session.meta.skippedMalformedLines).toEqual([5])
    const milestones = session.turns[0].items.filter((i): i is MilestoneTraceItem => i.kind === 'milestone')
    expect(milestones).toHaveLength(2)
    expect(milestones[0].variant).toBe('compaction')
    expect(milestones[0].detail).toBe('Compacted history')
    expect(milestones[0].sourceLines).toEqual([3])
    expect(milestones[1].variant).toBe('error')
    expect(milestones[1].detail).toBe('User cancelled')
    expect(milestones[1].sourceLines).toEqual([4])
  })
})
