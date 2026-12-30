import { GetSecretValueCommand, ListSecretsCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager'
import { errors } from '../errors'
import { AwsConfig } from '../schema'

async function check({ config }: { config: AwsConfig }): Promise<void> {
    const client = clientFor({ config })
    const { error } = await errors.attempt(() => client.send(new ListSecretsCommand({ MaxResults: 1 })))
    client.destroy()
    if (error !== null) {
        throw errors.connectionFailed({ provider: PROVIDER, message: error.message })
    }
}

async function fetchSecret({ config, params }: { config: AwsConfig, params: string[] }): Promise<string> {
    const path = (params[0] ?? '').trim()
    const separator = path.lastIndexOf(':')
    if (separator <= 0 || separator === path.length - 1) {
        throw errors.getSecretFailed({ provider: PROVIDER, message: 'The secret path must look like secret-name:json-key', request: { path } })
    }
    const secretId = path.slice(0, separator)
    const key = path.slice(separator + 1)
    const client = clientFor({ config })
    const { data, error } = await errors.attempt(() => client.send(new GetSecretValueCommand({ SecretId: secretId })))
    client.destroy()
    if (error !== null) {
        if (CREDENTIAL_ERRORS.includes(error.name)) {
            throw errors.connectionFailed({ provider: PROVIDER, message: error.message })
        }
        throw errors.getSecretFailed({ provider: PROVIDER, message: `${secretId}: ${error.message}`, request: { path } })
    }
    const value = readKey({ secretString: data.SecretString, key })
    if (value === null) {
        throw errors.getSecretFailed({ provider: PROVIDER, message: `Key "${key}" not found in secret ${secretId}: the secret must be a JSON object of key/value pairs`, request: { path } })
    }
    return value
}

function readKey({ secretString, key }: { secretString: string | undefined, key: string }): string | null {
    if (secretString === undefined) {
        return null
    }
    const parsed = parseJson({ text: secretString })
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return null
    }
    const value: unknown = Object.entries(parsed).find(([name]) => name === key)?.[1]
    if (value === undefined || value === null) {
        return null
    }
    return typeof value === 'string' ? value : JSON.stringify(value)
}

function parseJson({ text }: { text: string }): unknown {
    try {
        return JSON.parse(text)
    }
    catch {
        return null
    }
}

function clientFor({ config }: { config: AwsConfig }): SecretsManagerClient {
    return new SecretsManagerClient({
        region: config.region,
        credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    })
}

const PROVIDER = 'aws'

const CREDENTIAL_ERRORS = ['UnrecognizedClientException', 'InvalidSignatureException', 'InvalidClientTokenId', 'ExpiredTokenException', 'IncompleteSignature']

export const awsProvider = { check, fetchSecret }
