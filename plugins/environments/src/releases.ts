import { pluginError, PluginRoute, ServerContext } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'
import { FlowApprovals } from './approvals'
import { common, IsoDate, ScopedPrincipal } from './common'
import { projectDiff } from './diff'
import { GitSync } from './git-sync'
import { CreateReleaseBody, DiffBody, schemas, StoredState } from './schemas'

export function projectReleases({ ctx, gitSync, approvals }: { ctx: ServerContext, gitSync: GitSync, approvals: FlowApprovals }): PluginRoute[] {
    const findRelease = async ({ id, projectId }: { id: string, projectId: string }): Promise<ReleaseRecord> => {
        const rows = await ctx.database.query({ sql: `${SELECT_RELEASES} WHERE r."id" = $1 AND r."projectId" = $2`, params: [id, projectId] })
        if (rows.length === 0) {
            throw common.notFound({ entityType: 'project_release', entityId: id })
        }
        return toRecord({ row: ReleaseRow.parse(rows[0]) })
    }

    const readSnapshot = async ({ release, principal }: { release: ReleaseRecord, principal: ScopedPrincipal }): Promise<StoredState> => {
        const data = await ctx.files.read({ id: release.fileId, platformId: principal.platformId, projectId: release.projectId })
        return common.parse({ schema: schemas.StoredState, value: JSON.parse(new TextDecoder().decode(data)) })
    }

    const loadSource = async ({ request, principal }: { request: DiffBody, principal: ScopedPrincipal }): Promise<StoredState> => {
        switch (request.type) {
            case 'GIT':
                return gitSync.readState({ projectId: principal.projectId })
            case 'ROLLBACK':
                return readSnapshot({ release: await findRelease({ id: request.projectReleaseId, projectId: principal.projectId }), principal })
            case 'PROJECT': {
                if (request.targetProjectId === principal.projectId) {
                    throw pluginError({ status: 400, code: 'VALIDATION', params: { message: 'The source project must be another project' } })
                }
                const rows = await ctx.database.query({
                    sql: 'SELECT "id" FROM "project" WHERE "id" = $1 AND "platformId" = $2 AND "deleted" IS NULL',
                    params: [request.targetProjectId, principal.platformId],
                })
                if (rows.length === 0) {
                    throw common.notFound({ entityType: 'project', entityId: request.targetProjectId })
                }
                await ctx.access.assertProjectPermission({ principal, projectId: request.targetProjectId, permission: 'READ_PROJECT_RELEASE' })
                return ctx.projects.exportState({ projectId: request.targetProjectId })
            }
        }
    }

    const computeDiff = async ({ request, principal }: { request: DiffBody, principal: ScopedPrincipal }) => {
        const source = await loadSource({ request, principal })
        const target = await ctx.projects.exportState({ projectId: principal.projectId })
        return projectDiff.compute({ source, target })
    }

    const create = async ({ body, principal }: { body: CreateReleaseBody, principal: ScopedPrincipal }): Promise<ReleaseRecord & { errors: { externalId: string, message: string }[] }> => {
        const diff = await computeDiff({ request: body, principal })
        const operations = projectDiff.operationsFor({ diff, selectedFlowsIds: body.selectedFlowsIds })
        await approvals.assertCanDeleteFlows({ principal, operations })
        const { errors } = await ctx.projects.applyOperations({ projectId: principal.projectId, userId: principal.userId, operations })
        if (errors.length > 0) {
            ctx.log.warn('Release applied with errors', { projectId: principal.projectId, errors })
        }
        const snapshot = await ctx.projects.exportState({ projectId: principal.projectId })
        const releaseId = ctx.ids.newId()
        const file = await ctx.files.save({
            platformId: principal.platformId,
            projectId: principal.projectId,
            type: 'PROJECT_RELEASE',
            fileName: `${releaseId}.json`,
            data: new TextEncoder().encode(JSON.stringify(snapshot)),
        })
        await ctx.database.query({
            sql: `INSERT INTO "project_release" ("id", "created", "updated", "projectId", "name", "description", "importedBy", "fileId", "type")
                  VALUES ($1, now(), now(), $2, $3, $4, $5, $6, $7)`,
            params: [releaseId, principal.projectId, body.name, body.description ?? null, principal.userId, file.id, body.type],
        })
        ctx.log.info('Project release created', { projectId: principal.projectId, releaseId, type: body.type, operations: operations.length, failed: errors.length })
        const release = await findRelease({ id: releaseId, projectId: principal.projectId })
        return { ...release, errors: errors.map((error) => ({ externalId: error.externalId, message: error.message })) }
    }

    return [
        {
            method: 'GET',
            path: '/project-releases',
            mount: 'api',
            access: { project: { permission: 'READ_PROJECT_RELEASE', from: { query: 'projectId' } } },
            principals: ['user', 'api-key'],
            handler: async (request) => {
                const principal = common.principalOf({ request })
                const query = common.parse({ schema: schemas.ListReleasesQuery, value: request.query })
                const limit = query.limit ?? DEFAULT_LIMIT
                const offset = common.decodeCursor({ cursor: query.cursor })
                const rows = await ctx.database.query({
                    sql: `${SELECT_RELEASES} WHERE r."projectId" = $1 ORDER BY r."created" DESC, r."id" DESC LIMIT $2 OFFSET $3`,
                    params: [principal.projectId, limit + 1, offset],
                })
                const records = rows.map((row) => toRecord({ row: ReleaseRow.parse(row) }))
                return {
                    body: {
                        data: records.slice(0, limit),
                        next: records.length > limit ? common.encodeCursor({ offset: offset + limit }) : null,
                        previous: offset > 0 ? common.encodeCursor({ offset: Math.max(offset - limit, 0) }) : null,
                    },
                }
            },
        },
        {
            method: 'POST',
            path: '/project-releases/diff',
            mount: 'api',
            access: { project: { permission: 'WRITE_PROJECT_RELEASE', from: { body: 'projectId' } } },
            principals: ['user', 'api-key'],
            handler: async (request) => {
                const principal = common.principalOf({ request })
                const body = common.parse({ schema: schemas.DiffBody, value: request.body })
                common.assertSameProject({ principal, projectId: body.projectId })
                const diff = await computeDiff({ request: body, principal })
                return { body: diff.plan }
            },
        },
        {
            method: 'GET',
            path: '/project-releases/:id',
            mount: 'api',
            access: { project: { permission: 'READ_PROJECT_RELEASE', from: { table: 'project_release', param: 'id' } } },
            principals: ['user', 'api-key'],
            handler: async (request) => {
                const principal = common.principalOf({ request })
                return { body: await findRelease({ id: request.params.id ?? '', projectId: principal.projectId }) }
            },
        },
        {
            method: 'POST',
            path: '/project-releases',
            mount: 'api',
            access: { project: { permission: 'WRITE_PROJECT_RELEASE', from: { body: 'projectId' } } },
            principals: ['user', 'api-key'],
            handler: async (request) => {
                const principal = common.principalOf({ request })
                const body = common.parse({ schema: schemas.CreateReleaseBody, value: request.body })
                common.assertSameProject({ principal, projectId: body.projectId })
                const outcome = await ctx.projects.tryExclusive({ projectId: principal.projectId, name: 'release', fn: async () => create({ body, principal }) })
                if (!outcome.acquired) {
                    throw pluginError({ status: 409, code: 'RELEASE_IN_PROGRESS', params: { message: 'Another release is being applied to this project', projectId: principal.projectId } })
                }
                const release = outcome.value
                ctx.events.emitApplicationEvent({
                    action: 'project.release.created',
                    data: {
                        release: {
                            name: release.name,
                            description: release.description,
                            type: release.type,
                            projectId: release.projectId,
                            ...(release.importedByUser === undefined ? {} : { importedByUser: release.importedByUser }),
                        },
                    },
                    actor: { request },
                })
                return { status: 201, body: release }
            },
        },
        {
            method: 'DELETE',
            path: '/project-releases/:id',
            mount: 'api',
            access: { project: { permission: 'WRITE_PROJECT_RELEASE', from: { table: 'project_release', param: 'id' } } },
            principals: ['user', 'api-key'],
            handler: async (request) => {
                const principal = common.principalOf({ request })
                const release = await findRelease({ id: request.params.id ?? '', projectId: principal.projectId })
                await ctx.database.query({ sql: 'DELETE FROM "project_release" WHERE "id" = $1 AND "projectId" = $2', params: [release.id, principal.projectId] })
                await ctx.files.delete({ id: release.fileId, platformId: principal.platformId, projectId: principal.projectId })
                return { status: 204 }
            },
        },
    ]
}

function toRecord({ row }: { row: ReleaseRow }): ReleaseRecord {
    return {
        id: row.id,
        created: row.created,
        updated: row.updated,
        projectId: row.projectId,
        name: row.name,
        description: row.description,
        importedBy: row.importedBy,
        fileId: row.fileId,
        type: row.type,
        ...(row.userId === null || row.email === null
            ? {}
            : {
                importedByUser: {
                    id: row.userId,
                    email: row.email,
                    firstName: row.firstName ?? '',
                    lastName: row.lastName ?? '',
                    status: row.status,
                    externalId: row.externalId,
                    platformId: row.platformId,
                    platformRole: row.platformRole,
                    created: row.userCreated,
                    updated: row.userUpdated,
                    lastActiveDate: row.lastActiveDate,
                    imageUrl: row.imageUrl,
                },
            }),
    }
}

const DEFAULT_LIMIT = 10

const SELECT_RELEASES = `SELECT r."id", r."created", r."updated", r."projectId", r."name", r."description", r."importedBy", r."fileId", r."type",
    u."id" AS "userId", u."status", u."externalId", u."platformId", u."platformRole", u."created" AS "userCreated", u."updated" AS "userUpdated", u."lastActiveDate",
    ui."email", ui."firstName", ui."lastName", ui."imageUrl"
    FROM "project_release" r
    LEFT JOIN "user" u ON u."id" = r."importedBy"
    LEFT JOIN "user_identity" ui ON ui."id" = u."identityId"`

const NullableDate = IsoDate.nullable()

const ReleaseRow = z.object({
    id: z.string(),
    created: IsoDate,
    updated: IsoDate,
    projectId: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    importedBy: z.string().nullable(),
    fileId: z.string(),
    type: schemas.ReleaseType,
    userId: z.string().nullable(),
    status: z.string().nullable(),
    externalId: z.string().nullable(),
    platformId: z.string().nullable(),
    platformRole: z.string().nullable(),
    userCreated: NullableDate,
    userUpdated: NullableDate,
    lastActiveDate: NullableDate,
    email: z.string().nullable(),
    firstName: z.string().nullable(),
    lastName: z.string().nullable(),
    imageUrl: z.string().nullable(),
})

type ReleaseRow = z.infer<typeof ReleaseRow>

type ReleaseRecord = {
    id: string
    created: string
    updated: string
    projectId: string
    name: string
    description: string | null
    importedBy: string | null
    fileId: string
    type: ReleaseRow['type']
    importedByUser?: Record<string, unknown>
}
