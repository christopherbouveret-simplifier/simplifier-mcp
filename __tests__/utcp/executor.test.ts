import fs from "node:fs";
import os from "node:os";
import path from "node:path";

jest.mock("../../src/utcp/package-path", () => ({ packageRoot: () => process.cwd() }));
jest.mock("../../src/config", () => ({ config: {}, configSecrets: () => [] }));

import { validateManual, type UtcpManual, type UtcpTool } from "../../src/utcp/manifest";
import {
  describeRequest,
  executeUtcpTool,
  formatResult,
  prepareRequest,
  UtcpHttpError,
} from "../../src/utcp/executor";
import { bundledManual, jsonResponse, utcpConfig } from "./helpers";

const BASE = "https://sf.test";

describe("UTCP executor", () => {
  let manual: UtcpManual;
  const tool = (name: string): UtcpTool => {
    const found = manual.tools.find(t => t.name === name);
    if (!found) throw new Error(`missing tool ${name}`);
    return found;
  };

  beforeAll(() => {
    manual = validateManual(bundledManual());
  });

  it("builds a request for every manifest tool from its required inputs", async () => {
    const failures: string[] = [];
    const cfg = utcpConfig();
    for (const t of manual.tools) {
      const args: Record<string, unknown> = {};
      for (const name of t.inputs.required ?? []) {
        const schema = t.inputs.properties?.[name] ?? {};
        if (schema.format === "binary") continue;
        args[name] = schema.type === "integer" || schema.type === "number" ? 1
          : schema.type === "boolean" ? true
          : schema.type === "array" ? []
          : schema.type === "object" ? {} : "x";
      }
      try {
        const request = await prepareRequest(t, args, BASE, manual, cfg);
        if (!request.url.startsWith(BASE)) failures.push(`${t.name}: wrong host ${request.url}`);
        if (/\{[^}]*\}/.test(decodeURIComponent(request.url.split("?")[0] ?? ""))) failures.push(`${t.name}: unfilled placeholder`);
      } catch (error) {
        failures.push(`${t.name}: ${(error as Error).message}`);
      }
    }
    expect(failures).toEqual([]);
    expect(manual.tools.length).toBeGreaterThan(200);
  });

  it("fills path parameters and sends remaining GET arguments as query", async () => {
    const request = await prepareRequest(tool("connector_get"), { name: "My Conn", withEndpointConfigurations: true }, BASE, manual, utcpConfig());
    expect(request.method).toBe("GET");
    expect(request.url).toBe(`${BASE}/UserInterface/api/connectors/My%20Conn?withEndpointConfigurations=true`);
    expect(request.body).toBeUndefined();
  });

  it("uses documented defaults for optional path parameters", async () => {
    const request = await prepareRequest(tool("application_log_list"), { logLevel: 3 }, BASE, manual, utcpConfig());
    expect(request.url).toBe(`${BASE}/UserInterface/api/logging/list/page/0/pagesize/25?logLevel=3`);
  });

  it("maps query_parameters templates and drops missing ones", async () => {
    const request = await prepareRequest(tool("odata_proxy_query"), { connectorName: "c", entitySet: "E", $top: 5 }, BASE, manual, utcpConfig());
    expect(request.url).toBe(`${BASE}/client/2.0/odataproxy/c/E?%24top=5`);
  });

  it("sends a declared body_field as JSON body", async () => {
    const request = await prepareRequest(tool("application_update"), { appName: "App", body: { displayName: "X" } }, BASE, manual, utcpConfig());
    expect(request.method).toBe("PUT");
    expect(request.url).toBe(`${BASE}/UserInterface/api/application/App`);
    expect(JSON.parse(request.body as string)).toEqual({ displayName: "X" });
    expect(request.headers["Content-Type"]).toBe("application/json");
  });

  it("builds the JSON body from remaining arguments when there is no body_field", async () => {
    const request = await prepareRequest(tool("business_agent_create"), { technicalName: "a", name: "A" }, BASE, manual, utcpConfig());
    expect(JSON.parse(request.body as string)).toEqual({ technicalName: "a", name: "A" });
    expect(request.url).toBe(`${BASE}/UserInterface/api/business-agent`);
  });

  it("fills body templates and header templates", async () => {
    const gen = await prepareRequest(tool("gen_token"), { user: "u", pass: "p" }, BASE, manual, utcpConfig());
    expect(JSON.parse(gen.body as string)).toEqual({ user: "u", pass: "p" });

    const call = await prepareRequest(tool("execute_connector_call"), { connector: "C", call: "c", simplifierApiKey: "k", body: {} }, BASE, manual, utcpConfig());
    expect(call.headers.SimplifierApiKey).toBe("k");
    expect(call.url).toBe(`${BASE}/client/2.0/connector/C/c`);
  });

  it("drops inline query placeholders without value", async () => {
    const request = await prepareRequest(tool("connector_wizard_generate"), { connectorName: "C", simplifierToken: "t" }, BASE, manual, utcpConfig());
    expect(request.url).toBe(`${BASE}/UserInterface/api/connectorCallWizard/C`);
    expect(request.headers.simplifiertoken).toBe("t");
  });

  it("rejects upload files outside the allowed roots", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "utcp-"));
    const file = path.join(dir, "x.zip");
    fs.writeFileSync(file, "zip");
    await expect(prepareRequest(tool("file_upload_chunk"), { filePath: file }, BASE, manual, utcpConfig({ fileRoots: [process.cwd()] })))
      .rejects.toThrow(/outside the allowed SIMPLIFIER_FILE_ROOTS/);
    const ok = await prepareRequest(tool("file_upload_chunk"), { filePath: file }, BASE, manual, utcpConfig({ fileRoots: [dir] }));
    expect(ok.body).toBeInstanceOf(FormData);
    const form = ok.body as FormData;
    expect(form.get("dataSize")).toBe("3");
    expect(form.get("count")).toBe("1");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("masks credentials in request previews", async () => {
    const request = await prepareRequest(tool("user_delete"), { userId: 1 }, BASE, manual, utcpConfig());
    request.headers.ApiToken = "secret-token";
    const preview = describeRequest(request, ["secret-token"]);
    expect(preview).not.toContain("secret-token");
    expect(preview).toContain('"method": "DELETE"');
  });

  describe("executeUtcpTool", () => {
    const client = (response: Response, mode = "apiToken") => ({
      getBaseUrl: () => BASE,
      getAuthMode: () => mode,
      rawRequest: jest.fn().mockResolvedValue(response),
    });

    it("returns parsed JSON", async () => {
      const c = client(jsonResponse({ msg: "pong" }));
      const result = await executeUtcpTool(tool("ping"), {}, c as any, manual, utcpConfig(), "track");
      expect(result.data).toEqual({ msg: "pong" });
      expect(c.rawRequest).toHaveBeenCalledWith(`${BASE}/client/2.0/ping`, expect.objectContaining({ method: "GET" }), "track");
    });

    it("saves binary responses to the download directory", async () => {
      const response = new Response(new Uint8Array([80, 75, 3, 4]), {
        status: 200,
        headers: { "content-type": "application/zip", "content-disposition": 'attachment; filename="app.zip"' },
      });
      const cfg = utcpConfig();
      const result = await executeUtcpTool(tool("download_app"), { appName: "A" }, client(response) as any, manual, cfg);
      const data = result.data as { savedTo: string; bytes: number };
      expect(data.bytes).toBe(4);
      expect(data.savedTo).toMatch(/download_app_app\.zip$/);
      expect(fs.readFileSync(data.savedTo)).toEqual(Buffer.from([80, 75, 3, 4]));
      fs.rmSync(data.savedTo);
    });

    it("throws UtcpHttpError with the response body on errors", async () => {
      const promise = executeUtcpTool(tool("connector_get"), { name: "x" }, client(jsonResponse({ message: "not found" }, 404)) as any, manual, utcpConfig());
      await expect(promise).rejects.toBeInstanceOf(UtcpHttpError);
      await expect(executeUtcpTool(tool("connector_get"), { name: "x" }, client(jsonResponse({ message: "not found" }, 404)) as any, manual, utcpConfig()))
        .rejects.toThrow(/HTTP 404.*not found/);
    });

    it("does not follow redirects", async () => {
      const response = new Response(null, { status: 302, headers: { location: "https://evil.test/" } });
      await expect(executeUtcpTool(tool("ping"), {}, client(response) as any, manual, utcpConfig())).rejects.toThrow(/not followed/);
    });

    it("refuses api_token_create with a personal access token", async () => {
      const c = client(jsonResponse({}));
      await expect(executeUtcpTool(tool("api_token_create"), { name: "n", permissions: [], expiresAt: "2030-01-01" }, c as any, manual, utcpConfig()))
        .rejects.toThrow(/cannot be called with a personal access token/);
      expect(c.rawRequest).not.toHaveBeenCalled();
    });
  });

  describe("fileAccess inline (HTTP deployments)", () => {
    const inline = (overrides = {}) => utcpConfig({ fileAccess: "inline", ...overrides });
    const content = Buffer.from("PK\u0003\u0004zip-bytes");

    it("uploads file content passed as base64 and never reads the server disk", async () => {
      const request = await prepareRequest(tool("file_upload_chunk"),
        { file: { fileName: "../../etc/transport.zip", contentBase64: content.toString("base64") } }, BASE, manual, inline());
      const form = request.body as FormData;
      const data = form.get("data") as File;
      expect(Buffer.from(await data.arrayBuffer())).toEqual(content);
      expect(data.name).toBe("transport.zip");
      expect(form.get("dataSize")).toBe(String(content.length));
      expect(form.get("file")).toBeNull();
      expect(String(request.bodyPreview)).toContain("transport.zip");

      const agent = await prepareRequest(tool("business_agent_knowledge_file_upload"),
        { id: "a1", file: { fileName: "kb.pdf", contentBase64: content.toString("base64") } }, BASE, manual, inline());
      expect(((agent.body as FormData).get("file") as File).name).toBe("kb.pdf");
    });

    it("rejects local paths, invalid content and oversized uploads", async () => {
      await expect(prepareRequest(tool("file_upload_chunk"), { filePath: "/etc/passwd" }, BASE, manual, inline()))
        .rejects.toThrow(/local file paths are disabled/);
      await expect(prepareRequest(tool("business_agent_knowledge_file_upload"), { id: "a1", file: "/app/package.json" }, BASE, manual, inline()))
        .rejects.toThrow(/local file paths are disabled/);
      await expect(prepareRequest(tool("file_upload_chunk"), { file: { fileName: "x", contentBase64: "%%%" } }, BASE, manual, inline()))
        .rejects.toThrow(/not valid base64/);
      await expect(prepareRequest(tool("file_upload_chunk"), { file: { fileName: "x", contentBase64: Buffer.alloc(2000).toString("base64") } }, BASE, manual, inline({ maxUploadBytes: 1000 })))
        .rejects.toThrow(/exceeds the upload limit/);
    });

    it("returns downloads inline without writing to disk and enforces the inline limit", async () => {
      const dir = path.join(os.tmpdir(), `utcp-inline-${Date.now()}`);
      const zip = () => new Response(new Uint8Array([80, 75, 3, 4]), { status: 200, headers: { "content-type": "application/zip", "content-disposition": 'attachment; filename="app.zip"' } });
      const c = { getBaseUrl: () => BASE, getAuthMode: () => "apiToken", rawRequest: jest.fn().mockResolvedValue(zip()) };
      const result = await executeUtcpTool(tool("download_app"), { appName: "A" }, c as any, manual, inline({ downloadDir: dir }));
      expect(result.file?.fileName).toBe("app.zip");
      expect(result.file?.data).toEqual(Buffer.from([80, 75, 3, 4]));
      expect((result.data as any).savedTo).toBeUndefined();
      expect(fs.existsSync(dir)).toBe(false);

      c.rawRequest.mockResolvedValue(zip());
      await expect(executeUtcpTool(tool("download_app"), { appName: "A" }, c as any, manual, inline({ maxInlineDownloadBytes: 2 })))
        .rejects.toThrow(/above the inline limit/);
    });

    it("truncates without saving a copy", async () => {
      const dir = path.join(os.tmpdir(), `utcp-inline-trunc-${Date.now()}`);
      const out = await formatResult(tool("user_list"), { status: 200, contentType: "application/json", data: { pad: "x".repeat(500) } }, inline({ maxResponseBytes: 50, downloadDir: dir }), []);
      expect(out).toContain("Narrow the request");
      expect(fs.existsSync(dir)).toBe(false);
    });
  });

  it("truncates large results and redacts secrets", async () => {
    const cfg = utcpConfig({ maxResponseBytes: 50 });
    const text = await formatResult(tool("user_list"), { status: 200, contentType: "application/json", data: { token: "secret-value", pad: "x".repeat(200) } }, cfg, ["secret-value"]);
    expect(text).not.toContain("secret-value");
    expect(text).toContain("[TRUNCATED");
    const saved = /saved to (.+)\]$/.exec(text)?.[1];
    if (saved) fs.rmSync(saved);
  });
});
