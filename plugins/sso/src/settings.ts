import { HostInfo } from '@librepieces/plugin-sdk/server'

function google({ host }: { host: HostInfo }): GoogleClient | null {
    const clientId = nonEmpty({ value: host.env({ name: 'AP_GOOGLE_CLIENT_ID' }) })
    const clientSecret = nonEmpty({ value: host.env({ name: 'AP_GOOGLE_CLIENT_SECRET' }) })
    if (clientId === null || clientSecret === null) {
        return null
    }
    return { clientId, clientSecret }
}

function googleRedirectUrl({ host }: { host: HostInfo }): string {
    const internalUrl = nonEmpty({ value: host.env({ name: 'AP_INTERNAL_URL' }) })
    if (internalUrl === null) {
        return host.frontendUrl({ path: '/redirect' })
    }
    return `${internalUrl.replace(/\/+$/, '')}/redirect`
}

function samlAcsUrl({ host }: { host: HostInfo }): string {
    return host.frontendUrl({ path: '/api/v1/authn/saml/acs' })
}

function nonEmpty({ value }: { value: string | undefined }): string | null {
    return value === undefined || value.trim().length === 0 ? null : value.trim()
}

export const ssoSettings = {
    google,
    googleRedirectUrl,
    samlAcsUrl,
}

export const SP_ENTITY_ID = 'Activepieces'

export type GoogleClient = {
    clientId: string
    clientSecret: string
}
