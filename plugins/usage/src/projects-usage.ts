import { pluginError } from '@librepieces/plugin-sdk/server'
import type { PluginDatabase, PluginRequest } from '@librepieces/plugin-sdk/server'
import { creditLedger } from './credit-ledger'
import type { ProjectCredits } from './credit-ledger'

async function list({ database, request }: { database: PluginDatabase, request: PluginRequest }): Promise<ProjectCreditsPage> {
    const principal = request.principal
    if (principal === null) {
        throw pluginError({ status: 403, code: 'AUTHORIZATION', params: {} })
    }
    const now = Date.now()
    const to = parseDate({ name: 'endDate', value: single({ value: request.query.endDate }) }) ?? new Date(now).toISOString()
    const from = parseDate({ name: 'startDate', value: single({ value: request.query.startDate }) }) ?? new Date(now - DEFAULT_RANGE_MS).toISOString()
    if (Date.parse(from) > Date.parse(to)) {
        throw invalid({ message: 'startDate must be before endDate' })
    }
    const limit = parseLimit({ value: single({ value: request.query.limit }) })
    const offset = decodeCursor({ value: single({ value: request.query.cursor }) })
    const found = await creditLedger.byProject({ database, platformId: principal.platformId, from, to, limit: limit + 1, offset })
    const hasMore = found.length > limit
    return {
        data: found.slice(0, limit),
        next: hasMore ? encodeCursor({ offset: offset + limit }) : null,
        previous: offset > 0 ? encodeCursor({ offset: Math.max(0, offset - limit) }) : null,
    }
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

function parseLimit({ value }: { value: string | undefined }): number {
    if (value === undefined || value.length === 0) {
        return DEFAULT_LIMIT
    }
    const limit = Number(value)
    if (!Number.isInteger(limit) || limit < 1) {
        throw invalid({ message: 'limit must be a positive whole number' })
    }
    return Math.min(limit, MAX_LIMIT)
}

function encodeCursor({ offset }: { offset: number }): string {
    return Buffer.from(JSON.stringify({ o: offset }), 'utf8').toString('base64url')
}

function decodeCursor({ value }: { value: string | undefined }): number {
    if (value === undefined || value.length === 0) {
        return 0
    }
    const payload = parseJson({ text: Buffer.from(value, 'base64url').toString('utf8') })
    if (typeof payload !== 'object' || payload === null || !('o' in payload)) {
        throw invalid({ message: 'cursor is not valid' })
    }
    const offset = payload.o
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
        throw invalid({ message: 'cursor is not valid' })
    }
    return offset
}

function parseJson({ text }: { text: string }): unknown {
    try {
        return JSON.parse(text)
    }
    catch {
        return null
    }
}

function single({ value }: { value: string | string[] | undefined }): string | undefined {
    return Array.isArray(value) ? value[0] : value
}

function invalid({ message }: { message: string }): Error {
    return pluginError({ status: 400, code: 'VALIDATION', params: { message }, message })
}

export const projectsUsage = { list }

const DEFAULT_LIMIT = 10
const MAX_LIMIT = 100
const DEFAULT_RANGE_MS = 30 * 24 * 60 * 60 * 1000

type ProjectCreditsPage = {
    data: ProjectCredits[]
    next: string | null
    previous: string | null
}
