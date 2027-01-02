export const mcp = {
    parseBody({ contentType, text, id }: { contentType: string, text: string, id: JsonRpcId }): JsonRpcResponse | null {
        const messages = contentType.includes('text/event-stream') ? eventStreamMessages({ text }) : jsonMessages({ text })
        return messages.find((message) => message.id === id && ('result' in message || 'error' in message)) ?? null
    },

    authHeaders({ auth }: { auth: ServerAuth }): Record<string, string> {
        switch (auth.kind) {
            case 'none':
                return {}
            case 'bearer':
                return { authorization: `Bearer ${auth.token}` }
            case 'headers':
                return Object.fromEntries(Object.entries(auth.headers).map(([name, value]) => [name.toLowerCase(), value]))
        }
    },

    authSummary({ auth }: { auth: ServerAuth }): AuthSummary {
        switch (auth.kind) {
            case 'none':
                return { kind: 'none', headerNames: [] }
            case 'bearer':
                return { kind: 'bearer', headerNames: ['authorization'] }
            case 'headers':
                return { kind: 'headers', headerNames: Object.keys(auth.headers) }
        }
    },

    allowedTools({ enabled, granted }: { enabled: string[], granted: string[] }): Set<string> {
        const on = new Set(enabled)
        return new Set(granted.filter((name) => on.has(name)))
    },

    filterTools({ tools, allowed }: { tools: unknown[], allowed: Set<string> }): unknown[] {
        return tools.filter((tool) => isRecord(tool) && typeof tool.name === 'string' && allowed.has(tool.name))
    },

    toolInfo({ tools }: { tools: unknown[] }): ToolInfo[] {
        return tools.flatMap((tool) => {
            if (!isRecord(tool) || typeof tool.name !== 'string') {
                return []
            }
            return [{ name: tool.name, description: typeof tool.description === 'string' ? tool.description.slice(0, MAX_DESCRIPTION) : '' }]
        })
    },

    proxyPath({ grantId }: { grantId: string }): string {
        return `api/v1/plugins/${PLUGIN_ID}/mcp/${grantId}`
    },

    grantIdOf({ serverUrl }: { serverUrl: string }): string | null {
        const match = PROXY_URL.exec(serverUrl)
        return match === null ? null : match[1] ?? null
    },

    isMessage(value: unknown): value is JsonRpcMessage {
        return isRecord(value) && (value.jsonrpc === undefined || value.jsonrpc === '2.0') && (value.method === undefined || typeof value.method === 'string')
    },

    result({ id, result }: { id: JsonRpcId, result: unknown }): JsonRpcResponse {
        return { jsonrpc: '2.0', id, result }
    },

    error({ id, code, message }: { id: JsonRpcId, code: number, message: string }): JsonRpcResponse {
        return { jsonrpc: '2.0', id, error: { code, message } }
    },

    header({ headers, name }: { headers: Record<string, string | undefined>, name: string }): string | undefined {
        const wanted = name.toLowerCase()
        const found = Object.entries(headers).find(([key]) => key.toLowerCase() === wanted)
        return found === undefined ? undefined : found[1]
    },
}

function eventStreamMessages({ text }: { text: string }): JsonRpcResponse[] {
    return text.split(/\r?\n\r?\n/).flatMap((event) => {
        const data = event.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n')
        return data === '' ? [] : jsonMessages({ text: data })
    })
}

function jsonMessages({ text }: { text: string }): JsonRpcResponse[] {
    const parsed = parseJson({ text })
    const list = Array.isArray(parsed) ? parsed : [parsed]
    return list.filter(isResponse)
}

function parseJson({ text }: { text: string }): unknown {
    try {
        return JSON.parse(text)
    }
    catch {
        return null
    }
}

function isResponse(value: unknown): value is JsonRpcResponse {
    return isRecord(value) && (typeof value.id === 'string' || typeof value.id === 'number' || value.id === null)
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const MAX_DESCRIPTION = 2000
const PROXY_URL = /\/api\/v1\/plugins\/mcp-connections\/mcp\/([A-Za-z0-9_-]{1,128})$/

export const PLUGIN_ID = 'mcp-connections'

export type JsonRpcId = string | number | null

export type JsonRpcMessage = {
    jsonrpc?: string
    id?: JsonRpcId
    method?: string
    params?: unknown
}

export type JsonRpcResponse = {
    jsonrpc?: string
    id: JsonRpcId
    result?: unknown
    error?: { code: number, message: string, data?: unknown }
}

export type ServerAuth =
    | { kind: 'none' }
    | { kind: 'bearer', token: string }
    | { kind: 'headers', headers: Record<string, string> }

export type AuthSummary = {
    kind: ServerAuth['kind']
    headerNames: string[]
}

export type ToolInfo = {
    name: string
    description: string
}
