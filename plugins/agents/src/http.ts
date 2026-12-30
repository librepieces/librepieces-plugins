import { pluginError, PluginError, PluginPrincipal, PluginRequest } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'

export const http = {
    user(request: PluginRequest): ChatUser {
        const principal: PluginPrincipal | null = request.principal
        if (principal === null || principal.kind !== 'user' || principal.userId === null) {
            throw pluginError({ status: 403, code: 'AUTHORIZATION', message: 'Only a signed-in user can use the chat' })
        }
        return { userId: principal.userId, platformId: principal.platformId }
    },

    body<T>({ schema, request }: { schema: z.ZodType<T>, request: PluginRequest }): T {
        return http.parse({ schema, value: request.body ?? {} })
    },

    query<T>({ schema, request }: { schema: z.ZodType<T>, request: PluginRequest }): T {
        return http.parse({ schema, value: request.query })
    },

    parse<T>({ schema, value }: { schema: z.ZodType<T>, value: unknown }): T {
        const result = schema.safeParse(value)
        if (!result.success) {
            const issue = result.error.issues[0]
            const where = issue === undefined || issue.path.length === 0 ? '' : ` at ${issue.path.join('.')}`
            throw http.invalid({ message: `Invalid request${where}: ${issue?.message ?? 'unknown error'}` })
        }
        return result.data
    },

    param({ request, name }: { request: PluginRequest, name: string }): string {
        const value = request.params[name]
        if (value === undefined || value.length === 0) {
            throw http.invalid({ message: `Missing path parameter ${name}` })
        }
        return value
    },

    invalid({ message }: { message: string }): PluginError {
        return pluginError({ status: 400, code: 'VALIDATION', message })
    },

    notFound({ entityType, id }: { entityType: string, id: string }): PluginError {
        return pluginError({ status: 404, code: 'ENTITY_NOT_FOUND', message: `${entityType} ${id} not found`, params: { entityType, entityId: id } })
    },

    forbidden({ message }: { message: string }): PluginError {
        return pluginError({ status: 403, code: 'AUTHORIZATION', message })
    },

    superseded({ conversationId }: { conversationId: string }): PluginError {
        return pluginError({ status: 409, code: 'AGENT_RUN_SUPERSEDED', message: `A newer message replaced this run of conversation ${conversationId}` })
    },
}

export type ChatUser = {
    userId: string
    platformId: string
}
