import { PluginResponse, ServerContext } from '@librepieces/plugin-sdk/server'
import {
    MAX_PAGE_SIZE,
    scim,
    SCIM_BASE_PATH,
    SCIM_CUSTOM_USER_SCHEMA,
    SCIM_GROUP_SCHEMA,
    SCIM_RESOURCE_TYPE_SCHEMA,
    SCIM_SCHEMA_SCHEMA,
    SCIM_SERVICE_PROVIDER_CONFIG_SCHEMA,
    SCIM_USER_SCHEMA,
} from './scim'

export const scimDiscovery = {
    serviceProviderConfig({ ctx }: { ctx: ServerContext }): PluginResponse {
        return scim.json({
            status: 200,
            body: {
                schemas: [SCIM_SERVICE_PROVIDER_CONFIG_SCHEMA],
                documentationUri: 'https://datatracker.ietf.org/doc/html/rfc7644',
                patch: { supported: true },
                bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
                filter: { supported: true, maxResults: MAX_PAGE_SIZE },
                changePassword: { supported: false },
                sort: { supported: false },
                etag: { supported: false },
                authenticationSchemes: [{
                    type: 'oauthbearertoken',
                    name: 'Bearer token',
                    description: 'A platform API key sent as Authorization: Bearer <key>',
                    primary: true,
                }],
                meta: { resourceType: 'ServiceProviderConfig', location: urlOf({ ctx, path: 'ServiceProviderConfig' }) },
            },
        })
    },

    resourceTypes({ ctx }: { ctx: ServerContext }): PluginResponse {
        const resources = resourceTypes({ ctx })
        return scim.list({ resources, total: resources.length, startIndex: 1 })
    },

    resourceType({ ctx, id }: { ctx: ServerContext, id: string }): PluginResponse {
        const resource = resourceTypes({ ctx }).find((candidate) => candidate.id === id)
        if (resource === undefined) {
            throw scim.notFound({ resource: 'ResourceType', id })
        }
        return scim.json({ status: 200, body: resource })
    },

    schemas({ ctx }: { ctx: ServerContext }): PluginResponse {
        const resources = schemas({ ctx })
        return scim.list({ resources, total: resources.length, startIndex: 1 })
    },

    schema({ ctx, id }: { ctx: ServerContext, id: string }): PluginResponse {
        const resource = schemas({ ctx }).find((candidate) => candidate.id === id)
        if (resource === undefined) {
            throw scim.notFound({ resource: 'Schema', id })
        }
        return scim.json({ status: 200, body: resource })
    },
}

function urlOf({ ctx, path }: { ctx: ServerContext, path: string }): string {
    return ctx.host.publicUrl({ path: `api/v1${SCIM_BASE_PATH}/${path}` })
}

function resourceTypes({ ctx }: { ctx: ServerContext }): ResourceTypeDocument[] {
    return [
        {
            schemas: [SCIM_RESOURCE_TYPE_SCHEMA],
            id: 'User',
            name: 'User',
            endpoint: '/Users',
            description: 'Platform user account',
            schema: SCIM_USER_SCHEMA,
            schemaExtensions: [{ schema: SCIM_CUSTOM_USER_SCHEMA, required: false }],
            meta: { resourceType: 'ResourceType', location: urlOf({ ctx, path: 'ResourceTypes/User' }) },
        },
        {
            schemas: [SCIM_RESOURCE_TYPE_SCHEMA],
            id: 'Group',
            name: 'Group',
            endpoint: '/Groups',
            description: 'Team project whose members come from the group',
            schema: SCIM_GROUP_SCHEMA,
            schemaExtensions: [],
            meta: { resourceType: 'ResourceType', location: urlOf({ ctx, path: 'ResourceTypes/Group' }) },
        },
    ]
}

function schemas({ ctx }: { ctx: ServerContext }): SchemaDocument[] {
    return [
        {
            schemas: [SCIM_SCHEMA_SCHEMA],
            id: SCIM_USER_SCHEMA,
            name: 'User',
            description: 'User account',
            attributes: [
                attribute({ name: 'userName', required: true, uniqueness: 'server', description: 'Email address the user signs in with' }),
                attribute({ name: 'externalId', caseExact: true }),
                {
                    ...attribute({ name: 'name', type: 'complex' }),
                    subAttributes: [
                        attribute({ name: 'givenName' }),
                        attribute({ name: 'familyName' }),
                        attribute({ name: 'formatted', mutability: 'readOnly' }),
                    ],
                },
                attribute({ name: 'displayName', mutability: 'readOnly' }),
                {
                    ...attribute({ name: 'emails', type: 'complex', multiValued: true, mutability: 'readOnly' }),
                    subAttributes: [
                        attribute({ name: 'value', mutability: 'readOnly' }),
                        attribute({ name: 'type', mutability: 'readOnly' }),
                        attribute({ name: 'primary', type: 'boolean', mutability: 'readOnly' }),
                    ],
                },
                attribute({ name: 'active', type: 'boolean' }),
            ],
            meta: { resourceType: 'Schema', location: urlOf({ ctx, path: `Schemas/${SCIM_USER_SCHEMA}` }) },
        },
        {
            schemas: [SCIM_SCHEMA_SCHEMA],
            id: SCIM_GROUP_SCHEMA,
            name: 'Group',
            description: 'Group, provisioned as a team project',
            attributes: [
                attribute({ name: 'displayName', required: true }),
                attribute({ name: 'externalId', caseExact: true }),
                {
                    ...attribute({ name: 'members', type: 'complex', multiValued: true }),
                    subAttributes: [
                        attribute({ name: 'value', mutability: 'immutable' }),
                        attribute({ name: '$ref', type: 'reference', mutability: 'immutable' }),
                        attribute({ name: 'display', mutability: 'readOnly' }),
                    ],
                },
            ],
            meta: { resourceType: 'Schema', location: urlOf({ ctx, path: `Schemas/${SCIM_GROUP_SCHEMA}` }) },
        },
        {
            schemas: [SCIM_SCHEMA_SCHEMA],
            id: SCIM_CUSTOM_USER_SCHEMA,
            name: 'CustomUserAttributes',
            description: 'Platform attributes of a user',
            attributes: [
                { ...attribute({ name: 'platformRole', description: 'Platform role of the user' }), canonicalValues: ['ADMIN', 'MEMBER', 'OPERATOR'] },
            ],
            meta: { resourceType: 'Schema', location: urlOf({ ctx, path: `Schemas/${SCIM_CUSTOM_USER_SCHEMA}` }) },
        },
    ]
}

function attribute({ name, type, multiValued, required, caseExact, mutability, uniqueness, description }: AttributeInput): AttributeDocument {
    return {
        name,
        type: type ?? 'string',
        multiValued: multiValued ?? false,
        description: description ?? name,
        required: required ?? false,
        caseExact: caseExact ?? false,
        mutability: mutability ?? 'readWrite',
        returned: 'default',
        uniqueness: uniqueness ?? 'none',
    }
}

type AttributeInput = {
    name: string
    type?: 'string' | 'boolean' | 'complex' | 'reference'
    multiValued?: boolean
    required?: boolean
    caseExact?: boolean
    mutability?: 'readOnly' | 'readWrite' | 'immutable'
    uniqueness?: 'none' | 'server'
    description?: string
}

type AttributeDocument = {
    name: string
    type: string
    multiValued: boolean
    description: string
    required: boolean
    caseExact: boolean
    mutability: string
    returned: string
    uniqueness: string
    subAttributes?: AttributeDocument[]
    canonicalValues?: string[]
}

type ResourceTypeDocument = {
    schemas: string[]
    id: string
    name: string
    endpoint: string
    description: string
    schema: string
    schemaExtensions: { schema: string, required: boolean }[]
    meta: { resourceType: string, location: string }
}

type SchemaDocument = {
    schemas: string[]
    id: string
    name: string
    description: string
    attributes: AttributeDocument[]
    meta: { resourceType: string, location: string }
}
