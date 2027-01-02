import { z } from 'zod'

const Id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)

const HeaderName = z.string().trim().regex(/^[A-Za-z0-9-]{1,128}$/)

const ServerUrl = z.string().trim().max(2048).refine((value) => {
    try {
        const url = new URL(value)
        return url.protocol === 'https:' || url.protocol === 'http:'
    }
    catch {
        return false
    }
}, 'Must be an http or https URL')

const Auth = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('none') }),
    z.object({ kind: z.literal('bearer'), token: z.string().min(1).max(8192) }),
    z.object({ kind: z.literal('headers'), headers: z.record(HeaderName, z.string().max(8192)).refine((headers) => Object.keys(headers).length > 0 && Object.keys(headers).length <= 20) }),
])

const ToolNames = z.array(z.string().min(1).max(256)).max(500)

const AgentToolName = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/)

export const schemas = {
    id: Id,
    createServer: z.object({
        displayName: z.string().trim().min(1).max(255),
        projectId: Id.nullable(),
        serverUrl: ServerUrl,
        auth: Auth,
    }),
    updateServer: z.object({
        displayName: z.string().trim().min(1).max(255).optional(),
        projectId: Id.nullable().optional(),
        serverUrl: ServerUrl.optional(),
        auth: Auth.optional(),
        enabledTools: ToolNames.optional(),
    }),
    createGrant: z.object({
        serverId: Id,
        toolName: AgentToolName,
        allowedTools: ToolNames.min(1),
    }),
    updateGrant: z.object({
        toolName: AgentToolName,
        allowedTools: ToolNames.min(1),
    }),
}
