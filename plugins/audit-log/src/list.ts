import { pluginError } from '@librepieces/plugin-sdk/server'
import type { PluginDatabase, PluginRequest, Row, SqlValue } from '@librepieces/plugin-sdk/server'

async function list({ database, request }: { database: PluginDatabase, request: PluginRequest }): Promise<AuditEventPage> {
    const principal = request.principal
    if (principal === null) {
        throw pluginError({ status: 403, code: 'AUTHORIZATION', params: {} })
    }
    const filters = parseFilters({ query: request.query })
    const cursor = filters.cursor
    const backward = cursor !== null && cursor.direction === 'previous'
    const order = filters.order
    const scanOrder: Order = backward ? flip({ order }) : order
    const conditions = buildConditions({ platformId: principal.platformId, filters })
    const keyset = cursor === null ? [] : [keysetCondition({ order: scanOrder, cursor, offset: conditions.params.length })]
    const params: SqlValue[] = [...conditions.params, ...(cursor === null ? [] : [cursor.created, cursor.id]), filters.limit + 1]
    const rows = await database.query({
        sql: `SELECT "id", "platformId", "projectId", "action", "userEmail", "projectDisplayName", "data", "ip", "userId",
                "created"::text AS "createdCursor",
                to_char("created" AT TIME ZONE 'UTC', '${ISO_FORMAT}') AS "createdIso",
                to_char("updated" AT TIME ZONE 'UTC', '${ISO_FORMAT}') AS "updatedIso"
            FROM "audit_event"
            WHERE ${[...conditions.sql, ...keyset].join(' AND ')}
            ORDER BY "created" ${scanOrder}, "id" ${scanOrder}
            LIMIT $${params.length}`,
        params,
    })
    const hasMore = rows.length > filters.limit
    const scanned = rows.slice(0, filters.limit)
    const page = backward ? [...scanned].reverse() : scanned
    const first = page[0]
    const last = page[page.length - 1]
    const next = backward ? last : hasMore ? last : undefined
    const previous = backward ? (hasMore ? first : undefined) : (cursor === null ? undefined : first)
    return {
        data: page.map((row) => toEvent({ row })),
        next: next === undefined ? null : encodeCursor({ direction: 'next', row: next }),
        previous: previous === undefined ? null : encodeCursor({ direction: 'previous', row: previous }),
    }
}

function parseFilters({ query }: { query: PluginRequest['query'] }): Filters {
    const createdAfter = parseDate({ name: 'createdAfter', value: single({ value: query.createdAfter }) })
    const createdBefore = parseDate({ name: 'createdBefore', value: single({ value: query.createdBefore }) })
    const order = single({ value: query.order }) ?? 'DESC'
    if (order !== 'ASC' && order !== 'DESC') {
        throw invalid({ message: 'order must be ASC or DESC' })
    }
    return {
        limit: parseLimit({ value: single({ value: query.limit }) }),
        cursor: decodeCursor({ value: single({ value: query.cursor }) }),
        actions: many({ value: query.action }),
        projectIds: many({ value: query.projectId }),
        userIds: many({ value: query.userId }),
        createdAfter,
        createdBefore,
        order,
    }
}

function buildConditions({ platformId, filters }: { platformId: string, filters: Filters }): { sql: string[], params: SqlValue[] } {
    const candidates: { sql: (index: number) => string, value: SqlValue | null }[] = [
        { sql: (index) => `"platformId" = $${index}`, value: platformId },
        { sql: (index) => `"action" = ANY($${index}::varchar[])`, value: filters.actions.length === 0 ? null : filters.actions },
        { sql: (index) => `"projectId" = ANY($${index}::varchar[])`, value: filters.projectIds.length === 0 ? null : filters.projectIds },
        { sql: (index) => `"userId" = ANY($${index}::varchar[])`, value: filters.userIds.length === 0 ? null : filters.userIds },
        { sql: (index) => `"created" >= $${index}::timestamptz`, value: filters.createdAfter },
        { sql: (index) => `"created" <= $${index}::timestamptz`, value: filters.createdBefore },
    ]
    const used = candidates.filter((candidate) => candidate.value !== null)
    return {
        sql: used.map((candidate, position) => candidate.sql(position + 1)),
        params: used.flatMap((candidate) => candidate.value === null ? [] : [candidate.value]),
    }
}

function keysetCondition({ order, cursor, offset }: { order: Order, cursor: Cursor, offset: number }): string {
    const operator = order === 'DESC' ? '<' : '>'
    return `("created", "id") ${operator} ($${offset + 1}::timestamptz, $${offset + 2})`
}

function toEvent({ row }: { row: Row }): Record<string, unknown> {
    return {
        id: text({ row, key: 'id' }),
        created: text({ row, key: 'createdIso' }),
        updated: text({ row, key: 'updatedIso' }),
        platformId: text({ row, key: 'platformId' }),
        action: text({ row, key: 'action' }),
        data: row.data ?? {},
        ...optional({ row, key: 'projectId' }),
        ...optional({ row, key: 'projectDisplayName' }),
        ...optional({ row, key: 'userId' }),
        ...optional({ row, key: 'userEmail' }),
        ...optional({ row, key: 'ip' }),
    }
}

function optional({ row, key }: { row: Row, key: string }): Record<string, string> {
    const value = row[key]
    return typeof value === 'string' ? { [key]: value } : {}
}

function text({ row, key }: { row: Row, key: string }): string {
    const value = row[key]
    return typeof value === 'string' ? value : String(value)
}

function encodeCursor({ direction, row }: { direction: CursorDirection, row: Row }): string {
    const payload: CursorPayload = { d: direction, c: text({ row, key: 'createdCursor' }), i: text({ row, key: 'id' }) }
    return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

function decodeCursor({ value }: { value: string | undefined }): Cursor | null {
    if (value === undefined || value.length === 0) {
        return null
    }
    const payload = parseJson({ text: Buffer.from(value, 'base64url').toString('utf8') })
    if (typeof payload !== 'object' || payload === null || !('d' in payload) || !('c' in payload) || !('i' in payload)) {
        throw invalid({ message: 'cursor is not valid' })
    }
    const { d, c, i } = payload
    if ((d !== 'next' && d !== 'previous') || typeof c !== 'string' || typeof i !== 'string' || !TIMESTAMP_PATTERN.test(c)) {
        throw invalid({ message: 'cursor is not valid' })
    }
    return { direction: d, created: c, id: i }
}

function parseJson({ text: source }: { text: string }): unknown {
    try {
        return JSON.parse(source)
    }
    catch {
        return null
    }
}

function parseLimit({ value }: { value: string | undefined }): number {
    if (value === undefined || value.length === 0) {
        return DEFAULT_LIMIT
    }
    const limit = Number(value)
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
        throw invalid({ message: `limit must be a whole number between 1 and ${MAX_LIMIT}` })
    }
    return limit
}

function parseDate({ name, value }: { name: string, value: string | undefined }): string | null {
    if (value === undefined || value.length === 0) {
        return null
    }
    const time = Date.parse(value)
    if (Number.isNaN(time)) {
        throw invalid({ message: `${name} must be a date` })
    }
    return new Date(time).toISOString()
}

function single({ value }: { value: string | string[] | undefined }): string | undefined {
    return Array.isArray(value) ? value[0] : value
}

function many({ value }: { value: string | string[] | undefined }): string[] {
    if (value === undefined) {
        return []
    }
    return (Array.isArray(value) ? value : [value]).filter((item) => item.length > 0)
}

function flip({ order }: { order: Order }): Order {
    return order === 'ASC' ? 'DESC' : 'ASC'
}

function invalid({ message }: { message: string }): Error {
    return pluginError({ status: 400, code: 'VALIDATION', params: { message }, message })
}

export const auditEventList = { list }

const DEFAULT_LIMIT = 10
const MAX_LIMIT = 100
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?([+-]\d{2}(:\d{2})?|Z)?$/
const ISO_FORMAT = 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'

type Order = 'ASC' | 'DESC'

type CursorDirection = 'next' | 'previous'

type Cursor = {
    direction: CursorDirection
    created: string
    id: string
}

type CursorPayload = {
    d: CursorDirection
    c: string
    i: string
}

type Filters = {
    limit: number
    cursor: Cursor | null
    actions: string[]
    projectIds: string[]
    userIds: string[]
    createdAfter: string | null
    createdBefore: string | null
    order: Order
}

type AuditEventPage = {
    data: Record<string, unknown>[]
    next: string | null
    previous: string | null
}
