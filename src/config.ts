import dotenv from 'dotenv';

dotenv.config();

export type UtcpMode = 'off' | 'meta' | 'categories' | 'all';
export type TransportMode = 'stdio' | 'http';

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
  /** Directory for binary downloads and truncated responses */
  downloadDir: string;
  /** Directories upload tools may read local files from */
  fileRoots: string[];
  /** Responses above this size are truncated (full copy saved to downloadDir) */
  maxResponseBytes: number;
  timeoutMs: number;
}

export interface HttpTransportConfig {
  host: string;
  port: number;
  /** Bearer token clients must send; strongly recommended for non-local binds */
  authToken?: string | undefined;
  /** Keep MCP sessions (needed for server->client notifications) */
  stateful: boolean;
}

export interface Config {
  simplifierBaseUrl: string;
  simplifierToken?: string | undefined;
  apiToken?: string | undefined;
  credentialsFile?: string | undefined;
  username?: string | undefined;
  password?: string | undefined;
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

  if (authMethodCount === 0) {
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
    skipConnectionTest: process.env.SIMPLIFIER_SKIP_CONNECTION_TEST ? process.env.SIMPLIFIER_SKIP_CONNECTION_TEST !== "false" : false,
    httpRequestLogFile: process.env.HTTP_REQUEST_LOG_FILE,
    transport: parseTransport(process.env.MCP_TRANSPORT),
    http: {
      host: process.env.MCP_HTTP_HOST || '127.0.0.1',
      port: Number(process.env.MCP_HTTP_PORT || 3000),
      authToken: process.env.MCP_HTTP_AUTH_TOKEN || undefined,
      stateful: bool(process.env.MCP_HTTP_STATEFUL),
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
