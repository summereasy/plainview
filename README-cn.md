# Plainview

[English](./README.md) | 简体中文

开源的 Chromium 浏览器扩展，用于在浏览器中直接阅读 Markdown、纯文本和 Agent Harness `.jsonl` 会话日志。

## 核心功能

### Markdown 与纯文本
- **支持格式**：通过 `file://`、`http://`、`https://` 预览 `.md`、`.mdx`、`.mdc`、`.mkd`、`.markdown` 和 `.txt` 文件。
- **扩展语法**：表格、任务列表、emoji、上标/下标、脚注、Alert、自定义容器、Highlight.js 代码高亮、KaTeX 数学公式和 Mermaid 图表。
- **`.txt` JSON 自动美化**：自动识别并格式化高亮 `.txt` 中的 JSON（如 `tool-results/*.txt`），对 Anthropic `tool_result` 文本块数组提供 **Text Content / Formatted JSON** 一键切换。
- **阅读交互**：代码块独立顶栏、按块一键切换换行（`text`/`plaintext`/`txt` 默认换行）、JSON 代码块无损美化/原文切换（单行 JSON 默认美化）、一键复制、图片点击放大预览、按需惰性填充的原文/渲染视图切换。

### Agent Harness JSONL 会话日志查看器
- **自动识别**：支持 **Pi**、**Codex**（新版与旧版扁平）、**Agy / Antigravity**、**Claude Code**（支持 `/rename` `custom-title` 与 `ai-title`）和 **HF STS-Format**；未知格式的 `.jsonl` 保持原生纯文本（可在 Popup 中开关）。
- **结构化 Trace 视图**：侧边栏 Turn 导航、Thinking / Tools 筛选、Pi 分支切换、Agy `transcript_full.jsonl` 一键切换，以及卡片原位 `</>` 原始 JSON 查看。
- **大日志优化**：加载提示、工具参数与原文 DOM 惰性填充、大代码块与超长表格防回溯保护、超长单条消息首展截断，以及按 Turn 数与体量双维度分页，流畅阅读 19MB+ 大会话。

### 导航与阅读体验
- **顶部固定、可调宽侧边栏**：吸顶 **Files / TOC** 切换、搜索框、**名称 / 最新修改优先** 排序与收藏星标（`★`）筛选，同目录树切文件不重载扩展 UI。
- **清爽会话目录**：视口渐进式 `.jsonl` 标题嗅探 + 持久化 LRU 缓存与打开回填、按天分组、单行超长标题悬停横向滚动、右侧等宽 `HH:mm` 时间对齐，以及跨目录持久化的收藏小星星。
- **主题与排版**：支持浅色、深色、跟随系统及多套配色主题，页面内可随时调节阅读字号和正文宽度百分比。
- **桌面 / 手机预览**：手机模式可在可选手机宽度画布中预览排版（360–430px 预设，默认 393px），侧边栏自动转为抽屉。
- **自动刷新**：监听本地文件变化并自动重载。

### 独立 HTML 导出（浏览器 & CLI）
- **工具栏一键导出**：将当前 Markdown 或过滤后的 Agent Harness JSONL 会话导出为单文件 `.html`，自带浅色/深色切换、打印样式、KaTeX/Mermaid 支持与压缩内联的本地图片。
- **命令行导出（Bun）**：无需打开浏览器标签页，直接批量或脚本化导出同等效果的独立 HTML：

```bash
# 在源文件同目录生成 post.html
bun run export:html path/to/post.md

# 指定输出路径
bun run cli/md-export.ts post.md -o out/post.html

# 输出到 stdout
bun run cli/md-export.ts post.md --stdout > post.html
```

完整参数见 `bun run cli/md-export.ts --help`（`--theme`、`--title`、`--font-size`、`--no-mermaid`、`--no-images`、`--no-compress`、`--browser`、`--no-browser` 等）。

## 安装

```bash
git clone https://github.com/summereasy/plainview.git
cd plainview
pnpm install
pnpm build
```

在 Chrome、Brave 或其他 Chromium 浏览器中加载：

1. 打开 `chrome://extensions`（或 `brave://extensions`）。
2. 开启 **开发者模式（Developer mode）**。
3. 点击 **加载已解压的扩展程序（Load unpacked）**，选择本仓库的 `dist/` 目录。
4. 如需阅读本地 `file://` 文件，在扩展详情页开启 **允许访问文件网址（Allow access to file URLs）**。

## 快捷键

| 快捷键 | 动作 |
| --- | --- |
| `⌘B` / `Ctrl+B` | 切换侧边栏 |
| `Alt+Shift+C` | 切换居中布局 |
| `Alt+Shift+R` | 切换自动刷新 |
| `Alt+Shift+T` | 切换主题 |

## 开发

```bash
pnpm install
pnpm dev
pnpm build
bun test
```

## 协议

MIT — 见 [LICENSE](./LICENSE)。

最初基于 MIT 协议的 `md-reader` 代码库演进而来：

- Copyright (c) 2018-present Bener
- Copyright (c) 2026-present Wei / summereasy
