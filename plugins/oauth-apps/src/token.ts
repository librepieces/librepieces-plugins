import type { PlatformOAuth2TokenRequest, PlatformOAuth2TokenResult } from '@librepieces/plugin-sdk/server'

function buildTokenRequest({ request, clientSecret }: { request: PlatformOAuth2TokenRequest, clientSecret: string }): TokenHttpRequest {
    const grant: Record<string, string> = request.grant.type === 'authorization_code'
        ? {
            grant_type: 'authorization_code',
            code: request.grant.code,
            redirect_uri: request.grant.redirectUrl,
            ...(request.grant.codeVerifier === null ? {} : { code_verifier: request.grant.codeVerifier }),
        }
        : { grant_type: 'refresh_token', refresh_token: request.grant.refreshToken }
    const resource: Record<string, string> = request.resource === null || request.resource === '' ? {} : { resource: request.resource }
    if (request.authorizationMethod === 'HEADER') {
        const basic = Buffer.from(`${request.clientId}:${clientSecret}`).toString('base64')
        return {
            form: { ...grant, ...resource },
            headers: { accept: 'application/json', authorization: `Basic ${basic}` },
        }
    }
    return {
        form: { ...grant, ...resource, client_id: request.clientId, client_secret: clientSecret },
        headers: { accept: 'application/json' },
    }
}

function readTokenResponse({ status, text }: { status: number, text: string }): PlatformOAuth2TokenResult {
    const body = parseBody({ text })
    const error = stringField({ body, name: 'error' })
    const description = stringField({ body, name: 'error_description' })
    if (status < 200 || status >= 300) {
        return { ok: false, status, error: error ?? `http_${status}`, description }
    }
    if (error !== null) {
        return { ok: false, status: 400, error, description }
    }
    if (body === null || stringField({ body, name: 'access_token' }) === null) {
        return { ok: false, status: 502, error: 'invalid_token_response', description: 'The token endpoint did not return an access token' }
    }
    return { ok: true, token: body }
}

function parseBody({ text }: { text: string }): Record<string, unknown> | null {
    const trimmed = text.trim()
    if (trimmed === '') {
        return null
    }
    const json = parseJson({ text: trimmed })
    if (json !== undefined) {
        return isRecord(json) ? json : null
    }
    const form = new URLSearchParams(trimmed)
    const entries = [...form.entries()]
    return entries.length === 0 ? null : Object.fromEntries(entries)
}

function parseJson({ text }: { text: string }): unknown {
    try {
        return JSON.parse(text)
    }
    catch {
        return undefined
    }
}

function stringField({ body, name }: { body: Record<string, unknown> | null, name: string }): string | null {
    const value = body?.[name]
    return typeof value === 'string' && value !== '' ? value : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export const oauthToken = { buildTokenRequest, readTokenResponse }

export type TokenHttpRequest = {
    form: Record<string, string>
    headers: Record<string, string>
}
