import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseJsonlSession, renderItemDetailHtml, sliceRawJsonForLines } from '@/content/jsonl'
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

describe('parseJsonlSession — non-Agent generic JSONL rejection', () => {
  test('returns null for generic non-Agent JSONL formats', () => {
    // Plain data records
    expect(
      parseJsonlSession(
        [
          '{"id":1,"name":"widget","price":9.99}',
          '{"id":2,"name":"gadget","price":19.99}',
        ].join('\n'),
      ),
    ).toBeNull()

    // Structured application log lines
    expect(
      parseJsonlSession(
        [
          '{"timestamp":"2026-04-01T10:00:00Z","level":"info","service":"api","msg":"listening"}',
          '{"timestamp":"2026-04-01T10:00:05Z","level":"error","service":"api","msg":"timeout"}',
        ].join('\n'),
      ),
    ).toBeNull()

    // Analytics events with sessionId + generic type (must NOT false-positive as Claude Code)
    expect(
      parseJsonlSession(
        [
          '{"sessionId":"web-123","type":"user","action":"page_view","url":"/home"}',
          '{"sessionId":"web-123","type":"system","action":"heartbeat"}',
        ].join('\n'),
      ),
    ).toBeNull()

    // NDJSON arrays / primitives only
    expect(parseJsonlSession('[1, 2, 3]\n["a", "b"]\n42\n"hello"')).toBeNull()

    // Partial session header without harness and without STS messages
    expect(
      parseJsonlSession(
        [
          '{"type":"session","user":"alice","startedAt":"2026-04-01T00:00:00Z"}',
          '{"type":"click","target":"#submit"}',
        ].join('\n'),
      ),
    ).toBeNull()

    // Non-Agent fixture files
    expect(parseJsonlSession(readFixture('unknown.jsonl'))).toBeNull()
    expect(parseJsonlSession(readFixture('generic-logs.jsonl'))).toBeNull()
    expect(parseJsonlSession(readFixture('generic-analytics.jsonl'))).toBeNull()
  })
})

describe('parseJsonlSession — Claude Code adapter', () => {
  test('detects renamed Claude sessions and keeps the latest manual title ahead of any automatic title', () => {
    const raw = [
      '{"type":"custom-title","sessionId":"cc-renamed","customTitle":"Original name"}',
      '{"type":"custom-title","sessionId":"cc-renamed","title":"Manual name"}',
      '{"type":"ai-title","sessionId":"cc-renamed","aiTitle":"Automatic name"}',
      '{"type":"custom-title","sessionId":"cc-renamed","customTitle":""}',
    ]

    const renamed = parseJsonlSession(raw[0])
    expect(renamed?.meta.harness).toBe('claude')
    expect(renamed?.meta.title).toBe('Original name')
    expect(parseJsonlSession(raw.join('\n'))?.meta.title).toBe('Manual name')
  })

  test('preserves large tool parameters for detail rendering without formatting them during normalization', () => {
    const input = { path: 'src/large.ts', patch: { text: 'x'.repeat(100 * 1024) } }
    const raw = JSON.stringify({
      type: 'assistant',
      sessionId: 'cc-large-tool',
      uuid: 'a1',
      message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input }] },
    })

    const tool = parseJsonlSession(raw)?.turns[0].items[0] as ToolTraceItem
    expect(tool.summary).toBe('src/large.ts')
    expect(tool.argsText === undefined).toBe(true)
    expect(tool.rawArgs).toEqual(input)
    const detail = renderItemDetailHtml(tool, { mode: 'view' })
    expect(detail).toContain('&quot;patch&quot;: {\n    &quot;text&quot;:')
    expect(detail).toContain(input.patch.text)
  })

  test('detects Claude Code session and normalizes basic string user/assistant turns with metadata and sourceLines', () => {
    const raw = [
      '{"type":"user","uuid":"u1","parentUuid":null,"isSidechain":false,"sessionId":"cc-sess-001","cwd":"/workspace/app","timestamp":"2026-04-02T09:00:00.000Z","message":{"role":"user","content":"Explain src/main.ts"}}',
      '{"type":"assistant","uuid":"a1","parentUuid":"u1","isSidechain":false,"sessionId":"cc-sess-001","timestamp":"2026-04-02T09:00:03.000Z","message":{"id":"msg_01","role":"assistant","model":"claude-sonnet-4-6","content":[{"type":"text","text":"It boots the HTTP server."}]}}',
      '{"type":"ai-title","sessionId":"cc-sess-001","aiTitle":"Explain main entrypoint"}',
    ].join('\n')

    const session = parseJsonlSession(raw)
    expect(session).not.toBeNull()
    expect(session!.meta.harness).toBe('claude')
    expect(session!.meta.harnessLabel).toBe('Claude Code')
    expect(session!.meta.sessionId).toBe('cc-sess-001')
    expect(session!.meta.cwd).toBe('/workspace/app')
    expect(session!.meta.title).toBe('Explain main entrypoint')
    expect(session!.meta.model).toBe('claude-sonnet-4-6')
    expect(session!.meta.turnCount).toBe(1)
    expect(session!.meta.totalLines).toBe(3)
    expect(session!.meta.durationMs).toBe(3000)

    const turn1 = session!.turns[0]
    expect(turn1.summary).toBe('Explain src/main.ts')
    const userItem = turn1.items[0] as UserTraceItem
    const asstItem = turn1.items[1] as AssistantTraceItem
    expect(userItem.kind).toBe('user')
    expect(userItem.text).toBe('Explain src/main.ts')
    expect(userItem.sourceLines).toEqual([1])
    expect(asstItem.kind).toBe('assistant')
    expect(asstItem.text).toBe('It boots the HTTP server.')
    expect(asstItem.sourceLines).toEqual([2])
    expect(sliceRawJsonForLines(session!.rawLines, asstItem.sourceLines)).toContain('claude-sonnet-4-6')
  })

  test('silently filters all Claude Code protocol noise, folds isMeta into system_injected placeholder, and emits error milestones', () => {
    const session = parseJsonlSession(readFixture('claude.jsonl'))!
    expect(session.meta.harness).toBe('claude')
    expect(session.meta.totalLines).toBe(25)
    // 12 noise record types + 1 non-error system record = 13
    expect(session.meta.filteredProtocolCount).toBe(13)
    expect(session.meta.title).toBe('Fix server port configuration')
    expect(session.meta.cwd).toBe('/workspace/service')
    expect(session.meta.turnCount).toBe(2)

    // isMeta: true on L6 is folded into system_injected placeholder inside Turn 1 (does not create a new turn)
    const placeholders = session.turns[0].items.filter(
      (item): item is PlaceholderTraceItem => item.kind === 'placeholder',
    )
    expect(placeholders).toHaveLength(1)
    expect(placeholders[0].reason).toBe('system_injected')
    expect(placeholders[0].sourceLines).toEqual([6])

    // Error system record on L18 emits an error milestone in Turn 1
    const turn1Milestones = session.turns[0].items.filter(
      (item): item is MilestoneTraceItem => item.kind === 'milestone',
    )
    expect(turn1Milestones).toHaveLength(1)
    expect(turn1Milestones[0].variant).toBe('error')
    expect(turn1Milestones[0].detail).toContain('pre-commit hook failed')
    expect(turn1Milestones[0].sourceLines).toEqual([18])

    // API error assistant record on L22 emits an error milestone in Turn 2
    const turn2Milestones = session.turns[1].items.filter(
      (item): item is MilestoneTraceItem => item.kind === 'milestone',
    )
    expect(turn2Milestones).toHaveLength(1)
    expect(turn2Milestones[0].variant).toBe('error')
    expect(turn2Milestones[0].detail).toContain('overloaded_error')
    expect(turn2Milestones[0].sourceLines).toEqual([22])
  })

  test('normalizes thinking, pairs tool_use with tool_result without starting a new turn, preserves media, and aggregates usage & cost-state', () => {
    const session = parseJsonlSession(readFixture('claude.jsonl'))!

    // Cost-state & usage aggregation
    expect(session.meta.model).toBe('claude-sonnet-4-6')
    expect(session.meta.durationMs).toBe(12450)
    expect(session.meta.tokens?.input).toBe(3500)
    expect(session.meta.tokens?.output).toBe(320)
    expect(session.meta.tokens?.cacheRead).toBe(1000)
    expect(session.meta.tokens?.cacheWrite).toBe(100)
    expect(session.meta.tokens?.total).toBe(4920)
    expect(session.meta.tokens?.costUsd).toBeCloseTo(0.0452, 6)

    // Turn 1: thinking (no signature leaked) + Read tool paired with L13 tool_result
    const turn1 = session.turns[0]
    const thinkItems = turn1.items.filter((i): i is ThinkingTraceItem => i.kind === 'thinking')
    expect(thinkItems).toHaveLength(1)
    expect(thinkItems[0].text).toBe('Let me inspect src/server.ts first.')
    expect(thinkItems[0].durationMs).toBe(420)
    expect(thinkItems[0].sourceLines).toEqual([12])
    expect(JSON.stringify(thinkItems[0])).not.toContain('sig-secret-xyz')

    const turn1Tools = turn1.items.filter((i): i is ToolTraceItem => i.kind === 'tool')
    expect(turn1Tools).toHaveLength(1)
    expect(turn1Tools[0].toolName).toBe('Read')
    expect(turn1Tools[0].callId).toBe('toolu_01')
    expect(turn1Tools[0].summary).toBe('src/server.ts')
    expect(turn1Tools[0].outputText).toBe('export const PORT = 3000\n')
    expect(turn1Tools[0].outputBytes).toBeGreaterThan(0)
    expect(turn1Tools[0].sourceLines).toEqual([12, 13])

    const rawPaired = sliceRawJsonForLines(session.rawLines, turn1Tools[0].sourceLines)
    expect(rawPaired).toContain('// Line 12')
    expect(rawPaired).toContain('// Line 13')
    expect(rawPaired).toContain('"tool_use_id": "toolu_01"')

    // Turn 2: user image block + Bash tool paired with is_error tool_result on L21
    const turn2 = session.turns[1]
    const turn2User = turn2.items[0] as UserTraceItem
    expect(turn2User.kind).toBe('user')
    expect(turn2User.text).toBe('Look at this screenshot and run tests.')
    expect(turn2User.media).toHaveLength(1)
    expect(turn2User.media![0].src.startsWith('data:image/png;base64,')).toBe(true)
    expect(turn2User.sourceLines).toEqual([19])

    const turn2Tools = turn2.items.filter((i): i is ToolTraceItem => i.kind === 'tool')
    expect(turn2Tools).toHaveLength(1)
    expect(turn2Tools[0].toolName).toBe('Bash')
    expect(turn2Tools[0].callId).toBe('toolu_02')
    expect(turn2Tools[0].summary).toBe('bun test')
    expect(renderItemDetailHtml(turn2Tools[0], { mode: 'view' })).toContain('language-bash')
    expect(turn2Tools[0].isError).toBe(true)
    expect(turn2Tools[0].errorMessage).toContain('Error: 1 test failed')
    expect(turn2Tools[0].outputText).toBe('Error: 1 test failed')
    expect(turn2Tools[0].sourceLines).toEqual([20, 21])
  })

  test('deduplicates repeated message.id usage across split Claude Code assistant blocks and falls back to cost-state modelUsage', () => {
    const raw = [
      '{"type":"user","uuid":"u1","parentUuid":null,"isSidechain":false,"sessionId":"cc-dedup","message":{"role":"user","content":"Hi"}}',
      '{"type":"assistant","uuid":"a1","parentUuid":"u1","isSidechain":false,"sessionId":"cc-dedup","message":{"id":"msg_same","role":"assistant","model":"claude-opus-4-6","content":[{"type":"thinking","thinking":"Hmm"}],"usage":{"input_tokens":500,"output_tokens":10}}}',
      '{"type":"assistant","uuid":"a2","parentUuid":"a1","isSidechain":false,"sessionId":"cc-dedup","message":{"id":"msg_same","role":"assistant","model":"claude-opus-4-6","content":[{"type":"text","text":"Hello!"}],"usage":{"input_tokens":500,"output_tokens":40}}}',
      '{"type":"cost-state","sessionId":"cc-dedup","totalCostUSD":0.012,"totalDuration":1500}',
    ].join('\n')

    const session = parseJsonlSession(raw)!
    expect(session.meta.tokens?.input).toBe(500)
    expect(session.meta.tokens?.output).toBe(40)
    expect(session.meta.tokens?.total).toBe(540)
    expect(session.meta.tokens?.costUsd).toBeCloseTo(0.012, 6)
    expect(session.meta.durationMs).toBe(1500)
  })
})

describe('parseJsonlSession — HF STS-Format adapter', () => {
  test('detects HF STS with harness header, normalizes user/assistant/thinking/reasoning_content, and filters role=system', () => {
    const session = parseJsonlSession(readFixture('sts.jsonl'))
    expect(session).not.toBeNull()
    expect(session!.meta.harness).toBe('sts')
    expect(session!.meta.harnessLabel).toBe('HF STS')
    expect(session!.meta.sessionId).toBe('sts-sess-001')
    expect(session!.meta.title).toBe('Check package dependencies')
    expect(session!.meta.model).toBe('deepseek-r1')
    expect(session!.meta.cwd).toBe('/workspace/demo')
    expect(session!.meta.turnCount).toBe(2)
    expect(session!.meta.totalLines).toBe(10)
    expect(session!.meta.filteredProtocolCount).toBe(1)
    expect(session!.meta.durationMs).toBe(8000)

    // Turn 1 has user (L3), reasoning_content thinking (L4), thinking (L6), assistant (L6)
    const turn1 = session!.turns[0]
    expect(turn1.summary).toBe('Read package.json and check scripts.')
    const user1 = turn1.items[0] as UserTraceItem
    expect(user1.kind).toBe('user')
    expect(user1.sourceLines).toEqual([3])

    const thinkItems = turn1.items.filter((i): i is ThinkingTraceItem => i.kind === 'thinking')
    expect(thinkItems).toHaveLength(2)
    expect(thinkItems[0].text).toBe('I should read package.json to inspect available scripts.')
    expect(thinkItems[0].sourceLines).toEqual([4])
    expect(thinkItems[1].text).toBe('Only a test script is defined.')
    expect(thinkItems[1].sourceLines).toEqual([6])

    const asst1 = turn1.items.find((i): i is AssistantTraceItem => i.kind === 'assistant')!
    expect(asst1.text).toBe('`package.json` defines `test: bun test`.')
    expect(asst1.sourceLines).toEqual([6])
  })

  test('detects simplified non-Pi STS header with top-level role messages without colliding with Pi v3', () => {
    const simplifiedSts = [
      '{"type":"session","id":"sts-simple-1","timestamp":"2026-04-03T09:00:00Z"}',
      '{"type":"message","role":"user","content":"Hello STS"}',
      '{"type":"message","role":"assistant","content":"Hi from STS!"}',
    ].join('\n')

    const stsSession = parseJsonlSession(simplifiedSts)
    expect(stsSession).not.toBeNull()
    expect(stsSession!.meta.harness).toBe('sts')
    expect(stsSession!.turns).toHaveLength(1)
    expect(stsSession!.turns[0].items[0].sourceLines).toEqual([2])
    expect(stsSession!.turns[0].items[1].sourceLines).toEqual([3])

    // Pi v3 fixture MUST still be detected as Pi, never HF STS
    const piSession = parseJsonlSession(readFixture('pi.jsonl'))
    expect(piSession).not.toBeNull()
    expect(piSession!.meta.harness).toBe('pi')
  })

  test('does not let Pi hijack simplified HF STS sessions that have id + cwd on the session header', () => {
    const simplifiedStsWithCwd = [
      '{"type":"session","id":"s1","cwd":"/tmp"}',
      '{"type":"message","role":"user","content":"List files in /tmp"}',
      '{"type":"message","role":"assistant","content":"Done listing /tmp."}',
    ].join('\n')

    const session = parseJsonlSession(simplifiedStsWithCwd)
    expect(session).not.toBeNull()
    expect(session!.meta.harness).toBe('sts')
    expect(session!.meta.cwd).toBe('/tmp')
    expect(session!.turns.length).toBeGreaterThan(0)
    expect(session!.turns[0].summary).toBe('List files in /tmp')
  })

  test('pairs OpenAI-style tool_calls with role=tool results, parses JSON string arguments, aggregates usage, and tracks sourceLines', () => {
    const session = parseJsonlSession(readFixture('sts.jsonl'))!

    // Usage totals: (300+420) input, (45+30) output, (345+450) total
    expect(session.meta.tokens?.input).toBe(720)
    expect(session.meta.tokens?.output).toBe(75)
    expect(session.meta.tokens?.total).toBe(795)

    // Turn 1 tool call (JSON string arguments) paired with L5 role=tool
    const turn1Tools = session.turns[0].items.filter((i): i is ToolTraceItem => i.kind === 'tool')
    expect(turn1Tools).toHaveLength(1)
    expect(turn1Tools[0].toolName).toBe('read_file')
    expect(turn1Tools[0].callId).toBe('call_sts_1')
    expect(turn1Tools[0].summary).toBe('package.json')
    expect(turn1Tools[0].argsLang).toBe('json')
    expect(turn1Tools[0].argsText).toContain('"path": "package.json"')
    expect(turn1Tools[0].outputText).toBe('{"scripts":{"test":"bun test"}}')
    expect(turn1Tools[0].outputBytes).toBeGreaterThan(0)
    expect(turn1Tools[0].sourceLines).toEqual([4, 5])

    const rawSlice = sliceRawJsonForLines(session.rawLines, turn1Tools[0].sourceLines)
    expect(rawSlice).toContain('// Line 4')
    expect(rawSlice).toContain('// Line 5')
    expect(rawSlice).toContain('"tool_call_id": "call_sts_1"')

    // Turn 2 tool call (object arguments) paired with L9 is_error=true role=tool
    const turn2Tools = session.turns[1].items.filter((i): i is ToolTraceItem => i.kind === 'tool')
    expect(turn2Tools).toHaveLength(1)
    expect(turn2Tools[0].toolName).toBe('run_command')
    expect(turn2Tools[0].callId).toBe('call_sts_2')
    expect(turn2Tools[0].summary).toBe('bun test')
    expect(turn2Tools[0].argsLang).toBe('bash')
    expect(turn2Tools[0].isError).toBe(true)
    expect(turn2Tools[0].errorMessage).toContain('FAIL: 1 test failed')
    expect(turn2Tools[0].outputText).toBe('FAIL: 1 test failed')
    expect(turn2Tools[0].sourceLines).toEqual([8, 9])
  })

  test('pairs STS tool result without tool_call_id to last unpaired tool call and handles malformed lines', () => {
    const raw = [
      '{"type":"session","harness":"custom-agent","id":"sts-fallback"}',
      '{"type":"message","role":"user","content":"Check git status"}',
      '{"type":"message","role":"assistant","tool_calls":[{"type":"function","function":{"name":"shell","arguments":"{\\"cmd\\":\\"git status\\"}"}}]}',
      '{"type":"message","role":"tool","name":"shell","content":"On branch main"}',
      '{"type":"message","role":"assistant","content":"half written',
    ].join('\n')

    const session = parseJsonlSession(raw)!
    expect(session.meta.harness).toBe('sts')
    expect(session.meta.skippedMalformedCount).toBe(1)
    expect(session.meta.skippedMalformedLines).toEqual([5])

    const tools = session.turns[0].items.filter((i): i is ToolTraceItem => i.kind === 'tool')
    expect(tools).toHaveLength(1)
    expect(tools[0].toolName).toBe('shell')
    expect(tools[0].summary).toBe('git status')
    expect(tools[0].outputText).toBe('On branch main')
    expect(tools[0].sourceLines).toEqual([3, 4])
  })
})
