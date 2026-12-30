import { defineServerPlugin, HttpMethod, PluginRequest, PluginResponse, ServerContext } from '@librepieces/plugin-sdk/server'
import { scimDiscovery } from './discovery'
import { GROUP_TABLE, scimGroups } from './groups'
import { scim, SCIM_BASE_PATH, ScimFailure } from './scim'
import { scimUsers } from './users'

export default defineServerPlugin({
    id: 'scim',
    register(ctx) {
        ctx.plan.grant({ features: ['scimEnabled'] })
        ctx.database.migrations([
            {
                id: '0001-create-group',
                up: `CREATE TABLE IF NOT EXISTS "${GROUP_TABLE}" (
                    "id" varchar(21) NOT NULL PRIMARY KEY,
                    "platformId" varchar(21) NOT NULL,
                    "externalId" varchar,
                    "created" timestamptz NOT NULL DEFAULT now(),
                    "updated" timestamptz NOT NULL DEFAULT now()
                )`,
            },
            {
                id: '0002-index-group-platform-external-id',
                up: `CREATE INDEX IF NOT EXISTS "idx_librepieces_scim_group_platform_external" ON "${GROUP_TABLE}" ("platformId", "externalId")`,
            },
        ])
        const routes: ScimRoute[] = [
            { method: 'GET', path: '/ServiceProviderConfig', handler: () => Promise.resolve(scimDiscovery.serviceProviderConfig({ ctx })) },
            { method: 'GET', path: '/ResourceTypes', handler: () => Promise.resolve(scimDiscovery.resourceTypes({ ctx })) },
            { method: 'GET', path: '/ResourceTypes/:id', handler: ({ request }) => Promise.resolve(scimDiscovery.resourceType({ ctx, id: idOf({ request }) })) },
            { method: 'GET', path: '/Schemas', handler: () => Promise.resolve(scimDiscovery.schemas({ ctx })) },
            { method: 'GET', path: '/Schemas/:id', handler: ({ request }) => Promise.resolve(scimDiscovery.schema({ ctx, id: idOf({ request }) })) },
            { method: 'GET', path: '/Users', handler: ({ platformId, request }) => scimUsers.list({ ctx, platformId, query: request.query }) },
            { method: 'POST', path: '/Users', handler: ({ platformId, request }) => scimUsers.create({ ctx, platformId, body: request.body }) },
            { method: 'GET', path: '/Users/:id', handler: ({ platformId, request }) => scimUsers.get({ ctx, platformId, id: idOf({ request }) }) },
            { method: 'PUT', path: '/Users/:id', handler: ({ platformId, request }) => scimUsers.replace({ ctx, platformId, id: idOf({ request }), body: request.body }) },
            { method: 'PATCH', path: '/Users/:id', handler: ({ platformId, request }) => scimUsers.patch({ ctx, platformId, id: idOf({ request }), body: request.body }) },
            { method: 'DELETE', path: '/Users/:id', handler: ({ platformId, request }) => scimUsers.deactivate({ ctx, platformId, id: idOf({ request }) }) },
            { method: 'GET', path: '/Groups', handler: ({ platformId, request }) => scimGroups.list({ ctx, platformId, query: request.query }) },
            { method: 'POST', path: '/Groups', handler: ({ platformId, request }) => scimGroups.create({ ctx, platformId, body: request.body }) },
            { method: 'GET', path: '/Groups/:id', handler: ({ platformId, request }) => scimGroups.get({ ctx, platformId, id: idOf({ request }), query: request.query }) },
            { method: 'PUT', path: '/Groups/:id', handler: ({ platformId, request }) => scimGroups.replace({ ctx, platformId, id: idOf({ request }), body: request.body }) },
            { method: 'PATCH', path: '/Groups/:id', handler: ({ platformId, request }) => scimGroups.patch({ ctx, platformId, id: idOf({ request }), body: request.body }) },
            { method: 'DELETE', path: '/Groups/:id', handler: ({ platformId, request }) => scimGroups.delete({ ctx, platformId, id: idOf({ request }) }) },
        ]
        for (const route of routes) {
            ctx.http.route({
                method: route.method,
                path: `${SCIM_BASE_PATH}${route.path}`,
                mount: 'api',
                access: 'platform-admin',
                principals: ['api-key'],
                bodyContentTypes: SCIM_BODY_CONTENT_TYPES,
                unauthenticated: missingApiKey(),
                handler: async (request) => handle({ ctx, route, request }),
            })
        }
        ctx.log.info('SCIM 2.0 provisioning ready', { basePath: `/api/v1${SCIM_BASE_PATH}` })
    },
})

async function handle({ ctx, route, request }: { ctx: ServerContext, route: ScimRoute, request: PluginRequest }): Promise<PluginResponse> {
    const platformId = request.principal?.platformId
    if (platformId === undefined) {
        return missingApiKey()
    }
    try {
        return await route.handler({ platformId, request })
    }
    catch (error) {
        if (error instanceof ScimFailure) {
            return scim.error({ status: error.status, detail: error.message, scimType: error.scimType })
        }
        const status = clientStatusOf({ error })
        if (status !== null) {
            return scim.error({ status, detail: error instanceof Error ? error.message : 'Request rejected', scimType: null })
        }
        ctx.log.error('SCIM request failed', { method: route.method, path: route.path, platformId, error: error instanceof Error ? error.message : String(error) })
        return scim.error({ status: 500, detail: 'Internal server error', scimType: null })
    }
}

function missingApiKey(): PluginResponse {
    return scim.error({ status: 401, detail: 'A platform API key is required', scimType: null })
}

function clientStatusOf({ error }: { error: unknown }): number | null {
    if (typeof error !== 'object' || error === null || !('status' in error)) {
        return null
    }
    const status = error.status
    return typeof status === 'number' && status >= 400 && status < 500 ? status : null
}

function idOf({ request }: { request: PluginRequest }): string {
    return request.params.id ?? ''
}

const SCIM_BODY_CONTENT_TYPES = ['application/scim+json']

type ScimRoute = {
    method: HttpMethod
    path: string
    handler(params: { platformId: string, request: PluginRequest }): Promise<PluginResponse>
}
