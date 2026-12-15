import { SimplifierClient, type SimplifierCredentials } from "../client/simplifier-client.js";
import type { OAuthLoginMethod } from "../config.js";
import { InstanceError } from "./instances.js";
import { LoginError, type LoginVerifier, type VerifiedLogin } from "./oauth-provider.js";

const TIMEOUT_MS = 15_000;

/** Returns the username for the credentials, undefined if the instance rejects them. */
export async function currentUsername(credentials: SimplifierCredentials, instanceUrl: string): Promise<string | undefined> {
  const response = await new SimplifierClient(credentials, instanceUrl).rawRequest("/client/2.0/current-user/username", {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status === 401 || response.status === 403) return undefined;
  if (!response.ok) throw new Error(`Simplifier returned HTTP ${response.status} while checking the login`);
  const body = await response.json() as { username?: string };
  return body.username ?? "unknown";
}

/** Exchange username/password for a SimplifierToken (local accounts only); the password is not kept. */
async function genToken(instanceUrl: string, user: string, pass: string): Promise<string> {
  const response = await fetch(`${instanceUrl}/genToken/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ user, pass }),
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status === 401 || response.status === 403) throw new LoginError("Username or password is incorrect.");
  if (!response.ok) throw new Error(`Simplifier returned HTTP ${response.status} for genToken`);
  const body = await response.json() as { result?: string; success?: boolean; message?: string };
  if (!body.result) throw new LoginError(body.message || "Username or password is incorrect.");
  return body.result;
}

/**
 * Validates login input from the OAuth login page.
 * @param resolveInstance validates the user-chosen instance (allowlist, DNS, Simplifier check) and returns its origin;
 *        an empty input means the default instance
 */
export function createSimplifierLoginVerifier(resolveInstance: (input: string) => Promise<string>): LoginVerifier {
  return async (method: OAuthLoginMethod, input: Record<string, string>): Promise<VerifiedLogin> => {
    let instanceUrl: string;
    try {
      instanceUrl = await resolveInstance(input.instance ?? "");
    } catch (error) {
      if (error instanceof InstanceError) throw new LoginError(error.message);
      throw error;
    }

    let credentials: SimplifierCredentials;
    if (method === "apitoken") {
      const apiToken = (input.apitoken ?? "").trim();
      if (!apiToken) throw new LoginError("Please enter a personal access token.");
      credentials = { kind: "apiToken", apiToken };
    } else if (method === "token") {
      const simplifierToken = (input.token ?? "").trim();
      if (!simplifierToken) throw new LoginError("Please enter a Simplifier token.");
      credentials = { kind: "simplifierToken", simplifierToken };
    } else {
      const username = (input.username ?? "").trim();
      const password = input.password ?? "";
      if (!username || !password) throw new LoginError("Please enter username and password.");
      credentials = { kind: "simplifierToken", simplifierToken: await genToken(instanceUrl, username, password) };
    }
    const username = await currentUsername(credentials, instanceUrl);
    if (!username) {
      throw new LoginError(method === "apitoken"
        ? `The personal access token was rejected by ${instanceUrl} (invalid, expired or revoked).`
        : method === "token"
          ? `The Simplifier token was rejected by ${instanceUrl} (invalid or expired).`
          : `${instanceUrl} rejected the login.`);
    }
    return { credentials, username, instanceUrl };
  };
}

/** Used on token refresh: is the stored Simplifier credential still accepted by its instance? */
export async function credentialsStillValid(credentials: SimplifierCredentials, instanceUrl: string): Promise<boolean> {
  try {
    return (await currentUsername(credentials, instanceUrl)) !== undefined;
  } catch {
    return true; // transient error: don't log the user out
  }
}
