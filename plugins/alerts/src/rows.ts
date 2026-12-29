import type { Row } from '@librepieces/plugin-sdk/server'

function text({ row, key }: { row: Row, key: string }): string {
    const value = row[key]
    if (typeof value === 'string') {
        return value
    }
    if (value === null || value === undefined) {
        return ''
    }
    return String(value)
}

function nullableText({ row, key }: { row: Row, key: string }): string | null {
    const value = row[key]
    return value === null || value === undefined ? null : text({ row, key })
}

function integer({ row, key }: { row: Row, key: string }): number {
    const value = Number(row[key])
    return Number.isFinite(value) ? Math.trunc(value) : 0
}

function bool({ row, key }: { row: Row, key: string }): boolean {
    const value = row[key]
    return value === true || value === 't' || value === 'true'
}

function iso({ row, key }: { row: Row, key: string }): string {
    const value = row[key]
    const date = value instanceof Date ? value : new Date(text({ row, key }))
    return Number.isNaN(date.getTime()) ? text({ row, key }) : date.toISOString()
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export const rows = { text, nullableText, integer, bool, iso, isRecord }
