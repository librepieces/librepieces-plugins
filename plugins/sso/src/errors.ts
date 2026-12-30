import { pluginError, PluginError } from '@librepieces/plugin-sdk/server'

function invalidRequest({ message }: { message: string }): PluginError {
    return pluginError({ status: 400, code: 'VALIDATION', message })
}

function conflict({ message }: { message: string }): PluginError {
    return pluginError({ status: 409, code: 'VALIDATION', message })
}

function notFound({ entityType, entityId }: { entityType: string, entityId: string }): PluginError {
    return pluginError({ status: 404, code: 'ENTITY_NOT_FOUND', params: { entityType, entityId }, message: `${entityType} not found` })
}

function unauthenticated(): PluginError {
    return pluginError({ status: 401, code: 'AUTHENTICATION', message: 'Sign in first' })
}

function invalidCredentials(): PluginError {
    return pluginError({ status: 401, code: 'INVALID_CREDENTIALS', message: 'Sign-in failed' })
}

function invalidSamlResponse({ message }: { message: string }): PluginError {
    return pluginError({ status: 400, code: 'INVALID_SAML_RESPONSE', message })
}

function signInMethodNotAllowed(): PluginError {
    return pluginError({ status: 403, code: 'SIGN_IN_METHOD_NOT_ALLOWED', message: 'This sign-in method is turned off for the platform' })
}

function domainNotAllowed({ domain }: { domain: string }): PluginError {
    return pluginError({ status: 403, code: 'DOMAIN_NOT_ALLOWED', params: { domain }, message: `The email domain ${domain} is not allowed` })
}

export const ssoErrors = {
    domainNotAllowed,
    invalidRequest,
    conflict,
    notFound,
    unauthenticated,
    invalidCredentials,
    invalidSamlResponse,
    signInMethodNotAllowed,
}
