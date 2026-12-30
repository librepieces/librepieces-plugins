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

function decimal({ row, key }: { row: Row, key: string }): number {
    const value = Number(row[key])
    return Number.isFinite(value) ? value : 0
}

function integer({ row, key }: { row: Row, key: string }): number {
    return Math.trunc(decimal({ row, key }))
}

export const rows = { text, decimal, integer }
