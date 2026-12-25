# Plainview

English | [简体中文](./README-cn.md)

Open-source Chromium browser extension for reading Markdown, plain text, and Agent Harness `.jsonl` session logs directly in the browser.

## Features

### Markdown & Plain Text
- **Supported files**: `.md`, `.mdx`, `.mdc`, `.mkd`, `.markdown`, and `.txt` over `file://`, `http://`, and `https://`.
- **Rich rendering**: GFM tables, task lists, emoji, superscript/subscript, footnotes, alerts, custom containers, Highlight.js code blocks, KaTeX math, and Mermaid diagrams.
- **Smart `.txt` JSON viewer**: Automatically formats and highlights JSON inside `.txt` files (e.g. `tool-results/*.txt`), with a one-click **Text Content / Formatted JSON** toggle for Anthropic `tool_result` text arrays.
- **Quick interactions**: Fixed code block headers with per-block line-wrap toggle (auto-wrapped for `text`/`plaintext`/`txt`), lossless JSON pretty-print/raw toggle (auto-pretty for single-line JSON), one-click copy, lightbox image zoom, and lazy raw/rendered view switching.

### Agent Harness JSONL Session Viewer
- **Auto-detected formats**: **Pi**, **Codex** (envelope & legacy flat), **Agy / Antigravity**, **Claude Code** (including `/rename` `custom-title` and `ai-title`), and **HF STS-Format**. Unknown `.jsonl` files stay untouched as native plain text (toggleable in Popup).
- **Structured Trace UI**: Turn-based sidebar TOC navigation, Thinking/Tools filters, Pi branch switcher, Agy `transcript_full.jsonl` one-click loading, and in-place `</>` raw JSON inspection.
- **Large log performance**: Splash/loading indicators, lazy tool-arg formatting and raw DOM population, table/highlight safeguards, long-message truncation with on-demand expand, and turn/volume pagination for 19MB+ sessions.

### Navigation & Reading Experience
- **Sticky, resizable sidebar**: Pinned **Files / TOC** switcher, search box, sort toggle (**Name A–Z** / **Newest first**), and starred filter (`★`).
- **Clean session browser**: Progressive viewport-based `.jsonl` title sniffing with persistent LRU cache and open backfill, daily date section grouping, single-line hover-scrolling titles, right-aligned `HH:mm` timestamps, and persistent cross-directory file stars.
- **Themes & typography**: Light, dark, and auto themes with multiple color variants, adjustable reading font size, and content width percentage slider.
- **Desktop & phone preview**: Preview mobile layouts inside selectable phone-width frames (360–430px, default 393px) with a drawer sidebar.
- **Auto-refresh**: Watch local files for changes and reload automatically.

### Standalone HTML Export (Browser & CLI)
- **In-page export**: Download the current Markdown page or filtered Agent Harness JSONL session as a self-contained `.html` file with theme toggle, print-friendly styles, inlined KaTeX/Mermaid, and compressed local images.
- **CLI export (Bun)**: Batch-export Markdown files to the exact same standalone HTML without opening a browser tab:

```bash
# Write post.html next to the source file
bun run export:html path/to/post.md

# Specify output path
bun run cli/md-export.ts post.md -o out/post.html

# Write to stdout
bun run cli/md-export.ts post.md --stdout > post.html
```

Run `bun run cli/md-export.ts --help` for all options (`--theme`, `--title`, `--font-size`, `--no-mermaid`, `--no-images`, `--no-compress`, `--browser`, `--no-browser`, etc.).

## Install

```bash
git clone https://github.com/summereasy/plainview.git
cd plainview
pnpm install
pnpm build
```

Load in Chrome, Brave, or any Chromium browser:

1. Open `chrome://extensions` (or `brave://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the `dist/` directory.
4. For local `file://` documents, open the extension details page and enable **Allow access to file URLs**.

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `⌘B` / `Ctrl+B` | Toggle sidebar |
| `Alt+Shift+C` | Toggle centered layout |
| `Alt+Shift+R` | Toggle auto refresh |
| `Alt+Shift+T` | Toggle theme |

## Development

```bash
pnpm install
pnpm dev
pnpm build
bun test
```

## License

MIT — see [LICENSE](./LICENSE).

Originally derived from the MIT-licensed `md-reader` codebase:

- Copyright (c) 2018-present Bener
- Copyright (c) 2026-present Wei / summereasy
