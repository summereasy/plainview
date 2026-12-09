# 为 JSONL 会话日志采用独立的标准化 Trace IR 与专用视图

在 `md-reader` 中支持多种 Agent **Harness** 的 `.jsonl` 日志时，我们选择先由各 **Adapter** 将原始 JSONL 行归一化为无 DOM 依赖的标准 **Session** / **Turn** / **Trace Item** 数据结构，再由专用的结构化 Trace 视图渲染（仅对用户提问与助手正文复用 `mdRender`），而不是将 `.jsonl` 拼接成一篇大 Markdown 文档直接交给现有渲染器。

## Considered Options

- **直接将 JSONL 转译为 Markdown 文本**：前期代码量更少，但面对本机实测可达 25–26 MB 的长会话日志时会一次性构建海量 DOM 与代码高亮导致页面卡死，且无法支持角色筛选、工具调用按需懒展开、Pi 分支切换或 Agy Compact/Full 联动等交互能力。
- **独立标准化 Trace IR + 专用 Trace 视图（采用）**：核心解析与 UI 解耦，既能通过折叠态懒渲染和分段加载扛住超大日志，也能复用 `md-reader` 的现有主题、侧边栏、原文切换与 Export HTML 能力，并让未来 `cli/md-export.ts` 可以零改动复用同一套 **Adapter** 层。

## Consequences

- `src/content/jsonl/` 成为与 Markdown 渲染并行的只读解析与展示子系统，所有 **Harness** 差异必须被吸收在 **Adapter** 边界之内，UI 层不直接感知任何具体 **Harness** 的原始字段。
- Export HTML 在导出 **Session** 时需将当前可见但尚未展开懒渲染的折叠节点静态填入原生 `<details>`，以保证导出文件脱离扩展后仍可完整阅读。
