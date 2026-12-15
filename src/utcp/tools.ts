import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z, type ZodRawShape } from "zod";
import { config as globalConfig, configSecrets, type Config } from "../config.js";
import { SimplifierClient } from "../client/simplifier-client.js";
import { trackingToolPrefix } from "../client/matomo-tracking.js";
import { NATIVE_EQUIVALENTS } from "./duplicates.js";
import { checkGuard, CONFIRM_FIELD, isDestructive, isWriteTool } from "./guard.js";
import {
  binaryInputs,
  describeRequest,
  executeUtcpTool,
  FILE_PATH_FIELD,
  formatResult,
  isMultipart,
  prepareRequest,
  redact,
  UtcpHttpError,
} from "./executor.js";
import { filterTools, loadManifest, searchTools, urlPathOf, type UtcpManual, type UtcpTool } from "./manifest.js";
import { jsonSchemaToZodShape } from "./schema.js";

/** Manifest state shared by all MCP server instances (one per HTTP request in stateless mode). */
export interface UtcpState {
  manual: UtcpManual;
  /** Filtered tools by manifest name */
  tools: Map<string, UtcpTool>;
}

let state: UtcpState | undefined;

/** Load the manifest once at startup. No-op when SIMPLIFIER_UTCP_MODE=off. */
export async function initUtcp(cfg: Config = globalConfig): Promise<UtcpState | undefined> {
  if (cfg.utcp.mode === "off") return undefined;
  const manual = await loadManifest(cfg.utcp, cfg.simplifierBaseUrl);
  state = {
    manual,
    tools: new Map(filterTools(manual.tools, cfg.utcp).map(tool => [tool.name, tool])),
  };
  return state;
}

export function getUtcpState(): UtcpState | undefined {
  return state;
}

/** For tests. */
export function setUtcpState(newState: UtcpState | undefined): void {
  state = newState;
}

export function mcpToolNameFor(manifestName: string): string {
  return `utcp-${manifestName.replace(/_/g, "-")}`;
}

function text(value: string, isError = false): CallToolResult {
  return isError ? { content: [{ type: "text", text: value }], isError: true } : { content: [{ type: "text", text: value }] };
}

function hintFor(status: number, client: SimplifierClient): string {
  switch (status) {
    case 401:
      return "\nHint: authentication failed; check the configured token or credentials.";
    case 403:
      return client.getAuthMode() === "apiToken"
        ? "\nHint: forbidden. A personal access token only carries the permissions in its allowlist (intersected with the user's current permissions)."
        : "\nHint: forbidden. The authenticated user lacks the permission for this action.";
    case 404:
      return "\nHint: not found. Verify names/ids, e.g. with utcp-call artifact_search.";
    default:
      return "";
  }
}

function summary(tool: UtcpTool) {
  const preferred = NATIVE_EQUIVALENTS[tool.name];
  return {
    name: tool.name,
    method: tool.tool_call_template.http_method,
    path: urlPathOf(tool),
    tags: tool.tags,
    write: isWriteTool(tool),
    ...(preferred ? { preferNativeTool: preferred } : {}),
    description: tool.description.length > 220 ? `${tool.description.slice(0, 220)}…` : tool.description,
  };
}

/** Run a manifest tool with the write guard; shared by utcp-call and the per-tool registrations. */
export async function runUtcpTool(
  tool: UtcpTool,
  args: Record<string, unknown>,
  confirmed: boolean,
  client: SimplifierClient,
  manual: UtcpManual,
  cfg: Config,
): Promise<CallToolResult> {
  const secrets = configSecrets(cfg);
  try {
    const decision = checkGuard(tool, confirmed, cfg.utcp);
    if (!decision.allowed) {
      let preview: string;
      try {
        preview = "\n\nPlanned request:\n" + describeRequest(await prepareRequest(tool, args, client.getBaseUrl(), manual, cfg.utcp), secrets);
      } catch (error) {
        preview = `\n\n(Could not build request preview: ${(error as Error).message})`;
      }
      return text(decision.reason + preview, true);
    }
    const result = await executeUtcpTool(tool, args, client, manual, cfg.utcp, `${trackingToolPrefix}utcp:${tool.name}`);
    return text(await formatResult(tool, result, cfg.utcp, secrets));
  } catch (error) {
    if (error instanceof UtcpHttpError) {
      return text(redact(`Simplifier returned HTTP ${error.status} for ${tool.name}: ${error.detail}`, secrets) + hintFor(error.status, client), true);
    }
    return text(redact(`Tool ${tool.name} failed: ${(error as Error).message}`, secrets), true);
  }
}

/**
 * Register the UTCP layer: generic access to every endpoint described in the instance's
 * UTCP manifest (<base>/.well-known/utcp).
 *
 * - mode "meta": utcp-search, utcp-describe, utcp-call (small context footprint)
 * - mode "all": additionally one MCP tool per manifest entry (prefix utcp-), except entries
 *   already covered by a native tool of this server
 */
export function registerUtcpTools(server: McpServer, client: SimplifierClient, cfg: Config = globalConfig): void {
  const current = state;
  if (cfg.utcp.mode === "off" || !current) return;
  const allTools = () => [...current.tools.values()];

  server.tool("utcp-search",
    `# Search the Simplifier API (UTCP manifest)

Keyword search over all endpoints of the Simplifier instance (${current.tools.size} tools from its UTCP manifest):
transports, users, roles, groups, projects, applications, workflows, jobs, monitoring, templates, plugins and more.
Use utcp-describe for the full input schema and utcp-call to execute.
If a result has \`preferNativeTool\`, use that tool of this server instead.
Tip: the manifest tool \`artifact_search\` finds any platform artifact by name.`,
    {
      query: z.string().describe("Keywords, e.g. 'transport export' or 'user role'"),
      tag: z.string().optional().describe("Exact tag filter, e.g. 'transport', 'users', 'workflow'"),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum number of results (default 20)"),
    },
    { title: "Search Simplifier API tools", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ query, tag, limit }): Promise<CallToolResult> => {
      const hits = searchTools(allTools(), query, tag, limit ?? 20).map(summary);
      return text(JSON.stringify({ count: hits.length, tools: hits }, null, 2));
    });

  server.tool("utcp-describe",
    `# Describe a Simplifier API tool

Returns the full description, input schema, output schema, examples and HTTP endpoint of a tool found with utcp-search.`,
    { name: z.string().describe("Manifest tool name, e.g. transport_export_trigger") },
    { title: "Describe Simplifier API tool", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ name }): Promise<CallToolResult> => {
      const tool = current.tools.get(name);
      if (!tool) return text(`Unknown tool '${name}'. Use utcp-search to find tools.`, true);
      const preferred = NATIVE_EQUIVALENTS[name];
      return text(JSON.stringify({
        name: tool.name,
        method: tool.tool_call_template.http_method,
        path: urlPathOf(tool),
        tags: tool.tags,
        write: isWriteTool(tool),
        requiresConfirm: isWriteTool(tool) && !cfg.utcp.allowWrites,
        ...(preferred ? { preferNativeTool: preferred } : {}),
        description: tool.description,
        inputSchema: tool.inputs,
        ...(isMultipart(tool) && binaryInputs(tool).length === 0
          ? { note: `Pass "${FILE_PATH_FIELD}" (local path) with the arguments; offsets default to a single chunk.` }
          : {}),
        outputSchema: tool.outputs,
        examples: tool.examples ?? [],
      }, null, 2));
    });

  server.tool("utcp-call",
    `# Call a Simplifier API tool

Executes a tool from the UTCP manifest (find it with utcp-search, check inputs with utcp-describe).
Authentication is handled by the server. Write operations (POST/PUT/PATCH/DELETE, including executing
business objects, connectors and workflows) are only executed with \`confirm: true\`; without it the
planned request is returned for review. Binary downloads are saved to disk and the path is returned.`,
    {
      name: z.string().describe("Manifest tool name, e.g. user_list"),
      arguments: z.record(z.any()).optional().describe("Tool arguments according to its input schema"),
      confirm: z.boolean().optional().describe("Must be true to execute write operations"),
    },
    { title: "Call Simplifier API tool", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    async ({ name, arguments: args, confirm }): Promise<CallToolResult> => {
      const tool = current.tools.get(name);
      if (!tool) return text(`Unknown tool '${name}'. Use utcp-search to find tools.`, true);
      return runUtcpTool(tool, args ?? {}, confirm === true, client, current.manual, cfg);
    });

  if (cfg.utcp.mode !== "all") return;

  for (const tool of allTools()) {
    if (NATIVE_EQUIVALENTS[tool.name]) continue;
    const write = isWriteTool(tool);
    if (write && cfg.utcp.readOnly) continue;

    const shape: ZodRawShape = jsonSchemaToZodShape(tool.inputs);
    if (isMultipart(tool) && binaryInputs(tool).length === 0) {
      shape[FILE_PATH_FIELD] = z.string().optional().describe("Local file path whose bytes are sent as part 'data' (single chunk if offsets are omitted)");
      for (const key of ["session", "start", "end", "dataSize", "num", "count"]) {
        const field = shape[key];
        if (field && !field.isOptional()) shape[key] = field.optional();
      }
    }
    if (write && !cfg.utcp.allowWrites) {
      shape[CONFIRM_FIELD] = z.boolean().optional().describe("Write guard: must be true to execute. Without it the planned request is returned.");
    }
    const template = tool.tool_call_template;
    const description = `${tool.description}\n\n[${template.http_method} ${urlPathOf(tool)}] tags: ${tool.tags.join(", ")}`
      + (write && !cfg.utcp.allowWrites ? ` (write operation, requires "${CONFIRM_FIELD}": true)` : "");

    server.tool(mcpToolNameFor(tool.name), description, shape,
      {
        title: tool.name.replace(/_/g, " "),
        readOnlyHint: !write,
        destructiveHint: write && isDestructive(tool),
        idempotentHint: ["GET", "PUT", "DELETE"].includes(template.http_method),
        openWorldHint: true,
      },
      async (args: Record<string, unknown>): Promise<CallToolResult> => {
        const { [CONFIRM_FIELD]: confirm, ...rest } = args;
        return runUtcpTool(tool, rest, confirm === true, client, current.manual, cfg);
      });
  }
}
