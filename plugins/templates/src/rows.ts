import { PlatformTemplateRecord, PlatformTemplateStatus, PlatformTemplateTag, Row } from '@librepieces/plugin-sdk/server'

export const templateRows = {
    toRecord({ row }: { row: Row }): PlatformTemplateRecord {
        return {
            id: requireString({ row, column: 'id' }),
            created: requireTimestamp({ row, column: 'created' }),
            updated: requireTimestamp({ row, column: 'updated' }),
            type: 'CUSTOM',
            platformId: requireString({ row, column: 'platformId' }),
            status: requireStatus({ row }),
            name: requireString({ row, column: 'name' }),
            summary: requireString({ row, column: 'summary' }),
            description: requireString({ row, column: 'description' }),
            tags: requireArray({ row, column: 'tags' }).filter(isTag),
            blogUrl: optionalString({ row, column: 'blogUrl' }),
            metadata: optionalObject({ row, column: 'metadata' }),
            author: requireString({ row, column: 'author' }),
            categories: requireArray({ row, column: 'categories' }).filter(isString),
            pieces: requireArray({ row, column: 'pieces' }).filter(isString),
            flows: optionalArray({ row, column: 'flows' }).filter(isObject),
            tables: isNullish(row.tables) ? null : requireArray({ row, column: 'tables' }).filter(isObject),
        }
    },
}

function requireString({ row, column }: ColumnRef): string {
    const value = row[column]
    if (!isString(value)) {
        throw invalid({ column })
    }
    return value
}

function optionalString({ row, column }: ColumnRef): string | null {
    const value = row[column]
    return isString(value) ? value : null
}

function requireTimestamp({ row, column }: ColumnRef): string {
    const value = row[column]
    if (value instanceof Date) {
        return value.toISOString()
    }
    if (isString(value)) {
        return value
    }
    throw invalid({ column })
}

function requireStatus({ row }: { row: Row }): PlatformTemplateStatus {
    const value = row.status
    if (value === 'PUBLISHED' || value === 'ARCHIVED') {
        return value
    }
    throw invalid({ column: 'status' })
}

function requireArray({ row, column }: ColumnRef): unknown[] {
    const value = parseJson({ value: row[column] })
    if (!Array.isArray(value)) {
        throw invalid({ column })
    }
    return value
}

function optionalArray({ row, column }: ColumnRef): unknown[] {
    return isNullish(row[column]) ? [] : requireArray({ row, column })
}

function optionalObject({ row, column }: ColumnRef): Record<string, unknown> | null {
    const value = parseJson({ value: row[column] })
    return isObject(value) ? value : null
}

function parseJson({ value }: { value: unknown }): unknown {
    return isString(value) ? JSON.parse(value) : value
}

function isTag(value: unknown): value is PlatformTemplateTag {
    return isObject(value) && isString(value.title) && isString(value.color) && (value.icon === undefined || isString(value.icon))
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isString(value: unknown): value is string {
    return typeof value === 'string'
}

function isNullish(value: unknown): boolean {
    return value === null || value === undefined
}

function invalid({ column }: { column: string }): Error {
    return new Error(`Template row has an invalid "${column}" column`)
}

type ColumnRef = {
    row: Row
    column: string
}
