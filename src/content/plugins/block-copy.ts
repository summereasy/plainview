import { createPluginCtx } from './event'

async function writeText(text: string): Promise<void> {
  if ('clipboard' in navigator) {
    return navigator.clipboard.writeText(text)
  }
  // Fallback
  const pre = document.createElement('pre')
  pre.style.cssText = 'width:1px;height:1px;overflow:hidden;position:fixed;top:0'
  pre.textContent = text
  document.body.appendChild(pre)
  const sel = getSelection()!
  sel.removeAllRanges()
  const range = document.createRange()
  range.selectNodeContents(pre)
  sel.addRange(range)
  document.execCommand('copy')
  sel.removeAllRanges()
  document.body.removeChild(pre)
}

export default function blockCopyPlugin(): void {
  const ctx = createPluginCtx()
  ctx.on('click', async (target: HTMLElement) => {
    const prettyBtn = target.closest('.md-reader__btn--pretty') as HTMLButtonElement | null
    if (prettyBtn) {
      const block = prettyBtn.closest('.md-reader__code-block') as HTMLElement | null
      if (block) {
        const isPretty = block.classList.toggle('is-pretty')
        block.dataset.codePretty = isPretty ? 'true' : 'false'
        prettyBtn.setAttribute('aria-pressed', String(isPretty))
        prettyBtn.title = isPretty ? 'Show raw JSON' : 'Pretty-print JSON'
        const activeView = isPretty ? 'pretty' : 'raw'
        block.querySelectorAll<HTMLElement>(':scope > pre[data-code-view]').forEach((pre) => {
          pre.hidden = pre.dataset.codeView !== activeView
        })
      }
      return
    }

    const wrapBtn = target.closest('.md-reader__btn--wrap') as HTMLButtonElement | null
    if (wrapBtn) {
      const block = wrapBtn.closest('.md-reader__code-block') as HTMLElement | null
      if (block) {
        const isWrapped = block.classList.toggle('is-wrapped')
        block.dataset.codeWrap = isWrapped ? 'true' : 'false'
        wrapBtn.setAttribute('aria-pressed', String(isWrapped))
        wrapBtn.title = isWrapped ? 'Unwrap lines' : 'Wrap lines'
      }
      return
    }

    const btn = target.closest('.md-reader__btn--copy') as HTMLElement | null
    if (btn) {
      if (btn.classList.contains('copied')) return

      const scope = btn.closest('.md-reader__code-block') ?? btn.closest('pre') ?? btn.parentElement
      const codeEl = scope?.querySelector('pre:not([hidden]) > code, code.hljs, code') as HTMLElement | null
      if (codeEl) {
        await writeText(codeEl.textContent || '')
        btn.classList.add('copied')
        setTimeout(() => btn.classList.remove('copied'), 1500)
      }
    }
  })
}
