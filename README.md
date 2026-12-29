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
| [`secret-managers`](plugins/secret-managers) | Connection values read from HashiCorp Vault, AWS Secrets Manager or CyberArk Conjur | `secretManagersEnabled` |
| [`piece-sets`](plugins/piece-sets) | Which pieces, actions and triggers each project sees, and required actions | `managePiecesEnabled` |
| [`templates`](plugins/templates) | Platform flow templates | `manageTemplatesEnabled` |
| [`event-streaming`](plugins/event-streaming) | Sends platform events to webhook destinations | `eventStreamingEnabled` |
| [`environments`](plugins/environments) | Git sync, project releases and flow approvals | `environmentsEnabled` |
| [`agents`](plugins/agents) | AI chat, memory, agents and the agent flow step | `chatEnabled`, `agentsEnabled` |

Install only the plugins you want. Without a plugin the feature stays off, as in the Community Edition.

## How a plugin is built

A plugin depends on `@librepieces/plugin-sdk` and nothing else from LibrePieces. It ships two bundles,
declared in its `package.json`:

```json
"librepieces": { "id": "smtp", "sdk": "^0.2.0", "server": "dist/server.cjs", "web": "dist/web.js" }
```

- `src/server.ts` → `dist/server.cjs`: CommonJS for Node, with every dependency bundled.
- `src/web.tsx` → `dist/web.js`: an ES module; `react`, `react-dom` and `react/jsx-runtime` come from the host.

The server half gets SQL on the LibrePieces database (its own tables and migrations, no ORM), encrypted secrets,
a Redis cache, outbound HTTP through the SSRF filter, routes (under `/api/v1/plugins/<id>`, or on the core
paths with `mount: 'api'`), interval jobs, events, the mailer, plan flags and limits, flag overrides, and the
extension points (access, auth, directory, credentials, pieces, templates, files, projects, agents). The web
half adds pages under `/plugins/<id>/...`, sidebar items and translations, and builds its screens with the UI
kit the host passes in.

A plugin replaces what the removed Enterprise code did, the way it did it: same environment variables, same
endpoints, the screens that already exist. A web part is only for features upstream does not have. None of the
plugins below has one.

## SMTP

| Variable | Description |
|---|---|
| `AP_SMTP_HOST`, `AP_SMTP_PORT`, `AP_SMTP_USERNAME`, `AP_SMTP_PASSWORD` | Required; without all four no email is sent |
| `AP_SMTP_SENDER_EMAIL` | Sender address (defaults to the username) |
| `AP_SMTP_SENDER_NAME` | Sender name |
| `AP_SMTP_TLS_REJECT_UNAUTHORIZED` | `false` accepts a self-signed certificate |

Port 465 uses TLS from the start; other ports upgrade with STARTTLS when the server offers it.

## Branding

Grants `customAppearanceEnabled`. The platform's name, primary colour and logos (set under Platform → Branding)
then apply to the web app, the emails and the flow resume pages. No variables.

## API keys

`GET/POST /v1/api-keys`, `DELETE /v1/api-keys/:id`, platform admins only. A key is shown once, stored hashed,
and its last use is recorded at most once a minute. No variables.

## Audit log

Records the platform's application events (sign-ins, flow, connection, project and member changes) in its own
table and serves them at `GET /v1/audit-events`. A periodic job removes entries older than the platform's
retention setting.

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
| `AP_TEAM_PROJECTS_LIMIT` | Maximum number of team projects per platform; empty means no limit |

## RBAC

Project members and project roles: the default Admin, Editor and Viewer, plus custom roles. Serves
`/v1/project-members` and `/v1/project-roles`, enforces the role's permissions on every project route and flow
operation, and shows the Members screens. Platform admins and operators act as project admins. No variables.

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
signed with one of those keys, `kid` = key id), and `POST /v1/embed-subdomain/allowed-embed-origins`. The embed
SDK script is served at `<AP_FRONTEND_URL>/api/v1/plugins/embedding/sdk.js`. The custom embed hostname is Cloud
only and not included. No variables.

## Secret managers

Connection values written as `{{<connectionId>|ap_sep_v1|<path>}}` are read from a secret manager when used.
Supported: HashiCorp Vault (AppRole, KV v2), AWS Secrets Manager and CyberArk Conjur. 1Password is listed in the
screen but not supported yet; connecting to it fails. Resolved values are cached, encrypted, for one hour.
Requests go through the SSRF filter, so a manager on a private address needs `AP_SSRF_ALLOW_LIST`.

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
(`/v1/project-releases`), and flow approvals for sensitive projects (`/v1/flow-approval-requests`). Approvals
only take effect with the `rbac` plugin, because without roles every member may publish. See
[plugins/environments/README.md](plugins/environments/README.md).

| Variable | Description |
|---|---|
| `AP_SSRF_ALLOW_LIST` | Git hosts on private addresses are refused unless listed here (host, IP or CIDR) |

The server needs `git` and `ssh` on its `PATH`.

## Agents

AI chat with memory and personalization, agents (`/v1/agents`), agent runs and the agent flow step. Tools can
run piece actions, flows and knowledge base searches; some tools (email, code, data exploration) are not
available yet. Needs an AI provider set up under Platform → AI and a worker. No variables.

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
