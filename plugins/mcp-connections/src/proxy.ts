import crypto from 'node:crypto'
import { PluginRequest, PluginResponse, ServerContext } from '@librepieces/plugin-sdk/server'
import { JsonRpcId, JsonRpcMessage, JsonRpcResponse, mcp } from './mcp'
import { GrantRecord, ServerRecord, store } from './store'
import { LATEST_PROTOCOL, Target, upstream, UpstreamError, UpstreamSession } from './upstream'

export const proxy = {
    async post({ ctx, request }: { ctx: ServerContext, request: PluginRequest }): Promise<PluginResponse> {
        const access = await authorize({ ctx, request })
        if (access === null) {
            return unauthorized()
        }
        const body = request.body
        const batch = Array.isArray(body)
        const messages = (batch ? body : [body]).filter(mcp.isMessage)
        if (messages.length === 0) {
            return { status: 400, body: mcp.error({ id: null, code: -32700, message: 'The body is not a JSON-RPC message' }) }
        }
        const sessionId = mcp.header({ headers: request.headers, name: 'mcp-session-id' }) ?? null
        const outcomes = await handleAll({ ctx, access, sessionId, messages })
        const replies = outcomes.flatMap((outcome) => outcome.reply === null ? [] : [outcome.reply])
        const issued = outcomes.find((outcome) => outcome.sessionId !== null)?.sessionId ?? null
        const headers = issued === null ? undefined : { 'mcp-session-id': issued }
        if (replies.length === 0) {
            return { status: 202, headers }
        }
        return { status: 200, headers, body: batch ? replies : replies[0] }
    },

    async remove({ ctx, request }: { ctx: ServerContext, request: PluginRequest }): Promise<PluginResponse> {
        const access = await authorize({ ctx, request })
        if (access === null) {
            return unauthorized()
        }
        const sessionId = mcp.header({ headers: request.headers, name: 'mcp-session-id' })
        if (sessionId !== undefined) {
            const session = await loadSession({ ctx, access, sessionId })
            if (session !== null) {
                await upstream.close({ ctx, target: await targetOf({ ctx, access }), session })
            }
            await ctx.cache.delete({ key: sessionKey({ sessionId }) })
        }
        return { status: 204 }
    },

    async target({ ctx, server, projectIds }: { ctx: ServerContext, server: ServerRecord, projectIds: string[] | undefined }): Promise<Target> {
        const auth = await store.serverAuth({ ctx, server })
        const headers = await ctx.credentials.resolve({ value: mcp.authHeaders({ auth }), platformId: server.platformId, projectIds })
        return { url: server.serverUrl, headers }
    },
}

async function handleAll({ ctx, access, sessionId, messages }: { ctx: ServerContext, access: Access, sessionId: string | null, messages: JsonRpcMessage[] }): Promise<Outcome[]> {
    const outcomes: Outcome[] = []
    for (const message of messages) {
        outcomes.push(await handleOne({ ctx, access, sessionId, message }))
    }
    return outcomes
}

async function handleOne({ ctx, access, sessionId, message }: { ctx: ServerContext, access: Access, sessionId: string | null, message: JsonRpcMessage }): Promise<Outcome> {
    const id = message.id ?? null
    const isNotification = message.id === undefined
    if (isNotification) {
        return { reply: null, sessionId: null }
    }
    try {
        switch (message.method) {
            case 'initialize':
                return await initialize({ ctx, access, id, params: message.params })
            case 'ping':
                return { reply: mcp.result({ id, result: {} }), sessionId: null }
            case 'tools/list':
                return { reply: await listTools({ ctx, access, sessionId, id }), sessionId: null }
            case 'tools/call':
                return { reply: await callTool({ ctx, access, sessionId, id, params: message.params }), sessionId: null }
            default:
                return { reply: mcp.error({ id, code: -32601, message: `Method not found: ${message.method ?? ''}` }), sessionId: null }
        }
    }
    catch (error) {
        const text = error instanceof Error ? error.message : String(error)
        ctx.log.warn('MCP connection call failed', { grant: { id: access.grant.id }, server: { id: access.server.id }, method: message.method, error: text })
        return { reply: mcp.error({ id, code: -32603, message: `${access.server.displayName}: ${text}` }), sessionId: null }
    }
}

async function initialize({ ctx, access, id, params }: { ctx: ServerContext, access: Access, id: JsonRpcId, params: unknown }): Promise<Outcome> {
    const requested = isRecord(params) && typeof params.protocolVersion === 'string' ? params.protocolVersion : LATEST_PROTOCOL
    const session = await upstream.open({ ctx, target: await targetOf({ ctx, access }), protocolVersion: requested })
    const sessionId = crypto.randomBytes(24).toString('base64url')
    await saveSession({ ctx, sessionId, value: { grantId: access.grant.id, upstream: session } })
    return {
        reply: mcp.result({
            id,
            result: {
                protocolVersion: session.protocolVersion,
                capabilities: { tools: { listChanged: false } },
                serverInfo: { name: access.server.displayName, version: '1' },
            },
        }),
        sessionId,
    }
}

async function listTools({ ctx, access, sessionId, id }: { ctx: ServerContext, access: Access, sessionId: string | null, id: JsonRpcId }): Promise<JsonRpcResponse> {
    const tools = await withSession({ ctx, access, sessionId, work: ({ target, session }) => upstream.listTools({ ctx, target, session }) })
    return mcp.result({ id, result: { tools: mcp.filterTools({ tools, allowed: access.allowed }) } })
}

async function callTool({ ctx, access, sessionId, id, params }: { ctx: ServerContext, access: Access, sessionId: string | null, id: JsonRpcId, params: unknown }): Promise<JsonRpcResponse> {
    const name = isRecord(params) && typeof params.name === 'string' ? params.name : null
    if (name === null || !access.allowed.has(name)) {
        return mcp.error({ id, code: -32602, message: `This agent may not call ${name ?? 'that tool'} on ${access.server.displayName}` })
    }
    await store.touchGrant({ db: ctx.database, id: access.grant.id }).catch(() => undefined)
    const response = await withSession({ ctx, access, sessionId, work: ({ target, session }) => upstream.call({ ctx, target, session, method: 'tools/call', params }) })
    return response.error === undefined ? mcp.result({ id, result: response.result }) : { jsonrpc: '2.0', id, error: response.error }
}

async function withSession<T>({ ctx, access, sessionId, work }: { ctx: ServerContext, access: Access, sessionId: string | null, work: (params: { target: Target, session: UpstreamSession }) => Promise<T> }): Promise<T> {
    const target = await targetOf({ ctx, access })
    const stored = sessionId === null ? null : await loadSession({ ctx, access, sessionId })
    if (stored === null) {
        const session = await upstream.open({ ctx, target, protocolVersion: LATEST_PROTOCOL })
        try {
            return await work({ target, session })
        }
        finally {
            await upstream.close({ ctx, target, session })
        }
    }
    try {
        return await work({ target, session: stored })
    }
    catch (error) {
        if (!(error instanceof UpstreamError) || !error.expired || sessionId === null) {
            throw error
        }
        const renewed = await upstream.open({ ctx, target, protocolVersion: stored.protocolVersion })
        await saveSession({ ctx, sessionId, value: { grantId: access.grant.id, upstream: renewed } })
        return work({ target, session: renewed })
    }
}

async function authorize({ ctx, request }: { ctx: ServerContext, request: PluginRequest }): Promise<Access | null> {
    const grantId = request.params.grantId ?? ''
    const authorization = mcp.header({ headers: request.headers, name: 'authorization' }) ?? ''
    const token = authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length).trim() : ''
    if (grantId === '' || token === '') {
        return null
    }
    const grant = await store.grantByToken({ ctx, id: grantId, token })
    if (grant === null) {
        return null
    }
    const server = await store.server({ ctx, platformId: grant.platformId, id: grant.serverId })
    if (server === null) {
        return null
    }
    return { grant, server, allowed: mcp.allowedTools({ enabled: server.enabledTools, granted: grant.allowedTools }) }
}

async function targetOf({ ctx, access }: { ctx: ServerContext, access: Access }): Promise<Target> {
    return proxy.target({ ctx, server: access.server, projectIds: [access.grant.projectId] })
}

async function loadSession({ ctx, access, sessionId }: { ctx: ServerContext, access: Access, sessionId: string }): Promise<UpstreamSession | null> {
    const raw = await ctx.cache.get({ key: sessionKey({ sessionId }) })
    if (raw === null) {
        return null
    }
    const value: unknown = JSON.parse(raw)
    if (!isRecord(value) || value.grantId !== access.grant.id || !isRecord(value.upstream)) {
        return null
    }
    const { id, protocolVersion } = value.upstream
    return {
        id: typeof id === 'string' ? id : null,
        protocolVersion: typeof protocolVersion === 'string' ? protocolVersion : LATEST_PROTOCOL,
    }
}

async function saveSession({ ctx, sessionId, value }: { ctx: ServerContext, sessionId: string, value: { grantId: string, upstream: UpstreamSession } }): Promise<void> {
    await ctx.cache.set({ key: sessionKey({ sessionId }), value: JSON.stringify(value), ttlSeconds: SESSION_TTL_SECONDS })
}

function sessionKey({ sessionId }: { sessionId: string }): string {
    return `session:${sessionId}`
}

function unauthorized(): PluginResponse {
    return { status: 401, headers: { 'www-authenticate': 'Bearer' }, body: mcp.error({ id: null, code: -32001, message: 'Unknown MCP connection or token' }) }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const SESSION_TTL_SECONDS = 3600

type Access = {
    grant: GrantRecord
    server: ServerRecord
    allowed: Set<string>
}

type Outcome = {
    reply: JsonRpcResponse | null
    sessionId: string | null
}
