import http from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { HttpTransportConfig } from "./config.js";
import { SimplifierClient } from "./client/simplifier-client.js";
import { SimplifierMCPServer } from "./server.js";

const MAX_BODY_BYTES = 10 * 1024 * 1024;

function isAuthorized(req: http.IncomingMessage, token: string | undefined): boolean {
  if (!token) return true;
  const given = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error("Request body too large");
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : undefined;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}

function rpcError(res: http.ServerResponse, status: number, message: string): void {
  sendJson(res, status, { jsonrpc: "2.0", error: { code: -32000, message }, id: null });
}

/**
 * Serve MCP over Streamable HTTP on /mcp (plus GET /healthz).
 *
 * Stateless by default: every POST gets a fresh MCP server instance; all instances share one
 * SimplifierClient (so a token obtained via credentials file is reused). MCP_HTTP_STATEFUL=true keeps
 * sessions (Mcp-Session-Id) for clients that need server-to-client streams.
 */
export async function startHttpTransport(cfg: HttpTransportConfig): Promise<http.Server> {
  const client = new SimplifierClient();
  const sessions = new Map<string, StreamableHTTPServerTransport>();

  if (!cfg.authToken && !["127.0.0.1", "localhost", "::1"].includes(cfg.host)) {
    console.error("WARNING: the HTTP transport listens on a non-local address without MCP_HTTP_AUTH_TOKEN. "
      + "Anyone who can reach it acts with the configured Simplifier credentials.");
  }

  const httpServer = http.createServer(async (req, res) => {
    try {
      const { pathname } = new URL(req.url ?? "/", "http://localhost");
      if (pathname === "/healthz") return sendJson(res, 200, { ok: true });
      if (pathname !== "/mcp") return sendJson(res, 404, { error: "not found" });
      if (!isAuthorized(req, cfg.authToken)) {
        res.setHeader("WWW-Authenticate", "Bearer");
        return sendJson(res, 401, { error: "unauthorized" });
      }

      if (!cfg.stateful) {
        if (req.method !== "POST") return rpcError(res, 405, "Method not allowed (stateless mode)");
        const body = await readJson(req);
        const server = new SimplifierMCPServer(client);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on("close", () => {
          void transport.close();
          void server.close();
        });
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }

      const sessionId = req.headers["mcp-session-id"] as string | undefined;
      if (req.method === "POST") {
        const body = await readJson(req);
        let transport = sessionId ? sessions.get(sessionId) : undefined;
        if (!transport) {
          if (sessionId || !isInitializeRequest(body)) return rpcError(res, 400, "Bad Request: no valid session");
          const created: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (id: string) => { sessions.set(id, created); },
          });
          created.onclose = () => {
            if (created.sessionId) sessions.delete(created.sessionId);
          };
          await new SimplifierMCPServer(client).connect(created);
          transport = created;
        }
        await transport.handleRequest(req, res, body);
        return;
      }
      if (req.method === "GET" || req.method === "DELETE") {
        const transport = sessionId ? sessions.get(sessionId) : undefined;
        if (!transport) return sendJson(res, 400, { error: "invalid or missing session id" });
        await transport.handleRequest(req, res);
        return;
      }
      sendJson(res, 405, { error: "method not allowed" });
    } catch (error) {
      console.error("HTTP transport error:", (error as Error).message);
      if (!res.headersSent) sendJson(res, 500, { jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
    }
  });

  await new Promise<void>(resolve => httpServer.listen(cfg.port, cfg.host, resolve));
  console.error(`Simplifier MCP server listening on http://${cfg.host}:${cfg.port}/mcp (${cfg.stateful ? "stateful" : "stateless"})`);
  return httpServer;
}
