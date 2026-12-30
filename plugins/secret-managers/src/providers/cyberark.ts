import { PluginOutbound } from '@librepieces/plugin-sdk/server'
import { errors } from '../errors'
import { CyberarkConfig } from '../schema'
import { providerHttp } from './http'

async function check({ outbound, config }: { outbound: PluginOutbound, config: CyberarkConfig }): Promise<void> {
    await authenticate({ outbound, config })
}

async function fetchSecret({ outbound, config, params }: { outbound: PluginOutbound, config: CyberarkConfig, params: string[] }): Promise<string> {
    const variableId = (params[0] ?? '').trim()
    if (variableId.length === 0) {
        throw errors.getSecretFailed({ provider: PROVIDER, message: 'The secret key must look like policy_id/variable_id', request: { secretKey: variableId } })
    }
    const token = await authenticate({ outbound, config })
    const base = providerHttp.baseUrl({ provider: PROVIDER, url: config.url })
    const response = await providerHttp.send({
        outbound,
        provider: PROVIDER,
        request: {
            method: 'GET',
            url: `${base}/secrets/${encodeURIComponent(config.organizationAccountName)}/variable/${encodeURIComponent(variableId)}`,
            headers: { Authorization: `Token token="${token}"` },
        },
    })
    if (response.status === 401) {
        throw errors.connectionFailed({ provider: PROVIDER, message: 'Conjur rejected the access token' })
    }
    if (response.status !== 200) {
        throw errors.getSecretFailed({ provider: PROVIDER, message: `${variableId}: ${conjurError({ status: response.status })}`, request: { secretKey: variableId } })
    }
    return response.text
}

async function authenticate({ outbound, config }: { outbound: PluginOutbound, config: CyberarkConfig }): Promise<string> {
    const base = providerHttp.baseUrl({ provider: PROVIDER, url: config.url })
    const response = await providerHttp.send({
        outbound,
        provider: PROVIDER,
        request: {
            method: 'POST',
            url: `${base}/authn/${encodeURIComponent(config.organizationAccountName)}/${encodeURIComponent(config.loginId)}/authenticate`,
            text: config.apiKey,
        },
    })
    if (response.status !== 200 || response.text.length === 0) {
        throw errors.connectionFailed({ provider: PROVIDER, message: `Authentication failed: ${conjurError({ status: response.status })}` })
    }
    return Buffer.from(response.text, 'utf8').toString('base64')
}

function conjurError({ status }: { status: number }): string {
    switch (status) {
        case 401:
            return 'invalid login ID or API key (HTTP 401)'
        case 403:
            return 'the host has no execute permission on this variable (HTTP 403)'
        case 404:
            return 'variable or account not found (HTTP 404)'
        default:
            return `HTTP ${status}`
    }
}

const PROVIDER = 'cyberark-conjur'

export const cyberarkProvider = { check, fetchSecret }
