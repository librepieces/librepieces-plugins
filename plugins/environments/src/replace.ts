import { FolderSnapshot, PieceAvailability, pluginError, PluginRequest, PluginResponse, PluginRoute, ProjectContentError, ProjectContentOperation, ProjectStateSnapshot, ServerContext } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'
import { FlowApprovals } from './approvals'
import { common, ScopedPrincipal } from './common'
import { projectDiff } from './diff'
import { schemas, StoredState } from './schemas'

export function projectReplace({ ctx, approvals }: { ctx: ServerContext, approvals: FlowApprovals }): PluginRoute[] {
    const assertProjectOfPlatform = async ({ principal }: { principal: ScopedPrincipal }): Promise<void> => {
        const rows = await ctx.database.query({
            sql: 'SELECT "id" FROM "project" WHERE "id" = $1 AND "platformId" = $2 AND "deleted" IS NULL',
            params: [principal.projectId, principal.platformId],
        })
        if (rows.length === 0) {
            throw common.notFound({ entityType: 'project', entityId: principal.projectId })
        }
    }

    const preflight = async ({ body, target, availability }: { body: ReplaceBody, target: ProjectStateSnapshot, availability: PieceAvailability[] }): Promise<PreflightError[]> => {
        const destVersion = ctx.projects.pieces.currentRelease()
        const versionErrors: PreflightError[] = versionsCompatible({ source: body.sourceActivepiecesVersion, dest: destVersion })
            ? []
            : [{
                kind: 'AP_VERSION_MISMATCH',
                sourceVersion: body.sourceActivepiecesVersion,
                destVersion,
                message: `The destination runs ${destVersion}; it needs the same major version as the source (${body.sourceActivepiecesVersion}) and must not be older`,
            }]
        const pieceErrors = availability
            .filter((piece) => piece.resolvedVersion === null && piece.installableVersion === null)
            .map((piece): PreflightError => ({
                kind: 'PIECE_VERSION_MISMATCH',
                pieceName: piece.name,
                sourceVersion: piece.version,
                destVersion: latestOf({ versions: piece.installedVersions }) ?? '',
            }))
        const targetConnections = new Map(target.connections.map((connection) => [connection.externalId, connection]))
        const connectionErrors = body.connections.flatMap((connection): PreflightError[] => {
            const current = targetConnections.get(connection.externalId)
            if (current === undefined || current.pieceName === connection.pieceName) {
                return []
            }
            return [{ kind: 'CONNECTION_PIECE_MISMATCH', externalId: connection.externalId, expectedPieceName: connection.pieceName, foundPieceName: current.pieceName }]
        })
        return [...versionErrors, ...pieceErrors, ...connectionErrors]
    }

    const installMissing = async ({ body, availability, platformId }: { body: ReplaceBody, availability: PieceAvailability[], platformId: string }): Promise<{ installed: InstalledPiece[], failures: InstallFailure[] }> => {
        const missing = availability.flatMap((piece) => {
            const required = body.requiredPieces.find((candidate) => candidate.name === piece.name && candidate.version === piece.version)
            if (piece.resolvedVersion !== null || piece.installableVersion === null || required === undefined) {
                return []
            }
            return [{ name: piece.name, version: piece.installableVersion, pieceType: required.pieceType }]
        })
        const results = await Promise.all(missing.map(async (piece) => ({ piece, result: await ctx.projects.pieces.install({ platformId, name: piece.name, version: piece.version }) })))
        return {
            installed: results.flatMap(({ piece, result }) => (result.ok ? [{ name: result.name, version: result.version, pieceType: piece.pieceType }] : [])),
            failures: results.flatMap(({ piece, result }) => (result.ok ? [] : [{ pieceName: piece.name, version: piece.version, pieceType: piece.pieceType, message: result.message }])),
        }
    }

    const awaitingAuthorization = async ({ principal, externalIds }: { principal: ScopedPrincipal, externalIds: string[] }): Promise<ConnectionAwaiting[]> => {
        if (externalIds.length === 0) {
            return []
        }
        const rows = await ctx.database.query({
            sql: `SELECT "externalId", "pieceName", "displayName" FROM "app_connection"
                  WHERE "platformId" = $1 AND $2 = ANY("projectIds") AND "status" = 'MISSING' AND "externalId" = ANY($3)
                  ORDER BY "displayName"`,
            params: [principal.platformId, principal.projectId, externalIds],
        })
        return rows.map((row) => ConnectionRow.parse(row))
    }

    const replace = async ({ body, principal, request }: { body: ReplaceBody, principal: ScopedPrincipal, request: PluginRequest }): Promise<PluginResponse> => {
        const startedAt = Date.now()
        const target = await ctx.projects.exportState({ projectId: principal.projectId })
        const availability = await ctx.projects.pieces.availability({
            platformId: principal.platformId,
            pieces: body.requiredPieces.map((piece) => ({ name: piece.name, version: piece.version })),
        })
        const errors = await preflight({ body, target, availability })
        if (errors.length > 0) {
            return { status: 422, body: { errors } }
        }
        const source = sourceState({ body, target })
        const diff = projectDiff.compute({ source, target })
        const operations = [
            ...projectDiff.operationsFor({ diff, selectedFlowsIds: null }).filter((operation) => operation.kind !== 'folder'),
            ...folderOperations({ source: source.folders, target: target.folders }),
        ]
        await approvals.assertCanDeleteFlows({ principal, operations })
        const { installed, failures } = await installMissing({ body, availability, platformId: principal.platformId })
        if (failures.length > 0) {
            ctx.log.warn('Project replace aborted, piece install failed', { projectId: principal.projectId, failures: failures.length })
            return { status: 502, body: { failures } }
        }
        const result = await ctx.projects.applyOperations({ projectId: principal.projectId, userId: principal.userId, operations })
        const applied = countApplied({ source, operations, errors: result.errors })
        const failed = result.errors.map((error) => ({ kind: error.kind, externalId: error.externalId, op: error.op.toUpperCase(), error: error.message }))
        const connectionsAwaitingAuthorization = await awaitingAuthorization({ principal, externalIds: body.connections.map((connection) => connection.externalId) })
        const durationMs = Date.now() - startedAt
        ctx.log.info('Project replaced', { projectId: principal.projectId, operations: operations.length, failed: failed.length, piecesInstalled: installed.length, durationMs })
        ctx.events.emitApplicationEvent({
            action: 'project.replaced',
            data: {
                sourceActivepiecesVersion: body.sourceActivepiecesVersion,
                applied,
                failedCount: failed.length,
                outcome: failed.length === 0 ? 'SUCCESS' : 'PARTIAL_FAILURE',
                durationMs,
            },
            actor: { request },
        })
        return {
            status: failed.length === 0 ? 200 : 207,
            body: { applied, failed, connectionsAwaitingAuthorization, piecesInstalled: installed, durationMs },
        }
    }

    return [
        {
            method: 'POST',
            path: '/projects/:id/replace',
            mount: 'api',
            access: { project: { permission: 'WRITE_PROJECT_RELEASE', from: { param: 'id' } } },
            principals: ['user', 'api-key'],
            handler: async (request) => {
                const principal = common.principalOf({ request })
                common.assertSameProject({ principal, projectId: request.params.id ?? '' })
                const body = common.parse({ schema: ReplaceBody, value: request.body })
                await assertProjectOfPlatform({ principal })
                const outcome = await ctx.projects.tryExclusive({
                    projectId: principal.projectId,
                    name: 'replace',
                    fn: async () => replace({ body, principal, request }),
                })
                if (!outcome.acquired) {
                    throw pluginError({ status: 409, code: 'REPLACE_IN_PROGRESS', params: { message: 'Another replace is running on this project', projectId: principal.projectId } })
                }
                return outcome.value
            },
        },
    ]
}

function sourceState({ body, target }: { body: ReplaceBody, target: ProjectStateSnapshot }): SourceState {
    const folderExternalIds = new Set(body.folders.map((folder) => folder.externalId))
    const targetTables = new Map(target.tables.map((table) => [table.externalId, table]))
    return {
        flows: body.flows.map((flow) => ({
            ...flow,
            folderExternalId: flow.folderExternalId ?? (flow.folderId !== null && folderExternalIds.has(flow.folderId) ? flow.folderId : null),
        })),
        tables: body.tables.map((table) => {
            const current = targetTables.get(table.externalId)
            return {
                ...table,
                status: table.status ?? current?.status ?? null,
                trigger: table.trigger ?? current?.trigger ?? null,
            }
        }),
        folders: body.folders,
        connections: body.connections,
    }
}

function folderOperations({ source, target }: { source: FolderSnapshot[], target: FolderSnapshot[] }): ProjectContentOperation[] {
    const targetByExternalId = new Map(target.map((folder) => [folder.externalId, folder]))
    const sourceExternalIds = new Set(source.map((folder) => folder.externalId))
    const upserts = source.flatMap((folder): ProjectContentOperation[] => {
        const current = targetByExternalId.get(folder.externalId)
        if (current !== undefined && current.displayName === folder.displayName && current.displayOrder === folder.displayOrder) {
            return []
        }
        return [{ kind: 'folder', op: current === undefined ? 'create' : 'update', folder }]
    })
    const deletions = target
        .filter((folder) => !sourceExternalIds.has(folder.externalId))
        .map((folder): ProjectContentOperation => ({ kind: 'folder', op: 'delete', externalId: folder.externalId }))
    return [...upserts, ...deletions]
}

function countApplied({ source, operations, errors }: { source: SourceState, operations: ProjectContentOperation[], errors: ProjectContentError[] }): Applied {
    const failedKeys = new Set(errors.map((error) => keyOf({ kind: error.kind, op: error.op, externalId: error.externalId })))
    const count = ({ kind, op }: { kind: ProjectContentOperation['kind'], op: ProjectContentOperation['op'] }): number => operations
        .filter((operation) => operation.kind === kind && operation.op === op && !failedKeys.has(keyOf({ kind, op, externalId: externalIdOf({ operation }) })))
        .length
    const attempted = ({ kind }: { kind: ProjectContentOperation['kind'] }): number => operations.filter((operation) => operation.kind === kind && operation.op !== 'delete').length
    return {
        flowsCreated: count({ kind: 'flow', op: 'create' }),
        flowsUpdated: count({ kind: 'flow', op: 'update' }),
        flowsDeleted: count({ kind: 'flow', op: 'delete' }),
        flowsUnchanged: source.flows.length - attempted({ kind: 'flow' }),
        tablesCreated: count({ kind: 'table', op: 'create' }),
        tablesUpdated: count({ kind: 'table', op: 'update' }),
        tablesDeleted: count({ kind: 'table', op: 'delete' }),
        tablesUnchanged: source.tables.length - attempted({ kind: 'table' }),
        foldersCreated: count({ kind: 'folder', op: 'create' }),
        foldersUpdated: count({ kind: 'folder', op: 'update' }),
        foldersDeleted: count({ kind: 'folder', op: 'delete' }),
        foldersUnchanged: source.folders.length - attempted({ kind: 'folder' }),
        connectionsCreated: count({ kind: 'connection', op: 'create' }),
        connectionsUpdated: count({ kind: 'connection', op: 'update' }),
        connectionsUnchanged: source.connections.length - attempted({ kind: 'connection' }),
    }
}

function externalIdOf({ operation }: { operation: ProjectContentOperation }): string {
    switch (operation.kind) {
        case 'folder':
            return operation.op === 'delete' ? operation.externalId : operation.folder.externalId
        case 'connection':
            return operation.connection.externalId
        case 'table':
            return operation.op === 'delete' ? operation.externalId : operation.table.externalId
        case 'flow':
            return operation.op === 'delete' ? operation.externalId : operation.flow.externalId
    }
}

function keyOf({ kind, op, externalId }: { kind: string, op: string, externalId: string }): string {
    return `${kind}:${op}:${externalId}`
}

function versionsCompatible({ source, dest }: { source: string, dest: string }): boolean {
    const sourceParts = parseVersion({ value: source })
    const destParts = parseVersion({ value: dest })
    if (sourceParts === null || destParts === null || sourceParts[0] !== destParts[0]) {
        return false
    }
    return compareVersions({ a: destParts, b: sourceParts }) >= 0
}

function latestOf({ versions }: { versions: string[] }): string | null {
    return versions.reduce<string | null>((latest, version) => {
        const parsed = parseVersion({ value: version })
        const current = latest === null ? null : parseVersion({ value: latest })
        if (parsed === null) {
            return latest
        }
        return current === null || compareVersions({ a: parsed, b: current }) > 0 ? version : latest
    }, null)
}

function parseVersion({ value }: { value: string }): [number, number, number] | null {
    const match = VERSION_PATTERN.exec(value.trim())
    if (match === null) {
        return null
    }
    return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function compareVersions({ a, b }: { a: [number, number, number], b: [number, number, number] }): number {
    return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}

const VERSION_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)/

const RequiredPiece = z.object({
    name: z.string().min(1),
    version: z.string().min(1),
    pieceType: z.enum(['OFFICIAL', 'CUSTOM']),
})

const ReplaceBody = z.object({
    schemaVersion: z.literal(1),
    sourceActivepiecesVersion: z.string(),
    flows: z.array(schemas.FlowSnapshot),
    tables: z.array(schemas.TableSnapshot),
    folders: z.array(schemas.FolderSnapshot),
    connections: z.array(schemas.ConnectionSnapshot),
    requiredPieces: z.array(RequiredPiece),
})

const ConnectionRow = z.object({
    externalId: z.string(),
    pieceName: z.string(),
    displayName: z.string(),
})

type ReplaceBody = z.infer<typeof ReplaceBody>

type SourceState = Required<StoredState>

type PreflightError =
    | { kind: 'AP_VERSION_MISMATCH', sourceVersion: string, destVersion: string, message: string }
    | { kind: 'PIECE_VERSION_MISMATCH', pieceName: string, sourceVersion: string, destVersion: string }
    | { kind: 'CONNECTION_PIECE_MISMATCH', externalId: string, expectedPieceName: string, foundPieceName: string }

type InstalledPiece = { name: string, version: string, pieceType: 'OFFICIAL' | 'CUSTOM' }

type InstallFailure = { pieceName: string, version: string, pieceType: 'OFFICIAL' | 'CUSTOM', message: string }

type ConnectionAwaiting = z.infer<typeof ConnectionRow>

type Applied = {
    flowsCreated: number
    flowsUpdated: number
    flowsDeleted: number
    flowsUnchanged: number
    tablesCreated: number
    tablesUpdated: number
    tablesDeleted: number
    tablesUnchanged: number
    foldersCreated: number
    foldersUpdated: number
    foldersDeleted: number
    foldersUnchanged: number
    connectionsCreated: number
    connectionsUpdated: number
    connectionsUnchanged: number
}
