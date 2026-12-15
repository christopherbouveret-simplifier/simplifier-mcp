import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z, type ZodRawShape } from "zod";
import { config as globalConfig, configSecrets, type Config } from "../config.js";
import { SimplifierClient } from "../client/simplifier-client.js";
import { trackingToolPrefix } from "../client/matomo-tracking.js";
import { CATEGORIES, categoryOf, type UtcpCategory } from "./categories.js";
import { NATIVE_EQUIVALENTS } from "./duplicates.js";
import { checkGuard, CONFIRM_FIELD, isDestructive, isWriteTool } from "./guard.js";
import {
  binaryInputs,
  describeRequest,
  executeUtcpTool,
  FILE_CONTENT_FIELD,
  FILE_PATH_FIELD,
  formatResult,
  isMultipart,
  prepareRequest,
  redact,
  UtcpHttpError,
} from "./executor.js";
import { fetchManual, filterTools, loadManifest, searchTools, urlPathOf, type UtcpManual, type UtcpTool } from "./manifest.js";
import { inlineFileSchema, jsonSchemaToZodShape } from "./schema.js";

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
  instanceStates.clear();
}

const INSTANCE_CACHE_MS = 6 * 3600_000;
const INSTANCE_RETRY_MS = 10 * 60_000;
const MAX_INSTANCES = 50;
const instanceStates = new Map<string, { promise: Promise<UtcpState | undefined>; expiresAt: number }>();

/**
 * UTCP state for a Simplifier instance (OAuth logins to other instances than SIMPLIFIER_BASE_URL).
 * The instance's own manifest is fetched once and cached in memory, because the available endpoints
 * depend on the Simplifier version. Falls back to the default manifest if it cannot be loaded.
 */
export async function utcpStateForInstance(instanceUrl: string, cfg: Config = globalConfig,
  load: (baseUrl: string) => Promise<UtcpManual> = fetchManual): Promise<UtcpState | undefined> {
  if (cfg.utcp.mode === "off") return undefined;
  const origin = new URL(instanceUrl).origin;
  if (origin === new URL(cfg.simplifierBaseUrl).origin) return state;
  const cached = instanceStates.get(origin);
  if (cached && cached.expiresAt > Date.now()) return cached.promise;

  if (instanceStates.size >= MAX_INSTANCES) {
    const oldest = instanceStates.keys().next().value;
    if (oldest) instanceStates.delete(oldest);
  }
  const entry = { promise: Promise.resolve<UtcpState | undefined>(state), expiresAt: Date.now() + INSTANCE_CACHE_MS };
  entry.promise = load(origin)
    .then(manual => ({ manual, tools: new Map(filterTools(manual.tools, cfg.utcp).map(tool => [tool.name, tool])) }))
    .catch(error => {
      console.error(`UTCP manifest of ${origin} not available, using the default manifest: ${(error as Error).message}`);
      entry.expiresAt = Date.now() + INSTANCE_RETRY_MS;
      return state;
    });
  instanceStates.set(origin, entry);
  return entry.promise;
}

export const META_TOOL_NAMES = ["utcp-categories", "utcp-search", "utcp-describe", "utcp-call"] as const;

/** Name of the per-category tool (mode "categories"), e.g. utcp-transport. */
export function categoryToolName(categoryId: string): string {
  return `utcp-${categoryId}`;
}

function kebabName(tool: Pick<UtcpTool, "name">): string {
  return tool.name.replace(/_/g, "-");
}

/**
 * Preferred name of the per-endpoint tool (mode "all"): utcp-<category>-<name>, with a leading word of the
 * name that repeats the category dropped, e.g. transport_export_trigger -> utcp-transport-export-trigger,
 * user_list -> utcp-users-list, bo_copy -> utcp-business-objects-bo-copy.
 * Use endpointToolNames() for the collision-free names actually registered.
 */
export function mcpToolNameFor(tool: Pick<UtcpTool, "name" | "tags">): string {
  const category = categoryOf(tool);
  const kebab = kebabName(tool);
  const stems = [category, category.replace(/s$/, ""), category.split("-")[0]!.replace(/s$/, "")];
  const stem = stems.find(s => kebab.startsWith(`${s}-`));
  return `utcp-${category}-${stem ? kebab.slice(stem.length + 1) : kebab}`;
}

/**
 * Collision-free per-endpoint tool names. If shortening makes two names equal
 * (e.g. monitoring_log_list and log_list), the shortened ones keep their full name.
 */
export function endpointToolNames(tools: Iterable<Pick<UtcpTool, "name" | "tags">>): Map<string, string> {
  const list = [...tools];
  const preferred = new Map(list.map(t => [t.name, mcpToolNameFor(t)]));
  const counts = new Map<string, number>();
  for (const name of preferred.values()) counts.set(name, (counts.get(name) ?? 0) + 1);
  const result = new Map<string, string>();
  for (const tool of list) {
    const name = preferred.get(tool.name)!;
    const full = `utcp-${categoryOf(tool)}-${kebabName(tool)}`;
    result.set(tool.name, (counts.get(name) ?? 0) > 1 && name !== full ? full : name);
  }
  return result;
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

/** First sentence of a description, shortened. */
function shortDescription(description: string, max = 110): string {
  const first = description.split(/(?<=[.!?])\s|\n/)[0] ?? description;
  return first.length > max ? `${first.slice(0, max - 1)}…` : first;
}

function summary(tool: UtcpTool) {
  const preferred = NATIVE_EQUIVALENTS[tool.name];
  return {
    name: tool.name,
    category: categoryOf(tool),
    method: tool.tool_call_template.http_method,
    path: urlPathOf(tool),
    write: isWriteTool(tool),
    ...(preferred ? { preferNativeTool: preferred } : {}),
    description: tool.description.length > 220 ? `${tool.description.slice(0, 220)}…` : tool.description,
  };
}

/** Run a manifest tool with the write guard; shared by utcp-call, category tools and per-endpoint tools. */
export async function runUtcpTool(
  tool: UtcpTool,
  args: Record<string, unknown>,
  confirmed: boolean,
  client: SimplifierClient,
  manual: UtcpManual,
  cfg: Config,
): Promise<CallToolResult> {
  const secrets = [...configSecrets(cfg), ...(client.getSecrets?.() ?? [])];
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
    const summaryText = await formatResult(tool, result, cfg.utcp, secrets);
    if (!result.file) return text(summaryText);
    // fileAccess inline: return the download as embedded resource instead of writing it to the server's disk
    return {
      content: [
        { type: "text", text: summaryText },
        {
          type: "resource",
          resource: {
            uri: `simplifier-file:///${encodeURIComponent(tool.name)}/${encodeURIComponent(result.file.fileName)}`,
            mimeType: result.file.contentType,
            blob: result.file.data.toString("base64"),
          },
        },
      ],
    };
  } catch (error) {
    if (error instanceof UtcpHttpError) {
      return text(redact(`Simplifier returned HTTP ${error.status} for ${tool.name}: ${error.detail}`, secrets) + hintFor(error.status, client), true);
    }
    return text(redact(`Tool ${tool.name} failed: ${(error as Error).message}`, secrets), true);
  }
}

interface CategoryGroup {
  category: UtcpCategory;
  /** All filtered manifest tools of this category */
  tools: UtcpTool[];
  /** Tools not covered by a native tool (offered as operations / per-endpoint tools) */
  operations: UtcpTool[];
  /** Native tools covering the other endpoints of this category */
  nativeTools: string[];
}

export function groupByCategory(tools: Iterable<UtcpTool>, cfg: Config): CategoryGroup[] {
  const list = [...tools];
  return CATEGORIES.map(category => {
    const inCategory = list.filter(t => categoryOf(t) === category.id);
    const operations = inCategory.filter(t => !NATIVE_EQUIVALENTS[t.name] && !(cfg.utcp.readOnly && isWriteTool(t)));
    const nativeTools = [...new Set(inCategory.map(t => NATIVE_EQUIVALENTS[t.name]).filter((n): n is string => !!n))].sort();
    return { category, tools: inCategory, operations, nativeTools };
  }).filter(group => group.tools.length > 0);
}

/** How to pass files to a multipart tool in the current file access mode. */
function fileInputNote(tool: UtcpTool, cfg: Config): string {
  const fields = binaryInputs(tool);
  if (cfg.utcp.fileAccess === "inline") {
    const target = fields.length ? fields.map(f => `"${f}"`).join(", ") : `"${FILE_CONTENT_FIELD}"`;
    return `Pass ${target} as { "fileName": "...", "contentBase64": "..." } (max ${cfg.utcp.maxUploadBytes} bytes). `
      + "Local file paths are not accepted on this server."
      + (fields.length ? "" : " Chunk offsets default to a single chunk with the whole file.");
  }
  return fields.length
    ? `Pass ${fields.map(f => `"${f}"`).join(", ")} as a local file path.`
    : `Pass "${FILE_PATH_FIELD}" (local path); offsets default to a single chunk.`;
}

/**
 * Register the UTCP layer: generic access to every endpoint described in the instance's
 * UTCP manifest (<base>/.well-known/utcp).
 *
 * - mode "meta": utcp-categories, utcp-search, utcp-describe, utcp-call
 * - mode "categories": meta tools + one tool per category (utcp-<category>) with an `operation` parameter
 * - mode "all": meta tools + one tool per manifest entry (utcp-<category>-<name>)
 * Manifest entries covered by a native tool of this server are not offered as operations or tools.
 */
export function registerUtcpTools(server: McpServer, client: SimplifierClient, cfg: Config = globalConfig,
  stateOverride?: UtcpState): void {
  const current = stateOverride ?? state;
  if (cfg.utcp.mode === "off" || !current) return;
  const allTools = () => [...current.tools.values()];
  const groups = groupByCategory(allTools(), cfg);

  server.tool("utcp-categories",
    `# List Simplifier API categories

Lists the categories of the Simplifier API endpoints available via UTCP (${current.tools.size} endpoints), with
the number of endpoints, how many change data, and the native tools of this server that cover part of the category.
Use a category with utcp-search (category filter)${cfg.utcp.mode === "categories" ? " or call its utcp-<category> tool" : ""}.`,
    {},
    { title: "List Simplifier API categories", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (): Promise<CallToolResult> => text(JSON.stringify({
      categories: groups.map(g => ({
        id: g.category.id,
        title: g.category.title,
        description: g.category.description,
        endpoints: g.tools.length,
        writeEndpoints: g.tools.filter(isWriteTool).length,
        ...(cfg.utcp.mode === "categories" && g.operations.length ? { tool: categoryToolName(g.category.id) } : {}),
        ...(g.nativeTools.length ? { nativeTools: g.nativeTools } : {}),
      })),
    }, null, 2)));

  server.tool("utcp-search",
    `# Search the Simplifier API (UTCP manifest)

Keyword search over all endpoints of the Simplifier instance (${current.tools.size} tools from its UTCP manifest):
transports, users, roles, groups, projects, applications, workflows, jobs, monitoring, templates, plugins and more.
Filter by category (see utcp-categories); an empty query lists the whole category.
Use utcp-describe for the full input schema and utcp-call to execute.
If a result has \`preferNativeTool\`, use that tool of this server instead.
Tip: the manifest tool \`artifact_search\` finds any platform artifact by name.`,
    {
      query: z.string().describe("Keywords, e.g. 'transport export' or 'user role'; may be empty when a category is given"),
      category: z.enum(CATEGORIES.map(c => c.id) as [string, ...string[]]).optional().describe("Restrict to one category (see utcp-categories)"),
      tag: z.string().optional().describe("Exact manifest tag filter, e.g. 'transport', 'users'"),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum number of results (default 20)"),
    },
    { title: "Search Simplifier API tools", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ query, category, tag, limit }): Promise<CallToolResult> => {
      const hits = searchTools(allTools(), query, { tag, category, limit: limit ?? 20 }).map(summary);
      return text(JSON.stringify({ count: hits.length, tools: hits }, null, 2));
    });

  server.tool("utcp-describe",
    `# Describe a Simplifier API tool

Returns the full description, category, input schema, output schema, examples and HTTP endpoint of a tool found with utcp-search.`,
    { name: z.string().describe("Manifest tool name, e.g. transport_export_trigger") },
    { title: "Describe Simplifier API tool", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ name }): Promise<CallToolResult> => {
      const tool = current.tools.get(name);
      if (!tool) return text(`Unknown tool '${name}'. Use utcp-search to find tools.`, true);
      const preferred = NATIVE_EQUIVALENTS[name];
      return text(JSON.stringify({
        name: tool.name,
        category: categoryOf(tool),
        method: tool.tool_call_template.http_method,
        path: urlPathOf(tool),
        tags: tool.tags,
        write: isWriteTool(tool),
        requiresConfirm: isWriteTool(tool) && !cfg.utcp.allowWrites,
        ...(preferred ? { preferNativeTool: preferred } : {}),
        description: tool.description,
        inputSchema: tool.inputs,
        ...(isMultipart(tool) ? { fileInput: fileInputNote(tool, cfg) } : {}),
        outputSchema: tool.outputs,
        examples: tool.examples ?? [],
      }, null, 2));
    });

  server.tool("utcp-call",
    `# Call a Simplifier API tool

Executes a tool from the UTCP manifest (find it with utcp-search, check inputs with utcp-describe).
Authentication is handled by the server. Write operations (POST/PUT/PATCH/DELETE, including executing
business objects, connectors and workflows) are only executed with \`confirm: true\`; without it the
planned request is returned for review. ${cfg.utcp.fileAccess === "inline"
    ? "Files are passed as { fileName, contentBase64 } and binary downloads are returned as embedded resources (see utcp-describe)."
    : "Upload tools take local file paths; binary downloads are saved to disk and the path is returned."}`,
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

  if (cfg.utcp.mode === "categories") registerCategoryTools(server, client, cfg, current, groups);
  if (cfg.utcp.mode === "all") registerEndpointTools(server, client, cfg, current, groups);
}

/** Mode "categories": one tool per category, the endpoint is selected with `operation`. */
function registerCategoryTools(server: McpServer, client: SimplifierClient, cfg: Config, current: UtcpState, groups: CategoryGroup[]): void {
  for (const group of groups) {
    if (group.operations.length === 0) continue;
    const operations = new Map(group.operations.map(t => [t.name, t]));
    const hasWrites = group.operations.some(isWriteTool);
    const lines = group.operations.map(t => {
      const method = t.tool_call_template.http_method;
      const marker = isWriteTool(t) && !cfg.utcp.allowWrites ? " [write]" : "";
      return `- \`${t.name}\` (${method}${marker}): ${shortDescription(t.description)}`;
    });
    const description = `# ${group.category.title} (Simplifier API)

${group.category.description}.

Choose an \`operation\` and pass its parameters in \`arguments\`. Use utcp-describe with the operation name
for the full input schema.${hasWrites && !cfg.utcp.allowWrites ? ` Operations marked [write] change data and only run with \`${CONFIRM_FIELD}: true\` (otherwise the planned request is returned).` : ""}
${group.nativeTools.length ? `\nAlso see the native tools of this server for this area: ${group.nativeTools.join(", ")}.\n` : ""}
Operations:
${lines.join("\n")}`;

    const names = group.operations.map(t => t.name) as [string, ...string[]];
    const shape: ZodRawShape = {
      operation: z.enum(names).describe("Endpoint to call"),
      arguments: z.record(z.any()).optional().describe("Parameters of the operation (see utcp-describe)"),
    };
    if (hasWrites && !cfg.utcp.allowWrites) {
      shape[CONFIRM_FIELD] = z.boolean().optional().describe("Must be true to execute write operations");
    }
    server.tool(categoryToolName(group.category.id), description, shape,
      {
        title: `Simplifier ${group.category.title}`,
        readOnlyHint: !hasWrites,
        destructiveHint: group.operations.some(t => isWriteTool(t) && isDestructive(t)),
        idempotentHint: false,
        openWorldHint: true,
      },
      async (args: Record<string, unknown>): Promise<CallToolResult> => {
        const tool = operations.get(String(args.operation));
        if (!tool) return text(`Unknown operation '${String(args.operation)}' for ${categoryToolName(group.category.id)}.`, true);
        const toolArgs = (args.arguments ?? {}) as Record<string, unknown>;
        return runUtcpTool(tool, toolArgs, args[CONFIRM_FIELD] === true, client, current.manual, cfg);
      });
  }
}

/** Mode "all": one tool per manifest entry, named utcp-<category>-<name>. */
function registerEndpointTools(server: McpServer, client: SimplifierClient, cfg: Config, current: UtcpState, groups: CategoryGroup[]): void {
  const names = endpointToolNames(groups.flatMap(g => g.operations));
  for (const group of groups) {
    for (const tool of group.operations) {
      const write = isWriteTool(tool);
      const name = names.get(tool.name)!;

      const shape: ZodRawShape = jsonSchemaToZodShape(tool.inputs, 0, { fileAccess: cfg.utcp.fileAccess });
      if (isMultipart(tool) && binaryInputs(tool).length === 0) {
        if (cfg.utcp.fileAccess === "inline") {
          shape[FILE_CONTENT_FIELD] = inlineFileSchema("sent as part 'data'; single chunk if offsets are omitted").optional();
        } else {
          shape[FILE_PATH_FIELD] = z.string().optional().describe("Local file path whose bytes are sent as part 'data' (single chunk if offsets are omitted)");
        }
        for (const key of ["session", "start", "end", "dataSize", "num", "count"]) {
          const field = shape[key];
          if (field && !field.isOptional()) shape[key] = field.optional();
        }
      }
      if (write && !cfg.utcp.allowWrites) {
        shape[CONFIRM_FIELD] = z.boolean().optional().describe("Write guard: must be true to execute. Without it the planned request is returned.");
      }
      const template = tool.tool_call_template;
      const description = `[${group.category.title}] ${tool.description}\n\n[${template.http_method} ${urlPathOf(tool)}] manifest name: ${tool.name}`
        + (write && !cfg.utcp.allowWrites ? ` (write operation, requires "${CONFIRM_FIELD}": true)` : "");

      server.tool(name, description, shape,
        {
          title: `${group.category.title}: ${tool.name.replace(/_/g, " ")}`,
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
}
