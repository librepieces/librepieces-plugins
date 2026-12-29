import { DirectoryUser, PlatformRoleName, PluginResponse, ServerContext } from '@librepieces/plugin-sdk/server'
import { PatchOperation, PatchRequest, requests, UserRequest } from './requests'
import { scim, SCIM_BASE_PATH, SCIM_CUSTOM_USER_SCHEMA, SCIM_USER_SCHEMA, ScimFailure } from './scim'

export const scimUsers = {
    async list({ ctx, platformId, query }: ListParams): Promise<PluginResponse> {
        const filter = scim.parseFilter({ filter: query.filter, attributes: USER_FILTER_ATTRIBUTES })
        const paging = scim.paging({ query })
        if (filter !== null && filter.attribute === 'id') {
            const user = await ctx.directory.findUser({ platformId, id: filter.value })
            const users = user === null ? [] : [user]
            return scim.list({ resources: users.slice(paging.offset, paging.offset + paging.count).map((item) => toResource({ ctx, user: item })), total: users.length, startIndex: paging.startIndex })
        }
        const page = await ctx.directory.listUsers({
            platformId,
            offset: paging.offset,
            limit: paging.count,
            ...emailOrExternalId({ filter }),
        })
        return scim.list({ resources: page.items.slice(0, paging.count).map((user) => toResource({ ctx, user })), total: page.total, startIndex: paging.startIndex })
    },

    async get({ ctx, platformId, id }: ItemParams): Promise<PluginResponse> {
        const user = await findOrFail({ ctx, platformId, id })
        return scim.json({ status: 200, body: toResource({ ctx, user }) })
    },

    async create({ ctx, platformId, body }: BodyParams): Promise<PluginResponse> {
        const request = requests.parse({ schema: UserRequest, body })
        const email = emailOf({ request })
        const existing = await ctx.directory.findUser({ platformId, email })
        if (existing !== null) {
            throw new ScimFailure({ status: 409, detail: `User ${email} already exists`, scimType: 'uniqueness' })
        }
        const names = namesOf({ request, email })
        const platformRole = roleOf({ value: request[SCIM_CUSTOM_USER_SCHEMA]?.platformRole }) ?? 'MEMBER'
        const active = activeOf({ value: request.active })
        const created = await ctx.directory.upsertUser({
            platformId,
            email,
            firstName: names.firstName,
            lastName: names.lastName,
            provider: 'SAML',
            externalId: request.externalId ?? null,
            platformRole,
        })
        const user = active === false ? await ctx.directory.updateUser({ userId: created.id, active: false }) : created
        ctx.log.info('SCIM user provisioned', { platformId, userId: user.id })
        const resource = toResource({ ctx, user })
        return scim.json({ status: 201, body: resource, headers: { location: resource.meta.location } })
    },

    async replace({ ctx, platformId, id, body }: ItemParams & BodyParams): Promise<PluginResponse> {
        const request = requests.parse({ schema: UserRequest, body })
        const user = await findOrFail({ ctx, platformId, id })
        const names = request.name === null || request.name === undefined ? {} : namesOf({ request, email: user.email })
        const changes: UserChanges = {
            ...names,
            ...optional({ key: 'active', value: activeOf({ value: request.active }) }),
            ...optional({ key: 'platformRole', value: roleOf({ value: request[SCIM_CUSTOM_USER_SCHEMA]?.platformRole }) }),
        }
        const updated = await applyChanges({ ctx, platformId, user, changes })
        return scim.json({ status: 200, body: toResource({ ctx, user: updated }) })
    },

    async patch({ ctx, platformId, id, body }: ItemParams & BodyParams): Promise<PluginResponse> {
        const request = requests.parse({ schema: PatchRequest, body })
        const user = await findOrFail({ ctx, platformId, id })
        const changes = request.Operations.reduce<UserChanges>((acc, operation) => ({ ...acc, ...changesOf({ operation }) }), {})
        const updated = await applyChanges({ ctx, platformId, user, changes })
        return scim.json({ status: 200, body: toResource({ ctx, user: updated }) })
    },

    async deactivate({ ctx, platformId, id }: ItemParams): Promise<PluginResponse> {
        const user = await findOrFail({ ctx, platformId, id })
        await applyChanges({ ctx, platformId, user, changes: { active: false } })
        ctx.log.info('SCIM user deactivated', { platformId, userId: user.id })
        return scim.noContent()
    },

    location({ ctx, id }: { ctx: ServerContext, id: string }): string {
        return ctx.host.publicUrl({ path: `api/v1${SCIM_BASE_PATH}/Users/${id}` })
    },
}

async function findOrFail({ ctx, platformId, id }: ItemParams): Promise<DirectoryUser> {
    const user = await ctx.directory.findUser({ platformId, id })
    if (user === null) {
        throw scim.notFound({ resource: 'User', id })
    }
    return user
}

async function applyChanges({ ctx, platformId, user, changes }: { ctx: ServerContext, platformId: string, user: DirectoryUser, changes: UserChanges }): Promise<DirectoryUser> {
    const effective: UserChanges = {
        ...optional({ key: 'firstName', value: changes.firstName !== undefined && changes.firstName !== user.firstName ? changes.firstName : null }),
        ...optional({ key: 'lastName', value: changes.lastName !== undefined && changes.lastName !== user.lastName ? changes.lastName : null }),
        ...optional({ key: 'active', value: changes.active !== undefined && changes.active !== user.active ? changes.active : null }),
        ...optional({ key: 'platformRole', value: changes.platformRole !== undefined && changes.platformRole !== user.platformRole ? changes.platformRole : null }),
    }
    if (Object.keys(effective).length === 0) {
        return user
    }
    if (effective.active === false || (effective.platformRole !== undefined && effective.platformRole !== 'ADMIN')) {
        await assertNotOwner({ ctx, platformId, userId: user.id })
    }
    return ctx.directory.updateUser({ userId: user.id, ...effective })
}

async function assertNotOwner({ ctx, platformId, userId }: { ctx: ServerContext, platformId: string, userId: string }): Promise<void> {
    const rows = await ctx.database.query({ sql: 'SELECT "ownerId" FROM "platform" WHERE "id" = $1', params: [platformId] })
    if (rows[0]?.ownerId === userId) {
        throw new ScimFailure({ status: 400, detail: 'The platform owner cannot be deactivated or lose the admin role through SCIM', scimType: 'mutability' })
    }
}

function changesOf({ operation }: { operation: PatchOperation }): UserChanges {
    if (operation.op === 'remove') {
        return {}
    }
    const path = operation.path?.trim()
    if (path === undefined || path.length === 0) {
        return assignmentsOf({ value: operation.value }).reduce<UserChanges>((acc, item) => ({ ...acc, ...changeFor(item) }), {})
    }
    return changeFor({ path, value: operation.value })
}

function assignmentsOf({ value }: { value: unknown }): { path: string, value: unknown }[] {
    if (!scim.isRecord(value)) {
        return []
    }
    return Object.entries(value).flatMap(([key, entry]) => {
        const lower = key.toLowerCase()
        if ((lower === 'name' || lower === SCIM_CUSTOM_USER_SCHEMA.toLowerCase()) && scim.isRecord(entry)) {
            const separator = lower === 'name' ? '.' : ':'
            return Object.entries(entry).map(([child, childValue]) => ({ path: `${key}${separator}${child}`, value: childValue }))
        }
        return [{ path: key, value: entry }]
    })
}

function changeFor({ path, value }: { path: string, value: unknown }): UserChanges {
    const lower = path.toLowerCase()
    if (lower === 'active') {
        return optional({ key: 'active', value: scim.parseBoolean({ value }) })
    }
    if (lower === 'name.givenname') {
        return optional({ key: 'firstName', value: trimmedString({ value }) })
    }
    if (lower === 'name.familyname') {
        return optional({ key: 'lastName', value: trimmedString({ value }) })
    }
    if (lower === `${SCIM_CUSTOM_USER_SCHEMA}:platformRole`.toLowerCase()) {
        const role = roleOf({ value })
        if (role === null) {
            throw scim.invalidValue({ detail: `platformRole must be one of ${PLATFORM_ROLES.join(', ')}` })
        }
        return { platformRole: role }
    }
    return {}
}

function emailOf({ request }: { request: UserRequest }): string {
    const userName = request.userName.trim().toLowerCase()
    if (userName.includes('@')) {
        return userName
    }
    const emails = request.emails ?? []
    const primary = emails.find((email) => scim.parseBoolean({ value: email.primary }) === true) ?? emails[0]
    const fallback = primary?.value.trim().toLowerCase()
    if (fallback === undefined || !fallback.includes('@')) {
        throw scim.invalidValue({ detail: 'userName must be the user email address' })
    }
    return fallback
}

function namesOf({ request, email }: { request: UserRequest, email: string }): { firstName: string, lastName: string } {
    const formatted = (request.name?.formatted ?? request.displayName ?? '').trim()
    const [formattedFirst, ...formattedRest] = formatted.length === 0 ? [] : formatted.split(/\s+/)
    const firstName = trimmedString({ value: request.name?.givenName }) ?? formattedFirst ?? email.split('@')[0] ?? email
    const lastName = trimmedString({ value: request.name?.familyName }) ?? formattedRest.join(' ')
    return { firstName, lastName }
}

function activeOf({ value }: { value: unknown }): boolean | null {
    if (value === undefined || value === null) {
        return null
    }
    const active = scim.parseBoolean({ value })
    if (active === null) {
        throw scim.invalidValue({ detail: 'active must be a boolean' })
    }
    return active
}

function roleOf({ value }: { value: unknown }): PlatformRoleName | null {
    if (typeof value !== 'string') {
        return null
    }
    const normalized = value.trim().toUpperCase()
    const role = PLATFORM_ROLES.find((candidate) => candidate === normalized)
    if (role === undefined) {
        throw scim.invalidValue({ detail: `platformRole must be one of ${PLATFORM_ROLES.join(', ')}` })
    }
    return role
}

function trimmedString({ value }: { value: unknown }): string | null {
    if (typeof value !== 'string') {
        return null
    }
    const trimmed = value.trim()
    return trimmed.length === 0 ? null : trimmed
}

function optional<K extends keyof UserChanges>({ key, value }: { key: K, value: UserChanges[K] | null }): Partial<Pick<UserChanges, K>> {
    if (value === null || value === undefined) {
        return {}
    }
    const entry: Partial<Pick<UserChanges, K>> = {}
    entry[key] = value
    return entry
}

function emailOrExternalId({ filter }: { filter: { attribute: string, value: string } | null }): { email?: string, externalId?: string } {
    if (filter === null) {
        return {}
    }
    if (filter.attribute === 'externalid') {
        return { externalId: filter.value }
    }
    return { email: filter.value.trim().toLowerCase() }
}

function toResource({ ctx, user }: { ctx: ServerContext, user: DirectoryUser }): ScimUserResource {
    const formatted = `${user.firstName} ${user.lastName}`.trim()
    return {
        schemas: [SCIM_USER_SCHEMA, SCIM_CUSTOM_USER_SCHEMA],
        id: user.id,
        ...(user.externalId === null ? {} : { externalId: user.externalId }),
        userName: user.email,
        name: { givenName: user.firstName, familyName: user.lastName, formatted },
        displayName: formatted,
        emails: [{ value: user.email, type: 'work', primary: true }],
        active: user.active,
        [SCIM_CUSTOM_USER_SCHEMA]: { platformRole: user.platformRole },
        meta: {
            resourceType: 'User',
            created: scim.timestamp({ value: user.created }),
            lastModified: scim.timestamp({ value: user.updated }),
            location: scimUsers.location({ ctx, id: user.id }),
        },
    }
}

const USER_FILTER_ATTRIBUTES = ['id', 'username', 'externalid', 'emails', 'emails.value']

const PLATFORM_ROLES: PlatformRoleName[] = ['ADMIN', 'MEMBER', 'OPERATOR']

type UserChanges = {
    firstName?: string
    lastName?: string
    active?: boolean
    platformRole?: PlatformRoleName
}

type ListParams = {
    ctx: ServerContext
    platformId: string
    query: Record<string, string | string[] | undefined>
}

type ItemParams = {
    ctx: ServerContext
    platformId: string
    id: string
}

type BodyParams = {
    ctx: ServerContext
    platformId: string
    body: unknown
}

type ScimUserResource = {
    schemas: string[]
    id: string
    externalId?: string
    userName: string
    name: { givenName: string, familyName: string, formatted: string }
    displayName: string
    emails: { value: string, type: string, primary: boolean }[]
    active: boolean
    [SCIM_CUSTOM_USER_SCHEMA]: { platformRole: PlatformRoleName }
    meta: { resourceType: 'User', created: string, lastModified: string, location: string }
}
