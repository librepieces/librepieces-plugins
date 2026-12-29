import { AgentProject, Row, ServerContext } from '@librepieces/plugin-sdk/server'
import { AgentUser } from './agent-store'
import { db } from './db'

export const pieceConnections = {
    normalizePieceName({ pieceName }: { pieceName: string }): string {
        const trimmed = pieceName.trim()
        if (trimmed.startsWith('@')) {
            return trimmed
        }
        return `${PIECE_PREFIX}${trimmed.replace(/^piece-/, '')}`
    },

    async pieceAuth({ ctx, platformId, pieceName }: { ctx: ServerContext, platformId: string, pieceName: string }): Promise<PieceAuthInfo | null> {
        const [row] = await ctx.database.query({
            sql: 'SELECT "displayName", "auth", "actions" FROM "piece_metadata" WHERE "name" = $1 AND ("platformId" IS NULL OR "platformId" = $2) ORDER BY "created" DESC LIMIT 1',
            params: [pieceName, platformId],
        })
        if (row === undefined) {
            return null
        }
        const auth = parsed(row.auth)
        return {
            displayName: db.str(row, 'displayName'),
            authType: authTypeOf({ auth }),
            requiresAuth: auth !== null && auth !== undefined && !(Array.isArray(auth) && auth.length === 0),
            actions: db.record(row.actions) ?? {},
        }
    },

    actionRequiresAuth({ piece, actionName }: { piece: PieceAuthInfo, actionName: string }): boolean | undefined {
        if (!piece.requiresAuth) {
            return false
        }
        const action = piece.actions[actionName]
        if (!db.isRecord(action)) {
            return undefined
        }
        return action.requireAuth !== false
    },

    async list({ ctx, user, pieceName, preferredProjectId }: { ctx: ServerContext, user: AgentUser, pieceName: string, preferredProjectId: string | null }): Promise<ConnectionChoice[]> {
        const projects = await readableProjects({ ctx, user })
        if (projects.length === 0) {
            return []
        }
        const rows = await ctx.database.query({
            sql: `SELECT "id", "externalId", "displayName", "status", "projectIds", "scope", "updated" FROM "app_connection"
                  WHERE "platformId" = $1 AND "pieceName" = $2 AND ("scope" = 'PLATFORM' OR "projectIds" && $3::varchar[])
                  ORDER BY "updated" DESC
                  LIMIT $4`,
            params: [user.platformId, pieceName, projects.map((project) => project.id), MAX_CONNECTIONS],
        })
        return rows.flatMap((row) => {
            const project = projectFor({ row, projects, preferredProjectId })
            if (project === null) {
                return []
            }
            return [{
                connectionId: db.str(row, 'id'),
                label: db.str(row, 'displayName'),
                externalId: db.str(row, 'externalId'),
                project: project.displayName,
                projectId: project.id,
                status: db.str(row, 'status'),
                updated: db.iso(row.updated),
            }]
        })
    },

    toOption({ choice }: { choice: ConnectionChoice }): ConnectionOption {
        return { label: choice.label, project: choice.project, externalId: choice.externalId, projectId: choice.projectId, status: choice.status, updated: choice.updated }
    },
}

async function readableProjects({ ctx, user }: { ctx: ServerContext, user: AgentUser }): Promise<AgentProject[]> {
    const projects = await ctx.agents.userProjects({ platformId: user.platformId, userId: user.userId })
    const checked = await Promise.all(projects.map(async (project) => ({ project, ok: await canReadConnections({ ctx, user, projectId: project.id }) })))
    return checked.filter((entry) => entry.ok).map((entry) => entry.project)
}

async function canReadConnections({ ctx, user, projectId }: { ctx: ServerContext, user: AgentUser, projectId: string }): Promise<boolean> {
    try {
        await ctx.access.assertProjectPermission({
            principal: { kind: 'user', id: user.userId, userId: user.userId, platformId: user.platformId, projectId },
            projectId,
            permission: 'READ_APP_CONNECTION',
        })
        return true
    }
    catch {
        return false
    }
}

function projectFor({ row, projects, preferredProjectId }: { row: Row, projects: AgentProject[], preferredProjectId: string | null }): AgentProject | null {
    const linked = new Set(db.strings(row, 'projectIds'))
    const preferred = projects.find((project) => project.id === preferredProjectId)
    if (preferred !== undefined && (linked.has(preferred.id) || db.str(row, 'scope') === 'PLATFORM')) {
        return preferred
    }
    return projects.find((project) => linked.has(project.id)) ?? (db.str(row, 'scope') === 'PLATFORM' ? projects[0] ?? null : null)
}

function parsed(value: unknown): unknown {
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

function authTypeOf({ auth }: { auth: unknown }): string | null {
    const first = Array.isArray(auth) ? auth[0] : auth
    return db.isRecord(first) && typeof first.type === 'string' ? first.type : null
}

const PIECE_PREFIX = '@activepieces/piece-'
const MAX_CONNECTIONS = 50

export type PieceAuthInfo = {
    displayName: string
    authType: string | null
    requiresAuth: boolean
    actions: Record<string, unknown>
}

export type ConnectionChoice = ConnectionOption & {
    connectionId: string
}

export type ConnectionOption = {
    label: string
    project: string
    externalId: string
    projectId: string
    status: string
    updated: string
}
