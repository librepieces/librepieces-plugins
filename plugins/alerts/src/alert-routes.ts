import { pluginError } from '@librepieces/plugin-sdk/server'
import type { PluginPrincipal, PluginRequest, PluginResponse, Row, ServerContext } from '@librepieces/plugin-sdk/server'
import { rows } from './rows'

function register({ ctx }: { ctx: ServerContext }): void {
    ctx.http.route({
        method: 'GET',
        path: '/alerts',
        mount: 'api',
        access: { project: { permission: 'READ_ALERT', from: { query: 'projectId' } } },
        principals: ['user', 'api-key'],
        handler: async (request) => listAlerts({ ctx, request }),
    })
    ctx.http.route({
        method: 'POST',
        path: '/alerts',
        mount: 'api',
        access: { project: { permission: 'WRITE_ALERT', from: { body: 'projectId' } } },
        principals: ['user', 'api-key'],
        handler: async (request) => createAlert({ ctx, request }),
    })
    ctx.http.route({
        method: 'DELETE',
        path: '/alerts/:id',
        mount: 'api',
        access: { project: { permission: 'WRITE_ALERT', from: { table: 'alert', param: 'id' } } },
        principals: ['user', 'api-key'],
        handler: async (request) => deleteAlert({ ctx, request }),
    })
}

async function addReceiver({ ctx, projectId, platformId, receiver }: { ctx: ServerContext, projectId: string, platformId: string, receiver: string }): Promise<AlertRecord | null> {
    const inserted = await ctx.database.query({
        sql: `INSERT INTO "alert" ("id", "created", "updated", "projectId", "channel", "receiver")
            SELECT $1::varchar, now(), now(), $2::varchar, $3::varchar, $4::varchar
            WHERE EXISTS (SELECT 1 FROM "project" WHERE "id" = $2::varchar AND "platformId" = $5::varchar)
            AND NOT EXISTS (SELECT 1 FROM "alert" WHERE "projectId" = $2::varchar AND lower("receiver") = lower($4::varchar))
            RETURNING ${ALERT_COLUMNS}`,
        params: [ctx.ids.newId(), projectId, EMAIL_CHANNEL, receiver, platformId],
    })
    const row = inserted[0]
    return row === undefined ? null : toAlert({ row })
}

async function listAlerts({ ctx, request }: { ctx: ServerContext, request: PluginRequest }): Promise<PluginResponse> {
    const principal = requirePrincipal({ request })
    const projectId = projectIdOf({ principal, requested: firstQueryValue({ request, key: 'projectId' }) })
    const limit = parseLimit({ value: firstQueryValue({ request, key: 'limit' }) })
    const cursor = decodeCursor({ value: firstQueryValue({ request, key: 'cursor' }) })
    const found = await ctx.database.query({
        sql: `SELECT ${prefixed({ alias: 'a' })} FROM "alert" a
            JOIN "project" p ON p."id" = a."projectId"
            WHERE a."projectId" = $1 AND p."platformId" = $2
            AND ($3::timestamptz IS NULL OR (date_trunc('milliseconds', a."created"), a."id") < ($3::timestamptz, $4::varchar))
            ORDER BY date_trunc('milliseconds', a."created") DESC, a."id" DESC
            LIMIT $5`,
        params: [projectId, principal.platformId, cursor?.created ?? null, cursor?.id ?? '', limit + 1],
    })
    const alerts = found.slice(0, limit).map((row) => toAlert({ row }))
    const last = alerts[alerts.length - 1]
    const next = found.length > limit && last !== undefined ? encodeCursor({ created: last.created, id: last.id }) : null
    return { status: 200, body: { data: alerts, next, previous: null } }
}

async function createAlert({ ctx, request }: { ctx: ServerContext, request: PluginRequest }): Promise<PluginResponse> {
    const principal = requirePrincipal({ request })
    const body = parseCreateBody({ body: request.body })
    const projectId = projectIdOf({ principal, requested: body.projectId })
    const alert = await addReceiver({ ctx, projectId, platformId: principal.platformId, receiver: body.receiver })
    if (alert === null) {
        throw pluginError({ status: 409, code: 'EXISTING_ALERT_CHANNEL', params: { email: body.receiver } })
    }
    return { status: 201, body: alert }
}

async function deleteAlert({ ctx, request }: { ctx: ServerContext, request: PluginRequest }): Promise<PluginResponse> {
    const principal = requirePrincipal({ request })
    const id = request.params.id ?? ''
    const deleted = await ctx.database.query({
        sql: `WITH removed AS (
                DELETE FROM "alert" a USING "project" p
                WHERE a."id" = $1 AND a."projectId" = $2 AND p."id" = a."projectId" AND p."platformId" = $3
                RETURNING a."id"
            )
            SELECT "id" FROM removed`,
        params: [id, principal.projectId ?? '', principal.platformId],
    })
    if (deleted.length === 0) {
        throw pluginError({ status: 404, code: 'ENTITY_NOT_FOUND', params: { entityType: 'alert', entityId: id } })
    }
    return { status: 200, body: null }
}

function requirePrincipal({ request }: { request: PluginRequest }): PluginPrincipal & { projectId: string } {
    const principal = request.principal
    if (principal === null || principal.projectId === null) {
        throw pluginError({ status: 403, code: 'AUTHORIZATION', params: {} })
    }
    return { ...principal, projectId: principal.projectId }
}

function projectIdOf({ principal, requested }: { principal: PluginPrincipal & { projectId: string }, requested: string | undefined }): string {
    if (requested !== undefined && requested !== principal.projectId) {
        throw pluginError({ status: 403, code: 'AUTHORIZATION', params: {} })
    }
    return principal.projectId
}

function parseCreateBody({ body }: { body: unknown }): CreateAlertBody {
    if (!rows.isRecord(body)) {
        throw validationError({ message: 'body must be an object' })
    }
    const { projectId, channel, receiver } = body
    if (typeof projectId !== 'string' || projectId.length === 0) {
        throw validationError({ message: 'projectId is required' })
    }
    if (channel !== EMAIL_CHANNEL) {
        throw validationError({ message: `channel must be ${EMAIL_CHANNEL}` })
    }
    if (typeof receiver !== 'string' || receiver.trim().length === 0 || receiver.length > MAX_RECEIVER_LENGTH) {
        throw validationError({ message: 'receiver is required' })
    }
    if (!EMAIL_PATTERN.test(receiver.trim())) {
        throw validationError({ message: 'receiver must be an email address' })
    }
    return { projectId, receiver: receiver.trim() }
}

function parseLimit({ value }: { value: string | undefined }): number {
    if (value === undefined || value.length === 0) {
        return DEFAULT_LIMIT
    }
    const limit = Number(value)
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
        throw validationError({ message: `limit must be an integer between 1 and ${MAX_LIMIT}` })
    }
    return limit
}

function firstQueryValue({ request, key }: { request: PluginRequest, key: string }): string | undefined {
    const value = request.query[key]
    return Array.isArray(value) ? value[0] : value
}

function encodeCursor({ created, id }: { created: string, id: string }): string {
    return Buffer.from(JSON.stringify([created, id]), 'utf8').toString('base64url')
}

function decodeCursor({ value }: { value: string | undefined }): { created: string, id: string } | null {
    if (value === undefined || value.length === 0) {
        return null
    }
    const parsed = parseJson({ text: Buffer.from(value, 'base64url').toString('utf8') })
    if (!Array.isArray(parsed) || parsed.length !== 2) {
        throw validationError({ message: 'cursor is invalid' })
    }
    const [created, id] = parsed
    if (typeof created !== 'string' || typeof id !== 'string' || Number.isNaN(new Date(created).getTime())) {
        throw validationError({ message: 'cursor is invalid' })
    }
    return { created, id }
}

function parseJson({ text }: { text: string }): unknown {
    try {
        return JSON.parse(text)
    }
    catch {
        return null
    }
}

function validationError({ message }: { message: string }): Error {
    return pluginError({ status: 400, code: 'VALIDATION', params: { message }, message })
}

function toAlert({ row }: { row: Row }): AlertRecord {
    return {
        id: rows.text({ row, key: 'id' }),
        created: rows.iso({ row, key: 'created' }),
        updated: rows.iso({ row, key: 'updated' }),
        projectId: rows.text({ row, key: 'projectId' }),
        channel: rows.text({ row, key: 'channel' }),
        receiver: rows.text({ row, key: 'receiver' }),
    }
}

function prefixed({ alias }: { alias: string }): string {
    return ALERT_COLUMN_NAMES.map((name) => `${alias}."${name}"`).join(', ')
}

const EMAIL_CHANNEL = 'EMAIL'
const DEFAULT_LIMIT = 10
const MAX_LIMIT = 100
const MAX_RECEIVER_LENGTH = 320
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const ALERT_COLUMN_NAMES = ['id', 'created', 'updated', 'projectId', 'channel', 'receiver']
const ALERT_COLUMNS = ALERT_COLUMN_NAMES.map((name) => `"${name}"`).join(', ')

export const alertRoutes = { register, addReceiver }

export type AlertRecord = {
    id: string
    created: string
    updated: string
    projectId: string
    channel: string
    receiver: string
}

type CreateAlertBody = {
    projectId: string
    receiver: string
}
