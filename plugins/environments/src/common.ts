import { PluginError, pluginError, PluginPrincipal, PluginRequest, ServerContext } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'
import { GitError } from './git'

export const common = {
    principalOf({ request }: { request: PluginRequest }): ScopedPrincipal {
        const principal = request.principal
        if (principal === null || principal.projectId === null) {
            throw pluginError({ status: 403, code: 'AUTHORIZATION', params: { message: 'Project access is required' } })
        }
        return { ...principal, projectId: principal.projectId }
    },

    parse<T>({ schema, value }: { schema: z.ZodType<T>, value: unknown }): T {
        const result = schema.safeParse(value)
        if (!result.success) {
            throw pluginError({ status: 400, code: 'VALIDATION', params: { message: z.prettifyError(result.error) } })
        }
        return result.data
    },

    assertSameProject({ principal, projectId }: { principal: ScopedPrincipal, projectId: string }): void {
        if (principal.projectId !== projectId) {
            throw pluginError({ status: 403, code: 'AUTHORIZATION', params: { message: 'Project mismatch', projectId } })
        }
    },

    notFound({ entityType, entityId }: { entityType: string, entityId: string }): PluginError {
        return pluginError({ status: 404, code: 'ENTITY_NOT_FOUND', params: { entityType, entityId, message: `${entityType} not found` } })
    },

    gitFailure({ error, code }: { error: unknown, code: 'INVALID_GIT_CREDENTIALS' | 'VALIDATION' }): unknown {
        if (error instanceof GitError) {
            return pluginError({ status: 400, code, params: { message: error.message } })
        }
        return error
    },

    async authorOf({ ctx, principal }: { ctx: ServerContext, principal: ScopedPrincipal }): Promise<{ name: string, email: string }> {
        if (principal.userId === null) {
            return DEFAULT_AUTHOR
        }
        const rows = await ctx.database.query({
            sql: 'SELECT ui."email", ui."firstName", ui."lastName" FROM "user" u JOIN "user_identity" ui ON ui."id" = u."identityId" WHERE u."id" = $1 AND u."platformId" = $2',
            params: [principal.userId, principal.platformId],
        })
        const parsed = AuthorRow.safeParse(rows[0])
        if (!parsed.success) {
            return DEFAULT_AUTHOR
        }
        const name = `${parsed.data.firstName} ${parsed.data.lastName}`.trim()
        return { name: name.length > 0 ? name : parsed.data.email, email: parsed.data.email }
    },

    decodeCursor({ cursor }: { cursor: string | undefined }): number {
        if (cursor === undefined || cursor.length === 0) {
            return 0
        }
        const offset = Number(Buffer.from(cursor, 'base64url').toString('utf8'))
        return Number.isInteger(offset) && offset >= 0 ? offset : 0
    },

    encodeCursor({ offset }: { offset: number }): string {
        return Buffer.from(String(offset), 'utf8').toString('base64url')
    },

    serialize<T>({ key, fn }: { key: string, fn: () => Promise<T> }): Promise<T> {
        const previous = queues.get(key) ?? Promise.resolve()
        const next = previous.catch(() => undefined).then(fn)
        const settled = next.then(() => undefined, () => undefined)
        queues.set(key, settled)
        settled.then(() => {
            if (queues.get(key) === settled) {
                queues.delete(key)
            }
        }).catch(() => undefined)
        return next
    },
}

const queues = new Map<string, Promise<void>>()

const AuthorRow = z.object({ email: z.string(), firstName: z.string(), lastName: z.string() })

const DEFAULT_AUTHOR = { name: 'LibrePieces', email: 'git-sync@librepieces.invalid' }

export const IsoDate = z.union([z.date(), z.string()]).transform((value) => (value instanceof Date ? value.toISOString() : value))

export type ScopedPrincipal = PluginPrincipal & { projectId: string }
