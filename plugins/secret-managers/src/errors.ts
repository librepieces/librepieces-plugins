import { pluginError, PluginError } from '@librepieces/plugin-sdk/server'

function connectionFailed({ provider, message }: { provider: string, message: string }): PluginError {
    return pluginError({ status: 400, code: 'SECRET_MANAGER_CONNECTION_FAILED', params: { provider }, message })
}

function getSecretFailed({ provider, message, request }: { provider: string, message: string, request: Record<string, unknown> }): PluginError {
    return pluginError({ status: 400, code: 'SECRET_MANAGER_GET_SECRET_FAILED', params: { provider, request }, message })
}

function validation({ message }: { message: string }): PluginError {
    return pluginError({ status: 400, code: 'VALIDATION', message })
}

function notFound({ id }: { id: string }): PluginError {
    return pluginError({ status: 404, code: 'ENTITY_NOT_FOUND', params: { entityType: 'secret_manager_connection', entityId: id }, message: `Secret manager connection ${id} not found` })
}

function forbidden({ message }: { message: string }): PluginError {
    return pluginError({ status: 403, code: 'AUTHORIZATION', message })
}

async function attempt<T>(work: () => Promise<T>): Promise<{ data: T, error: null } | { data: null, error: Error }> {
    try {
        return { data: await work(), error: null }
    }
    catch (error) {
        return { data: null, error: error instanceof Error ? error : new Error(String(error)) }
    }
}

export const errors = { connectionFailed, getSecretFailed, validation, notFound, forbidden, attempt }
