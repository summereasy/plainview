import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseJsonlSession } from '@/content/jsonl'
import { renderSessionHtml, renderItemDetailHtml, renderRawDrawerHtml } from '@/content/jsonl/render'
import type { Session, ToolTraceItem, TraceItem } from '@/content/jsonl/types'
import { createMarkdownRenderer, highlightCode, mermaidBlocks, resetMermaidBlocks } from '@/content/renderer'

const FIXTURES = resolve(import.meta.dir, 'fixtures')
const readFixture = (name: string) => readFileSync(resolve(FIXTURES, name), 'utf-8')

function makeSafeMdRenderer() {
  resetMermaidBlocks()
  return createMarkdownRenderer({ config: { html: false } })
}

function makeSession(...itemsByTurn: TraceItem[][]): Session {
  return {
    meta: {
      harness: 'pi',
      harnessLabel: 'Pi',
      turnCount: itemsByTurn.length,
      totalLines: 0,
      filteredProtocolCount: 0,
      skippedMalformedCount: 0,
    },
    rawLines: [],
    turns: itemsByTurn.map((items, index) => ({
      index: index + 1,
      id: `turn-${index + 1}`,
      summary: `Question ${index + 1}`,
      items,
    })),
  }
}

describe('renderSessionHtml — safety, modes, filters & pagination', () => {
  test('保留长 Markdown 文档中的多个普通表格', () => {
    const table = '| Name | Size |\n| --- | --- |\n| Log | 42 |'
    const renderMarkdown = makeSafeMdRenderer()
    const doc = `${table}\n\n${'正文段落，包含可正常渲染的 Markdown。\n\n'.repeat(4000)}${table}`
    expect(new TextEncoder().encode(doc).length).toBeGreaterThan(65_536)
    expect(renderMarkdown(doc).match(/<table>/g)).toHaveLength(2)
  })

  test('数百行分散的竖线不会禁用表格', () => {
    const table = '| Name | Size |\n| --- | --- |\n| Log | 42 |'
    const doc = '路径 A | 路径 B\r\n\r\n'.repeat(300) + table
    expect(makeSafeMdRenderer()(doc)).toContain('<table>')
  })

  test('escapes large Markdown code fences without syntax highlighting', () => {
    const renderMarkdown = makeSafeMdRenderer()
    const fence = (code: string) => '~~~js\n' + code + '\n~~~'
    const line = 'const marker = "<script>"; // 中文\n'

    expect(renderMarkdown(fence(line))).toContain('hljs-keyword')
    const html = renderMarkdown(fence(line.repeat(1450)))
    expect(html).toContain('const marker = &quot;&lt;script&gt;&quot;')
    expect(html).not.toContain('hljs-keyword')
    expect(html).not.toContain('<script>')
  })

  test('renders thousands of pipe-bearing log lines and a 100 KB code block in under 500 ms', () => {
    const renderMarkdown = makeSafeMdRenderer()
    const table = '| Group | Value |\n| Name | Size |\n| --- | --- |\n| Log | 42 |'
    expect(renderMarkdown(table)).toContain('<table>')

    const session = makeSession([
      {
        kind: 'user',
        id: 'u1',
        text: '# Trace\n\n' + 'info | parsing data\r\n'.repeat(3000) + '\n<script>log</script>\n\n' + table,
        sourceLines: [],
      },
      {
        kind: 'assistant',
        id: 'a1',
        text: '~~~js\n' + 'const answer = 42;\n'.repeat(6000) + '~~~',
        sourceLines: [],
      },
    ])

    const start = performance.now()
    const html = renderSessionHtml(session, { mode: 'export', renderMarkdown })
    expect(performance.now() - start).toBeLessThan(500)
    expect(html).toContain('<h1>Trace</h1>')
    expect(html).toContain('&lt;script&gt;log&lt;/script&gt;')
    expect(html).toContain('const answer = 42;')
    expect(html).not.toContain('hljs-keyword')
    expect(html).not.toContain('<table>')
  })

  test('previews oversized user and assistant messages and includes their full text on demand or in exports', () => {
    const text = '消息开头\n\n' + '中文🙂'.repeat(7300) + '\n\n**正文末尾**'
    const user = { kind: 'user' as const, id: 'u1', text, sourceLines: [] }
    const assistant = { kind: 'assistant' as const, id: 'a1', text, sourceLines: [] }
    const session = makeSession([user, assistant])
    const renderMarkdown = makeSafeMdRenderer()

    const preview = renderSessionHtml(session, { mode: 'view', renderMarkdown })
    expect(preview.match(/Show full content/g)).toHaveLength(2)
    expect(preview.match(/data-truncated="true"/g)).toHaveLength(2)
    expect(preview.includes('正文末尾')).toBe(false)

    const expanded = renderSessionHtml(session, {
      mode: 'view',
      renderMarkdown,
      expandedItemIds: new Set([user.id]),
    })
    expect(expanded.match(/Show full content/g)).toHaveLength(1)
    expect(expanded.match(/<strong>正文末尾<\/strong>/g)).toHaveLength(1)

    const exported = renderSessionHtml(session, { mode: 'export', renderMarkdown })
    expect(exported.match(/<strong>正文末尾<\/strong>/g)).toHaveLength(2)
    expect(exported.includes('Show full content')).toBe(false)
  })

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

  test('prevents XSS injection via malicious fenced code block language in view and export modes', () => {
    const maliciousFence = '```x"><img/src=x/onerror=alert(1)>\nconsole.log("safe")\n```'
    const session: Session = {
      meta: {
        harness: 'pi',
        harnessLabel: 'Pi',
        turnCount: 1,
        totalLines: 1,
        filteredProtocolCount: 0,
        skippedMalformedCount: 0,
      },
      rawLines: ['{}'],
      turns: [
        {
          index: 1,
          id: 'turn-1',
          summary: 'Fence XSS check',
          items: [
            {
              kind: 'assistant',
              id: 'a-xss',
              text: maliciousFence,
              sourceLines: [1],
            },
          ],
        },
      ],
    }

    for (const mode of ['view', 'export'] as const) {
      const html = renderSessionHtml(session, {
        mode,
        renderMarkdown: makeSafeMdRenderer(),
        highlightCode,
      })
      expect(html).not.toContain('<img')
      expect(html).not.toContain('onerror=')
      expect(html).toContain('console.log(&quot;safe&quot;)')
    }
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

  test('respects showThinking and showTools filters, including Codex encrypted thinking & placeholders', () => {
    const session: Session = {
      meta: {
        harness: 'codex',
        harnessLabel: 'Codex',
        turnCount: 1,
        totalLines: 6,
        filteredProtocolCount: 0,
        skippedMalformedCount: 1,
        skippedMalformedLines: [6],
      },
      rawLines: ['{}', '{}', '{}', '{}', '{}', '{"broken'],
      turns: [
        {
          index: 1,
          id: 'turn-1',
          summary: 'Investigate build failure',
          items: [
            { kind: 'user', id: 'u-1', text: 'Investigate build failure', sourceLines: [1] },
            { kind: 'thinking', id: 'th-1', text: 'Plaintext reasoning', sourceLines: [2] },
            { kind: 'thinking', id: 'th-enc', text: '', encrypted: true, sourceLines: [3] },
            {
              kind: 'placeholder',
              id: 'ph-enc',
              reason: 'encrypted_thinking',
              label: 'Encrypted reasoning omitted',
              sourceLines: [4],
            },
            {
              kind: 'tool',
              id: 'tool-1',
              toolName: 'bash',
              summary: 'pnpm build',
              argsText: 'pnpm build',
              argsLang: 'bash',
              outputText: 'OK',
              outputBytes: 2,
              sourceLines: [5],
            },
          ],
        },
      ],
    }

    // Both ON (default): shows normal thinking, encrypted thinking, encrypted_thinking placeholder, and tool + counts
    const allOn = renderSessionHtml(session, {
      mode: 'view',
      showThinking: true,
      showTools: true,
      renderMarkdown: makeSafeMdRenderer(),
      highlightCode,
    })
    expect(allOn).toContain('data-item-id="th-1"')
    expect(allOn).toContain('data-item-id="th-enc"')
    expect(allOn).toContain('data-item-id="ph-enc"')
    expect(allOn).toContain('data-item-id="tool-1"')
    expect(allOn).toContain('data-filter="thinking" aria-pressed="true"')
    expect(allOn).toContain('data-filter="tools" aria-pressed="true"')
    expect(allOn).toContain('class="mdr-jsonl-chip-count">3</span>')
    expect(allOn).toContain('class="mdr-jsonl-chip-count">1</span>')
    // Top lightweight malformed line notice includes line number
    expect(allOn).toContain('Skipped 1 malformed line')
    expect(allOn).toContain('L6')

    // Thinking OFF, Tools ON: hides all thinking & encrypted_thinking placeholder, keeps tool
    const noThinking = renderSessionHtml(session, {
      mode: 'view',
      showThinking: false,
      showTools: true,
      renderMarkdown: makeSafeMdRenderer(),
      highlightCode,
    })
    expect(noThinking).not.toContain('data-item-id="th-1"')
    expect(noThinking).not.toContain('data-item-id="th-enc"')
    expect(noThinking).not.toContain('data-item-id="ph-enc"')
    expect(noThinking).toContain('data-item-id="tool-1"')
    expect(noThinking).toContain('data-filter="thinking" aria-pressed="false"')
    expect(noThinking).toContain('data-filter="tools" aria-pressed="true"')

    // Thinking ON, Tools OFF: keeps thinking & encrypted_thinking, hides tool
    const noTools = renderSessionHtml(session, {
      mode: 'view',
      showThinking: true,
      showTools: false,
      renderMarkdown: makeSafeMdRenderer(),
      highlightCode,
    })
    expect(noTools).toContain('data-item-id="th-1"')
    expect(noTools).toContain('data-item-id="th-enc"')
    expect(noTools).toContain('data-item-id="ph-enc"')
    expect(noTools).not.toContain('data-item-id="tool-1"')
    expect(noTools).toContain('data-filter="thinking" aria-pressed="true"')
    expect(noTools).toContain('data-filter="tools" aria-pressed="false"')
  })

  test('renders Pi branch selector only when multiple branches exist and marks active or linear all option', () => {
    // Single-branch session: no branch selector
    const single = parseJsonlSession(readFixture('pi.jsonl'))!
    const singleHtml = renderSessionHtml(single, {
      mode: 'view',
      renderMarkdown: makeSafeMdRenderer(),
    })
    expect(singleHtml).not.toContain('data-action="select-branch"')

    // Multi-branch Pi session: default branch selected + linear all option
    const branchedRaw = readFixture('pi-branched.jsonl')
    const defaultBranch = parseJsonlSession(branchedRaw)!
    const defaultHtml = renderSessionHtml(defaultBranch, {
      mode: 'view',
      renderMarkdown: makeSafeMdRenderer(),
    })
    expect(defaultHtml).toContain('data-action="select-branch"')
    expect(defaultHtml).toContain('<option value="b5b" selected>')
    expect(defaultHtml).toContain('<option value="b4a">')
    expect(defaultHtml).toContain('<option value="all">All entries (linear)</option>')
    expect(defaultHtml).toContain('<strong>Branches</strong> 2')

    // Linear 'all' projection marks value="all" selected
    const linearSession = parseJsonlSession(branchedRaw, { branchId: 'all' })!
    const linearHtml = renderSessionHtml(linearSession, {
      mode: 'view',
      renderMarkdown: makeSafeMdRenderer(),
    })
    expect(linearHtml).toContain('<option value="all" selected>All entries (linear)</option>')
    expect(linearHtml).toContain('Try approach A with cookies')
    expect(linearHtml).toContain('Try approach B with JWT')

    // Fallback when activeBranchId is omitted on a multi-branch session: default branch is selected
    const noActiveBranch: Session = {
      ...defaultBranch,
      meta: { ...defaultBranch.meta, activeBranchId: undefined },
    }
    const fallbackHtml = renderSessionHtml(noActiveBranch, {
      mode: 'view',
      renderMarkdown: makeSafeMdRenderer(),
    })
    expect(fallbackHtml).toContain('<option value="b5b" selected>')

    // Export mode strips interactive branch selector
    const exportHtml = renderSessionHtml(defaultBranch, {
      mode: 'export',
      renderMarkdown: makeSafeMdRenderer(),
    })
    expect(exportHtml).not.toContain('data-action="select-branch"')
  })

  test('paginates strictly above 80 turns (80 = all, 81 = first 50 + load-more/load-all), supports explicit maxTurns, and renders all in export mode', () => {
    const makeSessionWithTurns = (count: number): Session => {
      const turns = Array.from({ length: count }, (_, i) => ({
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
      return {
        meta: {
          harness: 'pi',
          harnessLabel: 'Pi',
          turnCount: count,
          totalLines: count,
          filteredProtocolCount: 0,
          skippedMalformedCount: 0,
        },
        turns,
        rawLines: turns.map(() => '{}'),
      }
    }

    // Boundary 80 turns: NO pagination triggered
    const session80 = makeSessionWithTurns(80)
    const html80 = renderSessionHtml(session80, {
      mode: 'view',
      renderMarkdown: makeSafeMdRenderer(),
    })
    expect(html80).toContain('data-turn-index="1"')
    expect(html80).toContain('data-turn-index="80"')
    expect(html80).not.toContain('data-action="load-more"')
    expect(html80).not.toContain('data-action="load-all"')

    // Boundary 81 turns: first 50 rendered + load-more (+31) + load-all (81)
    const session81 = makeSessionWithTurns(81)
    const html81 = renderSessionHtml(session81, {
      mode: 'view',
      renderMarkdown: makeSafeMdRenderer(),
    })
    expect(html81).toContain('data-turn-index="50"')
    expect(html81).not.toContain('data-turn-index="51"')
    expect(html81).toContain('Showing 50 of 81 turns')
    expect(html81).toContain('data-action="load-more">Load more (+31)</button>')
    expect(html81).toContain('data-action="load-all">Load all (81)</button>')

    // Explicit maxTurns expansion (e.g. after clicking load-more on 120 turns)
    const session120 = makeSessionWithTurns(120)
    const html100of120 = renderSessionHtml(session120, {
      mode: 'view',
      maxTurns: 100,
      renderMarkdown: makeSafeMdRenderer(),
    })
    expect(html100of120).toContain('data-turn-index="100"')
    expect(html100of120).not.toContain('data-turn-index="101"')
    expect(html100of120).toContain('Showing 100 of 120 turns')
    expect(html100of120).toContain('Load more (+20)')
    expect(html100of120).toContain('Load all (120)')

    const htmlAll120 = renderSessionHtml(session120, {
      mode: 'view',
      maxTurns: 120,
      renderMarkdown: makeSafeMdRenderer(),
    })
    expect(htmlAll120).toContain('data-turn-index="120"')
    expect(htmlAll120).not.toContain('data-action="load-more"')

    // Export mode renders all turns with no pagination controls
    const exportHtml = renderSessionHtml(session81, {
      mode: 'export',
      renderMarkdown: makeSafeMdRenderer(),
    })
    expect(exportHtml).toContain('data-turn-index="81"')
    expect(exportHtml).not.toContain('data-action="load-more"')
    expect(exportHtml).not.toContain('data-action="load-all"')
  })

  test('paginates a short session once its first Turn reaches 300 Trace Items', () => {
    const session = makeSession(
      Array.from({ length: 300 }, (_, index) => ({
        kind: 'tool',
        id: `tool-${index}`,
        toolName: 'Read',
        summary: 'small tool call',
        sourceLines: [],
      })),
      [{ kind: 'user', id: 'later', text: 'Later question', sourceLines: [] }],
    )
    const renderMarkdown = makeSafeMdRenderer()
    const firstPage = renderSessionHtml(session, { mode: 'view', renderMarkdown })
    expect(firstPage).toContain('data-item-id="tool-299"')
    expect(firstPage).toContain('Showing 1 of 2 turns')
    expect(firstPage).toContain('Load more (+1)')
    expect(firstPage).toContain('Load all (2)')
    expect(firstPage).not.toContain('Later question')

    const expanded = renderSessionHtml(session, { mode: 'view', maxTurns: 2, renderMarkdown })
    expect(expanded).toContain('Later question')
    expect(expanded).not.toContain('Load more')
  })

  test('paginates a short session when visible previews reach 200 KB across Turns', () => {
    const text = 'x'.repeat(50 * 1024)
    const session = makeSession(
      [
        { kind: 'user', id: 'u1', text, sourceLines: [] },
        { kind: 'assistant', id: 'a1', text, sourceLines: [] },
      ],
      [
        { kind: 'user', id: 'u2', text, sourceLines: [] },
        { kind: 'assistant', id: 'a2', text, sourceLines: [] },
      ],
      [{ kind: 'user', id: 'u3', text: 'Final question', sourceLines: [] }],
    )
    const renderMarkdown = makeSafeMdRenderer()
    const firstPage = renderSessionHtml(session, { mode: 'view', renderMarkdown })
    expect(firstPage).toContain('Showing 2 of 3 turns')
    expect(firstPage).not.toContain('Final question')

    const exported = renderSessionHtml(session, { mode: 'export', renderMarkdown })
    expect(exported).toContain('Final question')
  })

  test('defers a later oversized Turn whole and excludes hidden cards from the first-page budget', () => {
    const session = makeSession(
      [{ kind: 'user', id: 'u1', text: 'First question', sourceLines: [] }],
      Array.from({ length: 310 }, (_, index) => ({
        kind: 'tool',
        id: `tool-${index}`,
        toolName: 'Read',
        summary: 'small tool call',
        sourceLines: [],
      })),
      [{ kind: 'user', id: 'u3', text: 'Final question', sourceLines: [] }],
    )
    const renderMarkdown = makeSafeMdRenderer()
    const firstPage = renderSessionHtml(session, { mode: 'view', renderMarkdown })
    expect(firstPage).toContain('Showing 1 of 3 turns')
    expect(firstPage).not.toContain('data-item-id="tool-0"')

    const withoutTools = renderSessionHtml(session, { mode: 'view', showTools: false, renderMarkdown })
    expect(withoutTools).toContain('Final question')
    expect(withoutTools).not.toContain('Load more')
  })

  test('skips inner detail DOM and syntax highlighting for lazy cards until rendered on demand', () => {
    const session = parseJsonlSession(readFixture('pi.jsonl'))!
    let highlightCalls = 0
    const spyHighlight = (code: string, lang?: string) => {
      highlightCalls++
      return highlightCode(code, lang)
    }

    const lazyHtml = renderSessionHtml(session, {
      mode: 'view',
      lazyDetails: true,
      renderMarkdown: makeSafeMdRenderer(),
      highlightCode: spyHighlight,
    })
    expect(highlightCalls).toBe(0)
    expect(lazyHtml).toContain('<div class="mdr-jsonl-card-body"></div>')
    expect(lazyHtml).toContain('data-lazy="true"')

    // On-demand detail rendering populates inner DOM and runs syntax highlighting
    const toolItem = session.turns[0].items.find((i): i is ToolTraceItem => i.kind === 'tool')!
    const detailHtml = renderItemDetailHtml(toolItem, {
      mode: 'view',
      highlightCode: spyHighlight,
    })
    expect(highlightCalls).toBeGreaterThan(0)
    expect(detailHtml).toContain('src/greet.ts')
    expect(detailHtml).toContain('export function greet')
  })

  test('truncates oversized tool output over 50 KB boundary (including UTF-8), preserves size badge, skips huge highlight, and allows fullOutput override', () => {
    const exactLimit = 'A'.repeat(50 * 1024)
    const exactItem: ToolTraceItem = {
      kind: 'tool',
      id: 'tool-exact',
      toolName: 'read',
      summary: 'exact.txt',
      outputText: exactLimit,
      outputBytes: exactLimit.length,
      sourceLines: [1],
    }
    const exactHtml = renderItemDetailHtml(exactItem, {
      mode: 'view',
      highlightCode,
    })
    expect(exactHtml).not.toContain('data-truncated="true"')
    expect(exactHtml).not.toContain('mdr-jsonl-expand-output')
    expect(exactHtml).toContain(exactLimit)

    // 1 byte over 50 KB triggers truncation + byte size badge + Show full button
    const overLimit = 'B'.repeat(50 * 1024 + 1)
    const overItem: ToolTraceItem = {
      kind: 'tool',
      id: 'tool-over',
      toolName: 'read',
      summary: 'over.txt',
      argsText: 'X'.repeat(60 * 1024),
      argsLang: 'json',
      outputText: overLimit,
      outputLang: 'json',
      outputBytes: overLimit.length,
      sourceLines: [2],
    }
    let hugeHighlightCalls = 0
    const spyHighlight = (code: string, lang?: string) => {
      hugeHighlightCalls++
      return highlightCode(code, lang)
    }
    const truncatedHtml = renderItemDetailHtml(overItem, {
      mode: 'view',
      highlightCode: spyHighlight,
    })
    expect(truncatedHtml).toContain('data-truncated="true"')
    expect(truncatedHtml).toContain('mdr-jsonl-expand-output')
    expect(truncatedHtml).toContain('50.0 KB')
    expect(truncatedHtml).toContain('data-item-id="tool-over"')
    expect(hugeHighlightCalls).toBe(0)

    // Full output override expands completely without truncation bar
    const fullHtml = renderItemDetailHtml(overItem, {
      mode: 'view',
      fullOutput: true,
      highlightCode: spyHighlight,
    })
    expect(fullHtml).not.toContain('data-truncated="true"')
    expect(fullHtml).not.toContain('mdr-jsonl-expand-output')
    expect(fullHtml).toContain(overLimit)

    // Multibyte UTF-8 text (20k CJK chars = 60,000 bytes > 51,200 bytes) truncates by UTF-8 byte length
    const utf8Output = '汉'.repeat(20_000)
    const utf8Item: ToolTraceItem = {
      kind: 'tool',
      id: 'tool-utf8',
      toolName: 'read',
      summary: 'zh.txt',
      outputText: utf8Output,
      sourceLines: [3],
    }
    const utf8Truncated = renderItemDetailHtml(utf8Item, {
      mode: 'view',
    })
    expect(utf8Truncated).toContain('data-truncated="true"')
    expect(utf8Truncated).toContain('58.6 KB')

    const utf8Full = renderItemDetailHtml(utf8Item, {
      mode: 'view',
      fullOutput: true,
    })
    expect(utf8Full).not.toContain('data-truncated="true"')
    expect(utf8Full).toContain('58.6 KB')
    expect(utf8Full).toContain(utf8Output)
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

  test('emits in-place malformed_line placeholders with sourceLines and raw button in view mode (and omits raw button in export mode)', () => {
    const raw = [
      '{"type":"session","version":3,"id":"sess-bad","timestamp":"2026-04-01T12:00:00.000Z","cwd":"/tmp"}',
      '[1, 2, 3]',
      '{"type":"message","id":"m1","parentId":null,"message":{"role":"user","content":"First turn"}}',
      '{"type":"message","id":"m2","parentId":"m1","message":{"role":"assistant","content":[{"type":"text","text":"Reply 1"}]}}',
      '{"broken_mid_turn',
      '{"type":"message","id":"m3","parentId":"m2","message":{"role":"user","content":"Second turn"}}',
      '{"broken_end_1',
      '{"broken_end_2',
    ].join('\n')

    const session = parseJsonlSession(raw)!
    expect(session.meta.skippedMalformedCount).toBe(4)
    expect(session.meta.skippedMalformedLines).toEqual([2, 5, 7, 8])
    expect(session.turns).toHaveLength(2)

    const turn1Malformed = session.turns[0].items.filter(
      (i) => i.kind === 'placeholder' && i.reason === 'malformed_line',
    )
    const turn2Malformed = session.turns[1].items.filter(
      (i) => i.kind === 'placeholder' && i.reason === 'malformed_line',
    )
    expect(turn1Malformed.map((i) => i.sourceLines)).toEqual([[2], [5]])
    expect(turn2Malformed.map((i) => i.sourceLines)).toEqual([[7, 8]])

    const viewHtml = renderSessionHtml(session, {
      mode: 'view',
      renderMarkdown: makeSafeMdRenderer(),
      highlightCode,
    })
    expect(viewHtml).toContain('mdr-jsonl-placeholder--malformed_line')
    expect(viewHtml).toContain('data-raw-lines="2"')
    expect(viewHtml).toContain('data-raw-lines="5"')
    expect(viewHtml).toContain('data-raw-lines="7,8"')

    const exportHtml = renderSessionHtml(session, {
      mode: 'export',
      renderMarkdown: makeSafeMdRenderer(),
      highlightCode,
    })
    expect(exportHtml).toContain('mdr-jsonl-placeholder--malformed_line')
    expect(exportHtml).not.toContain('mdr-jsonl-raw-btn')
    expect(exportHtml).not.toContain('data-raw-lines=')

    // Zero-turn session with malformed line must keep empty state intact
    const zeroTurnRaw = [
      '{"type":"session","version":3,"id":"sess-empty-bad","cwd":"/tmp"}',
      '{"broken_only',
    ].join('\n')
    const zeroTurn = parseJsonlSession(zeroTurnRaw)!
    expect(zeroTurn.turns).toHaveLength(0)
    expect(zeroTurn.meta.skippedMalformedCount).toBe(1)
    const zeroHtml = renderSessionHtml(zeroTurn, {
      mode: 'view',
      renderMarkdown: makeSafeMdRenderer(),
    })
    expect(zeroHtml).toContain('mdr-jsonl-empty')
  })

  test('skips syntax highlighting in raw JSON drawer when raw slice exceeds 50 KB', () => {
    let highlightCalls = 0
    const spyHighlight = (code: string, lang?: string) => {
      highlightCalls++
      return highlightCode(code, lang)
    }

    const smallHtml = renderRawDrawerHtml('{"ok":true}', 'L1', spyHighlight)
    expect(highlightCalls).toBe(1)
    expect(smallHtml).toContain('Raw JSON (L1)')
    expect(smallHtml).toContain('language-json')

    highlightCalls = 0
    const hugeRaw = `{"data":"<script>x</script>${'A'.repeat(50 * 1024 + 16)}"}`
    const hugeHtml = renderRawDrawerHtml(hugeRaw, 'L2', spyHighlight)
    expect(highlightCalls).toBe(0)
    expect(hugeHtml).toContain('Raw JSON (L2)')
    expect(hugeHtml).not.toContain('<script>')
    expect(hugeHtml).toContain('&lt;script&gt;x&lt;/script&gt;')
  })
})
