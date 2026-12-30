import { createHash, X509Certificate } from 'node:crypto'
import { PluginCache, PluginOutbound } from '@librepieces/plugin-sdk/server'
import { DOMParser } from '@xmldom/xmldom'
import { ssoErrors } from './errors'
import { LiveSaml } from './platform-store'
import { values } from './values'

async function resolve({ saml, outbound, cache }: { saml: LiveSaml, outbound: PluginOutbound, cache: PluginCache }): Promise<ResolvedIdp> {
    const xml = isUrl({ value: saml.idpMetadata })
        ? await fetchMetadata({ url: saml.idpMetadata.trim(), outbound, cache })
        : saml.idpMetadata
    const metadata = parseMetadata({ xml })
    return { ...metadata, certificate: certificatePem({ value: saml.idpCertificate }) }
}

async function assertUsable({ saml, outbound, cache }: { saml: LiveSaml, outbound: PluginOutbound, cache: PluginCache }): Promise<void> {
    const pem = certificatePem({ value: saml.idpCertificate })
    const { error: certificateError } = values.attemptSync(() => new X509Certificate(pem))
    if (certificateError !== null) {
        throw ssoErrors.invalidRequest({ message: 'The identity provider certificate is not a valid X.509 certificate.' })
    }
    const { error } = await values.attempt(() => resolve({ saml, outbound, cache }))
    if (error !== null) {
        throw ssoErrors.invalidRequest({ message: error.message })
    }
}

async function fetchMetadata({ url, outbound, cache }: { url: string, outbound: PluginOutbound, cache: PluginCache }): Promise<string> {
    const key = `metadata:${createHash('sha256').update(url).digest('hex')}`
    const cached = await cache.get({ key })
    if (cached !== null) {
        return cached
    }
    const { data: response, error } = await values.attempt(() => outbound.request({ method: 'GET', url, timeoutMs: METADATA_TIMEOUT_MS }))
    if (error !== null || response.status !== 200 || response.text.trim().length === 0) {
        throw new Error('The identity provider metadata URL could not be read.')
    }
    await cache.set({ key, value: response.text, ttlSeconds: METADATA_CACHE_SECONDS })
    return response.text
}

function parseMetadata({ xml }: { xml: string }): IdpMetadata {
    const parser = new DOMParser({
        errorHandler: {
            warning: () => undefined,
            error: (message: unknown) => {
                throw new Error(String(message))
            },
            fatalError: (message: unknown) => {
                throw new Error(String(message))
            },
        },
    })
    const { data: document, error } = values.attemptSync(() => parser.parseFromString(xml, 'text/xml'))
    if (error !== null) {
        throw new Error('The identity provider metadata is not valid XML.')
    }
    const descriptor = document.getElementsByTagNameNS(METADATA_NS, 'IDPSSODescriptor').item(0)
    if (descriptor === null) {
        throw new Error('The identity provider metadata has no IDPSSODescriptor.')
    }
    const services = descriptor.getElementsByTagNameNS(METADATA_NS, 'SingleSignOnService')
    const redirect = Array.from({ length: services.length }, (_, index) => services.item(index))
        .find((service) => service !== null && service.getAttribute('Binding') === HTTP_REDIRECT_BINDING)
    const ssoUrl = redirect?.getAttribute('Location') ?? null
    if (ssoUrl === null || !isUrl({ value: ssoUrl })) {
        throw new Error('The identity provider metadata has no single sign-on service with the HTTP-Redirect binding.')
    }
    const entity = document.getElementsByTagNameNS(METADATA_NS, 'EntityDescriptor').item(0)
    const entityId = entity?.getAttribute('entityID') ?? null
    return { ssoUrl, entityId: entityId === null || entityId.length === 0 ? null : entityId }
}

function certificatePem({ value }: { value: string }): string {
    const trimmed = value.trim()
    if (trimmed.includes('-----BEGIN CERTIFICATE-----')) {
        return trimmed
    }
    const body = trimmed.replace(/\s+/g, '')
    const lines = body.match(/.{1,64}/g) ?? []
    return ['-----BEGIN CERTIFICATE-----', ...lines, '-----END CERTIFICATE-----'].join('\n')
}

function isUrl({ value }: { value: string }): boolean {
    return /^https?:\/\/\S+$/i.test(value.trim())
}

export const samlConfig = {
    resolve,
    assertUsable,
}

const METADATA_NS = 'urn:oasis:names:tc:SAML:2.0:metadata'
const HTTP_REDIRECT_BINDING = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect'
const METADATA_TIMEOUT_MS = 10_000
const METADATA_CACHE_SECONDS = 60 * 60

export type IdpMetadata = {
    ssoUrl: string
    entityId: string | null
}

export type ResolvedIdp = IdpMetadata & {
    certificate: string
}
