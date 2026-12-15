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
import { mcpToolNameFor, registerUtcpTools, setUtcpState } from "../../src/utcp/tools";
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

    it("registers three meta tools in mode meta", () => {
      register({ mode: "meta" });
      expect(server.tool.mock.calls.map(c => c[0])).toEqual(["utcp-search", "utcp-describe", "utcp-call"]);
    });

    it("registers one tool per manifest entry in mode all, skipping native duplicates", () => {
      register({ mode: "all" });
      const names = server.tool.mock.calls.map(c => c[0]);
      const expected = manual.tools.filter(t => !NATIVE_EQUIVALENTS[t.name]).length + 3;
      expect(names).toHaveLength(expected);
      expect(new Set(names).size).toBe(names.length);
      expect(names).toContain("utcp-user-list");
      expect(names).not.toContain("utcp-connector-list");
      const native = nativeToolNames();
      expect(names.filter(n => native.has(n))).toEqual([]);
    });

    it("hides write tools in read-only mode and honours tag filters", () => {
      register({ mode: "all", readOnly: true, includeTags: ["users"] });
      const names = server.tool.mock.calls.map(c => c[0]).filter(n => !["utcp-search", "utcp-describe", "utcp-call"].includes(n));
      expect(names.length).toBeGreaterThan(0);
      for (const name of names) {
        const t = manual.tools.find(m => mcpToolNameFor(m.name) === name)!;
        expect(t.tags).toContain("users");
        expect(isWriteTool(t)).toBe(false);
      }
    });

    it("adds a confirm parameter to write tools only", () => {
      register({ mode: "all" });
      const shapeOf = (name: string) => server.tool.mock.calls.find(c => c[0] === name)![2];
      expect(shapeOf("utcp-user-delete")).toHaveProperty("confirm");
      expect(shapeOf("utcp-user-list")).not.toHaveProperty("confirm");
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
