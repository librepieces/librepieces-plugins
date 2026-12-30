import { PluginDatabase, PluginHttp, PluginIds, PluginPrincipal, PluginRequest, PluginRoute, pluginError } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'
import {
    AssignProjectsRequestSchema,
    CreatePieceSetRequestSchema,
    DuplicatePieceSetRequestSchema,
    ListPieceSetsQuerySchema,
    pieceSetConfig,
    UpdatePieceSetRequestSchema,
} from './config'
import { PieceSetResolver } from './resolver'
import { pieceSetStore } from './store'

function register({ http, database, ids, resolver }: RouteDeps): void {
    const admin: Pick<PluginRoute, 'mount' | 'access' | 'principals'> = { mount: 'api', access: 'platform-admin', principals: ['user', 'api-key'] }

    http.route({
        ...admin,
        method: 'GET',
        path: '/piece-sets',
        handler: async (request) => {
            const platformId = platformOf({ request })
            const query = parseOrThrow({ schema: ListPieceSetsQuerySchema, value: firstValues({ query: request.query }) })
            await pieceSetStore.getOrCreateDefault({ db: database, ids, platformId })
            return { body: await pieceSetStore.list({ db: database, platformId, cursor: query.cursor, limit: query.limit, name: query.name }) }
        },
    })

    http.route({
        ...admin,
        method: 'GET',
        path: '/piece-sets/default',
        handler: async (request) => ({ body: await pieceSetStore.getOrCreateDefault({ db: database, ids, platformId: platformOf({ request }) }) }),
    })

    http.route({
        method: 'GET',
        path: '/piece-sets/projects/:projectId',
        mount: 'api',
        access: { project: { from: { param: 'projectId' } } },
        principals: ['user', 'api-key'],
        handler: async (request) => {
            const platformId = platformOf({ request })
            const projectId = paramOf({ request, name: 'projectId' })
            const project = await pieceSetStore.findProject({ db: database, platformId, projectId })
            if (project === null) {
                throw notFound({ entityType: 'project', entityId: projectId })
            }
            return { body: await pieceSetStore.forProject({ db: database, ids, platformId, projectId }) }
        },
    })

    http.route({
        ...admin,
        method: 'GET',
        path: '/piece-sets/:id',
        handler: async (request) => ({ body: await pieceSetStore.getOrThrow({ db: database, platformId: platformOf({ request }), id: paramOf({ request, name: 'id' }) }) }),
    })

    http.route({
        ...admin,
        method: 'POST',
        path: '/piece-sets',
        handler: async (request) => {
            const platformId = platformOf({ request })
            const body = parseOrThrow({ schema: CreatePieceSetRequestSchema, value: request.body })
            await pieceSetStore.getOrCreateDefault({ db: database, ids, platformId })
            const config = { ...pieceSetConfig.emptyConfig(), pieces: body.pieces ?? pieceSetConfig.emptyConfig().pieces }
            const created = await database.transaction(async (tx) => pieceSetStore.insert({ db: tx, ids, platformId, name: body.name, key: body.key ?? null, config }))
            return { status: 201, body: created }
        },
    })

    http.route({
        ...admin,
        method: 'POST',
        path: '/piece-sets/:id',
        handler: async (request) => {
            const platformId = platformOf({ request })
            const body = parseOrThrow({ schema: UpdatePieceSetRequestSchema, value: request.body })
            const updated = await database.transaction(async (tx) => {
                const set = await pieceSetStore.getOrThrow({ db: tx, platformId, id: paramOf({ request, name: 'id' }) })
                const config = pieceSetConfig.applyUpdate({ current: set.config, request: body })
                const excluded = pieceSetConfig.findExcludedRequiredActions({ config, requested: body.requiredActions?.actions ?? {} })
                if (Object.keys(excluded).length > 0) {
                    throw pluginError({
                        status: 409,
                        code: 'VALIDATION',
                        message: `Required actions must be included in the piece set: ${pieceSetConfig.describeActions({ actions: excluded })}`,
                    })
                }
                return pieceSetStore.update({ db: tx, ids, set, name: body.name, key: body.key, config })
            })
            await resolver.invalidatePlatform({ platformId })
            return { body: updated }
        },
    })

    http.route({
        ...admin,
        method: 'DELETE',
        path: '/piece-sets/:id',
        handler: async (request) => {
            const platformId = platformOf({ request })
            await database.transaction(async (tx) => {
                const set = await pieceSetStore.getOrThrow({ db: tx, platformId, id: paramOf({ request, name: 'id' }) })
                if (set.isDefault) {
                    throw pluginError({ status: 409, code: 'VALIDATION', message: 'Cannot delete the default piece set' })
                }
                await pieceSetStore.remove({ db: tx, set })
            })
            await resolver.invalidatePlatform({ platformId })
            return { status: 204 }
        },
    })

    http.route({
        ...admin,
        method: 'POST',
        path: '/piece-sets/:id/duplicate',
        handler: async (request) => {
            const platformId = platformOf({ request })
            const body = parseOrThrow({ schema: DuplicatePieceSetRequestSchema, value: request.body })
            const created = await database.transaction(async (tx) => {
                const source = await pieceSetStore.getOrThrow({ db: tx, platformId, id: paramOf({ request, name: 'id' }) })
                return pieceSetStore.insert({ db: tx, ids, platformId, name: body.name, key: null, config: source.config })
            })
            return { status: 201, body: created }
        },
    })

    http.route({
        ...admin,
        method: 'POST',
        path: '/piece-sets/:id/projects',
        handler: async (request) => {
            const platformId = platformOf({ request })
            const body = parseOrThrow({ schema: AssignProjectsRequestSchema, value: request.body })
            await database.transaction(async (tx) => {
                const set = await pieceSetStore.getOrThrow({ db: tx, platformId, id: paramOf({ request, name: 'id' }) })
                await pieceSetStore.assignProjects({ db: tx, set, projectIds: body.projectIds })
            })
            await resolver.invalidatePlatform({ platformId })
            return { status: 204 }
        },
    })

    http.route({
        ...admin,
        method: 'DELETE',
        path: '/piece-sets/:id/projects/:projectId',
        handler: async (request) => {
            const platformId = platformOf({ request })
            const projectId = paramOf({ request, name: 'projectId' })
            await database.transaction(async (tx) => {
                const set = await pieceSetStore.getOrThrow({ db: tx, platformId, id: paramOf({ request, name: 'id' }) })
                const project = await pieceSetStore.findProject({ db: tx, platformId, projectId })
                if (project === null) {
                    throw notFound({ entityType: 'project', entityId: projectId })
                }
                if (set.isDefault) {
                    throw pluginError({ status: 409, code: 'VALIDATION', message: 'Cannot remove a project from the default piece set' })
                }
                if (project.pieceSetId !== set.id) {
                    throw pluginError({ status: 409, code: 'VALIDATION', message: 'The project is not on this piece set' })
                }
                await pieceSetStore.unassignProject({ db: tx, platformId, projectId })
            })
            await resolver.invalidatePlatform({ platformId })
            return { status: 204 }
        },
    })
}

function platformOf({ request }: { request: PluginRequest }): string {
    const principal: PluginPrincipal | null = request.principal
    if (principal === null) {
        throw pluginError({ status: 401, code: 'AUTHENTICATION', message: 'Authentication required' })
    }
    return principal.platformId
}

function paramOf({ request, name }: { request: PluginRequest, name: string }): string {
    const value = request.params[name]
    if (value === undefined || value.length === 0) {
        throw pluginError({ status: 400, code: 'FST_ERR_VALIDATION', message: `params/${name} is required` })
    }
    return value
}

function parseOrThrow<S extends z.ZodType>({ schema, value }: { schema: S, value: unknown }): z.infer<S> {
    const parsed = schema.safeParse(value ?? {})
    if (!parsed.success) {
        const issue = parsed.error.issues[0]
        const path = issue === undefined ? '' : issue.path.join('/')
        throw pluginError({ status: 400, code: 'FST_ERR_VALIDATION', message: issue === undefined ? 'Invalid request' : `${path} ${issue.message}`.trim() })
    }
    return parsed.data
}

function firstValues({ query }: { query: PluginRequest['query'] }): Record<string, string> {
    return Object.fromEntries(Object.entries(query).flatMap(([key, value]) => {
        const first = Array.isArray(value) ? value[0] : value
        return first === undefined ? [] : [[key, first]]
    }))
}

function notFound({ entityType, entityId }: { entityType: string, entityId: string }): Error {
    return pluginError({ status: 404, code: 'ENTITY_NOT_FOUND', params: { entityType, entityId }, message: `${entityType} ${entityId} not found` })
}

export const pieceSetRoutes = {
    register,
}

type RouteDeps = {
    http: PluginHttp
    database: PluginDatabase
    ids: PluginIds
    resolver: PieceSetResolver
}
