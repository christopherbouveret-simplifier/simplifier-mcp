jest.mock("../../src/config", () => ({ config: {} }));

import { createHash } from "node:crypto";
import {
  isAllowedRedirectUri,
  LoginError,
  SimplifierOAuthProvider,
  type LoginVerifier,
} from "../../src/auth/oauth-provider";
import { escapeHtml, renderLoginPage } from "../../src/auth/login-page";

class FakeResponse {
  statusCode = 200;
  headers: Record<string, string> = {};
  body = "";
  location?: string;
  status(code: number) { this.statusCode = code; return this; }
  set(headers: Record<string, string>) { Object.assign(this.headers, headers); return this; }
  send(body: string) { this.body = body; return this; }
  redirect(code: number, url: string) { this.statusCode = code; this.location = url; return this; }
}

const RESOURCE = new URL("https://mcp.test/mcp");
const verifier = "a".repeat(64);
const challenge = createHash("sha256").update(verifier).digest("base64url");

function setup(overrides: { verifyLogin?: LoginVerifier; checkCredentials?: (c: any, instance: string) => Promise<boolean>; ttl?: number; allowed?: string[] } = {}) {
  const verifyLogin: LoginVerifier = overrides.verifyLogin ?? (async (method, input) => {
    if (method === "apitoken" && input.apitoken === "good-pat") {
      return { credentials: { kind: "apiToken", apiToken: "good-pat" }, username: "alice", instanceUrl: input.instance || "https://sf.test" };
    }
    throw new LoginError("The personal access token was rejected.");
  });
  const provider = new SimplifierOAuthProvider({
    config: { accessTokenTtl: overrides.ttl ?? 3600, refreshTokenTtl: 86400, loginMethods: ["apitoken", "password", "token"], allowedInstances: overrides.allowed ?? ["*.simplifier.io"], scopes: ["openid", "offline_access", "mcp"] },
    defaultInstance: "https://sf.test",
    resourceUrl: RESOURCE,
    verifyLogin,
    checkCredentials: overrides.checkCredentials ?? (async () => true),
  });
  return provider;
}

async function register(provider: SimplifierOAuthProvider, redirect = "http://localhost:3333/callback") {
  return provider.clientsStore.registerClient!({
    client_id: "client-1",
    client_id_issued_at: 0,
    redirect_uris: [redirect],
    client_name: "Test <Client>",
    token_endpoint_auth_method: "none",
  } as any);
}

/** Runs authorize + login and returns the authorization code. */
async function authorizeAndLogin(provider: SimplifierOAuthProvider, client: any, body: Record<string, string> = { method: "apitoken", apitoken: "good-pat" }) {
  const page = new FakeResponse();
  await provider.authorize(client, { codeChallenge: challenge, redirectUri: client.redirect_uris[0], state: "xyz", resource: RESOURCE }, page as any);
  const pending = /name="pending" value="([^"]+)"/.exec(page.body)![1]!;
  const res = new FakeResponse();
  await provider.handleLogin({ body: { pending, ...body } } as any, res as any);
  return { page, res, pending };
}

describe("SimplifierOAuthProvider", () => {
  let provider: SimplifierOAuthProvider;
  afterEach(() => provider?.close());

  it("accepts only safe redirect URIs at registration", async () => {
    provider = setup();
    expect(isAllowedRedirectUri("https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(isAllowedRedirectUri("http://localhost:1234/cb")).toBe(true);
    expect(isAllowedRedirectUri("http://127.0.0.1:1234/cb")).toBe(true);
    expect(isAllowedRedirectUri("cursor://anysphere.cursor-retrieval/oauth/callback")).toBe(true);
    expect(isAllowedRedirectUri("http://evil.test/cb")).toBe(false);
    expect(isAllowedRedirectUri("javascript:alert(1)")).toBe(false);
    expect(isAllowedRedirectUri("data:text/html,x")).toBe(false);
    expect(isAllowedRedirectUri("https://x.test/cb#frag")).toBe(false);
    await expect(Promise.resolve().then(() => register(provider, "http://evil.test/cb"))).rejects.toThrow(/Unsupported redirect_uris/);
  });

  it("grants the supported scopes at registration in addition to the requested ones", async () => {
    provider = setup();
    const plain = await register(provider);
    expect(plain.scope).toBe("openid offline_access mcp");
    const custom = await provider.clientsStore.registerClient!({ client_id: "c2", redirect_uris: ["https://x.test/cb"], scope: "custom openid" } as any);
    expect(custom.scope).toBe("custom openid offline_access mcp");
  });

  it("renders an escaped login page with all methods and security headers", async () => {
    provider = setup();
    const client = await register(provider);
    const { page } = await authorizeAndLogin(provider, client, { method: "apitoken", apitoken: "bad" });
    expect(page.headers["X-Frame-Options"]).toBe("DENY");
    expect(page.headers["Cache-Control"]).toBe("no-store");
    expect(page.body).toContain("Test &lt;Client&gt;");
    expect(page.body).not.toContain("Test <Client>");
    expect(page.body).toContain("localhost:3333");
    expect(page.body).toContain("Personal access token");
    expect(page.body).toContain("Username &amp; password");
    expect(page.body).toContain("Simplifier token");
  });

  it("shows login errors and redirects with access_denied after too many attempts", async () => {
    provider = setup();
    const client = await register(provider);
    const { res, pending } = await authorizeAndLogin(provider, client, { method: "apitoken", apitoken: "bad" });
    expect(res.statusCode).toBe(401);
    expect(res.body).toContain("was rejected");
    let last = res;
    for (let i = 0; i < 4; i++) {
      last = new FakeResponse();
      await provider.handleLogin({ body: { pending, method: "apitoken", apitoken: "bad" } } as any, last as any);
    }
    expect(last.statusCode).toBe(302);
    expect(last.location).toMatch(/^http:\/\/localhost:3333\/callback\?error=access_denied/);
    expect(last.location).toContain("state=xyz");
  });

  it("rejects unknown or expired login requests", async () => {
    provider = setup();
    const res = new FakeResponse();
    await provider.handleLogin({ body: { pending: "nope", method: "apitoken", apitoken: "good-pat" } } as any, res as any);
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain("expired");
  });

  it("runs the full code flow: login, code exchange, token verification", async () => {
    provider = setup();
    const client = await register(provider);
    const { res } = await authorizeAndLogin(provider, client);
    expect(res.statusCode).toBe(302);
    const redirect = new URL(res.location!);
    expect(redirect.searchParams.get("state")).toBe("xyz");
    const code = redirect.searchParams.get("code")!;

    expect(await provider.challengeForAuthorizationCode(client, code)).toBe(challenge);
    const tokens = await provider.exchangeAuthorizationCode(client, code, verifier, "http://localhost:3333/callback", RESOURCE);
    expect(tokens.token_type).toBe("bearer");
    expect(tokens.refresh_token).toBeDefined();

    // codes are single use
    await expect(provider.exchangeAuthorizationCode(client, code, verifier)).rejects.toThrow(/Invalid or expired authorization code/);

    const info = await provider.verifyAccessToken(tokens.access_token);
    expect(info.clientId).toBe(client.client_id);
    expect(info.resource?.href).toBe(RESOURCE.href);
    const grant = provider.getGrant(info.extra!.grantId as string)!;
    expect(grant.username).toBe("alice");
    expect(grant.credentials).toEqual({ kind: "apiToken", apiToken: "good-pat" });

    await expect(provider.verifyAccessToken("nope")).rejects.toThrow(/Invalid or expired access token/);
  });

  it("checks redirect_uri and client on code exchange", async () => {
    provider = setup();
    const client = await register(provider);
    const other = await provider.clientsStore.registerClient!({ client_id: "client-2", redirect_uris: ["https://x.test/cb"] } as any);
    const code = new URL((await authorizeAndLogin(provider, client)).res.location!).searchParams.get("code")!;
    await expect(provider.exchangeAuthorizationCode(other, code)).rejects.toThrow(/Invalid or expired/);
    await expect(provider.exchangeAuthorizationCode(client, code, verifier, "http://localhost:9999/other")).rejects.toThrow(/redirect_uri/);
  });

  it("rejects authorization for a foreign resource", async () => {
    provider = setup();
    const client = await register(provider);
    await expect(provider.authorize(client as any, { codeChallenge: challenge, redirectUri: "http://localhost:3333/callback", resource: new URL("https://other.test/mcp") }, new FakeResponse() as any))
      .rejects.toThrow(/Invalid resource/);
  });

  it("rotates refresh tokens and logs out when Simplifier rejects the stored credential", async () => {
    let valid = true;
    provider = setup({ checkCredentials: async () => valid });
    const client = await register(provider);
    const code = new URL((await authorizeAndLogin(provider, client)).res.location!).searchParams.get("code")!;
    const first = await provider.exchangeAuthorizationCode(client, code, verifier);

    const second = await provider.exchangeRefreshToken(client, first.refresh_token!);
    expect(second.access_token).not.toBe(first.access_token);
    await expect(provider.exchangeRefreshToken(client, first.refresh_token!)).rejects.toThrow(/Invalid or expired refresh token/);

    valid = false;
    await expect(provider.exchangeRefreshToken(client, second.refresh_token!)).rejects.toThrow(/sign in again/);
    await expect(provider.verifyAccessToken(second.access_token)).rejects.toThrow();
  });

  it("revokes all tokens of a grant", async () => {
    provider = setup();
    const client = await register(provider);
    const code = new URL((await authorizeAndLogin(provider, client)).res.location!).searchParams.get("code")!;
    const tokens = await provider.exchangeAuthorizationCode(client, code, verifier);
    await provider.revokeToken(client, { token: tokens.refresh_token! });
    await expect(provider.verifyAccessToken(tokens.access_token)).rejects.toThrow();
    expect(provider.stats().grants).toBe(0);
  });

  it("expires access tokens", async () => {
    provider = setup({ ttl: -1 });
    const client = await register(provider);
    const code = new URL((await authorizeAndLogin(provider, client)).res.location!).searchParams.get("code")!;
    const tokens = await provider.exchangeAuthorizationCode(client, code, verifier);
    await expect(provider.verifyAccessToken(tokens.access_token)).rejects.toThrow(/expired/);
  });

  it("offers an instance field pre-filled with the default and keeps the entered instance after errors", async () => {
    provider = setup();
    const client = await register(provider);
    const { page, res } = await authorizeAndLogin(provider, client, { method: "apitoken", apitoken: "bad", instance: "https://other.simplifier.io" });
    expect(page.body).toContain('name="instance"');
    expect(page.body).toContain('value="https://sf.test"');
    expect(page.body).toContain("Allowed: *.simplifier.io");
    expect(res.body).toContain('value="https://other.simplifier.io"');
  });

  it("binds the grant to the chosen instance and re-checks credentials there on refresh", async () => {
    const checked: string[] = [];
    provider = setup({ checkCredentials: async (_c, instance) => { checked.push(instance); return true; } });
    const client = await register(provider);
    const { res } = await authorizeAndLogin(provider, client, { method: "apitoken", apitoken: "good-pat", instance: "https://other.simplifier.io" });
    const code = new URL(res.location!).searchParams.get("code")!;
    const tokens = await provider.exchangeAuthorizationCode(client, code, verifier);
    const info = await provider.verifyAccessToken(tokens.access_token);
    expect(info.extra!.instanceUrl).toBe("https://other.simplifier.io");
    expect(provider.getGrant(info.extra!.grantId as string)!.instanceUrl).toBe("https://other.simplifier.io");
    await provider.exchangeRefreshToken(client, tokens.refresh_token!);
    expect(checked).toEqual(["https://other.simplifier.io"]);
  });

  it("only offers configured login methods", () => {
    const html = renderLoginPage({ pendingId: "p", clientName: "c", redirectHost: "h", defaultInstance: "https://sf.test", allowedInstances: [], methods: ["apitoken"] });
    expect(html).toContain('name="apitoken"');
    expect(html).not.toContain('name="password"');
    expect(html).not.toContain('name="instance"');
    expect(html).toContain("<b>https://sf.test</b>");
    expect(escapeHtml(`<a href="x">'&`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;");
  });
});
