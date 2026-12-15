import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/** User-facing validation error (shown on the login page). */
export class InstanceError extends Error {}

export const DEFAULT_ALLOWED_INSTANCES = ["*.simplifier.io", "*.simplifier.cloud"];

/**
 * Normalize user input to an instance origin: adds https://, requires https on the default port,
 * no credentials, path, query or fragment, and a host name (no IP literals).
 */
export function normalizeInstanceUrl(input: string): string {
  let raw = input.trim();
  if (!raw) throw new InstanceError("Please enter the URL of your Simplifier instance.");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new InstanceError("The Simplifier URL is not valid.");
  }
  if (url.protocol !== "https:") throw new InstanceError("The Simplifier URL must use https.");
  if (url.username || url.password) throw new InstanceError("The Simplifier URL must not contain credentials.");
  if (url.port && url.port !== "443") throw new InstanceError("The Simplifier URL must use the default https port.");
  if (url.pathname.replace(/\/+$/, "") !== "" || url.search || url.hash) {
    throw new InstanceError("Enter only the address of the instance, e.g. https://myinstance.simplifier.io");
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (isIP(host.replace(/^\[|\]$/g, ""))) throw new InstanceError("Use the host name of the instance, not an IP address.");
  return `https://${host}`;
}

/** `*.example.io` matches any sub-domain (not example.io itself); other entries match exactly. */
export function hostMatches(host: string, pattern: string): boolean {
  const h = host.toLowerCase();
  const p = pattern.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  if (p.startsWith("*.")) return h.endsWith(p.slice(1)) && h.length > p.length - 1;
  return h === p;
}

export function isAllowedHost(host: string, allowlist: string[]): boolean {
  return allowlist.some(pattern => hostMatches(host, pattern));
}

/** True for loopback, private, link-local, CGNAT, multicast, unspecified and similar non-public addresses. */
export function isPrivateAddress(address: string): boolean {
  const v4mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  const ip = v4mapped ? v4mapped[1]! : address;
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 192 && b === 0)
      || (a === 198 && (b === 18 || b === 19));
  }
  const v6 = ip.toLowerCase();
  return v6 === "::" || v6 === "::1"
    || /^f[cd]/.test(v6) // unique local fc00::/7
    || /^fe[89ab]/.test(v6) // link-local fe80::/10
    || /^ff/.test(v6) // multicast
    || v6.startsWith("64:ff9b:") // NAT64
    || v6.startsWith("2001:db8:");
}

export type Resolver = (host: string) => Promise<string[]>;

const defaultResolver: Resolver = async host => (await lookup(host, { all: true, verbatim: true })).map(r => r.address);

export interface InstanceValidatorOptions {
  /** Always allowed (the configured SIMPLIFIER_BASE_URL) */
  defaultInstance: string;
  allowlist: string[];
  resolve?: Resolver;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Validates a user-chosen instance before any credentials are sent to it:
 * allowlist, public DNS resolution only (no internal targets), and the host must answer like a
 * Simplifier instance (unauthenticated /client/2.0/version, no redirects).
 */
export function createInstanceValidator(options: InstanceValidatorOptions): (input: string) => Promise<string> {
  const defaultOrigin = new URL(options.defaultInstance).origin;
  const resolve = options.resolve ?? defaultResolver;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 8_000;
  const verified = new Map<string, number>();

  return async (input: string): Promise<string> => {
    if (!input.trim()) return defaultOrigin;
    const origin = normalizeInstanceUrl(input);
    if (origin === defaultOrigin) return origin;
    const host = new URL(origin).hostname;
    if (!isAllowedHost(host, options.allowlist)) {
      throw new InstanceError(`This server only accepts these Simplifier instances: ${options.allowlist.join(", ")}.`);
    }
    let addresses: string[];
    try {
      addresses = await resolve(host);
    } catch {
      throw new InstanceError(`The host ${host} could not be found.`);
    }
    if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
      throw new InstanceError(`The host ${host} is not reachable from this server.`);
    }
    const cachedUntil = verified.get(origin);
    if (cachedUntil && cachedUntil > Date.now()) return origin;

    let ok = false;
    try {
      const response = await fetchImpl(`${origin}/client/2.0/version`, {
        redirect: "manual",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      ok = response.ok && typeof ((await response.json()) as { version?: unknown }).version === "string";
    } catch {
      ok = false;
    }
    if (!ok) throw new InstanceError(`${origin} does not respond like a Simplifier instance.`);
    if (verified.size > 500) verified.clear();
    verified.set(origin, Date.now() + 10 * 60_000);
    return origin;
  };
}
