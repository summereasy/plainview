import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createMarkdownRenderer } from '@/content/renderer'
import { isDefaultWrapLanguage, sanitizeLanguageLabel } from '@/content/code-block'
import { preparePrettyJson } from '@/content/json-format'
import { getExportCss } from '@/shared/export-template'
import { removeCopyButtons } from '../cli/render'

const REPO_ROOT = resolve(import.meta.dir, '..')
const STYLE_CSS = readFileSync(resolve(REPO_ROOT, 'src/content/style.css'), 'utf-8')

describe('Code block header & default wrapping', () => {
  const renderMd = createMarkdownRenderer()

  test('identifies natural-language code block languages for default wrapping', () => {
    expect(isDefaultWrapLanguage('text')).toBe(true)
    expect(isDefaultWrapLanguage('TEXT')).toBe(true)
    expect(isDefaultWrapLanguage('plaintext')).toBe(true)
    expect(isDefaultWrapLanguage('txt')).toBe(true)

    expect(isDefaultWrapLanguage('')).toBe(false)
    expect(isDefaultWrapLanguage(undefined)).toBe(false)
    expect(isDefaultWrapLanguage('ts')).toBe(false)
    expect(isDefaultWrapLanguage('python')).toBe(false)
    expect(isDefaultWrapLanguage('bash')).toBe(false)
  })

  test('sanitizes language labels while keeping legitimate symbols like c++ and c#', () => {
    expect(sanitizeLanguageLabel('text')).toBe('text')
    expect(sanitizeLanguageLabel('c++')).toBe('c++')
    expect(sanitizeLanguageLabel('c#')).toBe('c#')
    expect(sanitizeLanguageLabel('vb.net')).toBe('vb.net')
    expect(sanitizeLanguageLabel('x"><img/src=x/onerror=alert(1)>')).toBe('')
  })

  test('renders text fence wrapped by default with header separated from scrollable pre', () => {
    const html = renderMd('```text\nSplit this migration into parts. Give each part to its own agent.\n```')

    expect(html).toContain('class="md-reader__code-block is-wrapped"')
    expect(html).toContain('data-code-wrap="true"')
    expect(html).toContain('<span class="md-reader__code-lang">text</span>')
    expect(html).toContain('md-reader__btn--wrap')
    expect(html).toContain('aria-pressed="true"')
    expect(html).toContain('md-reader__btn--copy')

    // Header and actions must live outside <pre> so horizontal scrolling never drags them
    const headerEnd = html.indexOf('</div><pre class="hljs-pre">')
    expect(headerEnd).toBeGreaterThan(-1)
    const preHtml = html.slice(html.indexOf('<pre class="hljs-pre">'))
    expect(preHtml).not.toContain('md-reader__code-header')
    expect(preHtml).not.toContain('md-reader__btn--copy')
    expect(preHtml).not.toContain('md-reader__btn--wrap')
  })

  test('renders programming language and unlabeled fences unwrapped by default', () => {
    const tsHtml = renderMd('```ts\nconst answer = 42\n```')
    expect(tsHtml).toContain('class="md-reader__code-block"')
    expect(tsHtml).not.toContain('is-wrapped')
    expect(tsHtml).toContain('data-code-wrap="false"')
    expect(tsHtml).toContain('<span class="md-reader__code-lang">ts</span>')
    expect(tsHtml).toContain('aria-pressed="false"')

    const plainHtml = renderMd('```\nplain ascii tree\n```')
    expect(plainHtml).not.toContain('is-wrapped')
    expect(plainHtml).toContain('data-code-wrap="false"')
    expect(plainHtml).toContain('<span class="md-reader__code-lang"></span>')
  })

  test('CLI export strips interactive actions, keeps non-empty language header, and drops empty header', () => {
    const textExport = removeCopyButtons(renderMd('```text\nhello world\n```'))
    expect(textExport).not.toContain('md-reader__code-actions')
    expect(textExport).not.toContain('md-reader__btn--copy')
    expect(textExport).not.toContain('md-reader__btn--wrap')
    expect(textExport).toContain('<div class="md-reader__code-header"><span class="md-reader__code-lang">text</span></div>')
    expect(textExport).toContain('class="md-reader__code-block is-wrapped"')

    const unlabeledExport = removeCopyButtons(renderMd('```\nno lang\n```'))
    expect(unlabeledExport).not.toContain('md-reader__code-actions')
    expect(unlabeledExport).not.toContain('md-reader__code-header')
  })

  test('export CSS includes transformed code-block header and wrap rules', () => {
    const css = getExportCss(STYLE_CSS, 16)
    expect(css).toContain('.md-content .md-reader__code-block')
    expect(css).toContain('.md-content .md-reader__code-header')
    expect(css).toContain('.md-content .md-reader__code-block.is-wrapped > pre > code')
    expect(css).toContain('.md-content .md-reader__code-block > pre[hidden]')
    expect(css).not.toContain('code.hljs[lang]::before')
  })
})

describe('JSON code block pretty-print toggle', () => {
  const renderMd = createMarkdownRenderer()

  test('defaults single-line valid JSON to pretty view while preserving lossless tokens', () => {
    const raw = '{"id":900719925474099312345,"rate":1e-7,"answers":{"has_receipt":{"type":"noul","noul":0.9997}}}'
    const html = renderMd(`\`\`\`json\n${raw}\n\`\`\``)

    expect(html).toContain('class="md-reader__code-block is-pretty"')
    expect(html).toContain('data-code-pretty="true"')
    expect(html).toContain('md-reader__btn--pretty')
    expect(html).toContain('aria-pressed="true"')
    expect(html).toContain('data-code-view="pretty"><code')
    expect(html).toContain('data-code-view="raw" hidden><code')
    expect(html).toContain('900719925474099312345')
    expect(html).toContain('1e-7')
  })

  test('keeps multi-line JSON in raw view by default while offering manual pretty toggle when formatting differs', () => {
    const multiLine = '{\n    "a": 1,\n    "b": {"c": 2}\n}'
    const html = renderMd(`\`\`\`json\n${multiLine}\n\`\`\``)

    expect(html).not.toContain('is-pretty')
    expect(html).toContain('data-code-pretty="false"')
    expect(html).toContain('md-reader__btn--pretty')
    expect(html).toContain('data-code-view="pretty" hidden><code')
    expect(html).toContain('data-code-view="raw"><code')
  })

  test('omits pretty toggle for already-formatted JSON and invalid JSON snippets', () => {
    const alreadyPretty = '{\n  "a": 1,\n  "b": [\n    2,\n    3\n  ]\n}'
    expect(preparePrettyJson(alreadyPretty)).toBeNull()
    const alreadyHtml = renderMd(`\`\`\`json\n${alreadyPretty}\n\`\`\``)
    expect(alreadyHtml).not.toContain('md-reader__btn--pretty')
    expect(alreadyHtml).not.toContain('data-code-view=')

    const invalidJson = '{"a": 1, /* comment */ ...}'
    expect(preparePrettyJson(invalidJson)).toBeNull()
    const invalidHtml = renderMd(`\`\`\`json\n${invalidJson}\n\`\`\``)
    expect(invalidHtml).not.toContain('md-reader__btn--pretty')
  })

  test('CLI export drops hidden alternate pre and keeps active pretty JSON view', () => {
    const raw = '{"model":"d3-nano-oQ8e","usage":{"input_tokens":108}}'
    const exported = removeCopyButtons(renderMd(`\`\`\`json\n${raw}\n\`\`\``))

    expect(exported).not.toContain('md-reader__btn--pretty')
    expect(exported).toContain('data-code-view="pretty"')
    expect(exported).not.toContain('data-code-view="raw"')
  })
})
