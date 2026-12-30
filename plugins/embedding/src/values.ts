function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function field({ value, key }: { value: unknown, key: string }): unknown {
    return isRecord(value) ? value[key] : undefined
}

function timestamp({ value }: { value: unknown }): string {
    if (value instanceof Date) {
        return value.toISOString()
    }
    return String(value)
}

function optionalString({ value }: { value: unknown }): string | undefined {
    if (typeof value !== 'string') {
        return undefined
    }
    const trimmed = value.trim()
    return trimmed.length === 0 ? undefined : trimmed
}

export const values = {
    isRecord,
    field,
    timestamp,
    optionalString,
}
