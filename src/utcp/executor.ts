import fs from "node:fs/promises";
import path from "node:path";
import type { UtcpConfig } from "../config.js";
import type { SimplifierClient } from "../client/simplifier-client.js";
import { CONFIRM_FIELD } from "./guard.js";
import type { UtcpManual, UtcpTool } from "./manifest.js";

/** Extra input for multipart tools without binary input of their own (file_upload_chunk), fileAccess local. */
export const FILE_PATH_FIELD = "filePath";
/** Extra input for multipart tools without binary input of their own (file_upload_chunk), fileAccess inline. */
export const FILE_CONTENT_FIELD = "file";

/** File passed by content (fileAccess inline). */
export interface InlineFile {
  fileName: string;
  contentBase64: string;
}

/** A file returned by a tool call (fileAccess inline). */
export interface ReturnedFile {
  fileName: string;
  contentType: string;
  data: Buffer;
}

/** Tools the server rejects when called with an ApiToken header. */
const NO_API_TOKEN = new Set(["api_token_create"]);

export interface PreparedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string | FormData;
  bodyPreview?: unknown;
}

export interface ToolResult {
  status: number;
  contentType: string;
  data: unknown;
  /** Binary download returned inline (fileAccess inline) */
  file?: ReturnedFile;
}

export class UtcpHttpError extends Error {
  constructor(public readonly status: number, public readonly detail: string) {
    super(`HTTP ${status}: ${detail}`);
  }
}

const PLACEHOLDER = /\{([^{}]+)\}/g;
const isPlaceholder = (s: string) => /^\{[^{}]+\}$/.test(s);
const placeholderName = (s: string) => s.slice(1, -1);
const present = (args: Record<string, unknown>, key: string) =>
  args[key] !== undefined && args[key] !== null && args[key] !== "";
const toParam = (v: unknown) => (typeof v === "object" ? JSON.stringify(v) : String(v));

export function isMultipart(tool: UtcpTool): boolean {
  return (tool.tool_call_template.content_type ?? "").startsWith("multipart/");
}

const BASE64 = /^[A-Za-z0-9+/\r\n]*={0,2}\s*$/;

function safeFileName(name: string): string {
  const base = path.basename(name.replace(/\\/g, "/")).replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return base || "upload.bin";
}

/** Decode a file passed by content; enforces maxUploadBytes. */
export function decodeInlineFile(value: unknown, field: string, cfg: UtcpConfig): { name: string; data: Buffer } {
  const file = value as Partial<InlineFile> | null;
  if (!file || typeof file !== "object" || typeof file.contentBase64 !== "string" || typeof file.fileName !== "string") {
    if (typeof value === "string") {
      throw new Error(`'${field}': local file paths are disabled on this server (SIMPLIFIER_UTCP_FILE_ACCESS=inline). `
        + `Pass { "fileName": "...", "contentBase64": "..." } instead.`);
    }
    throw new Error(`'${field}' must be { "fileName": string, "contentBase64": string }`);
  }
  if (!BASE64.test(file.contentBase64)) throw new Error(`'${field}.contentBase64' is not valid base64`);
  if (file.contentBase64.length > Math.ceil(cfg.maxUploadBytes * 4 / 3) + 4) {
    throw new Error(`'${field}' exceeds the upload limit of ${cfg.maxUploadBytes} bytes (SIMPLIFIER_UTCP_MAX_UPLOAD_BYTES)`);
  }
  return { name: safeFileName(file.fileName), data: Buffer.from(file.contentBase64, "base64") };
}

/** Load an upload according to the file access mode (path for local, content for inline). */
async function loadUpload(value: unknown, field: string, cfg: UtcpConfig): Promise<{ name: string; data: Buffer }> {
  if (cfg.fileAccess === "inline") return decodeInlineFile(value, field, cfg);
  const file = String(value);
  return { name: path.basename(file), data: await readLocalFile(file, cfg) };
}

export function binaryInputs(tool: UtcpTool): string[] {
  return Object.entries(tool.inputs.properties ?? {})
    .filter(([, schema]) => schema.format === "binary")
    .map(([name]) => name);
}

function fileRoots(cfg: UtcpConfig): string[] {
  const roots = cfg.fileRoots.length ? cfg.fileRoots : [process.cwd(), cfg.downloadDir];
  return roots.map(root => path.resolve(root));
}

/** Upload tools may only read files below the configured roots (important for the HTTP transport). */
async function readLocalFile(file: string, cfg: UtcpConfig): Promise<Buffer> {
  const real = await fs.realpath(path.resolve(file));
  const allowed = fileRoots(cfg).some(root => real === root || real.startsWith(root + path.sep));
  if (!allowed) {
    throw new Error(`File ${real} is outside the allowed SIMPLIFIER_FILE_ROOTS (${fileRoots(cfg).join(", ")}).`);
  }
  return fs.readFile(real);
}

function fillQuery(query: URLSearchParams, entries: [string, string][], args: Record<string, unknown>) {
  for (const [key, value] of entries) {
    if (isPlaceholder(value)) {
      const name = placeholderName(value);
      if (present(args, name)) query.append(key, toParam(args[name]));
      delete args[name];
    } else {
      query.append(key, value);
    }
  }
}

/**
 * Turn tool arguments into an HTTP request following UTCP HTTP semantics plus the
 * conventions of the Simplifier manifest:
 *  - `{x}` placeholders in the URL path and query string, header values, query_parameters and body templates
 *  - optional path parameters fall back to their schema default or a "Default: X" hint in the description
 *  - `body_field` declared as an input: that argument is the request body
 *  - `body_field` not declared as an input, or POST/PUT/PATCH without body_field: remaining arguments form the JSON body
 *  - otherwise leftover arguments become query parameters
 * Authentication is added later by SimplifierClient.rawRequest().
 */
export async function prepareRequest(
  tool: UtcpTool,
  rawArgs: Record<string, unknown>,
  baseUrl: string,
  manual: UtcpManual,
  cfg: UtcpConfig,
): Promise<PreparedRequest> {
  const template = tool.tool_call_template;
  const args: Record<string, unknown> = { ...rawArgs };
  delete args[CONFIRM_FIELD];
  const props = tool.inputs.properties ?? {};

  // 1. Manifest variables
  const variables: Record<string, string> = { ...(manual.variables ?? {}), SIMPLIFIER_HOST: baseUrl.replace(/\/+$/, "") };
  const url = template.url.replace(/\$\{(\w+)\}/g, (_match, name: string) => {
    const value = variables[name];
    if (value === undefined) throw new Error(`Unknown manifest variable \${${name}} in ${tool.name}`);
    return value;
  });

  // 2. Path and inline query placeholders
  const [pathPart = "", queryPart] = url.split("?", 2);
  const pathFilled = pathPart.replace(PLACEHOLDER, (_match, name: string) => {
    if (present(args, name)) {
      const value = String(args[name]);
      delete args[name];
      return encodeURIComponent(value);
    }
    const schema = props[name];
    const fallback = schema?.default ?? /Default:\s*([^\s.,;]+)/i.exec(String(schema?.description ?? ""))?.[1];
    if (fallback === undefined) throw new Error(`Missing required path parameter '${name}' for ${tool.name}`);
    return encodeURIComponent(String(fallback));
  });
  const query = new URLSearchParams();
  if (queryPart) {
    fillQuery(query, queryPart.split("&").map(pair => {
      const [key = "", value = ""] = pair.split("=", 2);
      return [key, value] as [string, string];
    }), args);
  }
  if (template.query_parameters) fillQuery(query, Object.entries(template.query_parameters), args);

  // 3. Header templates (e.g. SimplifierApiKey: {simplifierApiKey})
  const headers: Record<string, string> = { Accept: "application/json, text/plain, */*" };
  for (const [key, value] of Object.entries(template.headers ?? {})) {
    if (isPlaceholder(value)) {
      const name = placeholderName(value);
      if (present(args, name)) headers[key] = String(args[name]);
      delete args[name];
    } else {
      headers[key] = value;
    }
  }

  // 4. Body
  const method = template.http_method;
  const writeMethod = method === "POST" || method === "PUT" || method === "PATCH";
  let body: string | FormData | undefined;
  let bodyPreview: unknown;

  if (isMultipart(tool)) {
    const form = new FormData();
    const uploaded: string[] = [];
    for (const field of binaryInputs(tool)) {
      if (!present(args, field)) continue;
      const file = await loadUpload(args[field], field, cfg);
      form.append(field, new Blob([new Uint8Array(file.data)]), file.name);
      uploaded.push(`${field}: ${file.name} (${file.data.length} bytes)`);
      delete args[field];
    }
    const chunkPath = args[FILE_PATH_FIELD];
    const chunkContent = args[FILE_CONTENT_FIELD];
    delete args[FILE_PATH_FIELD];
    if (binaryInputs(tool).length === 0) delete args[FILE_CONTENT_FIELD];
    if (cfg.fileAccess === "inline" && chunkPath !== undefined) {
      throw new Error(`'${FILE_PATH_FIELD}': local file paths are disabled on this server (SIMPLIFIER_UTCP_FILE_ACCESS=inline). `
        + `Pass '${FILE_CONTENT_FIELD}': { "fileName": "...", "contentBase64": "..." } instead.`);
    }
    const chunkSource = cfg.fileAccess === "inline" ? chunkContent : chunkPath;
    if (chunkSource !== undefined && chunkSource !== "" && binaryInputs(tool).length === 0) {
      // HTML5 uploader: send bytes start..end as part 'data'; defaults to a single chunk with the whole file
      const file = await loadUpload(chunkSource, cfg.fileAccess === "inline" ? FILE_CONTENT_FIELD : FILE_PATH_FIELD, cfg);
      const buffer = file.data;
      const start = Number(args.start ?? 0);
      const end = Number(args.end ?? buffer.length - 1);
      args.start ??= start;
      args.end ??= end;
      args.dataSize ??= buffer.length;
      args.session ??= "";
      args.num ??= 0;
      args.count ??= 1;
      for (const [key, value] of Object.entries(args)) form.append(key, toParam(value));
      form.append("data", new Blob([new Uint8Array(buffer.subarray(start, end + 1))]), file.name);
      uploaded.push(`data: ${file.name} (bytes ${start}-${end} of ${buffer.length})`);
    } else {
      for (const [key, value] of Object.entries(args)) form.append(key, toParam(value));
    }
    for (const key of Object.keys(args)) delete args[key];
    body = form;
    bodyPreview = `[multipart/form-data${uploaded.length ? `; ${uploaded.join(", ")}` : ""}]`;
  } else {
    if (template.body !== undefined) {
      const fill = (node: unknown): unknown => {
        if (typeof node === "string" && isPlaceholder(node)) {
          const name = placeholderName(node);
          const value = args[name];
          delete args[name];
          return value;
        }
        if (Array.isArray(node)) return node.map(fill);
        if (node && typeof node === "object") {
          return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, fill(v)]));
        }
        return node;
      };
      bodyPreview = fill(template.body);
    } else if (template.body_field && template.body_field in props) {
      bodyPreview = args[template.body_field];
      delete args[template.body_field];
    } else if ((template.body_field || writeMethod) && Object.keys(args).length) {
      bodyPreview = { ...args };
      for (const key of Object.keys(args)) delete args[key];
    }
    if (bodyPreview !== undefined) {
      const contentType = template.content_type ?? "application/json";
      body = typeof bodyPreview === "string" && !contentType.includes("json") ? bodyPreview : JSON.stringify(bodyPreview);
      headers["Content-Type"] = contentType;
    }
  }

  // 5. Leftover arguments become query parameters
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) value.forEach(item => query.append(key, toParam(item)));
    else query.append(key, toParam(value));
  }
  const queryString = query.toString();

  const prepared: PreparedRequest = {
    method,
    url: pathFilled + (queryString ? `?${queryString}` : ""),
    headers,
    bodyPreview,
  };
  if (body !== undefined) prepared.body = body;
  return prepared;
}

function isTextual(contentType: string): boolean {
  return contentType.startsWith("text/") || /json|xml|yaml|javascript|csv/.test(contentType);
}

function extensionFor(contentType: string): string {
  if (contentType.includes("zip")) return ".zip";
  if (contentType.includes("pdf")) return ".pdf";
  if (contentType.includes("png")) return ".png";
  if (contentType.includes("jpeg")) return ".jpg";
  if (contentType.includes("json")) return ".json";
  if (contentType.startsWith("text/")) return ".txt";
  return ".bin";
}

function filenameFrom(disposition: string | null): string | undefined {
  if (!disposition) return undefined;
  const extended = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(disposition);
  if (extended?.[1]) return decodeURIComponent(extended[1].replace(/"/g, "").trim());
  return /filename="?([^";]+)"?/i.exec(disposition)?.[1]?.trim();
}

export async function saveFile(cfg: UtcpConfig, toolName: string, data: Buffer, contentType: string, suggested?: string): Promise<string> {
  const dir = path.resolve(cfg.downloadDir);
  await fs.mkdir(dir, { recursive: true });
  const safe = (suggested ? path.basename(suggested) : "").replace(/[^\w.-]+/g, "_");
  const name = `${new Date().toISOString().replace(/[:.]/g, "-")}_${toolName}${safe ? `_${safe}` : extensionFor(contentType)}`;
  const file = path.join(dir, name);
  await fs.writeFile(file, data);
  return file;
}

/** Execute a UTCP tool through the shared SimplifierClient (auth, logging, redaction). */
export async function executeUtcpTool(
  tool: UtcpTool,
  args: Record<string, unknown>,
  client: SimplifierClient,
  manual: UtcpManual,
  cfg: UtcpConfig,
  trackingKey?: string,
): Promise<ToolResult> {
  if (NO_API_TOKEN.has(tool.name) && client.getAuthMode() === "apiToken") {
    throw new Error(`${tool.name} cannot be called with a personal access token (the server rejects it with 403). `
      + "Use SIMPLIFIER_TOKEN, SIMPLIFIER_CREDENTIALS_FILE or SIMPLIFIER_USERNAME/SIMPLIFIER_PASSWORD for this call.");
  }
  const request = await prepareRequest(tool, args, client.getBaseUrl(), manual, cfg);
  const init: RequestInit = {
    method: request.method,
    headers: request.headers,
    signal: AbortSignal.timeout(cfg.timeoutMs),
  };
  if (request.body !== undefined) init.body = request.body;
  const response = await client.rawRequest(request.url, init, trackingKey);

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  const buffer = Buffer.from(await response.arrayBuffer());
  if (response.status >= 300 && response.status < 400) {
    throw new UtcpHttpError(response.status, `Redirect to ${response.headers.get("location")} (not followed, to protect credentials)`);
  }
  if (!response.ok) {
    throw new UtcpHttpError(response.status, buffer.toString("utf8").slice(0, 2000) || response.statusText);
  }
  if (buffer.length === 0) {
    return { status: response.status, contentType, data: { ok: true, status: response.status } };
  }
  const disposition = response.headers.get("content-disposition");
  const attachment = !!disposition && /attachment/i.test(disposition);
  if (!isTextual(contentType) || (attachment && !contentType.includes("json"))) {
    const suggested = filenameFrom(disposition);
    if (cfg.fileAccess === "inline") {
      if (buffer.length > cfg.maxInlineDownloadBytes) {
        throw new Error(`The download is ${buffer.length} bytes, above the inline limit of ${cfg.maxInlineDownloadBytes} bytes `
          + "(SIMPLIFIER_UTCP_MAX_INLINE_DOWNLOAD_BYTES). Download it in the Simplifier UI instead.");
      }
      const fileName = safeFileName(suggested ?? `${tool.name}${extensionFor(contentType)}`);
      return {
        status: response.status,
        contentType,
        data: { fileName, bytes: buffer.length, contentType: contentType || "application/octet-stream", transfer: "inline (embedded resource)" },
        file: { fileName, contentType: contentType || "application/octet-stream", data: buffer },
      };
    }
    const savedTo = await saveFile(cfg, tool.name, buffer, contentType, suggested);
    return { status: response.status, contentType, data: { savedTo, bytes: buffer.length, contentType } };
  }
  const text = buffer.toString("utf8");
  if (contentType.includes("json")) {
    try {
      return { status: response.status, contentType, data: JSON.parse(text) };
    } catch {
      // fall through to plain text
    }
  }
  return { status: response.status, contentType, data: text };
}

export function redact(text: string, secrets: string[]): string {
  return secrets.reduce((out, secret) => out.split(secret).join("***"), text);
}

/** Serialize a result, truncating large payloads (fileAccess local: full copy is saved to disk). */
export async function formatResult(tool: UtcpTool, result: ToolResult, cfg: UtcpConfig, secrets: string[]): Promise<string> {
  const text = redact(typeof result.data === "string" ? result.data : JSON.stringify(result.data, null, 2), secrets);
  const size = Buffer.byteLength(text);
  if (size <= cfg.maxResponseBytes) return text;
  if (cfg.fileAccess === "inline") {
    return `${text.slice(0, cfg.maxResponseBytes)}\n\n[TRUNCATED: response is ${size} bytes, limit SIMPLIFIER_UTCP_MAX_RESPONSE_BYTES=${cfg.maxResponseBytes}. Narrow the request (filters, paging) to see the rest.]`;
  }
  const file = await saveFile(cfg, tool.name, Buffer.from(text), "application/json");
  return `${text.slice(0, cfg.maxResponseBytes)}\n\n[TRUNCATED: response is ${size} bytes, limit SIMPLIFIER_UTCP_MAX_RESPONSE_BYTES=${cfg.maxResponseBytes}. Full response saved to ${file}]`;
}

const SECRET_HEADERS = /^(authorization|apitoken|simplifiertoken|simplifierapikey)$/i;

/** Human-readable request preview for the write guard; secrets masked. */
export function describeRequest(request: PreparedRequest, secrets: string[]): string {
  const headers = Object.fromEntries(Object.entries(request.headers)
    .map(([key, value]) => [key, SECRET_HEADERS.test(key) ? "***" : value]));
  return redact(JSON.stringify({ method: request.method, url: request.url, headers, body: request.bodyPreview }, null, 2), secrets);
}
