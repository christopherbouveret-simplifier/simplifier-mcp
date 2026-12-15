import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import type { UtcpConfig } from "../config.js";
import { packageRoot } from "./package-path.js";
import { categoryOf, isCategory } from "./categories.js";

export interface HttpCallTemplate {
  call_template_type: "http";
  url: string;
  http_method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  content_type?: string;
  body_field?: string;
  body?: unknown;
  headers?: Record<string, string>;
  query_parameters?: Record<string, string>;
  auth?: { auth_type: string; [key: string]: unknown } | null;
}

export interface JsonSchema {
  type?: string | string[];
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  format?: string;
  default?: unknown;
  [key: string]: unknown;
}

export interface UtcpTool {
  name: string;
  description: string;
  tags: string[];
  inputs: JsonSchema;
  outputs: JsonSchema;
  tool_call_template: HttpCallTemplate;
  average_response_size?: number;
  examples?: unknown[];
}

export interface UtcpManual {
  manual_version: string;
  utcp_version: string;
  info: { title: string; description: string; version?: string };
  variables?: Record<string, string>;
  tools: UtcpTool[];
}

export interface ManifestMeta {
  source: string;
  fetchedAt: string;
  sha256: string;
  toolCount: number;
  utcpVersion: string;
}

/** Bundled manifest: <package root>/manifest/utcp.json (works from src/ and dist/). */
export function defaultManifestPath(): string {
  return path.join(packageRoot(), "manifest", "utcp.json");
}

export function manifestPathFor(cfg: UtcpConfig): string {
  return cfg.manifestPath ? path.resolve(cfg.manifestPath) : defaultManifestPath();
}

function metaPathFor(manifestPath: string): string {
  return manifestPath.replace(/\.json$/, "") + ".meta.json";
}

export function validateManual(data: unknown): UtcpManual {
  const manual = data as UtcpManual;
  if (!manual || typeof manual !== "object" || !Array.isArray(manual.tools)) {
    throw new Error("Invalid UTCP manual: missing 'tools' array");
  }
  const seen = new Set<string>();
  for (const tool of manual.tools) {
    if (!tool?.name || !tool.tool_call_template?.url || !tool.tool_call_template.http_method) {
      throw new Error(`Invalid UTCP tool entry: ${JSON.stringify(tool).slice(0, 200)}`);
    }
    if (tool.tool_call_template.call_template_type !== "http") {
      throw new Error(`Unsupported call_template_type for ${tool.name}: ${tool.tool_call_template.call_template_type}`);
    }
    if (seen.has(tool.name)) {
      throw new Error(`Duplicate tool name in UTCP manual: ${tool.name}`);
    }
    seen.add(tool.name);
    tool.tags ??= [];
    tool.description ??= "";
    tool.outputs ??= {};
    tool.inputs ??= { type: "object", properties: {} };
    tool.inputs.type ??= "object";
    tool.inputs.properties ??= {};
  }
  return manual;
}

/** Download <baseUrl>/.well-known/utcp and store it (plus metadata) at manifestPath. */
export async function fetchManifest(baseUrl: string, manifestPath: string): Promise<{ manual: UtcpManual; meta: ManifestMeta }> {
  const source = `${baseUrl.replace(/\/+$/, "")}/.well-known/utcp`;
  const response = await fetch(source, { headers: { Accept: "application/json" } });
  if (!response.ok) {
    throw new Error(`Fetching UTCP manifest from ${source} failed: HTTP ${response.status}`);
  }
  const text = await response.text();
  const manual = validateManual(JSON.parse(text));
  const meta: ManifestMeta = {
    source,
    fetchedAt: new Date().toISOString(),
    sha256: crypto.createHash("sha256").update(text).digest("hex"),
    toolCount: manual.tools.length,
    utcpVersion: manual.utcp_version,
  };
  await fs.mkdir(path.dirname(manifestPath), { recursive: true });
  await fs.writeFile(manifestPath, text);
  await fs.writeFile(metaPathFor(manifestPath), JSON.stringify(meta, null, 2) + "\n");
  return { manual, meta };
}

/** Download and validate the manual of an instance without storing it (other instances in OAuth mode). */
export async function fetchManual(baseUrl: string, timeoutMs = 15_000): Promise<UtcpManual> {
  const source = `${baseUrl.replace(/\/+$/, "")}/.well-known/utcp`;
  const response = await fetch(source, { headers: { Accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`Fetching UTCP manifest from ${source} failed: HTTP ${response.status}`);
  return validateManual(JSON.parse(await response.text()));
}

export async function readManifestMeta(manifestPath: string): Promise<ManifestMeta | undefined> {
  try {
    return JSON.parse(await fs.readFile(metaPathFor(manifestPath), "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Load the UTCP manual. Uses the local cache; downloads from the instance when
 * refreshOnStart is set or when no cached manifest exists. Falls back to the cache
 * if a refresh fails.
 */
export async function loadManifest(cfg: UtcpConfig, baseUrl: string): Promise<UtcpManual> {
  const manifestPath = manifestPathFor(cfg);
  if (cfg.refreshOnStart) {
    try {
      return (await fetchManifest(baseUrl, manifestPath)).manual;
    } catch (error) {
      console.error(`UTCP manifest refresh failed, using cached copy: ${(error as Error).message}`);
    }
  }
  try {
    return validateManual(JSON.parse(await fs.readFile(manifestPath, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return (await fetchManifest(baseUrl, manifestPath)).manual;
  }
}

/** Apply category/tag/name filters from the configuration. */
export function filterTools(tools: UtcpTool[], cfg: UtcpConfig): UtcpTool[] {
  const unknown = cfg.categories.filter(c => !isCategory(c));
  if (unknown.length) {
    throw new Error(`Unknown SIMPLIFIER_UTCP_CATEGORIES: ${unknown.join(", ")}`);
  }
  return tools.filter(tool => {
    if (cfg.excludeTools.includes(tool.name)) return false;
    if (cfg.categories.length && !cfg.categories.includes(categoryOf(tool))) return false;
    if (tool.tags.some(tag => cfg.excludeTags.includes(tag))) return false;
    if (cfg.includeTags.length && !tool.tags.some(tag => cfg.includeTags.includes(tag))) return false;
    return true;
  });
}

export function urlPathOf(tool: UtcpTool): string {
  return tool.tool_call_template.url.replace("${SIMPLIFIER_HOST}", "");
}

export interface SearchOptions {
  tag?: string | undefined;
  category?: string | undefined;
  limit?: number | undefined;
}

/** Ranked keyword search over name, tags and description; an empty query lists all (filtered) tools. */
export function searchTools(tools: UtcpTool[], query: string, options: SearchOptions = {}): UtcpTool[] {
  const { tag, category, limit = 20 } = options;
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return tools
    .filter(tool => !tag || tool.tags.includes(tag))
    .filter(tool => !category || categoryOf(tool) === category)
    .map(tool => {
      const name = tool.name.toLowerCase();
      const tags = tool.tags.join(" ").toLowerCase();
      const description = tool.description.toLowerCase();
      let score = 0;
      for (const term of terms) {
        const t = term.replace(/-/g, "_");
        if (name === t) score += 20;
        if (name.includes(t)) score += 8;
        if (tags.includes(term)) score += 4;
        if (description.includes(term)) score += 1;
      }
      return { tool, score };
    })
    .filter(entry => terms.length === 0 || entry.score > 0)
    .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
    .slice(0, limit)
    .map(entry => entry.tool);
}
