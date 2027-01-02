# LibrePieces plugins

Plugins for [LibrePieces](https://github.com/librepieces/librepieces), the unofficial community fork of
Activepieces with MIT code only. Every plugin here is written from scratch and is MIT licensed.

| Plugin | What it does | Plan flags it grants |
|---|---|---|
| [`smtp`](plugins/smtp) | Sends every email through the SMTP server in `AP_SMTP_*` | - |
| [`branding`](plugins/branding) | Platform name, colours and logos in the app, the emails and the resume pages | `customAppearanceEnabled` |
| [`api-keys`](plugins/api-keys) | Platform API keys | `apiKeysEnabled` |
| [`audit-log`](plugins/audit-log) | Records and lists platform activity | `auditLogEnabled` |
| [`alerts`](plugins/alerts) | Email alerts on failed flow runs, plus a daily summary | - (flag `SHOW_ALERTS`) |
| [`team-projects`](plugins/team-projects) | More than one project per platform, project limits and concurrency pools | - (limit `billedTeamProjectsLimit`) |
| [`rbac`](plugins/rbac) | Project members and default or custom project roles | `projectRolesEnabled`, `customRolesEnabled` |
| [`sso`](plugins/sso) | Google sign-in, SAML, verified email domains | `ssoEnabled`, `multipleEmailDomainsEnabled` |
| [`scim`](plugins/scim) | SCIM 2.0 user and group provisioning | `scimEnabled` |
| [`embedding`](plugins/embedding) | Signing keys, JWT sign-in for embedded users, allowed embed origins, the embed SDK script | `embeddingEnabled` |
| [`secret-managers`](plugins/secret-managers) | Connection values read from HashiCorp Vault, AWS Secrets Manager, CyberArk Conjur or 1Password | `secretManagersEnabled` |
| [`piece-sets`](plugins/piece-sets) | Which pieces, actions and triggers each project sees, and required actions | `managePiecesEnabled` |
| [`templates`](plugins/templates) | Platform flow templates | `manageTemplatesEnabled` |
| [`event-streaming`](plugins/event-streaming) | Sends platform events to webhook destinations | `eventStreamingEnabled` |
| [`environments`](plugins/environments) | Git sync, project releases and flow approvals | `environmentsEnabled` |
| [`agents`](plugins/agents) | AI chat, memory, agents and the agent flow step | `chatEnabled`, `agentsEnabled` |
| [`global-connections`](plugins/global-connections) | Connections created by platform admins and shared with chosen projects | `globalConnectionsEnabled` |
| [`oauth-apps`](plugins/oauth-apps) | The platform's own OAuth2 apps (client ID and secret) for pieces that sign in with OAuth2 | `managePiecesEnabled` |
| [`usage`](plugins/usage) | The Usage page: plan limits and credits used by project, with no billing | - |
| [`local-authn`](plugins/local-authn) | Forgot password and email verification by emailed link | - |
| [`workers`](plugins/workers) | Worker groups: projects and flows on their own queue and workers | `workerGroupsEnabled` |
| [`mcp-connections`](plugins/mcp-connections) | MCP servers saved once and picked in agents, with the operations each agent may call | - |

LibrePieces pins every plugin here in its `packages/librepieces/plugins/plugins.json`, and its Docker build
installs them. Remove an entry to leave that feature off: without a plugin the feature stays off, as in the
Community Edition.

Every plugin was tested end to end with LibrePieces: see the [test report](docs/test-report.md).

## How a plugin is built

A plugin depends on `@librepieces/plugin-sdk` and nothing else from LibrePieces. It ships a server bundle
and, only when it adds pages, a web bundle, declared in its `package.json`:

```json
"librepieces": { "id": "smtp", "sdk": "^0.2.0", "server": "dist/server.cjs", "web": "dist/web.js" }
```

- `src/server.ts` → `dist/server.cjs`: CommonJS for Node, with every dependency bundled.
- `src/web.tsx` → `dist/web.js`: an ES module; `react`, `react-dom` and `react/jsx-runtime` come from the host.

The server half gets SQL on the LibrePieces database (its own tables and migrations, no ORM), encrypted secrets,
a Redis cache, outbound HTTP through the SSRF filter, routes (under `/api/v1/plugins/<id>`, or on the core
paths with `mount: 'api'`), interval jobs, events, the mailer, plan flags and limits, flag overrides, and the
extension points (access, auth, directory, credentials, pieces, templates, files, projects, agents, oauth2). The web
half adds pages under `/plugins/<id>/...`, sidebar items and translations, and builds its screens with the UI
kit the host passes in.

Since SDK 0.4 a page can also open a WebSocket to its own server half (`ctx.http.websocket` on the server,
`api.websocket` on the page). The host handles the upgrade, the sign-in and the access rule; the plugin owns
what travels over it. See [docs/websockets.md](docs/websockets.md), which includes a noVNC example.

Since SDK 0.5 a settings page can live in Platform Admin instead of the main menu: give the page and its menu item
`placement: 'platform-admin'`, and the item a `group` (`platform`, `integrations`, `resources`, `security`,
`developers`, `operations` or `account`; default `platform`). The page opens at `/platform/plugins/<id><path>` in the
admin layout, and the old `/plugins/<id><path>` redirects there.

```tsx
export default defineWebPlugin({
    id: 'my-plugin',
    pages: [{ path: '', access: 'platform-admin', title: 'My plugin', component: SettingsPage, placement: 'platform-admin' }],
    menu: [{ label: 'My plugin', path: '', access: 'platform-admin', icon: MyIcon, placement: 'platform-admin', group: 'resources' }],
})
```

Since SDK 0.6 a web plugin can also be a source of MCP servers for agents. List it in `agentMcpTools`: the agent's
"Add MCP Server" dialog then starts with a choice between your sources and the manual form, and your `component`
edits the tool. It gets the page props plus `projectId`, the `tool` being edited (or `null`), the names the agent
already uses, and `save` / `cancel`. `save` takes an ordinary MCP tool (`toolName`, `serverUrl`, `auth`); the agent
stores that and the worker calls it like any other server. `owns(tool)` tells the dialog which saved tools your editor
reopens.

```tsx
export default defineWebPlugin({
    id: 'my-plugin',
    agentMcpTools: [{ id: 'saved', label: 'My servers', owns: (tool) => tool.serverUrl.includes('/plugins/my-plugin/mcp/'), component: Editor }],
})
```

A plugin that serves MCP itself should answer on `/api/v1/plugins/<id>/mcp/<key>`: the worker calls that path on its
own API address (127.0.0.1 next to the app, or its `AP_FRONTEND_URL`), never through the ingress. The server half can
resolve secret manager references in its own values with `ctx.credentials.resolve` (SDK 0.6).

A plugin replaces what the removed Enterprise code did, the way it did it: same environment variables, same
endpoints, the screens that already exist. A web part is only for features upstream does not have; so far that is
`mcp-connections`.

## SMTP

| Variable | Description |
|---|---|
| `AP_SMTP_HOST`, `AP_SMTP_PORT`, `AP_SMTP_USERNAME`, `AP_SMTP_PASSWORD` | Required; without all four no email is sent |
| `AP_SMTP_SENDER_EMAIL` | Sender address (defaults to the username) |
| `AP_SMTP_SENDER_NAME` | Sender name |
| `AP_SMTP_TLS_REJECT_UNAUTHORIZED` | `false` accepts a self-signed certificate (fork addition, not in the upstream docs) |

Port 465 uses TLS from the start; other ports upgrade with STARTTLS when the server offers it. A `custom` message
with `replyTo` (agent emails set it to the requesting user) gets a `Reply-To` header.

## Branding

Grants `customAppearanceEnabled`. The platform's name, primary colour and logos (set under Platform → Branding)
then apply to the web app, the emails and the flow resume pages. No variables.

## API keys

`GET/POST /v1/api-keys`, `DELETE /v1/api-keys/:id`, platform admins only. A key is shown once, stored hashed,
and its last use is recorded at most once a minute. No variables.

## Audit log

Records the platform's application events (sign-up, sign-in, password reset and email changes; invitations sent,
accepted and deleted; flow, folder, connection, variable and agent changes; flow runs; project roles, releases and
replacements; authentication and SSO settings; official piece additions) in its own table. Project creation, rename
and deletion, member role changes and removals, and platform user changes have no shared event and are not recorded.
It serves them at `GET /v1/audit-events`. A periodic job removes entries older than the platform's
retention setting. Plugins record their own actions with `ctx.events.emitApplicationEvent` (sso: email domains and
SAML setup; rbac: project roles; environments: releases and flow approvals; embedding: signing keys and managed
sign-in); the host drops an event whose payload does not match the shared schema, so every recorded row renders.

| Variable | Description |
|---|---|
| `AP_AUDIT_LOG_RETENTION_DAYS` | Upper bound on retention, in days, for every platform |
| `AP_AUDIT_LOG_RETENTION_PAUSED` | `true` stops the cleanup |

## Alerts

Serves `/v1/alerts` for the project settings tab. The first failure of a flow on a day sends one email to the
project's alert receivers (and to the flow owner when the project asks for it); later failures that day go into
one summary email the next day. A receiver entered in the new-project dialog is added automatically. Needs a
mailer (the `smtp` plugin).

## Team projects

Lets a platform have more than one team project, with real project deletion, per-project limits and
concurrency pools.

| Variable | Description |
|---|---|
| `AP_TEAM_PROJECTS_LIMIT` | Maximum number of team projects per platform; empty means no limit (fork addition, not in the upstream docs) |

## RBAC

Project members and project roles: the default Admin, Editor and Viewer, plus custom roles. Serves
`/v1/project-members` and `/v1/project-roles`, enforces the role's permissions on every project route and flow
operation, and shows the Members screens. Platform admins act as project Admin and operators as Editor in every
project. No variables.

## SSO

Google sign-in, SAML 2.0, and verified email domains (`/v1/email-domains`, `/v1/sso-providers`).

- A domain is verified with a DNS TXT record `_librepieces-verification.<domain>` whose value the screen shows.
- A SAML provider needs a verified domain. The asserted email must belong to a verified domain of the platform.
- Signed assertions are required, and replays are refused.
- Turning off or deleting the last working sign-in method is refused.

| Variable | Description |
|---|---|
| `AP_GOOGLE_CLIENT_ID`, `AP_GOOGLE_CLIENT_SECRET` | Google OAuth client; without them Google sign-in stays hidden |

The SAML ACS URL to give the identity provider is `<AP_FRONTEND_URL>/api/v1/authn/saml/acs`, and the SP entity id is `Activepieces`, as upstream.

## SCIM

SCIM 2.0 under `/api/v1/scim/v2` (`Users`, `Groups`, `ServiceProviderConfig`, `ResourceTypes`, `Schemas`),
authenticated with a platform API key from the `api-keys` plugin. Users map to platform users; `DELETE`
deactivates them. Groups map to team projects created through SCIM; their members become project members.
Filters support `attr eq "value"` only; bulk, sort and etags are not supported.

| Variable | Description |
|---|---|
| `AP_SCIM_DEFAULT_PROJECT_ROLE` | Role given to group members: `Admin`, `Editor` (default) or `Viewer` |

## Embedding

Signing keys (`/v1/signing-keys`), the token exchange `POST /v1/managed-authn/external-token` (an RS256 JWT
signed with one of those keys, `kid` = key id; the token must carry `exp`, and its `role` must
exist before any user or project is created; a v4 `pieceSet`, or the first of the v3 `piecesTags`, names the
project's piece set, and a key that matches no set falls back to the platform's default set), and `POST /v1/embed-subdomain/allowed-embed-origins`. The embed
SDK script is served at `<AP_FRONTEND_URL>/api/v1/plugins/embedding/sdk.js`: load it from there instead of the
`cdn.activepieces.com` URL the upstream docs show. The custom embed hostname is Cloud
only and not included. No variables.

## Secret managers

Connection values written as `{{<connectionId>|ap_sep_v1|<path>}}` are read from a secret manager when used.
Supported: HashiCorp Vault (AppRole, KV v2), AWS Secrets Manager, CyberArk Conjur and 1Password (service account
token, references `op://vault/item/field` or `op://vault/item/section/field`). Resolved values are cached, encrypted,
for one hour. Vault and Conjur requests go through the SSRF filter, so a manager on a private address needs
`AP_SSRF_ALLOW_LIST`. 1Password runs the official `@1password/sdk` (WebAssembly, inlined into `server.cjs` by
`build.plugins.mjs`, loaded on first use): it talks to 1Password directly, so the token's sign-in address must be a
`1password.com`, `1password.ca` or `1password.eu` host. `npm test` in the plugin folder runs the 1Password tests.

## Piece sets

Named sets of visible pieces, actions and triggers, assigned to projects (`/v1/piece-sets`), with required
actions checked when a flow is published, and piece usage at `GET /v1/pieces/:name/usage`. Changes reach
projects within 30 seconds. No variables.

## Templates

Platform flow templates (`/v1/templates` with type `CUSTOM`): create, update, publish, delete. No variables.

## Event streaming

Turns on the core event destinations (`/v1/event-destinations`): platform events are sent as webhooks to the
URLs you add. No variables.

## Environments

Git sync over SSH (`/v1/git-repos`), project releases from Git, another project or a rollback
(`/v1/project-releases`), project replace for `ap project replace` (`POST /v1/projects/:id/replace`), and flow
approvals for sensitive projects (`/v1/flow-approval-requests`). Approvals
only take effect with the `rbac` plugin, because without roles every member may publish. In a sensitive project a
release or replace that would delete flows is refused (403) unless an approver applies it. See
[plugins/environments/README.md](plugins/environments/README.md).

| Variable | Description |
|---|---|
| `AP_SSRF_ALLOW_LIST` | Git hosts on private addresses are refused unless listed here (host, IP or CIDR) |

The server needs `git` and `ssh` on its `PATH`.

## Agents

AI chat with memory and personalization, agents (`/v1/agents`), agent runs and the agent flow step. Tools can
run piece actions, flows and knowledge base searches, list and check connections (`ap_discover_action_auth`,
`ap_revalidate_connection`, the chat connection picker), read data (`ap_explore_data`), list resources across
projects, run code (`ap_run_code`, in the same sandbox as code steps) and send email (`ap_send_email`, through the
host mailer: only when SMTP is set up; emailing anyone but the user needs their approval in the chat, 30 emails per
user per hour). MCP servers on agents are checked by the core
`POST /v1/projects/:projectId/agent-tools/mcp/validate`. Web search, scraping and image tools come
from Platform → AI → Capabilities. Agent changes and actions run by agents go to the audit log. Needs an AI provider
set up under Platform → AI and a worker. Chat attachments are stored in the core `file` table and deleted with
their conversation. Saving an agent without `goLive: false` publishes its draft, like the agent page expects.

| Variable | Description |
|---|---|
| `AP_WORKER_CONCURRENCY` | Set it to `2` or more on the worker. An agent run holds a worker slot for the whole turn, and its piece, code, synchronous flow and connection tools each need a second slot. When every slot holds an agent run, those tools wait 20 seconds and then fail with a message asking for more slots, instead of hanging |
| `AP_SSRF_ALLOW_LIST` | Set it on the **worker** as well as the app. MCP servers and web search (SearXNG) are called from the worker process, which reads only its own environment; the app forwards the list to sandboxes, not to the worker |

Agent evals (`packages/server/worker/test/lib/agent-eval/live`): set `AP_API_KEY` on the server; the harness calls
`GET /v1/agents/eval/sandbox-platform`, `POST /v1/agents/eval/turn/start` and
`GET /v1/agents/eval/conversations/:id/state` with that key in the `api-key` header. Turns run as the owner of the
oldest platform; without `AP_API_KEY` these routes answer 404.

## Workers

Turns on worker groups (Platform Admin → Workers → Worker groups, `/v1/worker-groups`). A group is a label:
start workers with `AP_WORKER_GROUP_ID=<label>` (and `AP_WORKER_GROUP_SCOPE=project` or `flow`,
and `AP_REUSE_SANDBOX` set to `true` or `false`), then move projects or pin flows to it. Their
flow and webhook runs go to `project-<label>-jobs` / `flow-<label>-jobs` and only those workers take them.
Project concurrency limits on that page need `AP_PROJECT_RATE_LIMITER_ENABLED=true` on the app.
Platform-scope dedicated workers and execution priority are Cloud features and are not included.

## Global connections

Platform admins create app connections at platform scope (Platform Admin → Connections, `/v1/global-connections`,
also with an API key) and choose the projects that may use them. Flows in those projects pick and run them like
their own connections; project members cannot edit or delete them. The new and edit project dialogs set which
global connections a project gets. Platform OAuth2 apps are the `oauth-apps` plugin. No variables.

## OAuth2 apps

Override OAuth2 apps: under Platform Admin → Catalogue → Pieces, a piece that signs in with OAuth2 can use the
platform's own app instead of each person's. `GET /v1/oauth-apps` (any platform user: the connection dialog needs the
client IDs), `POST /v1/oauth-apps` (`pieceName`, `clientId`, `clientSecret`; one app per piece, saving again replaces
it) and `DELETE /v1/oauth-apps/:id` (platform admins, also with an API key). The client secret is stored encrypted in
the core `oauth_app` table and never returned. Connections of type `PLATFORM_OAUTH2` claim and refresh their tokens
through the plugin, with the stored secret, and the token requests go through the SSRF filter (a token endpoint on a
private address needs `AP_SSRF_ALLOW_LIST`). A connection whose app was deleted, or whose client ID changed, fails
its next refresh with `invalid_grant` and turns to error: reconnect it. Give the provider the Redirect URL the
sheet shows. Needs SDK 0.3. No variables.

## Usage

Serves the Usage page (Platform Admin → Usage, `/v1/platform-billing/info` and
`/v1/platform-billing/projects-usage`): the Credits and Users cards, and credits used by project. The
Active Flows and Team Projects cards appear only when the plan sets a limit for them (`activeFlowsLimit`,
`billedTeamProjectsLimit`); with no limit the Usage screen hides them.
It records the credits the core charges, the same rule upstream bills by: 1 per
production run, plus AI, chat and MCP credits. Calls with your own AI provider key cost 0 credits, as upstream.
The Credits card counts the current calendar month (UTC); it shows Unlimited because no credit limit is
enforced. Nothing is billed and nothing blocks a run. The Billing page, plans, top-ups and license keys stay off.
Credits are recorded from the moment the plugin is installed, not backfilled. No variables.

## Local authentication

Serves `POST /v1/authn/local/reset-password` and `POST /v1/authn/local/verify-email`, the two halves the core
lacks: the core already answers `POST /v1/otp` and emails the link through the `smtp` plugin, so install both.
The link's code is the core OTP (same table, expiry and guess limits); a wrong, used or expired code answers
`410 INVALID_OTP`, the same for an unknown account. A reset replaces the password, signs out every session and
records `user.password.reset`; a verification records `user.email.verified`. Both are rate limited like sign-in
(`AP_API_RATE_LIMIT_AUTHN_MAX`, `AP_API_RATE_LIMIT_AUTHN_WINDOW`). Sign-up is unchanged: on Community a new account
is verified at once. The sign-in page shows "Forgot your password?" once SMTP is configured.

## MCP connections

A new feature with no upstream counterpart, so it has its own page: Platform Admin, Integrations, MCP connections.

- A **connection** is an MCP server (streamable HTTP) saved once: a name, the projects it is for (all, or one), the
  URL and its authentication (none, a bearer token or headers). Secrets are stored encrypted and never sent back to
  the page; a value can be a secret manager reference, resolved on every call. Saving checks the server and lists
  its operations. Only the operations you enable can be given to agents, and a new operation starts disabled.
- In an agent, **Add MCP Server → Saved MCP connection** picks a connection and the enabled operations that agent
  may call. The agent gets its own URL (`/api/v1/plugins/mcp-connections/mcp/<id>`) and token, not the server's
  secret. The page lists which agents use a connection, with their last use, and revokes any of them.
- Calls go through the plugin: it lists only the operations both enabled and granted, refuses any other call before
  it reaches the server, adds the real credentials, and opens a new server session when the old one expired. The
  worker reaches it on the internal API address. Requests to the server go through the SSRF filter; a server on a
  private address needs `AP_SSRF_ALLOW_LIST`.

## Development

Clone this repository next to `librepieces`. The SDK comes from that clone:

```sh
cd ../librepieces && node packages/librepieces/plugin-sdk/build.mjs
cd ../librepieces-plugins && bun install
bun run typecheck
bun run watch            # or: bun run build
```

Then point LibrePieces at your local build in `packages/librepieces/plugins/plugins.local.json`:

```json
{ "plugins": { "smtp": "../../../../librepieces-plugins/plugins/smtp" } }
```

and run `node packages/librepieces/plugins/install.mjs --watch` there. Restart the api after a server change;
the web app reloads on its own.

## Releases

Push a tag `<id>-v<version>` (for example `smtp-v0.1.0`) that matches the plugin's `package.json`. The release
workflow builds the plugin, packs it, and attaches the `.tgz` and its sha256 to a GitHub release. The release
notes carry the entry to add to `plugins.json` in LibrePieces.
