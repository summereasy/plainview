import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseJsonlSession } from '@/content/jsonl'
import { renderSessionHtml, renderItemDetailHtml } from '@/content/jsonl/render'
import type { Session, ToolTraceItem } from '@/content/jsonl/types'
import { createMarkdownRenderer, highlightCode, mermaidBlocks, resetMermaidBlocks } from '@/content/renderer'

const FIXTURES = resolve(import.meta.dir, 'fixtures')
const readFixture = (name: string) => readFileSync(resolve(FIXTURES, name), 'utf-8')

function makeSafeMdRenderer() {
  resetMermaidBlocks()
  return createMarkdownRenderer({ config: { html: false } })
}

describe('renderSessionHtml — safety, modes, filters & pagination', () => {
  test('renders Pi session header, turns, collapsed cards, and in-place raw source buttons in view mode', () => {
    const session = parseJsonlSession(readFixture('pi.jsonl'))!
    const html = renderSessionHtml(session, {
      mode: 'view',
      renderMarkdown: makeSafeMdRenderer(),
      highlightCode,
    })

    // Header metadata
    expect(html).toContain('Pi')
    expect(html).toContain('Fix greeting helper')
    expect(html).toContain('gpt-5.4')
    expect(html).toContain('/workspace/demo-app')
    expect(html).toContain('Filtered 4 protocol')

    // Turns & collapsed lazy cards
    expect(html).toContain('data-turn-index="1"')
    expect(html).toContain('data-turn-index="2"')
    expect(html).toContain('data-item-kind="thinking"')
    expect(html).toContain('data-item-kind="tool"')
    expect(html).toContain('data-lazy="true"')
    expect(html).toContain('src/greet.ts')

    // In-place raw buttons with 1-based line numbers
    expect(html).toContain('mdr-jsonl-raw-btn')
    expect(html).toContain('data-raw-lines="7,8"')
    expect(html).toContain('L7-8')

    // Lazy details body should NOT eagerly dump full tool output in view mode
    expect(html).not.toContain('export function greet')
  })

  test('escapes raw HTML/XSS in user/assistant markdown and tool output', () => {
    const session: Session = {
      meta: {
        harness: 'pi',
        harnessLabel: 'Pi',
        turnCount: 1,
        totalLines: 3,
        filteredProtocolCount: 0,
        skippedMalformedCount: 0,
      },
      rawLines: ['{}', '{}', '{}'],
      turns: [
        {
          index: 1,
          id: 'turn-1',
          summary: 'XSS check',
          items: [
            {
              kind: 'user',
              id: 'u-1',
              text: 'Check <USER_REQUEST> and <script>alert(1)</script>',
              sourceLines: [1],
            },
            {
              kind: 'assistant',
              id: 'a-1',
              text: '---\nHorizontal rule kept\n---\n<img src=x onerror=alert(2)>',
              sourceLines: [2],
            },
            {
              kind: 'tool',
              id: 't-1',
              toolName: 'bash',
              summary: 'echo "<script>bad()</script>"',
              argsText: 'echo "<script>bad()</script>"',
              argsLang: 'bash',
              outputText: '<img src=x onerror=alert(3)>',
              outputBytes: 28,
              sourceLines: [3],
            },
          ],
        },
      ],
    }

    const html = renderSessionHtml(session, {
      mode: 'export',
      renderMarkdown: makeSafeMdRenderer(),
      highlightCode,
    })

    // Raw dangerous tags must never appear unescaped
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<img src=x onerror')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('&lt;USER_REQUEST&gt;')
    expect(html).toContain('&lt;img src=x onerror=alert(2)&gt;')
    // Horizontal rule content must NOT be stripped as YAML frontmatter
    expect(html).toContain('Horizontal rule kept')
    // Tool output is eagerly rendered in export mode and strictly escaped
    expect(html).toContain('&lt;img src=x onerror=alert(3)&gt;')
  })

  test('export mode eagerly populates details and strips raw buttons, toolbar, and system_injected placeholders', () => {
    const session = parseJsonlSession(readFixture('pi.jsonl'))!
    session.turns[0].items.push({
      kind: 'placeholder',
      id: 'ph-sys',
      reason: 'system_injected',
      label: 'System prompt wrapper stripped',
      sourceLines: [2],
    })
    session.turns[0].items.push({
      kind: 'placeholder',
      id: 'ph-media',
      reason: 'media_unavailable',
      label: 'Image unavailable',
      sourceLines: [8],
    })

    const html = renderSessionHtml(session, {
      mode: 'export',
      renderMarkdown: makeSafeMdRenderer(),
      highlightCode,
    })

    // Eager details populated
    expect(html).toContain('export function greet')
    expect(html).toContain('data:image/png;base64,')
    expect(html).toContain('data-lazy="false"')
    // Stripped interactive chrome & noise
    expect(html).not.toContain('mdr-jsonl-raw-btn')
    expect(html).not.toContain('mdr-jsonl-toolbar')
    expect(html).not.toContain('System prompt wrapper stripped')
    // Causal placeholder kept
    expect(html).toContain('Image unavailable')
  })

  test('respects showThinking and showTools filters', () => {
    const session = parseJsonlSession(readFixture('pi.jsonl'))!
    const html = renderSessionHtml(session, {
      mode: 'view',
      showThinking: false,
      showTools: false,
      renderMarkdown: makeSafeMdRenderer(),
      highlightCode,
    })

    expect(html).not.toContain('data-item-kind="thinking"')
    expect(html).not.toContain('data-item-kind="tool"')
    expect(html).toContain('Inspect src/greet.ts and run tests.')
  })

  test('paginates sessions with >80 turns to 50 in view mode and renders all in export mode', () => {
    const turns = Array.from({ length: 85 }, (_, i) => ({
      index: i + 1,
      id: `turn-${i + 1}`,
      summary: `Question ${i + 1}`,
      items: [
        {
          kind: 'user' as const,
          id: `u-${i + 1}`,
          text: `Question ${i + 1}`,
          sourceLines: [i + 1],
        },
      ],
    }))
    const session: Session = {
      meta: {
        harness: 'pi',
        harnessLabel: 'Pi',
        turnCount: 85,
        totalLines: 85,
        filteredProtocolCount: 0,
        skippedMalformedCount: 0,
      },
      turns,
      rawLines: turns.map(() => '{}'),
    }

    const viewHtml = renderSessionHtml(session, {
      mode: 'view',
      renderMarkdown: makeSafeMdRenderer(),
    })
    expect(viewHtml).toContain('data-turn-index="50"')
    expect(viewHtml).not.toContain('data-turn-index="51"')
    expect(viewHtml).toContain('data-action="load-more"')
    expect(viewHtml).toContain('Showing 50 of 85 turns')

    const exportHtml = renderSessionHtml(session, {
      mode: 'export',
      renderMarkdown: makeSafeMdRenderer(),
    })
    expect(exportHtml).toContain('data-turn-index="85"')
    expect(exportHtml).not.toContain('data-action="load-more"')
  })

  test('truncates oversized tool output over threshold in detail view and allows fullOutput override', () => {
    const bigOutput = 'A'.repeat(60 * 1024)
    const toolItem: ToolTraceItem = {
      kind: 'tool',
      id: 'tool-big',
      toolName: 'read',
      summary: 'big.txt',
      outputText: bigOutput,
      outputBytes: bigOutput.length,
      sourceLines: [1],
    }

    const truncatedHtml = renderItemDetailHtml(toolItem, {
      mode: 'view',
      expandThresholdBytes: 50 * 1024,
      highlightCode,
    })
    expect(truncatedHtml).toContain('mdr-jsonl-expand-output')
    expect(truncatedHtml.length).toBeLessThan(bigOutput.length)

    const fullHtml = renderItemDetailHtml(toolItem, {
      mode: 'view',
      expandThresholdBytes: 50 * 1024,
      fullOutput: true,
      highlightCode,
    })
    expect(fullHtml).not.toContain('mdr-jsonl-expand-output')
    expect(fullHtml).toContain(bigOutput)
  })

  test('renders clear empty state when session has zero turns and preserves multiple mermaid blocks across items', () => {
    const emptySession: Session = {
      meta: {
        harness: 'pi',
        harnessLabel: 'Pi',
        turnCount: 0,
        totalLines: 1,
        filteredProtocolCount: 0,
        skippedMalformedCount: 0,
      },
      turns: [],
      rawLines: ['{}'],
    }
    const emptyHtml = renderSessionHtml(emptySession, {
      mode: 'view',
      renderMarkdown: makeSafeMdRenderer(),
    })
    expect(emptyHtml).toContain('mdr-jsonl-empty')

    // Verify mermaid blocks accumulate across multiple trace items in one session render
    const md = makeSafeMdRenderer()
    const multiMermaid: Session = {
      meta: {
        harness: 'pi',
        harnessLabel: 'Pi',
        turnCount: 2,
        totalLines: 2,
        filteredProtocolCount: 0,
        skippedMalformedCount: 0,
      },
      rawLines: ['{}', '{}'],
      turns: [
        {
          index: 1,
          id: 'turn-1',
          summary: 'First',
          items: [{ kind: 'assistant', id: 'a1', text: '```mermaid\ngraph TD; A-->B;\n```', sourceLines: [1] }],
        },
        {
          index: 2,
          id: 'turn-2',
          summary: 'Second',
          items: [{ kind: 'assistant', id: 'a2', text: '```mermaid\ngraph LR; C-->D;\n```', sourceLines: [2] }],
        },
      ],
    }
    const html = renderSessionHtml(multiMermaid, { mode: 'view', renderMarkdown: md })
    expect(html).toContain('data-mermaid-idx="0"')
    expect(html).toContain('data-mermaid-idx="1"')
    expect(mermaidBlocks).toHaveLength(2)
  })
})
