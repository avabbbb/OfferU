# On-Demand Topic Memories (`memory/topics/`)

> **Loading Policy**: NEVER auto-injected at session start. Load only when a task specifically touches that domain (prevents the 1.77× wiki-bloat failure mode documented in Anthropic's *The Components of Agent Memory*, Nov 2026).

| Topic | File | When to Read |
| --- | --- | --- |
| Context Compression, KV Cache & Zero-Dep `/mcp` | [context-and-mcp.md](./context-and-mcp.md) | Touching `compaction.ts`, `prompt-cache.ts`, `ag-ui.ts`, or `mcpHttp.ts` |
