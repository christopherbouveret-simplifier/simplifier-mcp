import type { UtcpConfig } from "../config.js";
import type { UtcpTool } from "./manifest.js";

/** POST endpoints that only read or compute and never change platform state. */
const READ_ONLY_POSTS = new Set([
  "gen_token",
  "connector_wizard_suggestions_detailed",
  "connector_wizard_rest_suggestions_slim",
  "connector_wizard_rest_suggestions_detailed",
  "connector_wizard_sql_suggestions_slim",
  "connector_wizard_sql_suggestions_detailed",
  "render_template",
  "translate_values",
  "npm_package_resolve",
]);

export const CONFIRM_FIELD = "confirm";

/**
 * GET is read-only; everything else is a write. This includes executing business objects,
 * connectors, plugin slots and agents, because those may have side effects.
 */
export function isWriteTool(tool: UtcpTool): boolean {
  if (tool.tool_call_template.http_method === "GET") return false;
  return !READ_ONLY_POSTS.has(tool.name);
}

export function isDestructive(tool: UtcpTool): boolean {
  return tool.tool_call_template.http_method === "DELETE"
    || /_(delete|revoke|remove)$/.test(tool.name)
    || /import/.test(tool.name);
}

export type GuardDecision = { allowed: true } | { allowed: false; reason: string };

export function checkGuard(tool: UtcpTool, confirmed: boolean, cfg: UtcpConfig): GuardDecision {
  if (!isWriteTool(tool)) return { allowed: true };
  if (cfg.readOnly) {
    return { allowed: false, reason: `${tool.name} changes data and SIMPLIFIER_UTCP_READONLY=true is set.` };
  }
  if (cfg.allowWrites || confirmed) return { allowed: true };
  return {
    allowed: false,
    reason: `${tool.name} is a write operation (${tool.tool_call_template.http_method}) and was NOT executed. `
      + `Review the planned request below, then call again with "${CONFIRM_FIELD}": true to execute it.`,
  };
}
