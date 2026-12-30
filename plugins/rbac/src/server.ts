import { defineServerPlugin, pluginError, type AccessExtension, type ServerContext } from '@librepieces/plugin-sdk/server'
import { memberRoutes } from './members'
import { roleRoutes } from './roles'
import { store } from './store'

export default defineServerPlugin({
    id: 'rbac',
    register(ctx) {
        ctx.plan.grant({ features: ['projectRolesEnabled', 'customRolesEnabled'] })
        ctx.flags.override({ id: 'SHOW_PROJECT_MEMBERS', value: async () => true })
        ctx.access.extend(accessExtension({ ctx }))
        for (const route of [...memberRoutes.routes({ ctx }), ...roleRoutes.routes({ ctx })]) {
            ctx.http.route(route)
        }
        ctx.log.info('Project members and roles enabled')
    },
})

function accessExtension({ ctx }: { ctx: ServerContext }): AccessExtension {
    const members = store.members({ db: ctx.database })
    const roles = store.roles({ db: ctx.database })
    const projects = store.projects({ db: ctx.database })
    return {
        isEnforced: () => true,

        assertFlowOperation: async ({ userId, projectId, operation }) => {
            if (STATUS_ONLY_OPERATIONS.includes(operation)) {
                return
            }
            const platformId = await projects.platformIdOf({ projectId })
            if (platformId === null) {
                return
            }
            await ctx.access.assertProjectPermission({
                principal: { kind: 'user', id: userId, userId, platformId, projectId },
                projectId,
                permission: 'WRITE_FLOW',
            })
        },

        addMember: async ({ projectId, userId, roleName }) => {
            const platformId = await projects.platformIdOf({ projectId })
            if (platformId === null) {
                throw pluginError({ status: 404, code: 'ENTITY_NOT_FOUND', params: { entityType: 'project', entityId: projectId } })
            }
            const role = await roles.findVisible({ platformId, name: roleName })
            if (role === null) {
                throw pluginError({ status: 404, code: 'ENTITY_NOT_FOUND', params: { entityType: 'project_role', entityId: roleName } })
            }
            await members.upsert({ id: ctx.ids.newId(), platformId, projectId, userId, projectRoleId: role.id })
        },

        listMembers: async ({ platformId, projectId, limit }) => {
            const list = await members.list({ platformId, projectId, offset: 0, limit })
            return list.map((member) => store.toMemberRecord({ member }))
        },

        listMemberUserIds: async ({ platformId, projectId }) => members.userIds({ platformId, projectId }),

        getRoleByName: async ({ platformId, name }) => roles.findVisible({ platformId, name }),
    }
}

const STATUS_ONLY_OPERATIONS = ['CHANGE_STATUS']
