import { Row } from '@librepieces/plugin-sdk/server'

export const db = {
    json(value: unknown): string {
        return JSON.stringify(value, (_key, entry: unknown) => typeof entry === 'string' ? entry.replace(NUL_CHARACTER, '') : entry)
    },

    iso(value: unknown): string {
        if (value instanceof Date) {
            return value.toISOString()
        }
        return typeof value === 'string' ? new Date(value).toISOString() : new Date(0).toISOString()
    },

    str(row: Row, key: string): string {
        const value = row[key]
        return typeof value === 'string' ? value : String(value ?? '')
    },

    nullableStr(row: Row, key: string): string | null {
        const value = row[key]
        return typeof value === 'string' ? value : null
    },

    nullableNum(row: Row, key: string): number | null {
        const value = row[key]
        if (typeof value === 'number') {
            return value
        }
        if (typeof value === 'string' && value.trim().length > 0 && Number.isFinite(Number(value))) {
            return Number(value)
        }
        return null
    },

    list(row: Row, key: string): unknown[] {
        const value = parsedJson(row[key])
        return Array.isArray(value) ? value : []
    },

    nullableList(row: Row, key: string): unknown[] | null {
        const value = parsedJson(row[key])
        return Array.isArray(value) ? value : null
    },

    record(value: unknown): Record<string, unknown> | null {
        const parsed = parsedJson(value)
        return isRecord(parsed) ? parsed : null
    },

    strings(row: Row, key: string): string[] {
        return db.list(row, key).filter((entry): entry is string => typeof entry === 'string')
    },

    isRecord,
}

function parsedJson(value: unknown): unknown {
    if (typeof value !== 'string') {
        return value
    }
    try {
        return JSON.parse(value)
    }
    catch {
        return value
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const NUL_CHARACTER = new RegExp(String.fromCharCode(0), 'g')
