import { PluginResponse, Row, ServerContext } from '@librepieces/plugin-sdk/server'
import { GroupRequest, PatchOperation, PatchRequest, requests, SCIM_LIMITS } from './requests'
import { scim, SCIM_BASE_PATH, SCIM_GROUP_SCHEMA, ScimFailure } from './scim'
import { scimUsers } from './users'

export const scimGroups = {
    async list({ ctx, platformId, query }: ListParams): Promise<PluginResponse> {
        const filter = scim.parseFilter({ filter: query.filter, attributes: GROUP_FILTER_ATTRIBUTES })
        const paging = scim.paging({ query })
        const condition = conditionOf({ filter })
        const where = `g."platformId" = $1${condition.sql}`
        const params = [platformId, ...condition.params]
        const totals = await ctx.database.query({ sql: `SELECT COUNT(*)::int AS "total" FROM "${GROUP_TABLE}" g JOIN "project" p ON p."id" = g."id" AND p."deleted" IS NULL WHERE ${where}`, params })
        const total = Number(totals[0]?.total ?? 0)
        const rows = paging.count === 0 ? [] : await ctx.database.query({
            sql: `${SELECT_GROUPS} WHERE ${where} ORDER BY g."created" ASC, g."id" ASC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
            params: [...params, paging.count, paging.offset],
        })
        const withMembers = !scim.excludes({ query, attribute: 'members' })
        const resources = await Promise.all(rows.map(async (row) => toResource({ ctx, group: toGroup({ row }), withMembers })))
        return scim.list({ resources, total, startIndex: paging.startIndex })
    },

    async get({ ctx, platformId, id, query }: ItemParams & { query: ListParams['query'] }): Promise<PluginResponse> {
        const group = await findOrFail({ ctx, platformId, id })
        const withMembers = !scim.excludes({ query, attribute: 'members' })
        return scim.json({ status: 200, body: await toResource({ ctx, group, withMembers }) })
    },

    async create({ ctx, platformId, body }: BodyParams): Promise<PluginResponse> {
        const request = requests.parse({ schema: GroupRequest, body })
        const externalId = request.externalId ?? null
        if (externalId !== null) {
            const duplicates = await ctx.database.query({ sql: `${SELECT_GROUPS} WHERE g."platformId" = $1 AND g."externalId" = $2`, params: [platformId, externalId] })
            if (duplicates.length > 0) {
                throw new ScimFailure({ status: 409, detail: `Group with externalId ${externalId} already exists`, scimType: 'uniqueness' })
            }
        }
        const memberIds = unique({ values: (request.members ?? []).map((member) => member.value) })
        await assertUsersInPlatform({ ctx, platformId, userIds: memberIds })
        const project = await ctx.directory.upsertProject({
            platformId,
            externalId: `${PROJECT_EXTERNAL_ID_PREFIX}${ctx.ids.newId()}`,
            displayName: request.displayName,
        })
        await ctx.database.query({
            sql: `INSERT INTO "${GROUP_TABLE}" ("id", "platformId", "externalId", "created", "updated") VALUES ($1, $2, $3, now(), now())`,
            params: [project.id, platformId, externalId],
        })
        await syncMembers({ ctx, projectId: project.id, add: memberIds, remove: [] })
        ctx.log.info('SCIM group provisioned', { platformId, projectId: project.id })
        const group = await findOrFail({ ctx, platformId, id: project.id })
        const resource = await toResource({ ctx, group, withMembers: true })
        return scim.json({ status: 201, body: resource, headers: { location: resource.meta.location } })
    },

    async replace({ ctx, platformId, id, body }: ItemParams & BodyParams): Promise<PluginResponse> {
        const request = requests.parse({ schema: GroupRequest, body })
        const group = await findOrFail({ ctx, platformId, id })
        const members = request.members === null || request.members === undefined ? null : unique({ values: request.members.map((member) => member.value) })
        await applyChanges({
            ctx,
            platformId,
            group,
            changes: {
                displayName: request.displayName,
                ...(request.externalId === undefined ? {} : { externalId: request.externalId }),
                ...(members === null ? {} : { setMembers: members }),
            },
        })
        const updated = await findOrFail({ ctx, platformId, id })
        return scim.json({ status: 200, body: await toResource({ ctx, group: updated, withMembers: true }) })
    },

    async patch({ ctx, platformId, id, body }: ItemParams & BodyParams): Promise<PluginResponse> {
        const request = requests.parse({ schema: PatchRequest, body })
        const group = await findOrFail({ ctx, platformId, id })
        for (const operation of request.Operations) {
            await applyChanges({ ctx, platformId, group, changes: boundedChanges({ changes: changesOf({ operation }) }) })
        }
        return scim.noContent()
    },

    async delete({ ctx, platformId, id }: ItemParams): Promise<PluginResponse> {
        await findOrFail({ ctx, platformId, id })
        await ctx.directory.deleteProject({ projectId: id })
        await ctx.database.query({ sql: `DELETE FROM "${GROUP_TABLE}" WHERE "id" = $1 AND "platformId" = $2`, params: [id, platformId] })
        ctx.log.info('SCIM group deleted', { platformId, projectId: id })
        return scim.noContent()
    },
}

async function findOrFail({ ctx, platformId, id }: ItemParams): Promise<ScimGroup> {
    const rows = await ctx.database.query({ sql: `${SELECT_GROUPS} WHERE g."platformId" = $1 AND g."id" = $2`, params: [platformId, id] })
    const row = rows[0]
    if (row === undefined) {
        throw scim.notFound({ resource: 'Group', id })
    }
    return toGroup({ row })
}

async function applyChanges({ ctx, platformId, group, changes }: { ctx: ServerContext, platformId: string, group: ScimGroup, changes: GroupChanges }): Promise<void> {
    if (changes.displayName !== undefined && changes.displayName.trim().length > 0 && changes.displayName.trim() !== group.displayName) {
        await rename({ ctx, platformId, group, displayName: changes.displayName.trim() })
    }
    if (changes.externalId !== undefined && changes.externalId !== group.externalId) {
        await ctx.database.query({ sql: `UPDATE "${GROUP_TABLE}" SET "externalId" = $1 WHERE "id" = $2 AND "platformId" = $3`, params: [changes.externalId, group.id, platformId] })
    }
    const hasMemberChanges = changes.setMembers !== undefined || (changes.addMembers ?? []).length > 0 || (changes.removeMembers ?? []).length > 0 || changes.removeAllMembers === true
    if (!hasMemberChanges) {
        return
    }
    const current = (await ctx.directory.listMembers({ projectId: group.id })).map((member) => member.userId)
    const desired = desiredMembers({ current, changes })
    const add = desired.filter((userId) => !current.includes(userId))
    const remove = current.filter((userId) => !desired.includes(userId))
    await assertUsersInPlatform({ ctx, platformId, userIds: add })
    await syncMembers({ ctx, projectId: group.id, add, remove })
    await ctx.database.query({ sql: `UPDATE "${GROUP_TABLE}" SET "updated" = now() WHERE "id" = $1 AND "platformId" = $2`, params: [group.id, platformId] })
}

function desiredMembers({ current, changes }: { current: string[], changes: GroupChanges }): string[] {
    const base = changes.setMembers ?? (changes.removeAllMembers === true ? [] : current)
    const removed = new Set(changes.removeMembers ?? [])
    return unique({ values: [...base, ...(changes.addMembers ?? [])] }).filter((userId) => !removed.has(userId))
}

async function rename({ ctx, platformId, group, displayName }: { ctx: ServerContext, platformId: string, group: ScimGroup, displayName: string }): Promise<void> {
    const project = await ctx.directory.findProject({ platformId, id: group.id })
    if (project === null || project.externalId === null) {
        throw scim.notFound({ resource: 'Group', id: group.id })
    }
    await ctx.directory.upsertProject({ platformId, externalId: project.externalId, displayName })
    await ctx.database.query({ sql: `UPDATE "${GROUP_TABLE}" SET "updated" = now() WHERE "id" = $1 AND "platformId" = $2`, params: [group.id, platformId] })
}

async function syncMembers({ ctx, projectId, add, remove }: { ctx: ServerContext, projectId: string, add: string[], remove: string[] }): Promise<void> {
    const roleName = defaultProjectRole({ ctx })
    for (const userId of add) {
        await ctx.directory.setMember({ projectId, userId, roleName })
    }
    for (const userId of remove) {
        await ctx.directory.setMember({ projectId, userId, roleName: null })
    }
}

async function assertUsersInPlatform({ ctx, platformId, userIds }: { ctx: ServerContext, platformId: string, userIds: string[] }): Promise<void> {
    for (const userId of userIds) {
        const user = await ctx.directory.findUser({ platformId, id: userId })
        if (user === null) {
            throw scim.invalidValue({ detail: `Member ${userId} is not a user of this platform` })
        }
    }
}

function boundedChanges({ changes }: { changes: GroupChanges }): GroupChanges {
    const tooLong = [changes.displayName, changes.externalId].some((value) => typeof value === 'string' && value.length > SCIM_LIMITS.textLength)
    if (tooLong) {
        throw scim.invalidValue({ detail: `displayName and externalId must be at most ${SCIM_LIMITS.textLength} characters` })
    }
    return changes
}

function changesOf({ operation }: { operation: PatchOperation }): GroupChanges {
    const path = operation.path?.trim() ?? ''
    const lower = path.toLowerCase()
    const memberFilter = MEMBER_FILTER_PATTERN.exec(path)
    if (memberFilter !== null) {
        const userId = memberFilter[1]
        return operation.op === 'remove' && userId !== undefined ? { removeMembers: [userId] } : {}
    }
    if (lower === 'members') {
        const ids = memberIdsOf({ value: operation.value })
        switch (operation.op) {
            case 'add':
                return { addMembers: ids }
            case 'replace':
                return { setMembers: ids }
            case 'remove':
                return operation.value === undefined || operation.value === null ? { removeAllMembers: true } : { removeMembers: ids }
        }
    }
    if (operation.op === 'remove') {
        return {}
    }
    if (lower === 'displayname') {
        return typeof operation.value === 'string' ? { displayName: operation.value } : {}
    }
    if (lower === 'externalid') {
        return typeof operation.value === 'string' ? { externalId: operation.value } : {}
    }
    if (lower.length > 0 || !scim.isRecord(operation.value)) {
        return {}
    }
    const value = operation.value
    const members = Object.entries(value).find(([key]) => key.toLowerCase() === 'members')
    return {
        ...stringEntry({ value, key: 'displayname', target: 'displayName' }),
        ...stringEntry({ value, key: 'externalid', target: 'externalId' }),
        ...(members === undefined ? {} : operation.op === 'add' ? { addMembers: memberIdsOf({ value: members[1] }) } : { setMembers: memberIdsOf({ value: members[1] }) }),
    }
}

function stringEntry({ value, key, target }: { value: Record<string, unknown>, key: string, target: 'displayName' | 'externalId' }): GroupChanges {
    const entry = Object.entries(value).find(([candidate]) => candidate.toLowerCase() === key)
    if (entry === undefined || typeof entry[1] !== 'string') {
        return {}
    }
    return target === 'displayName' ? { displayName: entry[1] } : { externalId: entry[1] }
}

function memberIdsOf({ value }: { value: unknown }): string[] {
    const items = Array.isArray(value) ? value : [value]
    return unique({
        values: items.flatMap((item) => {
            if (typeof item === 'string') {
                return [item]
            }
            if (scim.isRecord(item) && typeof item.value === 'string') {
                return [item.value]
            }
            return []
        }),
    })
}

function conditionOf({ filter }: { filter: { attribute: string, value: string } | null }): { sql: string, params: string[] } {
    if (filter === null) {
        return { sql: '', params: [] }
    }
    switch (filter.attribute) {
        case 'id':
            return { sql: ' AND g."id" = $2', params: [filter.value] }
        case 'externalid':
            return { sql: ' AND g."externalId" = $2', params: [filter.value] }
        default:
            return { sql: ' AND LOWER(p."displayName") = LOWER($2)', params: [filter.value] }
    }
}

async function toResource({ ctx, group, withMembers }: { ctx: ServerContext, group: ScimGroup, withMembers: boolean }): Promise<ScimGroupResource> {
    const members = withMembers ? await ctx.directory.listMembers({ projectId: group.id }) : []
    return {
        schemas: [SCIM_GROUP_SCHEMA],
        id: group.id,
        ...(group.externalId === null ? {} : { externalId: group.externalId }),
        displayName: group.displayName,
        ...(withMembers ? { members: members.map((member) => ({ value: member.userId, $ref: scimUsers.location({ ctx, id: member.userId }) })) } : {}),
        meta: {
            resourceType: 'Group',
            created: scim.timestamp({ value: group.created }),
            lastModified: scim.timestamp({ value: group.updated }),
            location: ctx.host.publicUrl({ path: `api/v1${SCIM_BASE_PATH}/Groups/${group.id}` }),
        },
    }
}

function toGroup({ row }: { row: Row }): ScimGroup {
    return {
        id: String(row.id),
        externalId: typeof row.externalId === 'string' ? row.externalId : null,
        displayName: String(row.displayName ?? ''),
        created: row.created,
        updated: row.updated,
    }
}

function unique({ values }: { values: string[] }): string[] {
    return [...new Set(values)]
}

function defaultProjectRole({ ctx }: { ctx: ServerContext }): string {
    const configured = ctx.host.env({ name: 'AP_SCIM_DEFAULT_PROJECT_ROLE' })?.trim().toLowerCase()
    return PROJECT_ROLES.find((role) => role.toLowerCase() === configured) ?? 'Editor'
}

const PROJECT_ROLES = ['Admin', 'Editor', 'Viewer']

const MEMBER_FILTER_PATTERN = /^members\s*\[\s*value\s+eq\s+"([^"]+)"\s*\]$/i

const GROUP_FILTER_ATTRIBUTES = ['id', 'displayname', 'externalid']

const PROJECT_EXTERNAL_ID_PREFIX = 'scim-group-'

const SELECT_GROUPS = `SELECT g."id", g."externalId", p."displayName", g."created", g."updated" FROM "librepieces_scim_group" g JOIN "project" p ON p."id" = g."id" AND p."deleted" IS NULL`

export const GROUP_TABLE = 'librepieces_scim_group'

type GroupChanges = {
    displayName?: string
    externalId?: string | null
    setMembers?: string[]
    addMembers?: string[]
    removeMembers?: string[]
    removeAllMembers?: boolean
}

type ScimGroup = {
    id: string
    externalId: string | null
    displayName: string
    created: unknown
    updated: unknown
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

type ScimGroupResource = {
    schemas: string[]
    id: string
    externalId?: string
    displayName: string
    members?: { value: string, $ref: string }[]
    meta: { resourceType: 'Group', created: string, lastModified: string, location: string }
}
