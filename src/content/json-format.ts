const JSON_INDENT_MAX_DEPTH = 16
const JSON_TOKENS = /"(?:[^"\\]*\\.)*[^"\\]*"|[{}\[\],:]|[^ \t\r\n{}\[\],:"]+/g

/** 仅调整已验证 JSON 的空白，避免重序列化改写大整数、转义和键顺序。 */
export function formatJson(raw: string): string {
  let depth = 0
  let previous = ''
  let pretty = ''

  for (const [token] of raw.matchAll(JSON_TOKENS)) {
    const closes = token === '}' || token === ']'
    const previousOpens = previous === '{' || previous === '['
    if (closes) depth -= 1

    // 深层结构保持紧凑，避免缩进按嵌套深度产生大量额外文本。
    if (depth <= JSON_INDENT_MAX_DEPTH) {
      if (closes ? !previousOpens : previousOpens || previous === ',') {
        pretty += `\n${'  '.repeat(depth)}`
      } else if (previous === ':') {
        pretty += ' '
      }
    }

    pretty += token
    if (token === '{' || token === '[') depth += 1
    previous = token
  }

  return pretty
}

export interface PreparedPrettyJson {
  pretty: string
  /** True when the source JSON is single-line/minified and should default to pretty view. */
  defaultPretty: boolean
}

/**
 * Validate a JSON object/array string and prepare its lossless pretty-printed version.
 * Returns null if the input is not valid JSON object/array or is already identically formatted.
 */
export function preparePrettyJson(raw: string): PreparedPrettyJson | null {
  const normalized = raw.replace(/\r\n?/g, '\n').trim()
  if (!normalized) return null
  const first = normalized[0]
  if (first !== '{' && first !== '[') return null

  try {
    JSON.parse(normalized)
  } catch {
    return null
  }

  const pretty = formatJson(normalized)
  if (pretty === normalized) return null

  return {
    pretty,
    defaultPretty: !normalized.includes('\n'),
  }
}
