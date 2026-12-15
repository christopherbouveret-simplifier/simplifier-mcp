jest.mock("../../src/config", () => ({ config: { simplifierBaseUrl: "https://default.simplifier.io" } }));

import {
  createInstanceValidator,
  hostMatches,
  InstanceError,
  isAllowedHost,
  isPrivateAddress,
  normalizeInstanceUrl,
} from "../../src/auth/instances";
import { createSimplifierLoginVerifier } from "../../src/auth/simplifier-login";
import { LoginError } from "../../src/auth/oauth-provider";

const versionOk = async () => new Response(JSON.stringify({ version: "2611.30" }), { status: 200, headers: { "content-type": "application/json" } });

describe("instance validation", () => {
  it("normalizes instance URLs and rejects unsafe forms", () => {
    expect(normalizeInstanceUrl("demo.simplifier.io")).toBe("https://demo.simplifier.io");
    expect(normalizeInstanceUrl(" https://Demo.Simplifier.io/ ")).toBe("https://demo.simplifier.io");
    expect(normalizeInstanceUrl("https://demo.simplifier.io:443")).toBe("https://demo.simplifier.io");
    for (const bad of ["", "http://demo.simplifier.io", "https://u:p@demo.simplifier.io", "https://demo.simplifier.io:8443",
      "https://demo.simplifier.io/UserInterface", "https://demo.simplifier.io/?x=1", "https://10.0.0.1", "https://[::1]", "ftp://demo.simplifier.io"]) {
      expect(() => normalizeInstanceUrl(bad)).toThrow(InstanceError);
    }
  });

  it("matches the allowlist with wildcards", () => {
    expect(hostMatches("demo.simplifier.io", "*.simplifier.io")).toBe(true);
    expect(hostMatches("a.b.simplifier.io", "*.simplifier.io")).toBe(true);
    expect(hostMatches("simplifier.io", "*.simplifier.io")).toBe(false);
    expect(hostMatches("evilsimplifier.io", "*.simplifier.io")).toBe(false);
    expect(hostMatches("simplifier.io.evil.com", "*.simplifier.io")).toBe(false);
    expect(hostMatches("exact.example.com", "exact.example.com")).toBe(true);
    expect(isAllowedHost("x.simplifier.cloud", ["*.simplifier.io", "*.simplifier.cloud"])).toBe(true);
  });

  it("detects non-public addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "224.0.0.1"]) {
      expect([ip, isPrivateAddress(ip)]).toEqual([ip, true]);
    }
    for (const ip of ["13.81.54.11", "8.8.8.8", "172.32.0.1", "2a01:4f8::1"]) {
      expect([ip, isPrivateAddress(ip)]).toEqual([ip, false]);
    }
  });

  describe("validator", () => {
    const make = (resolve: (h: string) => Promise<string[]>, fetchImpl: any = jest.fn(versionOk)) => ({
      fetchImpl,
      validate: createInstanceValidator({ defaultInstance: "https://default.simplifier.io", allowlist: ["*.simplifier.io"], resolve, fetchImpl }),
    });

    it("returns the default instance for empty input without network access", async () => {
      const { validate, fetchImpl } = make(async () => { throw new Error("no dns"); });
      await expect(validate("")).resolves.toBe("https://default.simplifier.io");
      await expect(validate("default.simplifier.io")).resolves.toBe("https://default.simplifier.io");
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("accepts an allowed, public Simplifier instance and caches the check", async () => {
      const { validate, fetchImpl } = make(async () => ["13.81.54.11"]);
      await expect(validate("https://other.simplifier.io")).resolves.toBe("https://other.simplifier.io");
      await validate("other.simplifier.io");
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(fetchImpl).toHaveBeenCalledWith("https://other.simplifier.io/client/2.0/version", expect.objectContaining({ redirect: "manual" }));
    });

    it("rejects hosts outside the allowlist before any lookup", async () => {
      const resolve = jest.fn(async () => ["13.81.54.11"]);
      const { validate, fetchImpl } = make(resolve);
      await expect(validate("https://evil.example.com")).rejects.toThrow(/only accepts/);
      expect(resolve).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("rejects allowed names that resolve to internal addresses", async () => {
      const { validate, fetchImpl } = make(async () => ["13.81.54.11", "10.0.0.5"]);
      await expect(validate("https://internal.simplifier.io")).rejects.toThrow(/not reachable/);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("rejects unknown hosts and hosts that are not Simplifier", async () => {
      await expect(make(async () => { throw new Error("ENOTFOUND"); }).validate("nope.simplifier.io")).rejects.toThrow(/could not be found/);
      const notSf = jest.fn(async () => new Response("<html>", { status: 200, headers: { "content-type": "text/html" } }));
      await expect(make(async () => ["13.81.54.11"], notSf).validate("web.simplifier.io")).rejects.toThrow(/does not respond like a Simplifier instance/);
      const redirect = jest.fn(async () => new Response(null, { status: 302, headers: { location: "https://elsewhere" } }));
      await expect(make(async () => ["13.81.54.11"], redirect).validate("redir.simplifier.io")).rejects.toThrow(/does not respond/);
    });
  });

  it("login verifier turns instance errors into login errors and does not contact rejected instances", async () => {
    const fetchSpy = jest.spyOn(global, "fetch");
    const verify = createSimplifierLoginVerifier(async (input) => {
      if (input.includes("evil")) throw new InstanceError("This server only accepts these Simplifier instances: *.simplifier.io.");
      return "https://ok.simplifier.io";
    });
    await expect(verify("apitoken", { instance: "https://evil.example.com", apitoken: "pat" })).rejects.toBeInstanceOf(LoginError);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
