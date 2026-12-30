# End-to-end test report

This report covers the first full test of LibrePieces with all 20 plugins installed, through the API and the
web app in a browser. Every finding was fixed and tested again before this report was written, unless it is
listed under [Known limitations](#known-limitations).

- LibrePieces: branch `feat/plugins-wave` (upstream base 0.95.0), plugin SDK 0.2.0.
- Plugins: branch `feat/plugins-wave`, every plugin in this repository.
- Result: **all areas pass**. The last verification round passed 13 of 13 checks.

## How it was tested

| | |
|---|---|
| Edition | Community (`AP_EDITION=ce`), every plan flag granted by the plugins |
| Database | PGlite; Redis for queues and cache |
| Worker | One standalone worker, `AP_WORKER_CONCURRENCY=4`, Deno for code steps |
| Pieces | The 17 development pieces, built |
| Email | A local SMTP server that stores every message |
| External services | Local fakes: an OpenAI-compatible LLM, an MCP server, SearXNG, HashiCorp Vault, a git server over SSH and webhook receivers |
| Browser | Chromium (Playwright) and Chrome, as platform admin, project member and anonymous visitor, in English, Portuguese and Arabic, on desktop and mobile sizes |

The test ran in four rounds:

1. **Eight area testers**: authentication, projects and members, flows, administration, environments, AI,
   security and a crawl of every page.
2. **Fixes** for what they found, each one reviewed.
3. **Four retesters** on the fixed areas, with all pieces built.
4. **A final verification** of every fix, plus a smoke test of the whole app.

Unit tests: audit-log 7 of 7, secret-managers 12 of 12. Typecheck and build of every plugin: clean.

## Results by plugin

### smtp

Pass. Invitations, password resets, flow alerts, the daily summary and agent emails were all delivered through
`AP_SMTP_*`. An agent email carries `Reply-To` set to the requesting user. With email off, actions that need email
answer 409 rather than failing silently.

### branding

Pass. Name, primary colour, logo, icon and favicon apply to the sign-in page, the sidebar, emails and the resume
pages. Text in emails is escaped. A bad file is refused (409), another platform's settings are refused (400) and
a member gets 403. Logos stored with an upstream CDN address are served from the app instead.

When the logo is the default one, email headers show the platform name as text. This is by design.

### api-keys

Pass. A key is created and shown once, used on platform routes including `/v1/projects` and `GET /v1/projects/:id`,
then revoked. Its last use is recorded.

### audit-log

Pass. Events are recorded for:

- sign-in, sign-up, password reset and invitations;
- flows, folders, connections, variables and agents;
- flow runs;
- roles, releases, project replacements, SSO settings, approvals and embedding.

The filters and retention work. A page is capped at 100 entries.

Fixed:
- Dates were stored in a form that listed as "Invalid Date". They are now ISO.
- An accepted invitation had no actor. It now records the invitee's email when no user exists yet.
- Worker events carry their project.

### alerts

Pass. A failed run emails the project's alert receivers. The owner can turn alerts off.

Fixed:
- A receiver that is not an email address was accepted. It now gets 400.
- The alert email included the raw serialized error, with server paths. It now holds only the error message,
  capped at 1000 characters, or a generic sentence when no message can be read.

### team-projects

Pass. Projects can be created, renamed, given an icon and a concurrency pool, switched between and deleted.
The 409 rules hold. A deleted project is removed for good within seconds, whether its flows were deleted first or
not. That fix is in the LibrePieces layer.

Fixed: the Active Users column counted every user of the platform. It now counts the project's active members.

### rbac

Pass. Members are invited by email, accept, change role and are removed. The built-in Viewer and Editor roles
are read-only where they should be, in the API and in the web app. Custom roles can be created, edited, assigned
and deleted; a duplicate is refused and built-in roles cannot be changed.

Fixed:
- Unknown permissions were accepted in a custom role. They now get 400.
- A Viewer saw enabled edit menus.
- A Viewer's git panel retried a 403 in a loop.

### sso

Pass for everything that can run without an identity provider: SAML settings are validated (certificate, XML,
binding, SSRF), the Google toggle works, and email domains are managed. A full SAML or Google sign-in was not
tested.

### scim

Pass. SCIM 2.0 users and groups work end to end: a group becomes a team project. Request sizes are bounded.

Fixed: a request without a key got 403. It now gets 401 with a SCIM error body.

### embedding

Pass. Signing keys work, and JWT sign-in for embedded users passed with six negative cases. The embed SDK script
and allowed origins work.

Fixed:
- A token without `exp` is now refused.
- Claims are checked before the user is created.
- The token exchange is rate limited.

### secret-managers

Pass. HashiCorp Vault (AppRole, KV v2) works: a reference in a connection resolved to the secret inside a running
flow. AWS Secrets Manager, CyberArk Conjur and 1Password give clear errors when they cannot connect. A real
1Password account was not tested.

Fixed: a `projectId` given twice now gets 400.

### piece-sets

Pass. Piece sets can be created, can block pieces and can be assigned to projects. A piece set name is now
bounded. Deleting a piece set no longer refetches it and gets a 404.

Required actions were not testable: development pieces are not in the piece catalog.

### templates

Pass. Platform templates can be edited and deleted in bulk, and a member gets 403. An anonymous visitor on the
templates page is sent to sign-in instead of seeing a crash.

### event-streaming

Pass. A test event and real flow, run and folder events reached a webhook destination. Validation works and a
member gets 403.

In a deployment with a separate worker, the worker needs its own `AP_SSRF_ALLOW_LIST` to reach private addresses.

### environments

Pass for:

- **Git sync** over SSH: connect, push everything, push from the builder, edit in the repository, diff and apply,
  deletions, conflicts and disconnect. Bad URLs, injection, SSRF, a bad key and another project's repository are
  refused.
- **Project releases**: diff, apply, selected flows, rollback and paging.
- **Approvals**: request, approve, reject and withdraw.
- **Project replace** from the CLI: create, an unchanged rerun, a concurrent 409, a preflight 422 and auth.

Fixed:
- Deleting a flow through a release or a replace skipped approvals in a sensitive project. It now gets 403.
- A retried release created a duplicate. A second release in progress now gets 409.
- Git errors showed temporary paths.
- Flow files in the repository carried internal database columns.
- `--json` output from the CLI started with dotenv log lines.

### agents

Pass for:

- AI providers: connect, list models, delete;
- chat streaming with file attachments, and listing, renaming and deleting chats;
- memory and the code, email and flow-action tools;
- MCP servers and piece tools;
- agents across projects and evals;
- the Ask AI and Run Agent steps in a flow.

Fixed:
- A chat attachment had an unknown file type.
- Publishing an agent did not make it live.
- Agent emails had no `Reply-To`.
- Agent audit events had no project.
- Listing agents for a project the user cannot read now gets 403.
- With one worker slot, an agent's nested tool jobs waited forever. They now fail after 20 seconds with an error
  that says to raise `AP_WORKER_CONCURRENCY`.

Answer quality was not judged, since the test used a fake model.

### global-connections

Pass. A platform admin creates a connection, renames it, shares it with chosen projects and removes it, from the
API and the web app. A project's builder offers it, and a step tested with it.

### usage

Pass. Credits per project match the runs, and the date range works. Bad input gets 400 and a member gets 403.
The billing page, which needs the upstream cloud, is hidden and sends visitors to Usage.

### local-authn

Pass. The forgot-password flow works end to end: the old session expires and the response does not reveal
whether an account exists. Email verification works.

### workers

Pass. Worker groups can be created, flows can be moved to a group or pinned to one, and a group with no workers
shows its runs waiting. The workers page lists the running worker and its concurrency.

## LibrePieces layer

These fixes are in LibrePieces itself, not in a plugin. They were found by the same tests.

- **Malformed input.** NUL and control characters in a path, or `%00` in a query, made core routes fail with 500.
  They now get 400 from one request guard.
- **Project deletion.** Deleting a project now deletes its flows first, so the project is always removed for good.
- **Upstream links hidden.** Community links, the translation link, privacy and terms links and release links
  pointed to the upstream project. They are now hidden or point to LibrePieces.
- **Branding.** The version check, outbound user agents and error texts no longer use the upstream name. The
  wordmark on the sign-in page fits its box.
- **AI settings.** The settings were not shown again after a reload.
- **Private pieces.** The upload tab is available when the piece-sets plugin is installed.
- **Billing.** The page is hidden in the Community Edition.

The security tester checked about 105 routes as anonymous, admin, member, API key and embedded user. The final
round found no access change and no critical or high finding. A crawl of 224 pages as admin, member and anonymous
visitor found no server error and no upstream brand on screen.

## Known limitations

| Limitation | Why it stays |
|---|---|
| An agent needs `AP_WORKER_CONCURRENCY` of 2 or more | Its tools run as jobs on the same worker. Sharing the slot would stall jobs, so the run fails fast instead. |
| A separate worker reads only its own `AP_SSRF_ALLOW_LIST` | This is upstream behaviour. Set it on the worker too. |
| In development mode on Windows, publishing sometimes fails with `EPERM` | Upstream engine cache. Retry. Linux and Docker are not affected. |
| Installing a private piece fails on Windows paths | Upstream. |
| Full SAML and Google sign-in, a real 1Password account | Not testable without those services |
| Documentation links go to the upstream docs; piece icons come from the upstream CDN | Same product. The icons are piece metadata. |
| Arabic is incomplete; some React warnings show in the console | Upstream |
