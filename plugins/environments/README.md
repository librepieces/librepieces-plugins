# environments

Git sync and project releases. Serves the same REST API the web app's environment screens call (`/v1/git-repos`, `/v1/project-releases`) and grants the `environmentsEnabled` plan flag.

## Git sync

- SSH remotes only (`git@host:path`). The key is checked with `git ls-remote` when the repository is connected and stored in `git_repo."sshPrivateKey"` sealed with the server key.
- Every Git command runs the system `git` in a temporary folder with a temporary key file (`0600`) and an empty `known_hosts` (`StrictHostKeyChecking=accept-new`); the folder is deleted afterwards.
- Like the server's outbound HTTP filter, a remote host that resolves to a private (`10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `fc00::/7`), loopback, link-local or metadata address is refused unless `AP_SSRF_ALLOW_LIST` (comma-separated) lists the host name, its IP or a CIDR that contains it. SSH connects to the address that was checked (the host name is kept as `HostKeyAlias`), so DNS cannot change it in between. For a self-hosted Git server on a private network, add it to `AP_SSRF_ALLOW_LIST`.
- Only published flows are pushed (their published version); pushing a selection that includes an unpublished flow is refused. Deleting a flow or a table removes its file and commits, in the background, when the repository uses a `DEVELOPMENT` branch.

## Repository layout

Everything lives under the folder named by the repository's `slug`:

```
<slug>/
  flows/<externalId>.json        a published flow, including its published version and "folderExternalId"
  tables/<externalId>.json       a table and its fields (no rows)
  folders/<externalId>.json      { externalId, displayName, displayOrder }
  connections/<externalId>.json  { externalId, pieceName, displayName } (no credentials)
```

An external id that is not a safe file name is stored as `x-<sha256 prefix>.json`; the id inside the file is what counts. "Push everything" rewrites the four folders and leaves a `.gitkeep` in each, so an empty folder means "nothing of this kind" rather than "unknown".

## Releases

A release makes the current project match a source: the Git branch (`GIT`), another project of the same platform (`PROJECT`, `targetProjectId` is the source) or an earlier release (`ROLLBACK`).

- Flows, tables and connections are matched by external id. Missing flows and tables are created, changed ones updated (flows are imported and published with the source status), and those absent from the source are deleted. A kind the source does not carry (for example a `tables/` folder that was never pushed) is left alone.
- Connections are created as placeholders (`MISSING`, to be reconnected) or renamed; they are never deleted. Folders are created or renamed, never deleted.
- `selectedFlowsIds` filters the flow changes; table, folder and connection changes always apply.
- After applying, the project's state is stored as a `PROJECT_RELEASE` file and recorded in `project_release`; a rollback restores that state.

## Project replace

`POST /v1/projects/:id/replace` serves the CLI's `ap project replace`: the body is the CLI's `ProjectReplaceRequest` (`schemaVersion: 1`, `sourceActivepiecesVersion`, `flows`, `tables`, `folders`, `connections`, `requiredPieces`). It needs `WRITE_PROJECT_RELEASE` on the project, from a user or a platform API key of the project's platform.

1. A per-project fail-fast lock: while another replace runs on the project the answer is `409 REPLACE_IN_PROGRESS`.
2. Preflight, no writes: `422 { errors }` with `AP_VERSION_MISMATCH` (destination has another major version or is older than the source), `PIECE_VERSION_MISMATCH` (a required piece version is neither available nor an installable exact, `~` or `^` version) and `CONNECTION_PIECE_MISMATCH` (a destination connection with the same external id is for another piece).
3. Install: every required piece not available at a satisfying version is installed from npm as a platform piece (the `~`/`^` base version). Any failure answers `502 { failures }` before other writes.
4. Apply: the project is made to mirror the request. Flows, tables and folders absent from the source are deleted; connections are created as `MISSING` placeholders or renamed, never deleted. Table rows are never copied. A table whose request carries no `status`/`trigger` keeps the destination's.
5. `200` when every item applied, `207` when some failed, with `{ applied (created/updated/deleted/unchanged per kind), failed, connectionsAwaitingAuthorization, piecesInstalled, durationMs }`; a `project.replaced` application event (audit log) is emitted only then.

A flow's folder is found by its `folderExternalId`, or else by a request folder whose external id equals the flow's `folderId`; otherwise the flow lands outside any folder.

## Flow approvals

In a project marked **Sensitive**, publishing needs approval. A user without `PUBLISH_SENSITIVE_FLOW_ACCESS` who publishes gets a `PENDING` row in `flow_approval_request` (core table) instead of a published flow; the draft is locked, and a new request replaces the one already waiting for that flow. Publishing without the permission is never done directly: the server's publish hook routes it to a request.

- `GET /v1/flow-approval-requests?projectId&state&flowVersionId&cursor&limit` (`READ_FLOW`)
- `POST /v1/flow-approval-requests/:id/approve` (`PUBLISH_SENSITIVE_FLOW_ACCESS`): publishes the requested version with the requested status
- `POST /v1/flow-approval-requests/:id/reject` `{ reason? }` (`PUBLISH_SENSITIVE_FLOW_ACCESS`): unlocks the version again
- `POST /v1/flow-approval-requests/:id/withdraw` (submitter or approver): deletes the request and unlocks the version

Releases into a sensitive project follow the same rule: a release by a user without the permission leaves approval requests behind. With the Community access rules every project member has every permission, so approval only bites once project roles are in place.
