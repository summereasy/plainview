import { expect, mock, test } from 'bun:test'
import { runInNewContext } from 'node:vm'

const source = await Bun.file(new URL('../src/content/index.ts', import.meta.url)).text()
const script = new Bun.Transpiler({ loader: 'ts' }).transformSync(source)

function startContentScript(reducedMotion = false) {
  const mounted: Array<ReturnType<typeof createElement>> = []
  let onTimeout: (() => void) | undefined
  const window = {
    matchMedia: (query: string) => ({ matches: reducedMotion && query.includes('prefers-reduced-motion') }),
    setTimeout: mock((callback: () => void) => {
      onTimeout = callback
      return 1
    }),
    clearTimeout: () => { onTimeout = undefined },
  } as unknown as Window
  function createElement() {
    return Object.assign(new EventTarget(), {
      dataset: {},
      style: {},
      classList: new Set<string>(),
      appendChild() {},
      remove: mock(() => {}),
    })
  }
  const document = {
    readyState: 'loading',
    addEventListener() {},
    getElementById: () => null,
    createElement,
    documentElement: { append: (...elements: typeof mounted) => mounted.push(...elements) },
  }
  runInNewContext(script, {
    document, window, location: new URL('file:///workspace/session.jsonl'),
    chrome: { runtime: { getURL: (path: string) => path } },
  })
  const [style, splash] = mounted
  return { window, style, splash, expire: () => onTimeout?.() }
}

test('正常渲染结束时先淡出 Splash，透明度过渡完成后立即清理', () => {
  const { window, style, splash, expire } = startContentScript()
  window.__mdReaderSplash?.remove()
  expect(splash.classList.has('is-leaving')).toBe(true)
  expect(splash.remove).not.toHaveBeenCalled()
  expect(style.remove).not.toHaveBeenCalled()

  splash.dispatchEvent(Object.assign(new Event('transitionend'), { propertyName: 'opacity' }))
  expire()
  expect(splash.remove).toHaveBeenCalledTimes(1)
  expect(style.remove).toHaveBeenCalledTimes(1)
  expect(window.__mdReaderSplash).toBeUndefined()
})

test('过渡事件未触发时仍会清理 Splash', () => {
  const { window, splash, expire } = startContentScript()
  window.__mdReaderSplash?.remove()
  expire()
  expect(splash.remove).toHaveBeenCalledTimes(1)
})

test('回退浏览器原生视图时立即移除遮罩和隐藏 pre 的样式', () => {
  const { window, style, splash } = startContentScript()
  window.__mdReaderSplash?.remove('immediate')
  expect(splash.classList.has('is-leaving')).toBe(false)
  expect(splash.remove).toHaveBeenCalledTimes(1)
  expect(style.remove).toHaveBeenCalledTimes(1)
  expect(window.setTimeout).not.toHaveBeenCalled()
})

test('启用减少动态效果时立即移除 Splash', () => {
  const { window, splash } = startContentScript(true)
  window.__mdReaderSplash?.remove()
  expect(splash.remove).toHaveBeenCalledTimes(1)
  expect(window.setTimeout).not.toHaveBeenCalled()
})
