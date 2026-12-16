import dotenv from 'dotenv';

dotenv.config();

export type UtcpMode = 'off' | 'meta' | 'categories' | 'all';
/** local: uploads read server paths, downloads are saved to disk; inline: file content travels in the tool call/result */
export type FileAccessMode = 'local' | 'inline';
export type TransportMode = 'stdio' | 'http';
export type McpAuthMode = 'none' | 'bearer' | 'oauth';
export type OAuthLoginMethod = 'apitoken' | 'password' | 'token';

export interface UtcpConfig {
  /** off: no UTCP tools; meta: utcp-categories/-search/-describe/-call; categories: meta + one tool per category; all: meta + one tool per manifest entry */
  mode: UtcpMode;
  /** Local manifest cache; defaults to the bundled manifest/utcp.json */
  manifestPath?: string | undefined;
  /** Download the manifest from <base>/.well-known/utcp on startup (and update the cache) */
  refreshOnStart: boolean;
  /** Write tools run without "confirm": true */
  allowWrites: boolean;
  /** Write tools are rejected (meta) or not registered (all) */
  readOnly: boolean;
  /** Only manifest tools in these categories (see src/utcp/categories.ts) */
  categories: string[];
  /** Only manifest tools having any of these tags */
  includeTags: string[];
  /** Drop manifest tools having any of these tags */
  excludeTags: string[];
  /** Drop individual manifest tools by name */
  excludeTools: string[];
  /**
   * How UTCP tools exchange files. `local` (default for stdio): upload tools take server-side paths, downloads
   * are saved to downloadDir. `inline` (default for HTTP): uploads take base64 content, downloads are returned
   * as embedded resources, nothing is read from or written to the server's disk.
   */
  fileAccess: FileAccessMode;
  /** Maximum decoded size of an inline upload */
  maxUploadBytes: number;
  /** Maximum size of a download returned inline */
  maxInlineDownloadBytes: number;
  /** Directory for binary downloads and truncated responses (fileAccess local) */
  downloadDir: string;
  /** Directories upload tools may read local files from */
  fileRoots: string[];
  /** Responses above this size are truncated (full copy saved to downloadDir) */
  maxResponseBytes: number;
  timeoutMs: number;
}

export interface OAuthConfig {
  /** Lifetime of issued access tokens in seconds */
  accessTokenTtl: number;
  /** Lifetime of issued refresh tokens in seconds */
  refreshTokenTtl: number;
  /** Login options offered on the login page */
  loginMethods: OAuthLoginMethod[];
  /**
   * Simplifier instances users may choose on the login page (host names, `*.` wildcards).
   * SIMPLIFIER_BASE_URL is always allowed. Empty list: only SIMPLIFIER_BASE_URL.
   */
  allowedInstances: string[];
  /**
   * Scopes advertised (scopes_supported) and granted to every registered client. Scopes do not restrict
   * anything: permissions come from the user's Simplifier login. Needed because many clients request
   * e.g. `openid` without registering it.
   */
  scopes: string[];
}

export interface HttpTransportConfig {
  host: string;
  port: number;
  /** How MCP clients authenticate against this server (HTTP transport only) */
  auth: McpAuthMode;
  /** Bearer token clients must send (auth mode bearer) */
  authToken?: string | undefined;
  /** Public base URL of this server, e.g. https://mcp.example.com (required for auth mode oauth) */
  publicUrl?: string | undefined;
  /** Trust X-Forwarded-* headers (set when running behind a reverse proxy) */
  trustProxy: boolean;
  /** Keep MCP sessions (needed for server->client notifications) */
  stateful: boolean;
  oauth: OAuthConfig;
}

export interface Config {
  simplifierBaseUrl: string;
  simplifierToken?: string | undefined;
  apiToken?: string | undefined;
  credentialsFile?: string | undefined;
  username?: string | undefined;
  password?: string | undefined;
  /** True if server-wide Simplifier credentials are configured (optional with MCP_AUTH=oauth) */
  hasServerCredentials: boolean;
  skipConnectionTest: boolean;
  httpRequestLogFile?: string | undefined;
  transport: TransportMode;
  http: HttpTransportConfig;
  utcp: UtcpConfig;
}

// Config without sensitive data
export interface DisplayConfig {
  baseUrl: string;
  skipConnectionTest: boolean;
  httpRequestLogFile?: string | undefined;
}

function bool(value: string | undefined, defaultValue = false): boolean {
  if (value === undefined || value === '') return defaultValue;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

function list(value: string | undefined): string[] {
  return (value ?? '').split(',').map(s => s.trim()).filter(Boolean);
}

function parseUtcpMode(value: string | undefined): UtcpMode {
  const mode = (value || 'meta').toLowerCase();
  if (mode !== 'off' && mode !== 'meta' && mode !== 'categories' && mode !== 'all') {
    throw new Error(`SIMPLIFIER_UTCP_MODE must be one of off, meta, categories, all (got '${value}')`);
  }
  return mode;
}

function parseAuthMode(value: string | undefined, authToken: string | undefined): McpAuthMode {
  const mode = (value || (authToken ? 'bearer' : 'none')).toLowerCase();
  if (mode !== 'none' && mode !== 'bearer' && mode !== 'oauth') {
    throw new Error(`MCP_AUTH must be none, bearer or oauth (got '${value}')`);
  }
  return mode;
}

function parseLoginMethods(value: string | undefined): OAuthLoginMethod[] {
  const methods = list(value || 'apitoken,password,token');
  for (const m of methods) {
    if (m !== 'apitoken' && m !== 'password' && m !== 'token') {
      throw new Error(`MCP_OAUTH_LOGIN_METHODS: unknown method '${m}' (allowed: apitoken, password, token)`);
    }
  }
  if (methods.length === 0) throw new Error('MCP_OAUTH_LOGIN_METHODS must not be empty');
  return methods as OAuthLoginMethod[];
}

function parsePublicUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('MCP_PUBLIC_URL must be a valid URL');
  }
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !local) {
    throw new Error('MCP_PUBLIC_URL must use https (http is only allowed for localhost)');
  }
  if (url.search || url.hash) throw new Error('MCP_PUBLIC_URL must not contain a query or fragment');
  return url.href.replace(/\/+$/, '');
}

function parseFileAccess(value: string | undefined, transport: TransportMode): FileAccessMode {
  const mode = (value || (transport === 'http' ? 'inline' : 'local')).toLowerCase();
  if (mode !== 'local' && mode !== 'inline') {
    throw new Error(`SIMPLIFIER_UTCP_FILE_ACCESS must be local or inline (got '${value}')`);
  }
  return mode;
}

function parseTransport(value: string | undefined): TransportMode {
  const t = (value || 'stdio').toLowerCase();
  if (t !== 'stdio' && t !== 'http') {
    throw new Error(`MCP_TRANSPORT must be stdio or http (got '${value}')`);
  }
  return t;
}

export function validateConfig(): Config {
  const simplifierBaseUrl = process.env.SIMPLIFIER_BASE_URL;
  if (!simplifierBaseUrl) {
    throw new Error('SIMPLIFIER_BASE_URL environment variable is required');
  }
  try {
    // Basic URL validation
    new URL(simplifierBaseUrl);
  } catch (error) {
    throw new Error('SIMPLIFIER_BASE_URL must be a valid URL');
  }

  const username = process.env.SIMPLIFIER_USERNAME;
  const password = process.env.SIMPLIFIER_PASSWORD;
  if (!!username !== !!password) {
    throw new Error('SIMPLIFIER_USERNAME and SIMPLIFIER_PASSWORD must be set together.');
  }

  const authMethodCount = [
    process.env.SIMPLIFIER_TOKEN,
    process.env.SIMPLIFIER_APITOKEN,
    process.env.SIMPLIFIER_CREDENTIALS_FILE,
    username && password,
  ].filter(Boolean).length;

  const transport = parseTransport(process.env.MCP_TRANSPORT);
  const httpAuthToken = process.env.MCP_HTTP_AUTH_TOKEN || undefined;
  const mcpAuth = parseAuthMode(process.env.MCP_AUTH, httpAuthToken);
  const publicUrl = parsePublicUrl(process.env.MCP_PUBLIC_URL);
  if (mcpAuth === 'oauth') {
    if (transport !== 'http') throw new Error('MCP_AUTH=oauth requires MCP_TRANSPORT=http');
    if (!publicUrl) throw new Error('MCP_AUTH=oauth requires MCP_PUBLIC_URL (the public https URL of this server)');
  }
  if (mcpAuth === 'bearer' && !httpAuthToken) {
    throw new Error('MCP_AUTH=bearer requires MCP_HTTP_AUTH_TOKEN');
  }

  // With OAuth every user logs in with their own Simplifier credentials; server credentials are optional
  if (authMethodCount === 0 && mcpAuth !== 'oauth') {
    throw new Error('Either variable SIMPLIFIER_TOKEN with an actual token, SIMPLIFIER_APITOKEN with a personal access token, SIMPLIFIER_CREDENTIALS_FILE pointing to a valid credentials file or SIMPLIFIER_USERNAME and SIMPLIFIER_PASSWORD must be set!');
  }

  if (authMethodCount > 1) {
    throw new Error('Only one of SIMPLIFIER_TOKEN, SIMPLIFIER_APITOKEN, SIMPLIFIER_CREDENTIALS_FILE and SIMPLIFIER_USERNAME/SIMPLIFIER_PASSWORD may be set. Please use only one authentication method.');
  }

  return {
    simplifierBaseUrl,
    simplifierToken: process.env.SIMPLIFIER_TOKEN,
    apiToken: process.env.SIMPLIFIER_APITOKEN,
    credentialsFile: process.env.SIMPLIFIER_CREDENTIALS_FILE,
    username,
    password,
    hasServerCredentials: authMethodCount > 0,
    skipConnectionTest: process.env.SIMPLIFIER_SKIP_CONNECTION_TEST ? process.env.SIMPLIFIER_SKIP_CONNECTION_TEST !== "false" : false,
    httpRequestLogFile: process.env.HTTP_REQUEST_LOG_FILE,
    transport,
    http: {
      host: process.env.MCP_HTTP_HOST || '127.0.0.1',
      port: Number(process.env.MCP_HTTP_PORT || 3000),
      auth: mcpAuth,
      authToken: httpAuthToken,
      publicUrl,
      trustProxy: bool(process.env.MCP_TRUST_PROXY),
      stateful: bool(process.env.MCP_HTTP_STATEFUL),
      oauth: {
        accessTokenTtl: Number(process.env.MCP_OAUTH_ACCESS_TOKEN_TTL || 3600),
        refreshTokenTtl: Number(process.env.MCP_OAUTH_REFRESH_TOKEN_TTL || 30 * 24 * 3600),
        loginMethods: parseLoginMethods(process.env.MCP_OAUTH_LOGIN_METHODS),
        allowedInstances: process.env.MCP_OAUTH_ALLOWED_INSTANCES === undefined
          ? ['*.simplifier.io', '*.simplifier.cloud']
          : list(process.env.MCP_OAUTH_ALLOWED_INSTANCES),
        scopes: (process.env.MCP_OAUTH_SCOPES ?? 'openid profile email offline_access mcp').split(/[\s,]+/).filter(Boolean),
      },
    },
    utcp: {
      mode: parseUtcpMode(process.env.SIMPLIFIER_UTCP_MODE),
      manifestPath: process.env.SIMPLIFIER_UTCP_MANIFEST_PATH || undefined,
      refreshOnStart: bool(process.env.SIMPLIFIER_UTCP_REFRESH),
      allowWrites: bool(process.env.SIMPLIFIER_UTCP_ALLOW_WRITES),
      readOnly: bool(process.env.SIMPLIFIER_UTCP_READONLY),
      categories: list(process.env.SIMPLIFIER_UTCP_CATEGORIES),
      includeTags: list(process.env.SIMPLIFIER_UTCP_TAGS),
      excludeTags: list(process.env.SIMPLIFIER_UTCP_EXCLUDE_TAGS),
      excludeTools: list(process.env.SIMPLIFIER_UTCP_EXCLUDE),
      fileAccess: parseFileAccess(process.env.SIMPLIFIER_UTCP_FILE_ACCESS, transport),
      maxUploadBytes: Number(process.env.SIMPLIFIER_UTCP_MAX_UPLOAD_BYTES || 25 * 1024 * 1024),
      maxInlineDownloadBytes: Number(process.env.SIMPLIFIER_UTCP_MAX_INLINE_DOWNLOAD_BYTES || 10 * 1024 * 1024),
      downloadDir: process.env.SIMPLIFIER_DOWNLOAD_DIR || 'simplifier-downloads',
      fileRoots: list(process.env.SIMPLIFIER_FILE_ROOTS),
      maxResponseBytes: Number(process.env.SIMPLIFIER_UTCP_MAX_RESPONSE_BYTES || 100_000),
      timeoutMs: Number(process.env.SIMPLIFIER_UTCP_TIMEOUT_MS || 120_000),
    },
  };
}

/**
 * Returns the configuration, including just the base URL for display purposes
 */
export function getConfig(): DisplayConfig {
  return {
    baseUrl: config.simplifierBaseUrl,
    skipConnectionTest: config.skipConnectionTest,
    httpRequestLogFile: config.httpRequestLogFile,
  };
}

/** All configured secrets, for redaction in logs and tool output. */
export function configSecrets(cfg: Config): string[] {
  return [cfg.simplifierToken, cfg.apiToken, cfg.password, cfg.http?.authToken]
    .filter((s): s is string => !!s && s.length >= 4);
}

export const config = validateConfig();
