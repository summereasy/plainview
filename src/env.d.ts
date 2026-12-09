/// <reference types="vite/client" />

declare module '*.vue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent<{}, {}, any>
  export default component
}

interface Window {
  __mdReaderSplash?: {
    setTheme: (theme: 'light' | 'dark') => void
    remove: (mode?: 'fade' | 'immediate') => void
  }
  __mdReaderInit?: () => void
}
