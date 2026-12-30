import { PluginIds, Row, SqlExecutor, pluginError } from '@librepieces/plugin-sdk/server'
import { pieceSetConfig, PieceSetConfig } from './config'

async function getOrCreateDefault({ db, ids, platformId }: StoreParams & { platformId: string }): Promise<PieceSet> {
    const existing = await findDefault({ db, platformId })
    if (existing !== null) {
        return existing
    }
    await db.query({
        sql: `INSERT INTO "piece_set" ("id", "platformId", "name", "key", "isDefault", "generatedForProjectId", "config")
              SELECT $1::varchar, $2::varchar, 'Default',
                     CASE WHEN EXISTS (SELECT 1 FROM "piece_set" WHERE "platformId" = $2::varchar AND "key" = 'default') THEN NULL ELSE 'default' END,
                     true, NULL, $3::jsonb
              ON CONFLICT ("platformId") WHERE "isDefault" = true DO NOTHING`,
        params: [ids.newId(), platformId, JSON.stringify(pieceSetConfig.emptyConfig())],
    })
    const created = await findDefault({ db, platformId })
    if (created === null) {
        throw new Error(`Default piece set of platform ${platformId} could not be created`)
    }
    return created
}

async function findById({ db, platformId, id }: { db: SqlExecutor, platformId: string, id: string }): Promise<PieceSet | null> {
    const rows = await db.query({ sql: `SELECT ${COLUMNS} FROM "piece_set" WHERE "id" = $1 AND "platformId" = $2`, params: [id, platformId] })
    return firstSet({ rows })
}

async function getOrThrow({ db, platformId, id }: { db: SqlExecutor, platformId: string, id: string }): Promise<PieceSet> {
    const set = await findById({ db, platformId, id })
    if (set === null) {
        throw pluginError({ status: 404, code: 'ENTITY_NOT_FOUND', params: { entityType: 'piece_set', entityId: id }, message: `Piece set ${id} not found` })
    }
    return set
}

async function forProject({ db, ids, platformId, projectId }: StoreParams & { platformId: string, projectId: string }): Promise<PieceSet> {
    const rows = await db.query({
        sql: `SELECT ${COLUMNS_OF_PS} FROM "project" p JOIN "piece_set" ps ON ps."id" = p."pieceSetId" AND ps."platformId" = p."platformId"
              WHERE p."id" = $1 AND p."platformId" = $2`,
        params: [projectId, platformId],
    })
    return firstSet({ rows }) ?? getOrCreateDefault({ db, ids, platformId })
}

async function findProject({ db, platformId, projectId }: { db: SqlExecutor, platformId: string, projectId: string }): Promise<{ id: string, pieceSetId: string | null } | null> {
    const rows = await db.query({
        sql: 'SELECT "id", "pieceSetId" FROM "project" WHERE "id" = $1 AND "platformId" = $2 AND "deleted" IS NULL',
        params: [projectId, platformId],
    })
    const row = rows[0]
    if (row === undefined) {
        return null
    }
    return { id: String(row.id), pieceSetId: nullableString({ value: row.pieceSetId }) }
}

async function list({ db, platformId, cursor, limit, name }: ListParams): Promise<SeekPage<PieceSet>> {
    const position = decodeCursor({ cursor })
    const backwards = position?.direction === 'previous'
    const conditions = ['"platformId" = $1']
    const params: (string | number)[] = [platformId]
    if (name !== undefined && name.trim().length > 0) {
        params.push(`%${escapeLike({ value: name.trim() })}%`)
        conditions.push(`"name" ILIKE $${params.length}`)
    }
    if (position !== null) {
        params.push(position.created, position.id)
        conditions.push(`("created", "id") ${backwards ? '<' : '>'} ($${params.length - 1}::timestamptz, $${params.length})`)
    }
    params.push(limit + 1)
    const order = backwards ? 'DESC' : 'ASC'
    const rows = await db.query({
        sql: `SELECT ${COLUMNS} FROM "piece_set" WHERE ${conditions.join(' AND ')} ORDER BY "created" ${order}, "id" ${order} LIMIT $${params.length}`,
        params,
    })
    const sets = rows.map((row) => toSet({ row }))
    const hasMore = sets.length > limit
    const page = backwards ? sets.slice(0, limit).reverse() : sets.slice(0, limit)
    const first = page[0]
    const last = page[page.length - 1]
    if (first === undefined || last === undefined) {
        return { data: [], next: null, previous: null }
    }
    const hasNext = backwards ? true : hasMore
    const hasPrevious = backwards ? hasMore : position !== null
    return {
        data: page,
        next: hasNext ? encodeCursor({ direction: 'next', set: last }) : null,
        previous: hasPrevious ? encodeCursor({ direction: 'previous', set: first }) : null,
    }
}

async function insert({ db, ids, platformId, name, key, config }: StoreParams & { platformId: string, name: string, key: string | null, config: PieceSetConfig }): Promise<PieceSet> {
    const id = ids.newId()
    const resolvedKey = await resolveKey({ db, ids, platformId, requested: key, name, excludeId: null })
    await db.query({
        sql: `INSERT INTO "piece_set" ("id", "platformId", "name", "key", "isDefault", "generatedForProjectId", "config")
              VALUES ($1, $2, $3, $4, false, NULL, $5::jsonb)`,
        params: [id, platformId, name, resolvedKey, JSON.stringify(config)],
    })
    return getOrThrow({ db, platformId, id })
}

async function update({ db, ids, set, name, key, config }: StoreParams & { set: PieceSet, name: string | undefined, key: string | undefined, config: PieceSetConfig }): Promise<PieceSet> {
    const nextName = name ?? set.name
    const nextKey = key === undefined ? set.key : await resolveKey({ db, ids, platformId: set.platformId, requested: key, name: nextName, excludeId: set.id })
    await db.query({
        sql: `UPDATE "piece_set" SET "name" = $1, "key" = $2, "config" = $3::jsonb, "updated" = now() WHERE "id" = $4 AND "platformId" = $5`,
        params: [nextName, nextKey, JSON.stringify(config), set.id, set.platformId],
    })
    return getOrThrow({ db, platformId: set.platformId, id: set.id })
}

async function remove({ db, set }: { db: SqlExecutor, set: PieceSet }): Promise<void> {
    await db.query({ sql: 'UPDATE "project" SET "pieceSetId" = NULL WHERE "pieceSetId" = $1 AND "platformId" = $2', params: [set.id, set.platformId] })
    await db.query({ sql: 'DELETE FROM "piece_set" WHERE "id" = $1 AND "platformId" = $2 AND "isDefault" = false', params: [set.id, set.platformId] })
}

async function assignProjects({ db, set, projectIds }: { db: SqlExecutor, set: PieceSet, projectIds: string[] }): Promise<void> {
    const wanted = [...new Set(projectIds)]
    const rows = await db.query({
        sql: 'SELECT "id" FROM "project" WHERE "id" = ANY($1::varchar[]) AND "platformId" = $2 AND "deleted" IS NULL',
        params: [wanted, set.platformId],
    })
    const found = new Set(rows.map((row) => String(row.id)))
    const missing = wanted.filter((id) => !found.has(id))
    if (missing.length > 0) {
        throw pluginError({ status: 404, code: 'ENTITY_NOT_FOUND', params: { entityType: 'project', entityId: missing.join(',') }, message: `Projects not found: ${missing.join(', ')}` })
    }
    await db.query({
        sql: 'UPDATE "project" SET "pieceSetId" = $1 WHERE "id" = ANY($2::varchar[]) AND "platformId" = $3',
        params: [set.id, wanted, set.platformId],
    })
}

async function unassignProject({ db, projectId, platformId }: { db: SqlExecutor, projectId: string, platformId: string }): Promise<void> {
    await db.query({ sql: 'UPDATE "project" SET "pieceSetId" = NULL WHERE "id" = $1 AND "platformId" = $2', params: [projectId, platformId] })
}

async function findDefault({ db, platformId }: { db: SqlExecutor, platformId: string }): Promise<PieceSet | null> {
    const rows = await db.query({ sql: `SELECT ${COLUMNS} FROM "piece_set" WHERE "platformId" = $1 AND "isDefault" = true`, params: [platformId] })
    return firstSet({ rows })
}

async function resolveKey({ db, ids, platformId, requested, name, excludeId }: StoreParams & { platformId: string, requested: string | null, name: string, excludeId: string | null }): Promise<string> {
    const trimmed = requested?.trim() ?? ''
    if (trimmed.length > 0) {
        if (await keyTaken({ db, platformId, key: trimmed, excludeId })) {
            throw pluginError({ status: 409, code: 'VALIDATION', message: `Piece set key ${trimmed} is already used` })
        }
        return trimmed
    }
    const base = slugify({ value: name })
    if (!(await keyTaken({ db, platformId, key: base, excludeId }))) {
        return base
    }
    return `${base}-${ids.newId().slice(0, 6).toLowerCase()}`
}

async function keyTaken({ db, platformId, key, excludeId }: { db: SqlExecutor, platformId: string, key: string, excludeId: string | null }): Promise<boolean> {
    const rows = await db.query({
        sql: 'SELECT 1 FROM "piece_set" WHERE "platformId" = $1 AND "key" = $2 AND ($3::varchar IS NULL OR "id" <> $3::varchar)',
        params: [platformId, key, excludeId],
    })
    return rows.length > 0
}

function slugify({ value }: { value: string }): string {
    const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    return slug.length > 0 ? slug : 'piece-set'
}

function escapeLike({ value }: { value: string }): string {
    return value.replace(/[\\%_]/g, (match) => `\\${match}`)
}

function firstSet({ rows }: { rows: Row[] }): PieceSet | null {
    const row = rows[0]
    return row === undefined ? null : toSet({ row })
}

function toSet({ row }: { row: Row }): PieceSet {
    return {
        id: String(row.id),
        created: String(row.created),
        updated: String(row.updated),
        platformId: String(row.platformId),
        name: String(row.name),
        key: nullableString({ value: row.key }),
        isDefault: row.isDefault === true,
        generatedForProjectId: nullableString({ value: row.generatedForProjectId }),
        config: pieceSetConfig.parse({ value: row.config }),
    }
}

function nullableString({ value }: { value: unknown }): string | null {
    return typeof value === 'string' ? value : null
}

function timestamp({ column }: { column: string }): string {
    return `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
}

function encodeCursor({ direction, set }: { direction: CursorDirection, set: PieceSet }): string {
    return Buffer.from(JSON.stringify({ d: direction, c: set.created, i: set.id }), 'utf8').toString('base64url')
}

function decodeCursor({ cursor }: { cursor: string | undefined }): CursorPosition | null {
    if (cursor === undefined || cursor.length === 0) {
        return null
    }
    try {
        const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
        if (typeof value !== 'object' || value === null || !('d' in value) || !('c' in value) || !('i' in value)) {
            return null
        }
        const { d, c, i } = value
        if ((d !== 'next' && d !== 'previous') || typeof c !== 'string' || typeof i !== 'string' || Number.isNaN(Date.parse(c))) {
            return null
        }
        return { direction: d, created: c, id: i }
    }
    catch {
        return null
    }
}

const COLUMNS = `"id", ${timestamp({ column: '"created"' })} AS "created", ${timestamp({ column: '"updated"' })} AS "updated", "platformId", "name", "key", "isDefault", "generatedForProjectId", "config"`

const COLUMNS_OF_PS = `ps."id", ${timestamp({ column: 'ps."created"' })} AS "created", ${timestamp({ column: 'ps."updated"' })} AS "updated", ps."platformId", ps."name", ps."key", ps."isDefault", ps."generatedForProjectId", ps."config"`

export const pieceSetStore = {
    getOrCreateDefault,
    findById,
    getOrThrow,
    forProject,
    findProject,
    list,
    insert,
    update,
    remove,
    assignProjects,
    unassignProject,
}

export type PieceSet = {
    id: string
    created: string
    updated: string
    platformId: string
    name: string
    key: string | null
    isDefault: boolean
    generatedForProjectId: string | null
    config: PieceSetConfig
}

export type SeekPage<T> = {
    data: T[]
    next: string | null
    previous: string | null
}

type StoreParams = {
    db: SqlExecutor
    ids: PluginIds
}

type ListParams = {
    db: SqlExecutor
    platformId: string
    cursor: string | undefined
    limit: number
    name: string | undefined
}

type CursorDirection = 'next' | 'previous'

type CursorPosition = {
    direction: CursorDirection
    created: string
    id: string
}
