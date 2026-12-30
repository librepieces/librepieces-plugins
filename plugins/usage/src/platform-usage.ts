import type { PluginDatabase } from '@librepieces/plugin-sdk/server'
import { creditLedger } from './credit-ledger'
import { rows } from './rows'

async function compute({ database, platformId, includedCredits, now }: ComputeParams): Promise<PlatformUsage> {
    const [counts, creditsUsed] = await Promise.all([
        countResources({ database, platformId }),
        creditLedger.platformTotal({ database, platformId, from: monthStart({ now }) }),
    ])
    return {
        creditsUsed,
        creditsRemaining: includedCredits > 0 ? Math.max(0, includedCredits - creditsUsed) : null,
        creditsNextResetAt: null,
        appSumoAiCreditsUsed: null,
        appSumoAiCreditsRemaining: null,
        activeFlows: counts.activeFlows,
        teamProjects: counts.teamProjects,
        users: counts.activeUsers + counts.invitedSeats,
        activeUsers: counts.activeUsers,
        invitedSeats: counts.invitedSeats,
    }
}

async function countResources({ database, platformId }: { database: PluginDatabase, platformId: string }): Promise<ResourceCounts> {
    const result = await database.query({
        sql: `SELECT
                (SELECT COUNT(*) FROM "user" u WHERE u."platformId" = $1 AND u."status" = 'ACTIVE') AS "activeUsers",
                (SELECT COUNT(DISTINCT lower(i."email")) FROM "user_invitation" i
                    WHERE i."platformId" = $1
                    AND i."status" IN ('PENDING', 'ACCEPTED')
                    AND i."updated" > now() - make_interval(days => $2)
                    AND NOT EXISTS (
                        SELECT 1 FROM "user" pu JOIN "user_identity" ui ON ui."id" = pu."identityId"
                        WHERE pu."platformId" = $1 AND lower(ui."email") = lower(i."email")
                    )) AS "invitedSeats",
                (SELECT COUNT(*) FROM "flow" f JOIN "project" fp ON fp."id" = f."projectId"
                    WHERE fp."platformId" = $1 AND fp."deleted" IS NULL AND f."status" = 'ENABLED') AS "activeFlows",
                (SELECT COUNT(*) FROM "project" tp
                    WHERE tp."platformId" = $1 AND tp."deleted" IS NULL AND tp."type" = 'TEAM') AS "teamProjects"`,
        params: [platformId, INVITATION_RESERVATION_DAYS],
    })
    const row = result[0] ?? {}
    return {
        activeUsers: rows.integer({ row, key: 'activeUsers' }),
        invitedSeats: rows.integer({ row, key: 'invitedSeats' }),
        activeFlows: rows.integer({ row, key: 'activeFlows' }),
        teamProjects: rows.integer({ row, key: 'teamProjects' }),
    }
}

function monthStart({ now }: { now: Date }): string {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString()
}

export const platformUsage = { compute }

const INVITATION_RESERVATION_DAYS = 7

export type PlatformUsage = {
    creditsUsed: number
    creditsRemaining: number | null
    creditsNextResetAt: string | null
    appSumoAiCreditsUsed: number | null
    appSumoAiCreditsRemaining: number | null
    activeFlows: number
    teamProjects: number
    users: number
    activeUsers: number
    invitedSeats: number
}

type ResourceCounts = {
    activeUsers: number
    invitedSeats: number
    activeFlows: number
    teamProjects: number
}

type ComputeParams = {
    database: PluginDatabase
    platformId: string
    includedCredits: number
    now: Date
}
