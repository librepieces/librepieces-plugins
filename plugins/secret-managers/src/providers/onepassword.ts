import { createHash } from 'node:crypto'
import { z } from 'zod'
import { errors } from '../errors'
import { OnePasswordConfig } from '../schema'

function create({ connect, now = Date.now, timeoutMs = REQUEST_TIMEOUT_MS }: { connect: OnePasswordConnect, now?: () => number, timeoutMs?: number }): OnePasswordProvider {
    const clients = new Map<string, CachedClient>()

    async function freshClient({ config }: { config: OnePasswordConfig }): Promise<OnePasswordClient> {
        const token = config.serviceAccountToken.trim()
        assertAllowedToken({ token })
        const key = tokenKey({ token })
        clients.delete(key)
        const { data, error } = await errors.attempt(() => withTimeout({ work: connect({ token }), timeoutMs, label: 'Signing in to 1Password' }))
        if (error !== null) {
            throw errors.connectionFailed({ provider: PROVIDER, message: `Could not sign in with the service account token: ${error.message}` })
        }
        remember({ clients, key, client: data, expiresAt: now() + CLIENT_TTL_MS })
        return data
    }

    async function cachedClient({ config }: { config: OnePasswordConfig }): Promise<OnePasswordClient> {
        const cached = clients.get(tokenKey({ token: config.serviceAccountToken.trim() }))
        if (cached !== undefined && cached.expiresAt > now()) {
            return cached.client
        }
        return freshClient({ config })
    }

    async function resolveWith({ client, reference }: { client: OnePasswordClient, reference: string }): Promise<{ data: string, error: null } | { data: null, error: Error }> {
        return errors.attempt(() => withTimeout({ work: client.secrets.resolve(reference), timeoutMs, label: 'Reading the secret from 1Password' }))
    }

    return {
        check: async ({ config }) => {
            const client = await freshClient({ config })
            const { error } = await errors.attempt(() => withTimeout({ work: client.vaults.list(), timeoutMs, label: 'Listing 1Password vaults' }))
            if (error !== null) {
                clients.delete(tokenKey({ token: config.serviceAccountToken.trim() }))
                throw errors.connectionFailed({ provider: PROVIDER, message: `The service account cannot list its vaults: ${error.message}` })
            }
        },
        fetchSecret: async ({ config, params }) => {
            const reference = (params[0] ?? '').trim()
            if (!REFERENCE_PATTERN.test(reference)) {
                throw errors.getSecretFailed({ provider: PROVIDER, message: 'The secret reference must look like op://vault/item/field or op://vault/item/section/field', request: { path: reference } })
            }
            const first = await resolveWith({ client: await cachedClient({ config }), reference })
            if (first.error === null) {
                return first.data
            }
            const retried = await resolveWith({ client: await freshClient({ config }), reference })
            if (retried.error === null) {
                return retried.data
            }
            throw errors.getSecretFailed({ provider: PROVIDER, message: `${reference}: ${retried.error.message}`, request: { path: reference } })
        },
    }
}

function assertAllowedToken({ token }: { token: string }): void {
    const host = signInHost({ token })
    if (host === null) {
        throw errors.connectionFailed({ provider: PROVIDER, message: 'Invalid service account token: it must be the ops_... token shown when the service account was created' })
    }
    if (!ALLOWED_HOST_PATTERN.test(host)) {
        throw errors.connectionFailed({ provider: PROVIDER, message: `The service account token signs in to ${host}, which is not a 1Password server` })
    }
}

function signInHost({ token }: { token: string }): string | null {
    if (!token.startsWith(TOKEN_PREFIX) || token.length <= TOKEN_PREFIX.length) {
        return null
    }
    const decoded = parseJson({ text: Buffer.from(token.slice(TOKEN_PREFIX.length), 'base64').toString('utf8') })
    const parsed = TokenSchema.safeParse(decoded)
    if (!parsed.success) {
        return null
    }
    const address = parsed.data.signInAddress.trim()
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(address) ? address : `https://${address}`
    if (!URL.canParse(withScheme)) {
        return null
    }
    const url = new URL(withScheme)
    return url.protocol === 'https:' ? url.hostname.toLowerCase() : null
}

function remember({ clients, key, client, expiresAt }: { clients: Map<string, CachedClient>, key: string, client: OnePasswordClient, expiresAt: number }): void {
    clients.set(key, { client, expiresAt })
    const overflow = clients.size - MAX_CLIENTS
    const oldest = overflow > 0 ? [...clients.keys()].slice(0, overflow) : []
    oldest.forEach((stale) => clients.delete(stale))
}

function tokenKey({ token }: { token: string }): string {
    return createHash('sha256').update(token).digest('hex')
}

async function withTimeout<T>({ work, timeoutMs, label }: { work: Promise<T>, timeoutMs: number, label: string }): Promise<T> {
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s`)), timeoutMs)
    })
    try {
        return await Promise.race([work, timeout])
    }
    finally {
        clearTimeout(timer)
    }
}

function parseJson({ text }: { text: string }): unknown {
    try {
        return JSON.parse(text)
    }
    catch {
        return null
    }
}

async function sdkConnect({ token }: { token: string }): Promise<OnePasswordClient> {
    const { data: sdk, error } = await errors.attempt(() => import('@1password/sdk'))
    if (error !== null) {
        throw new Error(`the 1Password SDK could not be loaded (${error.message})`)
    }
    return sdk.createClient({ auth: token, integrationName: INTEGRATION_NAME, integrationVersion: INTEGRATION_VERSION })
}

const PROVIDER = 'onepassword'

const TOKEN_PREFIX = 'ops_'

const ALLOWED_HOST_PATTERN = /^([a-z0-9-]+\.)*1password\.(com|ca|eu)$/

const REFERENCE_PATTERN = /^op:\/\/[^/]+\/[^/]+(\/[^/]+){1,2}(\?.*)?$/

const INTEGRATION_NAME = 'LibrePieces Secret Managers'

const INTEGRATION_VERSION = '0.2.0'

const REQUEST_TIMEOUT_MS = 30_000

const CLIENT_TTL_MS = 10 * 60 * 1000

const MAX_CLIENTS = 20

const TokenSchema = z.object({ signInAddress: z.string().min(1) })

export const onePasswordProvider = { create, live: create({ connect: sdkConnect }) }

export type OnePasswordClient = {
    secrets: { resolve(reference: string): Promise<string> }
    vaults: { list(): Promise<unknown[]> }
}

export type OnePasswordConnect = (params: { token: string }) => Promise<OnePasswordClient>

export type OnePasswordProvider = {
    check(params: { config: OnePasswordConfig }): Promise<void>
    fetchSecret(params: { config: OnePasswordConfig, params: string[] }): Promise<string>
}

type CachedClient = {
    client: OnePasswordClient
    expiresAt: number
}
