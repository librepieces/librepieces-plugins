import { PluginResponse } from '@librepieces/plugin-sdk/server'

export class ScimFailure extends Error {
    readonly status: number
    readonly scimType: string | null

    constructor({ status, detail, scimType }: { status: number, detail: string, scimType?: string }) {
        super(detail)
        this.name = 'ScimFailure'
        this.status = status
        this.scimType = scimType ?? null
    }
}

export const scim = {
    json({ status, body, headers }: { status: number, body: unknown, headers?: Record<string, string> }): PluginResponse {
        return {
            status,
            body: JSON.stringify(body),
            headers: { 'content-type': SCIM_CONTENT_TYPE, ...headers },
        }
    },

    noContent(): PluginResponse {
        return { status: 204 }
    },

    list({ resources, total, startIndex }: { resources: unknown[], total: number, startIndex: number }): PluginResponse {
        return scim.json({
            status: 200,
            body: {
                schemas: [SCIM_LIST_RESPONSE_SCHEMA],
                totalResults: total,
                startIndex,
                itemsPerPage: resources.length,
                Resources: resources,
            },
        })
    },

    error({ status, detail, scimType }: { status: number, detail: string, scimType: string | null }): PluginResponse {
        return scim.json({
            status,
            body: {
                schemas: [SCIM_ERROR_SCHEMA],
                status: String(status),
                detail,
                ...(scimType === null ? {} : { scimType }),
            },
        })
    },

    notFound({ resource, id }: { resource: string, id: string }): ScimFailure {
        return new ScimFailure({ status: 404, detail: `${resource} ${id} not found` })
    },

    invalidValue({ detail }: { detail: string }): ScimFailure {
        return new ScimFailure({ status: 400, detail, scimType: 'invalidValue' })
    },

    paging({ query }: { query: Record<string, string | string[] | undefined> }): ScimPaging {
        const startIndex = Math.max(1, integerOr({ value: query.startIndex, fallback: 1 }))
        const count = Math.min(MAX_PAGE_SIZE, Math.max(0, integerOr({ value: query.count, fallback: DEFAULT_PAGE_SIZE })))
        return { startIndex, count, offset: startIndex - 1 }
    },

    parseFilter({ filter, attributes }: { filter: string | string[] | undefined, attributes: string[] }): ScimFilter | null {
        if (filter === undefined) {
            return null
        }
        const text = Array.isArray(filter) ? filter[0] ?? '' : filter
        if (text.trim().length === 0) {
            return null
        }
        const match = FILTER_PATTERN.exec(text)
        const attribute = match?.[1]?.toLowerCase()
        const value = match?.[2]
        if (attribute === undefined || value === undefined || !attributes.includes(attribute)) {
            throw new ScimFailure({ status: 400, detail: `Unsupported filter: ${text}`, scimType: 'invalidFilter' })
        }
        return { attribute, value: value.replace(/\\(.)/g, '$1') }
    },

    excludes({ query, attribute }: { query: Record<string, string | string[] | undefined>, attribute: string }): boolean {
        const raw = query.excludedAttributes
        const text = Array.isArray(raw) ? raw.join(',') : raw ?? ''
        return text.split(',').map((item) => item.trim().toLowerCase()).includes(attribute)
    },

    parseBoolean({ value }: { value: unknown }): boolean | null {
        if (typeof value === 'boolean') {
            return value
        }
        if (typeof value === 'string') {
            const normalized = value.trim().toLowerCase()
            if (normalized === 'true') {
                return true
            }
            if (normalized === 'false') {
                return false
            }
        }
        return null
    },

    isRecord(value: unknown): value is Record<string, unknown> {
        return typeof value === 'object' && value !== null && !Array.isArray(value)
    },

    timestamp({ value }: { value: unknown }): string {
        if (value instanceof Date) {
            return value.toISOString()
        }
        return typeof value === 'string' ? new Date(value).toISOString() : new Date(0).toISOString()
    },
}

function integerOr({ value, fallback }: { value: string | string[] | undefined, fallback: number }): number {
    const text = Array.isArray(value) ? value[0] : value
    if (text === undefined) {
        return fallback
    }
    const parsed = Number.parseInt(text, 10)
    return Number.isNaN(parsed) ? fallback : parsed
}

const FILTER_PATTERN = /^\s*([\w.:$]+)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i

const DEFAULT_PAGE_SIZE = 100

export const MAX_PAGE_SIZE = 200

export const SCIM_CONTENT_TYPE = 'application/scim+json; charset=utf-8'
export const SCIM_USER_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User'
export const SCIM_GROUP_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:Group'
export const SCIM_LIST_RESPONSE_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:ListResponse'
export const SCIM_ERROR_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:Error'
export const SCIM_PATCH_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:PatchOp'
export const SCIM_SERVICE_PROVIDER_CONFIG_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'
export const SCIM_RESOURCE_TYPE_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:ResourceType'
export const SCIM_SCHEMA_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:Schema'
export const SCIM_CUSTOM_USER_SCHEMA = 'urn:ietf:params:scim:schemas:activepieces:1.0:CustomUserAttributes'
export const SCIM_BASE_PATH = '/scim/v2'

export type ScimPaging = {
    startIndex: number
    count: number
    offset: number
}

export type ScimFilter = {
    attribute: string
    value: string
}
