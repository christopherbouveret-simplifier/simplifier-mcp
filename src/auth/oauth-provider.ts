import { createHash, randomBytes } from "node:crypto";
import type { Request, Response } from "express";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidRequestError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthConfig, OAuthLoginMethod } from "../config.js";
import type { SimplifierCredentials } from "../client/simplifier-client.js";
import { LOGIN_PAGE_HEADERS, renderLoginPage, renderMessagePage } from "./login-page.js";

/** Result of a successful login against Simplifier. */
export interface VerifiedLogin {
  credentials: SimplifierCredentials;
  username: string;
  /** Origin of the Simplifier instance the user signed in to */
  instanceUrl: string;
}

/** Validates login input against the Simplifier instance. Throws LoginError on bad credentials. */
export type LoginVerifier = (method: OAuthLoginMethod, input: Record<string, string>) => Promise<VerifiedLogin>;

/** Login failure that is shown to the user on the login page. */
export class LoginError extends Error {}

export interface Grant {
  id: string;
  clientId: string;
  username: string;
  method: OAuthLoginMethod;
  credentials: SimplifierCredentials;
  /** Origin of the Simplifier instance all requests of this grant go to */
  instanceUrl: string;
  scopes: string[];
  resource?: URL | undefined;
  createdAt: number;
}

interface PendingAuthorization {
  client: OAuthClientInformationFull;
  params: AuthorizationParams;
  expiresAt: number;
  attempts: number;
}

interface AuthorizationCode {
  clientId: string;
  codeChallenge: string;
  redirectUri: string;
  resource?: URL | undefined;
  scopes: string[];
  login: VerifiedLogin;
  method: OAuthLoginMethod;
  expiresAt: number;
}

interface TokenEntry {
  grantId: string;
  expiresAt: number;
}

const PENDING_TTL_MS = 10 * 60_000;
const CODE_TTL_MS = 5 * 60_000;
const MAX_LOGIN_ATTEMPTS = 5;
const MAX_CLIENTS = 1000;
const MAX_PENDING = 2000;

const random = (bytes = 32) => randomBytes(bytes).toString("base64url");
const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const now = () => Date.now();

/**
 * Redirect URIs accepted at dynamic client registration:
 * https (web clients), http only for loopback hosts (desktop/CLI clients) and private-use
 * schemes like cursor:// or vscode:// (native apps). Dangerous schemes are rejected.
 */
export function isAllowedRedirectUri(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.hash) return false;
  const scheme = url.protocol.slice(0, -1).toLowerCase();
  if (scheme === "https") return true;
  if (scheme === "http") return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (["javascript", "data", "file", "vbscript", "blob", "about", "ftp", "ws", "wss"].includes(scheme)) return false;
  return /^[a-z][a-z0-9+.-]*$/.test(scheme);
}

/**
 * OAuth 2.1 authorization server for the MCP HTTP transport (all state in memory).
 *
 * - Dynamic client registration, PKCE, token issuing and verification are driven by the SDK's
 *   mcpAuthRouter / requireBearerAuth; this class supplies storage and the login step.
 * - The login page authenticates the user against Simplifier (PAT, username/password or token).
 *   The resulting Simplifier credential is kept server-side in a grant; MCP clients only receive
 *   opaque access/refresh tokens (stored as SHA-256 hashes).
 * - A restart drops all clients and grants; clients then re-register and the user logs in again.
 */
export class SimplifierOAuthProvider implements OAuthServerProvider {
  private readonly clients = new Map<string, OAuthClientInformationFull>();
  private readonly pending = new Map<string, PendingAuthorization>();
  private readonly codes = new Map<string, AuthorizationCode>();
  private readonly grants = new Map<string, Grant>();
  private readonly accessTokens = new Map<string, TokenEntry>();
  private readonly refreshTokens = new Map<string, TokenEntry>();
  private readonly cleanupTimer: NodeJS.Timeout;

  constructor(
    private readonly options: {
      config: OAuthConfig;
      /** Pre-filled instance on the login page (SIMPLIFIER_BASE_URL) */
      defaultInstance: string;
      /** Canonical resource URL of the MCP endpoint (RFC 8707), e.g. https://mcp.example.com/mcp */
      resourceUrl: URL;
      verifyLogin: LoginVerifier;
      /** Checks whether a stored Simplifier credential is still valid (used on refresh). */
      checkCredentials: (credentials: SimplifierCredentials, instanceUrl: string) => Promise<boolean>;
    },
  ) {
    this.cleanupTimer = setInterval(() => this.cleanup(), 60_000);
    this.cleanupTimer.unref();
  }

  close(): void {
    clearInterval(this.cleanupTimer);
  }

  // ---------------------------------------------------------------- clients (DCR)

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (clientId: string) => this.clients.get(clientId),
      registerClient: (client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">) => {
        const full = client as OAuthClientInformationFull;
        const bad = (full.redirect_uris ?? []).filter(uri => !isAllowedRedirectUri(uri));
        if (!full.redirect_uris?.length || bad.length) {
          throw new InvalidClientMetadataError(`Unsupported redirect_uris: ${bad.join(", ") || "(none)"}. Use https, http://localhost or a private-use scheme.`);
        }
        // Grant the supported scopes in addition to the requested ones: the SDK rejects /authorize requests for
        // scopes the client did not register, and many clients request e.g. `openid` without registering it.
        const requested = (full.scope ?? "").split(/\s+/).filter(Boolean);
        full.scope = [...new Set([...requested, ...this.options.config.scopes])].join(" ") || undefined;
        if (this.clients.size >= MAX_CLIENTS) {
          const oldest = this.clients.keys().next().value;
          if (oldest) this.clients.delete(oldest);
        }
        this.clients.set(full.client_id, full);
        return full;
      },
    };
  }

  // ---------------------------------------------------------------- authorization + login

  private checkResource(resource: URL | undefined): void {
    if (resource && resource.href.replace(/\/+$/, "") !== this.options.resourceUrl.href.replace(/\/+$/, "")
      && !this.options.resourceUrl.href.startsWith(resource.href)) {
      throw new InvalidRequestError(`Invalid resource: ${resource.href}`);
    }
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.checkResource(params.resource);
    if (this.pending.size >= MAX_PENDING) this.cleanup();
    const id = random();
    this.pending.set(id, { client, params, expiresAt: now() + PENDING_TTL_MS, attempts: 0 });
    this.sendLoginPage(res, id, client, params);
  }

  private sendLoginPage(res: Response, pendingId: string, client: OAuthClientInformationFull, params: AuthorizationParams,
    extra: { error?: string; selected?: OAuthLoginMethod; username?: string | undefined; instance?: string | undefined } = {}, status = 200): void {
    let redirectHost = params.redirectUri;
    try {
      const url = new URL(params.redirectUri);
      redirectHost = url.host || `${url.protocol}//`;
    } catch { /* keep raw */ }
    res.status(status).set(LOGIN_PAGE_HEADERS).send(renderLoginPage({
      pendingId,
      clientName: client.client_name || "An MCP client",
      redirectHost,
      defaultInstance: this.options.defaultInstance,
      allowedInstances: this.options.config.allowedInstances,
      methods: this.options.config.loginMethods,
      ...extra,
    }));
  }

  /** POST /oauth/login (application/x-www-form-urlencoded) */
  async handleLogin(req: Request, res: Response): Promise<void> {
    const body = (req.body ?? {}) as Record<string, string>;
    const pendingId = String(body.pending ?? "");
    const pending = this.pending.get(pendingId);
    if (!pending || pending.expiresAt < now()) {
      this.pending.delete(pendingId);
      res.status(400).set(LOGIN_PAGE_HEADERS).send(renderMessagePage("Sign-in expired",
        "This sign-in request is no longer valid. Start the connection from your MCP client again."));
      return;
    }
    const method = String(body.method ?? "") as OAuthLoginMethod;
    if (!this.options.config.loginMethods.includes(method)) {
      this.sendLoginPage(res, pendingId, pending.client, pending.params, { error: "This sign-in method is not available." }, 400);
      return;
    }

    let login: VerifiedLogin;
    try {
      login = await this.options.verifyLogin(method, body);
    } catch (error) {
      pending.attempts += 1;
      if (pending.attempts >= MAX_LOGIN_ATTEMPTS) {
        this.pending.delete(pendingId);
        this.redirectWithError(res, pending.params, "access_denied", "Too many failed sign-in attempts");
        return;
      }
      const message = error instanceof LoginError ? error.message : "Sign-in failed. Please try again.";
      if (!(error instanceof LoginError)) console.error("OAuth login error:", (error as Error).message);
      this.sendLoginPage(res, pendingId, pending.client, pending.params,
        { error: message, selected: method, username: method === "password" ? body.username : undefined, instance: body.instance }, 401);
      return;
    }

    this.pending.delete(pendingId);
    const code = random();
    this.codes.set(code, {
      clientId: pending.client.client_id,
      codeChallenge: pending.params.codeChallenge,
      redirectUri: pending.params.redirectUri,
      resource: pending.params.resource,
      scopes: pending.params.scopes ?? [],
      login,
      method,
      expiresAt: now() + CODE_TTL_MS,
    });
    const target = new URL(pending.params.redirectUri);
    target.searchParams.set("code", code);
    if (pending.params.state !== undefined) target.searchParams.set("state", pending.params.state);
    res.redirect(302, target.href);
  }

  private redirectWithError(res: Response, params: AuthorizationParams, error: string, description: string): void {
    const target = new URL(params.redirectUri);
    target.searchParams.set("error", error);
    target.searchParams.set("error_description", description);
    if (params.state !== undefined) target.searchParams.set("state", params.state);
    res.redirect(302, target.href);
  }

  // ---------------------------------------------------------------- tokens

  private validCode(client: OAuthClientInformationFull, code: string): AuthorizationCode {
    const entry = this.codes.get(code);
    if (!entry || entry.expiresAt < now() || entry.clientId !== client.client_id) {
      throw new InvalidGrantError("Invalid or expired authorization code");
    }
    return entry;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    return this.validCode(client, authorizationCode).codeChallenge;
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string, _codeVerifier?: string,
    redirectUri?: string, resource?: URL): Promise<OAuthTokens> {
    const entry = this.validCode(client, authorizationCode);
    this.codes.delete(authorizationCode); // single use
    if (redirectUri !== undefined && redirectUri !== entry.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match the authorization request");
    }
    if (resource && entry.resource && resource.href !== entry.resource.href) {
      throw new InvalidGrantError("resource does not match the authorization request");
    }
    const grant: Grant = {
      id: random(16),
      clientId: client.client_id,
      username: entry.login.username,
      method: entry.method,
      credentials: entry.login.credentials,
      instanceUrl: entry.login.instanceUrl,
      scopes: entry.scopes,
      resource: resource ?? entry.resource ?? this.options.resourceUrl,
      createdAt: now(),
    };
    this.grants.set(grant.id, grant);
    return this.issueTokens(grant);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    const key = hash(refreshToken);
    const entry = this.refreshTokens.get(key);
    const grant = entry ? this.grants.get(entry.grantId) : undefined;
    if (!entry || !grant || entry.expiresAt < now() || grant.clientId !== client.client_id) {
      throw new InvalidGrantError("Invalid or expired refresh token");
    }
    if (scopes?.some(s => !grant.scopes.includes(s))) {
      throw new InvalidGrantError("Requested scopes exceed the original grant");
    }
    this.checkResource(resource);
    this.refreshTokens.delete(key); // rotation
    if (!(await this.options.checkCredentials(grant.credentials, grant.instanceUrl))) {
      this.revokeGrant(grant.id);
      throw new InvalidGrantError("The Simplifier login has expired; please sign in again");
    }
    return this.issueTokens(grant);
  }

  private issueTokens(grant: Grant): OAuthTokens {
    const accessToken = random();
    const refreshToken = random();
    const { accessTokenTtl, refreshTokenTtl } = this.options.config;
    this.accessTokens.set(hash(accessToken), { grantId: grant.id, expiresAt: now() + accessTokenTtl * 1000 });
    this.refreshTokens.set(hash(refreshToken), { grantId: grant.id, expiresAt: now() + refreshTokenTtl * 1000 });
    return {
      access_token: accessToken,
      token_type: "bearer",
      expires_in: accessTokenTtl,
      refresh_token: refreshToken,
      ...(grant.scopes.length ? { scope: grant.scopes.join(" ") } : {}),
    };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const entry = this.accessTokens.get(hash(token));
    const grant = entry ? this.grants.get(entry.grantId) : undefined;
    if (!entry || !grant || entry.expiresAt < now()) {
      throw new InvalidTokenError("Invalid or expired access token");
    }
    return {
      token,
      clientId: grant.clientId,
      scopes: grant.scopes,
      expiresAt: Math.floor(entry.expiresAt / 1000),
      ...(grant.resource ? { resource: grant.resource } : {}),
      extra: { grantId: grant.id, username: grant.username, instanceUrl: grant.instanceUrl },
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const key = hash(request.token);
    const entry = this.accessTokens.get(key) ?? this.refreshTokens.get(key);
    const grant = entry ? this.grants.get(entry.grantId) : undefined;
    if (grant && grant.clientId === client.client_id) this.revokeGrant(grant.id);
  }

  /** Grant (incl. Simplifier credentials) for a verified request. */
  getGrant(grantId: string): Grant | undefined {
    return this.grants.get(grantId);
  }

  private revokeGrant(grantId: string): void {
    this.grants.delete(grantId);
    for (const map of [this.accessTokens, this.refreshTokens]) {
      for (const [key, entry] of map) if (entry.grantId === grantId) map.delete(key);
    }
  }

  /** Remove expired entries; grants without any refresh token are dropped. */
  cleanup(): void {
    const t = now();
    for (const [id, p] of this.pending) if (p.expiresAt < t) this.pending.delete(id);
    for (const [code, c] of this.codes) if (c.expiresAt < t) this.codes.delete(code);
    for (const map of [this.accessTokens, this.refreshTokens]) {
      for (const [key, entry] of map) if (entry.expiresAt < t) map.delete(key);
    }
    const live = new Set([...this.refreshTokens.values(), ...this.accessTokens.values()].map(e => e.grantId));
    for (const id of this.grants.keys()) if (!live.has(id)) this.grants.delete(id);
  }

  /** For tests and status output. */
  stats() {
    return { clients: this.clients.size, pending: this.pending.size, grants: this.grants.size };
  }
}
