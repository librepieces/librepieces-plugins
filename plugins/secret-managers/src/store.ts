import { PluginDatabase, Row } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'
import { ProjectIdsSchema, ProviderId } from './schema'

function create({ database }: { database: PluginDatabase }): SecretManagerStore {
    return {
        list: async ({ platformId, projectId }) => {
            const rows = projectId === null
                ? await database.query({ sql: `SELECT ${COLUMNS} FROM secret_manager_connection WHERE "platformId" = $1 ORDER BY created ASC, id ASC`, params: [platformId] })
                : await database.query({
                    sql: `SELECT ${COLUMNS} FROM secret_manager_connection WHERE "platformId" = $1 AND (scope = 'PLATFORM' OR (scope = 'PROJECT' AND "projectIds" @> $2::jsonb)) ORDER BY created ASC, id ASC`,
                    params: [platformId, JSON.stringify([projectId])],
                })
            return rows.flatMap((row) => toConnection({ row }) ?? [])
        },
        get: async ({ platformId, id }) => {
            const rows = await database.query({ sql: `SELECT ${COLUMNS} FROM secret_manager_connection WHERE "platformId" = $1 AND id = $2`, params: [platformId, id] })
            return firstConnection({ rows })
        },
        insert: async (record) => {
            const rows = await database.query({
                sql: `INSERT INTO secret_manager_connection (id, created, updated, "platformId", "providerId", auth, scope, "projectIds", name) VALUES ($1, now(), now(), $2, $3, to_jsonb($4::text), $5, $6::jsonb, $7) RETURNING ${COLUMNS}`,
                params: [record.id, record.platformId, record.providerId, record.sealedAuth, record.scope, projectIdsJson({ projectIds: record.projectIds }), record.name],
            })
            const created = firstConnection({ rows })
            if (created === null) {
                throw new Error('Secret manager connection was not saved')
            }
            return created
        },
        update: async (record) => {
            const rows = await database.query({
                sql: `WITH changed AS (UPDATE secret_manager_connection SET updated = now(), auth = to_jsonb($3::text), scope = $4, "projectIds" = $5::jsonb, name = $6 WHERE "platformId" = $1 AND id = $2 RETURNING ${COLUMNS}) SELECT * FROM changed`,
                params: [record.platformId, record.id, record.sealedAuth, record.scope, projectIdsJson({ projectIds: record.projectIds }), record.name],
            })
            return firstConnection({ rows })
        },
        remove: async ({ platformId, id }) => {
            const rows = await database.query({
                sql: 'WITH removed AS (DELETE FROM secret_manager_connection WHERE "platformId" = $1 AND id = $2 RETURNING id) SELECT id FROM removed',
                params: [platformId, id],
            })
            return rows.length > 0
        },
        existingProjectIds: async ({ platformId, projectIds }) => {
            if (projectIds.length === 0) {
                return []
            }
            const rows = await database.query({
                sql: 'SELECT id FROM project WHERE "platformId" = $1 AND deleted IS NULL AND id IN (SELECT jsonb_array_elements_text($2::jsonb))',
                params: [platformId, JSON.stringify(projectIds)],
            })
            return rows.flatMap((row) => typeof row.id === 'string' ? [row.id] : [])
        },
    }
}

function firstConnection({ rows }: { rows: Row[] }): StoredConnection | null {
    const row = rows[0]
    return row === undefined ? null : toConnection({ row })
}

function toConnection({ row }: { row: Row }): StoredConnection | null {
    const parsed = RowSchema.safeParse(row)
    if (!parsed.success) {
        return null
    }
    const { auth, projectIds, ...rest } = parsed.data
    return {
        ...rest,
        projectIds: rest.scope === 'PROJECT' ? ProjectIdsSchema.parse(projectIds) ?? [] : null,
        sealedAuth: typeof auth === 'string' && auth.length > 0 ? auth : null,
    }
}

function projectIdsJson({ projectIds }: { projectIds: string[] | null }): string | null {
    return projectIds === null ? null : JSON.stringify(projectIds)
}

function toIso(value: string | Date): string {
    return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

const COLUMNS = 'id, created, updated, "platformId", "providerId", auth, scope, "projectIds", name'

const RowSchema = z.object({
    id: z.string(),
    created: z.union([z.string(), z.date()]).transform(toIso),
    updated: z.union([z.string(), z.date()]).transform(toIso),
    platformId: z.string(),
    providerId: z.enum(['hashicorp', 'aws', 'cyberark-conjur', 'onepassword']),
    auth: z.unknown(),
    scope: z.enum(['PLATFORM', 'PROJECT']),
    projectIds: z.unknown(),
    name: z.string(),
})

export const secretManagerStore = { create }

export type StoredConnection = {
    id: string
    created: string
    updated: string
    platformId: string
    providerId: ProviderId
    name: string
    scope: 'PLATFORM' | 'PROJECT'
    projectIds: string[] | null
    sealedAuth: string | null
}

export type SecretManagerRecord = {
    id: string
    platformId: string
    providerId: ProviderId
    name: string
    scope: 'PLATFORM' | 'PROJECT'
    projectIds: string[] | null
    sealedAuth: string
}

export type SecretManagerStore = {
    list(params: { platformId: string, projectId: string | null }): Promise<StoredConnection[]>
    get(params: { platformId: string, id: string }): Promise<StoredConnection | null>
    insert(record: SecretManagerRecord): Promise<StoredConnection>
    update(record: Omit<SecretManagerRecord, 'providerId'>): Promise<StoredConnection | null>
    remove(params: { platformId: string, id: string }): Promise<boolean>
    existingProjectIds(params: { platformId: string, projectIds: string[] }): Promise<string[]>
}
