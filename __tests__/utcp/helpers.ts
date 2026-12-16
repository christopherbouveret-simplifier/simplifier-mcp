import fs from "node:fs";
import path from "node:path";
import type { Config, UtcpConfig } from "../../src/config";
import type { UtcpManual } from "../../src/utcp/manifest";

export function utcpConfig(overrides: Partial<UtcpConfig> = {}): UtcpConfig {
  return {
    mode: "meta",
    refreshOnStart: false,
    allowWrites: false,
    readOnly: false,
    categories: [],
    includeTags: [],
    excludeTags: [],
    excludeTools: [],
    fileAccess: "local",
    maxUploadBytes: 1024 * 1024,
    maxInlineDownloadBytes: 1024 * 1024,
    downloadDir: path.join(process.cwd(), "test-results", "utcp-downloads"),
    fileRoots: [],
    maxResponseBytes: 100_000,
    timeoutMs: 5_000,
    ...overrides,
  };
}

export function fullConfig(utcp: Partial<UtcpConfig> = {}): Config {
  return {
    simplifierBaseUrl: "https://sf.test",
    apiToken: "test-pat-secret",
    hasServerCredentials: true,
    skipConnectionTest: true,
    transport: "stdio",
    http: {
      host: "127.0.0.1",
      port: 3000,
      auth: "none",
      trustProxy: false,
      stateful: false,
      oauth: { accessTokenTtl: 3600, refreshTokenTtl: 86400, loginMethods: ["apitoken", "password", "token"], allowedInstances: ["*.simplifier.io"], scopes: ["openid", "profile", "email", "offline_access", "mcp"] },
    },
    utcp: utcpConfig(utcp),
  };
}

/** The bundled manifest shipped with the package. */
export function bundledManual(): UtcpManual {
  return JSON.parse(fs.readFileSync(path.join(process.cwd(), "manifest", "utcp.json"), "utf8"));
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
