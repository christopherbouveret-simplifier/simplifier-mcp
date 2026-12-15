import fs from "node:fs";
import path from "node:path";

jest.mock("../../src/utcp/package-path", () => ({ packageRoot: () => process.cwd() }));
jest.mock("../../src/config", () => ({
  config: {},
  configSecrets: (cfg: any) => [cfg.apiToken].filter(Boolean),
}));

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { NATIVE_EQUIVALENTS } from "../../src/utcp/duplicates";
import { checkGuard, isWriteTool } from "../../src/utcp/guard";
import { filterTools, searchTools, validateManual, type UtcpManual } from "../../src/utcp/manifest";
import { jsonSchemaToZodShape } from "../../src/utcp/schema";
import { categoryToolName, endpointToolNames, META_TOOL_NAMES, registerUtcpTools, setUtcpState, utcpStateForInstance } from "../../src/utcp/tools";
import { CATEGORIES, categoryOf, FALLBACK_CATEGORY } from "../../src/utcp/categories";
import { bundledManual, fullConfig, jsonResponse, utcpConfig } from "./helpers";
import { z } from "zod";

function nativeToolNames(): Set<string> {
  const dir = path.join(process.cwd(), "src", "tools");
  const names = new Set<string>();
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith(".ts"))) {
    const source = fs.readFileSync(path.join(dir, file), "utf8");
    for (const match of source.matchAll(/toolName\w*\s*=\s*"([^"]+)"/g)) names.add(match[1]!);
    for (const match of source.matchAll(/server\.tool\(\s*"([^"]+)"/g)) names.add(match[1]!);
  }
  return names;
}

describe("UTCP layer", () => {
  let manual: UtcpManual;
  let server: { tool: jest.Mock };
  let client: { getBaseUrl: () => string; getAuthMode: () => string; rawRequest: jest.Mock };

  const handler = (name: string) => {
    const call = server.tool.mock.calls.find(c => c[0] === name);
    if (!call) throw new Error(`tool ${name} not registered`);
    return call[call.length - 1] as (args: any) => Promise<any>;
  };
  const register = (cfgOverrides = {}) => {
    const cfg = fullConfig(cfgOverrides);
    setUtcpState({ manual, tools: new Map(filterTools(manual.tools, cfg.utcp).map(t => [t.name, t])) });
    registerUtcpTools(server as unknown as McpServer, client as any, cfg);
    return cfg;
  };

  beforeAll(() => {
    manual = validateManual(bundledManual());
  });

  beforeEach(() => {
    server = { tool: jest.fn() };
    client = { getBaseUrl: () => "https://sf.test", getAuthMode: () => "apiToken", rawRequest: jest.fn() };
  });

  afterEach(() => setUtcpState(undefined));

  describe("native equivalents", () => {
    it("only references existing manifest tools and existing native tools", () => {
      const manifestNames = new Set(manual.tools.map(t => t.name));
      const native = nativeToolNames();
      for (const [manifestName, nativeName] of Object.entries(NATIVE_EQUIVALENTS)) {
        expect([manifestName, manifestNames.has(manifestName)]).toEqual([manifestName, true]);
        expect([nativeName, native.has(nativeName)]).toEqual([nativeName, true]);
      }
    });
  });

  describe("registration", () => {
    it("registers nothing in mode off or without manifest", () => {
      registerUtcpTools(server as any, client as any, fullConfig({ mode: "off" }));
      registerUtcpTools(server as any, client as any, fullConfig({ mode: "meta" }));
      expect(server.tool).not.toHaveBeenCalled();
    });

    it("registers four meta tools in mode meta", () => {
      register({ mode: "meta" });
      expect(server.tool.mock.calls.map(c => c[0])).toEqual([...META_TOOL_NAMES]);
    });

    it("registers one tool per manifest entry in mode all, skipping native duplicates", () => {
      register({ mode: "all" });
      const names = server.tool.mock.calls.map(c => c[0]);
      const expected = manual.tools.filter(t => !NATIVE_EQUIVALENTS[t.name]).length + META_TOOL_NAMES.length;
      expect(names).toHaveLength(expected);
      expect(new Set(names).size).toBe(names.length);
      expect(names).toContain("utcp-users-list");
      expect(names).toContain("utcp-transport-export-trigger");
      expect(names).toContain("utcp-business-objects-bo-copy");
      expect(names).toContain("utcp-monitoring-log-list");
      expect(names).toContain("utcp-monitoring-monitoring-log-list");
      expect(names.some(n => n.endsWith("connector-list"))).toBe(false);
      for (const n of names) expect(n).toMatch(new RegExp(`^utcp-(${["categories", "search", "describe", "call", ...CATEGORIES.map(c => c.id)].join("|")})`));
      const native = nativeToolNames();
      expect(names.filter(n => native.has(n))).toEqual([]);
    });

    it("hides write tools in read-only mode and honours tag filters", () => {
      register({ mode: "all", readOnly: true, includeTags: ["users"] });
      const names = server.tool.mock.calls.map(c => c[0]).filter(n => !(META_TOOL_NAMES as readonly string[]).includes(n));
      expect(names.length).toBeGreaterThan(0);
      for (const name of names) {
        const names = endpointToolNames(manual.tools);
        const t = manual.tools.find(m => names.get(m.name) === name)!;
        expect(t.tags).toContain("users");
        expect(isWriteTool(t)).toBe(false);
      }
    });

    it("adds a confirm parameter to write tools only", () => {
      register({ mode: "all" });
      const shapeOf = (name: string) => server.tool.mock.calls.find(c => c[0] === name)![2];
      expect(shapeOf("utcp-users-delete")).toHaveProperty("confirm");
      expect(shapeOf("utcp-users-list")).not.toHaveProperty("confirm");
    });
  });

  describe("meta tools", () => {
    it("utcp-search ranks by name and points to native tools", async () => {
      register();
      const result = await handler("utcp-search")({ query: "connector list" });
      const body = JSON.parse(result.content[0].text);
      const first = body.tools.find((t: any) => t.name === "connector_list");
      expect(first.preferNativeTool).toBe("connector-list");
    });

    it("utcp-describe returns the input schema", async () => {
      register();
      const result = await handler("utcp-describe")({ name: "user_delete" });
      const body = JSON.parse(result.content[0].text);
      expect(body.write).toBe(true);
      expect(body.requiresConfirm).toBe(true);
      expect(body.inputSchema.properties).toHaveProperty("userId");
    });

    it("utcp-call blocks writes without confirm and shows the planned request", async () => {
      register();
      const result = await handler("utcp-call")({ name: "user_delete", arguments: { userId: 7 } });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("NOT executed");
      expect(result.content[0].text).toContain("/UserInterface/api/users/7");
      expect(client.rawRequest).not.toHaveBeenCalled();
    });

    it("utcp-call executes writes with confirm", async () => {
      register();
      client.rawRequest.mockResolvedValue(jsonResponse({ success: true }));
      const result = await handler("utcp-call")({ name: "user_delete", arguments: { userId: 7 }, confirm: true });
      expect(result.isError).toBeUndefined();
      expect(client.rawRequest).toHaveBeenCalledWith("https://sf.test/UserInterface/api/users/7", expect.objectContaining({ method: "DELETE" }), expect.stringContaining("utcp:user_delete"));
    });

    it("utcp-call runs reads directly and adds hints to HTTP errors", async () => {
      register();
      client.rawRequest.mockResolvedValue(jsonResponse({ message: "Permission denied" }, 403));
      const result = await handler("utcp-call")({ name: "user_list" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("HTTP 403");
      expect(result.content[0].text).toContain("personal access token");
    });

    it("utcp-call rejects unknown tools", async () => {
      register();
      const result = await handler("utcp-call")({ name: "nope" });
      expect(result.isError).toBe(true);
    });
  });

  describe("categories", () => {
    it("assigns every manifest tool to a known category, all categories are used", () => {
      const ids = new Set(CATEGORIES.map(c => c.id));
      const counts: Record<string, number> = {};
      for (const tl of manual.tools) {
        const c = categoryOf(tl);
        expect(ids.has(c)).toBe(true);
        counts[c] = (counts[c] ?? 0) + 1;
      }
      for (const c of CATEGORIES) expect([c.id, (counts[c.id] ?? 0) > 0]).toEqual([c.id, true]);
    });

    it("maps representative tools to the expected categories", () => {
      const cat = (name: string) => categoryOf(manual.tools.find(t => t.name === name)!);
      expect(cat("transport_export_trigger")).toBe("transport");
      expect(cat("execute_business_object")).toBe("business-objects");
      expect(cat("job_create")).toBe("business-objects");
      expect(cat("ai_app_deploy")).toBe("ai-apps");
      expect(cat("application_list")).toBe("applications");
      expect(cat("render_template")).toBe("applications");
      expect(cat("project_role_assignment_set")).toBe("roles");
      expect(cat("group_list")).toBe("users");
      expect(cat("api_token_create")).toBe("authentication");
      expect(cat("login_method_list")).toBe("authentication");
      expect(cat("dbschema_deploy")).toBe("data-model");
      expect(cat("artifact_search")).toBe(FALLBACK_CATEGORY);
      expect(categoryOf({ name: "something_new", tags: ["unknown"] })).toBe(FALLBACK_CATEGORY);
    });

    it("filters by SIMPLIFIER_UTCP_CATEGORIES and rejects unknown categories", () => {
      const tools = filterTools(manual.tools, utcpConfig({ categories: ["transport", "projects"] }));
      expect(new Set(tools.map(categoryOf))).toEqual(new Set(["transport", "projects"]));
      expect(() => filterTools(manual.tools, utcpConfig({ categories: ["nope"] }))).toThrow(/Unknown SIMPLIFIER_UTCP_CATEGORIES: nope/);
    });

    it("utcp-categories lists categories with counts and native tools", async () => {
      register();
      const body = JSON.parse((await handler("utcp-categories")({})).content[0].text);
      const connectors = body.categories.find((c: any) => c.id === "connectors");
      expect(connectors.endpoints).toBe(30);
      expect(connectors.nativeTools).toContain("connector-list");
      expect(body.categories.reduce((n: number, c: any) => n + c.endpoints, 0)).toBe(manual.tools.length);
    });

    it("utcp-search filters by category", async () => {
      register();
      const body = JSON.parse((await handler("utcp-search")({ query: "", category: "workflows", limit: 100 })).content[0].text);
      expect(body.count).toBe(15);
      expect(body.tools.every((t: any) => t.category === "workflows")).toBe(true);
    });

    describe("mode categories", () => {
      it("registers meta tools plus one tool per category without native duplicates", () => {
        register({ mode: "categories" });
        const names = server.tool.mock.calls.map(c => c[0]);
        expect(names.slice(0, 4)).toEqual([...META_TOOL_NAMES]);
        expect(names.slice(4)).toEqual(CATEGORIES.map(c => categoryToolName(c.id)));

        const connectorTool = server.tool.mock.calls.find(c => c[0] === "utcp-connectors")!;
        const operations: string[] = connectorTool[2].operation.options;
        expect(operations).toContain("execute_connector_call");
        expect(operations).not.toContain("connector_list");
        expect(connectorTool[1]).toContain("connector-list");
        expect(connectorTool[2]).toHaveProperty("confirm");
      });

      it("marks read-only categories and hides write operations in read-only mode", () => {
        register({ mode: "categories", readOnly: true });
        const calls = server.tool.mock.calls.filter(c => !(META_TOOL_NAMES as readonly string[]).includes(c[0]));
        for (const call of calls) {
          expect(call[3].readOnlyHint).toBe(true);
          expect(call[2]).not.toHaveProperty("confirm");
        }
        const transport = calls.find(c => c[0] === "utcp-transport")!;
        expect(transport[2].operation.options).not.toContain("transport_import_start");
      });

      it("executes reads and guards writes", async () => {
        register({ mode: "categories" });
        client.rawRequest.mockResolvedValue(jsonResponse({ userData: [] }));
        const read = await handler("utcp-users")({ operation: "user_list" });
        expect(read.isError).toBeUndefined();
        expect(client.rawRequest).toHaveBeenCalledWith("https://sf.test/UserInterface/api/users", expect.anything(), expect.anything());

        const write = await handler("utcp-users")({ operation: "user_delete", arguments: { userId: 3 } });
        expect(write.isError).toBe(true);
        expect(write.content[0].text).toContain("NOT executed");
        expect(client.rawRequest).toHaveBeenCalledTimes(1);
      });

      it("keeps category tool descriptions compact", () => {
        register({ mode: "categories" });
        const size = server.tool.mock.calls.reduce((n, c) => n + String(c[1]).length, 0);
        expect(size).toBeLessThan(60_000);
      });
    });
  });

  describe("file access", () => {
    it("mode all uses content-based file inputs with fileAccess inline", () => {
      register({ mode: "all", fileAccess: "inline" });
      const names = endpointToolNames(manual.tools);
      const shapeOf = (manifestName: string) => server.tool.mock.calls.find(c => c[0] === names.get(manifestName))![2];
      const upload = shapeOf("file_upload_chunk");
      expect(upload).toHaveProperty("file");
      expect(upload).not.toHaveProperty("filePath");
      expect(() => z.object(upload).parse({ file: { fileName: "a.zip", contentBase64: "AA==" } })).not.toThrow();
      expect(() => z.object(shapeOf("business_agent_knowledge_file_upload")).parse({ id: "x", file: "/etc/passwd" })).toThrow();
    });

    it("utcp-describe explains how to pass files in the current mode", async () => {
      register({ fileAccess: "inline" });
      const inlineBody = JSON.parse((await handler("utcp-describe")({ name: "file_upload_chunk" })).content[0].text);
      expect(inlineBody.fileInput).toMatch(/contentBase64/);
      expect(inlineBody.fileInput).toMatch(/not accepted/);
    });

    it("utcp-call returns downloads as embedded resources with fileAccess inline", async () => {
      register({ fileAccess: "inline" });
      client.rawRequest.mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "application/zip", "content-disposition": 'attachment; filename="t.zip"' } }));
      const result = await handler("utcp-call")({ name: "transport_export_download", arguments: { processId: "p1" } });
      expect(result.isError).toBeUndefined();
      expect(result.content[1].type).toBe("resource");
      expect(result.content[1].resource.mimeType).toBe("application/zip");
      expect(Buffer.from(result.content[1].resource.blob, "base64")).toEqual(Buffer.from([1, 2, 3]));
      expect(result.content[1].resource.uri).toBe("simplifier-file:///transport_export_download/t.zip");
    });
  });

  describe("guard", () => {
    const t = (name: string) => manual.tools.find(m => m.name === name)!;

    it("classifies GET as read and POST/PUT/DELETE as write, with read-only POST allowlist", () => {
      expect(isWriteTool(t("user_list"))).toBe(false);
      expect(isWriteTool(t("user_create"))).toBe(true);
      expect(isWriteTool(t("execute_business_object"))).toBe(true);
      expect(isWriteTool(t("render_template"))).toBe(false);
    });

    it("respects allowWrites and readOnly", () => {
      expect(checkGuard(t("user_create"), false, utcpConfig()).allowed).toBe(false);
      expect(checkGuard(t("user_create"), true, utcpConfig()).allowed).toBe(true);
      expect(checkGuard(t("user_create"), false, utcpConfig({ allowWrites: true })).allowed).toBe(true);
      expect(checkGuard(t("user_create"), true, utcpConfig({ readOnly: true })).allowed).toBe(false);
    });
  });

  describe("manifest helpers", () => {
    it("filters by tags and names", () => {
      const cfg = utcpConfig({ includeTags: ["transport"], excludeTools: ["transport_import_start"] });
      const tools = filterTools(manual.tools, cfg);
      expect(tools.length).toBeGreaterThan(5);
      expect(tools.every(tl => tl.tags.includes("transport"))).toBe(true);
      expect(tools.find(tl => tl.name === "transport_import_start")).toBeUndefined();
    });

    it("search finds tools by keyword", () => {
      expect(searchTools(manual.tools, "transport export")[0]?.name).toMatch(/transport.*export/);
      const users = searchTools(manual.tools, "", { category: "users", limit: 100 });
      expect(users.length).toBeGreaterThan(10);
      expect(users.every(t => categoryOf(t) === "users")).toBe(true);
    });

    it("rejects invalid manuals", () => {
      expect(() => validateManual({})).toThrow(/tools/);
      expect(() => validateManual({ tools: [{ name: "a", tool_call_template: { call_template_type: "cli", url: "x", http_method: "GET" } }] })).toThrow(/Unsupported/);
    });
  });

  describe("schema conversion", () => {
    it("converts manifest input schemas to zod", () => {
      const shape = jsonSchemaToZodShape({
        type: "object",
        properties: {
          id: { type: "integer" },
          name: { type: "string" },
          body: { type: "object", properties: { a: { type: "string" } }, required: ["a"] },
          tags: { type: "array", items: { type: "string" } },
          kind: { type: "string", enum: ["x", "y"] },
        },
        required: ["id"],
      });
      const schema = z.object(shape);
      expect(schema.parse({ id: 1 })).toEqual({ id: 1 });
      expect(() => schema.parse({})).toThrow();
      expect(() => schema.parse({ id: 1, kind: "z" })).toThrow();
      expect(schema.parse({ id: 1, body: { a: "1", extra: true } }).body).toEqual({ a: "1", extra: true });
    });

    it("converts every manifest input schema", () => {
      for (const tl of manual.tools) {
        expect(() => z.object(jsonSchemaToZodShape(tl.inputs))).not.toThrow();
      }
    });
  });
});

describe("UTCP state per instance", () => {
  const manualWith = (names: string[]) => validateManual({ tools: names.map(name => ({ name, description: name, tags: ["users"], inputs: { type: "object", properties: {} }, outputs: {}, tool_call_template: { call_template_type: "http", url: "${SIMPLIFIER_HOST}/x/" + name, http_method: "GET" } })) });

  afterEach(() => setUtcpState(undefined));

  it("uses the default state for the default instance and loads other instances once", async () => {
    const defaultState = { manual: manualWith(["a"]), tools: new Map() };
    setUtcpState(defaultState as any);
    const cfg = fullConfig();
    const load = jest.fn(async () => manualWith(["b", "c"]));
    expect(await utcpStateForInstance("https://sf.test", cfg, load)).toBe(defaultState);
    const other = await utcpStateForInstance("https://other.simplifier.io", cfg, load);
    expect([...other!.tools.keys()]).toEqual(["b", "c"]);
    await utcpStateForInstance("https://other.simplifier.io/", cfg, load);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("falls back to the default manifest when an instance manifest cannot be loaded", async () => {
    const defaultState = { manual: manualWith(["a"]), tools: new Map() };
    setUtcpState(defaultState as any);
    const spy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const state = await utcpStateForInstance("https://broken.simplifier.io", fullConfig(), async () => { throw new Error("404"); });
    expect(state).toBe(defaultState);
    spy.mockRestore();
  });

  it("returns nothing in mode off", async () => {
    expect(await utcpStateForInstance("https://other.simplifier.io", fullConfig({ mode: "off" }), async () => manualWith(["x"]))).toBeUndefined();
  });

  it("registers tools from an explicit state", () => {
    const server = { tool: jest.fn() };
    const explicit = { manual: manualWith(["only_one"]), tools: new Map(manualWith(["only_one"]).tools.map(t => [t.name, t])) };
    registerUtcpTools(server as any, { getBaseUrl: () => "https://x", getAuthMode: () => "apiToken", rawRequest: jest.fn() } as any, fullConfig(), explicit);
    const search = server.tool.mock.calls.find(c => c[0] === "utcp-search")!;
    expect(search[1]).toContain("1 tools");
  });
});
