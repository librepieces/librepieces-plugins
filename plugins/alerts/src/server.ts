import { defineServerPlugin } from '@librepieces/plugin-sdk/server'
import { alertRoutes } from './alert-routes'
import { failureAlerts } from './failure-alerts'

export default defineServerPlugin({
    id: 'alerts',
    register(ctx) {
        ctx.database.migrations(failureAlerts.migrations())
        ctx.flags.override({ id: 'SHOW_ALERTS', value: async () => true })
        alertRoutes.register({ ctx })
        ctx.events.on('flow-run.failed', async (event) => failureAlerts.onRunFailed({ ctx, event }))
        ctx.events.on('project.created', async (event) => {
            const receiver = event.alertReceiverEmail?.trim() ?? ''
            if (receiver.length === 0) {
                return
            }
            await alertRoutes.addReceiver({ ctx, projectId: event.projectId, platformId: event.platformId, receiver })
        })
        ctx.jobs.every({ id: 'daily-digest', intervalMs: DIGEST_INTERVAL_MS, handler: async () => failureAlerts.sendDigests({ ctx }) })
    },
})

const DIGEST_INTERVAL_MS = 15 * 60 * 1000
