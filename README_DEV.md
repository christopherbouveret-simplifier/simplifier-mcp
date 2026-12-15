# Simplifier MCP Server

An MCP (Model Context Protocol) server that enables integration with the **Simplifier Low Code Platform**. This server provides tools and capabilities for creating and managing Simplifier Connectors and BusinessObjects through the platform's REST API.

## Overview

The Simplifier MCP Server allows AI assistants to interact with the Simplifier Low Code Platform to:

- **Create and manage Simplifier Connectors**: Integration components that connect external systems
- **Create and manage BusinessObjects (BOs)**: Server-side executed JavaScript functions for business logic
- **Execute BusinessObjects**: Run JavaScript functions with parameters and retrieve results
- **Access platform resources**: Browse connectors, business objects, and system information


## Usage

### Example configuration for claude code to use the MCP

Add the MCP to **.mcp.json** in claude's working directory:
```json
{
  "mcpServers":  {
    "simplifier-mcp": {
      "type": "stdio",
      "command": "node",
      "args": ["simplifier-mcp-installation-dir/index.js"],
      "cwd": "simplifier-mcp-installation-dir",
      "env": {
        "SIMPLIFIER_BASE_URL": "http://myinstance.simplifier.io",
        "SIMPLIFIER_TOKEN": "a602920506da20ac9ed..."
      }
    }
  }
}
```

### Configuration

Basic configuration is provided via environment variables or an optional **.env** file.

#### Environment Variables

**SIMPLIFIER_BASE_URL** -
The base address of the API on the Simplifier instance to connect to.

**SIMPLIFIER_TOKEN** - A valid session token for the Simplifier Appserver

In order to obtain a Simplifier Token, log in at the instance, then go to the Your user profile and copy
the current token. This needs to be repeated every day, when you log out or the session expires.
Please note that all actions on the Simplifier instance are run on behalf of that user.


**SIMPLIFIER_CREDENTIALS_FILE** - Log in credentials for the Simplifier instance. The json File must contain valid credentials
in the form of
```json
{ "user":  "fritz", "pass":  "*****" }
```

**SIMPLIFIER_APITOKEN** - Personal access token, sent as `ApiToken` header.

**SIMPLIFIER_USERNAME** / **SIMPLIFIER_PASSWORD** - Sent directly as HTTP Basic Auth (local accounts only).

**Note**: Exactly one of *SIMPLIFIER_TOKEN*, *SIMPLIFIER_APITOKEN*, *SIMPLIFIER_CREDENTIALS_FILE* or
*SIMPLIFIER_USERNAME*/*SIMPLIFIER_PASSWORD* must be set.

**SIMPLIFIER_UTCP_*** / **MCP_TRANSPORT** / **MCP_HTTP_*** / **MCP_AUTH** / **MCP_PUBLIC_URL** / **MCP_OAUTH_*** -
UTCP layer, HTTP transport and OAuth, see README.md. With `MCP_AUTH=oauth` no server-wide Simplifier credentials are required.

**HTTP_REQUEST_LOG_FILE** -

If set to a file path, HTTP requests sent from the MCP are logged there for debugging.

## Project Structure

```
simplifier-mcp/
├── package.json            # Project dependencies and scripts
├── tsconfig.json           # TypeScript configuration
├── jest.config.js          # Jest testing configuration
├── .env.example            # Environment configuration template
├── .env                    # Local environment configuration
├── .gitignore              # Git ignore patterns
├── README.md               # End user Documentation published to npmjs.com
├── README_DEV.md           # This documentation (for mcp developers)
├── src/                    # Source code
│   ├── index.ts            # Main entry point with MCP server description
│   ├── server.ts           # MCP server implementation with protocol handling
│   ├── config.ts           # Environment configuration with validation
│   ├── client/             # Simplifier REST API client
│   ├── tools/              # MCP tools
│   ├── resources/          # MCP resources
│   └── prompts/            # MCP prompts (currently empty)
└── __tests__/              # Test suite
```

## Folder Structure Explanation

### `/src`
- **`index.ts`**: Main entry point that describes the MCP server's capabilities and starts the server
- **`server.ts`**: Core MCP server implementation handling protocol messages (list_tools, call_tool, etc.)
- **`config.ts`**: Environment configuration management with validation for required settings

### `/src/client`
- **`simplifier-client.ts`**: REST API client for communicating with Simplifier platform
- **`types.ts`**: TypeScript type definitions for Simplifier entities (Connectors, BusinessObjects)

### `/src/auth`
OAuth 2.1 authorization server for the HTTP transport (`MCP_AUTH=oauth`): in-memory provider used by the SDK's
`mcpAuthRouter`/`requireBearerAuth` (`oauth-provider.ts`), the sign-in page (`login-page.ts`) and the validation of
Simplifier credentials (`simplifier-login.ts`). Each grant holds the user's Simplifier credential; `http-transport.ts`
creates a `SimplifierClient` with it for every request.

### `/src/utcp`
Generic access to all endpoints of the instance's UTCP manifest (`manifest/utcp.json`, refreshed with
`pnpm run utcp:refresh`): manifest loading/filtering (`manifest.ts`), request building and execution through
`SimplifierClient.rawRequest()` (`executor.ts`), write guard (`guard.ts`), JSON Schema to zod (`schema.ts`),
tool registration per mode (`tools.ts`), the curated categories (`categories.ts`) and the list of manifest
tools covered by native tools (`duplicates.ts`).
When adding a native tool for an endpoint that is in the manifest, add it to `duplicates.ts`. When the
manifest gains tools, check their category (`__tests__/utcp/tools.test.ts` fails if a category becomes empty;
unknown tools fall back to `platform`).

### `/src/tools`, `/src/resources`, `/src/prompts`
The actual implementation of MCP capabilities

### `/__tests__`
- **Comprehensive test suite** covering all modules with unit and integration tests
- **Follows the same structure as `/src`** for easy navigation and maintenance
- **Includes placeholder tests** for future functionality to ensure continuous testing


## Installation & Setup

1. **Install dependencies**:
   ```bash
   pnpm install
   ```

2. **Configure environment**:
   ```bash
   cp .env.example .env
   # Edit .env with your Simplifier instance URL
   ```

3. **Build the project**:
   ```bash
   pnpm run build
   ```

4. **Run tests**:
   ```bash
   pnpm test
   ```

5. **Start the server**:
   ```bash
   pnpm start
   ```

## Development

### Available Scripts

- `pnpm run build` - Compile TypeScript to JavaScript
- `pnpm test` - Run the full test suite
- `pnpm run test:watch` - Run tests in watch mode
- `pnpm run test:coverage` - Run tests with coverage report
- `pnpm run dev` - Run server in development mode with tsx
- `pnpm run lint` - Check code style with ESLint
- `pnpm run lint:fix` - Fix linting issues automatically

---

# CI/CD Pipeline Documentation

This section describes the Continuous Integration and Continuous Deployment (CI/CD) pipeline for the Simplifier MCP Server.

## Pipeline Overview

The Azure DevOps pipeline (`.github/workflows/ci-cd.yml`) implements a two-stage process:

1. **Build_and_Test** - Validates code quality and functionality
2. **Publish_to_npm** - Automatically publishes to npmjs.com with version management

## Pipeline Triggers

### Automatic Triggers
- **Branches**: `main`, `develop`, `feature/*`
- **Excluded Files**: README.md, CLAUDE.md, .gitignore

## Build and Test Stage

1. **Environment Setup**
   - Node.js 18.x installation
   - npm dependency caching for faster builds
   - npm ci for clean dependency installation

2. **Code Validation**
   - TypeScript compilation (`pnpm run build`)
   - Unit test execution with coverage (`pnpm test`)
   - MCP server functionality test

3. **Artifacts**
   - Publishes test results (JUnit format)
   - Creates build artifacts from `dist/` folder


## Publish to NPM Stage

### Conditional Execution
The publish stage only runs when:
- ✅ Build and test stage succeeded
- ✅ Not a pull request (`isNotPR = true`)
- ✅ runs only for the main branch

### Automatic Version Bumping 

1. **Version Patch**: `npm version --force patch -m "chore: bump version to %s [skip ci]"`
   - Increments patch version (e.g., 0.9.10 → 0.9.11)
   - `--force` flag handles modified files (like .npmrc)
   - Commit message includes `[skip ci]` to prevent pipeline loops

2. **Git Operations**:
   - Commits version change to package.json
   - Creates version tag (e.g., `v0.9.11`)
   - Pushes commit and tag to Azure Repos

3. **NPM Publication**:
   - publishing to npmjs.com

### Git Push Strategy

Due to Azure Pipeline's detached HEAD state, we use:
```bash
git push origin HEAD:$(Build.SourceBranch)
```

This explicitly pushes from the current HEAD to the source branch that triggered the build.

## NPM Publishing Configuration

### Authentication
- Uses azure service connection: `npm simplifierag simplifier mcp` to authenticate at npmjs.com 
- see also: https://pass.simplifier.io/app/passwords/view/6496bcb8-a8ec-4a3f-ae5a-ff7c947b10ca
- `.npmrc` file configured for registry authentication

### Package Configuration
- **Name**: `@simplifierag/simplifier-mcp`
- **Scope**: `@simplifierag` (organization scope)
- **Access**: Public (`--access public`)
- **Registry**: https://registry.npmjs.org/
