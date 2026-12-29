import { defineServerPlugin } from '@librepieces/plugin-sdk/server'
import { flowApprovals } from './approvals'
import { gitSync } from './git-sync'
import { projectReleases } from './releases'

export default defineServerPlugin({
    id: 'environments',
    register(ctx) {
        ctx.plan.grant({ features: ['environmentsEnabled'] })
        const sync = gitSync({ ctx })
        const approvals = flowApprovals({ ctx })
        ctx.projects.provideApprovalGate(approvals.gate)
        for (const route of [...sync.routes, ...projectReleases({ ctx, gitSync: sync }), ...approvals.routes]) {
            ctx.http.route(route)
        }
        ctx.events.on('project-resource.deleted', async (payload) => {
            sync.onResourceDeleted(payload)
        })
    },
})
