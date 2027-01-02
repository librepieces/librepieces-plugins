import { defineServerPlugin, pluginError, PluginPrincipal, PluginRequest, ServerContext } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'
import { mcp, PLUGIN_ID } from './mcp'
import { proxy } from './proxy'
import { schemas } from './schema'
import { MIGRATIONS, ServerRecord, store } from './store'
import { upstream } from './upstream'

export default defineServerPlugin({
    id: PLUGIN_ID,
    register(ctx) {
        ctx.database.migrations(MIGRATIONS)

        ctx.http.route({
            method: 'POST', path: '/mcp/:grantId', access: 'public', rateLimit: { max: 1200, timeWindowMs: 60_000 },
            handler: async (request) => proxy.post({ ctx, request }),
        })
        ctx.http.route({
            method: 'DELETE', path: '/mcp/:grantId', access: 'public',
            handler: async (request) => proxy.remove({ ctx, request }),
        })
        ctx.http.route({
            method: 'GET', path: '/mcp/:grantId', access: 'public',
            handler: async () => ({ status: 405, headers: { allow: 'POST, DELETE' }, body: mcp.error({ id: null, code: -32000, message: 'This server answers POST with JSON and has no event stream' }) }),
        })

        ctx.http.route({
            method: 'GET', path: '/servers', access: 'platform-admin',
            handler: async (request) => ({ body: await store.listServers({ ctx, platformId: principalOf({ request }).platformId }) }),
        })
        ctx.http.route({
            method: 'POST', path: '/servers', access: 'platform-admin',
            handler: async (request) => {
                const platformId = principalOf({ request }).platformId
                const input = parse({ schema: schemas.createServer, value: request.body })
                await assertProject({ ctx, platformId, projectId: input.projectId })
                const id = await store.createServer({ ctx, input: { ...input, platformId } })
                return { status: 201, body: await refresh({ ctx, platformId, id }) }
            },
        })
        ctx.http.route({
            method: 'POST', path: '/servers/:id', access: 'platform-admin',
            handler: async (request) => {
                const platformId = principalOf({ request }).platformId
                const id = parse({ schema: schemas.id, value: request.params.id })
                const changes = parse({ schema: schemas.updateServer, value: request.body })
                await requireServer({ ctx, platformId, id })
                if (changes.projectId !== undefined) {
                    await assertProject({ ctx, platformId, projectId: changes.projectId })
                }
                await store.updateServer({ ctx, platformId, id, changes })
                const reachChanged = changes.serverUrl !== undefined || changes.auth !== undefined
                return { body: reachChanged ? await refresh({ ctx, platformId, id }) : await requireServer({ ctx, platformId, id }) }
            },
        })
        ctx.http.route({
            method: 'POST', path: '/servers/:id/refresh', access: 'platform-admin',
            handler: async (request) => {
                const platformId = principalOf({ request }).platformId
                const id = parse({ schema: schemas.id, value: request.params.id })
                await requireServer({ ctx, platformId, id })
                return { body: await refresh({ ctx, platformId, id }) }
            },
        })
        ctx.http.route({
            method: 'DELETE', path: '/servers/:id', access: 'platform-admin',
            handler: async (request) => {
                const id = parse({ schema: schemas.id, value: request.params.id })
                const deleted = await store.deleteServer({ ctx, platformId: principalOf({ request }).platformId, id })
                return deleted ? { status: 204 } : notFound()
            },
        })
        ctx.http.route({
            method: 'GET', path: '/servers/:id/grants', access: 'platform-admin',
            handler: async (request) => {
                const platformId = principalOf({ request }).platformId
                const id = parse({ schema: schemas.id, value: request.params.id })
                await requireServer({ ctx, platformId, id })
                return { body: await store.listGrants({ ctx, platformId, serverId: id }) }
            },
        })
        ctx.http.route({
            method: 'DELETE', path: '/grants/:id', access: 'platform-admin',
            handler: async (request) => {
                const id = parse({ schema: schemas.id, value: request.params.id })
                const deleted = await store.deleteGrant({ ctx, platformId: principalOf({ request }).platformId, id })
                return deleted ? { status: 204 } : notFound()
            },
        })
        ctx.http.route({
            method: 'GET', path: '/projects', access: 'platform-admin',
            handler: async (request) => ({ body: await store.projects({ ctx, platformId: principalOf({ request }).platformId }) }),
        })

        ctx.http.route({
            method: 'GET', path: '/available', access: PROJECT_ACCESS,
            handler: async (request) => {
                const { platformId, projectId } = projectOf({ request })
                const servers = await store.availableServers({ ctx, platformId, projectId })
                return { body: servers.map(availableView) }
            },
        })
        ctx.http.route({
            method: 'GET', path: '/grants/:id', access: PROJECT_ACCESS,
            handler: async (request) => {
                const { platformId, projectId } = projectOf({ request })
                const id = parse({ schema: schemas.id, value: request.params.id })
                const grant = await store.grant({ ctx, platformId, id })
                if (grant === null || grant.projectId !== projectId) {
                    return notFound()
                }
                return { body: { id: grant.id, serverId: grant.serverId, toolName: grant.toolName, allowedTools: grant.allowedTools } }
            },
        })
        ctx.http.route({
            method: 'POST', path: '/grants', access: PROJECT_ACCESS,
            handler: async (request) => {
                const principal = principalOf({ request })
                const { platformId, projectId } = projectOf({ request })
                const input = parse({ schema: schemas.createGrant, value: request.body })
                const server = await availableServer({ ctx, platformId, projectId, serverId: input.serverId })
                assertAllowed({ server, allowedTools: input.allowedTools })
                const created = await store.createGrant({ ctx, input: { ...input, platformId, projectId, createdBy: principal.userId } })
                return { status: 201, body: { id: created.id, token: created.token, serverUrl: ctx.host.publicUrl({ path: mcp.proxyPath({ grantId: created.id }) }) } }
            },
        })
        ctx.http.route({
            method: 'POST', path: '/grants/:id', access: PROJECT_ACCESS,
            handler: async (request) => {
                const { platformId, projectId } = projectOf({ request })
                const id = parse({ schema: schemas.id, value: request.params.id })
                const input = parse({ schema: schemas.updateGrant, value: request.body })
                const grant = await store.grant({ ctx, platformId, id })
                if (grant === null || grant.projectId !== projectId) {
                    return notFound()
                }
                const server = await availableServer({ ctx, platformId, projectId, serverId: grant.serverId })
                assertAllowed({ server, allowedTools: input.allowedTools })
                await store.updateGrant({ ctx, platformId, id, toolName: input.toolName, allowedTools: input.allowedTools })
                return { body: { id, serverUrl: ctx.host.publicUrl({ path: mcp.proxyPath({ grantId: id }) }) } }
            },
        })
    },
})

async function refresh({ ctx, platformId, id }: { ctx: ServerContext, platformId: string, id: string }): Promise<ServerRecord> {
    const server = await requireServer({ ctx, platformId, id })
    const projectIds = server.projectId === null ? undefined : [server.projectId]
    try {
        const target = await proxy.target({ ctx, server, projectIds })
        const tools = await upstream.discover({ ctx, target })
        await store.saveDiscovery({ ctx, id, tools: mcp.toolInfo({ tools }), error: null })
    }
    catch (error) {
        await store.saveDiscovery({ ctx, id, tools: null, error: error instanceof Error ? error.message.slice(0, 1000) : String(error) })
    }
    return requireServer({ ctx, platformId, id })
}

async function requireServer({ ctx, platformId, id }: { ctx: ServerContext, platformId: string, id: string }): Promise<ServerRecord> {
    const server = await store.server({ ctx, platformId, id })
    if (server === null) {
        throw pluginError({ status: 404, code: 'MCP_CONNECTION_NOT_FOUND', message: 'MCP connection not found' })
    }
    return server
}

async function availableServer({ ctx, platformId, projectId, serverId }: { ctx: ServerContext, platformId: string, projectId: string, serverId: string }): Promise<ServerRecord> {
    const server = await store.server({ ctx, platformId, id: serverId })
    if (server === null || (server.projectId !== null && server.projectId !== projectId)) {
        throw pluginError({ status: 404, code: 'MCP_CONNECTION_NOT_FOUND', message: 'MCP connection not found' })
    }
    return server
}

async function assertProject({ ctx, platformId, projectId }: { ctx: ServerContext, platformId: string, projectId: string | null }): Promise<void> {
    if (projectId === null) {
        return
    }
    const projects = await store.projects({ ctx, platformId })
    if (!projects.some((project) => project.id === projectId)) {
        throw pluginError({ status: 400, code: 'VALIDATION', message: 'Unknown project' })
    }
}

function assertAllowed({ server, allowedTools }: { server: ServerRecord, allowedTools: string[] }): void {
    const enabled = new Set(server.enabledTools)
    const refused = allowedTools.filter((name) => !enabled.has(name))
    if (refused.length > 0) {
        throw pluginError({ status: 400, code: 'VALIDATION', message: `Not enabled on the connection: ${refused.join(', ')}` })
    }
}

function availableView(server: ServerRecord): AvailableServer {
    const described = new Map(server.discoveredTools.map((tool) => [tool.name, tool.description]))
    return {
        id: server.id,
        displayName: server.displayName,
        scope: server.projectId === null ? 'platform' : 'project',
        tools: server.enabledTools.map((name) => ({ name, description: described.get(name) ?? '' })),
    }
}

function principalOf({ request }: { request: PluginRequest }): PluginPrincipal {
    if (request.principal === null) {
        throw pluginError({ status: 401, code: 'AUTHENTICATION', message: 'Sign in first' })
    }
    return request.principal
}

function projectOf({ request }: { request: PluginRequest }): { platformId: string, projectId: string } {
    const principal = principalOf({ request })
    const projectId = request.query.projectId
    if (typeof projectId !== 'string' || projectId === '') {
        throw pluginError({ status: 400, code: 'VALIDATION', message: 'projectId is required' })
    }
    return { platformId: principal.platformId, projectId }
}

function parse<T>({ schema, value }: { schema: z.ZodType<T>, value: unknown }): T {
    const result = schema.safeParse(value)
    if (!result.success) {
        throw pluginError({ status: 400, code: 'VALIDATION', message: result.error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; ') })
    }
    return result.data
}

function notFound(): { status: number, body: unknown } {
    return { status: 404, body: { code: 'NOT_FOUND', message: 'Not found' } }
}

const PROJECT_ACCESS = { project: { from: { query: 'projectId' } } }

type AvailableServer = {
    id: string
    displayName: string
    scope: 'platform' | 'project'
    tools: { name: string, description: string }[]
}
