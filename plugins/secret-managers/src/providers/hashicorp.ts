import { PluginOutbound } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'
import { errors } from '../errors'
import { HashicorpConfig } from '../schema'
import { providerHttp } from './http'

async function check({ outbound, config }: { outbound: PluginOutbound, config: HashicorpConfig }): Promise<void> {
    await login({ outbound, config })
}

async function fetchSecret({ outbound, config, params }: { outbound: PluginOutbound, config: HashicorpConfig, params: string[] }): Promise<string> {
    const path = (params[0] ?? '').trim().replace(/^\/+|\/+$/g, '')
    const separator = path.lastIndexOf('/')
    if (separator <= 0) {
        throw errors.getSecretFailed({ provider: PROVIDER, message: 'The secret path must look like mount/data/path/to/secret/key', request: { path } })
    }
    const secretPath = path.slice(0, separator)
    const key = path.slice(separator + 1)
    const token = await login({ outbound, config })
    const response = await providerHttp.send({
        outbound,
        provider: PROVIDER,
        request: {
            method: 'GET',
            url: `${providerHttp.baseUrl({ provider: PROVIDER, url: config.url })}/v1/${secretPath.split('/').map(encodeURIComponent).join('/')}`,
            headers: { ...headers({ config }), 'X-Vault-Token': token },
        },
    })
    if (response.status !== 200) {
        throw errors.getSecretFailed({ provider: PROVIDER, message: `${path}: ${vaultError({ body: providerHttp.json({ response }), status: response.status })}`, request: { path } })
    }
    const parsed = SecretResponseSchema.safeParse(providerHttp.json({ response }))
    const value = parsed.success ? parsed.data.data.data[key] : undefined
    if (value === undefined || value === null) {
        throw errors.getSecretFailed({ provider: PROVIDER, message: `Key "${key}" not found at ${secretPath}`, request: { path } })
    }
    return typeof value === 'string' ? value : JSON.stringify(value)
}

async function login({ outbound, config }: { outbound: PluginOutbound, config: HashicorpConfig }): Promise<string> {
    const response = await providerHttp.send({
        outbound,
        provider: PROVIDER,
        request: {
            method: 'POST',
            url: `${providerHttp.baseUrl({ provider: PROVIDER, url: config.url })}/v1/auth/approle/login`,
            headers: headers({ config }),
            json: { role_id: config.roleId, secret_id: config.secretId },
        },
    })
    const body = providerHttp.json({ response })
    const parsed = LoginResponseSchema.safeParse(body)
    if (response.status !== 200 || !parsed.success) {
        throw errors.connectionFailed({ provider: PROVIDER, message: `AppRole login failed: ${vaultError({ body, status: response.status })}` })
    }
    return parsed.data.auth.client_token
}

function headers({ config }: { config: HashicorpConfig }): Record<string, string> {
    const namespace = config.namespace?.trim() ?? ''
    return namespace.length > 0 ? { 'X-Vault-Namespace': namespace } : {}
}

function vaultError({ body, status }: { body: unknown, status: number }): string {
    const parsed = ErrorResponseSchema.safeParse(body)
    return parsed.success && parsed.data.errors.length > 0 ? parsed.data.errors.join(', ') : `HTTP ${status}`
}

const PROVIDER = 'hashicorp'

const LoginResponseSchema = z.object({ auth: z.object({ client_token: z.string().min(1) }) })

const SecretResponseSchema = z.object({ data: z.object({ data: z.record(z.string(), z.unknown()) }) })

const ErrorResponseSchema = z.object({ errors: z.array(z.string()) })

export const hashicorpProvider = { check, fetchSecret }
