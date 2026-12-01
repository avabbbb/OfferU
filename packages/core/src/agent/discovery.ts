// tool_manual: the built-in Agent's schema discovery (Flovart
// workflow.node.tool.list pattern). Read-only, touches no record, never
// counts as a write; the full text comes from the shared registry.

import { TOOL_MANUAL_SPEC, toolManual, type ToolSpec } from "../tools";
import type { CoreStore } from "../types";
import type { AgentTool } from "./tools";
import { loadAllSkills, readSkill, SKILL_READ_SPEC } from "./skills";

export function toolManualTool(specs: () => ToolSpec[]): AgentTool {
  return {
    name: TOOL_MANUAL_SPEC.name,
    description: TOOL_MANUAL_SPEC.description,
    parameters: TOOL_MANUAL_SPEC.inputSchema as Record<string, unknown>,
    async execute(args) {
      const result = toolManual(specs(), args ?? {});
      return { text: JSON.stringify(result), isError: !result.ok, details: null };
    },
  };
}

/** skill_read: one skill's full method (built-in + active distilled skills). Read-only. */
export function skillReadTool(store?: CoreStore): AgentTool {
  return {
    ...SKILL_READ_SPEC,
    async execute(args) {
      const pool = store ? await loadAllSkills(store) : undefined;
      const result = readSkill(args?.id, pool);
      return { text: JSON.stringify(result), isError: !result.ok, details: null };
    },
  };
}
