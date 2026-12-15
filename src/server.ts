import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import type {Transport} from '@modelcontextprotocol/sdk/shared/transport.js';
import {SimplifierClient} from "./client/simplifier-client.js";
import {registerTools} from "./tools/index.js";
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {registerResources} from "./resources/index.js";
import {registerPrompts} from "./prompts/index.js";
import type {UtcpState} from "./utcp/tools.js";

export class SimplifierMCPServer {
  private server: McpServer;

  constructor(simplifier: SimplifierClient = new SimplifierClient(), options: { utcpState?: UtcpState | undefined } = {}) {
    this.server = new McpServer(
      {
        name: 'simplifier-mcp',
        version: '1.0.0',
        description: `Simplifier Low Code Platform MCP Server

This server provides access to Simplifier's REST API for managing connectors, business objects, and data types.

## Available Base Data Types (built-in):
- **String** (ID: 22ED1F787B6B0926AB0577860AF7543705341C053EB1B4A74E7CC199A0645E52): BaseType for strings 
- **Integer** (ID: B9B1191E0B70BA0845CF4F6A4F4C017594F8BA84FD2F1849966081D53A8C836D): BaseType for integer 
- **Boolean** (ID: 2788FB5AA776C62635F156C820190D0FD3D558765201881A77382093F7248B39): BaseType for boolean 
- **Date** (ID: 06A9841478D7BE17C423F11C38CD6829E372093DBEC144F2A85FC7165BE8CD80): BaseType for dates 
- **Float** (ID: C09139C72F5A8A7E0036BA66CE301748BD617F463683EE03F92EDAAAA4AF8BC7): BaseType for floats 
- **Any** (ID: D31053204B4A612390A2D6ECDF623E979C14ADC070A7CB9B08B2099C3011BCAB): BaseType for Any (makes sense as initial return type of BO functions)

Additional data types (domain, struct, collection) are organized by namespace and accessible via resources.

## Business objects
Simplifier represents pieces of custom Javascript code as functions grouped in business objects. There are
Simplifier-specific APIs available in business object code. Refer to the documentation in the resources when using those,
do not guess or try to find the available methods via debugging.
`,
      },
      {
        capabilities: {
          tools: {},
          resources: {},
          prompts: {},
        },
      }
    );

    this.setupHandlers(this.server, simplifier, options.utcpState);
  }

  private setupHandlers(mcpServer: McpServer, apiClient: SimplifierClient, utcpState?: UtcpState): void {
    registerResources(mcpServer, apiClient);
    registerTools(mcpServer, apiClient, utcpState);
    registerPrompts(mcpServer, apiClient);
  }

  public async run(): Promise<void> {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
  }

  /** Connect to an arbitrary transport (used by the Streamable HTTP transport). */
  public async connect(transport: Transport): Promise<void> {
    await this.server.connect(transport);
  }

  public async close(): Promise<void> {
    await this.server.close();
  }

  public getServer(): McpServer {
    return this.server;
  }
}

