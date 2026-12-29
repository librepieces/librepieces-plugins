import type { Row } from '@librepieces/plugin-sdk/server'

function text({ row, key }: { row: Row, key: string }): string {
    const value = row[key]
    if (typeof value === 'string') {
        return value
    }
    if (value instanceof Date) {
        return value.toISOString()
    }
    return value === null || value === undefined ? '' : String(value)
}

function nullableText({ row, key }: { row: Row, key: string }): string | null {
    const value = row[key]
    return value === null || value === undefined ? null : text({ row, key })
}

function texts({ row, key }: { row: Row, key: string }): string[] {
    const value = row[key]
    if (Array.isArray(value)) {
        return value.filter((item): item is string => typeof item === 'string')
    }
    if (typeof value === 'string' && value.startsWith('{') && value.endsWith('}')) {
        const inner = value.slice(1, -1)
        return inner.length === 0 ? [] : inner.split(',').map((item) => item.replace(/^"|"$/g, ''))
    }
    return []
}

function count({ row, key }: { row: Row, key: string }): number {
    const value = Number(row[key])
    return Number.isFinite(value) ? value : 0
}

function flag({ row, key }: { row: Row, key: string }): boolean {
    const value = row[key]
    return value === true || value === 't' || value === 'true' || value === 1
}

export const rows = { text, nullableText, texts, count, flag }
