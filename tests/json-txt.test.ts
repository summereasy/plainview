import { describe, expect, test } from 'bun:test'
import { tryRenderJsonTxt } from '@/content/json-txt'
import { highlightCode } from '@/content/renderer'

describe('tryRenderJsonTxt', () => {
  test('格式化并高亮 JSON 对象，显示键数、原始字节数与复制按钮', () => {
    const result = tryRenderJsonTxt(' \n{"值":true}', { highlightCode })

    expect(result?.html).toContain('Object · 1 key')
    expect(result?.html).toContain('14 B')
    expect(result?.html).toContain('>Copy</button>')
    expect(result?.html).toMatch(/\n  <span class="hljs-attr">&quot;值&quot;<\/span>/)
    expect(result?.html).toContain('>true</span>')
  })

  test('格式化并高亮普通数组，只提供 JSON 视图', () => {
    const result = tryRenderJsonTxt('[1,2]', { highlightCode })

    expect(result?.html).toContain('Array · 2 items')
    expect(result?.html).toContain('\n  <span class="hljs-number">2</span>\n')
    expect(result?.html).not.toContain('Text Content')
  })

  test('格式化保留超出 JavaScript 安全范围的整数和指数，也保留字符串的转义', () => {
    const raw = '{"id":9007199254740993,"large":1e400,"text":"{} , : \\\" \\u003c"}'
    const result = tryRenderJsonTxt(raw, { highlightCode })

    expect(result?.html).toContain('>9007199254740993</span>')
    expect(result?.html).toContain('>1e400</span>')
    expect(result?.html).toContain('{} , : \\&quot; \\u003c')
  })

  test.each(['普通纯文本', '"字符串"', 'null', ' {broken', '[1,]'])(
    '回退普通文件或无效 JSON：%s', (raw) => {
      expect(tryRenderJsonTxt(raw, { highlightCode })).toBeNull()
    },
  )

  test('原始内容超过 2 MB 时回退，按 UTF-8 字节计算', () => {
    const limit = 2 * 1024 * 1024
    const raw = `{"text":"${'界'.repeat(Math.floor(limit / 3))}"}`

    expect(tryRenderJsonTxt(raw, { highlightCode }) === null).toBe(true)
    expect(tryRenderJsonTxt(`${' '.repeat(limit - 2)}{}`, { highlightCode })?.html).toContain('2.00 MB')
  })

  test('格式化后超过 200 KB 时跳过高亮，并安全显示 JSON 原字符', () => {
    // 缩进前 204796 字节，缩进后 204802 字节。
    const raw = `["${'界'.repeat(68261)}", "<img>"]`
    const rejectHighlight = () => { throw new Error('大 JSON 不应调用高亮') }

    const result = tryRenderJsonTxt(raw, { highlightCode: rejectHighlight })
    expect(result?.html).toContain('&lt;img&gt;')
    expect(result?.html.includes('<img>')).toBe(false)
  })

  test('格式化后恰好 200 KB 仍按 JSON 高亮', () => {
    const raw = `["${'界'.repeat(68260)}x", "<img>"]`
    const result = tryRenderJsonTxt(raw, { highlightCode })

    expect(result?.html.includes('<span class="hljs-string">&quot;&lt;img&gt;&quot;</span>')).toBe(true)
  })

  test('带多行文本和图片占位的 tool_result 默认解包文本，可切换到 JSON', () => {
    const raw = JSON.stringify([
      { type: 'text', text: '\n第一行\n</code><img src=x onerror="alert(1)"> & 第二行' },
      { type: 'image', source: { type: 'base64', data: 'YWJj' } },
      { type: 'text', text: '第三行' },
    ])
    const result = tryRenderJsonTxt(raw, { highlightCode })

    expect(result?.html).toMatch(/aria-pressed="true">Text Content<\/button>/)
    expect(result?.html).toMatch(/aria-pressed="false">Formatted JSON<\/button>/)
    expect(result?.html).toContain('data-json-txt-panel="json" hidden')
    expect(result?.html).toContain('\n第一行\n&lt;/code&gt;&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; 第二行\n\n[Image]\n\n第三行')
    expect(result?.html).not.toContain('<img')
  })

  test('只有一行的 tool_result 默认展示 JSON，仍可切换到文本', () => {
    const result = tryRenderJsonTxt('[{"type":"text","text":"一行文本"},{"type":"image"}]', { highlightCode })

    expect(result?.html).toMatch(/aria-pressed="true">Formatted JSON<\/button>/)
    expect(result?.html).toContain('data-json-txt-panel="text" hidden')
  })

  test.each([
    ['两个单行文本块', ['第一块', '第二块']],
    ['只有回车符的文本块', ['只有\r回车']],
  ] as const)('%s默认展示 JSON', (_, texts) => {
    const blocks = texts.map((text) => ({ type: 'text', text }))
    const result = tryRenderJsonTxt(JSON.stringify(blocks), { highlightCode })

    expect(result?.html).toMatch(/aria-pressed="true">Formatted JSON<\/button>/)
    expect(result?.html).toContain('data-json-txt-panel="text" hidden')
  })

  test.each(['[]', '[{"type":"image"}]', '[{"type":"text","text":42}]', '[{"type":"text","text":"保留"},42]'])(
    '保持非 tool_result 数组为单视图：%s', (raw) => {
      expect(tryRenderJsonTxt(raw, { highlightCode })?.html).not.toContain('Text Content')
    },
  )

  test('复制按钮旁提供可播报复制结果的状态区域', () => {
    expect(tryRenderJsonTxt('{}', { highlightCode })?.html).toMatch(/>Copy<\/button>\s*<span[^>]+role="status"><\/span>/)
  })
})
