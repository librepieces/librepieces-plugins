import { pluginError, ServerContext } from '@librepieces/plugin-sdk/server'
import { values } from './values'

export const allowedOrigins = {
    register({ ctx }: { ctx: ServerContext }): void {
        ctx.http.route({
            method: 'POST',
            path: '/embed-subdomain/allowed-embed-origins',
            mount: 'api',
            access: 'platform-admin',
            principals: ['user', 'api-key'],
            handler: async (request) => {
                if (request.principal === null) {
                    throw pluginError({ status: 401, code: 'AUTHENTICATION' })
                }
                const origins = readOrigins({ body: request.body })
                const merged = await ctx.directory.addAllowedEmbedOrigins({ platformId: request.principal.platformId, origins })
                ctx.log.info('Allowed embed origins added', { platformId: request.principal.platformId, added: origins.length })
                return { body: { allowedEmbedOrigins: merged } }
            },
        })
    },
}

function readOrigins({ body }: { body: unknown }): string[] {
    const list = values.field({ value: body, key: 'allowedEmbedOrigins' })
    if (!Array.isArray(list) || list.length === 0 || list.length > MAX_ORIGINS) {
        throw invalidOrigins()
    }
    const origins = list.map((origin: unknown) => {
        if (typeof origin !== 'string' || !isAllowedOrigin({ value: origin })) {
            throw invalidOrigins()
        }
        return origin
    })
    return Array.from(new Set(origins))
}

function isAllowedOrigin({ value }: { value: string }): boolean {
    if (value.length > MAX_ORIGIN_LENGTH) {
        return false
    }
    const probe = WILDCARD_ORIGIN_PATTERN.test(value) ? value.replace('://*.', '://wildcard.') : value
    try {
        const url = new URL(probe)
        return ALLOWED_PROTOCOLS.has(url.protocol) && url.origin === probe
    }
    catch {
        return false
    }
}

function invalidOrigins(): Error {
    return pluginError({ status: 400, code: 'VALIDATION', params: { message: 'invalidEmbedOrigin' } })
}

const MAX_ORIGINS = 50
const MAX_ORIGIN_LENGTH = 300
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:'])
const WILDCARD_ORIGIN_PATTERN = /^https?:\/\/\*\.[^*\s/?#]+$/
