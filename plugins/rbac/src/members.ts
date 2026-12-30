import { pluginError, type PluginPrincipal, type PluginRoute, type ServerContext } from '@librepieces/plugin-sdk/server'
import { input } from './input'
import { store } from './store'

function routes({ ctx }: { ctx: ServerContext }): PluginRoute[] {
    const members = store.members({ db: ctx.database })
    const roles = store.roles({ db: ctx.database })
    return [
        {
            method: 'GET',
            path: '/project-members/role',
            mount: 'api',
            access: { project: { from: { query: 'projectId' } } },
            principals: ['user'],
            handler: async (request) => {
                const principal = principalOf({ principal: request.principal })
                const projectId = input.queryString({ request, key: 'projectId' })
                if (principal.userId === null || projectId === undefined) {
                    return { body: null }
                }
                return { body: await ctx.access.getRole({ userId: principal.userId, projectId }) }
            },
        },
        {
            method: 'GET',
            path: '/project-members',
            mount: 'api',
            access: { project: { permission: 'READ_PROJECT_MEMBER', from: { query: 'projectId' } } },
            principals: ['user', 'api-key'],
            handler: async (request) => {
                const principal = principalOf({ principal: request.principal })
                const projectId = input.queryString({ request, key: 'projectId' })
                if (projectId === undefined) {
                    throw input.invalid({ message: 'projectId is required' })
                }
                const { offset, limit } = input.page({ request })
                const items = await members.list({
                    platformId: principal.platformId,
                    projectId,
                    projectRoleId: input.queryString({ request, key: 'projectRoleId' }),
                    offset,
                    limit: limit + 1,
                })
                return { body: input.seekPage({ items, offset, limit }) }
            },
        },
        {
            method: 'POST',
            path: '/project-members/:id',
            mount: 'api',
            access: { project: { permission: 'WRITE_PROJECT_MEMBER', from: { table: 'project_member', param: 'id', field: 'id' } } },
            principals: ['user', 'api-key'],
            handler: async (request) => {
                const principal = principalOf({ principal: request.principal })
                const id = input.param({ request, key: 'id' })
                const roleName = input.requiredString({ value: input.body({ request }).role, field: 'role' })
                const member = await members.findById({ platformId: principal.platformId, id })
                if (member === null) {
                    throw input.notFound({ entityType: 'project_member', entityId: id })
                }
                const role = await roles.findVisible({ platformId: principal.platformId, name: roleName })
                if (role === null) {
                    throw input.notFound({ entityType: 'project_role', entityId: roleName })
                }
                await members.setRole({ platformId: principal.platformId, id, projectRoleId: role.id })
                const updated = await members.findById({ platformId: principal.platformId, id })
                return { body: updated }
            },
        },
        {
            method: 'DELETE',
            path: '/project-members/:id',
            mount: 'api',
            access: { project: { permission: 'WRITE_PROJECT_MEMBER', from: { table: 'project_member', param: 'id', field: 'id' } } },
            principals: ['user', 'api-key'],
            handler: async (request) => {
                const principal = principalOf({ principal: request.principal })
                const id = input.param({ request, key: 'id' })
                const member = await members.findById({ platformId: principal.platformId, id })
                if (member === null) {
                    throw input.notFound({ entityType: 'project_member', entityId: id })
                }
                if (member.isLastProject) {
                    throw pluginError({ status: 409, code: 'LAST_PROJECT', message: 'The member has no other project' })
                }
                await members.delete({ platformId: principal.platformId, id })
                return { status: 204 }
            },
        },
    ]
}

function principalOf({ principal }: { principal: PluginPrincipal | null }): PluginPrincipal {
    if (principal === null) {
        throw pluginError({ status: 401, code: 'AUTHENTICATION', message: 'Authentication required' })
    }
    return principal
}

export const memberRoutes = { routes, principalOf }
