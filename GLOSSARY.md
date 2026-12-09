# md-viewer

在浏览器中直接阅读本地与远程 Markdown、纯文本及 Agent Harness 会话日志的 Chromium 扩展。

## Language

### Agent 日志阅读

**Session**:
一份 `.jsonl` 文件所记录的完整 Agent 执行会话，包含元信息与按顺序组织的 **Turn** 列表。
_Avoid_: conversation, chat, log, trajectory

**Harness**:
产生 **Session** 日志的编码 Agent 运行框架（如 Pi、Codex、Agy、Claude Code、HF STS）。
_Avoid_: agent, provider, source

**Turn**:
从一次用户输入开始、到下一次用户输入之前的一整轮交互，包含期间的思考、多轮工具调用与最终回复，也是侧边栏目录的最小跳转单元。
_Avoid_: round, exchange, step

**Trace Item**:
一个 **Turn** 内经归一化后面向人类阅读的单条结构化内容元素，包含用户输入、助手回复、思考过程、工具调用与结果、以及关键里程碑（报错、压缩摘要、模型切换）。
_Avoid_: entry, event, block, record

**Adapter**:
将某一特定 **Harness** 的原始 JSONL 行归一化为标准 **Session** 的纯函数转换器。
_Avoid_: parser, loader, converter
