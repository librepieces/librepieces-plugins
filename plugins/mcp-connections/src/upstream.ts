import { ServerContext } from '@librepieces/plugin-sdk/server'
import { JsonRpcMessage, JsonRpcResponse, mcp } from './mcp'

export const upstream = {
    async open({ ctx, target, protocolVersion }: { ctx: ServerContext, target: Target, protocolVersion: string }): Promise<UpstreamSession> {
        const id = nextId()
        const reply = await send({
            ctx,
            target,
            session: null,
            message: {
                jsonrpc: '2.0',
                id,
                method: 'initialize',
                params: { protocolVersion, capabilities: {}, clientInfo: { name: 'librepieces-mcp-connections', version: '1' } },
            },
            timeoutMs: CONNECT_TIMEOUT_MS,
        })
        const response = expectResponse({ reply, id })
        if (response.error !== undefined) {
            throw new UpstreamError({ message: `initialize failed: ${response.error.message}`, expired: false })
        }
        const result = isRecord(response.result) ? response.result : {}
        const session: UpstreamSession = {
            id: reply.sessionId,
            protocolVersion: typeof result.protocolVersion === 'string' ? result.protocolVersion : protocolVersion,
        }
        await send({ ctx, target, session, message: { jsonrpc: '2.0', method: 'notifications/initialized' }, timeoutMs: CONNECT_TIMEOUT_MS })
        return session
    },

    async call({ ctx, target, session, method, params, timeoutMs }: { ctx: ServerContext, target: Target, session: UpstreamSession, method: string, params: unknown, timeoutMs?: number }): Promise<JsonRpcResponse> {
        const id = nextId()
        const reply = await send({ ctx, target, session, message: { jsonrpc: '2.0', id, method, params }, timeoutMs: timeoutMs ?? CALL_TIMEOUT_MS })
        return expectResponse({ reply, id })
    },

    async listTools({ ctx, target, session }: { ctx: ServerContext, target: Target, session: UpstreamSession }): Promise<unknown[]> {
        const pages = await collectPages({ ctx, target, session, cursor: null, pagesLeft: MAX_TOOL_PAGES })
        return pages
    },

    async close({ ctx, target, session }: { ctx: ServerContext, target: Target, session: UpstreamSession }): Promise<void> {
        if (session.id === null) {
            return
        }
        await ctx.outbound.request({
            method: 'DELETE',
            url: target.url,
            headers: { ...target.headers, 'mcp-session-id': session.id, 'mcp-protocol-version': session.protocolVersion },
            timeoutMs: CONNECT_TIMEOUT_MS,
        }).catch(() => undefined)
    },

    async discover({ ctx, target }: { ctx: ServerContext, target: Target }): Promise<unknown[]> {
        const session = await upstream.open({ ctx, target, protocolVersion: LATEST_PROTOCOL })
        try {
            return await upstream.listTools({ ctx, target, session })
        }
        finally {
            await upstream.close({ ctx, target, session })
        }
    },
}

async function collectPages({ ctx, target, session, cursor, pagesLeft }: { ctx: ServerContext, target: Target, session: UpstreamSession, cursor: string | null, pagesLeft: number }): Promise<unknown[]> {
    const response = await upstream.call({ ctx, target, session, method: 'tools/list', params: cursor === null ? {} : { cursor } })
    if (response.error !== undefined) {
        throw new UpstreamError({ message: `tools/list failed: ${response.error.message}`, expired: false })
    }
    const result = isRecord(response.result) ? response.result : {}
    const tools = Array.isArray(result.tools) ? result.tools : []
    const next = typeof result.nextCursor === 'string' && result.nextCursor !== '' ? result.nextCursor : null
    if (next === null || pagesLeft <= 1) {
        return tools
    }
    return [...tools, ...await collectPages({ ctx, target, session, cursor: next, pagesLeft: pagesLeft - 1 })]
}

async function send({ ctx, target, session, message, timeoutMs }: { ctx: ServerContext, target: Target, session: UpstreamSession | null, message: JsonRpcMessage, timeoutMs: number }): Promise<Reply> {
    const headers: Record<string, string> = {
        ...target.headers,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(session === null ? {} : { 'mcp-protocol-version': session.protocolVersion }),
        ...(session === null || session.id === null ? {} : { 'mcp-session-id': session.id }),
    }
    const response = await ctx.outbound.request({ method: 'POST', url: target.url, headers, text: JSON.stringify(message), timeoutMs })
    if (response.status === 404 && session !== null && session.id !== null) {
        throw new UpstreamError({ message: 'the MCP session expired', expired: true })
    }
    if (response.status === 401 || response.status === 403) {
        throw new UpstreamError({ message: `the MCP server refused the credentials (HTTP ${response.status})`, expired: false })
    }
    if (response.status >= 400) {
        throw new UpstreamError({ message: `the MCP server answered HTTP ${response.status}`, expired: false })
    }
    return {
        contentType: mcp.header({ headers: response.headers, name: 'content-type' }) ?? '',
        sessionId: mcp.header({ headers: response.headers, name: 'mcp-session-id' }) ?? session?.id ?? null,
        text: response.text,
    }
}

function expectResponse({ reply, id }: { reply: Reply, id: number }): JsonRpcResponse {
    const response = mcp.parseBody({ contentType: reply.contentType, text: reply.text, id })
    if (response === null) {
        throw new UpstreamError({ message: 'the MCP server sent no answer for the request', expired: false })
    }
    return response
}

function nextId(): number {
    counter = (counter + 1) % Number.MAX_SAFE_INTEGER
    return counter
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

let counter = 0

const CONNECT_TIMEOUT_MS = 20_000
const CALL_TIMEOUT_MS = 120_000
const MAX_TOOL_PAGES = 20

export const LATEST_PROTOCOL = '2025-06-18'

export class UpstreamError extends Error {
    readonly expired: boolean

    constructor({ message, expired }: { message: string, expired: boolean }) {
        super(message)
        this.name = 'UpstreamError'
        this.expired = expired
    }
}

export type Target = {
    url: string
    headers: Record<string, string>
}

export type UpstreamSession = {
    id: string | null
    protocolVersion: string
}

type Reply = {
    contentType: string
    sessionId: string | null
    text: string
}
