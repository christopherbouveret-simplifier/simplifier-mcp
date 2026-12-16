import type http from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { Config } from "./config.js";
import { SimplifierClient } from "./client/simplifier-client.js";
import { SimplifierMCPServer } from "./server.js";
import { SimplifierOAuthProvider } from "./auth/oauth-provider.js";
import { createSimplifierLoginVerifier, credentialsStillValid } from "./auth/simplifier-login.js";
import { createInstanceValidator } from "./auth/instances.js";
import { utcpStateForInstance, type UtcpState } from "./utcp/tools.js";

const LOGIN_WINDOW_MS = 15 * 60_000;
const LOGIN_MAX_PER_IP = 30;

function rpcError(res: Response, status: number, message: string, code = -32000): void {
  res.status(status).json({ jsonrpc: "2.0", error: { code, message }, id: null });
}

function staticBearer(token: string): RequestHandler {
  const expected = Buffer.from(token);
  return (req, res, next) => {
    const given = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
    if (given.length === expected.length && timingSafeEqual(given, expected)) return next();
    res.set("WWW-Authenticate", "Bearer").status(401).json({ error: "unauthorized" });
  };
}

/** Very small fixed-window limiter for the login form (per client IP). */
function loginRateLimit(): RequestHandler {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (req, res, next) => {
    const key = req.ip ?? "unknown";
    const t = Date.now();
    const entry = hits.get(key);
    if (!entry || entry.resetAt < t) {
      if (hits.size > 10_000) hits.clear();
      hits.set(key, { count: 1, resetAt: t + LOGIN_WINDOW_MS });
      return next();
    }
    entry.count += 1;
    if (entry.count > LOGIN_MAX_PER_IP) {
      res.status(429).type("text/plain").send("Too many sign-in attempts. Please wait a few minutes.");
      return;
    }
    next();
  };
}

export interface HttpTransportHandle {
  server: http.Server;
  oauth?: SimplifierOAuthProvider | undefined;
}

/**
 * Serve MCP over Streamable HTTP on /mcp (plus GET /healthz).
 *
 * Client authentication (MCP_AUTH):
 * - none: no authentication (only for local use)
 * - bearer: static token in MCP_HTTP_AUTH_TOKEN
 * - oauth: OAuth 2.1 authorization server with dynamic client registration; every user signs in with
 *   their own Simplifier credentials, and all tool calls run with that user's permissions
 *
 * Stateless by default: every POST gets a fresh MCP server instance. MCP_HTTP_STATEFUL=true keeps sessions.
 */
export async function createHttpApp(cfg: Config): Promise<{ app: express.Express; oauth?: SimplifierOAuthProvider | undefined }> {
  const httpCfg = cfg.http;
  const app = express();
  app.disable("x-powered-by");
  if (httpCfg.trustProxy) app.set("trust proxy", 1);

  app.get("/healthz", (_req, res) => { res.json({ ok: true, auth: httpCfg.auth }); });

  const sharedClient = cfg.hasServerCredentials ? new SimplifierClient() : undefined;
  let oauth: SimplifierOAuthProvider | undefined;
  let authenticate: RequestHandler = (_req, _res, next) => next();

  if (httpCfg.auth === "oauth") {
    const publicUrl = new URL(httpCfg.publicUrl!);
    if (publicUrl.pathname !== "/") {
      throw new Error("MCP_PUBLIC_URL must be an origin without path, e.g. https://mcp.example.com");
    }
    const mcpUrl = new URL("/mcp", publicUrl);
    const defaultInstance = new URL(cfg.simplifierBaseUrl).origin;
    const resolveInstance = createInstanceValidator({ defaultInstance, allowlist: httpCfg.oauth.allowedInstances });
    oauth = new SimplifierOAuthProvider({
      config: httpCfg.oauth,
      defaultInstance,
      resourceUrl: mcpUrl,
      // Without an allowlist users cannot choose an instance: empty input = default instance
      verifyLogin: createSimplifierLoginVerifier(httpCfg.oauth.allowedInstances.length
        ? resolveInstance
        : async () => defaultInstance),
      checkCredentials: credentialsStillValid,
    });
    app.use(mcpAuthRouter({
      provider: oauth,
      issuerUrl: publicUrl,
      resourceName: "Simplifier MCP",
      ...(httpCfg.oauth.scopes.length ? { scopesSupported: httpCfg.oauth.scopes } : {}),
      serviceDocumentationUrl: new URL("https://github.com/simplifier-ag/simplifier-mcp"),
    }));
    const provider = oauth;
    app.post("/oauth/login", loginRateLimit(), express.urlencoded({ extended: false, limit: "20kb" }),
      (req, res, next) => { provider.handleLogin(req, res).catch(next); });
    authenticate = requireBearerAuth({ verifier: oauth, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl) });
  } else if (httpCfg.auth === "bearer") {
    authenticate = staticBearer(httpCfg.authToken!);
  } else if (!["127.0.0.1", "localhost", "::1"].includes(httpCfg.host)) {
    console.error("WARNING: the HTTP transport listens on a non-local address without authentication (MCP_AUTH=none). "
      + "Anyone who can reach it acts with the configured Simplifier credentials.");
  }

  /**
   * MCP server for the request: with OAuth it uses the signed-in user's credentials, instance and that
   * instance's UTCP manifest; otherwise the server-wide credentials.
   */
  const serverFor = async (req: Request): Promise<SimplifierMCPServer> => {
    if (oauth) {
      const grantId = req.auth?.extra?.grantId as string | undefined;
      const grant = grantId ? oauth.getGrant(grantId) : undefined;
      if (!grant) throw new Error("No grant for this access token");
      const utcpState: UtcpState | undefined = await utcpStateForInstance(grant.instanceUrl, cfg);
      return new SimplifierMCPServer(new SimplifierClient(grant.credentials, grant.instanceUrl), { utcpState });
    }
    if (!sharedClient) throw new Error("No Simplifier credentials configured");
    return new SimplifierMCPServer(sharedClient);
  };
  const grantOf = (req: Request) => (req.auth?.extra?.grantId as string | undefined) ?? "";

  const sessions = new Map<string, { transport: StreamableHTTPServerTransport; grantId: string }>();
  // Inline uploads travel base64-encoded in the JSON-RPC body (+33 %), plus some headroom
  const json = express.json({ limit: Math.max(10 * 1024 * 1024, Math.ceil(cfg.utcp.maxUploadBytes * 4 / 3) + 1024 * 1024) });

  const handle = (fn: (req: Request, res: Response) => Promise<void>) =>
    (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

  app.post("/mcp", authenticate, json, handle(async (req, res) => {
    if (!httpCfg.stateful) {
      const server = await serverFor(req);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      return;
    }
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    const existing = sessionId ? sessions.get(sessionId) : undefined;
    if (existing) {
      if (existing.grantId !== grantOf(req)) return rpcError(res, 403, "Session belongs to another login");
      await existing.transport.handleRequest(req, res, req.body);
      return;
    }
    if (sessionId || !isInitializeRequest(req.body)) return rpcError(res, 400, "Bad Request: no valid session");
    const grantId = grantOf(req);
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id: string) => { sessions.set(id, { transport, grantId }); },
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    await (await serverFor(req)).connect(transport);
    await transport.handleRequest(req, res, req.body);
  }));

  const sessionRequest = handle(async (req, res) => {
    if (!httpCfg.stateful) return rpcError(res, 405, "Method not allowed (stateless mode)");
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    const session = sessionId ? sessions.get(sessionId) : undefined;
    if (!session) return rpcError(res, 400, "Invalid or missing session id");
    if (session.grantId !== grantOf(req)) return rpcError(res, 403, "Session belongs to another login");
    await session.transport.handleRequest(req, res);
  });
  app.get("/mcp", authenticate, sessionRequest);
  app.delete("/mcp", authenticate, sessionRequest);

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error("HTTP transport error:", (err as Error)?.message ?? err);
    if (!res.headersSent) rpcError(res, 500, "Internal server error", -32603);
  });

  return { app, oauth };
}

export async function startHttpTransport(cfg: Config): Promise<HttpTransportHandle> {
  const { app, oauth } = await createHttpApp(cfg);
  const server = await new Promise<http.Server>(resolve => {
    const s = app.listen(cfg.http.port, cfg.http.host, () => resolve(s));
  });
  console.error(`Simplifier MCP server listening on http://${cfg.http.host}:${cfg.http.port}/mcp `
    + `(${cfg.http.stateful ? "stateful" : "stateless"}, auth: ${cfg.http.auth}${cfg.http.publicUrl ? `, public URL ${cfg.http.publicUrl}` : ""})`);
  return { server, oauth };
}
