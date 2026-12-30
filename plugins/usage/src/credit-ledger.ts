import type { CreditUsageEvent, PluginDatabase, SqlMigration } from '@librepieces/plugin-sdk/server'
import { rows } from './rows'

function migrations(): SqlMigration[] {
    return [
        {
            id: '0001-credit-table',
            up: `CREATE TABLE IF NOT EXISTS "${CREDIT_TABLE}" (
                "id" varchar(21) NOT NULL,
                "created" timestamp with time zone NOT NULL DEFAULT now(),
                "platformId" varchar(21) NOT NULL,
                "projectId" varchar NULL,
                "source" varchar NOT NULL,
                "credits" double precision NOT NULL,
                "idempotencyKey" varchar NOT NULL,
                CONSTRAINT "${CREDIT_TABLE}_pkey" PRIMARY KEY ("id"),
                CONSTRAINT "fk_${CREDIT_TABLE}_platform_id" FOREIGN KEY ("platformId") REFERENCES "platform"("id") ON DELETE CASCADE
            )`,
        },
        {
            id: '0002-credit-idempotency-index',
            up: `CREATE UNIQUE INDEX IF NOT EXISTS "idx_${CREDIT_TABLE}_platform_id_idempotency_key" ON "${CREDIT_TABLE}" ("platformId", "idempotencyKey")`,
        },
        {
            id: '0003-credit-platform-created-index',
            up: `CREATE INDEX IF NOT EXISTS "idx_${CREDIT_TABLE}_platform_id_created" ON "${CREDIT_TABLE}" ("platformId", "created")`,
        },
    ]
}

async function record({ database, newId, event }: { database: PluginDatabase, newId: () => string, event: CreditUsageEvent }): Promise<void> {
    if (!Number.isFinite(event.credits) || event.credits <= 0) {
        return
    }
    await database.query({
        sql: `INSERT INTO "${CREDIT_TABLE}" ("id", "created", "platformId", "projectId", "source", "credits", "idempotencyKey")
            SELECT $1, $2::timestamptz, "id", $4, $5, $6, $7 FROM "platform" WHERE "id" = $3
            ON CONFLICT ("platformId", "idempotencyKey") DO NOTHING`,
        params: [newId(), event.occurredAt, event.platformId, event.projectId, event.source, event.credits, event.idempotencyKey],
    })
}

async function platformTotal({ database, platformId, from }: { database: PluginDatabase, platformId: string, from: string }): Promise<number> {
    const result = await database.query({
        sql: `SELECT COALESCE(SUM("credits"), 0) AS "total" FROM "${CREDIT_TABLE}" WHERE "platformId" = $1 AND "created" >= $2::timestamptz`,
        params: [platformId, from],
    })
    const first = result[0]
    return first === undefined ? 0 : rows.decimal({ row: first, key: 'total' })
}

async function byProject({ database, platformId, from, to, limit, offset }: ByProjectParams): Promise<ProjectCredits[]> {
    const result = await database.query({
        sql: `SELECT c."projectId", p."displayName" AS "projectName",
                SUM(c."credits") AS "creditsUsed",
                SUM(CASE WHEN c."source" = $4 THEN 0 ELSE c."credits" END) AS "aiCreditsUsed"
            FROM "${CREDIT_TABLE}" c
            JOIN "project" p ON p."id" = c."projectId" AND p."platformId" = c."platformId"
            WHERE c."platformId" = $1 AND c."created" >= $2::timestamptz AND c."created" <= $3::timestamptz
            GROUP BY c."projectId", p."displayName"
            ORDER BY "creditsUsed" DESC, c."projectId" ASC
            LIMIT $5 OFFSET $6`,
        params: [platformId, from, to, RUN_SOURCE, limit, offset],
    })
    return result.map((row) => ({
        projectId: rows.text({ row, key: 'projectId' }),
        projectName: rows.text({ row, key: 'projectName' }),
        creditsUsed: rows.decimal({ row, key: 'creditsUsed' }),
        aiCreditsUsed: rows.decimal({ row, key: 'aiCreditsUsed' }),
    }))
}

export const creditLedger = { migrations, record, platformTotal, byProject }

const CREDIT_TABLE = 'librepieces_usage_credit'
const RUN_SOURCE = 'flow_run'

export type ProjectCredits = {
    projectId: string
    projectName: string
    creditsUsed: number
    aiCreditsUsed: number
}

type ByProjectParams = {
    database: PluginDatabase
    platformId: string
    from: string
    to: string
    limit: number
    offset: number
}
