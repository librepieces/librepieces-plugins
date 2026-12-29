import { PluginRequest, Row } from '@librepieces/plugin-sdk/server'
import { ssoErrors } from './errors'

function text({ row, key }: { row: Row, key: string }): string {
    const value = row[key]
    if (typeof value === 'string') {
        return value
    }
    if (value instanceof Date) {
        return value.toISOString()
    }
    if (typeof value === 'number' || typeof value === 'bigint') {
        return String(value)
    }
    return ''
}

function count({ row, key }: { row: Row, key: string }): number {
    const value = Number(text({ row, key }))
    return Number.isFinite(value) ? value : 0
}

function flag({ row, key }: { row: Row, key: string }): boolean {
    const value = row[key]
    return value === true || value === 'true' || value === 't'
}

function json({ row, key }: { row: Row, key: string }): unknown {
    const value = row[key]
    if (typeof value !== 'string') {
        return value ?? null
    }
    const { data } = attemptSync(() => JSON.parse(value))
    return data ?? null
}

function platformOf({ request }: { request: PluginRequest }): string {
    if (request.principal === null) {
        throw ssoErrors.unauthenticated()
    }
    return request.principal.platformId
}

function queryValue({ request, name }: { request: PluginRequest, name: string }): string | null {
    const value = request.query[name]
    const first = Array.isArray(value) ? value[0] : value
    return first === undefined || first.trim().length === 0 ? null : first.trim()
}

async function attempt<T>(work: () => Promise<T>): Promise<Outcome<T>> {
    try {
        return { data: await work(), error: null }
    }
    catch (error) {
        return { data: null, error: error instanceof Error ? error : new Error(String(error)) }
    }
}

function attemptSync<T>(work: () => T): Outcome<T> {
    try {
        return { data: work(), error: null }
    }
    catch (error) {
        return { data: null, error: error instanceof Error ? error : new Error(String(error)) }
    }
}

export const values = {
    text,
    count,
    flag,
    json,
    platformOf,
    queryValue,
    attempt,
    attemptSync,
}

export type Outcome<T> = { data: T, error: null } | { data: null, error: Error }
