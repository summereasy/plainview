import hljs from 'highlight.js'
import MarkdownIt from 'markdown-it'
import type { Options as MdOptions } from 'markdown-it'
import mSub from './plugins/sub'
import mSup from 'markdown-it-sup'
import mIns from 'markdown-it-ins'
import mAbbr from 'markdown-it-abbr'
import mMark from 'markdown-it-mark'
import mEmoji from 'markdown-it-emoji'
import mDeflist from 'markdown-it-deflist'
import mFootnote from 'markdown-it-footnote'
import mTaskLists from 'markdown-it-task-lists'
import mToc from 'markdown-it-table-of-contents'
import mKatex from '@traptitech/markdown-it-katex'
import mAlert from './plugins/alert'
import mCustomCheckbox from './plugins/custom-checkbox'
import mMultimdTable from 'markdown-it-multimd-table'
import { getByteLength } from './jsonl/utils'
import {
  escapeCodeHtml as escapeHtml,
  renderCodeBlockHtml,
  sanitizeCodeClassToken as sanitizeClassToken,
} from './code-block'
import { preparePrettyJson } from './json-format'

const HIGHLIGHT_MAX_BYTES = 50 * 1024
const MAX_TABLE_PIPE_LINES = 200
// Lazy mermaid: outputs <div> placeholders; actual rendering is async in renderer-entry.
export const mermaidBlocks: string[] = []

function lazyMermaidPlugin(md: any, targetBlocks: string[] = mermaidBlocks) {
  const renderer = md.renderer.rules.fence.bind(md.renderer.rules)
  md.renderer.rules.fence = (tokens: any[], idx: number, opts: any, env: any, self: any) => {
    const token = tokens[idx]
    if (token.info.trim() === 'mermaid') {
      const blockIdx = targetBlocks.length
      targetBlocks.push(token.content.trim())
      return `<div class="mermaid-placeholder" data-mermaid-idx="${blockIdx}"></div>`
    }
    return renderer(tokens, idx, opts, env, self)
  }
}

import type { MdPlugin } from '@/shared/types'
import { MD_PLUGINS } from '@/shared/types'

type ResolvedTheme = 'light' | 'dark' | 'nordic' | 'claude' | 'catppuccin' | 'tokyo-night' | 'github-dark' | 'everforest' | 'catppuccin-latte' | 'github-light' | 'rose-pine-dawn' | 'everforest-light'

function getThemeMd(theme: ResolvedTheme): 'dark' | 'default' {
  return theme === 'dark' || theme === 'nordic' || theme === 'catppuccin' || theme === 'tokyo-night' || theme === 'github-dark' || theme === 'everforest' ? 'dark' : 'default'
}

type PluginFactory = (opts: { theme: ResolvedTheme; mermaidTarget?: string[] }) => [unknown, ...unknown[]]

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const PLUGINS: Record<string, any[] | PluginFactory> = {
  Emoji: [mEmoji as any],
  Sub: [mSub],
  Sup: [mSup],
  Ins: [mIns],
  Abbr: [mAbbr],
  Katex: [mKatex, { strict: false, throwOnError: false }],
  Mermaid: ({ mermaidTarget }) => [lazyMermaidPlugin, mermaidTarget ?? mermaidBlocks],
  Mark: [mMark],
  Deflist: [mDeflist],
  Footnote: [mFootnote],
  TaskLists: [mTaskLists],
  CustomCheckbox: [mCustomCheckbox],
  TOC: [mToc],
  Alert: [mAlert],
}

export interface RenderOptions {
  config?: MdOptions
  plugins?: MdPlugin[]
  theme?: ResolvedTheme
  mermaidTarget?: string[]
}

let mdInstance: MarkdownIt | null = null

function initMarkdownIt(
  { config = {}, plugins = [...MD_PLUGINS], theme = 'light', mermaidTarget }: RenderOptions = {},
  enableTables = true,
): MarkdownIt {
  const md = new MarkdownIt({
    html: true,
    breaks: false,
    linkify: true,
    xhtmlOut: true,
    typographer: true,
    ...config,
  })

  md.renderer.rules.fence = (tokens, idx) => {
    const token = tokens[idx]
    const info = token.info ? md.utils.unescapeAll(token.info).trim() : ''
    const language = info ? info.split(/(\s+)/g)[0] : ''
    const str = token.content

    let body: string
    let prettyHtml: string | undefined
    let defaultPretty = false
    let codeClass = 'hljs'
    if (
      language &&
      str.length <= HIGHLIGHT_MAX_BYTES &&
      getByteLength(str) <= HIGHLIGHT_MAX_BYTES &&
      hljs.getLanguage(language)
    ) {
      try {
        body = hljs.highlight(str, { language, ignoreIllegals: true }).value
        if (language.toLowerCase() === 'json') {
          const prepared = preparePrettyJson(str)
          if (prepared) {
            prettyHtml = hljs.highlight(prepared.pretty, { language: 'json', ignoreIllegals: true }).value
            defaultPretty = prepared.defaultPretty
          }
        }
      } catch {
        body = escapeHtml(str)
        const safeLangClass = sanitizeClassToken(language)
        if (safeLangClass) codeClass = `hljs ${safeLangClass}`
      }
    } else {
      body = escapeHtml(str)
      const safeLangClass = language ? sanitizeClassToken(language) : ''
      if (safeLangClass) codeClass = `hljs ${safeLangClass}`
    }

    return `${renderCodeBlockHtml({
      innerHtml: body,
      prettyHtml,
      defaultPretty,
      language,
      codeClass,
      interactive: true,
    })}\n`
  }

  // Parse email links
  md.linkify.set({ fuzzyEmail: true })
  if (enableTables) {
    md.use(mMultimdTable)
  } else {
    // 内建表格规则也会按首行列数补齐后续稀疏行。
    md.disable('table')
  }

  // CustomCheckbox and TaskLists are mutually exclusive:
  // If CustomCheckbox is enabled, skip TaskLists (and vice versa).
  const effectivePlugins = [...plugins]
  const hasCustom = effectivePlugins.includes('CustomCheckbox')
  const hasTask = effectivePlugins.includes('TaskLists')
  if (hasCustom && hasTask) {
    // CustomCheckbox takes priority — remove TaskLists
    const idx = effectivePlugins.indexOf('TaskLists')
    effectivePlugins.splice(idx, 1)
  }

  // Custom plugins
  for (const name of effectivePlugins) {
    let plugin = PLUGINS[name]
    if (!plugin) continue
    if (typeof plugin === 'function') {
      plugin = plugin({ theme, mermaidTarget })
    }
    // plugin is always [PluginWithOptions, ...opts] at this point
    const [p, ...opts] = plugin as [any, ...any[]]
    md.use(p, ...opts)
  }

  return md
}

// Remove YAML frontmatter
function removeFrontmatter(content: string): string {
  const fmRegex = /^---[\s\S]+?---\n/
  return content.replace(fmRegex, '')
}

export function resetMermaidBlocks(): void {
  mermaidBlocks.length = 0
}

export function highlightCode(code: string, language?: string): string {
  if (language && hljs.getLanguage(language)) {
    try {
      return hljs.highlight(code, { language, ignoreIllegals: true }).value
    } catch {
      // fall through to escaped plain text
    }
  }
  return escapeHtml(code)
}

export function createMarkdownRenderer(options?: RenderOptions): (code: string) => string {
  const md = initMarkdownIt(options)
  let fastMd: MarkdownIt | undefined
  return (code: string) => {
    if (shouldSkipTables(code)) {
      fastMd ??= initMarkdownIt(options, false)
      return fastMd.render(code)
    }
    return md.render(code)
  }
}

function shouldSkipTables(code: string): boolean {
  // 连续含竖线的日志可能被表格插件反复当作表头扫描。
  let pipeLines = 0
  for (const [line] of code.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/g)) {
    pipeLines = line.includes('|') ? pipeLines + 1 : 0
    if (pipeLines > MAX_TABLE_PIPE_LINES) return true
  }
  return false
}

interface MdRenderFn {
  (code: string, options?: RenderOptions): string
  _md?: MarkdownIt
}

export const mdRender: MdRenderFn = (code, options) => {
  if (!mdRender._md || options) {
    mdRender._md = initMarkdownIt(options)
  }
  mermaidBlocks.length = 0
  const filtered = removeFrontmatter(code)
  return mdRender._md.render(filtered)
}
