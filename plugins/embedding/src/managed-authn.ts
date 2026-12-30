import { createHash } from 'node:crypto'
import { pluginError, PluginRequest, ServerContext } from '@librepieces/plugin-sdk/server'
import { ExternalClaims, externalToken } from './external-token'
import { values } from './values'

export const managedAuthn = {
    register({ ctx }: { ctx: ServerContext }): void {
        ctx.http.route({
            method: 'POST',
            path: '/managed-authn/external-token',
            mount: 'api',
            access: 'public',
            rateLimit: { max: SIGN_IN_RATE_LIMIT_MAX, timeWindowMs: SIGN_IN_RATE_LIMIT_WINDOW_MS },
            handler: async (request) => {
                const token = values.field({ value: request.body, key: 'externalAccessToken' })
                if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
                    throw pluginError({ status: 400, code: 'VALIDATION', params: { message: 'externalAccessToken must be a non-empty string' } })
                }
                const verified = await externalToken.verify({ ctx, token, nowSeconds: Math.floor(Date.now() / 1000) })
                const session = await signIn({ ctx, platformId: verified.platformId, claims: verified.claims, request })
                return { body: session }
            },
        })
    },
}

async function signIn({ ctx, platformId, claims, request }: { ctx: ServerContext, platformId: string, claims: ExternalClaims, request: PluginRequest }): Promise<Record<string, unknown>> {
    await assertRoleExists({ ctx, platformId, roleName: claims.roleName })
    const pieceSetKey = await resolvePieceSetKey({ ctx, platformId, requested: claims.pieceSetKey })
    const known = await ctx.directory.findUser({ platformId, externalId: claims.externalUserId })
    const user = await ctx.directory.upsertUser({
        platformId,
        email: managedEmail({ platformId, externalUserId: claims.externalUserId }),
        firstName: claims.firstName,
        lastName: claims.lastName,
        provider: 'JWT',
        externalId: claims.externalUserId,
    })
    const existing = await ctx.directory.findProject({ platformId, externalId: claims.externalProjectId })
    const project = await ctx.directory.upsertProject({
        platformId,
        externalId: claims.externalProjectId,
        displayName: existing?.displayName ?? claims.externalProjectId,
        ...(claims.concurrencyPool === undefined ? {} : { concurrencyPool: claims.concurrencyPool }),
        ...(pieceSetKey === undefined ? {} : { pieceSetKey }),
    })
    await ctx.directory.setMember({ projectId: project.id, userId: user.id, roleName: claims.roleName })
    ctx.log.debug('Managed user signed in', { platformId, userId: user.id, projectId: project.id })
    ctx.events.emitApplicationEvent({
        action: known === null ? 'user.signed.up' : 'user.signed.in',
        data: known === null ? { method: 'JWT', source: 'managed' } : { method: 'JWT' },
        actor: { platformId, userId: user.id, projectId: project.id, request },
    })
    return ctx.directory.issueSession({ userId: user.id, platformId, projectId: project.id })
}

async function assertRoleExists({ ctx, platformId, roleName }: { ctx: ServerContext, platformId: string, roleName: string }): Promise<void> {
    const roles = await ctx.database.query({
        sql: 'SELECT "id" FROM "project_role" WHERE ("platformId" = $1 OR "platformId" IS NULL) AND lower("name") = lower($2) LIMIT 1',
        params: [platformId, roleName],
    })
    if (roles.length === 0) {
        throw pluginError({ status: 400, code: 'VALIDATION', params: { message: `Project role ${roleName} not found` } })
    }
}

async function resolvePieceSetKey({ ctx, platformId, requested }: { ctx: ServerContext, platformId: string, requested: string | null | undefined }): Promise<string | null | undefined> {
    if (requested === undefined || requested === null) {
        return requested
    }
    const pieceSets = await ctx.database.query({
        sql: 'SELECT "id" FROM "piece_set" WHERE "platformId" = $1 AND "key" = $2 LIMIT 1',
        params: [platformId, requested],
    })
    if (pieceSets.length > 0) {
        return requested
    }
    ctx.log.info('Piece set key not found, the project uses the default set', { platformId, pieceSetKey: requested })
    return null
}

function managedEmail({ platformId, externalUserId }: { platformId: string, externalUserId: string }): string {
    const digest = createHash('sha256').update(`${platformId}\n${externalUserId}`).digest('hex').slice(0, EMAIL_DIGEST_LENGTH)
    return `${digest}@${platformId.toLowerCase()}.${MANAGED_EMAIL_DOMAIN}`
}

const MAX_TOKEN_LENGTH = 16384
const SIGN_IN_RATE_LIMIT_MAX = 50
const SIGN_IN_RATE_LIMIT_WINDOW_MS = 60_000
const EMAIL_DIGEST_LENGTH = 40
const MANAGED_EMAIL_DOMAIN = 'managed.librepieces.local'
