import type { PluginRequest, PluginRoute, ProjectRoleRecord, ServerContext } from '@librepieces/plugin-sdk/server'
import { input } from './input'
import { memberRoutes } from './members'
import { store } from './store'

function routes({ ctx }: { ctx: ServerContext }): PluginRoute[] {
    const roles = store.roles({ db: ctx.database })
    const members = store.members({ db: ctx.database })
    return [
        {
            method: 'GET',
            path: '/project-roles',
            mount: 'api',
            access: 'platform-user',
            principals: ['user', 'api-key'],
            handler: async (request) => {
                const { platformId } = memberRoutes.principalOf({ principal: request.principal })
                const data = await roles.listVisible({ platformId })
                return { body: { data, next: null, previous: null } }
            },
        },
        {
            method: 'GET',
            path: '/project-roles/:id',
            mount: 'api',
            access: 'platform-user',
            principals: ['user', 'api-key'],
            handler: async (request) => {
                const { platformId } = memberRoutes.principalOf({ principal: request.principal })
                const id = input.param({ request, key: 'id' })
                const role = await roles.findVisible({ platformId, id })
                if (role === null) {
                    throw input.notFound({ entityType: 'project_role', entityId: id })
                }
                return { body: role }
            },
        },
        {
            method: 'GET',
            path: '/project-roles/:id/project-members',
            mount: 'api',
            access: 'platform-admin',
            principals: ['user', 'api-key'],
            handler: async (request) => {
                const { platformId } = memberRoutes.principalOf({ principal: request.principal })
                const id = input.param({ request, key: 'id' })
                const role = await roles.findVisible({ platformId, id })
                if (role === null) {
                    throw input.notFound({ entityType: 'project_role', entityId: id })
                }
                const { offset, limit } = input.page({ request })
                const items = await members.list({ platformId, projectRoleId: role.id, offset, limit: limit + 1 })
                return { body: input.seekPage({ items, offset, limit }) }
            },
        },
        {
            method: 'POST',
            path: '/project-roles',
            mount: 'api',
            access: 'platform-admin',
            principals: ['user', 'api-key'],
            handler: async (request) => {
                const { platformId } = memberRoutes.principalOf({ principal: request.principal })
                const body = input.body({ request })
                const name = input.roleName({ value: body.name, field: 'name' })
                const permissions = input.permissions({ value: body.permissions, field: 'permissions', known: ctx.access.listPermissions() })
                if (permissions === undefined) {
                    throw input.invalid({ message: 'permissions is required' })
                }
                const type = input.optionalString({ value: body.type, field: 'type' })
                if (type !== undefined && type !== 'CUSTOM') {
                    throw input.invalid({ message: 'Only custom roles can be created' })
                }
                const created = await roles.create({ id: ctx.ids.newId(), platformId, name, permissions }).catch((error: unknown) => {
                    if (isUniqueViolation({ error })) {
                        return null
                    }
                    throw error
                })
                if (created === null) {
                    throw duplicateName({ name })
                }
                emitRoleEvent({ ctx, request, action: 'project.role.created', role: created })
                return { status: 201, body: created }
            },
        },
        {
            method: 'POST',
            path: '/project-roles/:id',
            mount: 'api',
            access: 'platform-admin',
            principals: ['user', 'api-key'],
            handler: async (request) => {
                const { platformId } = memberRoutes.principalOf({ principal: request.principal })
                const id = input.param({ request, key: 'id' })
                const body = input.body({ request })
                const name = body.name === undefined || body.name === null ? null : input.roleName({ value: body.name, field: 'name' })
                const permissions = input.permissions({ value: body.permissions, field: 'permissions', known: ctx.access.listPermissions() }) ?? null
                const role = await roles.findVisible({ platformId, id })
                if (role === null) {
                    throw input.notFound({ entityType: 'project_role', entityId: id })
                }
                if (role.type !== 'CUSTOM') {
                    throw input.invalid({ message: 'Built-in roles cannot be changed' })
                }
                if (name !== null && await roles.isNameTaken({ platformId, name, exceptId: id })) {
                    throw duplicateName({ name })
                }
                const updated = await roles.update({ id, platformId, name, permissions }).catch((error: unknown) => {
                    if (isUniqueViolation({ error })) {
                        throw duplicateName({ name: name ?? role.name })
                    }
                    throw error
                })
                if (updated === null) {
                    throw input.notFound({ entityType: 'project_role', entityId: id })
                }
                emitRoleEvent({ ctx, request, action: 'project.role.updated', role: updated })
                return { body: updated }
            },
        },
        {
            method: 'DELETE',
            path: '/project-roles/:id',
            mount: 'api',
            access: 'platform-admin',
            principals: ['user', 'api-key'],
            handler: async (request) => {
                const { platformId } = memberRoutes.principalOf({ principal: request.principal })
                const name = input.param({ request, key: 'id' })
                const role = await roles.findVisible({ platformId, name })
                if (role === null) {
                    throw input.notFound({ entityType: 'project_role', entityId: name })
                }
                if (role.type !== 'CUSTOM') {
                    throw input.invalid({ message: 'Built-in roles cannot be deleted' })
                }
                await roles.delete({ id: role.id, platformId })
                emitRoleEvent({ ctx, request, action: 'project.role.deleted', role })
                return { status: 204 }
            },
        },
    ]
}

function emitRoleEvent({ ctx, request, action, role }: { ctx: ServerContext, request: PluginRequest, action: string, role: ProjectRoleRecord }): void {
    const projectRole = { id: role.id, created: role.created, updated: role.updated, name: role.name, permissions: role.permissions, platformId: role.platformId }
    ctx.events.emitApplicationEvent({ action, data: { projectRole }, actor: { request } })
}

function duplicateName({ name }: { name: string }): Error {
    return input.invalid({ message: `Project role name already exists: ${name}` })
}

function isUniqueViolation({ error }: { error: unknown }): boolean {
    if (typeof error !== 'object' || error === null) {
        return false
    }
    const code = 'code' in error ? error.code : undefined
    const driverCode = 'driverError' in error && typeof error.driverError === 'object' && error.driverError !== null && 'code' in error.driverError ? error.driverError.code : undefined
    return code === UNIQUE_VIOLATION || driverCode === UNIQUE_VIOLATION
}

export const roleRoutes = { routes }

const UNIQUE_VIOLATION = '23505'
