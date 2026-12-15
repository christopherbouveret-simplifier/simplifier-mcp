import type { OAuthLoginMethod } from "../config.js";

export interface LoginPageOptions {
  pendingId: string;
  clientName: string;
  redirectHost: string;
  /** Pre-filled instance (SIMPLIFIER_BASE_URL) */
  defaultInstance: string;
  /** Allowed instance patterns; empty = only the default instance (no input field) */
  allowedInstances: string[];
  /** Instance entered by the user (re-shown after an error) */
  instance?: string | undefined;
  methods: OAuthLoginMethod[];
  selected?: OAuthLoginMethod | undefined;
  username?: string | undefined;
  error?: string | undefined;
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

const LABELS: Record<OAuthLoginMethod, string> = {
  apitoken: "Personal access token",
  password: "Username & password",
  token: "Simplifier token",
};

/** Security headers for the login page (no framing, no caching, no external resources). */
export const LOGIN_PAGE_HEADERS: Record<string, string> = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

/**
 * Login page shown during the OAuth authorization flow. The user authenticates against the configured
 * Simplifier instance; the MCP client never sees the credentials.
 * Works without JavaScript: each method is its own form.
 */
export function renderLoginPage(o: LoginPageOptions): string {
  const selected = o.selected && o.methods.includes(o.selected) ? o.selected : o.methods[0]!;
  const chooseInstance = o.allowedInstances.length > 0;
  const instanceField = chooseInstance
    ? `<label>Simplifier instance<input type="text" name="instance" inputmode="url" autocomplete="url" spellcheck="false"
         value="${escapeHtml(o.instance || o.defaultInstance)}" placeholder="https://myinstance.simplifier.io" required></label>
       <p class="hint">Allowed: ${escapeHtml(o.allowedInstances.join(", "))}</p>`
    : "";
  const forms = o.methods.map(method => {
    const fields = method === "apitoken"
      ? `<label>Personal access token<input type="password" name="apitoken" autocomplete="off" required></label>
         <p class="hint">Works for every user type, including single sign-on. Create one in Simplifier under your user profile (API tokens).</p>`
      : method === "password"
        ? `<label>Username<input type="text" name="username" autocomplete="username" value="${escapeHtml(o.username ?? "")}" required></label>
           <label>Password<input type="password" name="password" autocomplete="current-password" required></label>
           <p class="hint">Local Simplifier accounts only. The password is used once to obtain a Simplifier token and is not stored.</p>`
        : `<label>Simplifier token<input type="password" name="token" autocomplete="off" required></label>
           <p class="hint">In the Simplifier UI press Alt+Shift+T and click "Get Token". Expires with your Simplifier session.</p>`;
    return `<details${method === selected ? " open" : ""}>
      <summary>${escapeHtml(LABELS[method])}</summary>
      <form method="post" action="/oauth/login">
        <input type="hidden" name="pending" value="${escapeHtml(o.pendingId)}">
        <input type="hidden" name="method" value="${method}">
        ${instanceField}
        ${fields}
        <button type="submit">Sign in and allow access</button>
      </form>
    </details>`;
  }).join("\n");

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in to Simplifier MCP</title>
<style>
  body { font-family: system-ui, sans-serif; background: #f4f6f8; color: #1d2733; margin: 0; }
  main { max-width: 440px; margin: 6vh auto; background: #fff; border-radius: 10px; padding: 28px 32px; box-shadow: 0 2px 14px rgba(0,0,0,.08); }
  h1 { font-size: 1.3rem; margin: 0 0 8px; }
  .meta { font-size: .9rem; color: #4a5866; margin: 0 0 18px; line-height: 1.45; }
  .meta b { color: #1d2733; }
  details { border: 1px solid #d8dee4; border-radius: 8px; margin: 10px 0; padding: 10px 14px; }
  summary { cursor: pointer; font-weight: 600; }
  label { display: block; margin: 12px 0 4px; font-size: .9rem; }
  input[type=text], input[type=password] { display: block; width: 100%; box-sizing: border-box; padding: 9px 10px; margin-top: 4px; border: 1px solid #b8c2cc; border-radius: 6px; font-size: 1rem; }
  button { margin-top: 14px; width: 100%; padding: 10px; border: 0; border-radius: 6px; background: #0b62d6; color: #fff; font-size: 1rem; cursor: pointer; }
  .hint { font-size: .8rem; color: #5f6c78; margin: 6px 0 0; }
  .error { background: #fdecec; color: #9b1c1c; border-radius: 6px; padding: 10px 12px; margin-bottom: 12px; font-size: .9rem; }
</style></head>
<body><main>
  <h1>Sign in to Simplifier</h1>
  <p class="meta"><b>${escapeHtml(o.clientName)}</b> requests access to ${chooseInstance ? "your Simplifier instance" : `<b>${escapeHtml(o.defaultInstance)}</b>`} with your permissions.
  After sign-in you are redirected to <b>${escapeHtml(o.redirectHost)}</b>.</p>
  ${o.error ? `<div class="error" role="alert">${escapeHtml(o.error)}</div>` : ""}
  ${forms}
</main></body></html>`;
}

export function renderMessagePage(title: string, message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:440px;margin:10vh auto;color:#1d2733}</style></head>
<body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></body></html>`;
}
