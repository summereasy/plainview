import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseJsonlSession, sliceRawJsonForLines } from '@/content/jsonl'
import type { MilestoneTraceItem, ThinkingTraceItem, ToolTraceItem } from '@/content/jsonl'

const FIXTURES = resolve(import.meta.dir, 'fixtures')
const readFixture = (name: string) => readFileSync(resolve(FIXTURES, name), 'utf-8')

describe('parseJsonlSession — detection & Pi adapter', () => {
  test('returns null for unknown generic JSONL and empty input, and does not claim HF STS session header as Pi', () => {
    expect(parseJsonlSession('')).toBeNull()
    expect(parseJsonlSession('   \n\n  ')).toBeNull()
    expect(parseJsonlSession(readFixture('unknown.jsonl'))).toBeNull()
    const sts = parseJsonlSession(
      '{"type":"session","harness":"codex","id":"sts-1"}\n{"type":"message","role":"user","content":"hi"}',
    )
    expect(sts?.meta.harness).toBe('sts')
  })

  test('detects Pi v3 session header, metadata, and turns', () => {
    const session = parseJsonlSession(readFixture('pi.jsonl'))
    expect(session).not.toBeNull()
    expect(session!.meta.harness).toBe('pi')
    expect(session!.meta.harnessLabel).toBe('Pi')
    expect(session!.meta.sessionId).toBe('sess-pi-001')
    expect(session!.meta.cwd).toBe('/workspace/demo-app')
    expect(session!.meta.title).toBe('Fix greeting helper')
    expect(session!.meta.model).toBe('gpt-5.4')
    expect(session!.meta.turnCount).toBe(2)
    expect(session!.meta.totalLines).toBe(15)
    expect(session!.turns).toHaveLength(2)
    expect(session!.turns[0].summary).toBe('Inspect src/greet.ts and run tests.')
    expect(session!.turns[1].summary).toBe('Now run the failing build script.')
  })

  test('pairs toolCall with toolResult, preserves embedded image, and tracks 1-based sourceLines', () => {
    const session = parseJsonlSession(readFixture('pi.jsonl'))!
    const turn1 = session.turns[0]
    const tools = turn1.items.filter((i): i is ToolTraceItem => i.kind === 'tool')
    expect(tools).toHaveLength(1)

    const readTool = tools[0]
    expect(readTool.toolName).toBe('read')
    expect(readTool.callId).toBe('call-1')
    expect(readTool.summary).toBe('src/greet.ts')
    expect(readTool.sourceLines).toEqual([7, 8])
    expect(readTool.durationMs).toBe(42)
    expect(readTool.outputText).toContain('export function greet')
    expect(readTool.outputBytes).toBeGreaterThan(0)
    expect(readTool.media).toHaveLength(1)
    expect(readTool.media![0].src.startsWith('data:image/png;base64,')).toBe(true)

    const rawSlice = sliceRawJsonForLines(session.rawLines, readTool.sourceLines)
    expect(rawSlice).toContain('// Line 7')
    expect(rawSlice).toContain('// Line 8')
    expect(rawSlice).toContain('"toolCallId": "call-1"')
  })

  test('extracts thinking without thinkingSignature, emits milestones, aggregates tokens & filters protocol noise', () => {
    const session = parseJsonlSession(readFixture('pi.jsonl'))!

    // Protocol noise: system(e2), custom(e3), thinking_level_change(e4), custom_message display:false(e11)
    expect(session.meta.filteredProtocolCount).toBe(4)

    // Token & duration totals across e6 (1450ms, 2340 tok, $0.0125), e12 (900ms, 620 tok, $0.004), e14 (300ms)
    expect(session.meta.durationMs).toBe(2650)
    expect(session.meta.tokens?.input).toBe(1700)
    expect(session.meta.tokens?.output).toBe(360)
    expect(session.meta.tokens?.cacheRead).toBe(800)
    expect(session.meta.tokens?.cacheWrite).toBe(100)
    expect(session.meta.tokens?.total).toBe(2960)
    expect(session.meta.tokens?.costUsd).toBeCloseTo(0.0165, 6)

    // Thinking
    const thinkItems = session.turns[0].items.filter((i): i is ThinkingTraceItem => i.kind === 'thinking')
    expect(thinkItems).toHaveLength(1)
    expect(thinkItems[0].text).toBe('Let me read src/greet.ts first to see what it exports.')
    expect(JSON.stringify(thinkItems[0])).not.toContain('opaque-sig-abc123')

    // Milestones in turn 1: model_change, compaction, custom_message(display:true)
    const ms1 = session.turns[0].items.filter((i): i is MilestoneTraceItem => i.kind === 'milestone')
    expect(ms1.map((m) => m.variant)).toEqual(['model', 'compaction', 'info'])
    expect(ms1[0].title).toContain('openai/gpt-5.4')
    expect(ms1[1].detail).toBe('Summarized earlier file inspection.')
    expect(ms1[2].title).toBe('hook-notice')

    // Error milestone in turn 2
    const ms2 = session.turns[1].items.filter((i): i is MilestoneTraceItem => i.kind === 'milestone')
    expect(ms2).toHaveLength(1)
    expect(ms2[0].variant).toBe('error')
    expect(ms2[0].detail).toBe('Rate limit exceeded')
  })

  test('resolves Pi v3 tree branches: defaults to last leaf and supports switching by branchId or all', () => {
    const raw = readFixture('pi-branched.jsonl')

    const defaultSession = parseJsonlSession(raw)!
    expect(defaultSession.meta.branches).toHaveLength(2)
    expect(defaultSession.meta.branches![0].id).toBe('b4a')
    expect(defaultSession.meta.branches![0].isDefault).toBe(false)
    expect(defaultSession.meta.branches![1].id).toBe('b5b')
    expect(defaultSession.meta.branches![1].isDefault).toBe(true)
    expect(defaultSession.meta.activeBranchId).toBe('b5b')
    // Active branch has turn 1 ("Refactor auth module") and turn 2 ("Try approach B with JWT"), not approach A
    expect(defaultSession.turns.map((t) => t.summary)).toEqual([
      'Refactor auth module',
      'Try approach B with JWT',
    ])

    // Switch to branch A
    const branchA = parseJsonlSession(raw, { branchId: 'b4a' })!
    expect(branchA.meta.activeBranchId).toBe('b4a')
    expect(branchA.turns.map((t) => t.summary)).toEqual([
      'Refactor auth module',
      'Try approach A with cookies',
    ])

    // Linear 'all' projection includes both branches
    const allLinear = parseJsonlSession(raw, { branchId: 'all' })!
    expect(allLinear.meta.activeBranchId).toBe('all')
    expect(allLinear.turns.map((t) => t.summary)).toEqual([
      'Refactor auth module',
      'Try approach A with cookies',
      'Try approach B with JWT',
    ])
  })

  test('skips blank lines, non-object JSON lines, and truncated trailing JSON while counting skipped lines', () => {
    const raw = [
      '{"type":"session","version":3,"id":"sess-fault","timestamp":"2026-04-01T12:00:00.000Z","cwd":"/tmp/demo"}',
      '',
      '[1, 2, 3]',
      '"just a string"',
      '{"type":"message","id":"m1","parentId":null,"timestamp":"2026-04-01T12:00:01.000Z","message":{"role":"user","content":"Hello"}}',
      '{"type":"message","id":"m2","parentId":"m1","message":{"role":"assistant","content":[{"type":"text","text":"Hi there!"}]}}',
      '{"type":"message","id":"m3","parentId":"m2","message":{"role":"assistant","content":[{"type":"text","text":"half written',
    ].join('\n')

    const session = parseJsonlSession(raw)!
    expect(session.meta.harness).toBe('pi')
    expect(session.meta.skippedMalformedCount).toBe(3)
    expect(session.meta.skippedMalformedLines).toEqual([3, 4, 7])
    expect(session.turns).toHaveLength(1)
    expect(session.turns[0].items.map((i) => ({ kind: i.kind, lines: i.sourceLines }))).toEqual([
      { kind: 'placeholder', lines: [3, 4] },
      { kind: 'user', lines: [5] },
      { kind: 'assistant', lines: [6] },
      { kind: 'placeholder', lines: [7] },
    ])
  })

  test('returns a valid Session with zero turns when Pi file has only header and protocol noise', () => {
    const raw = [
      '{"type":"session","version":3,"id":"sess-empty","timestamp":"2026-04-01T12:00:00.000Z","cwd":"/tmp/empty"}',
      '{"type":"custom","id":"c1","parentId":null,"customType":"heartbeat"}',
    ].join('\n')

    const session = parseJsonlSession(raw)!
    expect(session.meta.harness).toBe('pi')
    expect(session.meta.turnCount).toBe(0)
    expect(session.turns).toHaveLength(0)
    expect(session.meta.filteredProtocolCount).toBe(1)
  })
})
