# Simplifier MCP Server
  
Simplifier is the leading low-code platform in the SAP ecosystem. Build custom
apps in a full-stack low-code cloud development environment, reducing your
dependency on full-scale coding. Integrate with ERP, CRM and other systems
easily using standardised connectors.

Find more information in our [community](https://community.simplifier.io) or try
Simplifier [for free](https://community.simplifier.io/start-for-free).

---

This repository contains an MCP server (Model Context Protocol) that enables
integration of AI assistants with the **[Simplifier Low Code Platform](https://simplifier.io/platform/)**.
It provides tools and resources for creating and managing Simplifier Connectors and BusinessObjects.

## Overview

The Simplifier MCP Server allows to interact with a Simplifier instance to:

- **Manage Connectors and Logins**: Integration components that connect external systems
- **Manage Business Objects**: Server-side executed JavaScript functions for business logic
- **Manage Data Types**: Data structures for interacting with Connectors and internal objects
- **Execute Business Object Functions**: Run JavaScript functions with parameters and retrieve results
- **Execute Connector Calls**: Call external systems via Simplifier Connector
- **Access platform resources**: Browse connectors, business objects, and system information
- **Use every other Simplifier API** via the instance's UTCP manifest: transports, users, roles,
  groups, projects, applications, workflows, jobs, monitoring, templates and more (see [UTCP layer](#utcp-layer-all-simplifier-apis))

### Supported Connector types

Currently only the following connector types are fully supported:

* REST
* SOAP
* SQL
* SAPRFC
* OData (proxy-only; does not support Connector Calls)

### Client compatibility

The Simplifier MCP server exposes its data through two parallel surfaces so that
every MCP client can use it in full, regardless of which parts of the MCP
protocol that client supports:

* Clients that implement MCP **Resources** (e.g. Claude Code, Claude Desktop,
  MCP Inspector) can browse and read Simplifier data through
  `simplifier://…` URIs — for example `simplifier://businessobjects`,
  `simplifier://connector/{name}`, or `simplifier://documentation/…`.
* Clients that only implement MCP **Tools** (e.g. OpenCode, Cursor, Cline,
  Continue, Windsurf) get equivalent read access through tools named
  `*-list`, `*-get`, `documentation-get` and `connector-wizard-rfc-search`.

Both surfaces share the same underlying implementation, so behavior is
identical. Where both are available, clients should prefer resources.


## Usage

Check out [Simplifier Community Docs](https://community.simplifier.io/doc/current-release/extend/setup-mcp-to-interact-with-ai-models/)
on how to use and set up the MCP server best.

### Authentication

The recommended way to authenticate (from Simplifier Version MC 26-11 or higher) is a **personal access token (PAT)**, provided via `SIMPLIFIER_APITOKEN`.
It is sent to Simplifier as `ApiToken` header and does not change with every login, so you configure it once
and don't have to renew it daily. All examples below use `SIMPLIFIER_APITOKEN`.

Alternatively you can use one of these environment variables instead:
- `SIMPLIFIER_TOKEN`: your current SimplifierToken. It changes with every login to Simplifier (see [After a new login to Simplifier](#after-a-new-login-to-simplifier)).
- `SIMPLIFIER_CREDENTIALS_FILE`: path to a JSON file with `user` and `pass`, used to log in to Simplifier on startup.
- `SIMPLIFIER_USERNAME` + `SIMPLIFIER_PASSWORD`: sent directly as HTTP Basic Auth (local Simplifier accounts only).

Only one of `SIMPLIFIER_APITOKEN`, `SIMPLIFIER_TOKEN`, `SIMPLIFIER_CREDENTIALS_FILE` and `SIMPLIFIER_USERNAME`/`SIMPLIFIER_PASSWORD` may be set.

`SIMPLIFIER_BASE_URL` is the origin of the instance, e.g. `https://myinstance.simplifier.io` (without `/api`).

### UTCP layer (all Simplifier APIs)

Every Simplifier instance publishes a [UTCP](https://www.utcp.io) manifest at `/.well-known/utcp` that
describes all of its REST endpoints (about 290 tools). In addition to the hand-written tools above, the
server uses this manifest to give access to everything else, with the same authentication.

Every manifest endpoint belongs to exactly one of 15 categories:

| Category | Endpoints | Category | Endpoints |
|---|---|---|---|
| `connectors` | 30 | `roles` | 22 |
| `business-objects` (incl. jobs) | 22 | `authentication` (tokens, login methods) | 24 |
| `applications` (incl. templates) | 15 | `workflows` | 15 |
| `ai-apps` | 28 | `monitoring` | 15 |
| `business-agents` | 18 | `data-model` (data types, DB Designer) | 15 |
| `transport` | 23 | `sap-systems` | 8 |
| `users` (incl. groups) | 18 | `projects` | 5 |
| | | `platform` (search, settings, plugins, libraries, ...) | 31 |

`SIMPLIFIER_UTCP_MODE` controls how the endpoints are exposed:

| Mode | Tools added | Size of tool definitions | Use when |
|---|---|---|---|
| `meta` (default) | `utcp-categories`, `utcp-search`, `utcp-describe`, `utcp-call` | ~4 KB | Normal use: the agent browses or searches and calls |
| `categories` | meta tools + one tool per category, e.g. `utcp-transport`, `utcp-users` (endpoint chosen with `operation`) | ~50 KB | The agent should see the API structure up front |
| `all` | meta tools + one tool per endpoint, named `utcp-<category>-<name>`, e.g. `utcp-transport-export-trigger` | ~340 KB | Clients that handle large tool lists well (or with category filters) |
| `off` | none | 0 | Only the hand-written tools |

`SIMPLIFIER_UTCP_CATEGORIES=transport,monitoring` restricts every mode to some categories.

Manifest entries already covered by a hand-written tool (e.g. `connector_list` → `connector-list`) are not
offered as operations or tools in `categories`/`all` mode; `utcp-search` and the category descriptions point
to the hand-written tool instead.

**Write guard:** UTCP calls that change data (POST/PUT/PATCH/DELETE, including executing business objects,
connectors and workflows) are only executed with `confirm: true`. Without it, the planned request is
returned for review (credentials masked). The hand-written tools are not affected.

| Variable | Default | Description |
|---|---|---|
| `SIMPLIFIER_UTCP_MODE` | `meta` | `meta`, `categories`, `all` or `off` |
| `SIMPLIFIER_UTCP_CATEGORIES` | | Only these categories, e.g. `transport,users` |
| `SIMPLIFIER_UTCP_ALLOW_WRITES` | `false` | Execute UTCP write calls without `confirm` |
| `SIMPLIFIER_UTCP_READONLY` | `false` | Reject UTCP write calls (`categories`/`all`: don't offer them) |
| `SIMPLIFIER_UTCP_TAGS` | | Only manifest tools with any of these tags, e.g. `transport,users` |
| `SIMPLIFIER_UTCP_EXCLUDE_TAGS` | | Drop manifest tools with any of these tags, e.g. `business-agent,ai-app` |
| `SIMPLIFIER_UTCP_EXCLUDE` | | Drop manifest tools by name |
| `SIMPLIFIER_UTCP_REFRESH` | `false` | Download the manifest from the instance on startup (falls back to the cached copy) |
| `SIMPLIFIER_UTCP_MANIFEST_PATH` | bundled `manifest/utcp.json` | Use another manifest file |
| `SIMPLIFIER_UTCP_FILE_ACCESS` | `local` (stdio), `inline` (HTTP) | `local`: upload tools take server paths, downloads are saved to disk. `inline`: uploads take `{ "fileName", "contentBase64" }`, downloads are returned as embedded resources, nothing is read from or written to the server's disk |
| `SIMPLIFIER_UTCP_MAX_UPLOAD_BYTES` | `26214400` | Maximum inline upload size |
| `SIMPLIFIER_UTCP_MAX_INLINE_DOWNLOAD_BYTES` | `10485760` | Maximum download returned inline |
| `SIMPLIFIER_DOWNLOAD_DIR` | `simplifier-downloads` | `local` only: where binary downloads (e.g. transport ZIPs) and truncated responses are saved |
| `SIMPLIFIER_FILE_ROOTS` | working dir + download dir | `local` only: directories upload tools may read local files from |
| `SIMPLIFIER_UTCP_MAX_RESPONSE_BYTES` | `100000` | Larger responses are truncated (full copy saved to disk) |

To update the bundled manifest: `SIMPLIFIER_BASE_URL=https://<instance> pnpm run utcp:refresh`.

### Streamable HTTP transport

By default the server speaks MCP over stdio. To serve it over HTTP instead (e.g. in a container):

```
MCP_TRANSPORT=http MCP_HTTP_HOST=0.0.0.0 MCP_HTTP_PORT=3000 ... npx @simplifierag/simplifier-mcp@latest
```

* `POST /mcp`: Streamable HTTP endpoint (stateless; `MCP_HTTP_STATEFUL=true` keeps sessions)
* `GET /healthz`: health check

`MCP_AUTH` controls how MCP clients authenticate:

| `MCP_AUTH` | Simplifier credentials | Use when |
|---|---|---|
| `oauth` | **each user signs in with their own** Simplifier account | Shared/hosted deployments (claude.ai, teams) |
| `bearer` | server-wide (`SIMPLIFIER_APITOKEN` etc.); clients send `Authorization: Bearer <MCP_HTTP_AUTH_TOKEN>` | Single user, scripts |
| `none` | server-wide; no client authentication | Local use only (default without `MCP_HTTP_AUTH_TOKEN`) |

#### OAuth with dynamic client registration

With `MCP_AUTH=oauth` the server is an OAuth 2.1 authorization server for MCP clients
(authorization server and protected resource metadata, dynamic client registration, PKCE, refresh token rotation, revocation).
Clients like Claude (claude.ai and Claude Code), OpenCode, Cursor or VS Code only need the URL `https://<host>/mcp`;
they register themselves and open a sign-in page where the user chooses a **Simplifier instance** (pre-filled with
`SIMPLIFIER_BASE_URL`, restricted to `MCP_OAUTH_ALLOWED_INSTANCES`) and logs in:

* **Personal access token**: works for every user type, including single sign-on users (recommended)
* **Username & password**: local accounts; exchanged for a Simplifier token, the password is not stored
* **Simplifier token**: from the Simplifier UI (Alt+Shift+T); expires with the Simplifier session

All tool calls then run with that user's permissions **on the chosen instance**, including the UTCP layer, which
loads that instance's own manifest (`/.well-known/utcp`, cached in memory; falls back to the default manifest).
MCP clients only receive opaque tokens; the Simplifier credential stays on the server.

Before any credentials are sent, a chosen instance must be on the allowlist, use https on the default port, resolve
only to public IP addresses (no internal hosts) and answer like a Simplifier instance (`/client/2.0/version`). All OAuth state is kept in memory: after a restart clients register again and users sign in again.

With the HTTP transport, UTCP file handling defaults to `SIMPLIFIER_UTCP_FILE_ACCESS=inline`: files are passed by content
and downloads are returned in the tool result, so users can neither read files on the server nor each other's downloads.
Keep `local` only for single-user deployments.

```
SIMPLIFIER_BASE_URL=https://myinstance.simplifier.io
MCP_TRANSPORT=http
MCP_HTTP_HOST=0.0.0.0
MCP_AUTH=oauth
MCP_PUBLIC_URL=https://simplifier-mcp.example.com   # public https origin of this server
MCP_TRUST_PROXY=true                                # behind a reverse proxy / load balancer
```

No `SIMPLIFIER_APITOKEN`/`SIMPLIFIER_TOKEN`/... is needed in this mode.

| Variable | Default | Description |
|---|---|---|
| `MCP_AUTH` | `bearer` if `MCP_HTTP_AUTH_TOKEN` is set, else `none` | `none`, `bearer` or `oauth` |
| `MCP_PUBLIC_URL` | | Public origin of the server (https; http only for localhost). Required for `oauth` |
| `MCP_TRUST_PROXY` | `false` | Trust `X-Forwarded-*` headers (client IPs for rate limiting) |
| `MCP_OAUTH_LOGIN_METHODS` | `apitoken,password,token` | Sign-in options offered on the login page |
| `MCP_OAUTH_ALLOWED_INSTANCES` | `*.simplifier.io,*.simplifier.cloud` | Instances users may choose (host names, `*.` = any sub-domain). Empty: only `SIMPLIFIER_BASE_URL`, no instance field |
| `MCP_OAUTH_SCOPES` | `openid profile email offline_access mcp` | Scopes advertised in the metadata and granted to every registered client (many clients request e.g. `openid` without registering it). Scopes do not restrict anything; permissions come from the Simplifier login |
| `MCP_OAUTH_ACCESS_TOKEN_TTL` | `3600` | Access token lifetime in seconds |
| `MCP_OAUTH_REFRESH_TOKEN_TTL` | `2592000` | Refresh token lifetime in seconds (on refresh the Simplifier credential is re-checked) |

### Add the MCP to claude code ...

**Using node / npx:**
```
claude mcp add simplifier npx @simplifierag/simplifier-mcp@latest --env SIMPLIFIER_APITOKEN=<your personal access token> --env SIMPLIFIER_BASE_URL=https://<yourinstance>-dev.simplifier.cloud
```

**Using Docker:**
```
claude mcp add simplifier-docker docker -- run --rm -i --env SIMPLIFIER_APITOKEN=<your personal access token> --env SIMPLIFIER_BASE_URL=https://<yourinstance>-dev.simplifier.cloud simplifierag/simplifier-mcp:latest
```

If your Simplifier is hosted on premise, then the `SIMPLIFIER_BASE_URL` of your DEV instance will be different from the mentioned schema.

#### After a new login to Simplifier
This only applies if you use `SIMPLIFIER_TOKEN` instead of a personal access token.
With every login to Simplifier your SimplifierToken will change. So you will have to:
 - exit your AI agent (in this example claude),
 - then remove the configuration of the MCP
```
claude mcp remove simplifier
```
 - and then add the MCP again with `--env SIMPLIFIER_TOKEN=<your current simplifier token>` instead of `SIMPLIFIER_APITOKEN` (see upper command) and restart your AI agent

### ...or use this example configuration for claude code to use the MCP
e.g. in a file named .mcp.json placed in the directory, where claude is started.

**Using node / npx:**
```json
{
  "mcpServers":  {
    "simplifier-mcp": {
      "type": "stdio",
      "command": "npx",
      "args": [ 
        "@simplifierag/simplifier-mcp@latest"
      ],
      "env": {
        "SIMPLIFIER_BASE_URL": "https://<yourinstance>-dev.simplifier.cloud",
        "SIMPLIFIER_APITOKEN": "<your personal access token>"
      }
    }
  }
}
```

**Using Docker:**
```json
{
  "mcpServers": {
    "simplifier-docker": {
      "type": "stdio",
      "command": "docker",
      "args": [
        "run",
        "--rm",
        "-i",
        "--env",
        "SIMPLIFIER_APITOKEN",
        "--env",
        "SIMPLIFIER_BASE_URL",
        "simplifierag/simplifier-mcp:latest"
      ],
      "env": {
        "SIMPLIFIER_BASE_URL": "https://<yourinstance>-dev.simplifier.cloud",
        "SIMPLIFIER_APITOKEN": "<your personal access token>"
      }
    }
  }
}
```

### Troubleshooting

If the MCP fails to connect to Simplifier on startup, an error page will open in
your browser with details on the failure and information on how to fix the
problem.
