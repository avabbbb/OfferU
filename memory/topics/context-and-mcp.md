# Topic: Context Compression, KV Cache & Zero-Dep `/mcp`

> Status: `[VERIFIED]` · Last verified: 2026-12-02

## Key Decisions & Evidence

- **ReCAP Context Dependency Graph (`packages/core/src/agent/compaction.ts`)**:
  - Confirmed career memories (`confirmed: true`) receive an un-evictable gold shield; bulky raw scrapes/tool outputs fold into reversible handle summaries.
  - Tested in `backend-ts/test/ag-ui-recap.test.ts`.
- **3-Tier Immutable Prefix KV Cache (`packages/core/src/agent/prompt-cache.ts`)**:
  - Static rules and tool index stay locked before `PROMPT_CACHE_BOUNDARY`; dynamic session context appends after.
  - Telemetry exposed via `GET /api/agent/infra/telemetry` (`backend-ts/src/routes/career-os.ts`) and rendered inside `frontend/src/components/workbench/InfraControlHud.tsx`.
- **Why Zero-Dep Streamable HTTP `/mcp` (`backend-ts/src/mcpHttp.ts`)**:
  - Heavy stateful stdio MCP SDK was retired on 2026-11-24 because it bloated context & host setup.
  - Reintroduced in v4.5 as ~190 lines of zero-dependency pure TS JSON-RPC 2.0 (MCP `2025-03-26`) mounted strictly in `backend-ts/src/server.ts`, exposing `ALL_TOOL_SPECS` and `offeru://overview` without touching browser or Cloudflare Worker bundles.
  - Tested in `backend-ts/test/mcp-http.test.ts`.
