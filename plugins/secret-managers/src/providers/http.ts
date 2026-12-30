import { OutboundRequest, OutboundResponse, PluginOutbound } from '@librepieces/plugin-sdk/server'
import { errors } from '../errors'

async function send({ outbound, provider, request }: { outbound: PluginOutbound, provider: string, request: OutboundRequest }): Promise<OutboundResponse> {
    const { data, error } = await errors.attempt(() => outbound.request({ timeoutMs: REQUEST_TIMEOUT_MS, ...request }))
    if (error !== null) {
        throw errors.connectionFailed({ provider, message: `Could not reach the secret manager: ${error.message}` })
    }
    return data
}

function baseUrl({ provider, url }: { provider: string, url: string }): string {
    const trimmed = url.trim().replace(/\/+$/, '')
    const parsed = URL.canParse(trimmed) ? new URL(trimmed) : null
    if (parsed === null || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
        throw errors.connectionFailed({ provider, message: `Invalid URL: ${url}` })
    }
    return trimmed
}

function json({ response }: { response: OutboundResponse }): unknown {
    try {
        return response.json()
    }
    catch {
        return null
    }
}

const REQUEST_TIMEOUT_MS = 10_000

export const providerHttp = { send, baseUrl, json }
