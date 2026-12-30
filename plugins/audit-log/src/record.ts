import type { ApplicationEventRecord, PluginDatabase } from '@librepieces/plugin-sdk/server'

async function record({ database, event }: { database: PluginDatabase, event: ApplicationEventRecord }): Promise<void> {
    if (event.action.startsWith(SKIPPED_ACTION_PREFIX)) {
        return
    }
    const projectDisplayName = event.projectDisplayName ?? await lookupProjectName({ database, platformId: event.platformId, projectId: event.projectId })
    await database.query({
        sql: `INSERT INTO "audit_event" ("id", "created", "updated", "platformId", "projectId", "action", "userEmail", "projectDisplayName", "data", "ip", "userId")
            VALUES ($1, $2::timestamptz, $2::timestamptz, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)
            ON CONFLICT ("id") DO NOTHING`,
        params: [
            event.id,
            event.created,
            event.platformId,
            event.projectId,
            stripNul({ value: event.action }),
            nullableText({ value: actorEmail({ event }) }),
            nullableText({ value: projectDisplayName }),
            JSON.stringify(sanitize({ value: withProject({ data: event.data, projectDisplayName }) })),
            nullableText({ value: event.ip }),
            event.userId,
        ],
    })
}

async function lookupProjectName({ database, platformId, projectId }: { database: PluginDatabase, platformId: string, projectId: string | null }): Promise<string | null> {
    if (projectId === null) {
        return null
    }
    const rows = await database.query({
        sql: 'SELECT "displayName" FROM "project" WHERE "id" = $1 AND "platformId" = $2',
        params: [projectId, platformId],
    })
    const name = rows[0]?.displayName
    return typeof name === 'string' ? name : null
}

function withProject({ data, projectDisplayName }: { data: Record<string, unknown>, projectDisplayName: string | null }): Record<string, unknown> {
    if (projectDisplayName === null || (data.project !== undefined && data.project !== null)) {
        return data
    }
    return { ...data, project: { displayName: projectDisplayName } }
}

function sanitize({ value }: { value: unknown }): unknown {
    if (typeof value === 'string') {
        return stripNul({ value })
    }
    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? null : value.toISOString()
    }
    if (Array.isArray(value)) {
        return value.map((item: unknown) => sanitize({ value: item }))
    }
    if (typeof value === 'object' && value !== null) {
        return Object.fromEntries(Object.entries(value).map(([key, entry]) => [stripNul({ value: key }), sanitize({ value: entry })]))
    }
    return value
}

function actorEmail({ event }: { event: ApplicationEventRecord }): string | null {
    if (event.userEmail !== null || event.action !== INVITATION_ACCEPTED) {
        return event.userEmail
    }
    const invitation = event.data.invitation
    if (typeof invitation === 'object' && invitation !== null && 'email' in invitation && typeof invitation.email === 'string') {
        return invitation.email
    }
    return null
}

function nullableText({ value }: { value: string | null }): string | null {
    return value === null ? null : stripNul({ value })
}

function stripNul({ value }: { value: string }): string {
    return value.replaceAll(NUL, '')
}

export const auditEventRecorder = { record }

const SKIPPED_ACTION_PREFIX = 'official_piece.'
const NUL = '\u0000'
const INVITATION_ACCEPTED = 'user.invitation.accepted'
