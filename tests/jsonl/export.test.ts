import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseJsonlSession } from '@/content/jsonl'
import { renderSessionHtml } from '@/content/jsonl/render'
import type { Session } from '@/content/jsonl/types'
import {
  createMarkdownRenderer,
  highlightCode,
  mermaidBlocks,
  resetMermaidBlocks,
} from '@/content/renderer'
import {
  buildHtmlDocument,
  getExportCss,
  getSessionExportCss,
  sanitizeFilename,
} from '@/shared/export-template'

const REPO_ROOT = resolve(import.meta.dir, '../..')
const FIXTURES = resolve(import.meta.dir, 'fixtures')
const STYLE_CSS = readFileSync(resolve(REPO_ROOT, 'src/content/style.css'), 'utf-8')
const JSONL_STYLE_CSS = readFileSync(resolve(REPO_ROOT, 'src/content/jsonl/styles.css'), 'utf-8')
const readFixture = (name: string) => readFileSync(resolve(FIXTURES, name), 'utf-8')

function makeSafeMdRenderer() {
  return createMarkdownRenderer({ config: { html: false } })
}

describe('Session Export HTML — filename sanitization', () => {
  test('strips .jsonl extension case-insensitively while preserving normal Markdown behavior', () => {
    expect(sanitizeFilename('session-2026-04-01.jsonl')).toBe('session-2026-04-01')
    expect(sanitizeFilename('TRANSCRIPT.JSONL')).toBe('TRANSCRIPT')
    expect(sanitizeFilename('会话记录.Jsonl')).toBe('会话记录')
    expect(sanitizeFilename('.jsonl')).toBe('document')

    // Normal Markdown / text files remain unchanged
    expect(sanitizeFilename('README.md')).toBe('README')
    expect(sanitizeFilename('notes.markdown')).toBe('notes')
    expect(sanitizeFilename('plain.txt')).toBe('plain')
    expect(sanitizeFilename('my doc.mdx')).toBe('my-doc')
  })
})

describe('Session Export HTML — CSS assembly & document template', () => {
  test('appends transformed Session CSS after base export CSS without polluting cachedExportCss', () => {
    const sessionCss = getSessionExportCss(STYLE_CSS, JSONL_STYLE_CSS, 16)
    const mdCssAfter = getExportCss(STYLE_CSS, 16)

    // Session CSS contains theme variables, Trace view styles, and print rules
    expect(sessionCss).toContain('--mdr-bg:')
    expect(sessionCss).toContain('[data-mdr-theme="dark"]')
    expect(sessionCss).toContain('.mdr-jsonl-session')
    expect(sessionCss).toContain('.mdr-jsonl-card')
    expect(sessionCss).toContain('@media print')
    expect(sessionCss).toContain('.mdr-jsonl-inline-action')
    expect(sessionCss).not.toContain('.md-reader__markdown-content')

    // Calling getSessionExportCss must NEVER corrupt cachedExportCss for normal Markdown exports
    expect(mdCssAfter).toContain('--mdr-bg:')
    expect(mdCssAfter).not.toContain('.mdr-jsonl-session')
    expect(mdCssAfter).not.toContain('.mdr-jsonl-card')

    // Standalone HTML document preserves theme metadata, light/dark toggle, and lightbox
    const doc = buildHtmlDocument({
      bodyHtml: '<div class="mdr-jsonl-session">hello</div>',
      title: 'demo-session',
      lightTheme: 'claude',
      darkTheme: 'tokyo-night',
      initialTheme: 'tokyo-night',
      css: sessionCss,
    })
    expect(doc).toContain('data-mdr-theme="tokyo-night"')
    expect(doc).toContain('data-mdr-light="claude"')
    expect(doc).toContain('data-mdr-dark="tokyo-night"')
    expect(doc).toContain('id="mdr-theme-toggle"')
    expect(doc).toContain('.mdr-jsonl-session')
  })
})

describe('Session Export HTML — renderSessionHtml export mode', () => {
  test('always populates static <details> and exports all >80 turns even when lazyDetails or maxTurns are passed', () => {
    const turns = Array.from({ length: 85 }, (_, i) => ({
      index: i + 1,
      id: `turn-${i + 1}`,
      summary: `Prompt ${i + 1}`,
      items: [
        { kind: 'user' as const, id: `u-${i + 1}`, text: `Prompt ${i + 1}`, sourceLines: [i * 3 + 1] },
        { kind: 'thinking' as const, id: `th-${i + 1}`, text: `Thought step ${i + 1}`, sourceLines: [i * 3 + 2] },
        {
          kind: 'tool' as const,
          id: `t-${i + 1}`,
          toolName: 'bash',
          summary: `echo ${i + 1}`,
          argsText: `echo ${i + 1}`,
          argsLang: 'bash',
          outputText: `Result output ${i + 1}`,
          outputBytes: 16,
          sourceLines: [i * 3 + 3],
        },
      ],
    }))
    const session: Session = {
      meta: {
        harness: 'pi',
        harnessLabel: 'Pi',
        turnCount: 85,
        totalLines: 255,
        filteredProtocolCount: 0,
        skippedMalformedCount: 0,
      },
      turns,
      rawLines: Array.from({ length: 255 }, () => '{"secret_raw_payload":"NEVER_LEAK"}'),
    }

    const html = renderSessionHtml(session, {
      mode: 'export',
      lazyDetails: true,
      maxTurns: 50,
      renderMarkdown: makeSafeMdRenderer(),
      highlightCode,
    })

    // All 85 turns must be rendered (ignoring 50-turn cap & explicit maxTurns)
    expect(html).toContain('data-turn-index="1"')
    expect(html).toContain('data-turn-index="51"')
    expect(html).toContain('data-turn-index="85"')
    expect(html).not.toContain('mdr-jsonl-pagination')
    expect(html).not.toContain('data-action="load-more"')
    expect(html).not.toContain('data-action="load-all"')

    // Every <details> must be statically populated (never lazy)
    expect(html).not.toContain('data-lazy="true"')
    expect(html).not.toContain('<div class="mdr-jsonl-card-body"></div>')
    expect(html).toContain('Thought step 85')
    expect(html).toContain('Result output 85')

    // Raw JSON payload & raw buttons never leak
    expect(html).not.toContain('NEVER_LEAK')
    expect(html).not.toContain('mdr-jsonl-raw-btn')
    expect(html).not.toContain('data-raw-lines=')
    expect(html).not.toContain('data-action="toggle-raw"')
  })

  test('omits all interactive controls, raw buttons, Agy Load full buttons, system_injected wrappers, and JS-only Show full content button', () => {
    const agySession = parseJsonlSession(readFixture('agy-compact.jsonl'), {
      filename: 'transcript.jsonl',
    })!
    // Inject an oversized >50KB tool output to verify no JS-only Show full content button appears offline
    agySession.turns[0].items.push({
      kind: 'tool',
      id: 'tool-oversized',
      toolName: 'read_file',
      summary: 'huge.log',
      argsText: '{"path":"huge.log"}',
      argsLang: 'json',
      outputText: 'Z'.repeat(55 * 1024),
      outputBytes: 55 * 1024,
      sourceLines: [99],
    })

    const html = renderSessionHtml(agySession, {
      mode: 'export',
      canLoadFullTranscript: true,
      renderMarkdown: makeSafeMdRenderer(),
      highlightCode,
    })

    // Clean user dialogue & local media preserved
    expect(html).toContain('Fix the broken parser and verify with tests.')
    expect(html).toContain('file:///workspace/demo/ui-bug.png')
    expect(html).toContain('file:///workspace/demo/preview.jpg')
    // No interactive controls or raw buttons
    expect(html).not.toContain('mdr-jsonl-toolbar')
    expect(html).not.toContain('mdr-jsonl-raw-btn')
    expect(html).not.toContain('data-raw-lines=')
    expect(html).not.toContain('data-action="load-full-transcript"')
    expect(html).not.toContain('Load transcript_full.jsonl')
    expect(html).not.toContain('Load full')
    // No JS-only "Show full content" button left broken offline; static truncation text kept
    expect(html).not.toContain('mdr-jsonl-expand-output')
    expect(html).not.toContain('Show full content')
    expect(html).toContain('Output truncated at 50.0 KB')
    // System-injected wrappers & standalone SYSTEM_MESSAGE strictly stripped
    expect(html).not.toContain('mdr-jsonl-placeholder--system_injected')
    expect(html).not.toContain('t3_code_instructions')
    expect(html).not.toContain('session_context')
    expect(html).not.toContain('runtime_info')
    expect(html).not.toContain('Agent process restarted')
  })

  test('respects showThinking and showTools filters and selected Pi branch in export mode', () => {
    const branchedRaw = readFixture('pi-branched.jsonl')
    const branchA = parseJsonlSession(branchedRaw, { branchId: 'b4a' })!

    const noThinkingNoTools = renderSessionHtml(branchA, {
      mode: 'export',
      showThinking: false,
      showTools: false,
      renderMarkdown: makeSafeMdRenderer(),
      highlightCode,
    })
    // Selected branch content preserved; alternate branch omitted; branch <select> omitted
    expect(noThinkingNoTools).toContain('Try approach A with cookies')
    expect(noThinkingNoTools).not.toContain('Try approach B with JWT')
    expect(noThinkingNoTools).not.toContain('data-action="select-branch"')
    expect(noThinkingNoTools).not.toContain('data-item-kind="thinking"')
    expect(noThinkingNoTools).not.toContain('data-item-kind="tool"')

    // Also verify Codex encrypted thinking obeys showThinking in export mode
    const codexSession = parseJsonlSession(readFixture('codex-new.jsonl'))!
    const codexNoThinking = renderSessionHtml(codexSession, {
      mode: 'export',
      showThinking: false,
      showTools: true,
      renderMarkdown: makeSafeMdRenderer(),
      highlightCode,
    })
    expect(codexNoThinking).not.toContain('data-item-kind="thinking"')
    expect(codexNoThinking).not.toContain('mdr-jsonl-placeholder--encrypted_thinking')
    expect(codexNoThinking).toContain('data-item-kind="tool"')
    expect(codexNoThinking).toContain('data-lazy="false"')
  })

  test('strictly escapes HTML/XSS payloads across thinking, tool args/output, and markdown in export mode', () => {
    const session: Session = {
      meta: {
        harness: 'claude',
        harnessLabel: 'Claude Code',
        title: '<script>alert("title")</script>',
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
          summary: '<img src=x onerror=alert(0)>',
          items: [
            {
              kind: 'user',
              id: 'u-1',
              text: 'Review <system-reminder>secret</system-reminder> and <script>alert(1)</script>',
              sourceLines: [1],
            },
            {
              kind: 'thinking',
              id: 'th-1',
              text: 'Inspect <svg onload=alert(2)> safely',
              sourceLines: [2],
            },
            {
              kind: 'tool',
              id: 't-1',
              toolName: 'bash',
              summary: '<script>alert(3)</script>',
              argsText: 'echo "<script>alert(4)</script>"',
              argsLang: 'bash',
              outputText: '<iframe src="javascript:alert(5)"></iframe>',
              outputBytes: 42,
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

    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<svg onload=')
    expect(html).not.toContain('<iframe src=')
    expect(html).toContain('&lt;script&gt;alert(&quot;title&quot;)&lt;/script&gt;')
    expect(html).toContain('&lt;system-reminder&gt;secret&lt;/system-reminder&gt;')
    expect(html).toContain('&lt;svg onload=alert(2)&gt;')
    expect(html).toContain('&lt;iframe src=&quot;javascript:alert(5)&quot;&gt;&lt;/iframe&gt;')
  })

  test('collects Mermaid blocks into isolated mermaidTarget without mutating global mermaidBlocks', () => {
    resetMermaidBlocks()
    const liveMd = createMarkdownRenderer({ config: { html: false } })
    liveMd('```mermaid\ngraph TD; LiveA-->LiveB;\n```')
    expect(mermaidBlocks).toEqual(['graph TD; LiveA-->LiveB;'])

    const exportBlocks: string[] = []
    const exportMd = createMarkdownRenderer({
      config: { html: false },
      mermaidTarget: exportBlocks,
    })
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
          summary: 'Diagram',
          items: [
            {
              kind: 'assistant',
              id: 'a-1',
              text: '```mermaid\nsequenceDiagram\n  A->>B: hi\n```',
              sourceLines: [1],
            },
          ],
        },
      ],
    }

    const html = renderSessionHtml(session, {
      mode: 'export',
      renderMarkdown: exportMd,
      highlightCode,
    })

    expect(html).toContain('<div class="mermaid-placeholder" data-mermaid-idx="0"></div>')
    expect(exportBlocks).toEqual(['sequenceDiagram\n  A->>B: hi'])
    // Global mermaidBlocks for live page must remain completely untouched
    expect(mermaidBlocks).toEqual(['graph TD; LiveA-->LiveB;'])
  })
})
