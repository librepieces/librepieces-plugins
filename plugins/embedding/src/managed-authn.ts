import { createHash } from 'node:crypto'
import { pluginError, ServerContext } from '@librepieces/plugin-sdk/server'
import { ExternalClaims, externalToken } from './external-token'
import { values } from './values'

export const managedAuthn = {
    register({ ctx }: { ctx: ServerContext }): void {
        ctx.http.route({
            method: 'POST',
            path: '/managed-authn/external-token',
            mount: 'api',
            access: 'public',
            handler: async (request) => {
                const token = values.field({ value: request.body, key: 'externalAccessToken' })
                if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
                    throw pluginError({ status: 400, code: 'VALIDATION', params: { message: 'externalAccessToken must be a non-empty string' } })
                }
                const verified = await externalToken.verify({ ctx, token, nowSeconds: Math.floor(Date.now() / 1000) })
                const session = await signIn({ ctx, platformId: verified.platformId, claims: verified.claims })
                return { body: session }
            },
        })
    },
}

async function signIn({ ctx, platformId, claims }: { ctx: ServerContext, platformId: string, claims: ExternalClaims }): Promise<Record<string, unknown>> {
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
        ...(claims.pieceSetKey === undefined ? {} : { pieceSetKey: claims.pieceSetKey }),
    })
    await ctx.directory.setMember({ projectId: project.id, userId: user.id, roleName: claims.roleName })
    ctx.log.debug('Managed user signed in', { platformId, userId: user.id, projectId: project.id })
    return ctx.directory.issueSession({ userId: user.id, platformId, projectId: project.id })
}

function managedEmail({ platformId, externalUserId }: { platformId: string, externalUserId: string }): string {
    const digest = createHash('sha256').update(`${platformId}\n${externalUserId}`).digest('hex').slice(0, EMAIL_DIGEST_LENGTH)
    return `${digest}@${platformId.toLowerCase()}.${MANAGED_EMAIL_DOMAIN}`
}

const MAX_TOKEN_LENGTH = 16384
const EMAIL_DIGEST_LENGTH = 40
const MANAGED_EMAIL_DOMAIN = 'managed.librepieces.local'
