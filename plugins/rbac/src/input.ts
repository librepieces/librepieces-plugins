import { pluginError, type PluginRequest } from '@librepieces/plugin-sdk/server'

function body({ request }: { request: PluginRequest }): Record<string, unknown> {
    const value = request.body
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw invalid({ message: 'Request body must be an object' })
    }
    return Object.fromEntries(Object.entries(value))
}

function queryString({ request, key }: { request: PluginRequest, key: string }): string | undefined {
    const value = request.query[key]
    const first = Array.isArray(value) ? value[0] : value
    return first === undefined || first.length === 0 ? undefined : first
}

function param({ request, key }: { request: PluginRequest, key: string }): string {
    const value = request.params[key]
    if (value === undefined || value.length === 0) {
        throw invalid({ message: `Missing path parameter ${key}` })
    }
    return value
}

function optionalString({ value, field }: { value: unknown, field: string }): string | undefined {
    if (value === undefined || value === null) {
        return undefined
    }
    if (typeof value !== 'string') {
        throw invalid({ message: `${field} must be a string` })
    }
    return value
}

function requiredString({ value, field }: { value: unknown, field: string }): string {
    const text = optionalString({ value, field })
    if (text === undefined || text.trim().length === 0) {
        throw invalid({ message: `${field} is required` })
    }
    return text
}

function optionalStrings({ value, field }: { value: unknown, field: string }): string[] | undefined {
    if (value === undefined || value === null) {
        return undefined
    }
    if (!Array.isArray(value) || !value.every((item): item is string => typeof item === 'string')) {
        throw invalid({ message: `${field} must be a list of strings` })
    }
    return [...new Set(value)]
}

function permissions({ value, field, known }: { value: unknown, field: string, known: string[] }): string[] | undefined {
    const list = optionalStrings({ value, field })
    const unrecognized = list?.filter((permission) => !known.includes(permission)) ?? []
    if (unrecognized.length > 0) {
        throw invalid({ message: `${field} contains unknown permissions: ${unrecognized.join(', ')}` })
    }
    return list
}

function roleName({ value, field }: { value: unknown, field: string }): string {
    const name = requiredString({ value, field }).trim()
    if (!SAFE_NAME.test(name) || name.length > MAX_NAME_LENGTH) {
        throw invalid({ message: `${field} is not a valid role name` })
    }
    return name
}

function page({ request }: { request: PluginRequest }): { offset: number, limit: number } {
    const requested = Number(queryString({ request, key: 'limit' }) ?? DEFAULT_LIMIT)
    const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, MAX_LIMIT) : DEFAULT_LIMIT
    const cursor = queryString({ request, key: 'cursor' })
    const decoded = cursor === undefined ? 0 : Number(Buffer.from(cursor, 'base64').toString('utf8'))
    const offset = Number.isInteger(decoded) && decoded > 0 ? decoded : 0
    return { offset, limit }
}

function seekPage<T>({ items, offset, limit }: { items: T[], offset: number, limit: number }): { data: T[], next: string | null, previous: string | null } {
    return {
        data: items.slice(0, limit),
        next: items.length > limit ? encodeCursor({ offset: offset + limit }) : null,
        previous: offset > 0 ? encodeCursor({ offset: Math.max(0, offset - limit) }) : null,
    }
}

function encodeCursor({ offset }: { offset: number }): string {
    return Buffer.from(String(offset), 'utf8').toString('base64')
}

function invalid({ message }: { message: string }): Error {
    return pluginError({ status: 400, code: 'VALIDATION', message })
}

function notFound({ entityType, entityId }: { entityType: string, entityId: string }): Error {
    return pluginError({ status: 404, code: 'ENTITY_NOT_FOUND', params: { entityType, entityId }, message: `${entityType} ${entityId} not found` })
}

export const input = { body, queryString, param, optionalString, requiredString, optionalStrings, permissions, roleName, page, seekPage, invalid, notFound }

const SAFE_NAME = /^[^./]+$/
const MAX_NAME_LENGTH = 100
const DEFAULT_LIMIT = 10
const MAX_LIMIT = 100
