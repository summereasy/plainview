import { expect, test } from 'bun:test'
import { ADAPTERS, parseJsonlRecords, parseJsonlSession } from '../src/content/jsonl'
import { extractSessionTitleFromChunk, extractSessionTitleFromSession } from '../src/content/session-title'
import { getCachedSessionTitle } from '../src/content/sidebar-store'

function jsonl(...records: unknown[]): string {
  return records.map((record) => JSON.stringify(record)).join('\n')
}

test('五种 Adapter 均可直接从记录流嗅探标题', async () => {
  const fixtures = {
    claude: 'claude.jsonl', pi: 'pi.jsonl', codex: 'codex-new.jsonl', agy: 'agy-full.jsonl', sts: 'sts.jsonl',
  }
  for (const adapter of ADAPTERS) {
    const raw = await Bun.file(new URL(`./jsonl/fixtures/${fixtures[adapter.id]}`, import.meta.url)).text()
    const { records } = parseJsonlRecords(raw)
    const result = adapter.sniffTitle(records.values())
    expect(result?.title).toBeTruthy()
    expect(extractSessionTitleFromChunk(raw)).toEqual({ ...result, harness: adapter.id })
  }
})

test('仅含标题的 Claude 会话由同一个 Adapter 识别并解析', () => {
  const raw = jsonl(
    { type: 'custom-title', sessionId: 'claude', title: '  Shared title  ' },
    { type: 'ai-title', sessionId: 'claude', aiTitle: 'Generated title' },
  )
  expect(extractSessionTitleFromChunk(raw)).toEqual({ title: 'Shared title', source: 'explicit', harness: 'claude' })
  expect(parseJsonlSession(raw)?.meta.title).toBe('Shared title')
})

test('Claude 自定义标题覆盖自动标题及首条用户摘要', () => {
  const user = { type: 'user', sessionId: 'claude', uuid: 'u1', message: { content: 'First question' } }
  const ai = { type: 'ai-title', sessionId: 'claude', aiTitle: 'Generated name' }
  const custom = { type: 'custom-title', sessionId: 'claude', customTitle: 'Renamed session' }

  expect(extractSessionTitleFromChunk(jsonl(user, ai))).toEqual({
    title: 'Generated name', source: 'explicit', harness: 'claude',
  })
  expect(extractSessionTitleFromChunk(jsonl(user, custom, ai))).toEqual({
    title: 'Renamed session', source: 'explicit', harness: 'claude',
  })
})

test('Claude 忽略 isMeta 和工具结果，摘录首条用户正文', () => {
  const meta = { type: 'user', sessionId: 'claude', uuid: 'setup', isMeta: true, message: { content: 'Setup' } }
  const tool = { type: 'user', message: { content: [{ type: 'tool_result', text: 'Tool output' }] } }
  const user = { type: 'user', message: { content: [{ type: 'text', text: '\n# Fix parser\nDetails' }] } }
  expect(extractSessionTitleFromChunk(jsonl(meta, tool, user))).toEqual({
    title: 'Fix parser', source: 'first-user', harness: 'claude',
  })
})

test('Pi 的 session_info.name 覆盖较早的用户摘要', () => {
  const header = { type: 'session', version: 3, id: 'pi' }
  const user = { type: 'message', message: { role: 'user', content: 'First Pi request\nMore details' } }
  expect(extractSessionTitleFromChunk(jsonl(header, user))).toEqual({
    title: 'First Pi request', source: 'first-user', harness: 'pi',
  })
  expect(extractSessionTitleFromChunk(jsonl(header, user, { type: 'session_info', name: 'New Pi name' }))).toEqual({
    title: 'New Pi name', source: 'explicit', harness: 'pi',
  })
})

test('HF STS 使用 session.title，缺省时读取顶层 user 正文', () => {
  const header = { type: 'session', harness: 'smolagents', id: 'sts' }
  const user = { type: 'message', role: 'user', content: ['Read dependency list'] }
  expect(extractSessionTitleFromChunk(jsonl(header, user))).toEqual({
    title: 'Read dependency list', source: 'first-user', harness: 'sts',
  })
  expect(extractSessionTitleFromChunk(jsonl({ ...header, title: 'Dependency review' }, user))).toEqual({
    title: 'Dependency review', source: 'explicit', harness: 'sts',
  })
})

test('Codex 新版 UserMessage 忽略 environment_context 壳', () => {
  const header = { type: 'session_meta', payload: { id: 'codex' } }
  const environment = {
    type: 'response_item',
    payload: { type: 'message', role: 'user', content: '<environment_context>\ncwd=/workspace\n</environment_context>' },
  }
  const user = {
    type: 'event_msg', payload: {
      type: 'item_completed',
      item: { type: 'UserMessage', content: [{ type: 'text', text: 'Check the rollout\nDetails' }] },
    },
  }
  expect(extractSessionTitleFromChunk(jsonl(header, environment, user))).toEqual({
    title: 'Check the rollout', source: 'first-user', harness: 'codex',
  })
})

test('Codex 可读取旧版顶层 user 和仅有 response_item 的会话', () => {
  const user = {
    type: 'message', role: 'user',
    content: [{ type: 'input_text', text: '<environment_context>cwd=/tmp</environment_context>\nAdd a CLI flag' }],
  }
  const expected = { title: 'Add a CLI flag', source: 'first-user', harness: 'codex' }
  expect(extractSessionTitleFromChunk(jsonl({ instructions: 'Setup', git: {} }, user))).toEqual(expected)
  expect(extractSessionTitleFromChunk(jsonl(
    { type: 'session_meta', payload: {} },
    { type: 'response_item', payload: user },
  ))).toEqual(expected)
})

test('Agy 提取 USER_INPUT 壳内的正文，也支持精简会话缺少结束标签', () => {
  const user = { type: 'USER_INPUT', step_index: 0, source: 'USER_EXPLICIT', created_at: '2026-04-02T00:00:00Z' }
  const content = '<runtime_info>metadata</runtime_info>\n<USER_REQUEST>\nInspect the parser\nDetails'
  const expected = { title: 'Inspect the parser', source: 'first-user', harness: 'agy' }
  expect(extractSessionTitleFromChunk(jsonl({ ...user, content }))).toEqual(expected)
  expect(extractSessionTitleFromChunk(jsonl({
    ...user, content: content + '\n</USER_REQUEST>\n<instructions>Ignore</instructions>',
  }))).toEqual(expected)
})

test('部分读取保留完整行并跳过截断尾行', () => {
  const header = { type: 'session', version: 3 }
  const user = { type: 'message', message: { role: 'user', content: 'Keep this request' } }
  const tail = '{"type":"session_info","name":"Incomp'
  expect(extractSessionTitleFromChunk([jsonl(header), jsonl(user), tail].join('\r\n'), { isPartial: true })).toEqual({
    title: 'Keep this request', source: 'first-user', harness: 'pi',
  })
  expect(extractSessionTitleFromChunk(jsonl(header) + '\n' + tail, { isPartial: true })).toBeNull()
})

test('普通 JSONL 不会因相似的 user 字段被识别为 Session', () => {
  expect(extractSessionTitleFromChunk(jsonl({
    type: 'user', sessionId: 'analytics', message: { content: 'Unrelated log' },
  }))).toBeNull()
})

test('完整解析回填跳过前置 Session setup 合成轮次，保留首条真实用户输入', () => {
  const piWithModelChange = jsonl(
    { type: 'session', version: 3, id: 'pi-1' },
    { type: 'model_change', provider: 'anthropic', modelId: 'claude-sonnet' },
    { type: 'message', message: { role: 'user', content: '帮我查一下模型配置\n补充细节' } },
  )
  const parsedPi = parseJsonlSession(piWithModelChange)
  expect(parsedPi?.turns[0]?.summary).toBe('Session setup')
  expect(extractSessionTitleFromSession(parsedPi!)).toEqual({
    title: '帮我查一下模型配置',
    source: 'first-user',
    harness: 'pi',
  })

  const setupOnlyPi = parseJsonlSession(jsonl(
    { type: 'session', version: 3, id: 'pi-2' },
    { type: 'model_change', provider: 'anthropic', modelId: 'claude-sonnet' },
  ))
  expect(extractSessionTitleFromSession(setupOnlyPi!)).toBeNull()
})

test('旧缓存中被误写入的 first-user Session setup 会自动失效以便重新扫描', () => {
  const file = { url: 'file:///sessions/a.jsonl', mtime: 100, sizeBytes: 2048 }
  expect(
    getCachedSessionTitle(
      {
        [file.url]: {
          title: 'Session setup',
          source: 'first-user',
          harness: 'pi',
          mtime: 100,
          sizeBytes: 2048,
          updatedAt: 1,
        },
      },
      file,
    ),
  ).toBeUndefined()

  expect(
    getCachedSessionTitle(
      {
        [file.url]: {
          title: 'Session setup',
          source: 'explicit',
          harness: 'pi',
          mtime: 100,
          sizeBytes: 2048,
          updatedAt: 1,
        },
      },
      file,
    )?.title,
  ).toBe('Session setup')
})
