import { defineServerPlugin, PluginPrincipal, PluginRequest, ServerContext } from '@librepieces/plugin-sdk/server'
import { SecretCache, secretCache } from './cache'
import { errors } from './errors'
import { secretProviders } from './providers'
import { ConnectRequest, ConnectRequestSchema, ProviderConfig, ProviderConfigSchema } from './schema'
import { SecretManagerStore, secretManagerStore, StoredConnection } from './store'

export default defineServerPlugin({
    id: 'secret-managers',
    register(ctx) {
        const deps: Deps = {
            ctx,
            store: secretManagerStore.create({ database: ctx.database }),
            cache: secretCache.create({ cache: ctx.cache, secrets: ctx.secrets }),
        }
        ctx.plan.grant({ features: ['secretManagersEnabled'] })
        ctx.credentials.provide({
            resolve: async ({ reference, platformId, projectIds }) => resolveSecret({ deps, platformId, projectIds, connectionId: reference.connectionId, params: reference.params }),
        })
        ctx.http.route({
            method: 'GET',
            path: '/secret-managers',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const principal = requirePrincipal({ request })
                const projectId = singleQuery({ request, name: 'projectId' })
                if (projectId === null) {
                    await assertPlatformAdmin({ deps, principal })
                }
                else {
                    await assertProjectAccess({ deps, principal, projectId })
                }
                const connections = await deps.store.list({ platformId: principal.platformId, projectId })
                const data = await Promise.all(connections.map((connection) => withStatus({ deps, connection })))
                return { body: { data, next: null, previous: null } }
            },
        })
        ctx.http.route({
            method: 'POST',
            path: '/secret-managers',
            mount: 'api',
            access: 'platform-admin',
            handler: async (request) => {
                const principal = requirePrincipal({ request })
                const input = parseConnectRequest({ body: request.body })
                const projectIds = await validProjectIds({ deps, platformId: principal.platformId, input })
                const provider = toProvider({ input })
                await secretProviders.check({ outbound: ctx.outbound, provider })
                const created = await deps.store.insert({
                    id: ctx.ids.newId(),
                    platformId: principal.platformId,
                    providerId: input.providerId,
                    name: input.name,
                    scope: input.scope,
                    projectIds,
                    sealedAuth: await ctx.secrets.encrypt(JSON.stringify(input.config)),
                })
                await deps.cache.markConnected({ platformId: principal.platformId, connectionId: created.id })
                return { status: 201, body: toResponse({ connection: created, connected: true }) }
            },
        })
        ctx.http.route({
            method: 'DELETE',
            path: '/secret-managers/cache',
            mount: 'api',
            access: 'platform-admin',
            handler: async (request) => {
                const principal = requirePrincipal({ request })
                const connectionId = singleQuery({ request, name: 'connectionId' })
                if (connectionId !== null && !CONNECTION_ID_PATTERN.test(connectionId)) {
                    throw errors.validation({ message: 'Invalid connectionId' })
                }
                await deps.cache.clear({ platformId: principal.platformId, connectionId })
                return { status: 204 }
            },
        })
        ctx.http.route({
            method: 'POST',
            path: '/secret-managers/:id',
            mount: 'api',
            access: 'platform-admin',
            handler: async (request) => {
                const principal = requirePrincipal({ request })
                const id = request.params.id ?? ''
                const existing = await deps.store.get({ platformId: principal.platformId, id })
                if (existing === null) {
                    throw errors.notFound({ id })
                }
                const input = parseConnectRequest({ body: request.body })
                if (input.providerId !== existing.providerId) {
                    throw errors.validation({ message: 'The provider of a secret manager connection cannot be changed' })
                }
                const projectIds = await validProjectIds({ deps, platformId: principal.platformId, input })
                await secretProviders.check({ outbound: ctx.outbound, provider: toProvider({ input }) })
                const updated = await deps.store.update({
                    id,
                    platformId: principal.platformId,
                    name: input.name,
                    scope: input.scope,
                    projectIds,
                    sealedAuth: await ctx.secrets.encrypt(JSON.stringify(input.config)),
                })
                if (updated === null) {
                    throw errors.notFound({ id })
                }
                await deps.cache.clear({ platformId: principal.platformId, connectionId: id })
                await deps.cache.markConnected({ platformId: principal.platformId, connectionId: id })
                return { body: toResponse({ connection: updated, connected: true }) }
            },
        })
        ctx.http.route({
            method: 'DELETE',
            path: '/secret-managers/:id',
            mount: 'api',
            access: 'platform-admin',
            handler: async (request) => {
                const principal = requirePrincipal({ request })
                const id = request.params.id ?? ''
                const removed = await deps.store.remove({ platformId: principal.platformId, id })
                if (!removed) {
                    throw errors.notFound({ id })
                }
                await deps.cache.clear({ platformId: principal.platformId, connectionId: id })
                return { status: 204 }
            },
        })
    },
})

async function resolveSecret({ deps, platformId, projectIds, connectionId, params }: { deps: Deps, platformId: string, projectIds: string[] | null, connectionId: string, params: string[] }): Promise<string> {
    const connection = await deps.store.get({ platformId, id: connectionId })
    if (connection === null) {
        throw errors.connectionFailed({ provider: 'unknown', message: `Secret manager connection ${connectionId} not found` })
    }
    if (connection.scope === 'PROJECT' && projectIds !== null) {
        const allowed = new Set(connection.projectIds ?? [])
        if (projectIds.some((projectId) => !allowed.has(projectId))) {
            throw errors.connectionFailed({ provider: connection.providerId, message: `Secret manager connection ${connection.name} is not available to every project of this connection` })
        }
    }
    const cached = await deps.cache.getSecret({ platformId, connectionId, params })
    if (cached !== null) {
        return cached
    }
    const provider = await unsealProvider({ deps, connection })
    const value = await secretProviders.fetchSecret({ outbound: deps.ctx.outbound, provider, params })
    await deps.cache.setSecret({ platformId, connectionId, params, value })
    return value
}

async function withStatus({ deps, connection }: { deps: Deps, connection: StoredConnection }): Promise<Record<string, unknown>> {
    if (connection.sealedAuth === null) {
        return toResponse({ connection, connected: false })
    }
    if (await deps.cache.isConnected({ platformId: connection.platformId, connectionId: connection.id })) {
        return toResponse({ connection, connected: true })
    }
    const { error } = await errors.attempt(async () => secretProviders.check({ outbound: deps.ctx.outbound, provider: await unsealProvider({ deps, connection }) }))
    if (error !== null) {
        deps.ctx.log.warn('Secret manager connection check failed', { connectionId: connection.id, providerId: connection.providerId, message: error.message })
        return toResponse({ connection, connected: false })
    }
    await deps.cache.markConnected({ platformId: connection.platformId, connectionId: connection.id })
    return toResponse({ connection, connected: true })
}

async function unsealProvider({ deps, connection }: { deps: Deps, connection: StoredConnection }): Promise<ProviderConfig> {
    if (connection.sealedAuth === null) {
        throw errors.connectionFailed({ provider: connection.providerId, message: `Secret manager connection ${connection.name} is not configured` })
    }
    const sealed = connection.sealedAuth
    const { data: plain, error } = await errors.attempt(() => deps.ctx.secrets.decrypt(sealed))
    const parsed = error === null ? ProviderConfigSchema.safeParse({ providerId: connection.providerId, config: parseJson({ text: plain ?? '' }) }) : null
    if (parsed === null || !parsed.success) {
        throw errors.connectionFailed({ provider: connection.providerId, message: `Secret manager connection ${connection.name} has unreadable credentials, enter them again` })
    }
    return parsed.data
}

function toResponse({ connection, connected }: { connection: StoredConnection, connected: boolean }): Record<string, unknown> {
    return {
        id: connection.id,
        created: connection.created,
        updated: connection.updated,
        platformId: connection.platformId,
        providerId: connection.providerId,
        name: connection.name,
        scope: connection.scope,
        ...(connection.scope === 'PROJECT' ? { projectIds: connection.projectIds ?? [] } : {}),
        connection: { configured: connection.sealedAuth !== null, connected },
    }
}

function toProvider({ input }: { input: ConnectRequest }): ProviderConfig {
    switch (input.providerId) {
        case 'hashicorp':
            return { providerId: input.providerId, config: input.config }
        case 'aws':
            return { providerId: input.providerId, config: input.config }
        case 'cyberark-conjur':
            return { providerId: input.providerId, config: input.config }
        case 'onepassword':
            return { providerId: input.providerId, config: input.config }
    }
}

function parseConnectRequest({ body }: { body: unknown }): ConnectRequest {
    const parsed = ConnectRequestSchema.safeParse(body)
    if (!parsed.success) {
        throw errors.validation({ message: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; ') })
    }
    return parsed.data
}

async function validProjectIds({ deps, platformId, input }: { deps: Deps, platformId: string, input: ConnectRequest }): Promise<string[] | null> {
    if (input.scope === 'PLATFORM') {
        return null
    }
    const requested = [...new Set(input.projectIds ?? [])]
    const existing = new Set(await deps.store.existingProjectIds({ platformId, projectIds: requested }))
    const missing = requested.filter((projectId) => !existing.has(projectId))
    if (missing.length > 0) {
        throw errors.validation({ message: `Unknown projects: ${missing.join(', ')}` })
    }
    return requested
}

function requirePrincipal({ request }: { request: PluginRequest }): PluginPrincipal {
    if (request.principal === null) {
        throw errors.forbidden({ message: 'Authentication required' })
    }
    return request.principal
}

function singleQuery({ request, name }: { request: PluginRequest, name: string }): string | null {
    const value = request.query[name]
    if (Array.isArray(value)) {
        throw errors.validation({ message: `${name} must be given once` })
    }
    return value === undefined || value.length === 0 ? null : value
}

async function assertPlatformAdmin({ deps, principal }: { deps: Deps, principal: PluginPrincipal }): Promise<void> {
    if (principal.userId === null) {
        throw errors.forbidden({ message: 'Only platform admins can list every secret manager connection' })
    }
    const rows = await deps.ctx.database.query({
        sql: 'SELECT "platformRole" FROM "user" WHERE id = $1 AND "platformId" = $2',
        params: [principal.userId, principal.platformId],
    })
    if (rows[0]?.platformRole !== 'ADMIN') {
        throw errors.forbidden({ message: 'User is not an admin/owner of the platform.' })
    }
}

async function assertProjectAccess({ deps, principal, projectId }: { deps: Deps, principal: PluginPrincipal, projectId: string }): Promise<void> {
    const { error } = await errors.attempt(() => deps.ctx.access.assertProjectPermission({ principal, projectId, permission: 'READ_APP_CONNECTION' }))
    if (error === null) {
        return
    }
    if (error.name !== FEATURE_NOT_AVAILABLE) {
        throw error
    }
    const rows = await deps.ctx.database.query({
        sql: `SELECT p.id FROM project p WHERE p.id = $1 AND p."platformId" = $2 AND p.deleted IS NULL AND (
            p."ownerId" = $3
            OR EXISTS (SELECT 1 FROM "user" u WHERE u.id = $3 AND u."platformId" = $2 AND u."platformRole" IN ('ADMIN', 'OPERATOR'))
            OR EXISTS (SELECT 1 FROM project_member m WHERE m."projectId" = p.id AND m."userId" = $3)
        )`,
        params: [projectId, principal.platformId, principal.userId ?? ''],
    })
    if (rows.length === 0) {
        throw errors.forbidden({ message: 'No access to this project' })
    }
}

function parseJson({ text }: { text: string }): unknown {
    try {
        return JSON.parse(text)
    }
    catch {
        return null
    }
}

const FEATURE_NOT_AVAILABLE = 'FeatureNotAvailableError'

const CONNECTION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

type Deps = {
    ctx: ServerContext
    store: SecretManagerStore
    cache: SecretCache
}
