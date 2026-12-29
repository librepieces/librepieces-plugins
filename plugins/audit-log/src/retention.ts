import type { PluginDatabase, PluginLogger } from '@librepieces/plugin-sdk/server'

let autovacuumChecked = false

async function run({ database, log, env }: RetentionParams): Promise<void> {
    if (env(PAUSED_ENV) === 'true') {
        log.info('Audit log retention is paused')
        return
    }
    const ceiling = parseCeiling({ value: env(DAYS_ENV) })
    const platforms = await database.query({ sql: 'SELECT "id", "auditLogRetentionDays" FROM "platform" ORDER BY "id"' })
    const now = Date.now()
    let budget = MAX_DELETES_PER_RUN
    for (const platform of platforms) {
        const platformId = typeof platform.id === 'string' ? platform.id : null
        const days = effectiveDays({ saved: toDays({ value: platform.auditLogRetentionDays }), ceiling })
        if (platformId === null || days === null) {
            continue
        }
        const cutoff = new Date(now - days * DAY_MS).toISOString()
        const deleted = budget > 0 ? await purgePlatform({ database, platformId, cutoff, budget }) : 0
        budget -= deleted
        if (deleted > 0) {
            log.info('Expired audit events deleted', { platformId, deleted, retentionDays: days })
            await tuneAutovacuum({ database, log })
        }
        if (budget <= 0 && await hasExpired({ database, platformId, cutoff })) {
            log.warn('Audit log retention is behind for this platform, the next runs continue the cleanup', { platformId, retentionDays: days })
        }
    }
}

async function purgePlatform({ database, platformId, cutoff, budget }: { database: PluginDatabase, platformId: string, cutoff: string, budget: number }): Promise<number> {
    let total = 0
    while (total < budget) {
        const batch = Math.min(BATCH_SIZE, budget - total)
        const rows = await database.query({
            sql: `WITH "expired" AS (
                    SELECT "id" FROM "audit_event"
                    WHERE "platformId" = $1 AND "created" < $2::timestamptz
                    ORDER BY "created" ASC, "id" ASC
                    LIMIT $3
                ), "removed" AS (
                    DELETE FROM "audit_event" WHERE "id" IN (SELECT "id" FROM "expired") RETURNING 1
                )
                SELECT count(*)::int AS "deleted" FROM "removed"`,
            params: [platformId, cutoff, batch],
        })
        const deleted = Number(rows[0]?.deleted ?? 0)
        total += deleted
        if (deleted < batch) {
            return total
        }
        await sleep({ ms: PAUSE_BETWEEN_BATCHES_MS })
    }
    return total
}

async function hasExpired({ database, platformId, cutoff }: { database: PluginDatabase, platformId: string, cutoff: string }): Promise<boolean> {
    const rows = await database.query({
        sql: 'SELECT 1 AS "found" FROM "audit_event" WHERE "platformId" = $1 AND "created" < $2::timestamptz LIMIT 1',
        params: [platformId, cutoff],
    })
    return rows.length > 0
}

async function tuneAutovacuum({ database, log }: { database: PluginDatabase, log: PluginLogger }): Promise<void> {
    if (autovacuumChecked) {
        return
    }
    autovacuumChecked = true
    try {
        const rows = await database.query({ sql: 'SELECT "reloptions" FROM "pg_class" WHERE "oid" = to_regclass(\'audit_event\')' })
        const options = rows[0]?.reloptions
        const current = Array.isArray(options) ? options : []
        if (current.some((option) => typeof option === 'string' && option.startsWith(`${SCALE_FACTOR_OPTION}=`))) {
            return
        }
        await database.query({ sql: `ALTER TABLE "audit_event" SET (${SCALE_FACTOR_OPTION} = ${SCALE_FACTOR})` })
        log.info('Set autovacuum_vacuum_scale_factor on audit_event', { value: SCALE_FACTOR })
    }
    catch (error) {
        log.warn('Could not set autovacuum_vacuum_scale_factor on audit_event', { error: error instanceof Error ? error.message : String(error) })
    }
}

function effectiveDays({ saved, ceiling }: { saved: number | null, ceiling: number | null }): number | null {
    if (saved === null) {
        return ceiling
    }
    const days = Math.max(saved, MIN_DAYS)
    return ceiling === null ? days : Math.min(days, ceiling)
}

function parseCeiling({ value }: { value: string | undefined }): number | null {
    if (value === undefined || !WHOLE_DAYS_PATTERN.test(value)) {
        return null
    }
    const days = Number(value)
    return days >= MIN_DAYS && days <= MAX_DAYS ? days : null
}

function toDays({ value }: { value: unknown }): number | null {
    if (value === null || value === undefined) {
        return null
    }
    const days = Number(value)
    return Number.isInteger(days) && days > 0 ? days : null
}

async function sleep({ ms }: { ms: number }): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms))
}

export const auditLogRetention = { run }

const PAUSED_ENV = 'AP_AUDIT_LOG_RETENTION_PAUSED'
const DAYS_ENV = 'AP_AUDIT_LOG_RETENTION_DAYS'
const MIN_DAYS = 30
const MAX_DAYS = 3650
const DAY_MS = 24 * 60 * 60 * 1000
const BATCH_SIZE = 5000
const MAX_DELETES_PER_RUN = 1_000_000
const PAUSE_BETWEEN_BATCHES_MS = 200
const SCALE_FACTOR_OPTION = 'autovacuum_vacuum_scale_factor'
const SCALE_FACTOR = 0.02
const WHOLE_DAYS_PATTERN = /^\d+$/

type RetentionParams = {
    database: PluginDatabase
    log: PluginLogger
    env: (name: string) => string | undefined
}
